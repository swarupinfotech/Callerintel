import { systemClock, type Clock } from '../utils/clock';
import { isAppError } from '../utils/errors';
import type {
  DataProvider,
  ProviderLookupContext,
  ProviderLookupResponse,
} from './provider.interface';

export type ProviderHealthState = 'unobserved' | 'healthy' | 'degraded';

export interface ProviderHealthDetails {
  state: ProviderHealthState;
  totalSuccesses: number;
  totalFailures: number;
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  /** Sanitized error code only; error messages are never exposed. */
  lastErrorCode: string | null;
}

export interface ProviderHealthSnapshot {
  status: 'configured' | 'degraded';
  health: ProviderHealthDetails;
}

/**
 * Passive health tracker wrapped around the configured data provider. It never
 * makes active probe calls (which could spend provider quota or incur Caller
 * Name charges) and never records phone numbers, response bodies, or secrets.
 * A successful lookup resets the degraded state; a failed lookup records only
 * a sanitized error code.
 */
export class ProviderHealthMonitor implements DataProvider {
  private readonly provider: DataProvider;
  private readonly clock: Clock;
  private totalSuccesses = 0;
  private totalFailures = 0;
  private consecutiveFailures = 0;
  private lastSuccessAt: string | null = null;
  private lastFailureAt: string | null = null;
  private lastErrorCode: string | null = null;

  constructor(provider: DataProvider, options: { clock?: Clock } = {}) {
    this.provider = provider;
    this.clock = options.clock ?? systemClock;
  }

  get name(): string {
    return this.provider.name;
  }

  get simulated(): boolean {
    return this.provider.simulated;
  }

  async lookup(e164: string, context: ProviderLookupContext): Promise<ProviderLookupResponse> {
    try {
      const response = await this.provider.lookup(e164, context);
      this.totalSuccesses += 1;
      this.consecutiveFailures = 0;
      this.lastSuccessAt = this.clock().toISOString();
      this.lastErrorCode = null;
      return response;
    } catch (error) {
      this.totalFailures += 1;
      this.consecutiveFailures += 1;
      this.lastFailureAt = this.clock().toISOString();
      this.lastErrorCode = isAppError(error) ? error.code : 'PROVIDER_ERROR';
      throw error;
    }
  }

  snapshot(): ProviderHealthSnapshot {
    const observed = this.totalSuccesses + this.totalFailures > 0;
    const degraded = this.consecutiveFailures > 0;
    return {
      status: degraded ? 'degraded' : 'configured',
      health: {
        state: !observed ? 'unobserved' : degraded ? 'degraded' : 'healthy',
        totalSuccesses: this.totalSuccesses,
        totalFailures: this.totalFailures,
        consecutiveFailures: this.consecutiveFailures,
        lastSuccessAt: this.lastSuccessAt,
        lastFailureAt: this.lastFailureAt,
        lastErrorCode: this.lastErrorCode,
      },
    };
  }
}
