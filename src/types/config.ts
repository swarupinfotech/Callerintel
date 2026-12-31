import type { ApiKeyDefinition } from './auth';
import type { BillingProviderName, PlanEntitlements, PlanId } from './billing';
import type { ProvidersConfig } from './providers';

export type NodeEnvironment = 'development' | 'test' | 'production';
export type DatabaseClient = 'sqlite' | 'postgres';
export type DataProviderType = 'http' | 'twilio' | 'mock';
export type AuthProviderMode = 'http' | 'development';
export type EmailProviderMode = 'http' | 'development' | 'disabled';
export type RateLimitStore = 'database' | 'memory' | 'redis';
export type CircuitStateStore = 'memory' | 'redis';

/** Optional Redis connection shared by distributed limiters, circuit state, and job leases. */
export interface RedisConfig {
  url?: string;
  keyPrefix: string;
}

export interface LockoutConfig {
  maxFailedAttempts: number;
  durationMs: number;
  windowMs: number;
}

export interface MfaConfig {
  enabled: boolean;
  issuer: string;
  challengeTtlMs: number;
  setupTtlMs: number;
  maxAttempts: number;
  recoveryCodeCount: number;
}

export interface RetentionConfig {
  cleanupIntervalMs: number;
  /** Distributed cleanup lease TTL used when Redis is configured. */
  leaseTtlMs: number;
}

export interface DatabaseConfig {
  client: DatabaseClient;
  sqlitePath: string;
  databaseUrl?: string;
  databaseSsl: boolean;
  poolMax: number;
}

export interface DataProviderConfig {
  name: string;
  type: DataProviderType;
  baseUrl?: string;
  apiKey?: string;
  /** Twilio API key SID (username) when type is "twilio". Never logged. */
  apiKeySid?: string;
  /** Twilio API key secret (password) when type is "twilio". Never logged. */
  apiKeySecret?: string;
  authHeader: string;
  authScheme: string;
  timeoutMs: number;
  maxRetries: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
  rateLimitPerMinute: number;
}

export interface AuthProviderConfig {
  mode: AuthProviderMode;
  baseUrl?: string;
  apiKey?: string;
  authHeader: string;
  authScheme: string;
  timeoutMs: number;
  sendPath: string;
  verifyPath: string;
  otpTtlMs: number;
}

export interface EmailProviderConfig {
  mode: EmailProviderMode;
  baseUrl?: string;
  apiKey?: string;
  authHeader: string;
  authScheme: string;
  timeoutMs: number;
  sendPath: string;
  /** Lifetime of email-verification links. */
  verificationTokenTtlMs: number;
  /** Lifetime of password-reset links. */
  passwordResetTokenTtlMs: number;
}

export interface RateLimitsConfig {
  authMax: number;
  authWindowMs: number;
  searchPerMinute: number;
  bulkPerMinute: number;
  historyPerMinute: number;
  adminPerMinute: number;
  /** "database" shares buckets across API instances; "memory" is per-process. */
  store: RateLimitStore;
}

export interface SecurityConfig {
  hashSecret: string;
  apiKeys: ApiKeyDefinition[];
  dailyLookupQuota: number;
  sessionTtlMs: number;
  /** Sessions expire after this much inactivity. Defaults to the absolute TTL. */
  sessionIdleTimeoutMs: number;
  historyRetentionDays: number;
  auditRetentionDays: number;
  rateLimits: RateLimitsConfig;
  lockout: LockoutConfig;
  mfa: MfaConfig;
}

export interface BulkConfig {
  batchSize: number;
  concurrency: number;
  maxNumbers: number;
}

export interface ServerConfig {
  host: string;
  port: number;
  logLevel: string;
  trustProxy: boolean | number;
  bodyLimitBytes: number;
  shutdownGraceMs: number;
}

export interface SubscriptionsConfig {
  defaultPlan: PlanId;
  plans: Record<PlanId, PlanEntitlements>;
}

export interface BillingConfig {
  provider: BillingProviderName;
  /** Stripe secret API key. Never logged. */
  apiKey?: string;
  /** Stripe webhook signing secret. Never logged. */
  webhookSecret?: string;
  apiBaseUrl?: string;
  webhookToleranceSeconds: number;
  prices: Partial<Record<Exclude<PlanId, 'free'>, string>>;
  successUrl?: string;
  cancelUrl?: string;
  /** Stripe Customer Portal return URL; defaults to successUrl. */
  portalReturnUrl?: string;
}

export interface AbuseConfig {
  lookupsPerHour: number;
  bulkEntriesPerHour: number;
}

export interface AppConfig {
  env: NodeEnvironment;
  defaultCountry: string;
  server: ServerConfig;
  database: DatabaseConfig;
  provider: DataProviderConfig;
  /** One or more independently configured authorized providers. */
  providers: ProvidersConfig;
  authProvider: AuthProviderConfig;
  /** Transactional email provider for account verification and password reset. */
  emailProvider: EmailProviderConfig;
  security: SecurityConfig;
  subscriptions: SubscriptionsConfig;
  billing: BillingConfig;
  abuse: AbuseConfig;
  bulk: BulkConfig;
  /** Optional Redis connection for multi-instance rate limiting/circuit state. */
  redis: RedisConfig;
  circuitStateStore: CircuitStateStore;
  retention: RetentionConfig;
}
