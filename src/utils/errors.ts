/**
 * Central error hierarchy. Every error that is safe to return to an API caller
 * is represented by an AppError subclass. Unknown errors are converted to a
 * generic internal error by the HTTP layer so implementation details never leak.
 */

export interface ValidationIssue {
  path: string;
  message: string;
}

export type ErrorDetails = Record<string, unknown> | ValidationIssue[];

export interface AppErrorOptions {
  code: string;
  statusCode: number;
  details?: ErrorDetails;
  retryAfterSeconds?: number;
}

export class AppError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: ErrorDetails;
  readonly retryAfterSeconds?: number;

  constructor(message: string, options: AppErrorOptions) {
    super(message);
    this.name = new.target.name;
    this.code = options.code;
    this.statusCode = options.statusCode;
    if (options.details !== undefined) {
      this.details = options.details;
    }
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = Math.max(1, Math.ceil(options.retryAfterSeconds));
    }
    Error.captureStackTrace?.(this, new.target);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

export class ValidationError extends AppError {
  constructor(message = 'The request could not be validated.', details?: ErrorDetails) {
    super(message, { code: 'VALIDATION_ERROR', statusCode: 400, details });
  }
}

export class AuthenticationError extends AppError {
  constructor(message: string, code = 'AUTHENTICATION_REQUIRED') {
    super(message, { code, statusCode: 401 });
  }
}

export class AuthorizationError extends AppError {
  constructor(message: string, details?: ErrorDetails) {
    super(message, { code: 'INSUFFICIENT_SCOPE', statusCode: 403, details });
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'The requested resource was not found.') {
    super(message, { code: 'NOT_FOUND', statusCode: 404 });
  }
}

export class ConflictError extends AppError {
  constructor(message: string, code = 'CONFLICT') {
    super(message, { code, statusCode: 409 });
  }
}

export class RateLimitError extends AppError {
  constructor(
    message: string,
    retryAfterSeconds: number,
    details?: ErrorDetails,
    code = 'RATE_LIMITED',
  ) {
    super(message, {
      code,
      statusCode: 429,
      retryAfterSeconds,
      details,
    });
  }
}

export class QuotaExceededError extends AppError {
  constructor(
    message: string,
    retryAfterSeconds: number,
    details?: ErrorDetails,
    code = 'DAILY_QUOTA_EXCEEDED',
  ) {
    super(message, {
      code,
      statusCode: 429,
      retryAfterSeconds,
      details,
    });
  }
}

/** Configuration errors are readable by operators but never include secret values. */
export class ConfigurationError extends AppError {
  constructor(message: string, details?: ErrorDetails) {
    super(message, { code: 'CONFIGURATION_ERROR', statusCode: 500, details });
  }
}

export class InternalError extends AppError {
  constructor(message = 'An unexpected internal error occurred.') {
    super(message, { code: 'INTERNAL_ERROR', statusCode: 500 });
  }
}

/** 503 for dependencies that are deliberately not configured or temporarily down. */
export class ServiceUnavailableError extends AppError {
  constructor(message: string, code = 'SERVICE_UNAVAILABLE', retryAfterSeconds?: number) {
    super(message, {
      code,
      statusCode: 503,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    });
  }
}

export class EmailProviderUnavailableError extends ServiceUnavailableError {
  constructor(
    message = 'The email delivery provider is temporarily unavailable.',
    code = 'EMAIL_PROVIDER_UNAVAILABLE',
    retryAfterSeconds?: number,
  ) {
    super(message, code, retryAfterSeconds);
  }
}

/** A single-use account token (email verification or password reset) was invalid, used, or expired. */
export class InvalidTokenError extends AppError {
  constructor(
    message = 'This link is invalid or has expired. Request a new one.',
    code = 'INVALID_TOKEN',
  ) {
    super(message, { code, statusCode: 400 });
  }
}

export class EmailNotVerifiedError extends AppError {
  constructor(message = 'Verify your email address before signing in.') {
    super(message, { code: 'EMAIL_NOT_VERIFIED', statusCode: 403 });
  }
}

export class ProviderUnavailableError extends AppError {
  readonly provider: string;
  readonly retryable: boolean;

  constructor(
    message: string,
    provider: string,
    options: {
      code?: string;
      retryable?: boolean;
      retryAfterSeconds?: number;
    } = {},
  ) {
    super(message, {
      code: options.code ?? 'PROVIDER_UNAVAILABLE',
      statusCode: 503,
      retryAfterSeconds: options.retryAfterSeconds,
    });
    this.provider = provider;
    this.retryable = options.retryable ?? true;
  }
}

export class ProviderResponseError extends AppError {
  readonly provider: string;

  constructor(message: string, provider: string) {
    super(message, { code: 'PROVIDER_BAD_RESPONSE', statusCode: 502 });
    this.provider = provider;
  }
}

export class ProviderRequestRejectedError extends AppError {
  readonly provider: string;

  constructor(message: string, provider: string) {
    super(message, { code: 'PROVIDER_REQUEST_REJECTED', statusCode: 502 });
    this.provider = provider;
  }
}

export class AuthProviderUnavailableError extends AppError {
  constructor(
    message = 'The authentication provider is temporarily unavailable.',
    options: { code?: string; retryAfterSeconds?: number } = {},
  ) {
    super(message, {
      code: options.code ?? 'AUTH_PROVIDER_UNAVAILABLE',
      statusCode: 503,
      retryAfterSeconds: options.retryAfterSeconds,
    });
  }
}

export class AuthProviderResponseError extends AppError {
  constructor(message = 'The authentication provider returned an invalid or rejected response.') {
    super(message, { code: 'AUTH_PROVIDER_BAD_RESPONSE', statusCode: 502 });
  }
}

export class SessionStoreError extends AppError {
  constructor(message: string) {
    super(message, { code: 'SESSION_STORE_ERROR', statusCode: 500 });
  }
}

export interface PublicErrorShape {
  code: string;
  message: string;
  retryable?: boolean;
}

/** A safe, compact error shape embedded in per-item bulk results. */
export function toPublicError(error: unknown, fallbackMessage = 'The lookup failed.'): PublicErrorShape {
  if (isAppError(error)) {
    const shape: PublicErrorShape = { code: error.code, message: error.message };
    if (error instanceof ProviderUnavailableError) {
      shape.retryable = error.retryable;
    }
    return shape;
  }
  return { code: 'LOOKUP_FAILED', message: fallbackMessage };
}

/**
 * Converts any provider failure into a safe AppError. Messages from custom
 * provider implementations are not exposed because they may contain upstream
 * response bodies or credentials.
 */
export function toProviderAppError(error: unknown, providerName: string): AppError {
  if (
    error instanceof ProviderUnavailableError ||
    error instanceof ProviderResponseError ||
    error instanceof ProviderRequestRejectedError
  ) {
    return error;
  }
  if (error instanceof AppError) {
    // Configuration mistakes are safe and actionable for the operator/developer.
    return error;
  }
  return new ProviderUnavailableError(
    'The caller data provider failed to complete the lookup.',
    providerName,
    { code: 'PROVIDER_UNAVAILABLE', retryable: false },
  );
}
