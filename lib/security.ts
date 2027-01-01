/**
 * Client helper for the account-security endpoints: two-step verification (MFA)
 * settings, password change, account deletion and the sign-in activity log.
 *
 * Every call needs the NextAuth `accessToken`. Mutations that change *which*
 * factors protect the account (and account deletion) require a step-up: a fresh
 * code from a factor the user already has (`StepUp`). Non-2xx responses throw an
 * `ApiError` carrying the backend's machine code so callers can render
 * `stepUpErrorMessage(err)`.
 */

import { apiUrl, authHeaders } from './api';

export type MfaStatus = {
  enabled: boolean;
  totp: boolean;
  email: boolean;
  backupCodesRemaining: number;
  totpEnabledAt: string | null;
};

export type StepUp = { method: 'totp' | 'email' | 'backup'; code: string };

export type SignInActivityStatus =
  | 'success'
  | 'failure'
  | 'locked'
  | 'challenged'
  | 'challenge_passed'
  | 'challenge_failed';

export type SignInActivity = {
  ipAddress?: string;
  country?: string;
  userAgent?: string;
  status: SignInActivityStatus;
  timestamp: string;
};

export class ApiError extends Error {
  status: number;
  code?: string;
  attemptsRemaining?: number;
  retryAfter?: number;

  constructor(
    status: number,
    message: string,
    extra?: { code?: string; attemptsRemaining?: number; retryAfter?: number }
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = extra?.code;
    this.attemptsRemaining = extra?.attemptsRemaining;
    this.retryAfter = extra?.retryAfter;
  }
}

type ErrorBody = {
  error?: string;
  message?: string;
  code?: string;
  attemptsRemaining?: number;
  retryAfter?: number;
};

async function request<T>(
  path: string,
  accessToken: string,
  init?: { method?: string; body?: unknown }
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(apiUrl(path), {
      method: init?.method ?? 'GET',
      headers: await authHeaders(accessToken),
      cache: 'no-store',
      ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
  } catch {
    throw new ApiError(0, 'Network error. Check your connection and try again.');
  }

  const data = (await res.json().catch(() => ({}))) as ErrorBody & Record<string, unknown>;
  if (!res.ok) {
    throw new ApiError(res.status, data.error || 'Something went wrong. Please try again.', {
      code: data.code,
      attemptsRemaining: data.attemptsRemaining,
      retryAfter: data.retryAfter,
    });
  }
  return data as T;
}

const stepUpBody = (stepUp?: StepUp) => (stepUp ? { method: stepUp.method, code: stepUp.code } : {});

export const securityApi = {
  async status(accessToken: string): Promise<MfaStatus> {
    const data = await request<{ mfa: MfaStatus }>('/api/user/security', accessToken);
    return data.mfa;
  },

  totpSetup(accessToken: string): Promise<{ secret: string; otpauthUrl: string }> {
    return request('/api/user/security/totp/setup', accessToken, { method: 'POST', body: {} });
  },

  totpConfirm(accessToken: string, code: string): Promise<{ mfa: MfaStatus; backupCodes?: string[] }> {
    return request('/api/user/security/totp/confirm', accessToken, { method: 'POST', body: { code } });
  },

  totpDisable(accessToken: string, stepUp: StepUp): Promise<{ mfa: MfaStatus }> {
    return request('/api/user/security/totp', accessToken, { method: 'DELETE', body: stepUpBody(stepUp) });
  },

  setEmail(accessToken: string, enabled: boolean, stepUp?: StepUp): Promise<{ mfa: MfaStatus; backupCodes?: string[] }> {
    return request('/api/user/security/email', accessToken, {
      method: 'POST',
      body: { enabled, ...stepUpBody(stepUp) },
    });
  },

  regenerateBackupCodes(accessToken: string, stepUp: StepUp): Promise<{ mfa: MfaStatus; backupCodes: string[] }> {
    return request('/api/user/security/backup-codes', accessToken, { method: 'POST', body: stepUpBody(stepUp) });
  },

  sendStepUpEmailCode(accessToken: string): Promise<{ sent: true; retryAfter: number }> {
    return request('/api/user/security/step-up/email-code', accessToken, { method: 'POST', body: {} });
  },

  /** Changes the password. Other browsers lose their "skip two-step" trust. */
  changePassword(
    accessToken: string,
    currentPassword: string,
    newPassword: string
  ): Promise<{ success: true; message?: string }> {
    return request('/api/user/password', accessToken, { method: 'POST', body: { currentPassword, newPassword } });
  },

  /**
   * Deletes the account (DELETE /api/user), confirmed with a current two-step code — every
   * account has one (emailed codes at least). Admin accounts are refused (`ADMIN_ACCOUNT`).
   */
  deleteAccount(accessToken: string, stepUp: StepUp): Promise<{ deleted: true }> {
    return request('/api/user', accessToken, { method: 'DELETE', body: stepUpBody(stepUp) });
  },

  /** Recent sign-in events, newest first. */
  async sessions(accessToken: string): Promise<SignInActivity[]> {
    const data = await request<{ data?: { recentActivity?: SignInActivity[] } }>('/api/auth/sessions', accessToken);
    return Array.isArray(data.data?.recentActivity) ? data.data.recentActivity : [];
  },
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Maps an `ApiError` (or anything else) to copy we can show next to a code input. */
export function stepUpErrorMessage(err: unknown): string {
  if (!(err instanceof ApiError)) {
    return err instanceof Error && err.message ? err.message : 'Something went wrong. Please try again.';
  }

  switch (err.code) {
    case 'MFA_INVALID_CODE': {
      const base = "That code isn't right. Please try again.";
      return typeof err.attemptsRemaining === 'number' && err.attemptsRemaining > 0
        ? `${base} ${plural(err.attemptsRemaining, 'attempt')} left.`
        : base;
    }
    case 'MFA_LOCKED': {
      const minutes = typeof err.retryAfter === 'number' && err.retryAfter > 0 ? Math.ceil(err.retryAfter / 60) : 0;
      return minutes > 0
        ? `Too many incorrect codes. Try again in ${plural(minutes, 'minute')}.`
        : 'Too many incorrect codes. Try again in a few minutes.';
    }
    case 'MFA_EMAIL_CODE_EXPIRED':
      return 'That code has expired. Send a new one.';
    case 'MFA_METHOD_NOT_ENABLED':
      return "That verification method isn't enabled on your account.";
    case 'EMAIL_CODE_COOLDOWN': {
      const seconds = typeof err.retryAfter === 'number' && err.retryAfter > 0 ? err.retryAfter : 0;
      return seconds > 0
        ? `Please wait ${plural(seconds, 'second')} before asking for another code.`
        : 'Please wait a moment before asking for another code.';
    }
    case 'EMAIL_CODE_LIMIT':
      return "You've requested too many codes. Try again later.";
    case 'EMAIL_SEND_FAILED':
      return "We couldn't send that email. Please try again.";
    case 'TOTP_SETUP_EXPIRED':
      return 'This setup has expired. Start again to get a new QR code.';
    case 'TOTP_ALREADY_ENABLED':
      return 'An authenticator app is already set up on this account.';
    case 'ADMIN_ACCOUNT':
      return err.message || "Administrator accounts can't be deleted here.";
    default:
      return err.message || 'Something went wrong. Please try again.';
  }
}
