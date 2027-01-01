import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';

const SECRET = 'test-secret-for-oauth';
vi.hoisted(() => {
  process.env.AUTH_SECRET = 'test-secret-for-oauth';
  process.env.FRONTEND_URL = 'http://localhost:3000';
});

import app from '../app';
import User from '../models/User';

/** Google sign-in: the backend trusts only a short-lived, purpose-tagged assertion signed by the frontend. */

let mongo: MongoMemoryServer;
const assertion = (claims: Record<string, unknown>, secret = SECRET, expiresIn = 60) =>
  jwt.sign({ purpose: 'google-oauth', ...claims }, secret, { expiresIn });
const oauth = (token: string) => request(app).post('/api/auth/oauth').send({ assertion: token });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await User.init();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});
beforeEach(async () => {
  await User.deleteMany({});
});

describe('POST /api/auth/oauth', () => {
  it('creates an active account on first Google sign-in and reuses it afterwards', async () => {
    const first = await oauth(assertion({ email: 'Grace.Hopper@Example.test', firstName: 'Grace', lastName: 'Hopper', name: 'Grace Hopper' }));
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ email: 'grace.hopper@example.test', firstName: 'Grace', adminUser: false });
    expect(first.body.username).toMatch(/^gracehopper_[a-f0-9]{6}$/);

    const user = await User.findOne({ email: 'grace.hopper@example.test' });
    expect(user).toMatchObject({ activated: true, userVerified: true });

    const second = await oauth(assertion({ email: 'grace.hopper@example.test' }));
    expect(second.body.id).toBe(first.body.id);
    expect(await User.countDocuments({})).toBe(1);

    // The generated account can be used with the access token the frontend mints.
    const token = jwt.sign({ id: first.body.id, email: first.body.email }, SECRET);
    expect((await request(app).get('/api/auth/sessions').set({ Authorization: `Bearer ${token}` })).status).toBe(200);
  });

  it('signs into an existing password account and settles a pending email verification', async () => {
    const existing = await User.create({
      firstName: 'Ada', lastName: 'Lovelace', name: 'Ada Lovelace', username: 'ada', email: 'ada@example.test',
      password: 'hash', activated: false, userVerified: false,
      loginSession: { registrationCode: 'pending-code', registrationCodeExpiresAt: new Date(Date.now() + 1000) },
    });
    const res = await oauth(assertion({ email: 'ada@example.test', name: 'Someone Else' }));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: String(existing._id), username: 'ada', name: 'Ada Lovelace' }); // profile not overwritten
    const after = await User.findById(existing._id);
    expect(after).toMatchObject({ activated: true, userVerified: true });
    expect(after!.loginSession.registrationCode).toBeNull();
  });

  it('refuses a deactivated account', async () => {
    await User.create({ firstName: 'A', lastName: 'B', name: 'A B', username: 'ab', email: 'ab@example.test', password: 'hash', activated: true, userVerified: true, disabled: true });
    const res = await oauth(assertion({ email: 'ab@example.test' }));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('account_disabled');
  });

  it('rejects anything that is not a fresh google-oauth assertion from the frontend', async () => {
    const accessToken = jwt.sign({ id: '64b000000000000000000001', email: 'victim@example.test' }, SECRET);
    const rejected = [
      accessToken, // a user's own access token must not be usable to sign in as an arbitrary email
      jwt.sign({ purpose: 'client-context', email: 'victim@example.test' }, SECRET, { expiresIn: 60 }),
      assertion({ email: 'victim@example.test' }, 'some-other-secret'),
      assertion({ email: 'victim@example.test' }, SECRET, -10),
      assertion({ email: 'not-an-email' }),
      jwt.sign({ purpose: 'google-oauth', email: 'victim@example.test' }, '', { algorithm: 'none' }),
    ];
    for (const token of rejected) expect((await oauth(token)).status).toBe(401);
    expect((await request(app).post('/api/auth/oauth').send({})).status).toBe(400);
    expect(await User.countDocuments({})).toBe(0);
  });

  it('drops a Google display name that carries a link or markup', async () => {
    const res = await oauth(assertion({ email: 'spam@example.test', firstName: 'visit evil.example.com', lastName: '<b>x</b>', name: 'http://evil.example' }));
    expect(res.status).toBe(200);
    expect(res.body.name).toBe('New User');
  });
});
