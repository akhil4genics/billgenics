import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';

const SECRET = 'test-secret-for-auth-flow';
vi.hoisted(() => {
  process.env.AUTH_SECRET = 'test-secret-for-auth-flow';
  process.env.FRONTEND_URL = 'http://localhost:3000';
});

const outbox: { to: string; subject: string; html: string }[] = [];
vi.mock('../lib/email', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/email')>();
  return {
    ...actual,
    sendEmail: vi.fn(async (mail: { to: string; subject: string; html: string }) => {
      outbox.push(mail);
      return { success: true, messageId: 'test' };
    }),
  };
});

import app from '../app';
import User from '../models/User';
import Bill from '../models/Bill';
import Event from '../models/Event';
import Expense from '../models/Expense';

/**
 * End-to-end over HTTP against a real (in-memory) MongoDB: the whole sign-in path, the account
 * gate, the admin console and account deletion. Only outgoing mail is replaced.
 */

const PASSWORD = 'Correct-Horse-1';
let mongo: MongoMemoryServer;
let ipCounter = 0;

/** A signed client-context header, as the frontend's server actions send. One IP per test keeps the IP limiter out of the way. */
function clientContext(ip: string, ua = 'vitest-browser'): Record<string, string> {
  return { 'X-Client-Context': jwt.sign({ purpose: 'client-context', ip, ua }, SECRET, { expiresIn: 60 }) };
}
let ctx: Record<string, string>;
let ip: string;

const api = () => request(app);
const post = (path: string, body: unknown) => api().post(path).set(ctx).send(body as object);

async function createUser(over: Record<string, unknown> = {}) {
  const n = ++ipCounter;
  return User.create({
    firstName: 'Ada',
    lastName: 'Lovelace',
    name: 'Ada Lovelace',
    username: `ada_${n}`,
    email: `ada${n}@example.test`,
    password: await bcrypt.hash(PASSWORD, 4),
    activated: true,
    userVerified: true,
    ...over,
  });
}

const lastCode = () => /(\d{6})\s*<\/p>/.exec(outbox[outbox.length - 1].html)![1];
const accessToken = (user: { _id: unknown; email: string }) =>
  jwt.sign({ id: String(user._id), email: user.email }, SECRET, { expiresIn: '1h' });
const bearer = (user: { _id: unknown; email: string }) => ({ Authorization: `Bearer ${accessToken(user)}` });

/** Password → emailed code → ticket. */
async function signIn(email: string, rememberDevice = false) {
  const login = await post('/api/auth/login', { email, password: PASSWORD });
  expect(login.status).toBe(200);
  expect(login.body.mfaRequired).toBe(true);
  const verify = await post('/api/auth/mfa/verify', {
    challengeToken: login.body.challengeToken,
    method: 'email',
    code: lastCode(),
    rememberDevice,
  });
  expect(verify.status).toBe(200);
  return verify.body as { ticket: string; deviceToken?: string };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  for (const collection of Object.values(mongoose.connection.collections)) await collection.deleteMany({});
  outbox.length = 0;
  ip = `203.0.113.${(++ipCounter % 250) + 1}`;
  ctx = clientContext(ip);
});

