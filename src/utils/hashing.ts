import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Keyed hashing for identifiers, phone numbers, API keys, and session tokens.
 * A keyed digest means a leaked database cannot be dictionary-attacked for
 * phone numbers without the application's HASH_SECRET.
 */
export class HashingService {
  private readonly key: Buffer;

  constructor(secret: string) {
    if (typeof secret !== 'string' || secret.length < 32) {
      throw new Error('HASH_SECRET must contain at least 32 characters.');
    }
    this.key = Buffer.from(secret, 'utf8');
  }

  hash(value: string): string {
    return createHmac('sha256', this.key).update(value, 'utf8').digest('hex');
  }

  shortHash(value: string, length = 12): string {
    return this.hash(value).slice(0, length);
  }

  /** Constant-time comparison for two hex digests produced by hash(). */
  equalsDigest(a: string, b: string): boolean {
    if (!/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b) || a.length !== b.length) {
      return false;
    }
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  }
}

export function generateOpaqueToken(prefix: string, bytes = 32): string {
  return `${prefix}${randomBytes(bytes).toString('base64url')}`;
}

/** Masks an E.164 number while retaining a short country prefix and last four digits. */
export function maskPhone(e164: string): string {
  const digits = e164.replace(/\D/g, '');
  if (digits.length <= 4) {
    return '*'.repeat(digits.length);
  }
  const prefixLength = digits.length > 8 ? 2 : 1;
  const prefix = digits.slice(0, prefixLength);
  const suffix = digits.slice(-4);
  return `+${prefix}${'*'.repeat(Math.max(4, digits.length - prefixLength - 4))}${suffix}`;
}

export function maskEmail(email: string): string {
  const [localPart = '', domain = ''] = email.split('@');
  const first = localPart.slice(0, 1);
  return `${first}***@${domain}`;
}
