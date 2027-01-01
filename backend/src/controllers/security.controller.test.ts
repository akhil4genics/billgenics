import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Response } from 'express';
import { Types } from 'mongoose';

vi.hoisted(() => {
  process.env.AUTH_SECRET = 'test-secret-for-security-controller';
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

import User, { type IMfaChallenge, type IPendingTotp, type IUser } from '../models/User';
import { sendEmail } from '../lib/email';
import type { AuthRequest } from '../middleware/auth';
import { decryptSecret, encryptSecret, hmacCode, normaliseBackupCode } from '../lib/mfaCrypto';
import { base32Decode, totpAt, totpStep } from '../lib/totp';
import {
  getSecurity,
  regenerateBackupCodes,
  setEmailMethod,
  stepUpEmailCode,
  totpConfirm,
  totpDisable,
  totpSetup,
} from './security.controller';

/* eslint-disable @typescript-eslint/no-explicit-any */
const findById = vi.mocked(User.findById) as any;
const updateOne = vi.mocked(User.updateOne) as any;
const findOneAndUpdate = vi.mocked(User.findOneAndUpdate) as any;
/* eslint-enable @typescript-eslint/no-explicit-any */
const sendEmailMock = vi.mocked(sendEmail);

const USER_ID = '507f1f77bcf86cd799439011';
const TOTP_SECRET = Buffer.from('12345678901234567890', 'ascii');
const BACKUP_PLAIN = 'abcde-fghij';
const BACKUP_HASH = hmacCode('backup', normaliseBackupCode(BACKUP_PLAIN));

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

const req = (body: unknown = undefined) => ({ user: { id: USER_ID, email: 'akhil@example.com' }, body }) as AuthRequest;

type UserOverrides = Partial<{
  totp: boolean;
  emailEnabled: boolean;
  backupCodeHashes: string[];
  pendingTotp: IPendingTotp | null;
  lockedUntil: Date | null;
  stepUpChallenge: IMfaChallenge | null;
}>;

function makeUser(over: UserOverrides = {}): IUser {
  return {
    _id: new Types.ObjectId(USER_ID),
    email: 'akhil@example.com',
    firstName: 'Akhil',
    name: 'Akhil Vijayan',
    username: 'akhil',
    adminUser: false,
    activated: true,
    disabled: false,
    loginSession: { mfaChallenge: null },
    mfa: {
      totp: over.totp ? { secretEnc: encryptSecret(TOTP_SECRET, USER_ID), enabledAt: new Date('2026-01-01T00:00:00Z'), lastUsedStep: null } : null,
      pendingTotp: over.pendingTotp ?? null,
      emailEnabled: over.emailEnabled ?? false,
      backupCodeHashes: over.backupCodeHashes,
      lockedUntil: over.lockedUntil ?? null,
      stepUpChallenge: over.stepUpChallenge ?? null,
    },
    trustedDevices: [],
  } as unknown as IUser;
}

/** Every `User.findById(...).select(...)` in the request resolves to `user` (mutations re-read the same doc). */
function mockLoad(user: IUser | null) {
  const select = vi.fn().mockResolvedValue(user);
  findById.mockReturnValue({ select });
  return select;
}

const pending = (ageMs = 0): IPendingTotp => ({ secretEnc: encryptSecret(TOTP_SECRET, USER_ID), createdAt: new Date(Date.now() - ageMs) });
const currentTotp = () => totpAt(TOTP_SECRET, totpStep());
const stepUp = { method: 'totp', code: currentTotp() };

type SetCall = [unknown, { $set?: Record<string, unknown> }];
const setCalls = (key: string): SetCall[] => updateOne.mock.calls.filter(([, u]: SetCall) => u?.$set && key in u.$set);
/** Value the first `$set` of `key` wrote. */
const setOf = (key: string): unknown => setCalls(key)[0]?.[1].$set?.[key];
/** Value the most recent `$set` of `key` wrote (a path may be written more than once per request). */
const lastSetOf = (key: string): unknown => {
  const calls = setCalls(key);
  return calls[calls.length - 1]?.[1].$set?.[key];
};
const wasSet = (key: string) => setCalls(key).length > 0;

beforeEach(() => {
  vi.clearAllMocks();
  updateOne.mockResolvedValue({ modifiedCount: 1 });
  sendEmailMock.mockResolvedValue({ success: true, messageId: 'test-message' });
});

describe('GET /api/user/security', () => {
  it('reports the MFA status with the secrets selected', async () => {
    const select = mockLoad(makeUser({ totp: true, emailEnabled: true, backupCodeHashes: ['a', 'b'] }));
    const res = mockRes();
    await getSecurity(req(), res as Response);
    expect(res.body).toEqual({ mfa: { enabled: true, totp: true, email: true, backupCodesRemaining: 2, totpEnabledAt: '2026-01-01T00:00:00.000Z' } });
    expect(findById).toHaveBeenCalledWith(USER_ID);
    expect(select).toHaveBeenCalledWith('+mfa.totp.secretEnc +mfa.pendingTotp +mfa.backupCodeHashes');
  });

  it('404 when the user is gone', async () => {
    mockLoad(null);
    const res = mockRes();
    await getSecurity(req(), res as Response);
    expect(res.statusCode).toBe(404);
  });
});

describe('POST /api/user/security/totp/setup', () => {
  it('409 TOTP_ALREADY_ENABLED', async () => {
    mockLoad(makeUser({ totp: true }));
    const res = mockRes();
    await totpSetup(req(), res as Response);
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: 'TOTP_ALREADY_ENABLED' });
    expect(updateOne).not.toHaveBeenCalled();
  });

  it('stores the pending seed encrypted for this user and returns it as base32 + otpauth URL', async () => {
    mockLoad(makeUser());
    const res = mockRes();
    await totpSetup(req(), res as Response);

    const { secret, otpauthUrl } = res.body as { secret: string; otpauthUrl: string };
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(otpauthUrl).toBe(`otpauth://totp/BillGenics:akhil%40example.com?secret=${secret}&issuer=BillGenics&algorithm=SHA1&digits=6&period=30`);

    const stored = setOf('mfa.pendingTotp') as IPendingTotp;
    expect(stored.createdAt).toBeInstanceOf(Date);
    expect(stored.secretEnc).not.toContain(secret);
    expect(decryptSecret(stored.secretEnc, USER_ID)).toEqual(base32Decode(secret));
    expect(() => decryptSecret(stored.secretEnc, 'someone-else')).toThrow();
  });
});