describe('sign-in', () => {
  it('password → emailed code → single-use ticket → user', async () => {
    const user = await createUser();

    const login = await post('/api/auth/login', { email: user.email, password: PASSWORD });
    expect(login.status).toBe(200);
    expect(login.body).toMatchObject({ mfaRequired: true, methods: ['email'], emailCodeSent: true, deviceTokenRejected: false });
    expect(login.body.ticket).toBeUndefined();
    expect(login.body.emailHint).not.toContain(user.email.split('@')[0]);
    expect(outbox).toHaveLength(1);
    expect(outbox[0].to).toBe(user.email);

    // The code is stored only as a keyed hash.
    const stored = await User.findById(user._id).lean();
    expect(JSON.stringify(stored)).not.toContain(lastCode());

    const wrong = await post('/api/auth/mfa/verify', { challengeToken: login.body.challengeToken, method: 'email', code: '000000' });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toMatchObject({ code: 'MFA_INVALID_CODE', attemptsRemaining: 4 });

    const verify = await post('/api/auth/mfa/verify', { challengeToken: login.body.challengeToken, method: 'email', code: lastCode() });
    expect(verify.status).toBe(200);
    expect(verify.body.deviceToken).toBeUndefined();

    // Neither the challenge token nor the ticket is an access token.
    for (const token of [login.body.challengeToken, verify.body.ticket]) {
      expect((await api().get('/api/bills').set({ Authorization: `Bearer ${token}` })).status).toBe(401);
    }

    const exchanged = await api().post('/api/auth/ticket').send({ ticket: verify.body.ticket });
    expect(exchanged.status).toBe(200);
    expect(exchanged.body).toEqual({
      id: String(user._id),
      email: user.email,
      name: 'Ada Lovelace',
      firstName: 'Ada',
      username: user.username,
      adminUser: false,
    });

    // Single use, and the emailed code cannot be replayed either.
    expect((await api().post('/api/auth/ticket').send({ ticket: verify.body.ticket })).status).toBe(401);
    const replay = await post('/api/auth/mfa/verify', { challengeToken: login.body.challengeToken, method: 'email', code: lastCode() });
    expect(replay.status).toBe(401);
  });

  it('a trusted browser skips the second step until the password is reset', async () => {
    const user = await createUser();
    const { deviceToken } = await signIn(user.email, true);
    expect(deviceToken).toBeTruthy();
    expect(JSON.stringify(await User.findById(user._id).lean())).not.toContain(deviceToken!);

    const trusted = await post('/api/auth/login', { email: user.email, password: PASSWORD, deviceToken });
    expect(trusted.status).toBe(200);
    expect(trusted.body.ticket).toBeTruthy();
    expect(trusted.body.mfaRequired).toBeUndefined();

    // The device token is worthless without the password.
    const noPassword = await post('/api/auth/login', { email: user.email, password: 'Wrong-Password-1', deviceToken });
    expect(noPassword.status).toBe(401);

    await post('/api/auth/forgot-password', { email: user.email });
    const resetCode = /code=([a-f0-9]{64})/.exec(outbox[outbox.length - 1].html)![1];
    const reset = await post('/api/auth/reset-password', { email: user.email, code: resetCode, password: 'Brand-New-Pass-2' });
    expect(reset.status).toBe(200);

    const after = await post('/api/auth/login', { email: user.email, password: 'Brand-New-Pass-2', deviceToken });
    expect(after.body).toMatchObject({ mfaRequired: true, deviceTokenRejected: true });
  });

  it('answers an unknown email exactly like a wrong password', async () => {
    const user = await createUser();
    const unknown = await post('/api/auth/login', { email: 'nobody@example.test', password: PASSWORD });
    const wrong = await post('/api/auth/login', { email: user.email, password: 'Wrong-Password-1' });
    expect(unknown.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(unknown.body).toEqual(wrong.body);
  });

  it('locks the account after five wrong passwords, even for the right one', async () => {
    const user = await createUser();
    for (let i = 0; i < 4; i++) {
      expect((await post('/api/auth/login', { email: user.email, password: 'Wrong-Password-1' })).status).toBe(401);
    }
    const fifth = await post('/api/auth/login', { email: user.email, password: 'Wrong-Password-1' });
    expect(fifth.status).toBe(423);
    expect(fifth.body.code).toBe('ACCOUNT_LOCKED');

    const right = await post('/api/auth/login', { email: user.email, password: PASSWORD });
    expect(right.status).toBe(423);
    expect(outbox).toHaveLength(0);
  });

  it('locks code entry after five wrong codes', async () => {
    const user = await createUser();
    const login = await post('/api/auth/login', { email: user.email, password: PASSWORD });
    const guess = () => post('/api/auth/mfa/verify', { challengeToken: login.body.challengeToken, method: 'email', code: '000000' });
    for (let i = 0; i < 4; i++) expect((await guess()).status).toBe(401);
    const fifth = await guess();
    expect(fifth.status).toBe(429);
    expect(fifth.body.code).toBe('MFA_LOCKED');

    // The real code no longer works, and a fresh password sign-in is refused while locked.
    const real = await post('/api/auth/mfa/verify', { challengeToken: login.body.challengeToken, method: 'email', code: lastCode() });
    expect(real.status).toBe(429);
    expect((await post('/api/auth/login', { email: user.email, password: PASSWORD })).status).toBe(429);
  });

  it('refuses unverified and deactivated accounts, but only after the password', async () => {
    const unverified = await createUser({ activated: false, userVerified: false });
    const disabled = await createUser({ disabled: true });

    expect((await post('/api/auth/login', { email: unverified.email, password: 'Wrong-Password-1' })).status).toBe(401);
    expect((await post('/api/auth/login', { email: unverified.email, password: PASSWORD })).status).toBe(403);

    const refused = await post('/api/auth/login', { email: disabled.email, password: PASSWORD });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('account_disabled');
    expect(outbox).toHaveLength(0);
  });

  it('logs activity against the browser named by a signed client context, never a forged one', async () => {
    const user = await createUser();
    await signIn(user.email);

    const forged = { 'X-Client-Context': jwt.sign({ purpose: 'client-context', ip: '198.51.100.9' }, 'not-the-secret') };
    await api().post('/api/auth/login').set(forged).set('X-Forwarded-For', '198.51.100.10').send({ email: user.email, password: 'Wrong-Password-1' });

    const sessions = await api().get('/api/auth/sessions').set(bearer(user));
    expect(sessions.status).toBe(200);
    const activity = sessions.body.data.recentActivity as { ipAddress?: string; status: string; userAgent?: string }[];
    expect(activity.map((a) => a.status).sort()).toEqual(['challenge_passed', 'challenged', 'failure']);
    expect(activity.find((a) => a.status === 'challenged')).toMatchObject({ ipAddress: ip, userAgent: 'vitest-browser' });
    const failure = activity.find((a) => a.status === 'failure')!;
    expect(failure.ipAddress).not.toBe('198.51.100.9');
    expect(failure.ipAddress).not.toBe('198.51.100.10');
    expect(sessions.body.data.knownIPs).toBeUndefined();
  });

  it('the removed new-device endpoints are gone', async () => {
    expect((await post('/api/auth/check-credentials', {})).status).toBe(404);
    expect((await post('/api/auth/verify-login-challenge', {})).status).toBe(404);
  });

  it('rejects names carrying links or markup at registration', async () => {
    const base = { username: 'mallory_1', email: 'mallory@example.test', password: PASSWORD };
    for (const firstName of ['visit evil.com', '<b>Mallory</b>', 'https://evil.example/x']) {
      const res = await post('/api/auth/register', { ...base, firstName, lastName: 'Smith' });
      expect(res.status).toBe(400);
    }
    expect(await User.countDocuments()).toBe(0);
    const ok = await post('/api/auth/register', { ...base, firstName: "Mal O'Brien", lastName: 'Smith-Jones' });
    expect(ok.status).toBe(201);
    // The name reaches the verification email escaped.
    expect(outbox[outbox.length - 1].html).toContain('Mal O&#39;Brien');
  });
});

describe('account gate', () => {
  it('cuts off a deactivated or deleted account even with a valid token', async () => {
    const user = await createUser();
    const auth = bearer(user);
    expect((await api().get('/api/bills').set(auth)).status).toBe(200);

    await User.updateOne({ _id: user._id }, { $set: { disabled: true } });
    for (const path of ['/api/bills', '/api/events', '/api/recurring', '/api/notifications', '/api/receipts', '/api/expenses/summary']) {
      const res = await api().get(path).set(auth);
      expect(res.status, path).toBe(403);
      expect(res.body.code, path).toBe('ACCOUNT_DISABLED');
    }

    await User.deleteOne({ _id: user._id });
    const gone = await api().get('/api/bills').set(auth);
    expect(gone.status).toBe(401);
    expect(gone.body.code).toBe('ACCOUNT_NOT_FOUND');
  });
});

describe('security settings', () => {
  it('changing the password needs the current one and ends trusted browsers', async () => {
    const user = await createUser();
    const { deviceToken } = await signIn(user.email, true);
    const auth = bearer(user);

    const wrong = await api().post('/api/user/password').set(auth).send({ currentPassword: 'Wrong-Password-1', newPassword: 'Brand-New-Pass-2' });
    expect(wrong.status).toBe(400);
    const weak = await api().post('/api/user/password').set(auth).send({ currentPassword: PASSWORD, newPassword: 'short' });
    expect(weak.status).toBe(400);

    const ok = await api().post('/api/user/password').set(auth).send({ currentPassword: PASSWORD, newPassword: 'Brand-New-Pass-2' });
    expect(ok.status).toBe(200);

    expect((await post('/api/auth/login', { email: user.email, password: PASSWORD })).status).toBe(401);
    const login = await post('/api/auth/login', { email: user.email, password: 'Brand-New-Pass-2', deviceToken });
    expect(login.body).toMatchObject({ mfaRequired: true, deviceTokenRejected: true });
  });

  it('never returns the authenticator secret or backup codes from the status endpoint', async () => {
    const user = await createUser();
    const res = await api().get('/api/user/security').set(bearer(user));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ mfa: { enabled: true, totp: false, email: true, backupCodesRemaining: 0, totpEnabledAt: null } });
    expect((await api().get('/api/user/security')).status).toBe(401);
  });
});

