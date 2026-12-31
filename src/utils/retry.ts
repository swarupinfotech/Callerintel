export interface RetryDecision {
  retry: boolean;
  /** Optional server-provided delay in milliseconds (for example Retry-After). */
  retryAfterMs?: number;
}

export interface RetryInfo {
  attempt: number;
  delayMs: number;
  error: unknown;
}

export interface RetryOptions {
  maxRetries: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  signal?: AbortSignal;
  shouldRetry: (error: unknown, attempt: number) => RetryDecision;
  onRetry?: (info: RetryInfo) => void;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Operation aborted.'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Operation aborted.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Executes an async operation with bounded retries. The caller decides which
 * failures are retryable. Server-provided retry delays are honored but capped
 * at maxDelayMs; otherwise exponential backoff with full jitter is used.
 */
export async function retryAsync<T>(operation: (attempt: number) => Promise<T>, options: RetryOptions): Promise<T> {
  const maxRetries = Math.max(0, Math.trunc(options.maxRetries));
  const baseDelayMs = options.baseDelayMs ?? 250;
  const maxDelayMs = options.maxDelayMs ?? 5_000;
  const sleep = options.sleep ?? abortableSleep;
  const random = options.random ?? Math.random;

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (attempt >= maxRetries) {
        throw error;
      }
      const decision = options.shouldRetry(error, attempt);
      if (!decision.retry) {
        throw error;
      }

      const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      const jittered = Math.max(0, Math.round(exponential * (0.5 + 0.5 * random())));
      const delayMs =
        decision.retryAfterMs !== undefined ? Math.min(maxDelayMs, Math.max(0, decision.retryAfterMs)) : jittered;

      options.onRetry?.({ attempt, delayMs, error });
      await sleep(delayMs, options.signal);
    }
  }

  throw lastError;
}
