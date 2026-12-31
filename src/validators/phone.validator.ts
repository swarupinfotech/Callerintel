import { isSupportedCountry, parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js/max';
import { ConfigurationError, ValidationError } from '../utils/errors';
import type { PhoneInfo } from '../types/caller';

const MAX_INPUT_LENGTH = 64;
const ALLOWED_SEPARATORS = /[\s().-]/g;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

let regionDisplayNames: Intl.DisplayNames | undefined;

function regionName(country: string | undefined): string | null {
  if (!country) {
    return null;
  }
  try {
    regionDisplayNames ??= new Intl.DisplayNames(['en'], { type: 'region' });
    return regionDisplayNames.of(country) ?? country;
  } catch {
    return country;
  }
}

export function normalizeCountryCode(country: string): string {
  return country.trim().toUpperCase();
}

export function isSupportedCountryCode(country: string): country is CountryCode {
  return isSupportedCountry(country.trim().toUpperCase());
}

/**
 * Validates and strips formatting from a phone number before parsing. Returns
 * a compact candidate containing only an optional leading "+" and digits.
 */
export function sanitizePhoneInput(input: unknown): string {
  if (typeof input !== 'string') {
    throw new ValidationError('Phone number must be a string.');
  }
  if (input.length > MAX_INPUT_LENGTH || CONTROL_CHARACTERS.test(input)) {
    throw new ValidationError(
      'Invalid phone number. Provide a valid international number in E.164 format, for example +14155552671.',
    );
  }
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    throw new ValidationError('Phone number is required.');
  }

  let compact = trimmed.replace(ALLOWED_SEPARATORS, '');
  if (compact.startsWith('00')) {
    compact = `+${compact.slice(2)}`;
  }
  if (!/^\+?\d+$/.test(compact)) {
    throw new ValidationError(
      'Invalid phone number. Use digits with an optional leading + and common separators only.',
    );
  }
  if (compact.replace('+', '').length > 15) {
    throw new ValidationError('Invalid phone number. E.164 numbers cannot exceed 15 digits.');
  }
  return compact;
}

/**
 * Phone number parsing and validation backed by libphonenumber metadata.
 * The configured default country is used only for numbers without an
 * international prefix.
 */
export class PhoneValidator {
  private readonly defaultCountry: CountryCode;

  constructor(defaultCountry = 'IN') {
    const normalized = normalizeCountryCode(defaultCountry);
    if (!isSupportedCountry(normalized)) {
      throw new ConfigurationError(
        `Unsupported default country "${defaultCountry}". Use a two-letter ISO 3166-1 country code such as IN or US.`,
      );
    }
    this.defaultCountry = normalized;
  }

  get country(): CountryCode {
    return this.defaultCountry;
  }

  parse(input: string, defaultCountryOverride?: string): PhoneInfo {
    let country: CountryCode = this.defaultCountry;
    if (defaultCountryOverride !== undefined) {
      const normalized = normalizeCountryCode(defaultCountryOverride);
      if (!isSupportedCountry(normalized)) {
        throw new ValidationError('Unsupported defaultCountry. Use a two-letter ISO 3166-1 country code.', [
          { path: 'defaultCountry', message: 'Unsupported country code.' },
        ]);
      }
      country = normalized;
    }

    const candidate = sanitizePhoneInput(input);
    let parsed: ReturnType<typeof parsePhoneNumberFromString>;
    try {
      parsed = parsePhoneNumberFromString(candidate, country);
    } catch {
      parsed = undefined;
    }

    if (!parsed || !parsed.isValid() || !parsed.number) {
      throw new ValidationError(
        'Invalid phone number. Check the number and country code, or pass a supported defaultCountry for national numbers.',
        [{ path: 'number', message: 'The phone number is not valid.' }],
      );
    }

    const detectedCountry = parsed.country ?? null;
    return {
      e164: parsed.number,
      international: parsed.formatInternational(),
      nationalNumber: parsed.nationalNumber,
      countryCode: parsed.countryCallingCode,
      country: detectedCountry,
      region: regionName(detectedCountry ?? undefined),
    };
  }
}
