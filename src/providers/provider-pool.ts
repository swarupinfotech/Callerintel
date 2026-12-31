import { systemClock, type Clock } from '../utils/clock';
import { ConfigurationError, ProviderUnavailableError, isAppError } from '../utils/errors';
import type { Logger } from '../utils/logger';
import type {
  CircuitBreakerSnapshot,
  CircuitState,
  DataProviderDefinitionConfig,
  ProviderAvailability,
} from '../types/providers';
import { createDataProviderFromConfig } from './factory';
import { ProviderHealthMonitor, type ProviderHealthSnapshot } from './provider-health';
import type { DataProvider, ProviderLookupContext, ProviderLookupResponse } from './provider.interface';
import type { SharedCircuitStore } from '../utils/redis';

/**
 * A data provider wrapped with passive health tracking and a per-instance
 * circuit breaker.
 *
 * - Closed: requests flow; `failureThreshold` consecutive provider failures
 *   open the circuit.
 * - Open: requests fail fast with `PROVIDER_CIRCUIT_OPEN` until `cooldownMs`
 *   has elapsed, then the circuit moves to half-open.
 * - Half-open: at most `halfOpenMaxCalls` trial requests are admitted; a single
 *   success closes the circuit, a failure immediately re-opens it.
 *
 * Circuit state is process-local and is intentionally not persisted: it is a
 * fast-fail optimization, while shared quotas/rate limits live in the database.
 */
export class ManagedProvider implements DataProvider {
  readonly config: DataProviderDefinitionConfig;
  readonly provider: DataProvider;
  readonly health: ProviderHealthMonitor;
  private readonly clock: Clock;
  private readonly circuitStore: SharedCircuitStore | undefined;
  private readonly logger: Logger | undefined;
  private circuitState: CircuitState = 'closed';
  private totalOpened = 0;
  private openedAtMs: number | null = null;
  private halfOpenInFlight = 0;

  constructor(
    config: DataProviderDefinitionConfig,
    provider: DataProvider,
    options: { clock?: Clock; circuitStore?: SharedCircuitStore; logger?: Logger } = {},
  ) {
    this.config = config;
    this.provider = provider;
    this.clock = options.clock ?? systemClock;
    this.circuitStore = options.circuitStore;
    this.logger = options.logger;
    this.health = new ProviderHealthMonitor(provider, { clock: this.clock });
  }

  private publishCircuit(action: 'open' | 'closed', nowMs: number): void {
    const store = this.circuitStore;
    if (!store) {
      return;
    }
    const task =
      action === 'open'
        ? store.markOpen(this.name, nowMs, this.config.circuitBreaker.cooldownMs)
        : store.markClosed(this.name);
    void task.catch((error: unknown) => {
      this.logger?.warn(
        {
          provider: this.name,
          action,
          errorName: error instanceof Error ? error.name : typeof error,
        },
        'circuit_state.publish_failed',
      );
    });
  }

  /** Imports an open circuit observed on another instance before evaluating locally. */
  private async syncFromSharedStore(): Promise<void> {
    const store = this.circuitStore;
    if (!store) {
      return;
    }
    try {
      const remote = await store.read(this.name);
      if (remote && (this.circuitState !== 'open' || this.openedAtMs !== remote.openedAtMs)) {
        this.circuitState = 'open';
        this.openedAtMs = remote.openedAtMs;
      }
    } catch (error) {
      this.logger?.warn(
        { provider: this.name, errorName: error instanceof Error ? error.name : typeof error },
        'circuit_state.read_failed',
      );
    }
  }

  get name(): string {
    return this.config.name;
  }

  get simulated(): boolean {
    return this.provider.simulated;
  }

  private nowMs(): number {
    return this.clock().getTime();
  }

  private refreshCircuit(nowMs: number): void {
    if (
      this.circuitState === 'open' &&
      this.openedAtMs !== null &&
      nowMs - this.openedAtMs >= this.config.circuitBreaker.cooldownMs
    ) {
      this.circuitState = 'half_open';
      this.halfOpenInFlight = 0;
    }
  }

  private circuitOpenError(nowMs: number): ProviderUnavailableError {
    const nextAttemptAt = (this.openedAtMs ?? nowMs) + this.config.circuitBreaker.cooldownMs;
    const retryAfterSeconds = Math.max(1, Math.ceil((nextAttemptAt - nowMs) / 1_000));
    return new ProviderUnavailableError(
      `Provider "${this.name}" is temporarily unavailable.`,
      this.name,
      { code: 'PROVIDER_CIRCUIT_OPEN', retryAfterSeconds },
    );
  }

