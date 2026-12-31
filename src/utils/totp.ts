import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * RFC 4648 base32 (no padding) and RFC 6238 TOTP / RFC 4226 HOTP helpers.
 * Implemented directly on node:crypto so MFA adds no third-party dependency.
 */

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export const TOTP_DEFAULT_DIGITS = 6;
export const TOTP_DEFAULT_PERIOD_SECONDS = 30;
export const TOTP_DEFAULT_WINDOW = 1;
export const TOTP_SECRET_BYTES = 20;

export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(encoded: string): Buffer {
  const normalized = encoded.toUpperCase().replace(/[\s=]/g, '');
  if (normalized.length === 0) {
    throw new Error('Base32 value is empty.');
  }
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of normalized) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) {
      throw new Error('Base32 value contains an invalid character.');
    }
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(bytes = TOTP_SECRET_BYTES): string {
  if (!Number.isInteger(bytes) || bytes < 16 || bytes > 64) {
    throw new Error('TOTP secret length must be an integer between 16 and 64 bytes.');
  }
  return base32Encode(randomBytes(bytes));
}

export interface TotpOptions {
  digits?: number;
  periodSeconds?: number;
}

/** RFC 4226 HOTP value for an explicit counter. Returned zero-padded to `digits`. */
export function generateHotp(
  secret: string | Buffer,
  counter: number,
  options: TotpOptions = {},
): string {
  const digits = options.digits ?? TOTP_DEFAULT_DIGITS;
  if (!Number.isInteger(digits) || digits < 6 || digits > 10) {
    throw new Error('HOTP digits must be between 6 and 10.');
  }
  if (!Number.isSafeInteger(counter) || counter < 0) {
    throw new Error('HOTP counter must be a non-negative integer.');
  }
  const key = typeof secret === 'string' ? base32Decode(secret) : secret;
  const message = Buffer.alloc(8);
  const high = Math.floor(counter / 0x1_0000_0000);
  const low = counter >>> 0;
  message.writeUInt32BE(high >>> 0, 0);
  message.writeUInt32BE(low, 4);
  const digest = createHmac('sha1', key).update(message).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);
  return String(binary % 10 ** digits).padStart(digits, '0');
}

/** RFC 6238 TOTP value at a given epoch-millisecond timestamp. */
export function generateTotp(
  secret: string | Buffer,
  timeMs: number,
  options: TotpOptions = {},
): string {
  const periodSeconds = options.periodSeconds ?? TOTP_DEFAULT_PERIOD_SECONDS;
  if (!Number.isFinite(timeMs) || timeMs < 0) {
    throw new Error('TOTP time must be a non-negative epoch-millisecond value.');
  }
  const counter = Math.floor(timeMs / 1_000 / periodSeconds);
  return generateHotp(secret, counter, options);
}

export interface TotpVerificationResult {
  valid: boolean;
  /** Matched TOTP time step (counter) when valid. Used to block replays. */
  step: number | null;
}

function constantTimeStringEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Verifies a TOTP code against the current step +/- `window` steps to absorb
 * small clock skew. The returned step lets callers persist a replay guard.
 */
export function verifyTotp(
  secret: string | Buffer,
  code: string,
  timeMs: number,
  options: TotpOptions & { window?: number } = {},
): TotpVerificationResult {
  const digits = options.digits ?? TOTP_DEFAULT_DIGITS;
  const periodSeconds = options.periodSeconds ?? TOTP_DEFAULT_PERIOD_SECONDS;
  const window = options.window ?? TOTP_DEFAULT_WINDOW;
  const normalized = typeof code === 'string' ? code.replace(/\s+/g, '') : '';
  if (!new RegExp(`^\\d{${digits}}$`).test(normalized)) {
    return { valid: false, step: null };
  }
  if (!Number.isFinite(timeMs) || timeMs < 0) {
    return { valid: false, step: null };
  }
  const currentStep = Math.floor(timeMs / 1_000 / periodSeconds);
  let matchedStep: number | null = null;
  for (let offset = -window; offset <= window; offset += 1) {
    const step = currentStep + offset;
    if (step < 0) {
      continue;
    }
    const expected = generateHotp(secret, step, { digits });
    if (constantTimeStringEquals(expected, normalized) && matchedStep === null) {
      matchedStep = step;
    }
  }
  return matchedStep === null ? { valid: false, step: null } : { valid: true, step: matchedStep };
}

/** Builds the standard otpauth:// URI consumed by authenticator apps. */
export function buildOtpauthUri(input: {
  secret: string;
  issuer: string;
  accountName: string;
  digits?: number;
  periodSeconds?: number;
}): string {
  const digits = input.digits ?? TOTP_DEFAULT_DIGITS;
  const periodSeconds = input.periodSeconds ?? TOTP_DEFAULT_PERIOD_SECONDS;
  const label = `${encodeURIComponent(input.issuer)}:${encodeURIComponent(input.accountName)}`;
  const params = new URLSearchParams({
    secret: input.secret,
    issuer: input.issuer,
    algorithm: 'SHA1',
    digits: String(digits),
    period: String(periodSeconds),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}
