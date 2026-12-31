import axios, { type AxiosInstance, type AxiosResponse } from 'axios';
import { ConfigurationError, ProviderRequestRejectedError, ProviderResponseError, ProviderUnavailableError } from '../utils/errors';
import { getVersion } from '../utils/version';
import { abortableSleep, retryAsync, type RetryDecision, type RetryInfo } from '../utils/retry';
import { RequestRateLimiter } from '../utils/rate-limiter';
import { parseRetryAfterMs } from '../utils/retry-after';
import type {
  DataProvider,
  ProviderLookupContext,
  ProviderLookupResponse,
} from './provider.interface';
import { providerLookupResponseSchema } from './schema';

const PROVIDER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const HEADER_NAME_PATTERN = /^[A-Za-z0-9-]+$/;
const AUTH_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9._-]*$/;
const RESERVED_AUTH_HEADERS = new Set([
  'host',
  'content-length',
  'content-type',
  'accept',
  'connection',
  'transfer-encoding',
  'x-request-id',
  'user-agent',
]);

export interface HttpDataProviderOptions {
  name: string;
  /** Base URL of the authorized provider. The adapter calls POST {baseUrl}/lookup. */
  baseUrl: string;
  apiKey: string;
  authHeader?: string;
  /** Empty string sends the raw key. Defaults to Bearer for Authorization, raw otherwise. */
  authScheme?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  rateLimitPerMinute?: number;
  /** Injectable primitives keep retry/rate tests fast and deterministic. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

function requireInteger(value: number, name: string, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ConfigurationError(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function normalizeBaseUrl(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new ConfigurationError('Provider baseUrl must be a valid absolute URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigurationError('Provider baseUrl must use http or https.');
  }
  if (url.username || url.password) {
    throw new ConfigurationError('Provider baseUrl must not contain embedded credentials.');
  }
  if (url.search || url.hash) {
    throw new ConfigurationError('Provider baseUrl must not contain a query string or fragment.');
  }
  return baseUrl.replace(/\/+$/, '');
}

function responseHeader(response: AxiosResponse, name: string): unknown {
  const headers = response.headers as unknown as {
    get?: (headerName: string) => unknown;
    [key: string]: unknown;
  };
  if (typeof headers.get === 'function') {
    const value = headers.get(name);
    if (value !== undefined && value !== null) {
      return value;
    }
  }
  return headers[name.toLowerCase()] ?? headers[name];
}

/**
 * Adapter for an authorized HTTP caller-data provider. The wire contract is
 * intentionally small and fully configurable:
 *
 *   POST {baseUrl}/lookup
 *   { "phoneNumber": "+14155552671" }
 *
 * A 200 response must match providerLookupResponseSchema. A 404 means "no
 * caller record". 429/5xx/network failures are retried with bounded backoff;
 * 401/403 and malformed responses are never retried.
 */
export class HttpDataProvider implements DataProvider {
  readonly name: string;
  readonly simulated = false;
  readonly endpoint: string;
  private readonly http: AxiosInstance;
  private readonly defaultHeaders: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly sleep: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  private readonly random: (() => number) | undefined;
  private readonly now: () => number;
  private readonly rateLimiter: RequestRateLimiter;

  constructor(options: HttpDataProviderOptions) {
    if (!PROVIDER_NAME_PATTERN.test(options.name)) {
      throw new ConfigurationError(
        'Provider name must be 1-40 characters using lowercase letters, digits, underscores, or hyphens.',
      );
    }
    if (typeof options.apiKey !== 'string' || options.apiKey.trim().length === 0) {
      throw new ConfigurationError('A non-empty provider API key is required for the HTTP provider.');
    }
    this.name = options.name;

    const base = normalizeBaseUrl(options.baseUrl);
    this.endpoint = new URL('lookup', `${base}/`).toString();

    const authHeader = options.authHeader ?? 'Authorization';
    if (!HEADER_NAME_PATTERN.test(authHeader) || RESERVED_AUTH_HEADERS.has(authHeader.toLowerCase())) {
      throw new ConfigurationError('Provider authHeader is invalid or reserved.');
    }
    const authScheme =
      options.authScheme ?? (authHeader.toLowerCase() === 'authorization' ? 'Bearer' : '');
    if (authScheme !== '' && !AUTH_SCHEME_PATTERN.test(authScheme)) {
      throw new ConfigurationError('Provider authScheme contains invalid characters.');
    }
    const credential = authScheme ? `${authScheme} ${options.apiKey}` : options.apiKey;
    this.defaultHeaders = {
      [authHeader]: credential,
      Accept: 'application/json',
      'User-Agent': `caller-intel/${getVersion()}`,
    };

    this.timeoutMs = requireInteger(options.timeoutMs ?? 8_000, 'timeoutMs', 10, 120_000);
    this.maxRetries = requireInteger(options.maxRetries ?? 2, 'maxRetries', 0, 10);
    this.retryBaseDelayMs = requireInteger(options.retryBaseDelayMs ?? 250, 'retryBaseDelayMs', 0, 60_000);
    this.retryMaxDelayMs = requireInteger(options.retryMaxDelayMs ?? 5_000, 'retryMaxDelayMs', 0, 120_000);
    if (this.retryMaxDelayMs < this.retryBaseDelayMs) {
      throw new ConfigurationError('retryMaxDelayMs must be greater than or equal to retryBaseDelayMs.');
    }
    const rateLimitPerMinute = requireInteger(
      options.rateLimitPerMinute ?? 60,
      'rateLimitPerMinute',
      1,
      1_000_000,
    );
    this.sleep = options.sleep;
    this.random = options.random;
    this.now = options.now ?? Date.now;
    this.rateLimiter = new RequestRateLimiter({
      maxRequests: rateLimitPerMinute,
      windowMs: 60_000,
      ...(options.now ? { now: options.now } : {}),
      ...(options.sleep ? { sleep: options.sleep } : {}),
    });
    this.http = axios.create({
      timeout: this.timeoutMs,
      maxRedirects: 0,
      maxContentLength: 1024 * 1024,
      maxBodyLength: 16 * 1024,
      validateStatus: () => true,
      responseType: 'json',
    });
  }

