import type { Request, RequestHandler } from 'express';
import type { RateLimiter } from '../../utils/rate-limiter';
import { RateLimitError } from '../../utils/errors';

export interface RateLimitMiddlewareOptions {
  limiter: RateLimiter;
  key: (req: Request) => string;
  message: string;
  /** Optional distinct code for this limit (defaults to RATE_LIMITED). */
  code?: string;
  /**
   * Optional per-request ceiling (for example a subscription plan limit).
   * Returning undefined keeps the limiter's configured ceiling.
   */
  max?: (req: Request) => number | undefined | Promise<number | undefined>;
}

/** Emits standard rate limit headers and rejects over-limit requests with 429 + Retry-After. */
export function rateLimitMiddleware(options: RateLimitMiddlewareOptions): RequestHandler {
  return async (req, res, next) => {
    try {
      const maxOverride = options.max ? await options.max(req) : undefined;
      const result =
        maxOverride !== undefined
          ? await options.limiter.consume(options.key(req), 1, maxOverride)
          : await options.limiter.consume(options.key(req));
      res.setHeader('RateLimit-Limit', String(result.limit));
      res.setHeader('RateLimit-Remaining', String(result.remaining));
      res.setHeader('RateLimit-Reset', String(result.retryAfterSeconds));
      if (!result.allowed) {
        res.setHeader('Retry-After', String(result.retryAfterSeconds));
        const error = new RateLimitError(
          options.message,
          result.retryAfterSeconds,
          {
            limit: result.limit,
            resetAt: new Date(result.resetAt).toISOString(),
          },
          options.code,
        );
        next(error);
        return;
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}
