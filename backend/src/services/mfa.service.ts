import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import { isValidObjectId } from 'mongoose';
import { z } from 'zod';
import User, { IMfaChallenge, ITrustedDevice, IUser, MFA_SECRET_SELECT } from '../models/User';
import { sendEmail } from '../lib/email';
import { MFA_CODE_EMAIL_SUBJECT, generateMfaCodeEmail } from '../lib/emailTemplates/mfa';
import {
  decryptSecret,
  generateBackupCodes,
  generateEmailCode,
  hashDeviceToken,
  hmacCode,
  maskEmail,
  newDeviceToken,
  normaliseBackupCode,
  safeEqualHex,
} from '../lib/mfaCrypto';
import { verifyTotp } from '../lib/totp';

/**
 * Two-factor authentication: challenge lifecycle, code verification, lockout, trusted devices.
 *
 * Every User passed in must have been loaded with `.select(MFA_SECRET_SELECT)`, and every write
 * here is a dotted atomic update — a doc loaded without the secrets is never `save()`d
 * (see MFA_SECRET_SELECT in models/User.ts for why).
 *
 * Tokens (HS256, AUTH_SECRET) carry `purpose` + `sub` + `jti` and never an `id` claim, so the
 * access-token middleware rejects them and vice versa.
 */

if (!process.env.AUTH_SECRET) {
  throw new Error('AUTH_SECRET environment variable is not defined');
}
const AUTH_SECRET = process.env.AUTH_SECRET;

export const MFA_MAX_ATTEMPTS = 5;
export const MFA_LOCK_MS = 15 * 60_000;
export const CHALLENGE_TTL_MS = 10 * 60_000;
export const EMAIL_CODE_TTL_MS = 10 * 60_000;
export const EMAIL_RESEND_COOLDOWN_MS = 30_000;
export const EMAIL_MAX_SENDS = 5;
export const TICKET_TTL_S = 60;
export const DEVICE_TTL_MS = 30 * 86_400_000;
export const MAX_TRUSTED_DEVICES = 10;
export const PENDING_TOTP_TTL_MS = 15 * 60_000;

export type MfaMethod = 'totp' | 'email' | 'backup';
export type ChallengePath = 'loginSession.mfaChallenge' | 'mfa.stepUpChallenge';

export type MfaStatus = {
  enabled: boolean;
  totp: boolean;
  email: boolean;
  backupCodesRemaining: number;
  totpEnabledAt: string | null;
};

/**
 * Two-factor is mandatory for password sign-in, so every account always has a method: emailed
 * codes are on unless the user has an authenticator app and chose to turn email off. (An account
 * with no authenticator therefore gets email codes whatever `mfa.emailEnabled` says — there is
 * nothing to enrol, the address was verified at signup.)
 */
export function emailCodesActive(user: IUser): boolean {
  return !!user.mfa.emailEnabled || !user.mfa.totp;
}

export function getMfaStatus(user: IUser): MfaStatus {
  const totp = !!user.mfa.totp;
  const email = emailCodesActive(user);
  return {
    // Always true now; kept on the wire for the frontend.
    enabled: true,
    totp,
    email,
    backupCodesRemaining: user.mfa.backupCodeHashes?.length ?? 0,
    totpEnabledAt: user.mfa.totp ? new Date(user.mfa.totp.enabledAt).toISOString() : null,
  };
}

export function enabledMethods(user: IUser): ('totp' | 'email')[] {
  const methods: ('totp' | 'email')[] = [];
  if (user.mfa.totp) methods.push('totp');
  if (emailCodesActive(user)) methods.push('email');
  return methods;
}

/** Seconds until the lockout lifts; 0 when not locked. */
export function mfaLockRetryAfter(user: IUser, now: Date = new Date()): number {
  const until = user.mfa.lockedUntil;
  if (!until) return 0;
  return Math.max(0, Math.ceil((new Date(until).getTime() - now.getTime()) / 1000));
}

