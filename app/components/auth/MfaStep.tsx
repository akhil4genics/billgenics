'use client';

import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { sendEmailCode, verifyMfa, type MfaChallenge, type MfaMethod } from '../../(auth)/signin/actions';
import { AuthAlert, FormField, SubmitButton } from './fields';

const CODE_INPUT_ID = 'mfa-code';
const DEFAULT_COOLDOWN = 30;

const linkClass =
  'rounded text-sm font-medium text-primary transition-colors hover:text-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-50';

const withAttempts = (message: string, attemptsRemaining?: number) =>
  typeof attemptsRemaining === 'number' && attemptsRemaining > 0
    ? `${message} ${attemptsRemaining} attempt${attemptsRemaining === 1 ? '' : 's'} left.`
    : message;

const lockedMessage = (message: string, retryAfter?: number) => {
  if (typeof retryAfter !== 'number' || retryAfter <= 0) return message;
  const minutes = Math.ceil(retryAfter / 60);
  return `${message} Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
};

/**
 * Second step of password sign-in: collect a code from the authenticator app,
 * an emailed code, or a backup code, and exchange it for a session.
 *
 * `onDone` runs once the session cookie exists (the server action sets it);
 * `onRestart` sends the user back to the password form with a reason — used for
 * expired/void challenges, which can no longer be answered.
 */
export function MfaStep({
  challenge,
  onDone,
  onRestart,
}: {
  challenge: MfaChallenge;
  onDone: () => void | Promise<void>;
  onRestart: (message: string) => void;
}) {
  const hasTotp = challenge.methods.includes('totp');
  const hasEmail = challenge.methods.includes('email');
  const emailTarget = challenge.emailHint ?? 'your email';

  const [mode, setMode] = useState<MfaMethod>(hasTotp ? 'totp' : 'email');
  const [code, setCode] = useState('');
  const [rememberDevice, setRememberDevice] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [sending, setSending] = useState(false);
  const [locked, setLocked] = useState(false);
  // Whether a code has been emailed for this challenge yet (the backend sends one
  // up front only when email is the sole method).
  const [emailSent, setEmailSent] = useState(challenge.emailCodeSent);
  const [cooldown, setCooldown] = useState(challenge.emailCodeSent ? DEFAULT_COOLDOWN : 0);

  const busy = submitting || sending;
  const cooling = cooldown > 0;

  // Resend cooldown ticker — stops itself at zero and on unmount.
  useEffect(() => {
    if (!cooling) return;
    const id = setInterval(() => setCooldown((s) => (s <= 1 ? 0 : s - 1)), 1000);
    return () => clearInterval(id);
  }, [cooling]);

  // Focus the code box on mount and whenever the method changes.
  useEffect(() => {
    document.getElementById(CODE_INPUT_ID)?.focus();
  }, [mode]);

  const switchTo = (next: MfaMethod) => {
    setMode(next);
    setCode('');
    setError('');
    setNotice('');
  };

  const requestEmailCode = async (opts: { switchMode: boolean }) => {
    if (busy || locked) return;
    setSending(true);
    setError('');
    try {
      const result = await sendEmailCode({ challengeToken: challenge.challengeToken });
      if (result.ok) {
        if (opts.switchMode) switchTo('email');
        setEmailSent(true);
        setCooldown(result.retryAfter > 0 ? result.retryAfter : DEFAULT_COOLDOWN);
        setNotice(`We emailed a new code to ${emailTarget}.`);
        return;
      }
      if (result.code === 'MFA_CHALLENGE_EXPIRED' || result.code === 'MFA_NOT_REQUIRED') {
        onRestart(result.error);
        return;
      }
      if (result.code === 'MFA_LOCKED') {
        setLocked(true);
        setError(lockedMessage(result.error, result.retryAfter));
        return;
      }
      // A cooldown means a code is already on its way — show the email step anyway.
      if (result.code === 'EMAIL_CODE_COOLDOWN') {
        if (opts.switchMode) switchTo('email');
        setEmailSent(true);
        if (result.retryAfter && result.retryAfter > 0) setCooldown(result.retryAfter);
      }
      setError(result.error);
    } catch {
      setError('We could not send that code. Please try again.');
    } finally {
      setSending(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || locked) return;
    setError('');
    setNotice('');
    setSubmitting(true);
    try {
      const result = await verifyMfa({
        challengeToken: challenge.challengeToken,
        method: mode,
        code: code.trim(),
        rememberDevice,
      });

      if (result.ok) {
        if (result.backupCodesRemaining === 0) {
          toast('That was your last backup code — generate new ones in Security settings', {
            icon: '⚠️',
            duration: 8000,
          });
        }
        await onDone();
        return;
      }

      if (
        result.code === 'MFA_CHALLENGE_EXPIRED' ||
        result.code === 'MFA_NOT_REQUIRED' ||
        result.code === 'account_disabled'
      ) {
        onRestart(result.error);
        return;
      }

      if (result.code === 'MFA_LOCKED') {
        setLocked(true);
        setError(lockedMessage(result.error, result.retryAfter));
        return;
      }

      setError(withAttempts(result.error, result.attemptsRemaining));
      setCode('');
      document.getElementById(CODE_INPUT_ID)?.focus();
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const subtitle =
    mode === 'totp'
      ? 'Enter the 6-digit code from your authenticator app to finish signing in.'
      : mode === 'email'
        ? emailSent
          ? `We emailed a 6-digit code to ${emailTarget}. Enter it to finish signing in.`
          : `Send a 6-digit code to ${emailTarget} to finish signing in.`
        : 'Enter one of the backup codes you saved when you set up two-step verification.';

  const isBackup = mode === 'backup';

  return (
    <>
      <div className="mb-7">
        <h1 className="font-display text-2xl font-bold tracking-tight text-foreground sm:text-3xl">
          Two-step verification
        </h1>
        <p className="mt-2 text-sm text-muted">{subtitle}</p>
      </div>

      {error && <AuthAlert type="error">{error}</AuthAlert>}
      {!error && notice && <AuthAlert type="success">{notice}</AuthAlert>}

      <form onSubmit={handleSubmit} className="space-y-5">
        <FormField
          id={CODE_INPUT_ID}
          label={isBackup ? 'Backup code' : 'Verification code'}
          value={code}
          onChange={(e) => setCode(isBackup ? e.target.value : e.target.value.replace(/\D/g, ''))}
          disabled={locked || submitting}
          required
          type="text"
          spellCheck={false}
          autoCapitalize="none"
          autoCorrect="off"
          {...(isBackup
            ? { maxLength: 16, placeholder: 'xxxxx-xxxxx', autoComplete: 'off' }
            : {
                inputMode: 'numeric' as const,
                pattern: '[0-9]*',
                maxLength: 6,
                placeholder: '000000',
                autoComplete: 'one-time-code',
              })}
        />

        <label className="flex cursor-pointer items-start gap-2.5 text-sm text-muted">
          <input
            type="checkbox"
            checked={rememberDevice}
            onChange={(e) => setRememberDevice(e.target.checked)}
            disabled={locked || submitting}
            className="mt-0.5 h-4 w-4 shrink-0 rounded border-border accent-primary"
          />
          <span>
            <span className="font-medium text-foreground">Trust this browser for 30 days</span>
            <span className="block text-xs">Only tick this on a device that belongs to you.</span>
          </span>
        </label>

        <SubmitButton
          loading={submitting}
          loadingText="Verifying…"
          disabled={locked || code.trim().length < 6}
        >
          Verify and sign in
        </SubmitButton>
      </form>

      <div className="mt-6 flex flex-col items-start gap-3">
        {mode !== 'email' && hasEmail && (
          <button
            type="button"
            onClick={() => requestEmailCode({ switchMode: true })}
            disabled={busy || locked}
            className={linkClass}
          >
            {sending ? 'Sending…' : 'Email me a code instead'}
          </button>
        )}
        {mode === 'email' && (
          <button
            type="button"
            onClick={() => requestEmailCode({ switchMode: false })}
            disabled={busy || cooling || locked}
            className={linkClass}
          >
            {cooling ? `Resend code in ${cooldown}s` : sending ? 'Sending…' : emailSent ? 'Resend code' : 'Send code'}
          </button>
        )}
        {mode !== 'totp' && hasTotp && (
          <button type="button" onClick={() => switchTo('totp')} disabled={busy} className={linkClass}>
            Use an authenticator app
          </button>
        )}
        {mode !== 'backup' && (
          <button type="button" onClick={() => switchTo('backup')} disabled={busy} className={linkClass}>
            Use a backup code
          </button>
        )}
        <button
          type="button"
          onClick={() => onRestart('')}
          className="rounded text-sm text-muted transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          Back to sign in
        </button>
      </div>
    </>
  );
}