  async lookup(e164: string, context: ProviderLookupContext): Promise<ProviderLookupResponse> {
    return retryAsync(
      async (attempt) => {
        await this.rateLimiter.acquire(context.signal);
        return this.performLookup(e164, context, attempt);
      },
      {
        maxRetries: this.maxRetries,
        baseDelayMs: this.retryBaseDelayMs,
        maxDelayMs: this.retryMaxDelayMs,
        signal: context.signal,
        ...(this.sleep ? { sleep: this.sleep } : {}),
        ...(this.random ? { random: this.random } : {}),
        shouldRetry: (error): RetryDecision => {
          if (error instanceof ProviderUnavailableError && error.retryable) {
            return {
              retry: true,
              ...(error.retryAfterSeconds !== undefined
                ? { retryAfterMs: error.retryAfterSeconds * 1_000 }
                : {}),
            };
          }
          return { retry: false };
        },
        onRetry: (_info: RetryInfo) => {
          // Intentionally silent: LookupService emits a sanitized failure event
          // if all retries are exhausted, and retries must not log phone numbers.
        },
      },
    );
  }

  private async performLookup(
    e164: string,
    context: ProviderLookupContext,
    attempt: number,
  ): Promise<ProviderLookupResponse> {
    let response: AxiosResponse<unknown>;
    try {
      response = await this.http.post(
        this.endpoint,
        { phoneNumber: e164 },
        {
          headers: {
            ...this.defaultHeaders,
            'X-Request-Id': context.requestId,
            'X-Attempt': String(attempt + 1),
          },
          ...(context.signal ? { signal: context.signal } : {}),
        },
      );
    } catch (error) {
      if (context.signal?.aborted) {
        throw new ProviderUnavailableError('Caller data provider request was cancelled.', this.name, {
          retryable: false,
        });
      }
      if (axios.isAxiosError(error)) {
        if (error.code === 'ERR_CANCELED') {
          throw new ProviderUnavailableError('Caller data provider request was cancelled.', this.name, {
            retryable: false,
          });
        }
        if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT' || /timeout/i.test(error.message)) {
          throw new ProviderUnavailableError('Caller data provider timed out.', this.name, {
            retryable: true,
          });
        }
        throw new ProviderUnavailableError('Caller data provider could not be reached.', this.name, {
          retryable: true,
        });
      }
      throw error;
    }

    const status = response.status;

    if (status >= 200 && status < 300) {
      const parsed = providerLookupResponseSchema.safeParse(response.data);
      if (!parsed.success) {
        throw new ProviderResponseError(
          'Caller data provider returned an unexpected response format.',
          this.name,
        );
      }
      return parsed.data;
    }

    if (status === 404) {
      return { found: false };
    }

    if (status === 429) {
      const retryAfterMs = parseRetryAfterMs(responseHeader(response, 'retry-after'), this.now());
      throw new ProviderUnavailableError('Caller data provider rate limit was reached.', this.name, {
        code: 'PROVIDER_RATE_LIMITED',
        retryable: true,
        ...(retryAfterMs !== undefined ? { retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1_000)) } : {}),
      });
    }

    if (status === 408 || status >= 500) {
      throw new ProviderUnavailableError('Caller data provider is temporarily unavailable.', this.name, {
        retryable: true,
      });
    }

    if (status === 401 || status === 403) {
      throw new ProviderUnavailableError(
        'Caller data provider rejected the configured credentials.',
        this.name,
        { code: 'PROVIDER_AUTH_FAILED', retryable: false },
      );
    }

    if (status >= 300 && status < 400) {
      throw new ProviderResponseError('Caller data provider returned an unexpected redirect.', this.name);
    }

    throw new ProviderRequestRejectedError('Caller data provider rejected the lookup request.', this.name);
  }
}
