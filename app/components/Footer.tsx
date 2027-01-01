'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

export function Footer() {
  // The landing page renders its own footer (LandingFooter).
  if (usePathname() === '/') return null;

  const year = new Date().getFullYear();
  return (
    <footer className='border-t border-[var(--color-border)] bg-[var(--color-card)] mt-auto'>
      <div className='max-w-7xl mx-auto px-4 sm:px-6 py-4 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-[var(--color-muted)]'>
        <p>&copy; {year} BillGenics. All rights reserved.</p>
        <nav className='flex items-center gap-4'>
          <Link href='/' className='hover:text-[var(--color-foreground)] transition-colors'>
            Home
          </Link>
          <Link href='/blogs' className='hover:text-[var(--color-foreground)] transition-colors'>
            Blog
          </Link>
          <Link href='/privacy' className='hover:text-[var(--color-foreground)] transition-colors'>
            Privacy
          </Link>
        </nav>
      </div>
    </footer>
  );
}
