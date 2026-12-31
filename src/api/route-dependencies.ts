import type { Request, RequestHandler } from 'express';
import type { ApplicationRuntime } from '../runtime';
import type { QuotaService } from '../services/quota.service';
import type { Scope } from '../types/auth';
import { parseInput, formatQuerySchema } from '../validators/schemas';
import type { OutputFormat } from '../types/caller';

export interface RouteDependencies {
  runtime: ApplicationRuntime;
  quotaService: QuotaService;
  authenticate: RequestHandler;
  requireScope: (scope: Scope) => RequestHandler;
  requireUserSession: RequestHandler;
  authRateLimit: RequestHandler;
  searchRateLimit: RequestHandler;
  bulkRateLimit: RequestHandler;
  historyRateLimit: RequestHandler;
  adminRateLimit: RequestHandler;
}

/** Reads and validates ?format=... (defaults to JSON) and rejects unknown query parameters. */
export function formatFromQuery(req: Request): OutputFormat {
  const query = parseInput(formatQuerySchema, req.query, 'The query string is invalid.');
  return query.format ?? 'json';
}

/**
 * Reads ?format=... for routes that already validated the full query string
 * against an endpoint-specific schema. Sibling parameters such as `days` or
 * `limit` must not be rejected a second time by the format-only schema.
 */
export function formatFromValidatedQuery(req: Request): OutputFormat {
  const query = parseInput(formatQuerySchema, { format: req.query.format }, 'The query string is invalid.');
  return query.format ?? 'json';
}
