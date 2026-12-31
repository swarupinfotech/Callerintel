import { isSupportedCountry, type CountryCode } from 'libphonenumber-js/max';
import { z } from 'zod';
import {
  ConfigurationError,
  type ValidationIssue,
} from './utils/errors';
import { SCOPES, type ApiKeyDefinition, type Scope } from './types/auth';
import {
  PLAN_IDS,
  type PlanEntitlements,
  type PlanId,
} from './types/billing';
import type {
  DataProviderDefinitionConfig,
  ProviderCapability,
  ProvidersConfig,
} from './types/providers';
import type {
  AppConfig,
  AuthProviderConfig,
  AuthProviderMode,
  BillingConfig,
  DataProviderConfig,
  DataProviderType,
  DatabaseConfig,
  EmailProviderConfig,
  EmailProviderMode,
  NodeEnvironment,
  RateLimitsConfig,
  SecurityConfig,
  SubscriptionsConfig,
} from './types/config';

type Env = Record<string, string | undefined>;

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
const NODE_ENVS = ['development', 'test', 'production'] as const;
const PROVIDER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;

const integer = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

const booleanString = (fallback: boolean) =>
  z
    .enum(['true', 'false'])
    .default(fallback ? 'true' : 'false')
    .transform((value) => value === 'true');

