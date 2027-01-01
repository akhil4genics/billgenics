import { describe, it, expect, vi, beforeEach } from 'vitest';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';

const SECRET = 'test-secret-for-mfa-service';
vi.hoisted(() => {
  process.env.AUTH_SECRET = 'test-secret-for-mfa-service';
});

vi.mock('../models/User', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../models/User')>();
  return {
    ...actual,
    default: {
      findOne: vi.fn(),
      findById: vi.fn(),
      updateOne: vi.fn().mockResolvedValue({ modifiedCount: 1 }),
      findOneAndUpdate: vi.fn(),
    },
  };
});
vi.mock('../lib/email', () => ({ sendEmail: vi.fn().mockResolvedValue({ success: true }) }));

import User, { type IMfaChallenge, type ITrustedDevice, type IUser } from '../models/User';
import { sendEmail } from '../lib/email';
import { encryptSecret, hashDeviceToken, hmacCode, newDeviceToken, normaliseBackupCode } from '../lib/mfaCrypto';
import { totpAt, totpStep } from '../lib/totp';
import {
  CHALLENGE_TTL_MS,
  EMAIL_RESEND_COOLDOWN_MS,
  MAX_TRUSTED_DEVICES,
  MFA_LOCK_MS,
  MFA_MAX_ATTEMPTS,
  TICKET_TTL_S,
  clearChallenge,
  consumeLoginTicket,
  enabledMethods,
  ensureStepUpChallenge,
  findTrustedDevice,
  getMfaStatus,
  issueBackupCodes,
  issueChallengeToken,
  issueLoginTicket,
  loadLoginChallenge,
  mfaLockRetryAfter,
  publicUser,
  readChallengeToken,
  sendEmailCode,
  startLoginChallenge,
  touchTrustedDevice,
  trustDevice,
  verifyMfaCode,
} from './mfa.service';

/* eslint-disable @typescript-eslint/no-explicit-any */
const findById = vi.mocked(User.findById) as any;
const updateOne = vi.mocked(User.updateOne) as any;
const findOneAndUpdate = vi.mocked(User.findOneAndUpdate) as any;
/* eslint-enable @typescript-eslint/no-explicit-any */
const sendEmailMock = vi.mocked(sendEmail);

const USER_ID = '507f1f77bcf86cd799439011';
const TOTP_SECRET = Buffer.from('12345678901234567890', 'ascii');

const minutesFromNow = (m: number) => new Date(Date.now() + m * 60_000);

function challenge(over: Partial<IMfaChallenge> = {}): IMfaChallenge {
  return {
    jti: null,
    createdAt: new Date(),
    expiresAt: minutesFromNow(10),
    attempts: 0,
    emailCodeHash: null,
    emailCodeExpiresAt: null,
    emailCodeSentAt: null,
    emailSends: 0,
    ...over,
  };
}

type UserOverrides = Partial<{
  totp: boolean;
  lastUsedStep: number | null;
  emailEnabled: boolean;
  backupCodeHashes: string[];
  lockedUntil: Date | null;
  stepUpChallenge: IMfaChallenge | null;
  mfaChallenge: IMfaChallenge | null;
  trustedDevices: ITrustedDevice[];
  activated: boolean;
  disabled: boolean;
}>;

function makeUser(over: UserOverrides = {}): IUser {
  return {
    _id: new Types.ObjectId(USER_ID),
    email: 'akhil@example.com',
    firstName: 'Akhil',
    name: 'Akhil Vijayan',
    username: 'akhil',
    adminUser: false,
    activated: over.activated ?? true,
    disabled: over.disabled ?? false,
    loginSession: { mfaChallenge: over.mfaChallenge ?? null },
    mfa: {
      totp: over.totp
        ? { secretEnc: encryptSecret(TOTP_SECRET, USER_ID), enabledAt: new Date('2026-01-01T00:00:00Z'), lastUsedStep: over.lastUsedStep ?? null }
        : null,
      pendingTotp: null,
      emailEnabled: over.emailEnabled ?? false,
      backupCodeHashes: over.backupCodeHashes,
      lockedUntil: over.lockedUntil ?? null,
      stepUpChallenge: over.stepUpChallenge ?? null,
    },
    trustedDevices: over.trustedDevices ?? [],
  } as unknown as IUser;
}