  async lookup(e164: string, context: ProviderLookupContext): Promise<ProviderLookupResponse> {
    await this.syncFromSharedStore();
    const nowMs = this.nowMs();
    this.refreshCircuit(nowMs);
    if (this.circuitState === 'open') {
      throw this.circuitOpenError(nowMs);
    }
    const trial = this.circuitState === 'half_open';
    if (trial && this.halfOpenInFlight >= this.config.circuitBreaker.halfOpenMaxCalls) {
      throw this.circuitOpenError(nowMs);
    }
    if (trial) {
      this.halfOpenInFlight += 1;
    }
    try {
      const response = await this.health.lookup(e164, context);
      const wasOpen = this.circuitState !== 'closed';
      this.circuitState = 'closed';
      this.openedAtMs = null;
      this.halfOpenInFlight = 0;
      if (wasOpen) {
        this.publishCircuit('closed', this.nowMs());
      }
      return response;
    } catch (error) {
      const failures = this.health.snapshot().health.consecutiveFailures;
      if (
        trial ||
        this.circuitState === 'half_open' ||
        failures >= this.config.circuitBreaker.failureThreshold
      ) {
        const openedAt = this.nowMs();
        this.circuitState = 'open';
        this.openedAtMs = openedAt;
        this.totalOpened += 1;
        this.halfOpenInFlight = 0;
        this.publishCircuit('open', openedAt);
      }
      throw error;
    } finally {
      if (trial && this.circuitState === 'half_open') {
        this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      }
    }
  }

  /** Passive health snapshot compatible with the single-provider health contract. */
  snapshot(): ProviderHealthSnapshot {
    return this.health.snapshot();
  }

  circuitSnapshot(): CircuitBreakerSnapshot {
    const nowMs = this.nowMs();
    this.refreshCircuit(nowMs);
    const health = this.health.snapshot().health;
    return {
      state: this.circuitState,
      consecutiveFailures: health.consecutiveFailures,
      totalOpened: this.totalOpened,
      openedAt: this.openedAtMs === null ? null : new Date(this.openedAtMs).toISOString(),
      nextAttemptAt:
        this.circuitState === 'open' && this.openedAtMs !== null
          ? new Date(this.openedAtMs + this.config.circuitBreaker.cooldownMs).toISOString()
          : null,
      lastFailureAt: health.lastFailureAt,
      lastErrorCode: health.lastErrorCode,
    };
  }

  availability(isDefault: boolean): ProviderAvailability {
    const health = this.health.snapshot().health;
    const circuit = this.circuitSnapshot();
    let status: ProviderAvailability['status'];
    if (circuit.state === 'open') {
      status = 'temporarily_unavailable';
    } else if (circuit.state === 'half_open' || health.state === 'degraded') {
      status = 'degraded';
    } else {
      status = 'available';
    }
    return {
      name: this.config.name,
      type: this.config.type,
      simulated: this.provider.simulated,
      default: isDefault,
      capabilities: [...this.config.capabilities],
      priority: this.config.priority,
      available: status !== 'temporarily_unavailable',
      status,
      circuit,
      health,
    };
  }
}

export interface ProviderPoolOptions {
  definitions: DataProviderDefinitionConfig[];
  defaultName: string;
  clock?: Clock;
  logger?: Logger;
  /** Coalesce concurrent in-flight lookups for the same normalized number. Defaults to true. */
  deduplicateInFlight?: boolean;
  /** Optional shared circuit-state store (for example Redis) across instances. */
  circuitStore?: SharedCircuitStore;
  /** Injection seam for custom DataProvider implementations in tests/embedding. */
  providerFactory?: (definition: DataProviderDefinitionConfig) => DataProvider;
}

/**
 * Priority-ordered pool of independently configured authorized providers.
 * Implements DataProvider so it plugs into the existing lookup pipeline.
 *
 * Candidate order is: caller-name capable providers sorted by ascending
 * priority (the default provider wins ties), then configuration order. Open
 * circuits are skipped; a provider failure falls through to the next healthy
 * provider so a single upstream outage does not take lookups down. A provider
 * is only ever selected from explicit configuration — there is no implicit or
 * synthetic fallback in production.
 */
type PoolLookupResult = {
  provider: string;
  simulated: boolean;
  response: ProviderLookupResponse;
};

export class ProviderPool implements DataProvider {
  private readonly entries: ManagedProvider[];
  private readonly candidates: ManagedProvider[];
  private readonly defaultEntry: ManagedProvider;
  private readonly clock: Clock;
  private readonly deduplicateInFlight: boolean;
  private readonly inFlight = new Map<string, Promise<PoolLookupResult>>();
  private deduplicatedRequests = 0;

  constructor(options: ProviderPoolOptions) {
    if (!Array.isArray(options.definitions) || options.definitions.length === 0) {
      throw new ConfigurationError('At least one authorized data provider must be configured.');
    }
    this.clock = options.clock ?? systemClock;
    this.deduplicateInFlight = options.deduplicateInFlight ?? true;
    const factory = options.providerFactory ?? createDataProviderFromConfig;
    const names = new Set<string>();
    const entries: ManagedProvider[] = [];
    options.definitions.forEach((definition, index) => {
      if (names.has(definition.name)) {
        throw new ConfigurationError(`Duplicate data provider name "${definition.name}".`);
      }
      names.add(definition.name);
      const provider = factory(definition);
      entries.push(
        new ManagedProvider(definition, provider, {
          clock: this.clock,
          ...(options.circuitStore ? { circuitStore: options.circuitStore } : {}),
          ...(options.logger ? { logger: options.logger } : {}),
        }),
      );
      void index;
    });
    this.entries = entries;
    const defaultEntry = entries.find((entry) => entry.name === options.defaultName);
    if (!defaultEntry) {
      throw new ConfigurationError(`Default provider "${options.defaultName}" is not configured.`);
    }
    this.defaultEntry = defaultEntry;
    this.candidates = entries
      .filter((entry) => entry.config.capabilities.includes('caller_name'))
      .sort((a, b) => {
        if (a.config.priority !== b.config.priority) {
          return a.config.priority - b.config.priority;
        }
        if (a === this.defaultEntry) {
          return -1;
        }
        if (b === this.defaultEntry) {
          return 1;
        }
        return entries.indexOf(a) - entries.indexOf(b);
      });
  }