describe('admin users console', () => {
  it('is closed to ordinary users and lets an admin deactivate an account', async () => {
    const admin = await createUser({ adminUser: true });
    const otherAdmin = await createUser({ adminUser: true });
    const user = await createUser();
    const { deviceToken } = await signIn(user.email, true);

    expect((await api().get('/api/admin/users')).status).toBe(401);
    expect((await api().get('/api/admin/users').set(bearer(user))).status).toBe(403);
    expect((await api().patch(`/api/admin/users/${admin._id}`).set(bearer(user)).send({ disabled: true })).status).toBe(403);

    const list = await api().get('/api/admin/users').query({ q: user.email }).set(bearer(admin));
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
    expect(list.body.users[0]).toMatchObject({ id: String(user._id), email: user.email, disabled: false, adminUser: false });
    expect(Object.keys(list.body.users[0])).not.toContain('password');
    expect(JSON.stringify(list.body)).not.toMatch(/tokenHash|secretEnc|emailCodeHash/);

    // Regex metacharacters in the search are literal.
    expect((await api().get('/api/admin/users').query({ q: '.*' }).set(bearer(admin))).body.total).toBe(0);

    expect((await api().patch(`/api/admin/users/${admin._id}`).set(bearer(admin)).send({ disabled: true })).status).toBe(403);
    expect((await api().patch(`/api/admin/users/${otherAdmin._id}`).set(bearer(admin)).send({ disabled: true })).status).toBe(403);

    const off = await api().patch(`/api/admin/users/${user._id}`).set(bearer(admin)).send({ disabled: true });
    expect(off.status).toBe(200);
    expect(off.body.user.disabled).toBe(true);
    expect((await api().get('/api/bills').set(bearer(user))).status).toBe(403);
    expect((await post('/api/auth/login', { email: user.email, password: PASSWORD, deviceToken })).status).toBe(403);

    const on = await api().patch(`/api/admin/users/${user._id}`).set(bearer(admin)).send({ disabled: false });
    expect(on.body.user.disabled).toBe(false);
    expect((await api().get('/api/bills').set(bearer(user))).status).toBe(200);
  });
});