/** The user shape the frontend's NextAuth `authorize` builds its session from. */
export function publicUser(user: IUser): {
  id: string;
  email: string;
  name: string;
  firstName: string;
  username: string;
  adminUser: boolean;
} {
  return {
    id: user._id.toString(),
    email: user.email,
    name: user.name,
    firstName: user.firstName,
    username: user.username,
    adminUser: user.adminUser === true,
  };
}

// ── Tokens ──────────────────────────────────────────────────────────────────

type TokenPurpose = 'mfa-challenge' | 'login-ticket';

const purposeTokenSchema = z.object({
  purpose: z.enum(['mfa-challenge', 'login-ticket']),
  sub: z.string().min(1),
  jti: z.string().min(1),
});

function signPurposeToken(purpose: TokenPurpose, userId: string, jti: string, ttlSeconds: number): string {
  return jwt.sign({ purpose, sub: userId, jti }, AUTH_SECRET, { algorithm: 'HS256', expiresIn: ttlSeconds });
}

function readPurposeToken(token: string, purpose: TokenPurpose): { sub: string; jti: string } | null {
  let payload: unknown;
  try {
    payload = jwt.verify(token, AUTH_SECRET, { algorithms: ['HS256'] });
  } catch {
    return null;
  }
  const parsed = purposeTokenSchema.safeParse(payload);
  if (!parsed.success || parsed.data.purpose !== purpose || !isValidObjectId(parsed.data.sub)) return null;
  return { sub: parsed.data.sub, jti: parsed.data.jti };
}

/** Handed to the browser after the password check; identifies the pending sign-in for /mfa/*. */
export function issueChallengeToken(userId: string): { token: string; jti: string; expiresAt: Date } {
  const jti = randomUUID();
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS);
  return { token: signPurposeToken('mfa-challenge', userId, jti, CHALLENGE_TTL_MS / 1000), jti, expiresAt };
}

export function readChallengeToken(token: string): { sub: string; jti: string } | null {
  return readPurposeToken(token, 'mfa-challenge');
}

/** Proof that sign-in completed; the frontend server redeems it once at /ticket within 60 s. */
export function issueLoginTicket(userId: string): string {
  return signPurposeToken('login-ticket', userId, randomUUID(), TICKET_TTL_S);
}

/** Verifies and atomically burns the ticket (its jti is recorded so a replay finds no document). */
export async function consumeLoginTicket(ticket: string): Promise<IUser | null> {
  const read = readPurposeToken(ticket, 'login-ticket');
  if (!read) return null;
  const now = new Date();
  return User.findOneAndUpdate(
    { _id: read.sub, 'loginSession.lastLoginTicketJti': { $ne: read.jti } },
    {
      $set: {
        'loginSession.lastLoginTicketJti': read.jti,
        'loginSession.loggedInAt': now,
        'loginSession.loginSessionExpiresAt': new Date(now.getTime() + 30 * 86_400_000),
        'loginSession.mfaChallenge': null,
      },
    },
    { new: true }
  );
}

// ── Challenges ──────────────────────────────────────────────────────────────

function freshChallenge(jti: string | null, now: Date): IMfaChallenge {
  return {
    jti,
    createdAt: now,
    expiresAt: new Date(now.getTime() + CHALLENGE_TTL_MS),
    attempts: 0,
    emailCodeHash: null,
    emailCodeExpiresAt: null,
    emailCodeSentAt: null,
    emailSends: 0,
  };
}

function challengeAt(user: IUser, path: ChallengePath): IMfaChallenge | null | undefined {
  return path === 'loginSession.mfaChallenge' ? user.loginSession.mfaChallenge : user.mfa.stepUpChallenge;
}

