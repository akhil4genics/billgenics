'use client';

import { useState } from 'react';
import Link from 'next/link';
import { signIn } from 'next-auth/react';

function GoogleMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path fill="#4285F4" d="M23.5 12.27c0-.79-.07-1.54-.2-2.27H12v4.51h6.47a5.53 5.53 0 0 1-2.4 3.63v3h3.88c2.27-2.09 3.55-5.17 3.55-8.87Z" />
      <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.76-2.11-6.7-4.94H1.29v3.09A12 12 0 0 0 12 24Z" />
      <path fill="#FBBC05" d="M5.3 14.31A7.2 7.2 0 0 1 4.92 12c0-.8.14-1.58.38-2.31V6.6H1.29A12 12 0 0 0 0 12c0 1.94.46 3.77 1.29 5.4l4.01-3.09Z" />
      <path fill="#EA4335" d="M12 4.75c1.76 0 3.34.61 4.58 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.29 6.6l4.01 3.09C6.24 6.86 8.88 4.75 12 4.75Z" />
    </svg>
  );
}

/** "Continue with Google", with its divider and consent line so the block stands on its own. */
export function GoogleButton({ redirectTo = '/account', dividerLabel }: { redirectTo?: string; dividerLabel: string }) {
  const [redirecting, setRedirecting] = useState(false);

  const handleClick = () => {
    setRedirecting(true);
    // Leaves the page for Google; if that fails the button must not stay disabled.
    signIn('google', { redirectTo }).catch(() => setRedirecting(false));
  };

  return (
    <>
      <div className="my-6 flex items-center gap-3" role="separator">
        <span className="h-px flex-1 bg-border" />
        <span className="text-xs font-medium uppercase tracking-wide text-muted">{dividerLabel}</span>
        <span className="h-px flex-1 bg-border" />
      </div>
      <button
        type="button"
        onClick={handleClick}
        disabled={redirecting}
        className="flex min-h-[48px] w-full items-center justify-center gap-2.5 rounded-xl border border-border bg-background px-4 py-3 text-sm font-semibold text-foreground shadow-sm transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-primary/20 disabled:cursor-not-allowed disabled:opacity-60"
      >
        <GoogleMark className="h-[1.15rem] w-[1.15rem]" />
        {redirecting ? 'Redirecting…' : 'Continue with Google'}
      </button>
      <p className="mt-3 text-center text-xs leading-relaxed text-muted">
        By continuing with Google you agree to our{' '}
        <Link href="/privacy" className="font-medium text-primary hover:text-primary-hover">
          Privacy Policy
        </Link>
        .
      </p>
    </>
  );
}
