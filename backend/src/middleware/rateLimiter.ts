import { Request, Response, NextFunction } from 'express';
import { clientIp } from '../lib/loginSecurity';

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

const store = new Map<string, RateLimitEntry>();

// Clean up expired entries periodically
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of store) {
    if (now > entry.resetAt) {
      store.delete(key);
    }
  }
}, 60_000).unref(); // housekeeping must not keep the process (or a test run) alive

/**
 * Fixed-window limiter. By default a bucket is one client IP on one path; pass `keyFor` to count
 * something else (e.g. one signed-in user across every event — see `perUser`).
 *
 * The IP is `clientIp(req)`: the browser's address when the call was relayed by the frontend
 * server (sign-in server actions), otherwise the caller's own. In-memory per Lambda instance — a
 * speed bump on top of the persisted lockouts, not an exact quota.
 */
export function rateLimiter(maxRequests: number, windowMs: number, keyFor?: (req: Request) => string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = keyFor ? keyFor(req) : `${clientIp(req)}:${req.baseUrl ?? ''}${req.path}`;
    const now = Date.now();

    const entry = store.get(key);

    if (!entry || now > entry.resetAt) {
      store.set(key, { count: 1, resetAt: now + windowMs });
      next();
      return;
    }

    entry.count++;

    if (entry.count > maxRequests) {
      const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
      res.set('Retry-After', String(retryAfter));
      res.status(429).json({ error: 'Too many requests. Please try again later.' });
      return;
    }

    next();
  };
}

/**
 * Bucket key for a per-account limit: the signed-in user (after `requireAuth`) under `scope`,
 * whatever the path or IP. Without a user it falls back to the IP.
 */
export function perUser(scope: string) {
  return (req: Request): string => {
    const userId = (req as Request & { user?: { id?: string } }).user?.id;
    return `${scope}:${userId ?? clientIp(req)}`;
  };
}
