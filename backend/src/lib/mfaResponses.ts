import type { Response } from 'express';
import type { SendEmailCodeResult, VerifyResult } from '../services/mfa.service';

/**
 * HTTP mapping for mfa.service results, shared by sign-in (/api/auth/mfa/*) and step-up
 * (/api/user/security/*) so both surfaces speak the same `{ code, error }` dialect.
 */

export function lockedMessage(retryAfter: number): string {
  const minutes = Math.max(1, Math.ceil(retryAfter / 60));
  return `Too many incorrect codes. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
}

export function sendMfaLocked(res: Response, retryAfter: number): void {
  res.status(429).json({ code: 'MFA_LOCKED', error: lockedMessage(retryAfter), retryAfter });
}

export function sendVerifyFailure(res: Response, result: Exclude<VerifyResult, { ok: true }>): void {
  switch (result.code) {
    case 'MFA_INVALID_CODE':
      res.status(401).json({ code: result.code, error: "That code isn't right.", attemptsRemaining: result.attemptsRemaining });
      return;
    case 'MFA_LOCKED':
      sendMfaLocked(res, result.retryAfter);
      return;
    case 'MFA_METHOD_NOT_ENABLED':
      res.status(400).json({ code: result.code, error: 'That verification method is not enabled on this account.' });
      return;
    case 'MFA_EMAIL_CODE_EXPIRED':
      res.status(401).json({ code: result.code, error: 'That email code has expired. Request a new one.' });
      return;
  }
}

export function sendEmailCodeFailure(res: Response, result: Exclude<SendEmailCodeResult, { ok: true }>): void {
  switch (result.code) {
    case 'MFA_METHOD_NOT_ENABLED':
      res.status(400).json({ code: result.code, error: 'Email verification is not enabled on this account.' });
      return;
    case 'EMAIL_CODE_COOLDOWN':
      res.status(429).json({ code: result.code, error: 'Please wait before requesting another code.', retryAfter: result.retryAfter });
      return;
    case 'EMAIL_CODE_LIMIT':
      res.status(429).json({
        code: result.code,
        error: 'Too many codes requested. Use your authenticator or a backup code, or try again later.',
      });
      return;
    case 'EMAIL_SEND_FAILED':
      res.status(502).json({ code: result.code, error: "We couldn't send the code. Use your authenticator or a backup code." });
      return;
  }
}
