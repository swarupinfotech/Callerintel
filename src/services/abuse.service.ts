import { systemClock, type Clock } from '../utils/clock';
import { RateLimitError } from '../utils/errors';
import type { Logger } from '../utils/logger';
import type { RateLimitStore } from '../types/config';
import type { Storage } from '../database/storage.interface';
import {
  FixedWindowRateLimiter,
  StorageRateLimiter,
  type RateLimiter,
  type RateLimitResult,
} from '../utils/rate-limiter';
import type { AuditService } from './audit.service';

export interface AbuseServiceOptions {
  storage: Storage;
  store: RateLimitStore;
  lookupsPerHour: number;
  bulkEntriesPerHour: number;
  auditService: AuditService;
  clock?: Clock;
  logger?: Logger;
}

export interface AbuseCheckContext {
  requestId?: string;
}

const HOUR_MS = 60 * 60 * 1_000;

/**
 * Hourly abuse ceilings layered above plan quotas and short-window rate
 * limits. They bound two behaviours that are otherwise expensive or
 * privacy-sensitive: single-number enumeration probing and bulk list uploads.
 * Counters live in the same shared store as the rate limiters, so all API
 * instances enforce one combined ceiling per credential.
 */
export class AbuseService {
  private readonly lookups: RateLimiter;
  private readonly bulkEntries: RateLimiter;
  private readonly auditService: AuditService;
  private readonly logger: Logger | undefined;
  private readonly clock: Clock;

  constructor(options: AbuseServiceOptions) {
    this.clock = options.clock ?? systemClock;
    const nowMs = (): number => this.clock().getTime();
    const make = (max: number): RateLimiter => {
      if (!Number.isInteger(max) || max < 1) {
        throw new Error('Abuse ceilings must be positive integers.');
      }
      return options.store === 'database'
        ? new StorageRateLimiter({
            storage: options.storage,
            windowMs: HOUR_MS,
            max,
            now: nowMs,
          })
        : new FixedWindowRateLimiter({ windowMs: HOUR_MS, max, now: nowMs });
    };
    this.lookups = make(options.lookupsPerHour);
    this.bulkEntries = make(options.bulkEntriesPerHour);
    this.auditService = options.auditService;
    this.logger = options.logger;
  }

  async consumeLookups(
    principalId: string,
    cost: number,
    context: AbuseCheckContext = {},
  ): Promise<void> {
    const result = await this.lookups.consume(`abuse:lookups:${principalId}`, cost);
    await this.enforce(result, 'lookups', principalId, cost, context);
  }

  async consumeBulkEntries(
    principalId: string,
    cost: number,
    context: AbuseCheckContext = {},
  ): Promise<void> {
    const result = await this.bulkEntries.consume(`abuse:bulk:${principalId}`, cost);
    await this.enforce(result, 'bulk_entries', principalId, cost, context);
  }

  private async enforce(
    result: RateLimitResult,
    metric: 'lookups' | 'bulk_entries',
    principalId: string,
    cost: number,
    context: AbuseCheckContext,
  ): Promise<void> {
    if (result.allowed) {
      return;
    }
    const resetAt = new Date(result.resetAt).toISOString();
    await this.auditService
      .record('abuse.limit_exceeded', principalId, context.requestId ?? null, {
        metric,
        limit: result.limit,
        resetAt,
      })
      .catch(() => undefined);
    this.logger?.warn(
      { requestId: context.requestId ?? null, principalId, metric, limit: result.limit },
      'abuse.limit_exceeded',
    );
    const message =
      metric === 'bulk_entries'
        ? 'Hourly bulk lookup protection limit exceeded for this credential.'
        : 'Hourly lookup protection limit exceeded for this credential.';
    throw new RateLimitError(
      message,
      result.retryAfterSeconds,
      {
        metric,
        limit: result.limit,
        requested: cost,
        resetAt,
      },
      'ABUSE_LIMIT_EXCEEDED',
    );
  }
}