const envSchema = z.object({
  NODE_ENV: z.enum(NODE_ENVS).default('development'),
  HOST: z.string().trim().min(1).max(255).default('127.0.0.1'),
  PORT: integer(3000, 1, 65_535),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  TRUST_PROXY: z.string().optional(),
  API_BODY_LIMIT_KB: integer(128, 1, 1024),
  SHUTDOWN_GRACE_MS: integer(10_000, 100, 120_000),
  DEFAULT_COUNTRY: z
    .string()
    .trim()
    .transform((value) => value.toUpperCase())
    .pipe(z.string().regex(/^[A-Z]{2}$/, 'DEFAULT_COUNTRY must be a two-letter ISO country code.'))
    .default('IN'),

  DATABASE_CLIENT: z.enum(['sqlite', 'postgres']).default('sqlite'),
  SQLITE_PATH: z.string().trim().min(1).max(1024).default('./data/callerintel.db'),
  DATABASE_URL: z.string().trim().optional(),
  DATABASE_SSL: booleanString(false),
  DATABASE_POOL_MAX: integer(10, 1, 50),

  PROVIDER: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, 'PROVIDER must be a short lowercase identifier.')
    .default('http'),
  /** Optional JSON array describing multiple authorized data providers. */
  DATA_PROVIDERS: z.string().optional(),
  PROVIDER_BASE_URL: z.string().trim().optional(),
  PROVIDER_API_KEY: z.string().optional(),
  PROVIDER_AUTH_HEADER: z.string().trim().min(1).default('Authorization'),
  PROVIDER_AUTH_SCHEME: z.string().optional(),
  PROVIDER_TIMEOUT_MS: integer(8_000, 500, 60_000),
  PROVIDER_MAX_RETRIES: integer(2, 0, 5),
  PROVIDER_RETRY_BASE_DELAY_MS: integer(250, 10, 10_000),
  PROVIDER_RETRY_MAX_DELAY_MS: integer(5_000, 50, 60_000),
  PROVIDER_RATE_LIMIT_PER_MINUTE: integer(60, 1, 60_000),
  PROVIDER_CIRCUIT_FAILURE_THRESHOLD: integer(5, 1, 100),
  PROVIDER_CIRCUIT_COOLDOWN_MS: integer(30_000, 100, 3_600_000),
  PROVIDER_CIRCUIT_HALF_OPEN_MAX_CALLS: integer(1, 1, 10),
  ALLOW_MOCK_PROVIDER: booleanString(false),

  // Documented Twilio Lookup v2 (Caller Name) configuration. Used when PROVIDER=twilio.
  TWILIO_API_KEY_SID: z
    .string()
    .trim()
    .regex(/^SK[0-9a-fA-F]{32}$/, 'TWILIO_API_KEY_SID must be a Twilio API key SID (SK followed by 32 hex characters).')
    .optional(),
  TWILIO_API_KEY_SECRET: z.string().min(1).max(256).optional(),
  TWILIO_LOOKUP_BASE_URL: z.string().trim().optional(),

  AUTH_PROVIDER: z.enum(['http', 'development']).optional(),
  AUTH_PROVIDER_BASE_URL: z.string().trim().optional(),
  AUTH_PROVIDER_API_KEY: z.string().optional(),
  AUTH_PROVIDER_AUTH_HEADER: z.string().trim().min(1).default('Authorization'),
  AUTH_PROVIDER_AUTH_SCHEME: z.string().optional(),
  AUTH_PROVIDER_TIMEOUT_MS: integer(8_000, 500, 60_000),
  AUTH_PROVIDER_SEND_PATH: z.string().trim().default('/otp/send'),
  AUTH_PROVIDER_VERIFY_PATH: z.string().trim().default('/otp/verify'),
  AUTH_PROVIDER_OTP_TTL_MINUTES: integer(5, 1, 15),

  // Transactional email for email verification and password reset. Optional in
  // production (mode "disabled" unless configured); never "development" there.
  EMAIL_PROVIDER: z.enum(['development', 'http', 'disabled']).optional(),
  EMAIL_PROVIDER_BASE_URL: z.string().trim().optional(),
  EMAIL_PROVIDER_API_KEY: z.string().optional(),
  EMAIL_PROVIDER_AUTH_HEADER: z.string().trim().min(1).default('Authorization'),
  EMAIL_PROVIDER_AUTH_SCHEME: z.string().optional(),
  EMAIL_PROVIDER_TIMEOUT_MS: integer(8_000, 500, 60_000),
  EMAIL_PROVIDER_SEND_PATH: z.string().trim().default('/emails/send'),
  EMAIL_VERIFICATION_TTL_MINUTES: integer(60, 5, 1_440),
  PASSWORD_RESET_TTL_MINUTES: integer(30, 5, 240),

  HASH_SECRET: z.string().min(32, 'HASH_SECRET must contain at least 32 characters.'),
  CALLERINTEL_API_KEYS: z.string().default(''),
  SESSION_TTL_MINUTES: integer(60, 5, 10_080),
  SESSION_IDLE_TIMEOUT_MINUTES: integer(30, 1, 10_080),
  DAILY_LOOKUP_QUOTA: integer(200, 1, 1_000_000),
  HISTORY_RETENTION_DAYS: integer(30, 1, 3_650),
  AUDIT_LOG_RETENTION_DAYS: integer(90, 1, 3_650),

  RATE_LIMIT_AUTH_MAX: integer(10, 1, 1_000),
  RATE_LIMIT_AUTH_WINDOW_MINUTES: integer(15, 1, 1_440),
  RATE_LIMIT_SEARCH_PER_MINUTE: integer(60, 1, 10_000),
  RATE_LIMIT_BULK_PER_MINUTE: integer(10, 1, 1_000),
  RATE_LIMIT_HISTORY_PER_MINUTE: integer(60, 1, 10_000),
  RATE_LIMIT_ADMIN_PER_MINUTE: integer(30, 1, 10_000),
  RATE_LIMIT_STORE: z.enum(['database', 'memory', 'redis']).default('database'),

  // Optional Redis connection for distributed rate limits, circuit state, and job leases.
  REDIS_URL: z.string().trim().optional(),
  REDIS_KEY_PREFIX: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9:_-]{1,64}$/, 'REDIS_KEY_PREFIX may contain letters, digits, colon, underscore, or hyphen.')
    .default('callerintel'),
  CIRCUIT_STATE_STORE: z.enum(['memory', 'redis']).default('memory'),

  // Account security: failed-login lockout and TOTP MFA.
  AUTH_LOCKOUT_MAX_FAILED_ATTEMPTS: integer(5, 1, 100),
  AUTH_LOCKOUT_DURATION_MINUTES: integer(15, 1, 1_440),
  AUTH_FAILED_ATTEMPT_WINDOW_MINUTES: integer(15, 1, 1_440),
  MFA_ENABLED: booleanString(true),
  MFA_ISSUER: z.string().trim().min(1).max(64).default('CallerIntel'),
  MFA_CHALLENGE_TTL_MINUTES: integer(5, 1, 30),
  MFA_SETUP_TTL_MINUTES: integer(10, 1, 60),
  MFA_MAX_ATTEMPTS: integer(5, 1, 20),
  PROVIDER_DEDUPE_IN_FLIGHT: booleanString(true),
  RETENTION_CLEANUP_INTERVAL_MINUTES: integer(60, 1, 1_440),

  // SaaS subscription plans. Values are configurable per deployment.
  DEFAULT_PLAN: z.enum(PLAN_IDS).default('free'),
  PLAN_FREE_MONTHLY_LOOKUPS: integer(200, 1, 100_000_000),
  PLAN_FREE_MAX_API_KEYS: integer(2, 0, 1_000),
  PLAN_FREE_SEARCH_PER_MINUTE: integer(30, 1, 1_000_000),
  PLAN_FREE_BULK_PER_MINUTE: integer(5, 1, 100_000),
  PLAN_FREE_HISTORY_PER_MINUTE: integer(30, 1, 1_000_000),
  PLAN_FREE_ADMIN_PER_MINUTE: integer(10, 1, 1_000_000),
  PLAN_STARTER_MONTHLY_LOOKUPS: integer(5_000, 1, 100_000_000),
  PLAN_STARTER_MAX_API_KEYS: integer(5, 0, 1_000),
  PLAN_STARTER_SEARCH_PER_MINUTE: integer(60, 1, 1_000_000),
  PLAN_STARTER_BULK_PER_MINUTE: integer(10, 1, 100_000),
  PLAN_STARTER_HISTORY_PER_MINUTE: integer(60, 1, 1_000_000),
  PLAN_STARTER_ADMIN_PER_MINUTE: integer(30, 1, 1_000_000),
  PLAN_PROFESSIONAL_MONTHLY_LOOKUPS: integer(50_000, 1, 100_000_000),
  PLAN_PROFESSIONAL_MAX_API_KEYS: integer(20, 0, 1_000),
  PLAN_PROFESSIONAL_SEARCH_PER_MINUTE: integer(300, 1, 1_000_000),
  PLAN_PROFESSIONAL_BULK_PER_MINUTE: integer(30, 1, 100_000),
  PLAN_PROFESSIONAL_HISTORY_PER_MINUTE: integer(300, 1, 1_000_000),
  PLAN_PROFESSIONAL_ADMIN_PER_MINUTE: integer(60, 1, 1_000_000),
  PLAN_ENTERPRISE_MONTHLY_LOOKUPS: integer(500_000, 1, 100_000_000),
  PLAN_ENTERPRISE_MAX_API_KEYS: integer(100, 0, 1_000),
  PLAN_ENTERPRISE_SEARCH_PER_MINUTE: integer(1_000, 1, 1_000_000),
  PLAN_ENTERPRISE_BULK_PER_MINUTE: integer(100, 1, 100_000),
  PLAN_ENTERPRISE_HISTORY_PER_MINUTE: integer(1_000, 1, 1_000_000),
  PLAN_ENTERPRISE_ADMIN_PER_MINUTE: integer(120, 1, 1_000_000),

  // Billing provider (Stripe is the documented provider). Disabled by default.
  BILLING_PROVIDER: z.enum(['disabled', 'stripe']).default('disabled'),
  STRIPE_SECRET_KEY: z.string().min(1).max(256).optional(),
  STRIPE_WEBHOOK_SECRET: z.string().min(1).max(256).optional(),
  STRIPE_API_BASE_URL: z.string().trim().optional(),
  STRIPE_PRICE_STARTER: z.string().trim().min(1).max(255).optional(),
  STRIPE_PRICE_PROFESSIONAL: z.string().trim().min(1).max(255).optional(),
  STRIPE_PRICE_ENTERPRISE: z.string().trim().min(1).max(255).optional(),
  BILLING_SUCCESS_URL: z.string().trim().optional(),
  BILLING_CANCEL_URL: z.string().trim().optional(),
  BILLING_PORTAL_RETURN_URL: z.string().trim().optional(),
  BILLING_WEBHOOK_TOLERANCE_SECONDS: integer(300, 30, 3_600),

  // Abuse detection ceilings (per credential/account, per rolling fixed window).
  ABUSE_LOOKUPS_PER_HOUR: integer(1_000, 1, 10_000_000),
  ABUSE_BULK_ENTRIES_PER_HOUR: integer(5_000, 1, 10_000_000),

  BULK_BATCH_SIZE: integer(10, 1, 30),
  BULK_CONCURRENCY: integer(5, 1, 10),
  BULK_MAX_NUMBERS: integer(1_000, 1, 10_000),
});

type ParsedEnv = z.infer<typeof envSchema>;

function normalizeEnv(env: Env): Env {
  const normalized: Env = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      continue;
    }
    // Treat blank env values as "not set" for everything except auth schemes,
    // where an explicitly empty scheme means "send the raw credential".
    if (
      value === '' &&
      key !== 'PROVIDER_AUTH_SCHEME' &&
      key !== 'AUTH_PROVIDER_AUTH_SCHEME' &&
      key !== 'EMAIL_PROVIDER_AUTH_SCHEME'
    ) {
      continue;
    }
    normalized[key] = value;
  }
  return normalized;
}

