'use client';

import { signOut, useSession } from 'next-auth/react';
import { useState, type ReactNode } from 'react';
import toast from 'react-hot-toast';
import useSWR from 'swr';
import {
  History,
  KeyRound,
  Mail,
  ShieldCheck,
  Smartphone,
  Trash2,
  LifeBuoy,
  type LucideIcon,
} from 'lucide-react';
import { AccountShell } from '@/components/account/AccountShell';
import { Card, SkeletonBlock } from '@/components/account/cards';
import { BackupCodesModal } from '@/components/account/security/BackupCodesModal';
import { dangerButton, primaryButton, secondaryButton } from '@/components/account/security/ModalShell';
import { StepUpDialog } from '@/components/account/security/StepUpDialog';
import { TotpSetupModal } from '@/components/account/security/TotpSetupModal';
import { PasswordField, PasswordRequirements } from '@/components/auth/fields';
import {
  securityApi,
  stepUpErrorMessage,
  type MfaStatus,
  type SignInActivity,
  type SignInActivityStatus,
  type StepUp,
} from '@/lib/security';

/** Which step-up-protected change the dialog is currently collecting a code for. */
type Intent = 'disable-totp' | 'disable-email' | 'regenerate-codes' | 'delete-account';

type Tone = 'success' | 'warning' | 'danger' | 'muted';

const ACTIVITY_PREVIEW = 8;

const INTENT_COPY: Record<Intent, { title: string; description: string; confirmLabel: string; destructive: boolean }> = {
  'disable-totp': {
    title: 'Remove authenticator app',
    description: 'Enter a current code to confirm it’s you before removing this method.',
    confirmLabel: 'Remove',
    destructive: true,
  },
  'disable-email': {
    title: 'Turn off email codes',
    description: 'Enter a current code to confirm it’s you before removing this method.',
    confirmLabel: 'Turn off',
    destructive: true,
  },
  'regenerate-codes': {
    title: 'Generate new backup codes',
    description: 'Enter a current code to confirm it’s you. Your existing backup codes stop working.',
    confirmLabel: 'Generate',
    destructive: false,
  },
  'delete-account': {
    title: 'Delete your account',
    description:
      'Enter a current code to confirm it’s you. Your account, bills, receipts, recurring schedules and your part in shared events will be permanently deleted. This can’t be undone.',
    confirmLabel: 'Delete account',
    destructive: true,
  },
};

const ACTIVITY_COPY: Record<SignInActivityStatus, { label: string; tone: Tone }> = {
  success: { label: 'Signed in', tone: 'success' },
  challenge_passed: { label: 'Code accepted', tone: 'success' },
  challenged: { label: 'Code requested', tone: 'muted' },
  failure: { label: 'Wrong password', tone: 'warning' },
  challenge_failed: { label: 'Wrong code', tone: 'warning' },
  locked: { label: 'Locked out', tone: 'danger' },
};

const TONE_CLASS: Record<Tone, string> = {
  success: 'bg-success/10 text-success',
  warning: 'bg-warning/15 text-foreground',
  danger: 'bg-danger/10 text-danger',
  muted: 'bg-secondary text-muted',
};

const formatDate = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString('en-AU', { year: 'numeric', month: 'long', day: 'numeric' }) : 'an unknown date';

function formatWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Unknown time';
  return date.toLocaleString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** "Chrome on macOS" from a user-agent string — a hint for the reader, not a security signal. */
function describeDevice(userAgent?: string): string {
  if (!userAgent) return 'Unknown device';
  const browser = /Edg\//.test(userAgent)
    ? 'Edge'
    : /OPR\/|Opera/.test(userAgent)
      ? 'Opera'
      : /Firefox\//.test(userAgent)
        ? 'Firefox'
        : /Chrome\/|CriOS\//.test(userAgent)
          ? 'Chrome'
          : /Safari\//.test(userAgent)
            ? 'Safari'
            : null;
  const os = /iPhone|iPad|iPod/.test(userAgent)
    ? 'iOS'
    : /Android/.test(userAgent)
      ? 'Android'
      : /Windows/.test(userAgent)
        ? 'Windows'
        : /Mac OS X|Macintosh/.test(userAgent)
          ? 'macOS'
          : /Linux/.test(userAgent)
            ? 'Linux'
            : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? os ?? 'Unknown device';
}

