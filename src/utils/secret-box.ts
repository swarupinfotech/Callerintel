import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

function deriveKey(hashSecret: string, purpose: string): Buffer {
  if (typeof hashSecret !== 'string' || hashSecret.length < 32) {
    throw new Error('Secret encryption requires a root secret of at least 32 characters.');
  }
  return createHash('sha256').update(`callerintel:secret-box:${purpose}:${hashSecret}`, 'utf8').digest();
}

/**
 * Authenticated encryption for small secrets stored at rest (for example TOTP
 * seeds). Uses AES-256-GCM with a key derived from HASH_SECRET and a purpose
 * label so ciphertext cannot be moved between fields.
 *
 * Format: base64url(iv || authTag || ciphertext)
 */
export function encryptSecret(plaintext: string, hashSecret: string, purpose: string): string {
  const key = deriveKey(hashSecret, purpose);
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString('base64url');
}

export function decryptSecret(encoded: string, hashSecret: string, purpose: string): string {
  const key = deriveKey(hashSecret, purpose);
  let raw: Buffer;
  try {
    raw = Buffer.from(encoded, 'base64url');
  } catch {
    throw new Error('Stored secret is not valid base64url.');
  }
  if (raw.length < IV_LENGTH + AUTH_TAG_LENGTH + 1) {
    throw new Error('Stored secret is truncated.');
  }
  const iv = raw.subarray(0, IV_LENGTH);
  const tag = raw.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
  const ciphertext = raw.subarray(IV_LENGTH + AUTH_TAG_LENGTH);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}
