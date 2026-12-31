import { Router } from 'express';
import { parseInput, historyQuerySchema } from '../../validators/schemas';
import type { RouteDependencies } from '../route-dependencies';
import { sendFormattedSuccess } from '../respond';

export function createHistoryRouter(deps: RouteDependencies): Router {
  const router = Router();
  const { runtime } = deps;

  router.get(
    '/',
    deps.authenticate,
    deps.requireScope('history'),
    deps.historyRateLimit,
    async (req, res) => {
      const query = parseInput(historyQuerySchema, req.query, 'The query string is invalid.');
      const auth = req.auth;
      if (!auth) {
        throw new Error('Authentication context is missing.');
      }
      const page = await runtime.historyService.list(auth.id, {
        limit: query.limit,
        offset: query.offset,
      });
      sendFormattedSuccess(res, {
        status: 200,
        data: page,
        format: query.format ?? 'json',
        requestId: req.requestId,
        timestamp: runtime.clock().toISOString(),
      });
    },
  );

  return router;
}
