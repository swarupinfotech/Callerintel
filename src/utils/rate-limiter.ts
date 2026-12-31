import { abortableSleep } from './retry';
import type { Storage } from '../database/storage.interface';
import type { Logger } from './logger';
import type { RedisCommands } from './redis';

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Epoch milliseconds when the current window resets. */
  resetAt: number;
  /** Whole seconds until reset, always at least 1. */
  retryAfterSeconds: number;
}

/** Common contract for in-memory and shared storage-backed fixed-window limiters. */
export interface RateLimiter {
  readonly limit: number;
  /**
   * Consumes `cost` units from the window for `key`. `maxOverride` lowers (or
   * raises) the ceiling for this request only, e.g. a subscription plan limit
   * that is stricter than the deployment-wide ceiling.
   */
  consume(key: string, cost?: number, maxOverride?: number): RateLimitResult | Promise<RateLimitResult>;
}

export interface StorageRateLimiterOptions {
  storage: Storage;
  windowMs: number;
  max: number;
  now?: () => number;
}

/**
 * Shared fixed-window limiter backed by the configured database. Buckets are
 * consumed atomically, so multiple API instances enforcing the same limits
 * cannot over-grant requests. Bucket keys should be hashed or pseudonymous and
 * must never contain raw phone numbers or credentials.
 */
export class StorageRateLimiter implements RateLimiter {
  private readonly storage: Storage;
  private readonly windowMs: number;
  private readonly max: number;
  private readonly now: () => number;

  constructor(options: StorageRateLimiterOptions) {
    if (!Number.isInteger(options.windowMs) || options.windowMs <= 0) {
      throw new Error('windowMs must be a positive integer.');
    }
    if (!Number.isInteger(options.max) || options.max <= 0) {
      throw new Error('max must be a positive integer.');
    }
    this.storage = options.storage;
    this.windowMs = options.windowMs;
    this.max = options.max;
    this.now = options.now ?? Date.now;
  }

  get limit(): number {
    return this.max;
  }

  async consume(key: string, cost = 1, maxOverride?: number): Promise<RateLimitResult> {
    const safeCost = Math.max(1, Math.trunc(cost));
    const max =
      maxOverride !== undefined && Number.isInteger(maxOverride) && maxOverride > 0
        ? maxOverride
        : this.max;
    const nowMs = this.now();
    const result = await this.storage.consumeRateLimit({
      bucketKey: key,
      windowMs: this.windowMs,
      max,
      cost: safeCost,
      nowMs,
    });
    return {
      allowed: result.allowed,
      limit: result.limit,
      remaining: Math.max(0, result.remaining),
      resetAt: result.resetAt,
      retryAfterSeconds: Math.max(1, Math.ceil((result.resetAt - nowMs) / 1_000)),
    };
  }
}

/**
 * Atomic fixed-window consume script. Returns { allowed, count, pttl }.
 * Rejected requests do not increment the counter, matching the storage and
 * in-memory limiters. The key embeds the fixed window start so every instance
 * agrees on the reset boundary.
 */
export const FIXED_WINDOW_CONSUME_LUA = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local cost = tonumber(ARGV[1])
local max = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
if current + cost <= max then
  local next = redis.call('INCRBY', KEYS[1], cost)
  if next == cost then
    redis.call('PEXPIRE', KEYS[1], ttl)
  end
  local pttl = redis.call('PTTL', KEYS[1])
  if pttl < 0 then pttl = ttl end
  return {1, next, pttl}
else
  local pttl = redis.call('PTTL', KEYS[1])
  if pttl < 0 then pttl = ttl end
  return {0, current, pttl}