describe('POST /api/user/security/totp/confirm', () => {
  it('400 for a non-6-digit code, before any lookup', async () => {
    const res = mockRes();
    await totpConfirm(req({ code: '12345' }), res as Response);
    expect(res.statusCode).toBe(400);
    expect(findById).not.toHaveBeenCalled();
  });

  it('400 TOTP_SETUP_REQUIRED without a pending setup, 400 TOTP_SETUP_EXPIRED after 15 minutes', async () => {
    mockLoad(makeUser());
    let res = mockRes();
    await totpConfirm(req({ code: currentTotp() }), res as Response);
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ code: 'TOTP_SETUP_REQUIRED' });

    mockLoad(makeUser({ pendingTotp: pending(16 * 60_000) }));
    res = mockRes();
    await totpConfirm(req({ code: currentTotp() }), res as Response);
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ code: 'TOTP_SETUP_EXPIRED' });
    expect(updateOne).not.toHaveBeenCalled();
  });

  it('409 when an authenticator is already enabled', async () => {
    mockLoad(makeUser({ totp: true, pendingTotp: pending() }));
    const res = mockRes();
    await totpConfirm(req({ code: currentTotp() }), res as Response);
    expect(res.statusCode).toBe(409);
  });

  it('401 MFA_INVALID_CODE for a wrong code, charging no attempts and never locking', async () => {
    mockLoad(makeUser({ pendingTotp: pending() }));
    const wrong = String((Number(currentTotp()) + 1) % 1_000_000).padStart(6, '0');
    const res = mockRes();
    await totpConfirm(req({ code: wrong }), res as Response);
    expect(res.statusCode).toBe(401);
    expect(res.body).toMatchObject({ code: 'MFA_INVALID_CODE' });
    expect(updateOne).not.toHaveBeenCalled();
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('enables TOTP as the first method: seed promoted, step pinned, 8 backup codes issued once', async () => {
    const pend = pending();
    const enabled = makeUser({ totp: true, backupCodeHashes: new Array(8).fill('h') });
    findById.mockReturnValueOnce({ select: vi.fn().mockResolvedValue(makeUser({ pendingTotp: pend })) }).mockReturnValue({ select: vi.fn().mockResolvedValue(enabled) });

    const res = mockRes();
    await totpConfirm(req({ code: ` ${currentTotp()} ` }), res as Response);

    expect(res.statusCode).toBeUndefined();
    const body = res.body as { mfa: { totp: boolean; enabled: boolean }; backupCodes: string[] };
    expect(body.mfa).toMatchObject({ enabled: true, totp: true, backupCodesRemaining: 8 });
    expect(body.backupCodes).toHaveLength(8);
    for (const c of body.backupCodes) expect(c).toMatch(/^[a-z2-7]{5}-[a-z2-7]{5}$/);

    const totp = setOf('mfa.totp') as { secretEnc: string; enabledAt: Date; lastUsedStep: number };
    expect(totp.secretEnc).toBe(pend.secretEnc);
    expect(totp.enabledAt).toBeInstanceOf(Date);
    expect(totp.lastUsedStep).toBe(totpStep());
    expect(setOf('mfa.pendingTotp')).toBeNull();
    // Email codes were implicitly on; adding the app records that instead of switching them off.
    expect(setOf('mfa.emailEnabled')).toBe(true);
    expect(setOf('mfa.backupCodeHashes')).toEqual(body.backupCodes.map((c) => hmacCode('backup', normaliseBackupCode(c))));
  });

  it('adding TOTP as a second method does not reissue backup codes', async () => {
    mockLoad(makeUser({ emailEnabled: true, pendingTotp: pending(), backupCodeHashes: ['keep'] }));
    const res = mockRes();
    await totpConfirm(req({ code: currentTotp() }), res as Response);
    expect(res.body).not.toHaveProperty('backupCodes');
    expect(wasSet('mfa.backupCodeHashes')).toBe(false);
    expect(wasSet('mfa.totp')).toBe(true);
  });
});

