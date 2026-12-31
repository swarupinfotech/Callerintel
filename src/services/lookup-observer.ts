import { addDays, systemClock, type Clock } from '../utils/clock';
import type { HashingService } from '../utils/hashing';
import { maskPhone } from '../utils/hashing';
import type { Logger } from '../utils/logger';
import type { Storage } from '../database/storage.interface';
import type { LookupObservation, LookupObserver } from '../types/caller';
import { serializeError } from './audit.service';

/**
 * Persists minimal lookup metadata: a keyed phone hash, a masked display
 * value, lookup status, provider, confidence, and ownership. Raw phone numbers
 * and caller identities are never written to history.
 */
export class DatabaseLookupObserver implements LookupObserver {
  private readonly storage: Storage;
  private readonly hasher: HashingService;
  private readonly retentionDays: number;
  private readonly clock: Clock;
  private readonly logger: Logger | undefined;

  constructor(options: {
    storage: Storage;
    hasher: HashingService;
    retentionDays: number;
    clock?: Clock;
    logger?: Logger;
  }) {
    if (!Number.isInteger(options.retentionDays) || options.retentionDays < 1) {
      throw new Error('Lookup history retentionDays must be a positive integer.');
    }
    this.storage = options.storage;
    this.hasher = options.hasher;
    this.retentionDays = options.retentionDays;
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger;
  }

  async onLookup(observation: LookupObservation): Promise<void> {
    const now = this.clock();
    try {
      await this.storage.insertLookupHistory({
        numberHash: this.hasher.hash(observation.phoneE164),
        numberMasked: maskPhone(observation.phoneE164),
        status: observation.status,
        provider: observation.provider,
        confidence: observation.confidence,
        principalId: observation.principalId,
        batchId: observation.batchId,
        requestId: observation.requestId,
        createdAt: now.toISOString(),
        expiresAt: addDays(now, this.retentionDays).toISOString(),
      });
    } catch (error) {
      // History persistence must not include raw numbers in logs.
      this.logger?.error(
        {
          err: serializeError(error),
          requestId: observation.requestId,
          provider: observation.provider,
          status: observation.status,
        },
        'lookup_history.write_failed',
      );
    }
  }
}
