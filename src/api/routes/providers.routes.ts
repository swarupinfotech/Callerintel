import { Router } from 'express';
import { z } from 'zod';
import { sendFormattedSuccess } from '../respond';
import { type RouteDependencies } from '../route-dependencies';
import { formatQuerySchema, parseInput } from '../../validators/schemas';
import { PROVIDER_CAPABILITIES } from '../../types/providers';

const providersQuerySchema = formatQuerySchema.extend({
  capability: z.enum(PROVIDER_CAPABILITIES).optional(),
});

/**
 * Public, secret-free provider availability. Reports configured providers,
 * declared capabilities, and passive health/circuit state. It never reports
 * URLs, credentials, or phone numbers, and makes no active provider calls.
 */
export function createProvidersRouter(deps: RouteDependencies): Router {
  const router = Router();
  const { runtime } = deps;

  router.get('/', async (req, res) => {
    const query = parseInput(providersQuerySchema, req.query, 'The query string is invalid.');
    const items = runtime.providerPool.availability();
    const filtered = query.capability
      ? items.filter((item) => item.capabilities.includes(query.capability as (typeof PROVIDER_CAPABILITIES)[number]))
      : items;
    sendFormattedSuccess(res, {
      status: 200,
      data: {
        default: runtime.providerPool.name,
        items: filtered,
        total: filtered.length,
      },
      format: query.format ?? 'json',
      requestId: req.requestId,
      timestamp: runtime.clock().toISOString(),
    });
  });

  return router;
}
