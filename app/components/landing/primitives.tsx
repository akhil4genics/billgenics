import Image from 'next/image';
import Link from 'next/link';
import { ArrowUpRight, Play } from 'lucide-react';
import type { ReactNode } from 'react';

/* ─── Logo ────────────────────────────────────────────────────────────────
 * Both variants are rendered and swapped with the `dark:` variant so the
 * right one shows on first paint (no JS / no flash).
 * ────────────────────────────────────────────────────────────────────────── */
export function Logo({ className = 'h-16 w-auto', priority = false }: { className?: string; priority?: boolean }) {
  return (
    <>
      <Image
        src="/images/billgenics_coloured.png"
        alt="BillGenics"
        width={930}
        height={678}
        priority={priority}
        sizes="120px"
        className={`${className} dark:hidden`}
      />
      <Image
        src="/images/billgenics.png"
        alt="BillGenics"
        width={1312}
        height={870}
        sizes="120px"
        className={`${className} hidden dark:block`}
      />
    </>
  );
}

const focusRing =
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary';

/* ─── Buttons ─────────────────────────────────────────────────────────────── */
export function PrimaryCTA({
  href,
  children,
  className = '',
}: {
  href: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Link
      href={href}
      className={`group inline-flex items-center justify-center gap-2 rounded-full bg-primary px-7 py-3.5 text-sm font-semibold text-white shadow-[var(--shadow-primary)] transition-all duration-300 hover:bg-primary-hover hover:shadow-[var(--shadow-primary-hover)] ${focusRing} ${className}`}
    >
      <span>{children}</span>
      <ArrowUpRight
        aria-hidden
        className="h-4 w-4 transition-transform duration-300 group-hover:-translate-y-0.5 group-hover:translate-x-0.5"
      />
    </Link>
  );
}

export function GhostCTA({
  href,
  children,
  className = '',
}: {
  href: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Link
      href={href}
      className={`group inline-flex items-center justify-center gap-2.5 rounded-full border border-border bg-card px-6 py-3.5 text-sm font-semibold text-foreground transition-all duration-300 hover:border-primary/40 hover:shadow-[var(--shadow-card)] ${focusRing} ${className}`}
    >
      <span className="flex h-6 w-6 items-center justify-center rounded-full bg-primary/10 text-primary">
        <Play aria-hidden className="h-3 w-3 fill-current" />
      </span>
      <span>{children}</span>
    </Link>
  );
}

/* ─── Section title (h2 with an accent-coloured tail) ─────────────────────── */
export function SectionTitle({
  id,
  children,
  accent,
  className = '',
}: {
  id: string;
  children: ReactNode;
  accent?: ReactNode;
  className?: string;
}) {
  return (
    <h2
      id={id}
      className={`font-display text-3xl font-extrabold tracking-tight text-foreground sm:text-4xl lg:text-[2.75rem] lg:leading-[1.1] ${className}`}
    >
      {children}
      {accent && <span className="text-gradient"> {accent}</span>}
    </h2>
  );
}

/* ─── Square gradient icon tile used on feature cards ─────────────────────── */
export function IconTile({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <span
      aria-hidden
      className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-primary to-accent text-white ${className}`}
    >
      {children}
    </span>
  );
}
