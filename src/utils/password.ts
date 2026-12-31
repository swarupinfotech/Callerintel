import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';

/**
 * Password hashing for SaaS accounts. Uses scrypt (memory-hard, built into
 * Node.js — no native dependency) with a per-password random salt. The stored
 * format records all parameters so they can be raised later without breaking
 * existing hashes:
 *
 *   scrypt$<N>$<r>$<p>$<salt base64url>$<derived key base64url>
 */

type ScryptFn = (
  password: string | Buffer,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

const promisifiedScrypt: ScryptFn = (password, salt, keylen, options) =>
  new Promise<Buffer>((resolve, reject) => {
    scryptCallback(password, salt, keylen, options, (error, derivedKey) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(derivedKey);
    });
  });

export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 128;

const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 64;
const SALT_BYTES = 16;
// scrypt needs roughly 128 * N * r bytes; give it headroom above that.
const MAX_MEMORY = 64 * 1024 * 1024;

/** Returns human-readable policy violations; an empty array means acceptable. */
export function passwordPolicyIssues(password: unknown): string[] {
  if (typeof password !== 'string') {
    return ['Password must be a string.'];
  }
  const issues: string[] = [];
  if (password.length < PASSWORD_MIN_LENGTH) {
    issues.push(`Password must be at least ${PASSWORD_MIN_LENGTH} characters long.`);
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    issues.push(`Password must be at most ${PASSWORD_MAX_LENGTH} characters long.`);
  }
  if (password.trim().length === 0) {
    issues.push('Password cannot be blank.');
  }
  if (/[\u0000-\u001f\u007f]/.test(password)) {
    issues.push('Password cannot contain control characters.');
  }
  return issues;
}

function encode(buffer: Buffer): string {
  return buffer.toString('base64url');
}

function decode(value: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    return null;
  }
  try {
    return Buffer.from(value, 'base64url');
  } catch {
    return null;
  }
}

export async function hashPassword(password: string): Promise<string> {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('Password must be a non-empty string.');
  }
  const salt = randomBytes(SALT_BYTES);
  const derived = await promisifiedScrypt(password, salt, KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: MAX_MEMORY,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${encode(salt)}$${encode(derived)}`;
}

/**
 * Verifies a password against a stored hash in constant time. Malformed or
 * missing hashes always return false and never throw.
 */
export async function verifyPassword(
  password: unknown,
  storedHash: string | null | undefined,
): Promise<boolean> {
  if (typeof password !== 'string' || typeof storedHash !== 'string') {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return false;
  }
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const salt = decode(parts[4] as string);
  const expected = decode(parts[5] as string);
  if (
    !Number.isInteger(n) ||
    !Number.isInteger(r) ||
    !Number.isInteger(p) ||
    n < 2 ||
    n > 1_048_576 ||
    r < 1 ||
    r > 32 ||
    p < 1 ||
    p > 16 ||
    !salt ||
    !expected ||
    salt.length < 8 ||
    expected.length < 16
  ) {
    return false;
  }
  try {
    const derived = await promisifiedScrypt(password, salt, expected.length, {
      N: n,
      r,
      p,
      maxmem: MAX_MEMORY,
    });
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

let dummyHashPromise: Promise<string> | undefined;

/**
 * Spends comparable time verifying against a throwaway hash so that login for
 * an unknown account cannot be distinguished by timing alone.
 */
export async function verifyDummyPassword(password: string): Promise<void> {
  dummyHashPromise ??= hashPassword(randomBytes(24).toString('base64url'));
  await verifyPassword(password, await dummyHashPromise);
}
