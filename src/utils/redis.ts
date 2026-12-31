import Redis from 'ioredis';
import type { Logger } from './logger';

/**
 * Minimal command surface used by distributed rate limiting, shared circuit
 * state, and cleanup leases. Kept narrow so tests can supply an in-memory fake
 * without a live Redis server.
 */
export interface RedisCommands {
  eval: (script: string, numKeys: number, ...args: Array<string | number>) => Promise<unknown>;
  get(key: string): Promise<string | null>;
  /** SET with PX expiry; with `nx` true only sets when the key is absent. */
  set(key: string, value: string, ttlMs: number, nx: boolean): Promise<boolean>;
  del(key: string): Promise<number>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

export const RELEASE_LEASE_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
else
  return 0
end
`;

export interface RedisStoreOptions {
  url: string;
  logger?: Logger;
  connectTimeoutMs?: number;
}

/**
 * ioredis-backed implementation of `RedisCommands`. Connections are lazy and
 * every operation fails fast when Redis is unavailable (no offline queue) so
 * callers can fall back deterministically instead of piling up requests.
 * Connection errors are logged with a throttled, credential-free summary.
 */
export class RedisStore implements RedisCommands {
  private readonly client: Redis;
  private readonly logger: Logger | undefined;
  private lastErrorLogAt = 0;

  constructor(options: RedisStoreOptions) {
    this.logger = options.logger;
    this.client = new Redis(options.url, {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: options.connectTimeoutMs ?? 5_000,
      retryStrategy: (times: number) => Math.min(times * 250, 5_000),
    });
    this.client.on('error', (error: unknown) => {
      const now = Date.now();
      if (now - this.lastErrorLogAt >= 30_000) {
        this.lastErrorLogAt = now;
        this.logger?.warn(
          { errorName: error instanceof Error ? error.name : typeof error },
          'redis.connection_error',
        );
      }
    });
  }

  private async ensureConnected(): Promise<void> {
    const status = this.client.status;
    if (status === 'wait' || status === 'end' || status === 'close') {
      await this.client.connect();
    }
  }

  readonly eval = async (
    script: string,
    numKeys: number,
    ...args: Array<string | number>
  ): Promise<unknown> => {
    await this.ensureConnected();
    return this.client.eval(script, numKeys, ...args);
  };

  async get(key: string): Promise<string | null> {
    await this.ensureConnected();
    return this.client.get(key);
  }

  async set(key: string, value: string, ttlMs: number, nx: boolean): Promise<boolean> {
    await this.ensureConnected();
    const result = nx
      ? await this.client.set(key, value, 'PX', ttlMs, 'NX')
      : await this.client.set(key, value, 'PX', ttlMs);
    return result === 'OK';
  }

  async del(key: string): Promise<number> {
    await this.ensureConnected();
    return this.client.del(key);
  }

  async ping(): Promise<void> {
    await this.ensureConnected();
    await this.client.ping();
  }

  async acquireLease(key: string, token: string, ttlMs: number): Promise<boolean> {
    return this.set(key, token, ttlMs, true);
  }

  async releaseLease(key: string, token: string): Promise<void> {
    await this.eval(RELEASE_LEASE_LUA, 1, key, token);
  }

  async close(): Promise<void> {
    if (this.client.status === 'end') {
      return;
    }
    try {
      await this.client.quit();
    } catch {
      this.client.disconnect();
    }
  }
}

/** Shared circuit-breaker state contract. `openedAtMs` is local-clock epoch ms. */
export interface SharedCircuitStore {
  read(providerName: string): Promise<{ openedAtMs: number } | null>;
  markOpen(providerName: string, openedAtMs: number, ttlMs: number): Promise<void>;
  markClosed(providerName: string): Promise<void>;
}

/**
 * Redis-backed shared circuit state. Open circuits are stored with a TTL equal
 * to the cooldown so keys expire automatically. Half-open probe admission is
 * still per instance; only open/closed propagation is shared.
 */
export class RedisCircuitStore implements SharedCircuitStore {
  private readonly redis: RedisCommands;
  private readonly prefix: string;

  constructor(redis: RedisCommands, keyPrefix: string) {
    this.redis = redis;
    this.prefix = keyPrefix;
  }

  private key(providerName: string): string {
    return `${this.prefix}:circuit:${providerName}`;
  }

  async read(providerName: string): Promise<{ openedAtMs: number } | null> {
    const value = await this.redis.get(this.key(providerName));
    if (value === null) {
      return null;
    }
    const openedAtMs = Number(value);
    if (!Number.isSafeInteger(openedAtMs) || openedAtMs <= 0) {
      return null;
    }
    return { openedAtMs };
  }

  async markOpen(providerName: string, openedAtMs: number, ttlMs: number): Promise<void> {
    await this.redis.set(this.key(providerName), String(openedAtMs), Math.max(1, ttlMs), false);
  }

  async markClosed(providerName: string): Promise<void> {
    await this.redis.del(this.key(providerName));
  }
}
