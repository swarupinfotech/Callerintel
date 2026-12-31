/**
 * caller-intel public SDK.
 *
 * The SDK is provider-agnostic: supply an authorized data provider by
 * configuration, or inject your own DataProvider implementation. The toolkit
 * bundles no scrapers or undocumented endpoints and never fabricates caller
 * identities; its only built-in real-provider adapter targets the documented
 * Twilio Lookup v2 Caller Name API and runs only with credentials you supply.
 * The synthetic mock provider is limited to development and tests.
 */

// Main SDK facade
export { CallerIntel } from './services/caller-intel.service';
export type { CallerIntelOptions, CallerIntelBulkOptions } from './services/caller-intel.service';

// Domain types
export * from './types/caller';
export * from './types/bulk';
export * from './types/auth';
export type {
  AppConfig,
  AbuseConfig,
  AuthProviderConfig,
  AuthProviderMode,
  BillingConfig,
  BulkConfig,
  DataProviderConfig,
  DataProviderType,
  DatabaseClient,
  DatabaseConfig,
  EmailProviderConfig,
  EmailProviderMode,
  NodeEnvironment,
  RateLimitsConfig,
  RateLimitStore,
  SecurityConfig,
  ServerConfig,
  SubscriptionsConfig,
} from './types/config';
export type {
  BillingProviderName,
  CheckoutSessionResult,
  PaidPlanId,
  PlanEntitlements,
  PlanId,
  PlanRateLimits,
  PlanUsageSummary,
  SubscriptionRecord,
  SubscriptionStatus,
} from './types/billing';
export type {
  CircuitBreakerConfig,
  CircuitBreakerSnapshot,
  CircuitState,
  DataProviderDefinitionConfig,
  ProviderAvailability,
  ProviderCapability,
  ProvidersConfig,
} from './types/providers';
export { PLAN_IDS, PAID_PLAN_IDS, SUBSCRIPTION_STATUSES } from './types/billing';
export { PROVIDER_CAPABILITIES } from './types/providers';
export { ProviderPool, ManagedProvider } from './providers/provider-pool';
export { AccountService } from './auth/account.service';
export { SubscriptionService } from './services/subscription.service';
export { BillingService } from './services/billing.service';
export { AbuseService } from './services/abuse.service';

// Errors
export * from './utils/errors';

// Provider contracts and adapters
export type {
  DataProvider,
  ProviderAttribution,
  ProviderBusiness,
  ProviderCaller,
  ProviderLookupContext,
  ProviderLookupFound,
  ProviderLookupNotFound,
  ProviderLookupResponse,
} from './providers/provider.interface';
export { MockProvider } from './providers/mock.provider';
export type { MockMode, MockProviderOptions } from './providers/mock.provider';
export { HttpDataProvider } from './providers/http.provider';
export type { HttpDataProviderOptions } from './providers/http.provider';
export {
  TwilioLookupProvider,
  TWILIO_CALLER_NAME_CONFIDENCE,
  TWILIO_DEFAULT_BASE_URL,
  TWILIO_LOOKUP_DOCS_URL,
} from './providers/twilio.provider';
export type { TwilioLookupProviderOptions } from './providers/twilio.provider';
export { ProviderHealthMonitor } from './providers/provider-health';
export type {
  ProviderHealthDetails,
  ProviderHealthSnapshot,
  ProviderHealthState,
} from './providers/provider-health';
export { ProviderRegistry } from './providers/provider.registry';
export type { RegisteredProvider } from './providers/provider.registry';
export {
  AUTHORIZED_PROVIDER_DISCLAIMER,
  SIMULATED_DISCLAIMER,
  describeProvider,
  normalizeProviderResponse,
  providerLookupResponseSchema,
} from './providers/schema';
export type { ProviderDescriptor } from './providers/schema';

// Auth provider adapters (for embedders composing their own runtime)
export type {
  OtpAuthProvider,
  OtpSendRequest,
  OtpSendResult,
  OtpVerifyRequest,
  OtpVerifyResult,
} from './auth/auth-provider.interface';
export { DevelopmentOtpProvider } from './auth/dev-otp.provider';
export type { DevelopmentOtpProviderOptions } from './auth/dev-otp.provider';
export { HttpOtpAuthProvider } from './auth/http-otp.provider';
export type { HttpOtpAuthProviderOptions } from './auth/http-otp.provider';
export { ApiKeyService } from './auth/api-key.service';
export type {
  ApiKeyAuditContext,
  ApiKeyServiceOptions,
  CreateApiKeyOptions,
} from './auth/api-key.service';
export { ApiKeyAuthenticator } from './auth/api-key.authenticator';
export { AuthService } from './auth/auth.service';
export type { AuthContext, AuthServiceOptions } from './auth/auth.service';

// Phone validation
export { PhoneValidator } from './validators/phone.validator';

// Formatters shared by API, CLI, and SDK consumers
export {
  FORMAT_CONTENT_TYPES,
  contentTypeFor,
  formatCsv,
  formatJson,
  formatOutput,
  formatText,
  formatXml,
  formatYaml,
} from './formatters';
export type { FormatterOptions } from './formatters';

// Configuration and utilities
export { loadConfig, parseApiKeyDefinitions } from './config';
export { createLogger, silentLogger } from './utils/logger';
export type { CreateLoggerOptions, Logger, LoggerDestination } from './utils/logger';
export { HashingService, maskEmail, maskPhone } from './utils/hashing';
export { createFakeClock, systemClock } from './utils/clock';
export type { Clock } from './utils/clock';
export { parseRetryAfterMs } from './utils/retry-after';
export { FixedWindowRateLimiter, StorageRateLimiter } from './utils/rate-limiter';
export type {
  FixedWindowRateLimiterOptions,
  RateLimiter,
  RateLimitResult,
  StorageRateLimiterOptions,
} from './utils/rate-limiter';
export { getVersion } from './utils/version';
