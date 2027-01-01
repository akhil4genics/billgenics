import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'crypto';

/**
 * Key material and one-way transforms for 2FA. Everything here is keyed off AUTH_SECRET via HKDF
 * with a distinct `info` per use, so a TOTP seed, an email code HMAC and a backup code HMAC can
 * never be confused for one another even though they share a root secret.
 */

if (!process.env.AUTH_SECRET) {
  throw new Error('AUTH_SECRET environment variable is not defined');
}

const AUTH_SECRET = process.env.AUTH_SECRET;

export function deriveKey(info: string): Buffer {
  return Buffer.from(hkdfSync('sha256', AUTH_SECRET, '', info, 32));
}

const TOTP_KEY = deriveKey('billgenics-totp-v1');
const CODE_KEYS: Record<'email' | 'backup', Buffer> = {
  email: deriveKey('billgenics-mfa-email-v1'),
  backup: deriveKey('billgenics-mfa-backup-v1'),
};

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** AES-256-GCM; the AAD (the user id) binds the ciphertext to its owner. Output is base64url `iv|tag|ciphertext`. */
export function encryptSecret(plain: Buffer, aad: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', TOTP_KEY, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
}

/** Throws when the ciphertext was tampered with or was encrypted for a different AAD. */
export function decryptSecret(enc: string, aad: string): Buffer {
  const buf = Buffer.from(enc, 'base64url');
  if (buf.length < IV_BYTES + TAG_BYTES) throw new Error('Malformed encrypted secret');
  const decipher = createDecipheriv('aes-256-gcm', TOTP_KEY, buf.subarray(0, IV_BYTES));
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(buf.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([decipher.update(buf.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
}

/** Keyed hash of a one-time code, so a DB leak yields nothing usable. Hex. */
export function hmacCode(kind: 'email' | 'backup', value: string): string {
  return createHmac('sha256', CODE_KEYS[kind]).update(value, 'utf8').digest('hex');
}

export function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  return bufA.length === bufB.length && bufA.length > 0 && timingSafeEqual(bufA, bufB);
}

export function generateEmailCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

const BACKUP_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** `xxxxx-xxxxx` over a lowercase base32 alphabet: 50 bits each, easy to read out. */
export function generateBackupCodes(count: number = 8): string[] {
  const group = () => Array.from({ length: 5 }, () => BACKUP_ALPHABET[randomInt(BACKUP_ALPHABET.length)]).join('');
  return Array.from({ length: count }, () => `${group()}-${group()}`);
}

/** What the user typed → canonical form hashed at issue time (case and separators don't matter). */
export function normaliseBackupCode(input: string): string {
  return input.toLowerCase().replace(/[^a-z2-7]/g, '');
}

export function hashDeviceToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** The raw token goes to the browser once; only its hash is stored. */
export function newDeviceToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, tokenHash: hashDeviceToken(token) };
}

/** `akhil@example.com` → `a•••l@example.com`; short local parts keep only their first character. */
export function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return '•••';
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const last = local.length >= 3 ? local[local.length - 1] : '';
  return `${local[0]}•••${last}@${domain}`;
}
