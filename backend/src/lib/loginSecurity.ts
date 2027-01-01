import geoip from 'geoip-lite';
import jwt from 'jsonwebtoken';
import { Request } from 'express';
import { z } from 'zod';
import User, { ELoginActivityStatus, ILoginActivityEntry, IUser } from '../models/User';

/**
 * Password lockout and the sign-in audit trail.
 *
 * Every write here is a dotted atomic update, never `doc.save()`: sign-in loads the user with the
 * MFA secrets selected, and concurrent attempts must each be counted (see MFA_SECRET_SELECT in
 * models/User.ts).
 */

// Tunables — kept local so the lockout policy is one place to edit.
export const MAX_FAILED_ATTEMPTS = 5;
export const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes
export const ACTIVITY_LOG_CAP = 50;
const USER_AGENT_MAX = 300;

export interface RequestContext {
  ip: string;
  country?: string;
  userAgent?: string;
}

// ── Who is really signing in ────────────────────────────────────────────────

const CLIENT_CONTEXT_HEADER = 'x-client-context';

const clientContextSchema = z.object({
  purpose: z.literal('client-context'),
  ip: z.string().max(64).optional(),
  ua: z.string().max(1024).optional(),
});

/**
 * Sign-in runs through the frontend's server actions, so on those calls the TCP peer is the
 * Next.js server, not the person signing in. The actions therefore attach a 60 s JWT
 * (`purpose: 'client-context'`, signed with the shared secret) naming the browser's IP and user
 * agent. Only the frontend server can mint one, so a direct caller cannot claim to be someone
 * else; without a valid one the request's own address is used.
 */
function signedClientContext(req: Request): { ip?: string; userAgent?: string } | null {
  const header = headerValue(req, CLIENT_CONTEXT_HEADER);
  const secret = process.env.AUTH_SECRET;
  if (!header || !secret) return null;
  try {
    const parsed = clientContextSchema.safeParse(jwt.verify(header, secret, { algorithms: ['HS256'] }));
    return parsed.success ? { ip: parsed.data.ip, userAgent: parsed.data.ua } : null;
  } catch {
    return null;
  }
}

function headerValue(req: Request, name: string): string | undefined {
  const raw = req.headers?.[name];
  return typeof raw === 'string' ? raw : undefined;
}

function normaliseIp(ip: string | undefined): string {
  return (ip || '').trim().replace(/^::ffff:/, '');
}

/** The address rate limits and the activity log attribute a request to. */
export function clientIp(req: Request): string {
  return normaliseIp(signedClientContext(req)?.ip) || normaliseIp(req.ip || req.socket?.remoteAddress) || 'unknown';
}

export function extractRequestContext(req: Request): RequestContext {
  const signed = signedClientContext(req);
  const ip = clientIp(req);
  const userAgent = (signed?.userAgent ?? headerValue(req, 'user-agent') ?? '').slice(0, USER_AGENT_MAX) || undefined;
  let country: string | undefined;
  if (ip !== 'unknown' && !isLocalIp(ip)) {
    const geo = geoip.lookup(ip);
    if (geo?.country) country = geo.country;
  }
  return { ip, country, userAgent };
}

function isLocalIp(ip: string): boolean {
  return (
    ip === '127.0.0.1' ||
    ip === '::1' ||
    ip.startsWith('10.') ||
    ip.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
  );
}

// ── Password lockout ────────────────────────────────────────────────────────

/** Seconds until the password lockout lifts; 0 when not locked. */
export function lockRetryAfter(user: IUser, now: Date = new Date()): number {
  const until = user.loginSecurity?.lockedUntil;
  if (!until) return 0;
  return Math.max(0, Math.ceil((new Date(until).getTime() - now.getTime()) / 1000));
}

export function isLocked(user: IUser): boolean {
  return lockRetryAfter(user) > 0;
}

function activityEntry(status: ELoginActivityStatus, ctx: RequestContext): ILoginActivityEntry {
  return {
    ipAddress: ctx.ip && ctx.ip !== 'unknown' ? ctx.ip : undefined,
    country: ctx.country,
    userAgent: ctx.userAgent,
    status,
    timestamp: new Date(),
  };
}

function pushActivity(status: ELoginActivityStatus, ctx: RequestContext) {
  return { 'loginSecurity.recentActivity': { $each: [activityEntry(status, ctx)], $slice: -ACTIVITY_LOG_CAP } };
}

/** Append one entry to the audit trail (FIFO, capped). Best-effort: never fails a sign-in. */
export async function recordActivity(userId: string, status: ELoginActivityStatus, ctx: RequestContext): Promise<void> {
  try {
    await User.updateOne({ _id: userId }, { $push: pushActivity(status, ctx) });
  } catch (error) {
    console.error('Failed to record login activity:', error);
  }
}

/**
 * Count a wrong password. The increment is atomic, so parallel guesses are each charged; the one
 * that reaches MAX_FAILED_ATTEMPTS locks the account and resets the counter.
 */
export async function registerFailedAttempt(userId: string, ctx: RequestContext): Promise<{ locked: boolean }> {
  const updated = await User.findOneAndUpdate(
    { _id: userId },
    { $inc: { 'loginSecurity.failedLoginAttempts': 1 } },
    { new: true }
  ).select('loginSecurity.failedLoginAttempts');
  const attempts = updated?.loginSecurity?.failedLoginAttempts ?? 0;
  const locked = attempts >= MAX_FAILED_ATTEMPTS;

  await User.updateOne(
    { _id: userId },
    {
      ...(locked
        ? {
            $set: {
              'loginSecurity.lockedUntil': new Date(Date.now() + LOCKOUT_DURATION_MS),
              'loginSecurity.failedLoginAttempts': 0,
            },
          }
        : {}),
      $push: pushActivity(locked ? ELoginActivityStatus.LOCKED : ELoginActivityStatus.FAILURE, ctx),
    }
  );
  return { locked };
}

/** A correct password clears the counter and any expired lock, and logs `status`. */
export async function registerPasswordSuccess(
  userId: string,
  status: ELoginActivityStatus,
  ctx: RequestContext
): Promise<void> {
  await User.updateOne(
    { _id: userId },
    {
      $set: { 'loginSecurity.failedLoginAttempts': 0, 'loginSecurity.lockedUntil': null },
      $push: pushActivity(status, ctx),
    }
  );
}
