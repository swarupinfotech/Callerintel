import express, { Router, type Express, type Request } from 'express';
import helmet from 'helmet';
import type { ApplicationRuntime } from '../runtime';
import { ApiKeyAuthenticator } from '../auth/api-key.authenticator';
import { QuotaService } from '../services/quota.service';
import {
  FixedWindowRateLimiter,
  RedisRateLimiter,
  StorageRateLimiter,
  type RateLimiter,
} from '../utils/rate-limiter';
import { createAuthenticateMiddleware, requireScope, requireUserSession } from './middleware/auth';
import { rateLimitMiddleware } from './middleware/rate-limit';
import { requestContext } from './middleware/request-context';
import { notFoundHandler, createErrorHandler } from './middleware/error-handler';
import type { RouteDependencies } from './route-dependencies';
import type { PlanRateLimits } from '../types/billing';
import { createAuthRouter } from './routes/auth.routes';
import { createSearchRouter } from './routes/search.routes';
import { createHistoryRouter } from './routes/history.routes';
import { createHealthRouter } from './routes/health.routes';
import { createApiKeysRouter } from './routes/api-keys.routes';
import { createAccountRouter } from './routes/account.routes';
import { createPlansRouter } from './routes/plans.routes';
import { createProvidersRouter } from './routes/providers.routes';
import { createBillingRouter } from './routes/billing.routes';
import { createPortalRouter } from './routes/portal.routes';

/**
 * Builds the Express application from a fully constructed runtime. All stateful
 * components (rate limiters, quota service) are scoped to this app instance.
 */
export function createApp(runtime: ApplicationRuntime): Express {
  const { config } = runtime;
  const nowMs = (): number => runtime.clock().getTime();
  const rateLimits = config.security.rateLimits;

  const apiKeyAuthenticator = new ApiKeyAuthenticator(config.security.apiKeys, runtime.hasher, {
    service: runtime.apiKeyService,
  });
  const quotaService = new QuotaService({
    storage: runtime.storage,
    dailyLimit: config.security.dailyLookupQuota,
    clock: runtime.clock,
  });
  const authenticate = createAuthenticateMiddleware({
    apiKeyAuthenticator,
    authService: runtime.authService,
  });

  // Durable shared buckets are the default so multiple API instances sharing a
  // database enforce one combined limit. Redis mode shares fixed windows across
  // instances with an automatic local fallback if Redis becomes unreachable.
  // Memory mode remains available for single-instance development and tests.
  const createLimiter = (windowMs: number, max: number): RateLimiter => {
    if (rateLimits.store === 'database') {
      return new StorageRateLimiter({ storage: runtime.storage, windowMs, max, now: nowMs });
    }
    if (rateLimits.store === 'redis' && runtime.redisStore) {
      return new RedisRateLimiter({
        client: runtime.redisStore,
        windowMs,
        max,
        keyPrefix: config.redis.keyPrefix,
        now: nowMs,
        logger: runtime.logger,
      });
    }
    return new FixedWindowRateLimiter({ windowMs, max, now: nowMs });
  };

  // IP addresses are keyed with a keyed hash so limiter storage never contains raw IPs.
  const authIpKey = (req: Request): string =>
    `auth:ip:${runtime.hasher.shortHash(req.ip ?? req.socket.remoteAddress ?? 'unknown', 24)}`;
  const principalKey = (req: Request): string => req.auth?.id ?? 'unauthenticated';

  /**
   * Resolves the plan-specific ceiling for an account-owned credential. The
   * effective ceiling is the lower of the deployment-wide limit and the plan
   * limit; legacy/admin credentials without a billing account keep the global
   * limit unchanged.
   */
  const planMax =
    (metric: keyof PlanRateLimits, globalMax: number) =>
    async (req: Request): Promise<number | undefined> => {
      const plan = await runtime.subscriptionService.getPlanForBillingAccount(
        req.auth?.billingAccountId,
      );
      if (!plan) {
        return undefined;
      }
      return Math.min(globalMax, plan.rateLimits[metric]);
    };

  const deps: RouteDependencies = {
    runtime,
    quotaService,
    authenticate,
    requireScope,
    requireUserSession,
    authRateLimit: rateLimitMiddleware({
      limiter: createLimiter(rateLimits.authWindowMs, rateLimits.authMax),
      key: authIpKey,
      message: 'Too many authentication attempts. Please wait before trying again.',
    }),
    searchRateLimit: rateLimitMiddleware({
      limiter: createLimiter(60_000, rateLimits.searchPerMinute),
      key: (req) => `search:${principalKey(req)}`,
      max: planMax('searchPerMinute', rateLimits.searchPerMinute),
      message: 'Search rate limit exceeded for this credential.',
    }),
    bulkRateLimit: rateLimitMiddleware({
      limiter: createLimiter(60_000, rateLimits.bulkPerMinute),
      key: (req) => `bulk:${principalKey(req)}`,
      max: planMax('bulkPerMinute', rateLimits.bulkPerMinute),
      message: 'Bulk search rate limit exceeded for this credential.',
    }),
    historyRateLimit: rateLimitMiddleware({
      limiter: createLimiter(60_000, rateLimits.historyPerMinute),
      key: (req) => `history:${principalKey(req)}`,
      max: planMax('historyPerMinute', rateLimits.historyPerMinute),
      message: 'History rate limit exceeded for this credential.',
    }),
    adminRateLimit: rateLimitMiddleware({
      limiter: createLimiter(60_000, rateLimits.adminPerMinute),
      key: (req) => `admin:${principalKey(req)}`,
      max: planMax('adminPerMinute', rateLimits.adminPerMinute),
      message: 'API-key and account management rate limit exceeded for this credential.',
    }),
  };

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.server.trustProxy);

  // Strict self-only CSP for the portal: no inline script/style, no framing,
  // no insecure-upgrade directive (so plain-HTTP local development works).
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'self'"],
          baseUri: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", 'data:'],
          fontSrc: ["'self'"],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
          formAction: ["'self'"],
          upgradeInsecureRequests: null,
        },
      },
    }),
  );
  app.use(requestContext(runtime.logger));
  app.use(
    express.json({
      limit: config.server.bodyLimitBytes,
      strict: true,
      type: ['application/json', 'application/*+json'],
      verify: (req, _res, buffer) => {
        // Keep the exact bytes for billing webhook signature verification.
        (req as Request).rawBody = Buffer.from(buffer);
      },
    }),
  );

  // Developer portal (served at the application root, outside /api/v1).
  app.use(createPortalRouter());

  const api = Router();
  api.use('/health', createHealthRouter(deps));
  api.use('/auth', createAuthRouter(deps));
  api.use('/search', createSearchRouter(deps));
  api.use('/history', createHistoryRouter(deps));
  api.use('/api-keys', createApiKeysRouter(deps));
  api.use('/account', createAccountRouter(deps));
  api.use('/plans', createPlansRouter(deps));
  api.use('/providers', createProvidersRouter(deps));
  api.use('/billing', createBillingRouter(deps));
  app.use('/api/v1', api);

  app.use(notFoundHandler);
  app.use(createErrorHandler(runtime.logger));
  return app;
}