function formatZodIssues(issues: readonly z.core.$ZodIssue[]): ValidationIssue[] {
  return issues.map((issue) => ({
    path: issue.path.length > 0 ? issue.path.join('.') : '(root)',
    message: issue.message,
  }));
}

/** Parses "id:secret:scope1|scope2;id2:secret2" without ever echoing secrets in errors. */
export function parseApiKeyDefinitions(raw: string, env: NodeEnvironment): {
  keys: ApiKeyDefinition[];
  errors: ValidationIssue[];
} {
  const errors: ValidationIssue[] = [];
  const keys: ApiKeyDefinition[] = [];
  const seenIds = new Set<string>();
  const minimumSecretLength = env === 'production' ? 24 : 8;
  const entries = raw
    .split(';')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  entries.forEach((entry, index) => {
    const parts = entry.split(':');
    const path = `CALLERINTEL_API_KEYS[${index}]`;
    if (parts.length < 2 || parts.length > 3) {
      errors.push({
        path,
        message: 'Each entry must use the format id:secret or id:secret:scope1|scope2.',
      });
      return;
    }
    const id = (parts[0] ?? '').trim();
    const secret = (parts[1] ?? '').trim();
    const scopePart = parts[2];
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      errors.push({ path, message: 'API key id must match [A-Za-z0-9_-]{1,64}.' });
      return;
    }
    if (seenIds.has(id)) {
      errors.push({ path, message: `Duplicate API key id "${id}".` });
      return;
    }
    if (secret.length < minimumSecretLength || /\s/.test(secret)) {
      errors.push({
        path,
        message: `API key secret for "${id}" must be at least ${minimumSecretLength} characters with no whitespace.`,
      });
      return;
    }
    let scopes: Scope[];
    if (scopePart === undefined || scopePart.trim() === '') {
      scopes = ['search', 'bulk', 'history'];
    } else {
      const requested = scopePart
        .split('|')
        .map((scope) => scope.trim())
        .filter((scope) => scope.length > 0);
      const invalid = requested.filter((scope) => !(SCOPES as readonly string[]).includes(scope));
      if (requested.length === 0 || invalid.length > 0) {
        errors.push({
          path,
          message: `API key "${id}" has invalid scopes. Allowed scopes: ${SCOPES.join(', ')}.`,
        });
        return;
      }
      scopes = [...new Set(requested)] as Scope[];
    }
    seenIds.add(id);
    keys.push({ id, secret, scopes });
  });

  return { keys, errors };
}

function validateBaseUrl(
  value: string | undefined,
  env: NodeEnvironment,
  path: string,
  errors: ValidationIssue[],
  options: { required?: boolean } = {},
): string | undefined {
  const required = options.required ?? true;
  if (!value) {
    if (required) {
      errors.push({ path, message: `${path} is required for this provider.` });
    }
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    errors.push({ path, message: `${path} must be a valid absolute URL.` });
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    errors.push({ path, message: `${path} must use http or https.` });
    return undefined;
  }
  if (env === 'production' && url.protocol !== 'https:') {
    errors.push({ path, message: `${path} must use https in production.` });
  }
  if (url.username || url.password) {
    errors.push({ path, message: `${path} must not contain embedded credentials.` });
  }
  if (url.search || url.hash) {
    errors.push({ path, message: `${path} must not contain a query string or fragment.` });
  }
  return value.replace(/\/+$/, '');
}

function validateHeaderAndScheme(
  header: string,
  rawScheme: string | undefined,
  env: NodeEnvironment,
  headerPath: string,
  schemePath: string,
  errors: ValidationIssue[],
): string {
  if (!/^[A-Za-z0-9-]+$/.test(header)) {
    errors.push({ path: headerPath, message: `${headerPath} contains invalid characters.` });
  }
  if (
    env === 'production' &&
    ['host', 'content-length', 'content-type', 'accept', 'connection', 'transfer-encoding'].includes(
      header.toLowerCase(),
    )
  ) {
    errors.push({ path: headerPath, message: `${headerPath} is not allowed as an authentication header.` });
  }
  const scheme = rawScheme ?? (header.toLowerCase() === 'authorization' ? 'Bearer' : '');
  if (scheme !== '' && !/^[A-Za-z][A-Za-z0-9._-]*$/.test(scheme)) {
    errors.push({ path: schemePath, message: `${schemePath} contains invalid characters.` });
  }
  return scheme;
}

function validateRelativePath(path: string, pathName: string, errors: ValidationIssue[]): void {
  if (!/^\/[A-Za-z0-9._~\-/]*$/.test(path) || path.includes('..') || path.includes('//')) {
    errors.push({
      path: pathName,
      message: `${pathName} must be a simple absolute path such as /otp/send.`,
    });
  }
}

function parseTrustProxy(raw: string | undefined, errors: ValidationIssue[]): boolean | number {
  if (raw === undefined || raw === 'false') {
    return false;
  }
  if (raw === 'true') {
    return true;
  }
  if (/^\d+$/.test(raw)) {
    const hops = Number(raw);
    if (hops >= 0 && hops <= 20) {
      return hops;
    }
  }
  errors.push({
    path: 'TRUST_PROXY',
    message: 'TRUST_PROXY must be true, false, or a hop count between 0 and 20.',
  });
  return false;
}

function defaultCapabilities(type: DataProviderType): ProviderCapability[] {
  if (type === 'twilio') {
    return ['caller_name'];
  }
  if (type === 'mock') {
    return ['caller_name', 'business_name', 'line_type', 'carrier'];
  }
  return ['caller_name', 'business_name'];
}

const PLAN_NAMES: Record<PlanId, string> = {
  free: 'Free',
  starter: 'Starter',
  professional: 'Professional',
  enterprise: 'Enterprise',
};