describe('DELETE /api/user/security/totp', () => {
  it('400 MFA_METHOD_NOT_ENABLED when there is nothing to remove', async () => {
    mockLoad(makeUser({ emailEnabled: true }));
    const res = mockRes();
    await totpDisable(req(stepUp), res as Response);
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ code: 'MFA_METHOD_NOT_ENABLED' });
  });

  it('requires step-up: 400 MFA_STEP_UP_REQUIRED without a code, 401 for a wrong one, 429 while locked', async () => {
    mockLoad(makeUser({ totp: true }));
    let res = mockRes();
    await totpDisable(req({}), res as Response);
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ code: 'MFA_STEP_UP_REQUIRED' });
    expect(wasSet('mfa.totp')).toBe(false);

    findOneAndUpdate.mockResolvedValue({ loginSession: {}, mfa: { stepUpChallenge: { attempts: 1 } } });
    res = mockRes();
    await totpDisable(req({ method: 'totp', code: '000000' }), res as Response);
    expect(res.statusCode).toBe(401);
    expect(res.body).toMatchObject({ code: 'MFA_INVALID_CODE', attemptsRemaining: 4 });
    expect(wasSet('mfa.stepUpChallenge')).toBe(true); // the challenge was opened...
    expect(wasSet('mfa.totp')).toBe(false); // ...but nothing was changed

    mockLoad(makeUser({ totp: true, lockedUntil: new Date(Date.now() + 60_000) }));
    res = mockRes();
    await totpDisable(req(stepUp), res as Response);
    expect(res.statusCode).toBe(429);
    expect(res.body).toMatchObject({ code: 'MFA_LOCKED' });
  });

  it('removing the authenticator hands over to email codes: two-step stays on, devices and backup codes are kept', async () => {
    findById
      .mockReturnValueOnce({ select: vi.fn().mockResolvedValue(makeUser({ totp: true, backupCodeHashes: ['h'] })) })
      .mockReturnValue({ select: vi.fn().mockResolvedValue(makeUser()) });
    const res = mockRes();
    await totpDisable(req(stepUp), res as Response);

    expect(res.statusCode).toBeUndefined();
    expect(res.body).toEqual({ mfa: { enabled: true, totp: false, email: true, backupCodesRemaining: 0, totpEnabledAt: null } });
    expect(setOf('mfa.totp')).toBeNull();
    expect(setOf('mfa.stepUpChallenge')).toMatchObject({ jti: null, attempts: 0 }); // step-up challenge opened...
    expect(lastSetOf('mfa.stepUpChallenge')).toBeNull(); // ...and cleared after success
    expect(wasSet('trustedDevices')).toBe(false);
    expect(wasSet('mfa.backupCodeHashes')).toBe(false);
  });

  it('keeps devices and backup codes when email MFA remains', async () => {
    mockLoad(makeUser({ totp: true, emailEnabled: true, backupCodeHashes: [BACKUP_HASH] }));
    const res = mockRes();
    await totpDisable(req({ method: 'backup', code: BACKUP_PLAIN.toUpperCase() }), res as Response);
    expect(res.statusCode).toBeUndefined();
    expect(setOf('mfa.totp')).toBeNull();
    expect(wasSet('trustedDevices')).toBe(false);
  });
});

