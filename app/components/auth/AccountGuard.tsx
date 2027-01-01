'use client';

import { signOut, useSession } from 'next-auth/react';
import { useEffect, useRef } from 'react';
import { apiUrl } from '@/lib/api';
import { accountBlockError, isBackendApiCall } from '@/lib/accountGuard';

/**
 * Ends the session when the backend says the account is gone, deactivated or unverified.
 *
 * The session cookie lives 30 days and knows nothing about the account's state, so without this a
 * removed user keeps a signed-in UI in which every action fails. API calls are plain `fetch`es all
 * over the app, so this watches responses in one place (rendered once, before the page, in the
 * root layout) rather than touching every call site: it only *reads* a clone of a 401/403 from our
 * API and never alters what the caller receives.
 */
export function AccountGuard() {
  const { status } = useSession();
  const statusRef = useRef(status);

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  useEffect(() => {
    const original = window.fetch;
    let handled = false;

    const onBlocked = async (error: string) => {
      if (handled || statusRef.current !== 'authenticated') return;
      handled = true;
      await signOut({ callbackUrl: `/signin?error=${error}` });
    };

    window.fetch = async (...args: Parameters<typeof fetch>) => {
      const res = await original(...args);
      if (
        !handled &&
        (res.status === 401 || res.status === 403) &&
        isBackendApiCall(args[0], apiUrl(), window.location.origin)
      ) {
        res
          .clone()
          .json()
          .then((body: unknown) => {
            const error = accountBlockError(res.status, body);
            if (error) void onBlocked(error);
          })
          .catch(() => {
            /* not JSON — not ours */
          });
      }
      return res;
    };

    return () => {
      window.fetch = original;
    };
  }, []);

  return null;
}