  get name(): string {
    return this.defaultEntry.name;
  }

  get simulated(): boolean {
    return this.defaultEntry.simulated;
  }

  get providerNames(): string[] {
    return this.entries.map((entry) => entry.name);
  }

  /** Managed wrapper for the default provider (exposes `.snapshot()`). */
  get defaultProvider(): ManagedProvider {
    return this.defaultEntry;
  }

  async lookup(e164: string, context: ProviderLookupContext): Promise<ProviderLookupResponse> {
    return (await this.lookupWithProvider(e164, context)).response;
  }

  /** Number of distinct in-flight lookups currently tracked (for diagnostics). */
  get inFlightCount(): number {
    return this.inFlight.size;
  }

  /** Total requests coalesced into an already in-flight lookup (for benchmarking). */
  get deduplicatedRequestCount(): number {
    return this.deduplicatedRequests;
  }

  /**
   * Runs a lookup against the candidate providers and reports which one
   * actually served the successful response. Attribution therefore names the
   * real upstream provider after a failover, not just the pool alias.
   *
   * Concurrent requests for the same normalized number share one in-flight
   * upstream lookup. Nothing is cached after completion: failures and
   * successes alike are removed in `finally`, so the next request always
   * performs a fresh provider lookup (no stale or fabricated results).
   */
  async lookupWithProvider(
    e164: string,
    context: ProviderLookupContext,
  ): Promise<PoolLookupResult> {
    if (!this.deduplicateInFlight || this.hasHalfOpenCircuit()) {
      // Half-open admission is explicitly limited to halfOpenMaxCalls trial
      // requests. Coalescing concurrent callers onto the single trial would let
      // them share its outcome and bypass the fail-fast admission limit.
      return this.performLookup(e164, context);
    }
    const key = e164.trim();
    const existing = this.inFlight.get(key);
    if (existing) {
      this.deduplicatedRequests += 1;
      return existing;
    }
    const pending = this.performLookup(e164, context);
    this.inFlight.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.inFlight.get(key) === pending) {
        this.inFlight.delete(key);
      }
    }
  }

  /** True when any provider is admitting or has admitted a half-open trial. */
  private hasHalfOpenCircuit(): boolean {
    return this.entries.some((entry) => entry.circuitSnapshot().state === 'half_open');
  }

  private async performLookup(
    e164: string,
    context: ProviderLookupContext,
  ): Promise<PoolLookupResult> {
    if (this.candidates.length === 0) {
      throw new ProviderUnavailableError(
        'No configured provider supports caller name lookups.',
        this.name,
        { code: 'NO_PROVIDER_AVAILABLE', retryable: false },
      );
    }
    let lastError: unknown;
    let attempted = 0;
    let minOpenRetrySeconds: number | undefined;
    for (const entry of this.candidates) {
      try {
        const response = await entry.lookup(e164, context);
        return { provider: entry.name, simulated: entry.simulated, response };
      } catch (error) {
        if (isAppError(error) && error.statusCode < 500) {
          // Validation-type errors describe the request, not provider health:
          // surface them immediately instead of fanning out.
          throw error;
        }
        if (error instanceof ProviderUnavailableError && error.code === 'PROVIDER_CIRCUIT_OPEN') {
          if (error.retryAfterSeconds !== undefined) {
            minOpenRetrySeconds =
              minOpenRetrySeconds === undefined
                ? error.retryAfterSeconds
                : Math.min(minOpenRetrySeconds, error.retryAfterSeconds);
          }
          continue;
        }
        attempted += 1;
        lastError = error;
      }
    }
    if (attempted === 0) {
      throw new ProviderUnavailableError(
        'All caller data providers are temporarily unavailable.',
        this.name,
        {
          code: 'ALL_PROVIDERS_UNAVAILABLE',
          retryAfterSeconds: minOpenRetrySeconds ?? 1,
        },
      );
    }
    if (isAppError(lastError)) {
      throw lastError;
    }
    throw new ProviderUnavailableError(
      'The caller data provider failed to complete the lookup.',
      this.name,
    );
  }

  /** Secret-free availability for every configured provider. */
  availability(): ProviderAvailability[] {
    return this.entries.map((entry) => entry.availability(entry === this.defaultEntry));
  }
}
