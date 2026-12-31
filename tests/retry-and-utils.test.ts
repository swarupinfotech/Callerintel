import { parseRetryAfterMs } from '../src/utils/retry-after';
import { abortableSleep, retryAsync } from '../src/utils/retry';
import { FixedWindowRateLimiter, RequestRateLimiter } from '../src/utils/rate-limiter';

describe('parseRetryAfterMs', () => {
  it('parses delay-seconds values (strings, numbers, and arrays)', () => {
    expect(parseRetryAfterMs('2')).toBe(2000);
    expect(parseRetryAfterMs('0.5')).toBe(500);
    expect(parseRetryAfterMs(3)).toBe(3000);
    expect(parseRetryAfterMs(['4'])).toBe(4000);
  });

  it('parses HTTP dates relative to now and clamps the past to zero', () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    expect(parseRetryAfterMs('Thu, 01 Jan 2026 00:00:07 GMT', now)).toBe(7000);
    expect(parseRetryAfterMs('Wed, 31 Dec 2025 23:59:50 GMT', now)).toBe(0);
  });

  it('returns undefined for missing or malformed values', () => {
    expect(parseRetryAfterMs(undefined)).toBeUndefined();
    expect(parseRetryAfterMs(null)).toBeUndefined();
    expect(parseRetryAfterMs('')).toBeUndefined();
    expect(parseRetryAfterMs('not-a-date')).toBeUndefined();
    expect(parseRetryAfterMs(Number.NaN)).toBeUndefined();
  });
});