const currentTotp = () => totpAt(TOTP_SECRET, totpStep());

/** The `$set` of the first updateOne call carrying `key`. */
function setOf(key: string): unknown {
  const call = updateOne.mock.calls.find(([, update]: [unknown, { $set?: Record<string, unknown> }]) => update?.$set && key in update.$set);
  return call ? call[1].$set[key] : undefined;
}

/** Mocks the failure bookkeeping: findOneAndUpdate returns a doc with the incremented attempt count. */
function mockAttempts(path: 'loginSession.mfaChallenge' | 'mfa.stepUpChallenge', attempts: number) {
  findOneAndUpdate.mockResolvedValue(
    path === 'loginSession.mfaChallenge'
      ? { loginSession: { mfaChallenge: { attempts } }, mfa: {} }
      : { loginSession: {}, mfa: { stepUpChallenge: { attempts } } }
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  updateOne.mockResolvedValue({ modifiedCount: 1 });
  sendEmailMock.mockResolvedValue({ success: true, messageId: 'test-message' });
});

describe('status helpers', () => {
  it('getMfaStatus / enabledMethods reflect the configured methods and backup codes', () => {
    // Two-factor is mandatory: an account that never touched the settings gets email codes.
    expect(getMfaStatus(makeUser())).toEqual({ enabled: true, totp: false, email: true, backupCodesRemaining: 0, totpEnabledAt: null });
    expect(enabledMethods(makeUser())).toEqual(['email']);
    // Email codes are only ever off for an account with an authenticator app.
    expect(getMfaStatus(makeUser({ totp: true }))).toMatchObject({ enabled: true, totp: true, email: false });
    expect(enabledMethods(makeUser({ totp: true }))).toEqual(['totp']);
    const both = makeUser({ totp: true, emailEnabled: true, backupCodeHashes: ['a', 'b', 'c'] });
    expect(getMfaStatus(both)).toEqual({
      enabled: true,
      totp: true,
      email: true,
      backupCodesRemaining: 3,
      totpEnabledAt: '2026-01-01T00:00:00.000Z',
    });
    expect(enabledMethods(both)).toEqual(['totp', 'email']);
    expect(enabledMethods(makeUser({ emailEnabled: true }))).toEqual(['email']);
  });

  it('mfaLockRetryAfter is 0 unless locked, else whole seconds remaining', () => {
    const now = new Date('2026-09-21T00:00:00Z');
    expect(mfaLockRetryAfter(makeUser(), now)).toBe(0);
    expect(mfaLockRetryAfter(makeUser({ lockedUntil: new Date(now.getTime() - 1) }), now)).toBe(0);
    expect(mfaLockRetryAfter(makeUser({ lockedUntil: new Date(now.getTime() + 90_500) }), now)).toBe(91);
  });

  it('publicUser exposes only the session fields', () => {
    expect(publicUser(makeUser())).toEqual({
      id: USER_ID,
      email: 'akhil@example.com',
      name: 'Akhil Vijayan',
      firstName: 'Akhil',
      username: 'akhil',
      adminUser: false,
    });
  });
});

