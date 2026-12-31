import axios, { type AxiosInstance, type AxiosResponse } from 'axios';
import { z } from 'zod';
import {
  AuthProviderResponseError,
  AuthProviderUnavailableError,
  ConfigurationError,
} from '../utils/errors';
import { getVersion } from '../utils/version';
import { parseRetryAfterMs } from '../utils/retry-after';
import { isIsoTimestamp } from '../providers/schema';
import type {
  OtpAuthProvider,
  OtpSendRequest,
  OtpSendResult,
  OtpVerifyRequest,
  OtpVerifyResult,
} from './auth-provider.interface';

export interface HttpOtpAuthProviderOptions {
  name?: string;
  baseUrl: string;
  apiKey: string;
  authHeader?: string;
  /** Empty string sends the raw key. Defaults to Bearer for Authorization. */
  authScheme?: string;
  timeoutMs?: number;
  sendPath?: string;
  verifyPath?: string;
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

const sendResponseSchema = z.object({
  challengeId: z
    .string()
    .regex(/^[A-Za-z0-9._:~-]{1,256}$/, 'Provider returned an invalid challengeId.'),
  expiresAt: z
    .string()
    .refine(isIsoTimestamp, 'Provider returned an invalid expiresAt timestamp.')
    .nullable()
    .optional(),
});

const verifyResponseSchema = z.object({
  verified: z.boolean(),
});

function normalizeBaseUrl(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new ConfigurationError('Authentication provider baseUrl must be a valid absolute URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigurationError('Authentication provider baseUrl must use http or https.');
  }
  if (url.username || url.password) {
    throw new ConfigurationError('Authentication provider baseUrl must not contain embedded credentials.');
  }
  if (url.search || url.hash) {
    throw new ConfigurationError('Authentication provider baseUrl must not contain a query string or fragment.');
  }
  return `${baseUrl.replace(/\/+$/, '')}/`;
}

function validatePath(path: string, name: string): string {
  if (!PATH_PATTERN.test(path) || path.includes('..') || path.includes('//')) {
    throw new ConfigurationError(`${name} must be a simple absolute path such as /otp/send.`);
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
 * Adapter for an authorized OTP authentication provider over HTTP.
 *
 *   POST {baseUrl}{sendPath}    { channel, destination, purpose: "login" }
 *     -> 200 { challengeId, expiresAt? }
 *   POST {baseUrl}{verifyPath}  { challengeId, destination, code, purpose: "login" }
 *     -> 200 { verified: boolean }
 *
 * Invalid OTP and expired challenges must be reported as 200 { verified: false }.
 * 404/410 on verify are also treated as a failed verification.
 */
export class HttpOtpAuthProvider implements OtpAuthProvider {
  readonly name: string;
  readonly kind = 'http' as const;
  private readonly http: AxiosInstance;
  private readonly headers: Record<string, string>;
  private readonly sendUrl: string;
  private readonly verifyUrl: string;
  private readonly now: () => number;

  constructor(options: HttpOtpAuthProviderOptions) {
    this.name = options.name ?? 'http-otp';
    if (typeof options.apiKey !== 'string' || options.apiKey.trim().length === 0) {
      throw new ConfigurationError('A non-empty authentication provider API key is required.');
    }
    const base = normalizeBaseUrl(options.baseUrl);
    const sendPath = validatePath(options.sendPath ?? '/otp/send', 'sendPath');
    const verifyPath = validatePath(options.verifyPath ?? '/otp/verify', 'verifyPath');
    try {
      this.sendUrl = new URL(sendPath.slice(1), base).toString();
      this.verifyUrl = new URL(verifyPath.slice(1), base).toString();
    } catch {
      throw new ConfigurationError('Authentication provider paths could not be resolved against baseUrl.');
    }

    const authHeader = options.authHeader ?? 'Authorization';
    if (!HEADER_NAME_PATTERN.test(authHeader) || RESERVED_HEADERS.has(authHeader.toLowerCase())) {
      throw new ConfigurationError('Authentication provider authHeader is invalid or reserved.');
    }
    const authScheme =
      options.authScheme ?? (authHeader.toLowerCase() === 'authorization' ? 'Bearer' : '');
    if (authScheme !== '' && !AUTH_SCHEME_PATTERN.test(authScheme)) {
      throw new ConfigurationError('Authentication provider authScheme contains invalid characters.');
    }
    const credential = authScheme ? `${authScheme} ${options.apiKey}` : options.apiKey;
    this.headers = {
      [authHeader]: credential,
      Accept: 'application/json',
      'User-Agent': `caller-intel/${getVersion()}`,
    };

    const timeoutMs = options.timeoutMs ?? 8_000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 120_000) {
      throw new ConfigurationError('Authentication provider timeoutMs must be an integer between 10 and 120000.');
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

  async sendOtp(input: OtpSendRequest): Promise<OtpSendResult> {
    const response = await this.post(this.sendUrl, {
      channel: input.channel,
      destination: input.destination,
      purpose: 'login',
    });
    if (response.status < 200 || response.status >= 300) {
      throw this.mapFailure(response, 'send');
    }
    const parsed = sendResponseSchema.safeParse(response.data);
    if (!parsed.success) {
      throw new AuthProviderResponseError();
    }
    const result: OtpSendResult = { challengeId: parsed.data.challengeId };
    if (parsed.data.expiresAt) {
      result.expiresAt = new Date(parsed.data.expiresAt).toISOString();
    }
    return result;
  }

  async verifyOtp(input: OtpVerifyRequest): Promise<OtpVerifyResult> {
    const response = await this.post(this.verifyUrl, {
      challengeId: input.challengeId,
      destination: input.destination,
      code: input.code,
      purpose: 'login',
    });
    if (response.status === 404 || response.status === 410) {
      return { verified: false };
    }
    if (response.status < 200 || response.status >= 300) {
      throw this.mapFailure(response, 'verify');
    }
    const parsed = verifyResponseSchema.safeParse(response.data);
    if (!parsed.success) {
      throw new AuthProviderResponseError();
    }
    return { verified: parsed.data.verified };
  }

  private async post(url: string, body: Record<string, unknown>): Promise<AxiosResponse<unknown>> {
    try {
      return await this.http.post(url, body, { headers: this.headers });
    } catch (error) {
      if (axios.isAxiosError(error)) {
        throw new AuthProviderUnavailableError('The authentication provider could not be reached.');
      }
      throw error;
    }
  }

  private mapFailure(
    response: AxiosResponse<unknown>,
    operation: 'send' | 'verify',
  ): AuthProviderUnavailableError | AuthProviderResponseError {
    const status = response.status;
    if (status === 401 || status === 403) {
      return new AuthProviderUnavailableError(
        'The authentication provider rejected the configured credentials.',
        { code: 'AUTH_PROVIDER_AUTH_FAILED' },
      );
    }
    if (status === 408 || status === 429 || status >= 500) {
      const retryAfterMs = parseRetryAfterMs(responseHeader(response, 'retry-after'), this.now());
      const options: { code?: string; retryAfterSeconds?: number } = {};
      if (status === 429) {
        options.code = 'AUTH_PROVIDER_RATE_LIMITED';
      }
      if (retryAfterMs !== undefined) {
        options.retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1_000));
      }
      return new AuthProviderUnavailableError(
        `The authentication provider is temporarily unavailable during OTP ${operation}.`,
        options,
      );
    }
    if (status >= 300 && status < 400) {
      return new AuthProviderResponseError('The authentication provider returned an unexpected redirect.');
    }
    return new AuthProviderResponseError(
      `The authentication provider rejected the OTP ${operation} request.`,
    );
  }
}