function buildPlans(e: ParsedEnv): Record<PlanId, PlanEntitlements> {
  return {
    free: {
      id: 'free',
      name: PLAN_NAMES.free,
      monthlyLookups: e.PLAN_FREE_MONTHLY_LOOKUPS,
      maxApiKeys: e.PLAN_FREE_MAX_API_KEYS,
      rateLimits: {
        searchPerMinute: e.PLAN_FREE_SEARCH_PER_MINUTE,
        bulkPerMinute: e.PLAN_FREE_BULK_PER_MINUTE,
        historyPerMinute: e.PLAN_FREE_HISTORY_PER_MINUTE,
        adminPerMinute: e.PLAN_FREE_ADMIN_PER_MINUTE,
      },
    },
    starter: {
      id: 'starter',
      name: PLAN_NAMES.starter,
      monthlyLookups: e.PLAN_STARTER_MONTHLY_LOOKUPS,
      maxApiKeys: e.PLAN_STARTER_MAX_API_KEYS,
      rateLimits: {
        searchPerMinute: e.PLAN_STARTER_SEARCH_PER_MINUTE,
        bulkPerMinute: e.PLAN_STARTER_BULK_PER_MINUTE,
        historyPerMinute: e.PLAN_STARTER_HISTORY_PER_MINUTE,
        adminPerMinute: e.PLAN_STARTER_ADMIN_PER_MINUTE,
      },
    },
    professional: {
      id: 'professional',
      name: PLAN_NAMES.professional,
      monthlyLookups: e.PLAN_PROFESSIONAL_MONTHLY_LOOKUPS,
      maxApiKeys: e.PLAN_PROFESSIONAL_MAX_API_KEYS,
      rateLimits: {
        searchPerMinute: e.PLAN_PROFESSIONAL_SEARCH_PER_MINUTE,
        bulkPerMinute: e.PLAN_PROFESSIONAL_BULK_PER_MINUTE,
        historyPerMinute: e.PLAN_PROFESSIONAL_HISTORY_PER_MINUTE,
        adminPerMinute: e.PLAN_PROFESSIONAL_ADMIN_PER_MINUTE,
      },
    },
    enterprise: {
      id: 'enterprise',
      name: PLAN_NAMES.enterprise,
      monthlyLookups: e.PLAN_ENTERPRISE_MONTHLY_LOOKUPS,
      maxApiKeys: e.PLAN_ENTERPRISE_MAX_API_KEYS,
      rateLimits: {
        searchPerMinute: e.PLAN_ENTERPRISE_SEARCH_PER_MINUTE,
        bulkPerMinute: e.PLAN_ENTERPRISE_BULK_PER_MINUTE,
        historyPerMinute: e.PLAN_ENTERPRISE_HISTORY_PER_MINUTE,
        adminPerMinute: e.PLAN_ENTERPRISE_ADMIN_PER_MINUTE,
      },
    },
  };
}

const capabilitySchema = z.enum(['caller_name', 'business_name', 'line_type', 'carrier']);

const providerEntrySchema = z
  .object({
    name: z
      .string()
      .trim()
      .regex(PROVIDER_NAME_PATTERN, 'Provider names must use 1-40 lowercase letters, digits, underscore, or hyphen.'),
    type: z.enum(['http', 'twilio', 'mock']),
    baseUrl: z.string().trim().optional(),
    apiKey: z.string().optional(),
    apiKeySid: z.string().trim().optional(),
    apiKeySecret: z.string().optional(),
    authHeader: z.string().trim().min(1).optional(),
    authScheme: z.string().optional(),
    timeoutMs: z.number().int().min(500).max(60_000).optional(),
    maxRetries: z.number().int().min(0).max(5).optional(),
    retryBaseDelayMs: z.number().int().min(10).max(10_000).optional(),
    retryMaxDelayMs: z.number().int().min(50).max(60_000).optional(),
    rateLimitPerMinute: z.number().int().min(1).max(60_000).optional(),
    capabilities: z.array(capabilitySchema).min(1).optional(),
    priority: z.number().int().min(0).max(1_000).optional(),
    circuitBreaker: z
      .object({
        failureThreshold: z.number().int().min(1).max(100),
        cooldownMs: z.number().int().min(100).max(3_600_000),
        halfOpenMaxCalls: z.number().int().min(1).max(10),
      })
      .partial()
      .strict()
      .optional(),
  })
  .strict();

type ProviderEntry = z.infer<typeof providerEntrySchema>;

function resolveProviderEntries(
  rawEntries: ProviderEntry[],
  e: ParsedEnv,
  envName: NodeEnvironment,
  errors: ValidationIssue[],
): DataProviderDefinitionConfig[] {
  const definitions: DataProviderDefinitionConfig[] = [];
  const seenNames = new Set<string>();
  rawEntries.forEach((entry, index) => {
    const prefix = `DATA_PROVIDERS[${index}]`;
    const name = entry.name;
    if (seenNames.has(name)) {
      errors.push({ path: `${prefix}.name`, message: `Duplicate provider name "${name}".` });
      return;
    }
    seenNames.add(name);

    let baseUrl: string | undefined;
    let apiKey: string | undefined;
    let apiKeySid: string | undefined;
    let apiKeySecret: string | undefined;

    if (entry.type === 'mock') {
      if (envName === 'production') {
        errors.push({ path: `${prefix}.type`, message: 'Mock data providers are not allowed in production.' });
      }
      if (!e.ALLOW_MOCK_PROVIDER) {
        errors.push({
          path: `${prefix}.type`,
          message: 'A mock data provider requires explicit ALLOW_MOCK_PROVIDER=true and is limited to development/testing.',
        });
      }
    } else if (entry.type === 'twilio') {
      apiKeySid = entry.apiKeySid ?? e.TWILIO_API_KEY_SID;
      apiKeySecret = entry.apiKeySecret ?? e.TWILIO_API_KEY_SECRET;
      if (!apiKeySid || !/^SK[0-9a-fA-F]{32}$/.test(apiKeySid)) {
        errors.push({
          path: `${prefix}.apiKeySid`,
          message: `${prefix}.apiKeySid must be a Twilio API key SID (SK followed by 32 hex characters).`,
        });
      }
      if (!apiKeySecret || apiKeySecret.length < 16 || /\s/.test(apiKeySecret)) {
        errors.push({
          path: `${prefix}.apiKeySecret`,
          message: `${prefix}.apiKeySecret must be at least 16 characters with no whitespace.`,
        });
      } else if (
        envName === 'production' &&
        /change[-_ ]?me|replace[-_ ]?me|dev[-_ ]?only|example|insecure|placeholder/i.test(apiKeySecret)
      ) {
        errors.push({
          path: `${prefix}.apiKeySecret`,
          message: `${prefix}.apiKeySecret still looks like a placeholder.`,
        });
      }
      baseUrl = validateBaseUrl(
        entry.baseUrl ?? e.TWILIO_LOOKUP_BASE_URL ?? 'https://lookups.twilio.com',
        envName,
        `${prefix}.baseUrl`,
        errors,
      );
    } else {
      baseUrl = validateBaseUrl(entry.baseUrl, envName, `${prefix}.baseUrl`, errors);
      apiKey = entry.apiKey;
      if (!apiKey) {
        errors.push({ path: `${prefix}.apiKey`, message: `${prefix}.apiKey is required for an HTTP provider.` });
      }
    }

    const authHeader = entry.authHeader ?? e.PROVIDER_AUTH_HEADER;
    const authScheme = validateHeaderAndScheme(
      authHeader,
      entry.authScheme ?? (entry.authHeader !== undefined ? undefined : e.PROVIDER_AUTH_SCHEME),
      envName,
      `${prefix}.authHeader`,
      `${prefix}.authScheme`,
      errors,
    );
    const retryBaseDelayMs = entry.retryBaseDelayMs ?? e.PROVIDER_RETRY_BASE_DELAY_MS;
    const retryMaxDelayMs = entry.retryMaxDelayMs ?? e.PROVIDER_RETRY_MAX_DELAY_MS;
    if (retryMaxDelayMs < retryBaseDelayMs) {
      errors.push({
        path: `${prefix}.retryMaxDelayMs`,
        message: `${prefix}.retryMaxDelayMs must be greater than or equal to retryBaseDelayMs.`,
      });
    }

    definitions.push({
      name,
      type: entry.type,
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(apiKeySid !== undefined ? { apiKeySid } : {}),
      ...(apiKeySecret !== undefined ? { apiKeySecret } : {}),
      authHeader,
      authScheme,
      timeoutMs: entry.timeoutMs ?? e.PROVIDER_TIMEOUT_MS,
      maxRetries: entry.maxRetries ?? e.PROVIDER_MAX_RETRIES,
      retryBaseDelayMs,
      retryMaxDelayMs,
      rateLimitPerMinute: entry.rateLimitPerMinute ?? e.PROVIDER_RATE_LIMIT_PER_MINUTE,
      capabilities: entry.capabilities ?? defaultCapabilities(entry.type),
      priority: entry.priority ?? 100,
      circuitBreaker: {
        failureThreshold:
          entry.circuitBreaker?.failureThreshold ?? e.PROVIDER_CIRCUIT_FAILURE_THRESHOLD,
        cooldownMs: entry.circuitBreaker?.cooldownMs ?? e.PROVIDER_CIRCUIT_COOLDOWN_MS,
        halfOpenMaxCalls:
          entry.circuitBreaker?.halfOpenMaxCalls ?? e.PROVIDER_CIRCUIT_HALF_OPEN_MAX_CALLS,
      },
    });
  });
  return definitions;
}

