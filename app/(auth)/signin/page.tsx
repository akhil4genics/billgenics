'use client';

import { useState, Suspense } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { AuthLayout } from '@/components/auth/AuthLayout';
import { AuthAlert, FormField, PasswordField, SubmitButton } from '@/components/auth/fields';
import { MfaStep } from '@/components/auth/MfaStep';
import { GoogleButton } from '@/components/auth/GoogleButton';
import { passwordSignIn, type MfaChallenge } from './actions';

const DEFAULT_REDIRECT = '/account';

/**
 * Only same-origin paths may be navigated to after sign-in. Anything starting
 * `//` or `/\` is rejected: browsers normalise both to a protocol-relative URL,
 * which would turn `?callbackUrl=` into an open redirect. Control characters are
 * rejected too — browsers strip tabs/newlines from URLs, so `/\t/evil.example`
 * would otherwise slip past the prefix check.
 */
function safeRedirect(target: string | null): string | null {
  if (!target || !/^\/(?![/\\])/.test(target)) return null;
  for (let i = 0; i < target.length; i += 1) {
    const c = target.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return null;
  }
  return target;
}

const ERROR_MESSAGES: Record<string, string> = {
  invalid_verification: 'Invalid verification link. Please try again or request a new verification email.',
  expired_verification: 'Verification link has expired. Please request a new verification email.',
  verification_failed: 'Verification failed. Please try again later.',
  account_removed: 'This account no longer exists. You have been signed out.',
  account_disabled: 'This account has been deactivated. Please contact support.',
  email_unverified: 'Please verify your email address before signing in.',
  google_unverified_email: 'Your Google account’s email address is not verified. Please verify it with Google and try again.',
  google_failed: 'Google sign-in could not be completed. Please try again or use your email and password.',
  AccessDenied: 'Google sign-in was cancelled or not allowed for this account.',
  OAuthCallbackError: 'Google sign-in could not be completed. Please try again or use your email and password.',
  Configuration: 'Google sign-in is not available right now. Please use your email and password.',
};

function initialMessages(params: URLSearchParams): { error: string; success: string } {
  if (params.get('verified') === 'true') {
    return { error: '', success: 'Email verified successfully! You can now sign in.' };
  }
  if (params.get('deleted') === '1') {
    return { error: '', success: 'Your account has been deleted. Thanks for using BillGenics.' };
  }
  const errorParam = params.get('error');
  if (errorParam) {
    return { error: ERROR_MESSAGES[errorParam] ?? 'An error occurred. Please try again.', success: '' };
  }
  return { error: '', success: '' };
}

type Step = { kind: 'password' } | { kind: 'mfa'; challenge: MfaChallenge };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function SignInForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { update } = useSession();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [messages, setMessages] = useState(() => initialMessages(searchParams));
  const [step, setStep] = useState<Step>({ kind: 'password' });

  const redirectTo = safeRedirect(searchParams.get('callbackUrl')) ?? DEFAULT_REDIRECT;

  const setError = (error: string) => setMessages({ error, success: '' });

  /**
   * The session cookie is written by the server action, so the client-side
   * SessionProvider still holds the signed-out session. Refetch it before
   * navigating — otherwise pages that read the session render signed out.
   */
  const finishSignIn = async () => {
    try {
      const session = await update();
      if (!session) {
        window.location.assign(redirectTo);
        return;
      }
    } catch {
      window.location.assign(redirectTo);
      return;
    }
    router.push(redirectTo);
    router.refresh();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isLoading) return;
    setMessages({ error: '', success: '' });

    if (!EMAIL_RE.test(email.trim())) {
      setError('Please enter a valid email address');
      return;
    }
    if (password.length < 8) {
      setError('Password must be at least 8 characters');
      return;
    }

    setIsLoading(true);
    try {
      const result = await passwordSignIn({ email, password });

      if (result.ok) {
        await finishSignIn();
        return;
      }
      if ('mfaRequired' in result) {
        // The password is not needed again: the challenge token stands in for it.
        setPassword('');
        setStep({ kind: 'mfa', challenge: result.challenge });
        return;
      }
      setError(result.error);
    } catch {
      setError('An error occurred. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <AuthLayout
      panelHeading="Every bill, reminder and shared expense in one place."
      panelSubtext="Scan receipts with AI, organise recurring payments and stay ahead of every due date."
    >
      {step.kind === 'mfa' ? (
        <MfaStep
          challenge={step.challenge}
          onDone={finishSignIn}
          onRestart={(message) => {
            setStep({ kind: 'password' });
            setPassword('');
            setMessages({ error: message, success: '' });
          }}
        />
      ) : (
        <>
          <div className="mb-7">
            <h1 className="font-display text-2xl font-bold tracking-tight text-foreground sm:text-3xl">
              Welcome back
            </h1>
            <p className="mt-2 text-sm text-muted">Sign in to manage your bills, reminders and shared expenses.</p>
          </div>

          {messages.error && <AuthAlert type="error">{messages.error}</AuthAlert>}
          {messages.success && <AuthAlert type="success">{messages.success}</AuthAlert>}

          <form onSubmit={handleSubmit} className="space-y-5">
            <FormField
              id="email"
              label="Email address"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              required
            />

            <PasswordField
              id="password"
              label="Password"
              labelRight={
                <Link href="/forgot-password" className="text-sm font-medium text-primary hover:text-primary-hover">
                  Forgot password?
                </Link>
              }
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Enter your password"
              required
            />

            <SubmitButton loading={isLoading} loadingText="Signing in…">
              Sign in
            </SubmitButton>
          </form>

          <GoogleButton redirectTo={redirectTo} dividerLabel="or" />

          <p className="mt-7 text-center text-sm text-muted">
            New to BillGenics?{' '}
            <Link href="/signup" className="font-semibold text-primary hover:text-primary-hover">
              Create an account
            </Link>
          </p>
        </>
      )}
    </AuthLayout>
  );
}

export default function SignInPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-background">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
        </div>
      }
    >
      <SignInForm />
    </Suspense>
  );
}
