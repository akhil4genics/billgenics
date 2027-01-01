import { describe, it, expect, vi } from 'vitest';

// mfaCrypto derives its keys from AUTH_SECRET at import time.
vi.hoisted(() => {
  process.env.AUTH_SECRET = 'test-secret-for-mfa-crypto';
});

import {
  decryptSecret,
  deriveKey,
  encryptSecret,
  generateBackupCodes,
  generateEmailCode,
  hashDeviceToken,
  hmacCode,
  maskEmail,
  newDeviceToken,
  normaliseBackupCode,
  safeEqualHex,
} from './mfaCrypto';

describe('deriveKey', () => {
  it('yields 32 bytes and separates by info', () => {
    const a = deriveKey('billgenics-a');
    const b = deriveKey('billgenics-b');
    expect(a.length).toBe(32);
    expect(a.equals(deriveKey('billgenics-a'))).toBe(true);
    expect(a.equals(b)).toBe(false);
  });
});

describe('encryptSecret / decryptSecret', () => {
  const plain = Buffer.from('0123456789abcdef0123', 'ascii');

  it('round-trips and uses a fresh IV each time', () => {
    const enc1 = encryptSecret(plain, 'user-1');
    const enc2 = encryptSecret(plain, 'user-1');
    expect(enc1).toMatch(/^[A-Za-z0-9_-]+$/); // base64url
    expect(enc1).not.toBe(enc2);
    expect(decryptSecret(enc1, 'user-1')).toEqual(plain);
    expect(decryptSecret(enc2, 'user-1')).toEqual(plain);
  });

  it('throws when the ciphertext is tampered with', () => {
    const raw = Buffer.from(encryptSecret(plain, 'user-1'), 'base64url');
    raw[raw.length - 1] ^= 0x01; // flip a bit in the ciphertext
    expect(() => decryptSecret(raw.toString('base64url'), 'user-1')).toThrow();
    const tag = Buffer.from(encryptSecret(plain, 'user-1'), 'base64url');
    tag[12] ^= 0x01; // flip a bit in the auth tag
    expect(() => decryptSecret(tag.toString('base64url'), 'user-1')).toThrow();
  });

  it('throws when decrypted for a different user (AAD mismatch)', () => {
    const enc = encryptSecret(plain, 'user-1');
    expect(() => decryptSecret(enc, 'user-2')).toThrow();
  });

  it('throws on malformed input', () => {
    expect(() => decryptSecret('', 'user-1')).toThrow(/Malformed/);
    expect(() => decryptSecret('AAAA', 'user-1')).toThrow(/Malformed/);
  });
});

describe('hmacCode / safeEqualHex', () => {
  it('is deterministic hex and keyed separately per kind', () => {
    const email = hmacCode('email', '123456');
    expect(email).toMatch(/^[0-9a-f]{64}$/);
    expect(hmacCode('email', '123456')).toBe(email);
    expect(hmacCode('backup', '123456')).not.toBe(email);
    expect(hmacCode('email', '123457')).not.toBe(email);
  });

  it('safeEqualHex compares equal-length hex only', () => {
    const a = hmacCode('email', 'x');
    expect(safeEqualHex(a, a)).toBe(true);
    expect(safeEqualHex(a, hmacCode('email', 'y'))).toBe(false);
    expect(safeEqualHex(a, a.slice(2))).toBe(false);
    expect(safeEqualHex('', '')).toBe(false);
  });
});

describe('one-time codes', () => {
  it('generateEmailCode is six digits, zero-padded', () => {
    for (let i = 0; i < 50; i++) expect(generateEmailCode()).toMatch(/^\d{6}$/);
  });

  it('generateBackupCodes yields 8 unique xxxxx-xxxxx codes', () => {
    const codes = generateBackupCodes();
    expect(codes).toHaveLength(8);
    expect(new Set(codes).size).toBe(8);
    for (const c of codes) expect(c).toMatch(/^[a-z2-7]{5}-[a-z2-7]{5}$/);
    expect(generateBackupCodes(3)).toHaveLength(3);
  });

  it('normaliseBackupCode lowercases and strips separators and out-of-alphabet characters', () => {
    expect(normaliseBackupCode('ABCDE-FGHIJ')).toBe('abcdefghij');
    expect(normaliseBackupCode('  abcde fghij ')).toBe('abcdefghij');
    expect(normaliseBackupCode('ab1c8d9e0-23456')).toBe('abcde23456');
  });
});

describe('device tokens', () => {
  it('newDeviceToken is 43 base64url chars whose stored hash matches hashDeviceToken', () => {
    const { token, tokenHash } = newDeviceToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashDeviceToken(token)).toBe(tokenHash);
    expect(newDeviceToken().token).not.toBe(token);
  });
});

describe('maskEmail', () => {
  it('keeps the first and last character of the local part plus the domain', () => {
    expect(maskEmail('akhil@example.com')).toBe('a•••l@example.com');
    expect(maskEmail('abc@example.com')).toBe('a•••c@example.com');
  });

  it('keeps only the first character of short local parts', () => {
    expect(maskEmail('ab@x.io')).toBe('a•••@x.io');
    expect(maskEmail('a@x.io')).toBe('a•••@x.io');
  });

  it('degrades safely for junk', () => {
    expect(maskEmail('nope')).toBe('•••');
    expect(maskEmail('@x.io')).toBe('•••');
  });
});
