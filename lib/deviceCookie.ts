import { cookies } from 'next/headers';

/**
 * Trusted-browser cookie for two-step verification.
 *
 * The backend mints an opaque random token after a successful second factor and
 * stores only its hash; the raw token lives in this first-party, httpOnly cookie
 * so client JS never sees it. On the next password sign-in the server action
 * forwards it and the backend skips the second factor while it is still trusted.
 *
 * Server-side only (`next/headers`). The `__Host-` prefix (production) pins the
 * cookie to Secure + Path=/ + no Domain; browsers refuse it over plain http,
 * hence the unprefixed name in development.
 */
const IS_PROD = process.env.NODE_ENV === 'production';

export const DEVICE_COOKIE = IS_PROD ? '__Host-bg_device' : 'bg_device';
/** 30 days — keep in step with the backend's trusted-device TTL. */
export const DEVICE_COOKIE_MAX_AGE = 30 * 24 * 60 * 60;

const attributes = { httpOnly: true, secure: IS_PROD, sameSite: 'lax' as const, path: '/' };

export async function readDeviceToken(): Promise<string | undefined> {
  const store = await cookies();
  return store.get(DEVICE_COOKIE)?.value || undefined;
}

export async function writeDeviceToken(token: string): Promise<void> {
  const store = await cookies();
  store.set(DEVICE_COOKIE, token, { ...attributes, maxAge: DEVICE_COOKIE_MAX_AGE });
}

export async function clearDeviceToken(): Promise<void> {
  const store = await cookies();
  // Same attributes as the set, so the browser matches (and drops) the right cookie.
  store.set(DEVICE_COOKIE, '', { ...attributes, maxAge: 0 });
}
