import { createHmac, randomBytes, timingSafeEqual } from 'crypto';

/**
 * RFC 4226 (HOTP) / RFC 6238 (TOTP) with the parameters every authenticator app defaults to:
 * HMAC-SHA1, 6 digits, 30-second steps. Pure — no I/O, no clock access unless asked.
 */

export const TOTP_PERIOD = 30;
export const TOTP_DIGITS = 6;
/** Steps either side of "now" that are still accepted (clock drift). */
export const TOTP_WINDOW = 1;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32, uppercase, unpadded — the form authenticator apps take. */
export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
      value &= (1 << bits) - 1;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Tolerant of case, whitespace, dashes and `=` padding; throws on any other character. */
export function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '');
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error(`Invalid base32 character: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
      value &= (1 << bits) - 1;
    }
  }
  return Buffer.from(bytes);
}

/** HOTP: HMAC-SHA1 over the 8-byte big-endian counter, dynamically truncated (RFC 4226 §5.3). */
export function hotp(secret: Buffer, counter: number, digits: number = TOTP_DIGITS): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', secret).update(msg).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const bin =
    ((mac[offset] & 0x7f) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

export function totpStep(nowMs: number = Date.now(), period: number = TOTP_PERIOD): number {
  return Math.floor(nowMs / 1000 / period);
}

export function totpAt(secret: Buffer, step: number, digits: number = TOTP_DIGITS): string {
  return hotp(secret, step, digits);
}

export interface VerifyTotpOptions {
  nowMs?: number;
  window?: number;
  /** Highest step already accepted; steps at or below it are refused (replay protection). */
  minStep?: number | null;
}

/**
 * Returns the step the code matched (so the caller can persist it as the new minStep), or null.
 * Only 6-digit codes are considered.
 */
export function verifyTotp(secret: Buffer, code: string, options: VerifyTotpOptions = {}): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const { nowMs = Date.now(), window = TOTP_WINDOW, minStep = null } = options;
  const current = totpStep(nowMs);
  const expected = Buffer.from(code);
  for (let delta = -window; delta <= window; delta++) {
    const step = current + delta;
    if (minStep !== null && step <= minStep) continue;
    if (timingSafeEqual(Buffer.from(totpAt(secret, step)), expected)) return step;
  }
  return null;
}

/** 160-bit seed, the size SHA-1 HOTP is specified for. */
export function generateTotpSecret(): Buffer {
  return randomBytes(20);
}

export function buildOtpauthUrl(params: { secretBase32: string; accountName: string; issuer: string }): string {
  const issuer = encodeURIComponent(params.issuer);
  const account = encodeURIComponent(params.accountName);
  return `otpauth://totp/${issuer}:${account}?secret=${params.secretBase32}&issuer=${issuer}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_PERIOD}`;
}
