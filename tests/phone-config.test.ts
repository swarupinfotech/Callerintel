import { loadConfig, parseApiKeyDefinitions } from '../src/config';
import {
  ConfigurationError,
  ValidationError,
} from '../src/utils/errors';
import {
  PhoneValidator,
  isSupportedCountryCode,
  normalizeCountryCode,
  sanitizePhoneInput,
} from '../src/validators/phone.validator';
import { STRONG_PRODUCTION_SECRET, TEST_SECRET } from './helpers';

describe('phone input sanitization and validation', () => {
  const validator = new PhoneValidator('IN');

  it('strips common separators and normalizes 00 to +', () => {
    expect(sanitizePhoneInput('  +91 (987) 654-3210 ')).toBe('+919876543210');
    expect(sanitizePhoneInput('0091 98765 43210')).toBe('+919876543210');
  });

  it.each([
    ['letters', 'call-me'],
    ['empty', '   '],
    ['too many digits', '+1234567890123456'],
    ['control characters', '+919876543210\u0007'],
    ['tab characters', '0091\t9876543210'],
    ['length over 64', `+91${'9'.repeat(70)}`],
  ])('rejects %s', (_label, value) => {
    expect(() => sanitizePhoneInput(value)).toThrow(ValidationError);
  });

  it('rejects non-string input', () => {
    expect(() => sanitizePhoneInput(919876543210 as unknown as string)).toThrow(ValidationError);
  });

  it('parses a national Indian number with the default country', () => {
    const phone = validator.parse('9876543210');
    expect(phone).toMatchObject({
      e164: '+919876543210',
      nationalNumber: '9876543210',
      countryCode: '91',
      country: 'IN',
      region: 'India',
    });
    expect(phone.international).toBe('+91 98765 43210');
  });

  it('parses international numbers regardless of the default country', () => {
    const phone = validator.parse('+1 (415) 555-2671');
    expect(phone).toMatchObject({ e164: '+14155552671', country: 'US', countryCode: '1', region: 'United States' });
  });

  it('supports a per-call default country override (case-insensitive)', () => {
    const phone = validator.parse('4155550123', 'us');
    expect(phone.e164).toBe('+14155550123');
    expect(phone.country).toBe('US');
  });

  it('rejects invalid numbers and unsupported per-call countries', () => {
    expect(() => validator.parse('12345')).toThrow(ValidationError);
    expect(() => validator.parse('+14155552671', 'ZZ')).toThrow(ValidationError);
  });

  it('rejects an invalid constructor default country', () => {
    expect(() => new PhoneValidator('ZZ')).toThrow(ConfigurationError);
  });

  it('normalizes and checks country codes', () => {
    expect(normalizeCountryCode(' in ')).toBe('IN');
    expect(isSupportedCountryCode('us')).toBe(true);
    expect(isSupportedCountryCode('ZZ')).toBe(false);
  });
});

