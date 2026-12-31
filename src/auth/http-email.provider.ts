import axios, { type AxiosInstance, type AxiosResponse } from 'axios';
import { ConfigurationError, EmailProviderUnavailableError } from '../utils/errors';
import { getVersion } from '../utils/version';
import { parseRetryAfterMs } from '../utils/retry-after';
import type { EmailProvider, EmailSendRequest } from './email-provider.interface';

export interface HttpEmailProviderOptions {
  name?: string;
  baseUrl: string;
  apiKey: string;
  authHeader?: string;
  /** Empty string sends the raw key. Defaults to Bearer for Authorization. */
  authScheme?: string;
  timeoutMs?: number;
  sendPath?: string;
  now?: () => number;
}

const HEADER_NAME_PATTERN = /^[A-Za-z0-9-]+$/;
const AUTH_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9._-]*$/;
const RESERVED_HEADERS = new Set([
  'host',
  'content-length',
  'content-type',
  'accept',
  'connection',
  'transfer-encoding',
  'user-agent',
  'x-request-id',
]);
const PATH_PATTERN = /^\/[A-Za-z0-9._~\-/]*$/;

function normalizeBaseUrl(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new ConfigurationError('Email provider baseUrl must be a valid absolute URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigurationError('Email provider baseUrl must use http or https.');
  }
  if (url.username || url.password) {
    throw new ConfigurationError('Email provider baseUrl must not contain embedded credentials.');
  }
  if (url.search || url.hash) {
    throw new ConfigurationError('Email provider baseUrl must not contain a query string or fragment.');
  }
  return `${baseUrl.replace(/\/+$/, '')}/`;
}

function validatePath(path: string, name: string): string {
  if (!PATH_PATTERN.test(path) || path.includes('..') || path.includes('//')) {
    throw new ConfigurationError(`${name} must be a simple absolute path such as /emails/send.`);
  }
  return path;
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
 * Adapter for an authorized transactional-email provider over HTTP.
 *
 *   POST {baseUrl}{sendPath}
 *     { to, template, token, expiresAt }
 *     -> any 2xx response means the provider accepted the message.
 *
 * The provider is responsible for composing the message and embedding the
 * token in the appropriate link. Raw tokens are never logged by this adapter.
 */
export class HttpEmailProvider implements EmailProvider {
  readonly name: string;
  readonly kind = 'http' as const;
  private readonly http: AxiosInstance;
  private readonly headers: Record<string, string>;
  private readonly sendUrl: string;
  private readonly now: () => number;

  constructor(options: HttpEmailProviderOptions) {
    this.name = options.name ?? 'http-email';
    if (typeof options.apiKey !== 'string' || options.apiKey.trim().length === 0) {
      throw new ConfigurationError('A non-empty email provider API key is required.');
    }
    const base = normalizeBaseUrl(options.baseUrl);
    const sendPath = validatePath(options.sendPath ?? '/emails/send', 'sendPath');
    try {
      this.sendUrl = new URL(sendPath.slice(1), base).toString();
    } catch {
      throw new ConfigurationError('Email provider path could not be resolved against baseUrl.');
    }

    const authHeader = options.authHeader ?? 'Authorization';
    if (!HEADER_NAME_PATTERN.test(authHeader) || RESERVED_HEADERS.has(authHeader.toLowerCase())) {
      throw new ConfigurationError('Email provider authHeader is invalid or reserved.');
    }
    const authScheme =
      options.authScheme ?? (authHeader.toLowerCase() === 'authorization' ? 'Bearer' : '');
    if (authScheme !== '' && !AUTH_SCHEME_PATTERN.test(authScheme)) {
      throw new ConfigurationError('Email provider authScheme contains invalid characters.');
    }
    const credential = authScheme ? `${authScheme} ${options.apiKey}` : options.apiKey;
    this.headers = {
      [authHeader]: credential,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': `caller-intel/${getVersion()}`,
    };

    const timeoutMs = options.timeoutMs ?? 8_000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 120_000) {
      throw new ConfigurationError('Email provider timeoutMs must be an integer between 10 and 120000.');
    }
    this.now = options.now ?? Date.now;
    this.http = axios.create({
      timeout: timeoutMs,
      maxRedirects: 0,
      maxContentLength: 256 * 1024,
      maxBodyLength: 16 * 1024,
      validateStatus: () => true,
      responseType: 'json',
    });
  }

  async sendEmail(input: EmailSendRequest): Promise<void> {
    let response: AxiosResponse<unknown>;
    try {
      response = await this.http.post(
        this.sendUrl,
        {
          to: input.to,
          template: input.template,
          token: input.token,
          expiresAt: input.expiresAt,
        },
        { headers: this.headers },
      );
    } catch (error) {
      if (axios.isAxiosError(error)) {
        throw new EmailProviderUnavailableError('The email provider could not be reached.');
      }
      throw error;
    }
    if (response.status >= 200 && response.status < 300) {
      return;
    }
    const status = response.status;
    if (status === 401 || status === 403) {
      throw new EmailProviderUnavailableError(
        'The email provider rejected the configured credentials.',
        'EMAIL_PROVIDER_AUTH_FAILED',
      );
    }
    if (status === 408 || status === 429 || status >= 500) {
      const retryAfterMs = parseRetryAfterMs(responseHeader(response, 'retry-after'), this.now());
      throw new EmailProviderUnavailableError(
        'The email provider is temporarily unavailable.',
        status === 429 ? 'EMAIL_PROVIDER_RATE_LIMITED' : 'EMAIL_PROVIDER_UNAVAILABLE',
        retryAfterMs !== undefined ? Math.max(1, Math.ceil(retryAfterMs / 1_000)) : undefined,
      );
    }
    if (status >= 300 && status < 400) {
      throw new EmailProviderUnavailableError(
        'The email provider returned an unexpected redirect.',
        'EMAIL_PROVIDER_BAD_RESPONSE',
      );
    }
    throw new EmailProviderUnavailableError(
      'The email provider rejected the message.',
      'EMAIL_PROVIDER_REQUEST_REJECTED',
    );
  }
}