function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className={`inline-flex shrink-0 items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ${TONE_CLASS[tone]}`}>
      {children}
    </span>
  );
}

function SectionHeader({
  icon: Icon,
  title,
  subtitle,
  tone = 'primary',
  aside,
}: {
  icon: LucideIcon;
  title: string;
  subtitle: string;
  tone?: 'primary' | 'danger';
  aside?: ReactNode;
}) {
  return (
    <div className="mb-4 flex items-start justify-between gap-3">
      <div className="flex min-w-0 items-center gap-3">
        <span
          className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
            tone === 'danger' ? 'bg-danger/10 text-danger' : 'bg-primary/10 text-primary'
          }`}
        >
          <Icon className="h-5 w-5" aria-hidden />
        </span>
        <div className="min-w-0">
          <h2 className="font-display text-base font-bold text-foreground">{title}</h2>
          <p className="text-xs text-muted">{subtitle}</p>
        </div>
      </div>
      {aside}
    </div>
  );
}

function Switch({
  on,
  busy,
  label,
  onToggle,
}: {
  on: boolean;
  busy: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={busy}
      onClick={onToggle}
      className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-primary/30 disabled:cursor-not-allowed disabled:opacity-60 ${
        on ? 'bg-primary' : 'bg-border'
      }`}
    >
      <span
        className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${
          on ? 'translate-x-6' : 'translate-x-1'
        }`}
      />
    </button>
  );
}

const rowClass = 'flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between';

/* ─── Change password ─────────────────────────────────────────────────────── */
function ChangePasswordForm({ accessToken }: { accessToken: string }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const strong = next.length >= 8 && /[A-Z]/.test(next) && /[a-z]/.test(next) && /[0-9]/.test(next);
  const mismatch = confirm.length > 0 && confirm !== next;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setError('');
    if (!strong) {
      setError('Your new password needs at least 8 characters, with an uppercase letter, a lowercase letter and a number.');
      return;
    }
    if (next !== confirm) {
      setError('The new passwords don’t match.');
      return;
    }
    if (next === current) {
      setError('Choose a password that’s different from your current one.');
      return;
    }
    setSaving(true);
    try {
      await securityApi.changePassword(accessToken, current, next);
      setCurrent('');
      setNext('');
      setConfirm('');
      toast.success('Password changed');
    } catch (err) {
      setError(stepUpErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      <PasswordField
        label="Current password"
        autoComplete="current-password"
        value={current}
        onChange={(e) => setCurrent(e.target.value)}
        disabled={saving}
        required
      />
      <div>
        <PasswordField
          label="New password"
          autoComplete="new-password"
          value={next}
          onChange={(e) => setNext(e.target.value)}
          disabled={saving}
          required
        />
        <PasswordRequirements value={next} />
      </div>
      <PasswordField
        label="Confirm new password"
        autoComplete="new-password"
        value={confirm}
        onChange={(e) => setConfirm(e.target.value)}
        error={mismatch ? 'Passwords don’t match' : undefined}
        disabled={saving}
        required
      />

      <div aria-live="polite">
        {error && (
          <p role="alert" className="rounded-xl border border-danger/25 bg-danger/8 px-3.5 py-2.5 text-sm text-danger">
            {error}
          </p>
        )}
      </div>

      <div className={rowClass}>
        <p className="text-xs text-muted">
          Changing your password ends the “trusted for 30 days” status of your other browsers — they’ll be asked for a
          code the next time they sign in.
        </p>
        <button type="submit" disabled={saving || !current || !next || !confirm} className={primaryButton}>
          {saving ? 'Saving…' : 'Change password'}
        </button>
      </div>
    </form>
  );
}

/* ─── Recent sign-in activity ─────────────────────────────────────────────── */
function ActivityList({ activity }: { activity: SignInActivity[] }) {
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? activity : activity.slice(0, ACTIVITY_PREVIEW);

  if (activity.length === 0) {
    return <p className="text-sm text-muted">No sign-in activity recorded yet.</p>;
  }

  return (
    <>
      <ul className="divide-y divide-border">
        {shown.map((event, i) => {
          const copy = ACTIVITY_COPY[event.status] ?? { label: event.status, tone: 'muted' as const };
          const where = [event.country, event.ipAddress].filter(Boolean).join(' · ');
          return (
            <li key={`${event.timestamp}-${i}`} className="flex items-start justify-between gap-3 py-3 first:pt-0 last:pb-0">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-foreground">{describeDevice(event.userAgent)}</p>
                <p className="mt-0.5 truncate text-xs text-muted">
                  {formatWhen(event.timestamp)}
                  {where && ` · ${where}`}
                </p>
              </div>
              <Badge tone={copy.tone}>{copy.label}</Badge>
            </li>
          );
        })}
      </ul>
      {activity.length > ACTIVITY_PREVIEW && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className="mt-4 rounded text-sm font-medium text-primary hover:text-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          {expanded ? 'Show less' : `Show all ${activity.length}`}
        </button>
      )}
    </>
  );
}

/* ─── Page ────────────────────────────────────────────────────────────────── */
export default function SecurityPage() {
  const { data: session, status } = useSession();
  const accessToken = session?.accessToken ?? '';
  const userId = session?.user?.id;
  const isAdmin = session?.user?.adminUser === true;

  const [totpModalOpen, setTotpModalOpen] = useState(false);
  const [intent, setIntent] = useState<Intent | null>(null);
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);
  const [emailBusy, setEmailBusy] = useState(false);
  // Once the account is deleted nothing may refetch: the API would answer "account not found".
  const [deleted, setDeleted] = useState(false);

  const ready = status === 'authenticated' && !!accessToken && !!userId && !deleted;

  // Keyed on the user id (never the token); the token is only read by the fetcher.
  const security = useSWR<MfaStatus>(ready ? ['security-status', userId] : null, () => securityApi.status(accessToken), {
    revalidateOnFocus: false,
  });
  const sessions = useSWR<SignInActivity[]>(
    ready ? ['security-sessions', userId] : null,
    () => securityApi.sessions(accessToken),
    { revalidateOnFocus: false }
  );

  const mfa = security.data ?? null;
  const setMfa = (next: MfaStatus) => security.mutate(next, { revalidate: false });

  const enableEmail = async () => {
    setEmailBusy(true);
    try {
      const res = await securityApi.setEmail(accessToken, true);
      await setMfa(res.mfa);
      toast.success('Email codes turned on');
      if (res.backupCodes && res.backupCodes.length > 0) setBackupCodes(res.backupCodes);
    } catch (err) {
      toast.error(stepUpErrorMessage(err));
    } finally {
      setEmailBusy(false);
    }
  };

  /** Runs inside StepUpDialog — must throw on failure so the dialog can stay open. */
  const confirmStepUp = async (stepUp: StepUp) => {
    if (intent === 'delete-account') {
      await securityApi.deleteAccount(accessToken, stepUp);
      // The backend has already deleted the account; drop the session and leave.
      setDeleted(true);
      await signOut({ callbackUrl: '/signin?deleted=1' });
      return;
    }
    if (intent === 'disable-totp') {
      const res = await securityApi.totpDisable(accessToken, stepUp);
      await setMfa(res.mfa);
      toast.success('Authenticator app removed');
    } else if (intent === 'disable-email') {
      const res = await securityApi.setEmail(accessToken, false, stepUp);
      await setMfa(res.mfa);
      toast.success('Email codes turned off');
    } else if (intent === 'regenerate-codes') {
      const res = await securityApi.regenerateBackupCodes(accessToken, stepUp);
      await setMfa(res.mfa);
      toast.success('New backup codes generated');
      setBackupCodes(res.backupCodes);
    }
    setIntent(null);
  };

  const intentCopy = intent ? INTENT_COPY[intent] : null;
  // `deleted` keeps the skeleton up while the sign-out redirect is in flight.
  const loading = deleted || status === 'loading' || (ready && security.isLoading);
  const backupTone: Tone = !mfa || mfa.backupCodesRemaining === 0 ? 'danger' : mfa.backupCodesRemaining <= 2 ? 'warning' : 'muted';

  return (
    <AccountShell>
      <div className="mx-auto max-w-3xl">
        <div className="mb-6">
          <h1 className="font-display text-2xl font-bold tracking-tight text-foreground sm:text-3xl">Security</h1>
          <p className="mt-1 text-sm text-muted">
            Manage two-step verification, your password and who has signed in to your account.
          </p>
        </div>

        <div className="space-y-6">
          {loading ? (
            <div className="space-y-6" role="status" aria-label="Loading security settings">
              {Array.from({ length: 3 }).map((_, i) => (
                <SkeletonBlock key={i} className="h-36 !rounded-3xl" />
              ))}
            </div>
          ) : !mfa ? (
            <Card>
              <div className={rowClass}>
                <p className="text-sm text-muted">We couldn&apos;t load your security settings.</p>
                <button type="button" onClick={() => security.mutate()} className={secondaryButton}>
                  Retry
                </button>
              </div>
            </Card>
          ) : (
            <>
              {/* Summary */}
              <Card>
                <SectionHeader
                  icon={ShieldCheck}
                  title="Two-step verification"
                  subtitle="An extra check after your password"
                  aside={<Badge tone="success">Always on</Badge>}
                />
                <p className="text-sm leading-relaxed text-muted">
                  Every BillGenics account is protected: when you sign in from a browser we don&apos;t recognise,
                  we&apos;ll ask for a code as well as your password, so a stolen password isn&apos;t enough to get in.
                  Browsers you choose to trust are remembered for 30 days.
                </p>
              </Card>

              {/* Authenticator app */}
              <Card>
                <SectionHeader
                  icon={Smartphone}
                  title="Authenticator app"
                  subtitle="Codes from an app on your phone — the safest option"
                  aside={<Badge tone={mfa.totp ? 'success' : 'muted'}>{mfa.totp ? 'On' : 'Off'}</Badge>}
                />
                {mfa.totp ? (
                  <div className={rowClass}>
                    <p className="text-sm text-foreground">
                      Added on <span className="font-semibold">{formatDate(mfa.totpEnabledAt)}</span>
                    </p>
                    <button type="button" onClick={() => setIntent('disable-totp')} className={secondaryButton}>
                      Remove
                    </button>
                  </div>
                ) : (
                  <div className={rowClass}>
                    <p className="text-sm text-muted">
                      Scan a QR code with Google Authenticator, 1Password or Authy and enter the 6-digit code it shows
                      when you sign in.
                    </p>
                    <button type="button" onClick={() => setTotpModalOpen(true)} className={`${primaryButton} shrink-0`}>
                      Set up
                    </button>
                  </div>
                )}
              </Card>

              {/* Email codes */}
              <Card>
                <SectionHeader
                  icon={Mail}
                  title="Email codes"
                  subtitle={`We email a one-time code to ${session?.user?.email ?? 'your address'}`}
                  aside={!mfa.totp ? <Badge tone="success">On</Badge> : undefined}
                />
                <div className={rowClass}>
                  <p className="text-sm text-muted">
                    {mfa.totp
                      ? 'Handy as a fallback, but less secure than an authenticator app.'
                      : 'This is how we verify you today. Set up an authenticator app if you’d rather not use email codes — you can turn these off once it’s added.'}
                  </p>
                  {mfa.totp && (
                    <Switch
                      on={mfa.email}
                      busy={emailBusy}
                      label="Email codes"
                      onToggle={() => (mfa.email ? setIntent('disable-email') : enableEmail())}
                    />
                  )}
                </div>
              </Card>

              {/* Backup codes */}
              {(mfa.totp || mfa.backupCodesRemaining > 0) && (
                <Card>
                  <SectionHeader
                    icon={LifeBuoy}
                    title="Backup codes"
                    subtitle="Single-use codes for when you lose your phone"
                    aside={
                      <Badge tone={backupTone}>
                        {mfa.backupCodesRemaining} {mfa.backupCodesRemaining === 1 ? 'code' : 'codes'} left
                      </Badge>
                    }
                  />
                  <div className={rowClass}>
                    <p className="text-sm text-muted">
                      Codes are shown once, when they&apos;re generated. Generating new codes replaces the ones you have
                      now.
                    </p>
                    <button type="button" onClick={() => setIntent('regenerate-codes')} className={`${secondaryButton} shrink-0`}>
                      Generate new codes
                    </button>
                  </div>
                </Card>
              )}
            </>
          )}

          {/* Password */}
          {status === 'authenticated' && !deleted && (
            <Card>
              <SectionHeader icon={KeyRound} title="Password" subtitle="Choose a strong password you don’t use anywhere else" />
              <ChangePasswordForm accessToken={accessToken} />
            </Card>
          )}

          {/* Recent activity */}
          {status === 'authenticated' && !deleted && (
            <Card>
              <SectionHeader
                icon={History}
                title="Recent sign-in activity"
                subtitle="Don’t recognise something? Change your password straight away"
              />
              {sessions.isLoading ? (
                <div className="space-y-3" role="status" aria-label="Loading sign-in activity">
                  {Array.from({ length: 3 }).map((_, i) => (
                    <SkeletonBlock key={i} className="h-10" />
                  ))}
                </div>
              ) : sessions.error || !sessions.data ? (
                <div className={rowClass}>
                  <p className="text-sm text-muted">We couldn&apos;t load your sign-in activity.</p>
                  <button type="button" onClick={() => sessions.mutate()} className={secondaryButton}>
                    Retry
                  </button>
                </div>
              ) : (
                <ActivityList activity={sessions.data} />
              )}
            </Card>
          )}

          {/* Danger zone */}
          {mfa && (
            <Card className="!border-danger/30">
              <SectionHeader
                icon={Trash2}
                tone="danger"
                title="Delete my account"
                subtitle="Permanently remove your account and everything in it"
              />
              <div className={rowClass}>
                <p className="text-sm text-muted">
                  {isAdmin
                    ? 'Administrator accounts can’t be deleted from here. Ask another administrator to remove your admin access first.'
                    : 'Your bills, receipts, attachments, recurring schedules and notifications are deleted, and you’re removed from shared events. This can’t be undone.'}
                </p>
                <button
                  type="button"
                  onClick={() => setIntent('delete-account')}
                  disabled={isAdmin}
                  className={`${dangerButton} shrink-0`}
                >
                  Delete my account
                </button>
              </div>
            </Card>
          )}
        </div>
      </div>

      {totpModalOpen && (
        <TotpSetupModal
          onClose={() => setTotpModalOpen(false)}
          accessToken={accessToken}
          onEnabled={(next) => {
            void setMfa(next);
            toast.success('Authenticator app turned on');
          }}
        />
      )}

      {mfa && intent && intentCopy && (
        <StepUpDialog
          key={intent}
          title={intentCopy.title}
          description={intentCopy.description}
          confirmLabel={intentCopy.confirmLabel}
          destructive={intentCopy.destructive}
          mfa={mfa}
          accessToken={accessToken}
          onConfirm={confirmStepUp}
          onClose={() => setIntent(null)}
        />
      )}

      <BackupCodesModal open={backupCodes !== null} codes={backupCodes} onClose={() => setBackupCodes(null)} />
    </AccountShell>
  );
}