describe('account deletion', () => {
  it('needs a two-step code, removes private data and keeps shared groups intact', async () => {
    const user = await createUser();
    const friend = await createUser();
    const auth = bearer(user);

    await Bill.create({ userId: user._id, storeName: 'Corner Shop', date: new Date(), total: 12.5, subtotal: 12.5, category: 'grocery', entryMethod: 'manual' });
    await Bill.create({ userId: friend._id, storeName: 'Cafe', date: new Date(), total: 8, subtotal: 8, category: 'dining', entryMethod: 'manual' });
    const member = (u: typeof user) => ({ userId: u._id, email: u.email, name: u.name, status: 'active' });
    const solo = await Event.create({ name: 'Solo trip', createdBy: user._id, members: [member(user)] });
    const shared = await Event.create({ name: 'Flat', createdBy: user._id, members: [member(user), member(friend)] });
    const split = [{ userId: user._id, amount: 5 }, { userId: friend._id, amount: 5 }];
    await Expense.create({ eventId: shared._id, description: 'Milk', amount: 10, paidBy: user._id, splitType: 'equal', splits: split, date: new Date() });
    await Expense.create({ eventId: solo._id, description: 'Fuel', amount: 40, paidBy: user._id, splitType: 'equal', splits: [{ userId: user._id, amount: 40 }], date: new Date() });

    // No code, then a wrong code: nothing is deleted.
    expect((await api().delete('/api/user').set(auth).send({})).status).toBe(400);
    expect((await api().post('/api/user/security/step-up/email-code').set(auth).send({})).status).toBe(200);
    const wrong = await api().delete('/api/user').set(auth).send({ method: 'email', code: '000000' });
    expect(wrong.status).toBe(401);
    expect(await User.exists({ _id: user._id })).toBeTruthy();

    const done = await api().delete('/api/user').set(auth).send({ method: 'email', code: lastCode() });
    expect(done.status).toBe(200);
    expect(done.body).toEqual({ deleted: true });

    expect(await User.exists({ _id: user._id })).toBeNull();
    expect(await Bill.countDocuments({ userId: user._id })).toBe(0);
    expect(await Bill.countDocuments({ userId: friend._id })).toBe(1);
    expect(await Event.exists({ _id: solo._id })).toBeNull();
    expect(await Expense.countDocuments({ eventId: solo._id })).toBe(0);

    const kept = await Event.findById(shared._id).lean();
    expect(String(kept!.createdBy)).toBe(String(friend._id));
    const formerMember = kept!.members.find((m) => String(m.userId) === String(user._id))!;
    expect(formerMember.name).toBe('Deleted user');
    expect(formerMember.email).not.toBe(user.email);
    expect(kept!.members.find((m) => String(m.userId) === String(friend._id))!.email).toBe(friend.email);
    expect(await Expense.countDocuments({ eventId: shared._id })).toBe(1);

    // The old token is dead everywhere.
    expect((await api().get('/api/bills').set(auth)).status).toBe(401);
  });

  it('refuses admin accounts', async () => {
    const admin = await createUser({ adminUser: true });
    const res = await api().delete('/api/user').set(bearer(admin)).send({ method: 'email', code: '123456' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('ADMIN_ACCOUNT');
  });
});
