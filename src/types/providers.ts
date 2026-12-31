/** Multi-provider runtime configuration and availability contracts. */

export const PROVIDER_CAPABILITIES = ['caller_name', 'business_name', 'line_type', 'carrier'] as const;
export type ProviderCapability = (typeof PROVIDER_CAPABILITIES)[number];

export interface CircuitBreakerConfig {
  failureThreshold: number;
  cooldownMs: number;
  halfOpenMaxCalls: number;
}

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface CircuitBreakerSnapshot {
  state: CircuitState;
  consecutiveFailures: number;
  totalOpened: number;
  openedAt: string | null;
  nextAttemptAt: string | null;
  lastFailureAt: string | null;
  lastErrorCode: string | null;
}

/** A fully resolved provider entry (credentials included; never serialize this). */
export interface DataProviderDefinitionConfig {
  name: string;
  type: 'http' | 'twilio' | 'mock';
  baseUrl?: string;
  apiKey?: string;
  apiKeySid?: string;
  apiKeySecret?: string;
  authHeader: string;
  authScheme: string;
  timeoutMs: number;
  maxRetries: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
  rateLimitPerMinute: number;
  capabilities: ProviderCapability[];
  priority: number;
  circuitBreaker: CircuitBreakerConfig;
}

export interface ProvidersConfig {
  definitions: DataProviderDefinitionConfig[];
  defaultName: string;
  /** Coalesce concurrent in-flight lookups for the same phone number. */
  deduplicateInFlight: boolean;
}

/** Public, secret-free provider availability information. */
export interface ProviderAvailability {
  name: string;
  type: 'http' | 'twilio' | 'mock';
  simulated: boolean;
  default: boolean;
  capabilities: ProviderCapability[];
  priority: number;
  available: boolean;
  status: 'available' | 'degraded' | 'temporarily_unavailable';
  circuit: CircuitBreakerSnapshot;
  health: {
    state: 'unobserved' | 'healthy' | 'degraded';
    totalSuccesses: number;
    totalFailures: number;
    consecutiveFailures: number;
    lastSuccessAt: string | null;
    lastFailureAt: string | null;
    lastErrorCode: string | null;
  };
}
