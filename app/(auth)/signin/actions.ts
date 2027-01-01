'use server';

import { headers } from 'next/headers';
import jwt from 'jsonwebtoken';
import { AuthError } from 'next-auth';
import { signIn } from '@/auth';
import { clearDeviceToken, readDeviceToken, writeDeviceToken } from '@/lib/deviceCookie';

/**
 * Password sign-in as Server Actions.
 *
 * NextAuth's `authorize` cannot pause for a second factor or set cookies, so the
 * password step talks to the backend from here. The backend answers with either a
 * 60 s single-use login *ticket* (fully authenticated) or a two-step challenge.
 * Once we hold a ticket, `signIn('credentials', { ticket })` exchanges it for the
 * session — see `auth.ts`. Tickets never reach the browser; the challenge token does
 * (it is purpose-bound and only lets its holder attempt codes for that challenge).
 *
 * Every action returns a plain result object — nothing here throws to the client
 * except Next.js internals (redirects), which must propagate.
 */

export type MfaMethod = 'totp' | 'email' | 'backup';

export type MfaChallenge = {
  challengeToken: string;
  methods: ('totp' | 'email')[];
  emailHint: string | null;
  /** True when the backend already emailed a code (email is the only method). */
  emailCodeSent: boolean;
};

export type MfaErrorCode =
  | 'MFA_INVALID_CODE'
  | 'MFA_LOCKED'
  | 'MFA_CHALLENGE_EXPIRED'
  | 'MFA_NOT_REQUIRED'
  | 'MFA_EMAIL_CODE_EXPIRED'
  | 'MFA_METHOD_NOT_ENABLED'
  | 'EMAIL_CODE_COOLDOWN'
  | 'EMAIL_CODE_LIMIT'
  | 'EMAIL_SEND_FAILED'
  | 'ACCOUNT_LOCKED'
  | 'account_disabled';

export type PasswordSignInResult =
  | { ok: true }
  | { ok: false; error: string }
  | { ok: false; mfaRequired: true; challenge: MfaChallenge };

export type SendEmailCodeResult =
  | { ok: true; retryAfter: number }
  | { ok: false; error: string; code?: MfaErrorCode; retryAfter?: number };

export type VerifyMfaResult =
  | { ok: true; backupCodesRemaining?: number }
  | { ok: false; error: string; code?: MfaErrorCode; attemptsRemaining?: number; retryAfter?: number };

const GENERIC_ERROR = 'An error occurred. Please try again.';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type BackendBody = {
  error?: string;
  code?: MfaErrorCode;
  retryAfter?: number;
  attemptsRemaining?: number;
};

type LoginBody = BackendBody & {
  ticket?: string;
  mfaRequired?: boolean;
  challengeToken?: string;
  methods?: ('totp' | 'email')[];
  emailHint?: string | null;
  emailCodeSent?: boolean;
  deviceTokenRejected?: boolean;
};

type VerifyBody = BackendBody & { ticket?: string; deviceToken?: string; backupCodesRemaining?: number };

/**
 * These calls reach the backend from this server, so on its side the network peer is us, not the
 * person signing in. A 60 s assertion signed with the shared secret names the browser's IP and
 * user agent, which the backend uses for its per-client rate limits and the sign-in activity log
 * (backend/src/lib/loginSecurity.ts). Best-effort: without it the backend falls back to our address.
 */
async function clientContextHeader(): Promise<Record<string, string>> {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) return {};
  try {
    const h = await headers();
    const ip = (h.get('x-forwarded-for') ?? '').split(',')[0].trim().slice(0, 64);
    const ua = (h.get('user-agent') ?? '').slice(0, 300);
    const token = jwt.sign({ purpose: 'client-context', ...(ip ? { ip } : {}), ...(ua ? { ua } : {}) }, secret, {
      algorithm: 'HS256',
      expiresIn: 60,
    });
    return { 'X-Client-Context': token };
  } catch {
    return {};
  }
}

async function backend<T extends BackendBody>(path: string, body: unknown): Promise<{ status: number; data: T }> {
  const base = process.env.BACKEND_URL;
  if (!base) throw new Error('BACKEND_URL is not configured');
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await clientContextHeader()) },
    body: JSON.stringify(body),
    cache: 'no-store',
  });
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data };
}

