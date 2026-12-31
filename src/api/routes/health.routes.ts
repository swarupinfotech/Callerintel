import { Router } from 'express';
import { getVersion } from '../../utils/version';
import { serializeError } from '../../services/audit.service';
import type { RouteDependencies } from '../route-dependencies';

/**
 * Liveness and readiness probes plus the legacy detailed health endpoint. The
 * provider is reported as "configured" until a real lookup fails, then
 * "degraded" until a later lookup succeeds. Health checks never make active
 * provider calls, so they cannot spend quota or incur Caller Name charges;
 * upstream availability is observed passively. Provider health details contain
 * only sanitized counters and error codes.
 */
export function createHealthRouter(deps: RouteDependencies): Router {
  const router = Router();
  const { runtime } = deps;

  /** Process liveness: no dependency checks, always cheap. */
  router.get('/live', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      status: 'ok',
      version: getVersion(),
      timestamp: runtime.clock().toISOString(),
    });
  });

  /** Readiness: database reachable and at least one caller-name provider usable. */
  router.get('/ready', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    let databaseOk = true;
    try {
      await runtime.storage.healthCheck();
    } catch (error) {
      databaseOk = false;
      runtime.logger.error(
        { requestId: req.requestId, err: serializeError(error) },
        'health.database_unavailable',
      );
    }
    let redisOk = true;
    if (runtime.redisStore) {
      try {
        await runtime.redisStore.ping();
      } catch (error) {
        redisOk = false;
        runtime.logger.error(
          { requestId: req.requestId, err: serializeError(error) },
          'health.redis_unavailable',
        );
      }
    }
    const providers = runtime.providerPool.availability();
    const callerNameProviders = providers.filter((provider) =>
      provider.capabilities.includes('caller_name'),
    );
    const usableProviders = callerNameProviders.filter((provider) => provider.available).length;
    const providersOk = usableProviders > 0;
    const ready = databaseOk && providersOk && redisOk;
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'not_ready',
      version: getVersion(),
      timestamp: runtime.clock().toISOString(),
      checks: {
        database: databaseOk ? 'ok' : 'error',
        providers: providersOk ? 'ok' : 'unavailable',
        ...(runtime.redisStore ? { redis: redisOk ? 'ok' : 'error' } : {}),
      },
    });
  });

  router.get('/', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    let databaseOk = true;
    try {
      await runtime.storage.healthCheck();
    } catch (error) {
      databaseOk = false;
      runtime.logger.error(
        { requestId: req.requestId, err: serializeError(error) },
        'health.database_unavailable',
      );
    }
    let redisOk = true;
    if (runtime.redisStore) {
      try {
        await runtime.redisStore.ping();
      } catch (error) {
        redisOk = false;
        runtime.logger.error(
          { requestId: req.requestId, err: serializeError(error) },
          'health.redis_unavailable',
        );
      }
    }
    const providerHealth = runtime.providerHealth.snapshot();
    res.status(databaseOk && redisOk ? 200 : 503).json({
      status: databaseOk && redisOk ? 'ok' : 'degraded',
      version: getVersion(),
      timestamp: runtime.clock().toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      checks: {
        database: databaseOk ? 'ok' : 'error',
        ...(runtime.redisStore ? { redis: redisOk ? 'ok' : 'error' } : {}),
      },
      provider: {
        name: runtime.client.providerName,
        simulated: runtime.client.providerSimulated,
        status: providerHealth.status,
        health: providerHealth.health,
      },
      providers: runtime.providerPool.availability().map((provider) => ({
        name: provider.name,
        default: provider.default,
        simulated: provider.simulated,
        capabilities: provider.capabilities,
        available: provider.available,
        status: provider.status,
        circuit: provider.circuit.state,
      })),
    });
  });

  return router;
}
