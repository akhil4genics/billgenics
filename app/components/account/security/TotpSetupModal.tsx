'use client';

import { useCallback, useEffect, useState } from 'react';
import QRCode from 'qrcode';
import toast from 'react-hot-toast';
import { Check, Copy, Smartphone } from 'lucide-react';
import { ApiError, securityApi, stepUpErrorMessage, type MfaStatus } from '@/lib/security';
import { BackupCodesPanel } from './BackupCodesPanel';
import { ModalShell, codeInput, inlineError, primaryButton } from './ModalShell';

const CODE_INPUT_ID = 'totp-confirm-code';

/** Authenticator apps show the shared secret in groups of four. */
const groupSecret = (secret: string) => secret.match(/.{1,4}/g)?.join(' ') ?? secret;

type Phase =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'scan'; secret: string; qr: string | null }
  | { kind: 'backup'; codes: string[] };

/**
 * Enrols an authenticator app: fetch a secret, show it as a QR (plus a typed
 * fallback), then confirm with a live code. Backup codes are minted on the
 * first factor a user adds, so the modal shows them before closing when the
 * confirm response carries them.
 *
 * The parent mounts this only while it is open, so every open starts from a
 * fresh secret and closing discards the secret with the component.
 */
export function TotpSetupModal({
  onClose,
  accessToken,
  onEnabled,
}: {
  onClose: () => void;
  accessToken: string;
  onEnabled: (mfa: MfaStatus) => void;
}) {
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [expired, setExpired] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [copied, setCopied] = useState(false);

  const fetchSetup = useCallback(async (): Promise<Phase> => {
    try {
      const setup = await securityApi.totpSetup(accessToken);
      // Rendered locally: the otpauth URL (which embeds the secret) never leaves the browser.
      const qr = await QRCode.toDataURL(setup.otpauthUrl, { width: 240, margin: 1 }).catch(() => null);
      return { kind: 'scan', secret: setup.secret, qr };
    } catch (err) {
      return { kind: 'error', message: stepUpErrorMessage(err) };
    }
  }, [accessToken]);

  useEffect(() => {
    let cancelled = false;
    fetchSetup().then((next) => {
      if (!cancelled) setPhase(next);
    });
    return () => {
      cancelled = true;
    };
  }, [fetchSetup]);

  const restart = async () => {
    setPhase({ kind: 'loading' });
    setCode('');
    setError('');
    setExpired(false);
    setCopied(false);
    setPhase(await fetchSetup());
  };

  useEffect(() => {
    if (phase.kind === 'scan') document.getElementById(CODE_INPUT_ID)?.focus();
  }, [phase.kind]);

  const copySecret = async () => {
    if (phase.kind !== 'scan') return;
    try {
      await navigator.clipboard.writeText(phase.secret);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error('Could not copy — select the key and copy manually');
    }
  };

  const verify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (verifying) return;
    setError('');
    setVerifying(true);
    try {
      const res = await securityApi.totpConfirm(accessToken, code.trim());
      onEnabled(res.mfa);
      if (res.backupCodes && res.backupCodes.length > 0) {
        setPhase({ kind: 'backup', codes: res.backupCodes });
        return;
      }
      onClose();
    } catch (err) {
      setExpired(err instanceof ApiError && err.code === 'TOTP_SETUP_EXPIRED');
      setError(stepUpErrorMessage(err));
      setCode('');
    } finally {
      setVerifying(false);
    }
  };

  return (
    <ModalShell
      open
      titleId="totp-setup-title"
      title={phase.kind === 'backup' ? 'Save your backup codes' : 'Set up authenticator app'}
      icon={<Smartphone className="h-5 w-5" />}
      locked={verifying}
      onClose={onClose}
    >
      {phase.kind === 'loading' && (
        <div className="flex h-56 items-center justify-center" role="status" aria-label="Loading">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
        </div>
      )}

      {phase.kind === 'error' && (
        <div className="space-y-4 py-4">
          <p role="alert" className={inlineError}>
            {phase.message}
          </p>
          <button type="button" onClick={restart} className={`${primaryButton} w-full`}>
            Try again
          </button>
        </div>
      )}

      {phase.kind === 'scan' && (
        <>
          <p className="mb-5 text-sm text-muted">
            Scan this code with Google Authenticator, 1Password, Authy or any TOTP app, then enter the 6-digit code it
            shows.
          </p>

          <div className="mb-4 flex justify-center">
            {phase.qr ? (
              <div className="rounded-2xl bg-white p-3 shadow-sm">
                {/* A data: URL generated in the browser — next/image adds nothing here. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={phase.qr} alt="QR code for your authenticator app" width={240} height={240} />
              </div>
            ) : (
              <p className="rounded-xl border border-border bg-secondary px-3.5 py-2.5 text-xs text-muted">
                Couldn&apos;t draw the QR code — use the setup key below instead.
              </p>
            )}
          </div>

          <p className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted">Or enter this key manually</p>
          <div className="mb-5 flex items-center gap-2">
            <code className="min-w-0 flex-1 select-all break-all rounded-xl border border-border bg-secondary px-3 py-2.5 font-mono text-sm text-foreground">
              {groupSecret(phase.secret)}
            </code>
            <button
              type="button"
              onClick={copySecret}
              aria-label={copied ? 'Setup key copied' : 'Copy setup key'}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-primary text-white transition-colors hover:bg-primary-hover focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-primary/30"
            >
              {copied ? <Check className="h-4 w-4" aria-hidden /> : <Copy className="h-4 w-4" aria-hidden />}
            </button>
          </div>

          <form onSubmit={verify} className="space-y-4">
            <div>
              <label htmlFor={CODE_INPUT_ID} className="mb-1.5 block text-sm font-medium text-foreground">
                6-digit code
              </label>
              <input
                id={CODE_INPUT_ID}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                disabled={verifying}
                required
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={6}
                placeholder="000000"
                autoComplete="one-time-code"
                className={`${codeInput} text-center font-mono text-lg tracking-[0.35em]`}
              />
            </div>

            <div aria-live="polite">{error && <p className={inlineError}>{error}</p>}</div>

            {expired ? (
              <button type="button" onClick={restart} className={`${primaryButton} w-full`}>
                Start again
              </button>
            ) : (
              <button type="submit" disabled={verifying || code.length < 6} className={`${primaryButton} w-full`}>
                {verifying ? 'Verifying…' : 'Verify and turn on'}
              </button>
            )}
          </form>
        </>
      )}

      {phase.kind === 'backup' && (
        <>
          <p className="mb-5 text-sm text-muted">
            Your authenticator app is on. Keep these codes in case you lose your phone.
          </p>
          <BackupCodesPanel codes={phase.codes} onDone={onClose} />
        </>
      )}
    </ModalShell>
  );
}