describe('POST /api/user/security/email', () => {
  it('400 without a boolean `enabled`', async () => {
    const res = mockRes();
    await setEmailMethod(req({ enabled: 'yes' }), res as Response);
    expect(res.statusCode).toBe(400);
  });

  it('email codes are already on for an account with no authenticator; enabling just records the choice', async () => {
    mockLoad(makeUser());
    const res = mockRes();
    await setEmailMethod(req({ enabled: true }), res as Response);

    expect(setOf('mfa.emailEnabled')).toBe(true);
    expect(res.body).toEqual({ mfa: expect.objectContaining({ enabled: true, email: true }) });
    expect(res.body).not.toHaveProperty('backupCodes');
  });

  it('enabling as a second method issues no codes; enabling when already on is a no-op', async () => {
    mockLoad(makeUser({ totp: true, backupCodeHashes: ['keep'] }));
    let res = mockRes();
    await setEmailMethod(req({ enabled: true }), res as Response);
    expect(res.body).not.toHaveProperty('backupCodes');
    expect(wasSet('mfa.backupCodeHashes')).toBe(false);

    vi.clearAllMocks();
    mockLoad(makeUser({ emailEnabled: true }));
    res = mockRes();
    await setEmailMethod(req({ enabled: true }), res as Response);
    expect(res.body).toEqual({ mfa: expect.objectContaining({ email: true }) });
    expect(updateOne).not.toHaveBeenCalled();
  });

  it('disabling when already off is a no-op; disabling requires step-up', async () => {
    mockLoad(makeUser({ totp: true }));
    let res = mockRes();
    await setEmailMethod(req({ enabled: false }), res as Response);
    expect(res.statusCode).toBeUndefined();
    expect(updateOne).not.toHaveBeenCalled();

    mockLoad(makeUser({ totp: true, emailEnabled: true }));
    res = mockRes();
    await setEmailMethod(req({ enabled: false }), res as Response);
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ code: 'MFA_STEP_UP_REQUIRED' });
    expect(wasSet('mfa.emailEnabled')).toBe(false);
  });

  it('409 MFA_LAST_METHOD: email codes cannot be turned off without an authenticator, even with a valid code', async () => {
    for (const user of [makeUser(), makeUser({ emailEnabled: true, backupCodeHashes: [BACKUP_HASH] })]) {
      vi.clearAllMocks();
      mockLoad(user);
      const res = mockRes();
      await setEmailMethod(req({ enabled: false, method: 'backup', code: BACKUP_PLAIN }), res as Response);
      expect(res.statusCode).toBe(409);
      expect(res.body).toMatchObject({ code: 'MFA_LAST_METHOD' });
      expect(updateOne).not.toHaveBeenCalled();
    }
  });

  it('disabling email while TOTP remains keeps the rest of MFA intact', async () => {
    mockLoad(makeUser({ totp: true, emailEnabled: true }));
    const res = mockRes();
    await setEmailMethod(req({ enabled: false, ...stepUp }), res as Response);
    expect(res.statusCode).toBeUndefined();
    expect(setOf('mfa.emailEnabled')).toBe(false);
    expect(wasSet('trustedDevices')).toBe(false);
  });
});

