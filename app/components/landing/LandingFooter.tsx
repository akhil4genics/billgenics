import Link from 'next/link';
import { Logo } from './primitives';

const LINKS = [
  { label: 'Features', href: '/#features' },
  { label: 'How it works', href: '/#how-it-works' },
  { label: 'Blog', href: '/blogs' },
  { label: 'About', href: '/#about' },
  { label: 'Privacy', href: '/privacy' },
];

export function LandingFooter() {
  return (
    <footer className="border-t border-border">
      <div className="mx-auto flex max-w-7xl flex-col items-center gap-4 px-4 py-6 sm:px-6 md:flex-row md:justify-between lg:px-8">
        <Link href="/" aria-label="BillGenics home" className="flex items-center">
          <Logo className="h-12 w-auto" />
        </Link>
        <nav aria-label="Footer">
          <ul className="flex flex-wrap items-center justify-center gap-x-8 gap-y-2">
            {LINKS.map((l) => (
              <li key={l.label}>
                <Link href={l.href} className="text-sm text-muted transition-colors hover:text-foreground">
                  {l.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      </div>
      <p className="pb-6 text-center text-xs text-muted">
        &copy; {new Date().getFullYear()} BillGenics. All rights reserved.
      </p>
    </footer>
  );
}