describe('tokens', () => {
  it('challenge tokens carry purpose + sub + jti, never id, and expire in 10 minutes', () => {
    const { token, jti, expiresAt } = issueChallengeToken(USER_ID);
    const payload = jwt.decode(token) as jwt.JwtPayload;
    expect(payload).toMatchObject({ purpose: 'mfa-challenge', sub: USER_ID, jti });
    expect(payload).not.toHaveProperty('id');
    expect(payload.exp! - payload.iat!).toBe(CHALLENGE_TTL_MS / 1000);
    expect(Math.abs(expiresAt.getTime() - payload.exp! * 1000)).toBeLessThan(2000);
    expect(readChallengeToken(token)).toEqual({ sub: USER_ID, jti });
  });

  it('login tickets carry purpose + sub + jti, never id, and expire in 60 seconds', () => {
    const payload = jwt.decode(issueLoginTicket(USER_ID)) as jwt.JwtPayload;
    expect(payload).toMatchObject({ purpose: 'login-ticket', sub: USER_ID });
    expect(typeof payload.jti).toBe('string');
    expect(payload).not.toHaveProperty('id');
    expect(payload.exp! - payload.iat!).toBe(TICKET_TTL_S);
  });

  it('readChallengeToken rejects tickets, access tokens, foreign signatures, expired and malformed tokens', () => {
    expect(readChallengeToken(issueLoginTicket(USER_ID))).toBeNull();
    expect(readChallengeToken(jwt.sign({ id: USER_ID, email: 'a@b.com' }, SECRET))).toBeNull();
    expect(readChallengeToken(jwt.sign({ purpose: 'mfa-challenge', sub: USER_ID, jti: 'j' }, 'other-secret'))).toBeNull();
    expect(readChallengeToken(jwt.sign({ purpose: 'mfa-challenge', sub: USER_ID, jti: 'j' }, SECRET, { algorithm: 'HS512' }))).toBeNull();
    expect(
      readChallengeToken(jwt.sign({ purpose: 'mfa-challenge', sub: USER_ID, jti: 'j', exp: Math.floor(Date.now() / 1000) - 5 }, SECRET))
    ).toBeNull();
    expect(readChallengeToken(jwt.sign({ purpose: 'mfa-challenge', sub: 'not-an-object-id', jti: 'j' }, SECRET))).toBeNull();
    expect(readChallengeToken('garbage')).toBeNull();
  });

  it('consumeLoginTicket burns the jti atomically and returns the user', async () => {
    const user = makeUser();
    findOneAndUpdate.mockResolvedValue(user);
    const ticket = issueLoginTicket(USER_ID);
    const { jti } = jwt.decode(ticket) as jwt.JwtPayload;

    expect(await consumeLoginTicket(ticket)).toBe(user);

    const [filter, update, opts] = findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ _id: USER_ID, 'loginSession.lastLoginTicketJti': { $ne: jti } });
    expect(update.$set).toMatchObject({ 'loginSession.lastLoginTicketJti': jti, 'loginSession.mfaChallenge': null });
    expect(update.$set['loginSession.loggedInAt']).toBeInstanceOf(Date);
    expect(update.$set['loginSession.loginSessionExpiresAt']).toBeInstanceOf(Date);
    expect(opts).toEqual({ new: true });
  });

  it('consumeLoginTicket returns null on reuse and never queries for non-tickets', async () => {
    findOneAndUpdate.mockResolvedValue(null); // the jti is already recorded → filter matches nothing
    expect(await consumeLoginTicket(issueLoginTicket(USER_ID))).toBeNull();
    expect(findOneAndUpdate).toHaveBeenCalledOnce();

    findOneAndUpdate.mockClear();
    expect(await consumeLoginTicket(issueChallengeToken(USER_ID).token)).toBeNull();
    expect(await consumeLoginTicket(jwt.sign({ id: USER_ID, email: 'a@b.com' }, SECRET))).toBeNull();
    expect(await consumeLoginTicket('nope')).toBeNull();
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe('login challenge', () => {
  it('startLoginChallenge stores a fresh challenge bound to the token jti and reports methods + hint', async () => {
    const user = makeUser({ totp: true, emailEnabled: true });
    const out = await startLoginChallenge(user);

    const { jti } = jwt.decode(out.challengeToken) as jwt.JwtPayload;
    const stored = setOf('loginSession.mfaChallenge') as IMfaChallenge;
    expect(stored).toMatchObject({ jti, attempts: 0, emailCodeHash: null, emailSends: 0 });
    expect(stored.expiresAt.getTime() - stored.createdAt.getTime()).toBe(CHALLENGE_TTL_MS);
    expect(out.methods).toEqual(['totp', 'email']);
    expect(out.emailHint).toBe('a•••l@example.com');
    expect(out.challenge).toEqual(stored);

    expect((await startLoginChallenge(makeUser({ totp: true }))).emailHint).toBeNull();
  });

  it('loadLoginChallenge resolves a live challenge', async () => {
    const { token, jti } = issueChallengeToken(USER_ID);
    const user = makeUser({ totp: true, mfaChallenge: challenge({ jti }) });
    findById.mockReturnValue({ select: vi.fn().mockResolvedValue(user) });

    const loaded = await loadLoginChallenge(token);
    expect('error' in loaded).toBe(false);
    if ('error' in loaded) throw new Error('unreachable');
    expect(loaded.user).toBe(user);
    expect(loaded.challenge.jti).toBe(jti);
    expect(findById).toHaveBeenCalledWith(USER_ID);
    expect(findById.mock.results[0].value.select).toHaveBeenCalledWith('+mfa.totp.secretEnc +mfa.pendingTotp +mfa.backupCodeHashes');
  });

  it('loadLoginChallenge reports expiry, superseded jti, missing user, disabled account', async () => {
    const { token, jti } = issueChallengeToken(USER_ID);
    const load = async (user: IUser | null) => {
      findById.mockReturnValue({ select: vi.fn().mockResolvedValue(user) });
      return loadLoginChallenge(token);
    };
    expect(await load(null)).toEqual({ error: 'MFA_CHALLENGE_EXPIRED' });
    expect(await load(makeUser({ totp: true, mfaChallenge: null }))).toEqual({ error: 'MFA_CHALLENGE_EXPIRED' });
    expect(await load(makeUser({ totp: true, mfaChallenge: challenge({ jti: 'someone-elses' }) }))).toEqual({ error: 'MFA_CHALLENGE_EXPIRED' });
    expect(await load(makeUser({ totp: true, mfaChallenge: challenge({ jti, expiresAt: new Date(Date.now() - 1) }) }))).toEqual({
      error: 'MFA_CHALLENGE_EXPIRED',
    });
    expect(await load(makeUser({ totp: true, disabled: true, mfaChallenge: challenge({ jti }) }))).toEqual({ error: 'account_disabled' });
    expect(await load(makeUser({ totp: true, activated: false, mfaChallenge: challenge({ jti }) }))).toEqual({ error: 'account_disabled' });
    // No "MFA not required" case any more: an account with nothing configured still has email codes.
    expect(await load(makeUser({ mfaChallenge: challenge({ jti }) }))).toMatchObject({ challenge: { jti } });
    expect(await loadLoginChallenge('garbage')).toEqual({ error: 'MFA_CHALLENGE_EXPIRED' });
  });

  it('clearChallenge nulls the given path', async () => {
    await clearChallenge(USER_ID, 'mfa.stepUpChallenge');
    expect(updateOne).toHaveBeenCalledWith({ _id: USER_ID }, { $set: { 'mfa.stepUpChallenge': null } });
  });
});

describe('ensureStepUpChallenge', () => {
  it('creates a fresh tokenless challenge when none is live', async () => {
    const ch = await ensureStepUpChallenge(makeUser({ stepUpChallenge: challenge({ attempts: 3, expiresAt: new Date(Date.now() - 1) }) }));
    expect(ch).toMatchObject({ jti: null, attempts: 0, emailCodeHash: null, emailSends: 0 });
    expect(setOf('mfa.stepUpChallenge')).toEqual(ch);
  });

  it('extends a live challenge, keeping its attempts and email-code state', async () => {
    const live = challenge({ attempts: 2, emailCodeHash: 'h', emailCodeExpiresAt: minutesFromNow(5), emailCodeSentAt: new Date(), emailSends: 1, expiresAt: minutesFromNow(1) });
    const ch = await ensureStepUpChallenge(makeUser({ stepUpChallenge: live }));
    expect(ch).toMatchObject({ jti: null, attempts: 2, emailCodeHash: 'h', emailSends: 1, createdAt: live.createdAt });
    expect(ch.expiresAt.getTime()).toBeGreaterThan(live.expiresAt.getTime());
    expect(setOf('mfa.stepUpChallenge')).toEqual(ch);
  });
});

describe('sendEmailCode', () => {
  const path = 'loginSession.mfaChallenge';

  it('refuses when email MFA is off', async () => {
    expect(await sendEmailCode(makeUser({ totp: true }), path, challenge(), 'signin')).toEqual({ ok: false, code: 'MFA_METHOD_NOT_ENABLED' });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('enforces the 30 s resend cooldown with a retryAfter', async () => {
    const result = await sendEmailCode(
      makeUser({ emailEnabled: true }),
      path,
      challenge({ emailCodeSentAt: new Date(Date.now() - 10_000), emailSends: 1 }),
      'signin'
    );
    expect(result).toMatchObject({ ok: false, code: 'EMAIL_CODE_COOLDOWN' });
    expect((result as { retryAfter: number }).retryAfter).toBeGreaterThanOrEqual(19);
    expect((result as { retryAfter: number }).retryAfter).toBeLessThanOrEqual(20);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('caps sends per challenge', async () => {
    const result = await sendEmailCode(
      makeUser({ emailEnabled: true }),
      path,
      challenge({ emailCodeSentAt: new Date(Date.now() - 60_000), emailSends: 5 }),
      'signin'
    );
    expect(result).toEqual({ ok: false, code: 'EMAIL_CODE_LIMIT' });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('persists nothing when the email cannot be sent', async () => {
    sendEmailMock.mockResolvedValue({ success: false, error: new Error('smtp down') });
    expect(await sendEmailCode(makeUser({ emailEnabled: true }), path, challenge(), 'signin')).toEqual({ ok: false, code: 'EMAIL_SEND_FAILED' });
    expect(updateOne).not.toHaveBeenCalled();
  });

  it('stores only the HMAC of the code it emailed, with expiry and send bookkeeping', async () => {
    const result = await sendEmailCode(makeUser({ emailEnabled: true }), 'mfa.stepUpChallenge', challenge(), 'security');
    expect(result).toEqual({ ok: true, retryAfter: EMAIL_RESEND_COOLDOWN_MS / 1000 });

    expect(sendEmailMock).toHaveBeenCalledOnce();
    const mail = sendEmailMock.mock.calls[0][0];
    expect(mail.to).toBe('akhil@example.com');
    expect(mail.subject).toBe('Your BillGenics verification code');
    expect(mail.html).toContain('security change');
    const code = /\b(\d{6})\b/.exec(mail.html)![1];

    const [filter, update] = updateOne.mock.calls[0];
    expect(filter._id.toString()).toBe(USER_ID);
    expect(update.$set['mfa.stepUpChallenge.emailCodeHash']).toBe(hmacCode('email', code));
    expect(update.$set['mfa.stepUpChallenge.emailCodeHash']).not.toContain(code);
    expect(update.$set['mfa.stepUpChallenge.emailCodeExpiresAt']).toBeInstanceOf(Date);
    expect(update.$set['mfa.stepUpChallenge.emailCodeSentAt']).toBeInstanceOf(Date);
    expect(update.$inc).toEqual({ 'mfa.stepUpChallenge.emailSends': 1 });
  });
});

describe('verifyMfaCode', () => {
  const path = 'loginSession.mfaChallenge';

  it('short-circuits with MFA_LOCKED and touches nothing while locked', async () => {
    const user = makeUser({ totp: true, lockedUntil: new Date(Date.now() + 5 * 60_000) });
    const result = await verifyMfaCode(user, path, challenge(), 'totp', currentTotp());
    expect(result).toMatchObject({ ok: false, code: 'MFA_LOCKED' });
    expect((result as { retryAfter: number }).retryAfter).toBeGreaterThan(290);
    expect(updateOne).not.toHaveBeenCalled();
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  describe('totp', () => {
    it('MFA_METHOD_NOT_ENABLED when no authenticator is configured', async () => {
      expect(await verifyMfaCode(makeUser({ emailEnabled: true }), path, challenge(), 'totp', '123456')).toEqual({
        ok: false,
        code: 'MFA_METHOD_NOT_ENABLED',
      });
      expect(findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('accepts the current code via a conditional write that also clears attempts and lock', async () => {
      const step = totpStep();
      expect(await verifyMfaCode(makeUser({ totp: true, lastUsedStep: step - 5 }), path, challenge(), 'totp', currentTotp())).toEqual({ ok: true, method: 'totp' });

      const [filter, update] = updateOne.mock.calls[0];
      expect(filter).toEqual({ _id: USER_ID, $or: [{ 'mfa.totp.lastUsedStep': null }, { 'mfa.totp.lastUsedStep': { $lt: step } }] });
      expect(update).toEqual({ $set: { 'mfa.totp.lastUsedStep': step, 'loginSession.mfaChallenge.attempts': 0, 'mfa.lockedUntil': null } });
      expect(findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('tolerates whitespace in the typed code', async () => {
      const code = currentTotp();
      expect(await verifyMfaCode(makeUser({ totp: true }), path, challenge(), 'totp', `${code.slice(0, 3)} ${code.slice(3)}`)).toEqual({ ok: true, method: 'totp' });
    });

    it('rejects a replayed step both locally and when the conditional write loses the race', async () => {
      const step = totpStep();
      mockAttempts(path, 1);
      expect(await verifyMfaCode(makeUser({ totp: true, lastUsedStep: step }), path, challenge(), 'totp', currentTotp())).toEqual({
        ok: false,
        code: 'MFA_INVALID_CODE',
        attemptsRemaining: MFA_MAX_ATTEMPTS - 1,
      });
      expect(updateOne).not.toHaveBeenCalled(); // refused before any write

      vi.clearAllMocks();
      updateOne.mockResolvedValue({ modifiedCount: 0 }); // another request stored this step first
      mockAttempts(path, 1);
      expect(await verifyMfaCode(makeUser({ totp: true }), path, challenge(), 'totp', currentTotp())).toMatchObject({ ok: false, code: 'MFA_INVALID_CODE' });
    });

    it('a wrong code charges an attempt', async () => {
      mockAttempts(path, 2);
      const wrong = String((Number(currentTotp()) + 1) % 1_000_000).padStart(6, '0');
      expect(await verifyMfaCode(makeUser({ totp: true }), path, challenge({ attempts: 1 }), 'totp', wrong)).toEqual({
        ok: false,
        code: 'MFA_INVALID_CODE',
        attemptsRemaining: 3,
      });
      const [filter, update, opts] = findOneAndUpdate.mock.calls[0];
      expect(filter).toEqual({ _id: USER_ID, 'loginSession.mfaChallenge': { $ne: null } });
      expect(update).toEqual({ $inc: { 'loginSession.mfaChallenge.attempts': 1 } });
      expect(opts).toEqual({ new: true });
      expect(updateOne).not.toHaveBeenCalled(); // no lock yet
    });

    it('the fifth failure locks for 15 minutes and resets the counter', async () => {
      mockAttempts(path, MFA_MAX_ATTEMPTS);
      expect(await verifyMfaCode(makeUser({ totp: true }), path, challenge({ attempts: 4 }), 'totp', '000000')).toEqual({
        ok: false,
        code: 'MFA_LOCKED',
        retryAfter: MFA_LOCK_MS / 1000,
      });
      const lockedUntil = setOf('mfa.lockedUntil') as Date;
      expect(lockedUntil).toBeInstanceOf(Date);
      expect(lockedUntil.getTime() - Date.now()).toBeGreaterThan(MFA_LOCK_MS - 5000);
      expect(setOf('loginSession.mfaChallenge.attempts')).toBe(0);
    });

    it('falls back to the loaded attempt count if the challenge vanished mid-flight', async () => {
      findOneAndUpdate.mockResolvedValue(null);
      expect(await verifyMfaCode(makeUser({ totp: true }), path, challenge({ attempts: 4 }), 'totp', '000000')).toMatchObject({ ok: false, code: 'MFA_LOCKED' });
    });
  });

  describe('email', () => {
    const code = '246810';
    const hash = hmacCode('email', code);

    it('MFA_METHOD_NOT_ENABLED when email MFA is off', async () => {
      expect(await verifyMfaCode(makeUser({ totp: true }), path, challenge({ emailCodeHash: hash, emailCodeExpiresAt: minutesFromNow(5) }), 'email', code)).toEqual({
        ok: false,
        code: 'MFA_METHOD_NOT_ENABLED',
      });
    });

    it('MFA_EMAIL_CODE_EXPIRED (no attempt charged) when no live code exists', async () => {
      const user = makeUser({ emailEnabled: true });
      expect(await verifyMfaCode(user, path, challenge(), 'email', code)).toEqual({ ok: false, code: 'MFA_EMAIL_CODE_EXPIRED' });
      expect(await verifyMfaCode(user, path, challenge({ emailCodeHash: hash, emailCodeExpiresAt: new Date(Date.now() - 1) }), 'email', code)).toEqual({
        ok: false,
        code: 'MFA_EMAIL_CODE_EXPIRED',
      });
      expect(findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('accepts the code once, burning the hash in the same conditional write', async () => {
      const ch = challenge({ emailCodeHash: hash, emailCodeExpiresAt: minutesFromNow(5) });
      expect(await verifyMfaCode(makeUser({ emailEnabled: true }), 'mfa.stepUpChallenge', ch, 'email', '246 810')).toEqual({ ok: true, method: 'email' });
      const [filter, update] = updateOne.mock.calls[0];
      expect(filter).toEqual({ _id: USER_ID, 'mfa.stepUpChallenge.emailCodeHash': hash });
      expect(update).toEqual({ $set: { 'mfa.stepUpChallenge.emailCodeHash': null, 'mfa.stepUpChallenge.attempts': 0, 'mfa.lockedUntil': null } });

      vi.clearAllMocks();
      updateOne.mockResolvedValue({ modifiedCount: 0 }); // already burned by a parallel request
      mockAttempts(path, 1);
      expect(await verifyMfaCode(makeUser({ emailEnabled: true }), path, ch, 'email', code)).toMatchObject({ ok: false, code: 'MFA_INVALID_CODE' });
    });

    it('a wrong code charges an attempt', async () => {
      mockAttempts(path, 1);
      const ch = challenge({ emailCodeHash: hash, emailCodeExpiresAt: minutesFromNow(5) });
      expect(await verifyMfaCode(makeUser({ emailEnabled: true }), path, ch, 'email', '000000')).toEqual({ ok: false, code: 'MFA_INVALID_CODE', attemptsRemaining: 4 });
      expect(updateOne).not.toHaveBeenCalled();
    });
  });

  describe('backup', () => {
    const plain = 'abcde-fghij';
    const hash = hmacCode('backup', normaliseBackupCode(plain));

    it('consumes a code with an atomic $pull and reports how many remain', async () => {
      const user = makeUser({ totp: true, backupCodeHashes: [hash, 'other1', 'other2'] });
      expect(await verifyMfaCode(user, path, challenge(), 'backup', 'ABCDE FGHIJ')).toEqual({ ok: true, method: 'backup', backupCodesRemaining: 2 });
      const [filter, update] = updateOne.mock.calls[0];
      expect(filter).toEqual({ _id: USER_ID, 'mfa.backupCodeHashes': hash });
      expect(update).toEqual({ $pull: { 'mfa.backupCodeHashes': hash }, $set: { 'loginSession.mfaChallenge.attempts': 0, 'mfa.lockedUntil': null } });
    });

    it('an unknown or already-used code charges an attempt', async () => {
      updateOne.mockResolvedValue({ modifiedCount: 0 });
      mockAttempts(path, 1);
      expect(await verifyMfaCode(makeUser({ totp: true, backupCodeHashes: ['x'] }), path, challenge(), 'backup', plain)).toEqual({
        ok: false,
        code: 'MFA_INVALID_CODE',
        attemptsRemaining: 4,
      });
    });
  });
});

describe('trusted devices', () => {
  const now = new Date('2026-09-21T00:00:00Z');
  const device = (token: string, expiresInMs: number): ITrustedDevice => ({
    tokenHash: hashDeviceToken(token),
    createdAt: now,
    lastUsedAt: now,
    expiresAt: new Date(now.getTime() + expiresInMs),
  });

  it('findTrustedDevice matches only a live device by token hash', () => {
    const user = makeUser({ trustedDevices: [device('live', 60_000), device('stale', -1)] });
    expect(findTrustedDevice(user, undefined, now)).toBeNull();
    expect(findTrustedDevice(user, 'unknown', now)).toBeNull();
    expect(findTrustedDevice(user, 'stale', now)).toBeNull();
    expect(findTrustedDevice(user, 'live', now)?.tokenHash).toBe(hashDeviceToken('live'));
    expect(findTrustedDevice(user, 'live', new Date(now.getTime() + 60_000))).toBeNull();
  });

  it('trustDevice prunes expired devices, appends the new hash and caps the list', async () => {
    const token = await trustDevice(USER_ID);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(updateOne).toHaveBeenCalledTimes(2);

    const [, prune] = updateOne.mock.calls[0];
    expect(prune.$pull.trustedDevices.expiresAt.$lte).toBeInstanceOf(Date);

    const [filter, push] = updateOne.mock.calls[1];
    expect(filter).toEqual({ _id: USER_ID });
    const spec = push.$push.trustedDevices;
    expect(spec.$slice).toBe(-MAX_TRUSTED_DEVICES);
    expect(spec.$sort).toEqual({ createdAt: 1 });
    expect(spec.$each).toHaveLength(1);
    expect(spec.$each[0].tokenHash).toBe(hashDeviceToken(token));
    expect(spec.$each[0].expiresAt.getTime() - spec.$each[0].createdAt.getTime()).toBe(30 * 86_400_000);
    expect(JSON.stringify(push)).not.toContain(token); // only the hash is stored
  });

  it('touchTrustedDevice updates lastUsedAt via the positional operator and swallows errors', async () => {
    const { tokenHash } = newDeviceToken();
    await touchTrustedDevice(USER_ID, tokenHash);
    expect(updateOne).toHaveBeenCalledWith({ _id: USER_ID, 'trustedDevices.tokenHash': tokenHash }, { $set: { 'trustedDevices.$.lastUsedAt': expect.any(Date) } });

    updateOne.mockRejectedValueOnce(new Error('db down'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(touchTrustedDevice(USER_ID, tokenHash)).resolves.toBeUndefined();
    spy.mockRestore();
  });
});

describe('backup codes and teardown', () => {
  it('issueBackupCodes stores only HMACs of the normalised codes and returns 8 plaintext codes', async () => {
    const codes = await issueBackupCodes(USER_ID);
    expect(codes).toHaveLength(8);
    for (const c of codes) expect(c).toMatch(/^[a-z2-7]{5}-[a-z2-7]{5}$/);
    const hashes = setOf('mfa.backupCodeHashes') as string[];
    expect(hashes).toEqual(codes.map((c) => hmacCode('backup', normaliseBackupCode(c))));
    for (const c of codes) expect(JSON.stringify(hashes)).not.toContain(c);
  });
});
