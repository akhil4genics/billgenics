/**
 * Recognising the backend's "this account may no longer use the app" answers
 * (the account gate on the protected API routes). Pure — the component that acts on
 * them is app/components/auth/AccountGuard.tsx.
 */

/** Backend code → the `?error=` value the sign-in page explains. */
const SIGN_IN_ERROR = {
  ACCOUNT_NOT_FOUND: 'account_removed',
  ACCOUNT_DISABLED: 'account_disabled',
  EMAIL_NOT_VERIFIED: 'email_unverified',
} as const;

export type AccountBlockError = (typeof SIGN_IN_ERROR)[keyof typeof SIGN_IN_ERROR];

/** The sign-in error for a response that says the account is gone / deactivated / unverified, else null. */
export function accountBlockError(status: number, body: unknown): AccountBlockError | null {
  if (status !== 401 && status !== 403) return null;
  const code = body && typeof body === 'object' ? (body as { code?: unknown }).code : undefined;
  if (typeof code !== 'string' || !Object.prototype.hasOwnProperty.call(SIGN_IN_ERROR, code)) return null;
  const error = SIGN_IN_ERROR[code as keyof typeof SIGN_IN_ERROR];
  // The gate answers 401 only for a missing account and 403 for the other two.
  return (error === 'account_removed') === (status === 401) ? error : null;
}

/** Whether `input` (a fetch target) is a call to our backend API rather than S3, NextAuth or a page. */
export function isBackendApiCall(input: unknown, apiBase: string, origin: string): boolean {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as { url?: string })?.url;
  if (typeof raw !== 'string') return false;
  let url: URL;
  try {
    url = new URL(raw, origin);
  } catch {
    return false;
  }
  const base = new URL(apiBase || origin, origin);
  return url.origin === base.origin && url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/auth/');
}