describe('POST /api/user/security/backup-codes', () => {
  it('requires step-up, then replaces the codes and returns the new plaintext once', async () => {
    mockLoad(makeUser({ totp: true, backupCodeHashes: ['old'] }));
    let res = mockRes();
    await regenerateBackupCodes(req({}), res as Response);
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ code: 'MFA_STEP_UP_REQUIRED' });

    vi.clearAllMocks();
    updateOne.mockResolvedValue({ modifiedCount: 1 });
    mockLoad(makeUser({ totp: true, backupCodeHashes: ['old'] }));
    res = mockRes();
    await regenerateBackupCodes(req(stepUp), res as Response);
    const { backupCodes } = res.body as { backupCodes: string[] };
    expect(backupCodes).toHaveLength(8);
    expect(setOf('mfa.backupCodeHashes')).toEqual(backupCodes.map((c) => hmacCode('backup', normaliseBackupCode(c))));
  });
});

describe('POST /api/user/security/step-up/email-code', () => {
  it('400 MFA_METHOD_NOT_ENABLED when email MFA is off', async () => {
    mockLoad(makeUser({ totp: true }));
    const res = mockRes();
    await stepUpEmailCode(req(), res as Response);
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ code: 'MFA_METHOD_NOT_ENABLED' });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('opens a step-up challenge and emails a code with the security copy', async () => {
    mockLoad(makeUser({ emailEnabled: true }));
    const res = mockRes();
    await stepUpEmailCode(req(), res as Response);

    expect(res.body).toEqual({ sent: true, retryAfter: 30 });
    expect(setOf('mfa.stepUpChallenge')).toMatchObject({ jti: null, attempts: 0 });
    expect(sendEmailMock).toHaveBeenCalledOnce();
    expect(sendEmailMock.mock.calls[0][0].html).toContain('security change');
    expect(setOf('mfa.stepUpChallenge.emailCodeHash')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('maps a resend inside the cooldown to 429 EMAIL_CODE_COOLDOWN', async () => {
    mockLoad(
      makeUser({
        emailEnabled: true,
        stepUpChallenge: {
          jti: null,
          createdAt: new Date(),
          expiresAt: new Date(Date.now() + 5 * 60_000),
          attempts: 0,
          emailCodeHash: 'h',
          emailCodeExpiresAt: new Date(Date.now() + 5 * 60_000),
          emailCodeSentAt: new Date(Date.now() - 5_000),
          emailSends: 1,
        },
      })
    );
    const res = mockRes();
    await stepUpEmailCode(req(), res as Response);
    expect(res.statusCode).toBe(429);
    expect(res.body).toMatchObject({ code: 'EMAIL_CODE_COOLDOWN', retryAfter: expect.any(Number) });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });
});