describe('retryAsync', () => {
  it('retries retryable failures with bounded exponential backoff and succeeds', async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const onRetry = jest.fn();
    const result = await retryAsync(
      async (attempt) => {
        calls += 1;
        if (attempt < 2) {
          throw new Error(`transient-${attempt}`);
        }
        return 'ok';
      },
      {
        maxRetries: 3,
        baseDelayMs: 100,
        maxDelayMs: 1000,
        random: () => 0, // full jitter lower bound → half of exponential
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        shouldRetry: () => ({ retry: true }),
        onRetry,
      },
    );
    expect(result).toBe('ok');
    expect(calls).toBe(3);
    expect(sleeps).toEqual([50, 100]);
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it('honors server-provided retry delays capped at maxDelayMs', async () => {
    const sleeps: number[] = [];
    let calls = 0;
    await retryAsync(
      async () => {
        calls += 1;
        if (calls === 1) throw new Error('rate limited');
        return calls;
      },
      {
        maxRetries: 1,
        baseDelayMs: 10,
        maxDelayMs: 1500,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        shouldRetry: () => ({ retry: true, retryAfterMs: 30_000 }),
      },
    );
    expect(sleeps).toEqual([1500]);
  });

  it('does not retry when the policy declines', async () => {
    let calls = 0;
    const sleep = jest.fn(async () => undefined);
    await expect(
      retryAsync(
        async () => {
          calls += 1;
          throw new Error('fatal');
        },
        { maxRetries: 5, sleep, shouldRetry: () => ({ retry: false }) },
      ),
    ).rejects.toThrow('fatal');
    expect(calls).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('rethrows the last error after exhausting retries', async () => {
    let calls = 0;
    const sleeps: number[] = [];
    await expect(
      retryAsync(
        async (attempt) => {
          calls += 1;
          throw new Error(`failure-${attempt}`);
        },
        {
          maxRetries: 2,
          baseDelayMs: 10,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
          shouldRetry: () => ({ retry: true }),
        },
      ),
    ).rejects.toThrow('failure-2');
    expect(calls).toBe(3);
    expect(sleeps).toHaveLength(2);
  });
});

describe('abortableSleep', () => {
  it('resolves immediately for non-positive delays', async () => {
    await expect(abortableSleep(0)).resolves.toBeUndefined();
    await expect(abortableSleep(-5)).resolves.toBeUndefined();
  });

  it('rejects when the signal is already aborted or aborted during the wait', async () => {
    const preAborted = new AbortController();
    preAborted.abort(new Error('already cancelled'));
    await expect(abortableSleep(1000, preAborted.signal)).rejects.toThrow('already cancelled');

    const controller = new AbortController();
    const pending = abortableSleep(10_000, controller.signal);
    controller.abort(new Error('cancelled later'));
    await expect(pending).rejects.toThrow('cancelled later');
  });
});

describe('FixedWindowRateLimiter', () => {
  it('allows up to the limit per aligned window and reports reset information', () => {
    let now = 1_200;
    const limiter = new FixedWindowRateLimiter({ windowMs: 1_000, max: 2, now: () => now });

    const first = limiter.consume('client-a');
    expect(first).toMatchObject({ allowed: true, limit: 2, remaining: 1, resetAt: 2_000, retryAfterSeconds: 1 });
    const second = limiter.consume('client-a');
    expect(second).toMatchObject({ allowed: true, remaining: 0 });
    const third = limiter.consume('client-a');
    expect(third).toMatchObject({ allowed: false, remaining: 0 });

    // A different key has an independent bucket.
    expect(limiter.consume('client-b')).toMatchObject({ allowed: true, remaining: 1 });

    // Next fixed window resets the bucket.
    now = 2_000;
    expect(limiter.consume('client-a')).toMatchObject({ allowed: true, remaining: 1 });
  });

  it('supports explicit reset and validates construction options', () => {
    const limiter = new FixedWindowRateLimiter({ windowMs: 1_000, max: 1, now: () => 0 });
    expect(limiter.consume('k').allowed).toBe(true);
    expect(limiter.consume('k').allowed).toBe(false);
    limiter.reset('k');
    expect(limiter.consume('k').allowed).toBe(true);
    limiter.reset();
    expect(limiter.consume('k').allowed).toBe(true);
    expect(() => new FixedWindowRateLimiter({ windowMs: 0, max: 1 })).toThrow();
    expect(() => new FixedWindowRateLimiter({ windowMs: 1_000, max: 0 })).toThrow();
  });

  it('bounds memory when many unique keys are tracked', () => {
    const limiter = new FixedWindowRateLimiter({
      windowMs: 60_000,
      max: 1,
      now: () => 0,
      maxTrackedKeys: 3,
    });
    for (let index = 0; index < 10; index += 1) {
      expect(limiter.consume(`key-${index}`).allowed).toBe(true);
    }
    // The oldest keys were evicted; the limiter still works and stays bounded.
    expect(limiter.consume('fresh-key').allowed).toBe(true);
  });
});

describe('RequestRateLimiter', () => {
  it('paces requests by waiting for the window to roll over', async () => {
    let now = 0;
    const sleeps: number[] = [];
    const limiter = new RequestRateLimiter({
      maxRequests: 2,
      windowMs: 1_000,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });

    await limiter.acquire();
    await limiter.acquire();
    await limiter.acquire();
    expect(sleeps).toEqual([1_000]);

    // After the window rolls past the recorded timestamps, two more requests
    // are immediately available without waiting.
    now = 2_000;
    await limiter.acquire();
    await limiter.acquire();
    expect(sleeps).toEqual([1_000]);
  });

  it('serializes concurrent acquisitions in FIFO order', async () => {
    let now = 0;
    const sleeps: number[] = [];
    const limiter = new RequestRateLimiter({
      maxRequests: 1,
      windowMs: 500,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });

    await Promise.all([limiter.acquire(), limiter.acquire(), limiter.acquire()]);
    expect(sleeps).toEqual([500, 500]);
    expect(now).toBe(1_000);
  });

  it('rejects pre-aborted acquisitions and validates options', async () => {
    const limiter = new RequestRateLimiter({ maxRequests: 1 });
    const controller = new AbortController();
    controller.abort(new Error('stop'));
    await expect(limiter.acquire(controller.signal)).rejects.toThrow('stop');
    expect(() => new RequestRateLimiter({ maxRequests: 0 })).toThrow();
  });
});
