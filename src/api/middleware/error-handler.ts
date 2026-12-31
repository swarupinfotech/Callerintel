import type { ErrorRequestHandler, RequestHandler } from 'express';
import { randomUUID } from 'node:crypto';
import {
  AppError,
  AuthenticationError,
  NotFoundError,
  ValidationError,
  isAppError,
} from '../../utils/errors';
import type { Logger } from '../../utils/logger';

interface BodyParserError extends Error {
  type?: string;
  status?: number;
  statusCode?: number;
}

function isBodyParserError(error: unknown): error is BodyParserError {
  return (
    error instanceof Error &&
    typeof (error as BodyParserError).type === 'string' &&
    typeof (error as BodyParserError).status === 'number'
  );
}

function normalizeError(error: unknown): { appError: AppError; unknown: boolean } {
  if (isAppError(error)) {
    return { appError: error, unknown: false };
  }
  if (isBodyParserError(error)) {
    if (error.type === 'entity.too.large') {
      return {
        appError: new AppError('Request body is too large.', {
          code: 'PAYLOAD_TOO_LARGE',
          statusCode: 413,
        }),
        unknown: false,
      };
    }
    return {
      appError: new ValidationError('Request body must be valid JSON.', [
        { path: 'body', message: 'Malformed or unsupported JSON body.' },
      ]),
      unknown: false,
    };
  }
  return {
    appError: new AppError('An unexpected internal error occurred.', {
      code: 'INTERNAL_ERROR',
      statusCode: 500,
    }),
    unknown: true,
  };
}

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(new NotFoundError(`The requested endpoint ${req.method} ${req.path.slice(0, 120)} does not exist.`));
};

/**
 * Centralized error boundary. All API errors use one JSON envelope, include the
 * request ID for correlation, never include stack traces or upstream bodies,
 * and set Retry-After when the error carries a retry delay.
 */
export function createErrorHandler(logger: Logger): ErrorRequestHandler {
  return (error, req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const { appError, unknown } = normalizeError(error);
    const requestId = req.requestId ?? randomUUID();

    if (unknown) {
      const original = error instanceof Error ? error : undefined;
      logger.error(
        {
          requestId,
          code: appError.code,
          statusCode: appError.statusCode,
          errorName: original?.name ?? typeof error,
          errorMessage: original?.message ?? undefined,
        },
        'http.unhandled_error',
      );
    } else if (appError.statusCode >= 500) {
      logger.error(
        {
          requestId,
          code: appError.code,
          statusCode: appError.statusCode,
          errorName: appError.name,
          errorMessage: appError.message,
        },
        'http.error',
      );
    } else {
      logger.warn(
        { requestId, code: appError.code, statusCode: appError.statusCode },
        'http.request_rejected',
      );
    }

    if (appError.retryAfterSeconds !== undefined) {
      res.setHeader('Retry-After', String(appError.retryAfterSeconds));
    }
    // RFC 7235: every 401 response should advertise the supported challenge,
    // including authentication failures raised outside the auth middleware
    // (for example an invalid OTP or expired session).
    if (appError instanceof AuthenticationError && !res.getHeader('WWW-Authenticate')) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="callerintel"');
    }

    const errorBody: Record<string, unknown> = {
      code: appError.code,
      message: appError.message,
    };
    if (appError.details !== undefined) {
      errorBody.details = appError.details;
    }
    if (appError.retryAfterSeconds !== undefined) {
      errorBody.retryAfterSeconds = appError.retryAfterSeconds;
    }

    res.status(appError.statusCode).json({
      success: false,
      error: errorBody,
      meta: { requestId, timestamp: new Date().toISOString() },
    });
  };
}
