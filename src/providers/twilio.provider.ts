import axios, { type AxiosInstance, type AxiosResponse } from 'axios';
import { z } from 'zod';
import {
  ConfigurationError,
  ProviderRequestRejectedError,
  ProviderResponseError,
  ProviderUnavailableError,
} from '../utils/errors';
import { getVersion } from '../utils/version';
import { retryAsync, type RetryDecision, type RetryInfo } from '../utils/retry';
import { RequestRateLimiter } from '../utils/rate-limiter';
import { parseRetryAfterMs } from '../utils/retry-after';
import type {
  DataProvider,
  ProviderAttribution,
  ProviderLookupContext,
  ProviderLookupResponse,
} from './provider.interface';

/** Official documentation for the Twilio Lookup v2 Caller Name endpoint. */
export const TWILIO_LOOKUP_DOCS_URL = 'https://www.twilio.com/docs/lookup/v2-api/caller-name';
export const TWILIO_DEFAULT_BASE_URL = 'https://lookups.twilio.com';

/**
 * Fixed confidence assigned to a Caller Name match. Twilio does not return a
 * statistical confidence score for Caller Name, so this toolkit reports a
 * deliberately modest, clearly documented constant instead of inventing one.
 */
export const TWILIO_CALLER_NAME_CONFIDENCE = 0.75;

const TWILIO_API_KEY_SID_PATTERN = /^SK[0-9a-fA-F]{32}$/;
const PROVIDER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;

const TWILIO_ATTRIBUTION: ProviderAttribution = {
  source: 'Twilio Lookup v2 (Caller Name)',
  attribution:
    'Caller name data supplied by Twilio Lookup v2 Caller Name (CNAM). Coverage is limited and data may be incomplete or outdated.',
  url: TWILIO_LOOKUP_DOCS_URL,
};

const twilioCallerNameSchema = z
  .object({
    caller_name: z.string().max(500).nullable().optional(),
    caller_type: z.enum(['BUSINESS', 'CONSUMER']).nullable().optional(),
    error_code: z.number().int().nullable().optional(),
  })
  .passthrough();

const twilioLookupResponseSchema = z
  .object({
    valid: z.boolean(),
    phone_number: z.string().max(64).optional(),
    country_code: z.string().max(10).nullable().optional(),
    calling_country_code: z.string().max(10).nullable().optional(),
    caller_name: twilioCallerNameSchema.nullable().optional(),
  })
  .passthrough();