export async function startLoginChallenge(
  user: IUser
): Promise<{ challengeToken: string; methods: ('totp' | 'email')[]; emailHint: string | null; challenge: IMfaChallenge }> {
  const userId = user._id.toString();
  const { token, jti } = issueChallengeToken(userId);
  const challenge = freshChallenge(jti, new Date());
  await User.updateOne({ _id: userId }, { $set: { 'loginSession.mfaChallenge': challenge } });
  return {
    challengeToken: token,
    methods: enabledMethods(user),
    emailHint: emailCodesActive(user) ? maskEmail(user.email) : null,
    challenge,
  };
}

export type LoadedChallenge = { user: IUser; challenge: IMfaChallenge };
export type LoadChallengeError = 'MFA_CHALLENGE_EXPIRED' | 'account_disabled';

/** Resolves a challengeToken to its user + stored challenge, or says why it can't be used. */
export async function loadLoginChallenge(token: string): Promise<LoadedChallenge | { error: LoadChallengeError }> {
  const read = readChallengeToken(token);
  if (!read) return { error: 'MFA_CHALLENGE_EXPIRED' };

  const user = await User.findById(read.sub).select(MFA_SECRET_SELECT);
  const challenge = user?.loginSession.mfaChallenge;
  if (!user || !challenge || challenge.jti !== read.jti || new Date(challenge.expiresAt).getTime() <= Date.now()) {
    return { error: 'MFA_CHALLENGE_EXPIRED' };
  }
  if (!user.activated || user.disabled) return { error: 'account_disabled' };
  return { user, challenge };
}

/**
 * Step-up challenges have no token — the access token already identifies the user. A live
 * challenge keeps its attempt count and email-code state and just gets its expiry pushed out.
 */
export async function ensureStepUpChallenge(user: IUser): Promise<IMfaChallenge> {
  const now = new Date();
  const existing = user.mfa.stepUpChallenge;
  const live = existing && new Date(existing.expiresAt).getTime() > now.getTime() ? existing : null;
  const challenge: IMfaChallenge = live
    ? {
        jti: null,
        createdAt: live.createdAt,
        expiresAt: new Date(now.getTime() + CHALLENGE_TTL_MS),
        attempts: live.attempts,
        emailCodeHash: live.emailCodeHash,
        emailCodeExpiresAt: live.emailCodeExpiresAt,
        emailCodeSentAt: live.emailCodeSentAt,
        emailSends: live.emailSends,
      }
    : freshChallenge(null, now);
  await User.updateOne({ _id: user._id }, { $set: { 'mfa.stepUpChallenge': challenge } });
  return challenge;
}

export async function clearChallenge(userId: string, path: ChallengePath): Promise<void> {
  await User.updateOne({ _id: userId }, { $set: { [path]: null } });
}

// ── Email codes ─────────────────────────────────────────────────────────────

export type SendEmailCodeResult =
  | { ok: true; retryAfter: number }
  | {
      ok: false;
      code: 'MFA_METHOD_NOT_ENABLED' | 'EMAIL_CODE_COOLDOWN' | 'EMAIL_CODE_LIMIT' | 'EMAIL_SEND_FAILED';
      retryAfter?: number;
    };

