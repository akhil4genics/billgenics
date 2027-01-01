import { describe, it, expect, vi } from 'vitest';
import type { Request, Response } from 'express';
import { perUser, rateLimiter } from './rateLimiter';

function call(limiter: ReturnType<typeof rateLimiter>, req: Partial<Request> & { user?: { id: string } }) {
  const res = { set: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() };
  const next = vi.fn();
  limiter(req as Request, res as unknown as Response, next);
  return { allowed: next.mock.calls.length === 1, res };
}

describe('rateLimiter with perUser', () => {
  it('counts one account across paths and IPs, and other accounts separately', () => {
    const limiter = rateLimiter(2, 60_000, perUser('test-share'));
    const asUser = (id: string, path: string, ip: string) => call(limiter, { user: { id }, path, ip });

    expect(asUser('u1', '/event-a/share', '1.1.1.1').allowed).toBe(true);
    expect(asUser('u1', '/event-b/share', '2.2.2.2').allowed).toBe(true);
    const third = asUser('u1', '/event-c/share', '3.3.3.3');
    expect(third.allowed).toBe(false);
    expect(third.res.status).toHaveBeenCalledWith(429);
    expect(third.res.set).toHaveBeenCalledWith('Retry-After', expect.any(String));

    expect(asUser('u2', '/event-a/share', '1.1.1.1').allowed).toBe(true);
  });

  it('keeps the default per-IP, per-path bucket when no key is given', () => {
    const limiter = rateLimiter(1, 60_000);
    expect(call(limiter, { ip: '9.9.9.9', path: '/x' }).allowed).toBe(true);
    expect(call(limiter, { ip: '9.9.9.9', path: '/x' }).allowed).toBe(false);
    expect(call(limiter, { ip: '9.9.9.9', path: '/y' }).allowed).toBe(true);
  });
});
