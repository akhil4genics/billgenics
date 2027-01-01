import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Response } from 'express';

const lean = vi.fn();
vi.mock('../models/User', () => ({
  default: { findById: vi.fn(() => ({ select: vi.fn(() => ({ lean })) })) },
}));

import User from '../models/User';
import { requireActiveAccount } from './account';
import { AuthRequest } from './auth';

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

async function run(user: unknown) {
  if (user instanceof Error) lean.mockRejectedValue(user);
  else lean.mockResolvedValue(user);
  const req = { user: { id: 'u1', email: 'a@b.com' } } as AuthRequest;
  const res = mockRes();
  const next = vi.fn();
  await requireActiveAccount(req, res as Response, next);
  return { res, next };
}

describe('requireActiveAccount', () => {
  beforeEach(() => vi.clearAllMocks());

  it('lets an activated, verified, enabled account through', async () => {
    const { res, next } = await run({ activated: true, userVerified: true, disabled: false });
    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
    expect(User.findById).toHaveBeenCalledWith('u1');
  });

  it('answers 401 when the account was deleted but its token is still valid', async () => {
    const { res, next } = await run(null);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(res.body).toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });
  });

  it('answers 403 ACCOUNT_DISABLED for a deactivated account', async () => {
    const { res, next } = await run({ activated: true, userVerified: true, disabled: true });
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ code: 'ACCOUNT_DISABLED' });
  });

  it.each([
    { activated: false, userVerified: false },
    { activated: true, userVerified: false },
    { activated: false, userVerified: true },
    { activated: true }, // legacy document without the field
  ])('answers 403 EMAIL_NOT_VERIFIED for %j', async (user) => {
    const { res, next } = await run(user);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ code: 'EMAIL_NOT_VERIFIED' });
  });

  it('fails closed with 500 when the lookup throws', async () => {
    const { res, next } = await run(new Error('db down'));
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(500);
  });
});