export async function sendEmailCode(
  user: IUser,
  path: ChallengePath,
  challenge: IMfaChallenge,
  context: 'signin' | 'security'
): Promise<SendEmailCodeResult> {
  if (!emailCodesActive(user)) return { ok: false, code: 'MFA_METHOD_NOT_ENABLED' };

  const now = Date.now();
  if (challenge.emailCodeSentAt) {
    const sinceLast = now - new Date(challenge.emailCodeSentAt).getTime();
    if (sinceLast < EMAIL_RESEND_COOLDOWN_MS) {
      return { ok: false, code: 'EMAIL_CODE_COOLDOWN', retryAfter: Math.ceil((EMAIL_RESEND_COOLDOWN_MS - sinceLast) / 1000) };
    }
  }
  if (challenge.emailSends >= EMAIL_MAX_SENDS) return { ok: false, code: 'EMAIL_CODE_LIMIT' };

  const code = generateEmailCode();
  const sent = await sendEmail({
    to: user.email,
    subject: MFA_CODE_EMAIL_SUBJECT,
    html: generateMfaCodeEmail(user.firstName || user.name, code, EMAIL_CODE_TTL_MS / 60_000, context),
  });
  // Nothing is persisted for a code the user will never receive.
  if (!sent.success) return { ok: false, code: 'EMAIL_SEND_FAILED' };

  await User.updateOne(
    { _id: user._id },
    {
      $set: {
        [`${path}.emailCodeHash`]: hmacCode('email', code),
        [`${path}.emailCodeExpiresAt`]: new Date(now + EMAIL_CODE_TTL_MS),
        [`${path}.emailCodeSentAt`]: new Date(now),
      },
      $inc: { [`${path}.emailSends`]: 1 },
    }
  );
  return { ok: true, retryAfter: EMAIL_RESEND_COOLDOWN_MS / 1000 };
}

// ── Verification ────────────────────────────────────────────────────────────

export type VerifyResult =
  | { ok: true; method: MfaMethod; backupCodesRemaining?: number }
  | { ok: false; code: 'MFA_INVALID_CODE'; attemptsRemaining: number }
  | { ok: false; code: 'MFA_LOCKED'; retryAfter: number }
  | { ok: false; code: 'MFA_METHOD_NOT_ENABLED' | 'MFA_EMAIL_CODE_EXPIRED' };

/** Charges one attempt; the fifth locks all MFA verification for 15 minutes and resets the counter. */
async function recordFailure(userId: string, path: ChallengePath, challenge: IMfaChallenge): Promise<VerifyResult> {
  const updated = await User.findOneAndUpdate(
    { _id: userId, [path]: { $ne: null } },
    { $inc: { [`${path}.attempts`]: 1 } },
    { new: true }
  );
  const attempts = (updated ? challengeAt(updated, path)?.attempts : undefined) ?? challenge.attempts + 1;

  if (attempts >= MFA_MAX_ATTEMPTS) {
    await User.updateOne(
      { _id: userId },
      { $set: { 'mfa.lockedUntil': new Date(Date.now() + MFA_LOCK_MS), [`${path}.attempts`]: 0 } }
    );
    return { ok: false, code: 'MFA_LOCKED', retryAfter: MFA_LOCK_MS / 1000 };
  }
  return { ok: false, code: 'MFA_INVALID_CODE', attemptsRemaining: MFA_MAX_ATTEMPTS - attempts };
}

/**
 * Each method's acceptance is a conditional atomic write, so a code that races itself (TOTP
 * replay, the same email code twice, one backup code from two tabs) is accepted exactly once.
 * The attempt counter and lock are cleared in that same write.
 */