describe('configuration loading', () => {
  const httpEnv = (): Record<string, string | undefined> => ({
    NODE_ENV: 'test',
    HASH_SECRET: TEST_SECRET,
    PROVIDER: 'acme-records',
    PROVIDER_BASE_URL: 'https://provider.example.test/api',
    PROVIDER_API_KEY: 'provider-key-123',
    AUTH_PROVIDER: 'development',
  });

  it('loads a valid HTTP provider configuration with sensible defaults', () => {
    const config = loadConfig(httpEnv());
    expect(config.env).toBe('test');
    expect(config.defaultCountry).toBe('IN');
    expect(config.server).toMatchObject({ host: '127.0.0.1', port: 3000, logLevel: 'info', trustProxy: false });
    expect(config.database).toMatchObject({ client: 'sqlite', sqlitePath: './data/callerintel.db', databaseSsl: false });
    expect(config.provider).toMatchObject({
      name: 'acme-records',
      type: 'http',
      baseUrl: 'https://provider.example.test/api',
      apiKey: 'provider-key-123',
      authHeader: 'Authorization',
      authScheme: 'Bearer',
      timeoutMs: 8000,
      maxRetries: 2,
      rateLimitPerMinute: 60,
    });
    expect(config.authProvider.mode).toBe('development');
    expect(config.security).toMatchObject({
      dailyLookupQuota: 200,
      historyRetentionDays: 30,
      auditRetentionDays: 90,
    });
    expect(config.security.sessionTtlMs).toBe(60 * 60_000);
    expect(config.bulk).toEqual({ batchSize: 10, concurrency: 5, maxNumbers: 1000 });
    expect(config.security.apiKeys).toEqual([]);
  });

  it('supports the mock provider only with explicit opt-in outside production', () => {
    const enabled = loadConfig({
      NODE_ENV: 'development',
      HASH_SECRET: TEST_SECRET,
      PROVIDER: 'mock',
      ALLOW_MOCK_PROVIDER: 'true',
    });
    expect(enabled.provider.type).toBe('mock');

    expect(() =>
      loadConfig({ NODE_ENV: 'development', HASH_SECRET: TEST_SECRET, PROVIDER: 'mock' }),
    ).toThrow(/ALLOW_MOCK_PROVIDER=true/);
  });

  it('treats blank environment values as unset (except auth scheme)', () => {
    const config = loadConfig(httpEnv());
    const overridden = loadConfig({
      ...httpEnv(),
      DEFAULT_COUNTRY: '',
      PROVIDER_AUTH_SCHEME: '',
    });
    expect(overridden.defaultCountry).toBe('IN');
    expect(overridden.provider.authScheme).toBe('');
    expect(config.provider.authScheme).toBe('Bearer');
  });

  it('parses every variable type and aggregates validation errors', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'test',
        HASH_SECRET: 'short',
        PROVIDER: 'mock',
        ALLOW_MOCK_PROVIDER: 'true',
        PORT: '70000',
        DEFAULT_COUNTRY: 'ZZ',
        BULK_BATCH_SIZE: '31',
        RATE_LIMIT_AUTH_MAX: '0',
      }),
    ).toThrow(ConfigurationError);

    try {
      loadConfig({
        NODE_ENV: 'test',
        HASH_SECRET: 'short',
        PROVIDER: 'mock',
        ALLOW_MOCK_PROVIDER: 'true',
        PORT: '70000',
      });
      throw new Error('Expected configuration to fail.');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationError);
      const details = (error as ConfigurationError).details as Array<{ path: string }>;
      expect(details.map((issue) => issue.path)).toEqual(
        expect.arrayContaining(['HASH_SECRET', 'PORT']),
      );
    }
  });

  it('never echoes secret values in configuration errors', () => {
    const secret = 'super-secret-provider-key-value';
    try {
      loadConfig({ ...httpEnv(), PROVIDER_API_KEY: secret, PROVIDER_BASE_URL: 'ftp://bad.example' });
      throw new Error('Expected configuration to fail.');
    } catch (error) {
      expect((error as Error).message).not.toContain(secret);
    }
  });

  describe('production invariants', () => {
    const productionEnv = (): Record<string, string | undefined> => ({
      NODE_ENV: 'production',
      HASH_SECRET: STRONG_PRODUCTION_SECRET,
      PROVIDER: 'acme-records',
      PROVIDER_BASE_URL: 'https://provider.example.test/api',
      PROVIDER_API_KEY: 'provider-key-123',
      AUTH_PROVIDER_BASE_URL: 'https://auth.example.test',
      AUTH_PROVIDER_API_KEY: 'auth-provider-key-123',
      CALLERINTEL_API_KEYS: `ci-key:${'a'.repeat(32)}:search|bulk|history`,
    });

    it('accepts a complete HTTPS-only production configuration', () => {
      const config = loadConfig(productionEnv());
      expect(config.env).toBe('production');
      expect(config.provider.type).toBe('http');
      expect(config.authProvider.mode).toBe('http');
      expect(config.authProvider.baseUrl).toBe('https://auth.example.test');
      expect(config.security.apiKeys).toHaveLength(1);
    });

    it('rejects the mock provider and the mock opt-in in production', () => {
      expect(() => loadConfig({ ...productionEnv(), PROVIDER: 'mock', ALLOW_MOCK_PROVIDER: 'true' })).toThrow(
        /PROVIDER=mock is not allowed in production/,
      );
      expect(() => loadConfig({ ...productionEnv(), ALLOW_MOCK_PROVIDER: 'true' })).toThrow(
        /ALLOW_MOCK_PROVIDER: Mock providers are not allowed in production/,
      );
    });

    it('rejects the development OTP provider in production', () => {
      expect(() => loadConfig({ ...productionEnv(), AUTH_PROVIDER: 'development' })).toThrow(
        /AUTH_PROVIDER: The development OTP provider is not allowed in production/,
      );
    });

    it('requires an HTTP OTP provider by default in production', () => {
      const env = productionEnv();
      delete env.AUTH_PROVIDER_BASE_URL;
      expect(() => loadConfig(env)).toThrow(/AUTH_PROVIDER_BASE_URL is required/);
    });

    it('rejects plain HTTP provider and auth URLs in production', () => {
      expect(() =>
        loadConfig({ ...productionEnv(), PROVIDER_BASE_URL: 'http://provider.example.test' }),
      ).toThrow(/PROVIDER_BASE_URL must use https in production/);
      expect(() =>
        loadConfig({ ...productionEnv(), AUTH_PROVIDER_BASE_URL: 'http://auth.example.test' }),
      ).toThrow(/AUTH_PROVIDER_BASE_URL must use https in production/);
    });

    it('rejects placeholder hash secrets and short API key secrets', () => {
      expect(() =>
        loadConfig({ ...productionEnv(), HASH_SECRET: 'change-me-change-me-change-me-change-me' }),
      ).toThrow(/looks like a placeholder/);
      expect(() =>
        loadConfig({ ...productionEnv(), CALLERINTEL_API_KEYS: 'ci-key:too-short:search' }),
      ).toThrow(/at least 24 characters/);
    });

    it('rejects embedded credentials and query strings in provider URLs', () => {
      expect(() =>
        loadConfig({ ...productionEnv(), PROVIDER_BASE_URL: 'https://user:pass@provider.example.test' }),
      ).toThrow(/must not contain embedded credentials/);
      expect(() =>
        loadConfig({ ...productionEnv(), PROVIDER_BASE_URL: 'https://provider.example.test?token=1' }),
      ).toThrow(/must not contain a query string or fragment/);
    });

    it('requires a postgres URL when DATABASE_CLIENT=postgres', () => {
      expect(() =>
        loadConfig({ ...productionEnv(), DATABASE_CLIENT: 'postgres' }),
      ).toThrow(/DATABASE_URL must start with postgres/);
      const config = loadConfig({
        ...productionEnv(),
        DATABASE_CLIENT: 'postgres',
        DATABASE_URL: 'postgres://user:pass@db.example.test:5432/callerintel',
        DATABASE_SSL: 'true',
        DATABASE_POOL_MAX: '25',
      });
      expect(config.database).toMatchObject({
        client: 'postgres',
        databaseUrl: 'postgres://user:pass@db.example.test:5432/callerintel',
        databaseSsl: true,
        poolMax: 25,
      });
    });
  });

  describe('API key definitions', () => {
    it('parses ids, secrets, and default/explicit scopes', () => {
      const { keys, errors } = parseApiKeyDefinitions(
        'first:first-secret-123:search|bulk;second:second-secret-123',
        'development',
      );
      expect(errors).toEqual([]);
      expect(keys).toEqual([
        { id: 'first', secret: 'first-secret-123', scopes: ['search', 'bulk'] },
        { id: 'second', secret: 'second-secret-123', scopes: ['search', 'bulk', 'history'] },
      ]);
    });

    it('reports malformed entries without leaking secrets', () => {
      const { keys, errors } = parseApiKeyDefinitions(
        'missing-secret;badid!:secret-12345:search;dup:secret-12345:search;dup:another-secret:bulk;bad:secret-12345:root;spaced:has space secret:search',
        'development',
      );
      // Only the first "dup" entry is valid; the second is rejected as a duplicate id.
      expect(keys).toEqual([{ id: 'dup', secret: 'secret-12345', scopes: ['search'] }]);
      expect(errors).toHaveLength(5);
      const joined = errors.map((issue) => issue.message).join(' ');
      expect(joined).not.toContain('secret-12345');
      expect(joined).not.toContain('has space secret');
      expect(joined).toContain('Duplicate API key id "dup"');
    });

    it('allows an empty key list', () => {
      expect(parseApiKeyDefinitions('', 'production')).toEqual({ keys: [], errors: [] });
    });
  });
});