/** Exchange a backend login ticket for a NextAuth session (sets the session cookie). */
async function establishSession(ticket: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await signIn('credentials', { ticket, redirect: false });
    return { ok: true };
  } catch (err) {
    if (err instanceof AuthError) return { ok: false, error: 'Sign in failed. Please try again.' };
    throw err; // Next.js control-flow errors must propagate
  }
}

export async function passwordSignIn(input: { email: string; password: string }): Promise<PasswordSignInResult> {
  const email = typeof input?.email === 'string' ? input.email.trim().toLowerCase() : '';
  const password = typeof input?.password === 'string' ? input.password : '';
  if (!EMAIL_RE.test(email) || email.length > 254) return { ok: false, error: 'Please enter a valid email address' };
  if (!password || password.length > 200) return { ok: false, error: 'Please enter your password' };

  let login: { status: number; data: LoginBody };
  try {
    const deviceToken = await readDeviceToken();
    login = await backend<LoginBody>('/api/auth/login', { email, password, ...(deviceToken ? { deviceToken } : {}) });
  } catch (err) {
    console.error('passwordSignIn: backend request failed', err instanceof Error ? err.message : 'unknown error');
    return { ok: false, error: GENERIC_ERROR };
  }

  const { status, data } = login;
  if (status !== 200) {
    return { ok: false, error: data.error || (status === 401 ? 'Invalid email or password' : GENERIC_ERROR) };
  }

  if (data.mfaRequired) {
    // A stale/revoked device cookie was presented — drop it so we stop sending it.
    if (data.deviceTokenRejected) await clearDeviceToken();
    if (!data.challengeToken || !Array.isArray(data.methods) || data.methods.length === 0) {
      return { ok: false, error: GENERIC_ERROR };
    }
    return {
      ok: false,
      mfaRequired: true,
      challenge: {
        challengeToken: data.challengeToken,
        methods: data.methods,
        emailHint: data.emailHint ?? null,
        emailCodeSent: data.emailCodeSent === true,
      },
    };
  }

  if (!data.ticket) return { ok: false, error: GENERIC_ERROR };
  return establishSession(data.ticket);
}

export async function sendEmailCode(input: { challengeToken: string }): Promise<SendEmailCodeResult> {
  const challengeToken = typeof input?.challengeToken === 'string' ? input.challengeToken : '';
  if (!challengeToken) return { ok: false, error: GENERIC_ERROR };

  try {
    const { status, data } = await backend<BackendBody & { sent?: boolean }>('/api/auth/mfa/email-code', { challengeToken });
    if (status === 200) return { ok: true, retryAfter: data.retryAfter ?? 30 };
    return { ok: false, error: data.error || GENERIC_ERROR, code: data.code, retryAfter: data.retryAfter };
  } catch (err) {
    console.error('sendEmailCode: backend request failed', err instanceof Error ? err.message : 'unknown error');
    return { ok: false, error: GENERIC_ERROR };
  }
}

export async function verifyMfa(input: {
  challengeToken: string;
  method: MfaMethod;
  code: string;
  rememberDevice: boolean;
}): Promise<VerifyMfaResult> {
  const challengeToken = typeof input?.challengeToken === 'string' ? input.challengeToken : '';
  const method = input?.method;
  const code = typeof input?.code === 'string' ? input.code.trim() : '';
  const rememberDevice = input?.rememberDevice === true;
  if (!challengeToken || !['totp', 'email', 'backup'].includes(method)) return { ok: false, error: GENERIC_ERROR };
  if (code.length < 6 || code.length > 16) return { ok: false, error: 'Enter the code to continue', code: 'MFA_INVALID_CODE' };

  let verify: { status: number; data: VerifyBody };
  try {
    verify = await backend<VerifyBody>('/api/auth/mfa/verify', { challengeToken, method, code, rememberDevice });
  } catch (err) {
    console.error('verifyMfa: backend request failed', err instanceof Error ? err.message : 'unknown error');
    return { ok: false, error: GENERIC_ERROR };
  }

  const { status, data } = verify;
  if (status !== 200) {
    return {
      ok: false,
      error: data.error || GENERIC_ERROR,
      code: data.code,
      attemptsRemaining: data.attemptsRemaining,
      retryAfter: data.retryAfter,
    };
  }
  if (!data.ticket) return { ok: false, error: GENERIC_ERROR };

  if (data.deviceToken) await writeDeviceToken(data.deviceToken);

  const session = await establishSession(data.ticket);
  if (!session.ok) return session;
  return { ok: true, backupCodesRemaining: data.backupCodesRemaining };
}
