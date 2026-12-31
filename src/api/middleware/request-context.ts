import type { RequestHandler } from 'express';
import type { Logger } from '../../utils/logger';
import { isValidRequestId, resolveRequestId } from '../../utils/request-id';

/**
 * Assigns a validated or fresh request ID, attaches a child logger, and emits
 * one structured access log line when the response finishes. Only method,
 * route, status, duration, request ID, and pseudonymous principal are logged:
 * request bodies, query strings, headers, and phone numbers are never logged.
 */
export function requestContext(baseLogger: Logger): RequestHandler {
  return (req, res, next) => {
    const requestId = resolveRequestId(req.header('x-request-id'));
    req.requestId = requestId;
    req.log = baseLogger.child({ requestId });
    res.setHeader('X-Request-Id', requestId);

    const startedAt = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      let routePath: string;
      if (req.route && typeof req.route.path === 'string') {
        routePath = `${req.baseUrl ?? ''}${req.route.path}` || '/';
      } else {
        routePath = (req.path || '/').slice(0, 200);
      }
      req.log.info(
        {
          method: req.method,
          path: routePath,
          statusCode: res.statusCode,
          durationMs: Math.round(durationMs * 100) / 100,
          principalId: req.auth?.id ?? null,
          principalType: req.auth?.type ?? null,
        },
        'http.request',
      );
    });
    next();
  };
}

export { isValidRequestId };
