import { describe, it, expect, vi } from 'vitest';
import type { Response } from 'express';
import jwt from 'jsonwebtoken';

const SECRET = 'test-secret-for-auth-middleware';
vi.hoisted(() => {
  process.env.AUTH_SECRET = 'test-secret-for-auth-middleware';
});

import { requireAuth, type AuthRequest } from './auth';

const UID = '507f1f77bcf86cd799439011';

function mockRes() {
  const res: Partial<Response> & { statusCode?: number; body?: unknown } = {};
  res.status = vi.fn().mockImplementation((code: number) => {
    res.statusCode = code;
    return res as Response;
  });
  res.json = vi.fn().mockImplementation((b: unknown) => {
    res.body = b;
    return res as Response;
  });
  return res;
}

function run(authorization?: string) {
  const req = { headers: authorization ? { authorization } : {} } as AuthRequest;
  const res = mockRes();
  const next = vi.fn();
  requireAuth(req, res as Response, next);
  return { req, res, next };
}

const bearer = (token: string) => `Bearer ${token}`;
const base64url = (obj: object) => Buffer.from(JSON.stringify(obj)).toString('base64url');

describe('requireAuth', () => {
  it('401 Unauthorized without a bearer token', () => {
    expect(run().res.statusCode).toBe(401);
    expect(run().res.body).toEqual({ error: 'Unauthorized' });
    expect(run('Basic abc').res.statusCode).toBe(401);
  });

  it('accepts an HS256 { id, email } access token and sets req.user', () => {
    const token = jwt.sign({ id: UID, email: 'a@b.com' }, SECRET, { algorithm: 'HS256', expiresIn: '1h' });
    const { req, res, next } = run(bearer(token));
    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
    expect(req.user).toEqual({ id: UID, email: 'a@b.com' });
  });

  it('rejects MFA challenge tokens and login tickets even though they share the secret', () => {
    const challenge = jwt.sign({ purpose: 'mfa-challenge', sub: UID, jti: 'j1' }, SECRET, { expiresIn: '10m' });
    const ticket = jwt.sign({ purpose: 'login-ticket', sub: UID, jti: 'j2' }, SECRET, { expiresIn: '60s' });
    // An access-shaped payload with a purpose claim smuggled in is still not an access token.
    const smuggled = jwt.sign({ id: UID, email: 'a@b.com', purpose: 'google-oauth' }, SECRET);
    for (const t of [challenge, ticket, smuggled]) {
      const { res, next } = run(bearer(t));
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(401);
      expect(res.body).toEqual({ error: 'Invalid or expired token' });
    }
  });

  it('rejects payloads missing an ObjectId id or a string email', () => {
    for (const payload of [{ email: 'a@b.com' }, { id: UID }, { id: 123, email: 'a@b.com' }, { id: 'not-an-object-id', email: 'a@b.com' }, { id: UID, email: null }]) {
      const { res, next } = run(bearer(jwt.sign(payload, SECRET)));
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(401);
    }
  });

  it('rejects tokens signed with another secret, another algorithm, or none at all', () => {
    const otherSecret = jwt.sign({ id: UID, email: 'a@b.com' }, 'wrong-secret');
    const hs512 = jwt.sign({ id: UID, email: 'a@b.com' }, SECRET, { algorithm: 'HS512' });
    const none = `${base64url({ alg: 'none', typ: 'JWT' })}.${base64url({ id: UID, email: 'a@b.com' })}.`;
    const expired = jwt.sign({ id: UID, email: 'a@b.com', exp: Math.floor(Date.now() / 1000) - 10 }, SECRET);
    for (const t of [otherSecret, hs512, none, expired, 'not-a-jwt']) {
      const { res, next } = run(bearer(t));
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(401);
    }
  });
});
