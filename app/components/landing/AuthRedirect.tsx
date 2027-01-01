'use client';

import { useSession } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

/* Signed-in visitors go straight to their dashboard. Kept as a tiny client
 * island so the landing page itself can be server-rendered. */
export function AuthRedirect() {
  const { status } = useSession();
  const router = useRouter();

  useEffect(() => {
    if (status === 'authenticated') router.replace('/account');
  }, [status, router]);

  return null;
}
