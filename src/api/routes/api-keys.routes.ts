import { Router } from 'express';
import {
  apiKeyCreateRequestSchema,
  apiKeyParamsSchema,
  parseInput,
} from '../../validators/schemas';
import { formatFromQuery, type RouteDependencies } from '../route-dependencies';
import { sendFormattedSuccess } from '../respond';
import type { Scope } from '../../types/auth';

/**
 * Administrative API-key lifecycle endpoints. Requires the "admin" scope,
 * which is never granted to ordinary user sessions. Raw secrets are returned
 * only in create/rotate responses and are marked Cache-Control: no-store.
 */
export function createApiKeysRouter(deps: RouteDependencies): Router {
  const router = Router();
  const { runtime } = deps;

  router.use(deps.authenticate, deps.requireScope('admin'), deps.adminRateLimit);

  router.get('/', async (req, res) => {
    const format = formatFromQuery(req);
    const keys = await runtime.apiKeyService.list();
    sendFormattedSuccess(res, {
      status: 200,
      data: { items: keys, total: keys.length },
      format,
      requestId: req.requestId,
      timestamp: runtime.clock().toISOString(),
    });
  });

  router.post('/', async (req, res) => {
    const format = formatFromQuery(req);
    const body = parseInput(apiKeyCreateRequestSchema, req.body);
    const created = await runtime.apiKeyService.create({
      ...(body.id !== undefined ? { id: body.id } : {}),
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.scopes !== undefined ? { scopes: body.scopes as Scope[] } : {}),
      ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt } : {}),
      actorId: req.auth?.id ?? null,
      requestId: req.requestId,
    });
    res.setHeader('Cache-Control', 'no-store');
    sendFormattedSuccess(res, {
      status: 201,
      data: created,
      format,
      requestId: req.requestId,
      timestamp: runtime.clock().toISOString(),
    });
  });

  router.post('/:id/rotate', async (req, res) => {
    const format = formatFromQuery(req);
    const params = parseInput(apiKeyParamsSchema, req.params);
    const rotated = await runtime.apiKeyService.rotate(params.id, {
      actorId: req.auth?.id ?? null,
      requestId: req.requestId,
    });
    res.setHeader('Cache-Control', 'no-store');
    sendFormattedSuccess(res, {
      status: 200,
      data: rotated,
      format,
      requestId: req.requestId,
      timestamp: runtime.clock().toISOString(),
    });
  });

  router.delete('/:id', async (req, res) => {
    const format = formatFromQuery(req);
    const params = parseInput(apiKeyParamsSchema, req.params);
    const revoked = await runtime.apiKeyService.revoke(params.id, {
      actorId: req.auth?.id ?? null,
      requestId: req.requestId,
    });
    sendFormattedSuccess(res, {
      status: 200,
      data: revoked,
      format,
      requestId: req.requestId,
      timestamp: runtime.clock().toISOString(),
    });
  });

  return router;
}
