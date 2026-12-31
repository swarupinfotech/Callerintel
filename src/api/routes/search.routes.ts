import { Router } from 'express';
import {
  bulkSearchInputSchema,
  parseInput,
  searchInputSchema,
} from '../../validators/schemas';
import { BULK_MAX_NUMBERS_PER_BATCH } from '../../types/bulk';
import { formatFromQuery, type RouteDependencies } from '../route-dependencies';
import { sendFormattedSuccess } from '../respond';
import type { Principal } from '../../types/auth';
import type { QuotaConsumeContext } from '../../services/quota.service';

const apiBulkSearchRequestSchema = bulkSearchInputSchema(BULK_MAX_NUMBERS_PER_BATCH);

export function createSearchRouter(deps: RouteDependencies): Router {
  const router = Router();
  const { runtime } = deps;

  const quotaContextFor = async (auth: Principal): Promise<QuotaConsumeContext> => {
    if (!auth.billingAccountId) {
      return {};
    }
    const plan = await runtime.subscriptionService.getPlanForBillingAccount(auth.billingAccountId);
    if (!plan) {
      return {};
    }
    return { billingAccountId: auth.billingAccountId, monthlyLimit: plan.monthlyLookups };
  };

  router.post(
    '/',
    deps.authenticate,
    deps.requireScope('search'),
    deps.searchRateLimit,
    async (req, res) => {
      const format = formatFromQuery(req);
      const body = parseInput(searchInputSchema, req.body);
      const auth = req.auth;
      if (!auth) {
        throw new Error('Authentication context is missing.');
      }
      await runtime.abuseService.consumeLookups(auth.id, 1, { requestId: req.requestId });
      await deps.quotaService.consume(auth.id, 1, await quotaContextFor(auth));
      const result = await runtime.client.search(body, {
        principalId: auth.id,
        requestId: req.requestId,
        source: 'api',
      });
      sendFormattedSuccess(res, {
        status: 200,
        data: result,
        format,
        requestId: req.requestId,
        timestamp: runtime.clock().toISOString(),
      });
    },
  );

  router.post(
    '/bulk',
    deps.authenticate,
    deps.requireScope('bulk'),
    deps.bulkRateLimit,
    async (req, res) => {
      const format = formatFromQuery(req);
      const body = parseInput(apiBulkSearchRequestSchema, req.body);
      const auth = req.auth;
      if (!auth) {
        throw new Error('Authentication context is missing.');
      }
      // Abuse ceilings and quota are reserved for every submitted entry,
      // including duplicates and invalid values, so enumeration probing is never free.
      await runtime.abuseService.consumeBulkEntries(auth.id, body.numbers.length, {
        requestId: req.requestId,
      });
      await deps.quotaService.consume(auth.id, body.numbers.length, await quotaContextFor(auth));
      const result = await runtime.client.bulkSearch(body, {
        principalId: auth.id,
        requestId: req.requestId,
        source: 'api',
      });
      sendFormattedSuccess(res, {
        status: 200,
        data: result,
        format,
        requestId: req.requestId,
        timestamp: runtime.clock().toISOString(),
      });
    },
  );

  return router;
}
