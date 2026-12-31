import { ValidationError } from '../utils/errors';
import { maskEmail, maskPhone } from '../utils/hashing';
import type { PhoneValidator } from '../validators/phone.validator';
import type { AuthChannel } from '../types/auth';

const EMAIL_PATTERN =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export interface NormalizedLoginIdentifier {
  /** E.164 phone number or lowercase email address. */
  identifier: string;
  channel: AuthChannel;
  masked: string;
}

function invalidIdentifier(): ValidationError {
  return new ValidationError(
    'Identifier must be a valid email address or phone number (including country code for international numbers).',
    [{ path: 'identifier', message: 'Enter a valid email address or phone number.' }],
  );
}

function invalidEmail(): ValidationError {
  return new ValidationError('Enter a valid email address.', [
    { path: 'email', message: 'Enter a valid email address.' },
  ]);
}

/**
 * Normalizes an email address for SaaS accounts (lowercase, trimmed) and
 * returns its masked display form. Rejects control characters and malformed
 * local parts.
 */
export function normalizeEmailAddress(raw: unknown): { email: string; masked: string } {
  if (typeof raw !== 'string') {
    throw invalidEmail();
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized.length < 6 || normalized.length > 254 || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw invalidEmail();
  }
  const [localPart = ''] = normalized.split('@');
  if (
    !EMAIL_PATTERN.test(normalized) ||
    localPart.length > 64 ||
    localPart.startsWith('.') ||
    localPart.endsWith('.') ||
    localPart.includes('..')
  ) {
    throw invalidEmail();
  }
  return { email: normalized, masked: maskEmail(normalized) };
}

/**
 * Normalizes a login identifier without revealing whether an account exists.
 * Emails become lowercase; phone numbers become E.164 using the deployment's
 * default country for national-format inputs.
 */
export function normalizeLoginIdentifier(
  raw: string,
  phoneValidator: PhoneValidator,
): NormalizedLoginIdentifier {
  if (typeof raw !== 'string') {
    throw invalidIdentifier();
  }
  const trimmed = raw.trim();
  if (trimmed.length < 3 || trimmed.length > 254 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw invalidIdentifier();
  }

  if (trimmed.includes('@')) {
    const normalized = trimmed.toLowerCase();
    const [localPart = ''] = normalized.split('@');
    if (
      !EMAIL_PATTERN.test(normalized) ||
      localPart.length > 64 ||
      localPart.startsWith('.') ||
      localPart.endsWith('.') ||
      localPart.includes('..')
    ) {
      throw invalidIdentifier();
    }
    return { identifier: normalized, channel: 'email', masked: maskEmail(normalized) };
  }

  try {
    const phone = phoneValidator.parse(trimmed);
    return { identifier: phone.e164, channel: 'sms', masked: maskPhone(phone.e164) };
  } catch (error) {
    if (error instanceof ValidationError) {
      throw invalidIdentifier();
    }
    throw error;
  }
}
