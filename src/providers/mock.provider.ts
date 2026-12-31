import { abortableSleep } from '../utils/retry';
import { ProviderUnavailableError } from '../utils/errors';
import { systemClock, type Clock } from '../utils/clock';
import type {
  DataProvider,
  ProviderCaller,
  ProviderLookupContext,
  ProviderLookupResponse,
} from './provider.interface';

export type MockMode = 'found' | 'not-found' | 'error';

export interface MockProviderOptions {
  name?: string;
  /** Fixture behavior. Defaults to returning clearly labeled synthetic data. */
  mode?: MockMode;
  /** Artificial latency for concurrency/progress tests. */
  delayMs?: number;
  callerName?: string;
  businessName?: string | null;
  clock?: Clock;
}

/**
 * Synthetic provider for development, tests, and examples only. It never
 * contacts a network or claims to represent a real person. Results are always
 * flagged simulated and carry a disclaimer. Production configuration and the
 * SDK reject simulated providers in production.
 */
export class MockProvider implements DataProvider {
  readonly name: string;
  readonly simulated = true;
  private readonly mode: MockMode;
  private readonly delayMs: number;
  private readonly callerName: string;
  private readonly businessName: string | null;
  private readonly clock: Clock;

  constructor(options: MockProviderOptions = {}) {
    this.name = options.name ?? 'mock';
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(this.name)) {
      throw new Error('MockProvider name must be a short lowercase identifier.');
    }
    this.mode = options.mode ?? 'found';
    this.delayMs = Math.max(0, Math.trunc(options.delayMs ?? 0));
    this.callerName = options.callerName ?? 'Simulated Caller';
    this.businessName = options.businessName === undefined ? null : options.businessName;
    this.clock = options.clock ?? systemClock;
  }

  async lookup(_e164: string, context: ProviderLookupContext): Promise<ProviderLookupResponse> {
    if (this.delayMs > 0) {
      await abortableSleep(this.delayMs, context.signal);
    }
    if (this.mode === 'error') {
      throw new ProviderUnavailableError('Simulated provider outage for development and testing.', this.name, {
        code: 'PROVIDER_UNAVAILABLE',
        retryable: true,
      });
    }
    if (this.mode === 'not-found') {
      return { found: false };
    }

    let caller: ProviderCaller;
    if (this.businessName) {
      caller = {
        business: {
          name: this.businessName,
          category: 'Development fixture',
        },
        country: 'IN',
        region: 'India',
      };
    } else {
      caller = { name: this.callerName };
    }

    return {
      found: true,
      caller,
      confidence: 0.6,
      dataTimestamp: this.clock().toISOString(),
      attribution: {
        source: 'Development mock provider',
        attribution: 'Synthetic development data. This is not a real caller identity.',
      },
    };
  }
}