function definitionToLegacyConfig(definition: DataProviderDefinitionConfig): DataProviderConfig {
  return {
    name: definition.name,
    type: definition.type,
    authHeader: definition.authHeader,
    authScheme: definition.authScheme,
    timeoutMs: definition.timeoutMs,
    maxRetries: definition.maxRetries,
    retryBaseDelayMs: definition.retryBaseDelayMs,
    retryMaxDelayMs: definition.retryMaxDelayMs,
    rateLimitPerMinute: definition.rateLimitPerMinute,
    ...(definition.baseUrl !== undefined ? { baseUrl: definition.baseUrl } : {}),
    ...(definition.apiKey !== undefined ? { apiKey: definition.apiKey } : {}),
    ...(definition.apiKeySid !== undefined ? { apiKeySid: definition.apiKeySid } : {}),
    ...(definition.apiKeySecret !== undefined ? { apiKeySecret: definition.apiKeySecret } : {}),
  };
}

/**
 * Loads and validates all configuration from an environment-like object.
 * Secret values are never included in validation errors.
 */
export function loadConfig(env: Env = process.env): AppConfig {
  const normalizedEnv = normalizeEnv(env);
  const parsed = envSchema.safeParse(normalizedEnv);
  if (!parsed.success) {
    const issues = formatZodIssues(parsed.error.issues);
    throw new ConfigurationError(
      `Invalid configuration: ${issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')}`,
      issues,
    );
  }
  const e: ParsedEnv = parsed.data;
  const envName: NodeEnvironment = e.NODE_ENV;
  const errors: ValidationIssue[] = [];

  if (!isSupportedCountry(e.DEFAULT_COUNTRY)) {
    errors.push({ path: 'DEFAULT_COUNTRY', message: `Unsupported country code "${e.DEFAULT_COUNTRY}".` });
  }

  if (envName === 'production') {
    if (/change[-_ ]?me|replace[-_ ]?me|dev[-_ ]?only|example|insecure|placeholder/i.test(e.HASH_SECRET)) {
      errors.push({ path: 'HASH_SECRET', message: 'HASH_SECRET still looks like a placeholder. Generate a random secret.' });
    }
    if (e.ALLOW_MOCK_PROVIDER) {
      errors.push({ path: 'ALLOW_MOCK_PROVIDER', message: 'Mock providers are not allowed in production.' });
    }
  }

  if (e.PROVIDER_RETRY_MAX_DELAY_MS < e.PROVIDER_RETRY_BASE_DELAY_MS) {
    errors.push({
      path: 'PROVIDER_RETRY_MAX_DELAY_MS',
      message: 'PROVIDER_RETRY_MAX_DELAY_MS must be greater than or equal to PROVIDER_RETRY_BASE_DELAY_MS.',
    });
  }

  // Data providers: either the legacy single-provider variables or an explicit
  // DATA_PROVIDERS JSON array of independently configured providers.
  let provider: DataProviderConfig | undefined;
  const circuitBreaker = {
    failureThreshold: e.PROVIDER_CIRCUIT_FAILURE_THRESHOLD,
    cooldownMs: e.PROVIDER_CIRCUIT_COOLDOWN_MS,
    halfOpenMaxCalls: e.PROVIDER_CIRCUIT_HALF_OPEN_MAX_CALLS,
  };
  let providers: ProvidersConfig;

  if (normalizedEnv.DATA_PROVIDERS !== undefined) {
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(normalizedEnv.DATA_PROVIDERS);
    } catch {
      errors.push({ path: 'DATA_PROVIDERS', message: 'DATA_PROVIDERS must be valid JSON.' });
      rawParsed = [];
    }
    if (!Array.isArray(rawParsed) || rawParsed.length === 0) {
      errors.push({ path: 'DATA_PROVIDERS', message: 'DATA_PROVIDERS must be a non-empty JSON array.' });
      rawParsed = Array.isArray(rawParsed) ? rawParsed : [];
    }
    const entries: ProviderEntry[] = [];
    (rawParsed as unknown[]).forEach((item, index) => {
      const result = providerEntrySchema.safeParse(item);
      if (!result.success) {
        for (const issue of result.error.issues) {
          const suffix = issue.path.length > 0 ? `.${issue.path.join('.')}` : '';
          errors.push({ path: `DATA_PROVIDERS[${index}]${suffix}`, message: issue.message });
        }
      } else {
        entries.push(result.data);
      }
    });
    const definitions = resolveProviderEntries(entries, e, envName, errors);
    const explicitDefault = normalizedEnv.PROVIDER;
    const defaultName = explicitDefault ?? definitions[0]?.name ?? e.PROVIDER;
    if (!definitions.some((definition) => definition.name === defaultName)) {
      errors.push({
        path: 'PROVIDER',
        message: `PROVIDER "${defaultName}" is not defined in DATA_PROVIDERS.`,
      });
    }
    const defaultDefinition = definitions.find((definition) => definition.name === defaultName);
    if (defaultDefinition) {
      provider = definitionToLegacyConfig(defaultDefinition);
    }
    providers = { definitions, defaultName, deduplicateInFlight: e.PROVIDER_DEDUPE_IN_FLIGHT };
  } else {
    let providerType: DataProviderType = 'http';
    let providerBaseUrl: string | undefined;
    let providerApiKey: string | undefined;
    let providerApiKeySid: string | undefined;
    let providerApiKeySecret: string | undefined;
    const providerAuthScheme = validateHeaderAndScheme(
      e.PROVIDER_AUTH_HEADER,
      e.PROVIDER_AUTH_SCHEME,
      envName,
      'PROVIDER_AUTH_HEADER',
      'PROVIDER_AUTH_SCHEME',
      errors,
    );

    if (e.PROVIDER === 'mock') {
      providerType = 'mock';
      if (envName === 'production') {
        errors.push({ path: 'PROVIDER', message: 'PROVIDER=mock is not allowed in production.' });
      }
      if (!e.ALLOW_MOCK_PROVIDER) {
        errors.push({
          path: 'PROVIDER',
          message: 'PROVIDER=mock requires explicit ALLOW_MOCK_PROVIDER=true and is limited to development/testing.',
        });
      }
    } else if (e.PROVIDER === 'twilio') {
      // Documented Twilio Lookup v2 Caller Name integration. Authentication uses
      // a Twilio API key SID/secret pair via HTTP Basic (not an account auth token).
      providerType = 'twilio';
      providerApiKeySid = e.TWILIO_API_KEY_SID;
      providerApiKeySecret = e.TWILIO_API_KEY_SECRET;
      if (!providerApiKeySid) {
        errors.push({
          path: 'TWILIO_API_KEY_SID',
          message: 'TWILIO_API_KEY_SID is required when PROVIDER=twilio.',
        });
      }
      if (!providerApiKeySecret) {
        errors.push({
          path: 'TWILIO_API_KEY_SECRET',
          message: 'TWILIO_API_KEY_SECRET is required when PROVIDER=twilio.',
        });
      } else {
        const minimumLength = envName === 'production' ? 24 : 16;
        if (/\s/.test(providerApiKeySecret) || providerApiKeySecret.length < minimumLength) {
          errors.push({
            path: 'TWILIO_API_KEY_SECRET',
            message: `TWILIO_API_KEY_SECRET must be at least ${minimumLength} characters with no whitespace.`,
          });
        } else if (
          envName === 'production' &&
          /change[-_ ]?me|replace[-_ ]?me|dev[-_ ]?only|example|insecure|placeholder/i.test(providerApiKeySecret)
        ) {
          errors.push({
            path: 'TWILIO_API_KEY_SECRET',
            message: 'TWILIO_API_KEY_SECRET still looks like a placeholder. Use the secret from the Twilio Console.',
          });
        }
      }
      providerBaseUrl =
        e.TWILIO_LOOKUP_BASE_URL !== undefined
          ? validateBaseUrl(e.TWILIO_LOOKUP_BASE_URL, envName, 'TWILIO_LOOKUP_BASE_URL', errors)
          : 'https://lookups.twilio.com';
    } else {
      providerBaseUrl = validateBaseUrl(e.PROVIDER_BASE_URL, envName, 'PROVIDER_BASE_URL', errors);
      providerApiKey = e.PROVIDER_API_KEY;
      if (!providerApiKey) {
        errors.push({
          path: 'PROVIDER_API_KEY',
          message: 'PROVIDER_API_KEY is required when PROVIDER is not mock or twilio.',
        });
      }
    }

    provider = {
      name: e.PROVIDER,
      type: providerType,
      authHeader: e.PROVIDER_AUTH_HEADER,
      authScheme: providerAuthScheme,
      timeoutMs: e.PROVIDER_TIMEOUT_MS,
      maxRetries: e.PROVIDER_MAX_RETRIES,
      retryBaseDelayMs: e.PROVIDER_RETRY_BASE_DELAY_MS,
      retryMaxDelayMs: e.PROVIDER_RETRY_MAX_DELAY_MS,
      rateLimitPerMinute: e.PROVIDER_RATE_LIMIT_PER_MINUTE,
      ...(providerBaseUrl !== undefined ? { baseUrl: providerBaseUrl } : {}),
      ...(providerApiKey !== undefined ? { apiKey: providerApiKey } : {}),
      ...(providerApiKeySid !== undefined ? { apiKeySid: providerApiKeySid } : {}),
      ...(providerApiKeySecret !== undefined ? { apiKeySecret: providerApiKeySecret } : {}),
    };
    const definition: DataProviderDefinitionConfig = {
      name: provider.name,
      type: provider.type,
      ...(provider.baseUrl !== undefined ? { baseUrl: provider.baseUrl } : {}),
      ...(provider.apiKey !== undefined ? { apiKey: provider.apiKey } : {}),
      ...(provider.apiKeySid !== undefined ? { apiKeySid: provider.apiKeySid } : {}),
      ...(provider.apiKeySecret !== undefined ? { apiKeySecret: provider.apiKeySecret } : {}),
      authHeader: provider.authHeader,
      authScheme: provider.authScheme,
      timeoutMs: provider.timeoutMs,
      maxRetries: provider.maxRetries,
      retryBaseDelayMs: provider.retryBaseDelayMs,
      retryMaxDelayMs: provider.retryMaxDelayMs,
      rateLimitPerMinute: provider.rateLimitPerMinute,
      capabilities: defaultCapabilities(provider.type),
      priority: 100,
      circuitBreaker,
    };
    providers = {
      definitions: [definition],
      defaultName: provider.name,
      deduplicateInFlight: e.PROVIDER_DEDUPE_IN_FLIGHT,
    };
  }

  // OTP authentication provider
  const authMode: AuthProviderMode = e.AUTH_PROVIDER ?? (envName === 'production' ? 'http' : 'development');
  let authBaseUrl: string | undefined;
  let authApiKey: string | undefined;
  const authAuthScheme = validateHeaderAndScheme(
    e.AUTH_PROVIDER_AUTH_HEADER,
    e.AUTH_PROVIDER_AUTH_SCHEME,
    envName,
    'AUTH_PROVIDER_AUTH_HEADER',
    'AUTH_PROVIDER_AUTH_SCHEME',
    errors,
  );
  if (authMode === 'development') {
    if (envName === 'production') {
      errors.push({
        path: 'AUTH_PROVIDER',
        message: 'The development OTP provider is not allowed in production. Configure AUTH_PROVIDER=http.',
      });
    }
  } else {
    authBaseUrl = validateBaseUrl(e.AUTH_PROVIDER_BASE_URL, envName, 'AUTH_PROVIDER_BASE_URL', errors);
    authApiKey = e.AUTH_PROVIDER_API_KEY;
    if (!authApiKey) {
      errors.push({
        path: 'AUTH_PROVIDER_API_KEY',
        message: 'AUTH_PROVIDER_API_KEY is required when AUTH_PROVIDER=http.',
      });
    }
    validateRelativePath(e.AUTH_PROVIDER_SEND_PATH, 'AUTH_PROVIDER_SEND_PATH', errors);
    validateRelativePath(e.AUTH_PROVIDER_VERIFY_PATH, 'AUTH_PROVIDER_VERIFY_PATH', errors);
  }

  // Transactional email provider (account verification and password reset)
  const emailMode: EmailProviderMode =
    e.EMAIL_PROVIDER ?? (envName === 'production' ? 'disabled' : 'development');
  let emailBaseUrl: string | undefined;
  let emailApiKey: string | undefined;
  const emailAuthScheme = validateHeaderAndScheme(
    e.EMAIL_PROVIDER_AUTH_HEADER,
    e.EMAIL_PROVIDER_AUTH_SCHEME,
    envName,
    'EMAIL_PROVIDER_AUTH_HEADER',
    'EMAIL_PROVIDER_AUTH_SCHEME',
    errors,
  );
  if (emailMode === 'development' && envName === 'production') {
    errors.push({
      path: 'EMAIL_PROVIDER',
      message: 'The development email provider is not allowed in production. Configure EMAIL_PROVIDER=http or disabled.',
    });
  } else if (emailMode === 'http') {
    emailBaseUrl = validateBaseUrl(e.EMAIL_PROVIDER_BASE_URL, envName, 'EMAIL_PROVIDER_BASE_URL', errors);
    emailApiKey = e.EMAIL_PROVIDER_API_KEY;
    if (!emailApiKey) {
      errors.push({
        path: 'EMAIL_PROVIDER_API_KEY',
        message: 'EMAIL_PROVIDER_API_KEY is required when EMAIL_PROVIDER=http.',
      });
    }
    validateRelativePath(e.EMAIL_PROVIDER_SEND_PATH, 'EMAIL_PROVIDER_SEND_PATH', errors);
  }

  // Optional Redis connection
  let redisUrl: string | undefined;
  if (e.REDIS_URL !== undefined) {
    try {
      const parsedRedis = new URL(e.REDIS_URL);
      if (parsedRedis.protocol !== 'redis:' && parsedRedis.protocol !== 'rediss:') {
        throw new Error('invalid protocol');
      }
    } catch {
      errors.push({
        path: 'REDIS_URL',
        message: 'REDIS_URL must be a valid redis:// or rediss:// URL.',
      });
    }
    redisUrl = e.REDIS_URL;
  }
  if ((e.RATE_LIMIT_STORE === 'redis' || e.CIRCUIT_STATE_STORE === 'redis') && !redisUrl) {
    errors.push({
      path: 'REDIS_URL',
      message: 'REDIS_URL is required when RATE_LIMIT_STORE=redis or CIRCUIT_STATE_STORE=redis.',
    });
  }

  // Storage
  let databaseUrl: string | undefined;
  if (e.DATABASE_CLIENT === 'postgres') {
    databaseUrl = e.DATABASE_URL;
    if (!databaseUrl || !/^postgres(ql)?:\/\//i.test(databaseUrl)) {
      errors.push({
        path: 'DATABASE_URL',
        message: 'DATABASE_URL must start with postgres:// or postgresql:// when DATABASE_CLIENT=postgres.',
      });
    }
  }

  const apiKeys = parseApiKeyDefinitions(e.CALLERINTEL_API_KEYS, envName);
  errors.push(...apiKeys.errors);

  const trustProxy = parseTrustProxy(e.TRUST_PROXY, errors);

  // Billing configuration. Paid plans are only ever activated by a verified
  // billing-provider webhook; enabling Stripe requires both secrets.
  let stripeApiBaseUrl: string | undefined;
  let billingSuccessUrl: string | undefined;
  let billingCancelUrl: string | undefined;
  if (e.BILLING_PROVIDER === 'stripe') {
    if (!e.STRIPE_SECRET_KEY) {
      errors.push({
        path: 'STRIPE_SECRET_KEY',
        message: 'STRIPE_SECRET_KEY is required when BILLING_PROVIDER=stripe.',
      });
    } else if (
      envName === 'production' &&
      /change[-_ ]?me|replace[-_ ]?me|dev[-_ ]?only|example|insecure|placeholder/i.test(e.STRIPE_SECRET_KEY)
    ) {
      errors.push({ path: 'STRIPE_SECRET_KEY', message: 'STRIPE_SECRET_KEY still looks like a placeholder.' });
    }
    if (!e.STRIPE_WEBHOOK_SECRET) {
      errors.push({
        path: 'STRIPE_WEBHOOK_SECRET',
        message: 'STRIPE_WEBHOOK_SECRET is required when BILLING_PROVIDER=stripe.',
      });
    } else if (
      envName === 'production' &&
      /change[-_ ]?me|replace[-_ ]?me|dev[-_ ]?only|example|insecure|placeholder/i.test(e.STRIPE_WEBHOOK_SECRET)
    ) {
      errors.push({
        path: 'STRIPE_WEBHOOK_SECRET',
        message: 'STRIPE_WEBHOOK_SECRET still looks like a placeholder.',
      });
    }
    stripeApiBaseUrl = validateBaseUrl(
      e.STRIPE_API_BASE_URL ?? 'https://api.stripe.com',
      envName,
      'STRIPE_API_BASE_URL',
      errors,
    );
    // Stripe Checkout requires both redirect URLs; fail fast instead of at
    // request time. They may point at the developer portal or your own site.
    billingSuccessUrl = validateBaseUrl(
      e.BILLING_SUCCESS_URL,
      envName,
      'BILLING_SUCCESS_URL',
      errors,
      { required: true },
    );
    billingCancelUrl = validateBaseUrl(
      e.BILLING_CANCEL_URL,
      envName,
      'BILLING_CANCEL_URL',
      errors,
      { required: true },
    );
  }
  const billingPortalReturnUrl =
    e.BILLING_PORTAL_RETURN_URL !== undefined
      ? validateBaseUrl(e.BILLING_PORTAL_RETURN_URL, envName, 'BILLING_PORTAL_RETURN_URL', errors)
      : undefined;

  if (errors.length > 0 || !provider) {
    throw new ConfigurationError(
      `Invalid configuration: ${errors.map((issue) => `${issue.path}: ${issue.message}`).join('; ')}`,
      errors,
    );
  }

  const database: DatabaseConfig = {
    client: e.DATABASE_CLIENT,
    sqlitePath: e.SQLITE_PATH,
    databaseSsl: e.DATABASE_SSL,
    poolMax: e.DATABASE_POOL_MAX,
    ...(databaseUrl !== undefined ? { databaseUrl } : {}),
  };

  const authProvider: AuthProviderConfig = {
    mode: authMode,
    authHeader: e.AUTH_PROVIDER_AUTH_HEADER,
    authScheme: authAuthScheme,
    timeoutMs: e.AUTH_PROVIDER_TIMEOUT_MS,
    sendPath: e.AUTH_PROVIDER_SEND_PATH,
    verifyPath: e.AUTH_PROVIDER_VERIFY_PATH,
    otpTtlMs: e.AUTH_PROVIDER_OTP_TTL_MINUTES * 60_000,
    ...(authBaseUrl !== undefined ? { baseUrl: authBaseUrl } : {}),
    ...(authApiKey !== undefined ? { apiKey: authApiKey } : {}),
  };

  const emailProvider: EmailProviderConfig = {
    mode: emailMode,
    authHeader: e.EMAIL_PROVIDER_AUTH_HEADER,
    authScheme: emailAuthScheme,
    timeoutMs: e.EMAIL_PROVIDER_TIMEOUT_MS,
    sendPath: e.EMAIL_PROVIDER_SEND_PATH,
    verificationTokenTtlMs: e.EMAIL_VERIFICATION_TTL_MINUTES * 60_000,
    passwordResetTokenTtlMs: e.PASSWORD_RESET_TTL_MINUTES * 60_000,
    ...(emailBaseUrl !== undefined ? { baseUrl: emailBaseUrl } : {}),
    ...(emailApiKey !== undefined ? { apiKey: emailApiKey } : {}),
  };

  const rateLimits: RateLimitsConfig = {
    authMax: e.RATE_LIMIT_AUTH_MAX,
    authWindowMs: e.RATE_LIMIT_AUTH_WINDOW_MINUTES * 60_000,
    searchPerMinute: e.RATE_LIMIT_SEARCH_PER_MINUTE,
    bulkPerMinute: e.RATE_LIMIT_BULK_PER_MINUTE,
    historyPerMinute: e.RATE_LIMIT_HISTORY_PER_MINUTE,
    adminPerMinute: e.RATE_LIMIT_ADMIN_PER_MINUTE,
    store: e.RATE_LIMIT_STORE,
  };

  const sessionTtlMs = e.SESSION_TTL_MINUTES * 60_000;
  const security: SecurityConfig = {
    hashSecret: e.HASH_SECRET,
    apiKeys: apiKeys.keys,
    dailyLookupQuota: e.DAILY_LOOKUP_QUOTA,
    sessionTtlMs,
    // An idle timeout longer than the absolute lifetime has no effect.
    sessionIdleTimeoutMs: Math.min(e.SESSION_IDLE_TIMEOUT_MINUTES * 60_000, sessionTtlMs),
    historyRetentionDays: e.HISTORY_RETENTION_DAYS,
    auditRetentionDays: e.AUDIT_LOG_RETENTION_DAYS,
    rateLimits,
    lockout: {
      maxFailedAttempts: e.AUTH_LOCKOUT_MAX_FAILED_ATTEMPTS,
      durationMs: e.AUTH_LOCKOUT_DURATION_MINUTES * 60_000,
      windowMs: e.AUTH_FAILED_ATTEMPT_WINDOW_MINUTES * 60_000,
    },
    mfa: {
      enabled: e.MFA_ENABLED,
      issuer: e.MFA_ISSUER,
      challengeTtlMs: e.MFA_CHALLENGE_TTL_MINUTES * 60_000,
      setupTtlMs: e.MFA_SETUP_TTL_MINUTES * 60_000,
      maxAttempts: e.MFA_MAX_ATTEMPTS,
      recoveryCodeCount: 8,
    },
  };

  const subscriptions: SubscriptionsConfig = {
    defaultPlan: e.DEFAULT_PLAN,
    plans: buildPlans(e),
  };

  const billing: BillingConfig = {
    provider: e.BILLING_PROVIDER,
    webhookToleranceSeconds: e.BILLING_WEBHOOK_TOLERANCE_SECONDS,
    prices: {
      ...(e.STRIPE_PRICE_STARTER ? { starter: e.STRIPE_PRICE_STARTER } : {}),
      ...(e.STRIPE_PRICE_PROFESSIONAL ? { professional: e.STRIPE_PRICE_PROFESSIONAL } : {}),
      ...(e.STRIPE_PRICE_ENTERPRISE ? { enterprise: e.STRIPE_PRICE_ENTERPRISE } : {}),
    },
    ...(e.STRIPE_SECRET_KEY ? { apiKey: e.STRIPE_SECRET_KEY } : {}),
    ...(e.STRIPE_WEBHOOK_SECRET ? { webhookSecret: e.STRIPE_WEBHOOK_SECRET } : {}),
    ...(stripeApiBaseUrl ? { apiBaseUrl: stripeApiBaseUrl } : {}),
    ...(billingSuccessUrl ? { successUrl: billingSuccessUrl } : {}),
    ...(billingCancelUrl ? { cancelUrl: billingCancelUrl } : {}),
    ...(billingPortalReturnUrl
      ? { portalReturnUrl: billingPortalReturnUrl }
      : billingSuccessUrl
        ? { portalReturnUrl: billingSuccessUrl }
        : {}),
  };

  return {
    env: envName,
    defaultCountry: e.DEFAULT_COUNTRY,
    server: {
      host: e.HOST,
      port: e.PORT,
      logLevel: e.LOG_LEVEL,
      trustProxy,
      bodyLimitBytes: e.API_BODY_LIMIT_KB * 1024,
      shutdownGraceMs: e.SHUTDOWN_GRACE_MS,
    },
    database,
    provider,
    providers,
    authProvider,
    emailProvider,
    security,
    subscriptions,
    billing,
    abuse: {
      lookupsPerHour: e.ABUSE_LOOKUPS_PER_HOUR,
      bulkEntriesPerHour: e.ABUSE_BULK_ENTRIES_PER_HOUR,
    },
    bulk: {
      batchSize: e.BULK_BATCH_SIZE,
      concurrency: e.BULK_CONCURRENCY,
      maxNumbers: e.BULK_MAX_NUMBERS,
    },
    redis: {
      keyPrefix: e.REDIS_KEY_PREFIX,
      ...(redisUrl !== undefined ? { url: redisUrl } : {}),
    },
    circuitStateStore: e.CIRCUIT_STATE_STORE,
    retention: {
      cleanupIntervalMs: e.RETENTION_CLEANUP_INTERVAL_MINUTES * 60_000,
      leaseTtlMs: Math.max(60_000, Math.min(e.RETENTION_CLEANUP_INTERVAL_MINUTES * 60_000, 15 * 60_000)),
    },
  };
}

export type { CountryCode };