export async function verifyMfaCode(
  user: IUser,
  path: ChallengePath,
  challenge: IMfaChallenge,
  method: MfaMethod,
  code: string
): Promise<VerifyResult> {
  const lockRetryAfter = mfaLockRetryAfter(user);
  if (lockRetryAfter > 0) return { ok: false, code: 'MFA_LOCKED', retryAfter: lockRetryAfter };

  const userId = user._id.toString();
  const onSuccess = { [`${path}.attempts`]: 0, 'mfa.lockedUntil': null };
  const fail = () => recordFailure(userId, path, challenge);

  switch (method) {
    case 'totp': {
      const totp = user.mfa.totp;
      if (!totp) return { ok: false, code: 'MFA_METHOD_NOT_ENABLED' };
      const digits = code.replace(/\s+/g, '');
      if (!/^\d{6}$/.test(digits)) return fail();
      const step = verifyTotp(decryptSecret(totp.secretEnc, userId), digits, { minStep: totp.lastUsedStep });
      if (step === null) return fail();
      const result = await User.updateOne(
        { _id: userId, $or: [{ 'mfa.totp.lastUsedStep': null }, { 'mfa.totp.lastUsedStep': { $lt: step } }] },
        { $set: { 'mfa.totp.lastUsedStep': step, ...onSuccess } }
      );
      return result.modifiedCount === 0 ? fail() : { ok: true, method };
    }

    case 'email': {
      if (!emailCodesActive(user)) return { ok: false, code: 'MFA_METHOD_NOT_ENABLED' };
      const hash = challenge.emailCodeHash;
      if (!hash || !challenge.emailCodeExpiresAt || new Date(challenge.emailCodeExpiresAt).getTime() <= Date.now()) {
        return { ok: false, code: 'MFA_EMAIL_CODE_EXPIRED' };
      }
      if (!safeEqualHex(hmacCode('email', code.replace(/\s+/g, '')), hash)) return fail();
      const result = await User.updateOne(
        { _id: userId, [`${path}.emailCodeHash`]: hash },
        { $set: { [`${path}.emailCodeHash`]: null, ...onSuccess } }
      );
      return result.modifiedCount === 0 ? fail() : { ok: true, method };
    }

    case 'backup': {
      const hash = hmacCode('backup', normaliseBackupCode(code));
      const result = await User.updateOne(
        { _id: userId, 'mfa.backupCodeHashes': hash },
        { $pull: { 'mfa.backupCodeHashes': hash }, $set: onSuccess }
      );
      if (result.modifiedCount === 0) return fail();
      return { ok: true, method, backupCodesRemaining: Math.max(0, (user.mfa.backupCodeHashes?.length ?? 1) - 1) };
    }
  }
}

// ── Trusted devices ─────────────────────────────────────────────────────────

export function findTrustedDevice(user: IUser, token: string | undefined, now: Date = new Date()): ITrustedDevice | null {
  if (!token) return null;
  const tokenHash = hashDeviceToken(token);
  return (
    user.trustedDevices?.find((d) => d.tokenHash === tokenHash && new Date(d.expiresAt).getTime() > now.getTime()) ?? null
  );
}

/** Best-effort bookkeeping — never throws, so callers can fire and forget. */
export async function touchTrustedDevice(userId: string, tokenHash: string): Promise<void> {
  try {
    await User.updateOne(
      { _id: userId, 'trustedDevices.tokenHash': tokenHash },
      { $set: { 'trustedDevices.$.lastUsedAt': new Date() } }
    );
  } catch (error) {
    console.error('Failed to touch trusted device:', error);
  }
}

/** Registers this browser for 30 days and returns the raw token (stored only as a hash). Oldest devices roll off past the cap. */
export async function trustDevice(userId: string): Promise<string> {
  const { token, tokenHash } = newDeviceToken();
  const now = new Date();
  const device: ITrustedDevice = { tokenHash, createdAt: now, lastUsedAt: now, expiresAt: new Date(now.getTime() + DEVICE_TTL_MS) };
  // MongoDB forbids $pull and $push on one path in a single update.
  await User.updateOne({ _id: userId }, { $pull: { trustedDevices: { expiresAt: { $lte: now } } } });
  await User.updateOne(
    { _id: userId },
    { $push: { trustedDevices: { $each: [device], $sort: { createdAt: 1 }, $slice: -MAX_TRUSTED_DEVICES } } }
  );
  return token;
}

export async function clearTrustedDevices(userId: string): Promise<void> {
  await User.updateOne({ _id: userId }, { $set: { trustedDevices: [] } });
}

// ── Backup codes / teardown ─────────────────────────────────────────────────

/** Replaces any existing codes. The plaintext is returned exactly once. */
export async function issueBackupCodes(userId: string): Promise<string[]> {
  const codes = generateBackupCodes(8);
  await User.updateOne(
    { _id: userId },
    { $set: { 'mfa.backupCodeHashes': codes.map((c) => hmacCode('backup', normaliseBackupCode(c))) } }
  );
  return codes;
}
