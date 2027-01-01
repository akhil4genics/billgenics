'use client';

import { useEffect, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { securityApi, stepUpErrorMessage, type MfaStatus, type StepUp } from '@/lib/security';
import { ModalShell, codeInput, dangerButton, inlineError, inlineNotice, primaryButton, secondaryButton } from './ModalShell';

const CODE_INPUT_ID = 'step-up-code';
const DEFAULT_COOLDOWN = 30;

const METHOD_LABELS: Record<StepUp['method'], string> = {
  totp: 'Authenticator',
  email: 'Email code',
  backup: 'Backup code',
};

/**
 * Re-verifies the user with a factor they already have before a change that
 * weakens (or replaces) their two-step setup, or deletes the account.
 *
 * `onConfirm` performs the actual API call and is expected to *throw* on
 * failure — the dialog then stays open and renders the reason inline.
 *
 * The parent mounts this only while a step-up is in progress, so each use
 * starts with clean state.
 */
export function StepUpDialog({
  title,
  description,
  mfa,
  accessToken,
  confirmLabel = 'Confirm',
  destructive = false,
  onConfirm,
  onClose,
}: {
  title: string;
  description: string;
  mfa: MfaStatus;
  accessToken: string;
  confirmLabel?: string;
  destructive?: boolean;
  onConfirm: (stepUp: StepUp) => Promise<void>;
  onClose: () => void;
}) {
  // Captured once: the available factors must not shift under the user mid-dialog.
  const [methods] = useState<StepUp['method'][]>(() => {
    const list: StepUp['method'][] = [];
    if (mfa.totp) list.push('totp');
    if (mfa.email) list.push('email');
    if (mfa.backupCodesRemaining > 0 || list.length === 0) list.push('backup');
    return list;
  });

  const [method, setMethod] = useState<StepUp['method']>(methods[0]);
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [cooldown, setCooldown] = useState(0);
  const [sending, setSending] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const busy = sending || submitting;
  const cooling = cooldown > 0;
  const isBackup = method === 'backup';

  useEffect(() => {
    if (!cooling) return;
    const id = setInterval(() => setCooldown((s) => (s <= 1 ? 0 : s - 1)), 1000);
    return () => clearInterval(id);
  }, [cooling]);

  useEffect(() => {
    document.getElementById(CODE_INPUT_ID)?.focus();
  }, [method]);

  const sendCode = async () => {
    if (busy) return;
    setSending(true);
    setError('');
    try {
      const res = await securityApi.sendStepUpEmailCode(accessToken);
      setCooldown(res.retryAfter > 0 ? res.retryAfter : DEFAULT_COOLDOWN);
      setNotice('Code sent — check your inbox.');
      document.getElementById(CODE_INPUT_ID)?.focus();
    } catch (err) {
      setError(stepUpErrorMessage(err));
    } finally {
      setSending(false);
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError('');
    setSubmitting(true);
    try {
      await onConfirm({ method, code: code.trim() });
    } catch (err) {
      setError(stepUpErrorMessage(err));
      setCode('');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalShell
      open
      titleId="step-up-title"
      title={title}
      icon={<ShieldAlert className="h-5 w-5" />}
      iconTone={destructive ? 'danger' : 'primary'}
      locked={busy}
      onClose={onClose}
    >
      <p className="mb-5 text-sm text-muted">{description}</p>

      {methods.length > 1 && (
        <div className="mb-4 flex gap-2" role="group" aria-label="Verification method">
          {methods.map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={method === m}
              disabled={busy}
              onClick={() => {
                setMethod(m);
                setCode('');
                setError('');
                setNotice('');
              }}
              className={`min-h-[40px] flex-1 rounded-xl border px-3 py-2 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-60 ${
                method === m
                  ? 'border-primary bg-primary/10 text-primary'
                  : 'border-border bg-card text-muted hover:bg-secondary hover:text-foreground'
              }`}
            >
              {METHOD_LABELS[m]}
            </button>
          ))}
        </div>
      )}

      {method === 'email' && (
        <button type="button" onClick={sendCode} disabled={busy || cooling} className={`${secondaryButton} mb-4 w-full`}>
          {cooling ? `Resend in ${cooldown}s` : sending ? 'Sending…' : 'Email me a code'}
        </button>
      )}

      <form onSubmit={submit} className="space-y-4">
        <div>
          <label htmlFor={CODE_INPUT_ID} className="mb-1.5 block text-sm font-medium text-foreground">
            {isBackup ? 'Backup code' : 'Verification code'}
          </label>
          <input
            id={CODE_INPUT_ID}
            value={code}
            onChange={(e) => setCode(isBackup ? e.target.value : e.target.value.replace(/\D/g, ''))}
            disabled={submitting}
            required
            type="text"
            spellCheck={false}
            autoCapitalize="none"
            autoCorrect="off"
            className={codeInput}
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
        </div>

        <div aria-live="polite">
          {error ? <p className={inlineError}>{error}</p> : notice ? <p className={inlineNotice}>{notice}</p> : null}
        </div>

        <div className="flex flex-col-reverse gap-2 sm:flex-row">
          <button type="button" onClick={onClose} disabled={busy} className={`${secondaryButton} flex-1`}>
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy || code.trim().length < 6}
            className={`${destructive ? dangerButton : primaryButton} flex-1`}
          >
            {submitting ? 'Verifying…' : confirmLabel}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}