end
`;

export interface RedisRateLimiterOptions {
  client: Pick<RedisCommands, 'eval'>;
  windowMs: number;
  max: number;
  keyPrefix?: string;
  now?: () => number;
  /** Local limiter used when Redis is unreachable or returns an unexpected reply. */
  fallback?: RateLimiter;
  logger?: Logger;
}

/**
 * Fixed-window limiter shared across API instances through Redis. If Redis
 * fails, requests fall back to the supplied local limiter (defaults to an
 * in-memory fixed-window limiter) so traffic is still bounded per instance;
 * readiness probes report the degraded Redis dependency separately.
 */
export class RedisRateLimiter implements RateLimiter {
  private readonly client: Pick<RedisCommands, 'eval'>;
  private readonly windowMs: number;
  private readonly max: number;
  private readonly keyPrefix: string;
  private readonly now: () => number;
  private readonly fallback: RateLimiter;
  private readonly logger: Logger | undefined;
  private fallbackUses = 0;
  private lastFallbackLogAt = 0;

  constructor(options: RedisRateLimiterOptions) {
    if (!Number.isInteger(options.windowMs) || options.windowMs <= 0) {
      throw new Error('windowMs must be a positive integer.');
    }
    if (!Number.isInteger(options.max) || options.max <= 0) {
      throw new Error('max must be a positive integer.');
    }
    this.client = options.client;
    this.windowMs = options.windowMs;
    this.max = options.max;
    this.keyPrefix = options.keyPrefix ?? 'callerintel';
    this.now = options.now ?? Date.now;
    this.fallback =
      options.fallback ??
      new FixedWindowRateLimiter({ windowMs: options.windowMs, max: options.max, now: this.now });
    this.logger = options.logger;
  }

  get limit(): number {
    return this.max;
  }

  /** Number of requests served by the local fallback (diagnostics/benchmarks). */
  get fallbackCount(): number {
    return this.fallbackUses;
  }

  async consume(key: string, cost = 1, maxOverride?: number): Promise<RateLimitResult> {
    const safeCost = Math.max(1, Math.trunc(cost));
    const max =
      maxOverride !== undefined && Number.isInteger(maxOverride) && maxOverride > 0
        ? maxOverride
        : this.max;
    const nowMs = this.now();
    const windowStart = Math.floor(nowMs / this.windowMs) * this.windowMs;
    const redisKey = `${this.keyPrefix}:ratelimit:${this.windowMs}:${windowStart}:${key}`;
    try {
      const raw = await this.client.eval(
        FIXED_WINDOW_CONSUME_LUA,
        1,
        redisKey,
        safeCost,
        max,
        this.windowMs,
      );
      if (!Array.isArray(raw) || raw.length < 3) {
        throw new Error('Unexpected Redis rate limit reply.');
      }
      const allowed = Number(raw[0]) === 1;
      const count = Number(raw[1]);
      const pttl = Number(raw[2]);
      if (!Number.isFinite(count) || !Number.isFinite(pttl)) {
        throw new Error('Unexpected Redis rate limit reply.');
      }
      const remaining = Math.max(0, max - Math.max(0, count));
      const ttl = pttl > 0 ? Math.min(pttl, this.windowMs) : this.windowMs;
      return {
        allowed,
        limit: max,
        remaining: allowed ? remaining : Math.max(0, Math.min(remaining, max - count)),
        resetAt: nowMs + ttl,
        retryAfterSeconds: Math.max(1, Math.ceil(ttl / 1_000)),
      };
    } catch (error) {
      this.fallbackUses += 1;
      const now = Date.now();
      if (now - this.lastFallbackLogAt >= 30_000) {
        this.lastFallbackLogAt = now;
        this.logger?.warn(
          { errorName: error instanceof Error ? error.name : typeof error },
          'ratelimit.redis_fallback',
        );
      }
      return this.fallback.consume(key, safeCost, max);
    }
  }
}

export interface FixedWindowRateLimiterOptions {
  windowMs: number;
  max: number;
  now?: () => number;
  maxTrackedKeys?: number;
}

/**
 * In-memory fixed-window limiter. Windows align to fixed boundaries, which
 * keeps memory bounded and makes reset headers predictable. For multi-instance
 * deployments, place a shared limiter at the edge or replace this component.
 */
export class FixedWindowRateLimiter implements RateLimiter {
  private readonly windowMs: number;
  private readonly max: number;
  private readonly now: () => number;
  private readonly maxTrackedKeys: number;
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();
  private lastSweepAt = 0;

  constructor(options: FixedWindowRateLimiterOptions) {
    if (!Number.isInteger(options.windowMs) || options.windowMs <= 0) {
      throw new Error('windowMs must be a positive integer.');
    }
    if (!Number.isInteger(options.max) || options.max <= 0) {
      throw new Error('max must be a positive integer.');
    }
    this.windowMs = options.windowMs;
    this.max = options.max;
    this.now = options.now ?? Date.now;
    this.maxTrackedKeys = options.maxTrackedKeys ?? 25_000;
  }

  get limit(): number {
    return this.max;
  }

  consume(key: string, cost = 1, maxOverride?: number): RateLimitResult {
    const now = this.now();
    this.maybeSweep(now);

    const windowStart = Math.floor(now / this.windowMs) * this.windowMs;
    const resetAt = windowStart + this.windowMs;
    const max =
      maxOverride !== undefined && Number.isInteger(maxOverride) && maxOverride > 0
        ? maxOverride
        : this.max;
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt };
      this.buckets.set(key, bucket);
    }

    const safeCost = Math.max(1, Math.trunc(cost));
    const allowed = bucket.count + safeCost <= max;
    if (allowed) {
      bucket.count += safeCost;
    }

    return {
      allowed,
      limit: max,
      remaining: Math.max(0, max - bucket.count),
      resetAt,
      retryAfterSeconds: Math.max(1, Math.ceil((resetAt - now) / 1_000)),
    };
  }

  reset(key?: string): void {
    if (key === undefined) {
      this.buckets.clear();
    } else {
      this.buckets.delete(key);
    }
  }

  private maybeSweep(now: number): void {
    if (now - this.lastSweepAt < this.windowMs && this.buckets.size < this.maxTrackedKeys) {
      return;
    }
    this.lastSweepAt = now;
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) {
        this.buckets.delete(key);
      }
    }
    // Hard safety valve against unbounded memory use from rotating keys.
    while (this.buckets.size > this.maxTrackedKeys) {
      const oldestKey = this.buckets.keys().next().value as string | undefined;
      if (oldestKey === undefined) {
        break;
      }
      this.buckets.delete(oldestKey);
    }
  }
}

export interface RequestRateLimiterOptions {
  maxRequests: number;
  windowMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Outbound pacing limiter. Callers wait for a slot instead of failing so that
 * a configured provider's request budget is respected. Acquisitions are
 * serialized in FIFO order through a promise chain.
 */
export class RequestRateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly timestamps: number[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(options: RequestRateLimiterOptions) {
    if (!Number.isInteger(options.maxRequests) || options.maxRequests <= 0) {
      throw new Error('maxRequests must be a positive integer.');
    }
    this.maxRequests = options.maxRequests;
    this.windowMs = options.windowMs ?? 60_000;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? abortableSleep;
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('Operation aborted.');
    }

    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previous;
    try {
      for (;;) {
        if (signal?.aborted) {
          throw signal.reason instanceof Error ? signal.reason : new Error('Operation aborted.');
        }
        const now = this.now();
        while (this.timestamps.length > 0 && (this.timestamps[0] as number) <= now - this.windowMs) {
          this.timestamps.shift();
        }
        if (this.timestamps.length < this.maxRequests) {
          this.timestamps.push(now);
          return;
        }
        const waitMs = Math.max(1, (this.timestamps[0] as number) + this.windowMs - now);
        await this.sleep(waitMs, signal);
      }
    } finally {
      release();
    }
  }
}
