import { describe, it, expect } from 'vitest';
import {
  base32Decode,
  base32Encode,
  buildOtpauthUrl,
  generateTotpSecret,
  hotp,
  totpAt,
  totpStep,
  verifyTotp,
} from './totp';

// Shared secret of the RFC 4226 / RFC 6238 test vectors.
const RFC_SECRET = Buffer.from('12345678901234567890', 'ascii');

describe('hotp / totp', () => {
  it('matches the RFC 6238 Appendix B SHA-1 vectors (8 digits)', () => {
    const vectors: [seconds: number, code: string][] = [
      [59, '94287082'],
      [1111111109, '07081804'],
      [1111111111, '14050471'],
      [1234567890, '89005924'],
      [2000000000, '69279037'],
      [20000000000, '65353130'],
    ];
    for (const [t, code] of vectors) {
      expect(totpAt(RFC_SECRET, totpStep(t * 1000), 8)).toBe(code);
    }
  });

  it('matches the RFC 4226 Appendix D HOTP vectors (6 digits)', () => {
    const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
    expected.forEach((code, counter) => expect(hotp(RFC_SECRET, counter)).toBe(code));
  });

  it('totpStep is a 30-second counter', () => {
    expect(totpStep(0)).toBe(0);
    expect(totpStep(29_999)).toBe(0);
    expect(totpStep(30_000)).toBe(1);
    expect(totpStep(59_000)).toBe(1);
  });
});

describe('base32', () => {
  it('encodes the RFC 4648 vectors unpadded', () => {
    expect(base32Encode(Buffer.from(''))).toBe('');
    expect(base32Encode(Buffer.from('f'))).toBe('MY');
    expect(base32Encode(Buffer.from('fo'))).toBe('MZXQ');
    expect(base32Encode(Buffer.from('foo'))).toBe('MZXW6');
    expect(base32Encode(Buffer.from('foob'))).toBe('MZXW6YQ');
    expect(base32Encode(Buffer.from('fooba'))).toBe('MZXW6YTB');
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
  });

  it('round-trips a generated 20-byte secret as 32 characters', () => {
    const secret = generateTotpSecret();
    expect(secret.length).toBe(20);
    const encoded = base32Encode(secret);
    expect(encoded).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(encoded)).toEqual(secret);
  });

  it('decodes tolerantly: lowercase, spaces, dashes and = padding', () => {
    expect(base32Decode('mzxw6ytboi')).toEqual(Buffer.from('foobar'));
    expect(base32Decode('MZXW 6YTB OI')).toEqual(Buffer.from('foobar'));
    expect(base32Decode('MZXW6-YTBOI')).toEqual(Buffer.from('foobar'));
    expect(base32Decode('MZXW6YTBOI======')).toEqual(Buffer.from('foobar'));
    expect(base32Decode('MY======')).toEqual(Buffer.from('f'));
  });

  it('rejects characters outside the alphabet', () => {
    expect(() => base32Decode('MZXW1')).toThrow(/Invalid base32/);
    expect(() => base32Decode('MZXW!')).toThrow(/Invalid base32/);
  });
});

describe('verifyTotp', () => {
  const nowMs = 1_700_000_000_000;
  const step = totpStep(nowMs);

  it('accepts the current step and one either side, returning the matched step', () => {
    expect(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, step), { nowMs })).toBe(step);
    expect(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, step - 1), { nowMs })).toBe(step - 1);
    expect(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, step + 1), { nowMs })).toBe(step + 1);
  });

  it('rejects codes two steps away', () => {
    expect(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, step - 2), { nowMs })).toBeNull();
    expect(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, step + 2), { nowMs })).toBeNull();
  });

  it('honours a wider window when asked', () => {
    expect(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, step + 2), { nowMs, window: 2 })).toBe(step + 2);
  });

  it('minStep refuses a replay of the same or an earlier step but not a later one', () => {
    expect(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, step), { nowMs, minStep: step })).toBeNull();
    expect(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, step - 1), { nowMs, minStep: step - 1 })).toBeNull();
    expect(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, step + 1), { nowMs, minStep: step })).toBe(step + 1);
    expect(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, step), { nowMs, minStep: null })).toBe(step);
  });

  it('rejects anything that is not exactly six digits', () => {
    expect(verifyTotp(RFC_SECRET, '12345', { nowMs })).toBeNull();
    expect(verifyTotp(RFC_SECRET, '1234567', { nowMs })).toBeNull();
    expect(verifyTotp(RFC_SECRET, 'abcdef', { nowMs })).toBeNull();
    expect(verifyTotp(RFC_SECRET, '', { nowMs })).toBeNull();
    expect(verifyTotp(RFC_SECRET, '123 456', { nowMs })).toBeNull();
  });

  it('a wrong secret never matches', () => {
    const other = Buffer.from('09876543210987654321', 'ascii');
    expect(verifyTotp(other, totpAt(RFC_SECRET, step), { nowMs })).toBeNull();
  });
});

describe('buildOtpauthUrl', () => {
  it('percent-encodes issuer and account name and fixes the algorithm parameters', () => {
    const url = buildOtpauthUrl({ secretBase32: 'MZXW6YTBOI', accountName: 'a+b@ex ample.com', issuer: 'Pics Genics' });
    expect(url).toBe(
      'otpauth://totp/Pics%20Genics:a%2Bb%40ex%20ample.com?secret=MZXW6YTBOI&issuer=Pics%20Genics&algorithm=SHA1&digits=6&period=30'
    );
  });
});