export interface TwilioLookupProviderOptions {
  name?: string;
  /** Twilio API Key SID (starts with "SK"). Used as the HTTP Basic username. */
  apiKeySid: string;
  /** Twilio API Key Secret. Used as the HTTP Basic password. Never logged. */
  apiKeySecret: string;
  /** Defaults to https://lookups.twilio.com. Override only for proxies/tests. */
  baseUrl?: string;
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
    throw new ConfigurationError('Twilio baseUrl must be a valid absolute URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigurationError('Twilio baseUrl must use http or https.');
  }
  if (url.username || url.password) {
    throw new ConfigurationError('Twilio baseUrl must not contain embedded credentials.');
  }
  if (url.search || url.hash) {
    throw new ConfigurationError('Twilio baseUrl must not contain a query string or fragment.');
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
 * Adapter for the documented, authorized Twilio Lookup v2 Caller Name API:
 *
 *   GET {baseUrl}/v2/PhoneNumbers/{URL-encoded E.164}?Fields=caller_name
 *   Authorization: Basic base64(API_KEY_SID:API_KEY_SECRET)
 *
 * Twilio returns the caller name (CNAM) when one is available. A response with
 * valid=false, caller_name=null, a non-null error_code, or a blank name maps to
 * { found: false }; no name is ever synthesized. Caller Name coverage is
 * limited (primarily US numbers) and its availability depends on Twilio's
 * licensed data sources. Failed lookups are surfaced as typed provider errors
 * and 429/5xx/network failures are retried with bounded backoff.
 */
export class TwilioLookupProvider implements DataProvider {
  readonly name: string;
  readonly simulated = false;
  private readonly http: AxiosInstance;
  private readonly authorization: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly sleep: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  private readonly random: (() => number) | undefined;
  private readonly now: () => number;
  private readonly rateLimiter: RequestRateLimiter;

  constructor(options: TwilioLookupProviderOptions) {
    const name = options.name ?? 'twilio';
    if (!PROVIDER_NAME_PATTERN.test(name)) {
      throw new ConfigurationError(
        'Provider name must be 1-40 characters using lowercase letters, digits, underscores, or hyphens.',
      );
    }
    if (typeof options.apiKeySid !== 'string' || !TWILIO_API_KEY_SID_PATTERN.test(options.apiKeySid.trim())) {
      throw new ConfigurationError(
        'Twilio API key SID must start with "SK" followed by 32 hex characters.',
      );
    }
    if (
      typeof options.apiKeySecret !== 'string' ||
      options.apiKeySecret.trim().length === 0 ||
      /[\r\n]/.test(options.apiKeySecret)
    ) {
      throw new ConfigurationError('A non-empty Twilio API key secret is required.');
    }
    this.name = name;
    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? TWILIO_DEFAULT_BASE_URL);
    this.authorization = `Basic ${Buffer.from(
      `${options.apiKeySid.trim()}:${options.apiKeySecret}`,
      'utf8',
    ).toString('base64')}`;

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

  /** Builds the documented lookup URL for an E.164 number. */
  lookupUrl(e164: string): string {
    const url = new URL(`v2/PhoneNumbers/${encodeURIComponent(e164)}`, `${this.baseUrl}/`);
    url.searchParams.set('Fields', 'caller_name');
    return url.toString();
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
          // Never log request URLs or credentials during retries.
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
      response = await this.http.get(this.lookupUrl(e164), {
        headers: {
          Authorization: this.authorization,
          Accept: 'application/json',
          'User-Agent': `caller-intel/${getVersion()}`,
        },
        ...(context.signal ? { signal: context.signal } : {}),
      });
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
      const parsed = twilioLookupResponseSchema.safeParse(response.data);
      if (!parsed.success) {
        throw new ProviderResponseError(
          'Twilio Lookup returned an unexpected response format.',
          this.name,
        );
      }
      return this.mapResponse(parsed.data);
    }

    if (status === 429) {
      const retryAfterMs = parseRetryAfterMs(responseHeader(response, 'retry-after'), this.now());
      throw new ProviderUnavailableError('Twilio Lookup rate limit was reached.', this.name, {
        code: 'PROVIDER_RATE_LIMITED',
        retryable: true,
        ...(retryAfterMs !== undefined
          ? { retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1_000)) }
          : {}),
      });
    }

    if (status === 408 || status >= 500) {
      throw new ProviderUnavailableError('Twilio Lookup is temporarily unavailable.', this.name, {
        retryable: true,
      });
    }

    if (status === 401 || status === 403) {
      throw new ProviderUnavailableError(
        'Twilio Lookup rejected the configured credentials.',
        this.name,
        { code: 'PROVIDER_AUTH_FAILED', retryable: false },
      );
    }

    if (status >= 300 && status < 400) {
      throw new ProviderResponseError('Twilio Lookup returned an unexpected redirect.', this.name);
    }

    // 400/404 and other 4xx responses are reported as rejected requests rather
    // than "not found" so misconfiguration or unsupported input is not hidden.
    throw new ProviderRequestRejectedError(
      'Twilio Lookup rejected the lookup request. Verify the number and Twilio configuration.',
      this.name,
    );
  }

  private mapResponse(data: z.infer<typeof twilioLookupResponseSchema>): ProviderLookupResponse {
    if (!data.valid) {
      return { found: false, attribution: { ...TWILIO_ATTRIBUTION } };
    }
    const info = data.caller_name;
    const callerName = info?.caller_name?.trim();
    if (
      !info ||
      !callerName ||
      (info.error_code !== null && info.error_code !== undefined)
    ) {
      return { found: false, attribution: { ...TWILIO_ATTRIBUTION } };
    }

    const country = data.country_code?.trim().toUpperCase() || null;
    const location = country ? { country } : {};
    if (info.caller_type === 'BUSINESS') {
      return {
        found: true,
        caller: {
          business: { name: callerName },
          ...location,
        },
        confidence: TWILIO_CALLER_NAME_CONFIDENCE,
        attribution: { ...TWILIO_ATTRIBUTION },
      };
    }
    return {
      found: true,
      caller: {
        name: callerName,
        ...location,
      },
      confidence: TWILIO_CALLER_NAME_CONFIDENCE,
      attribution: { ...TWILIO_ATTRIBUTION },
    };
  }
}
