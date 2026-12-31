import { Router, type Request, type Response } from 'express';
import {
  accountApiKeyCreateSchema,
  accountDeleteSchema,
  accountEventQuerySchema,
  accountRequestHistoryQuerySchema,
  accountUsageExportQuerySchema,
  accountUsageHistoryQuerySchema,
  apiKeyParamsSchema,
  mfaDisableSchema,
  mfaEnableSchema,
  parseInput,
  sessionParamsSchema,
} from '../../validators/schemas';
import { AuthenticationError, ServiceUnavailableError } from '../../utils/errors';
import type { Scope } from '../../types/auth';
import {
  formatFromQuery,
  formatFromValidatedQuery,
  type RouteDependencies,
} from '../route-dependencies';
import { sendFormattedSuccess } from '../respond';

function requireUserId(req: Request): { userId: number; sessionHash: string } {
  const auth = req.auth;
  if (!auth || auth.type !== 'user' || !auth.userId || !auth.sessionHash) {
    throw new AuthenticationError(
      'This endpoint requires a user session token.',
      'SESSION_REQUIRED',
    );
  }
  return { userId: auth.userId, sessionHash: auth.sessionHash };
}

/**
 * Self-service account management for signed-in SaaS users. Every route
 * requires a browser/CLI session token; API keys cannot manage accounts or
 * issue further API keys. Account-owned keys are limited to non-admin scopes
 * and to the active-key allowance of the account's effective plan.
 */
export function createAccountRouter(deps: RouteDependencies): Router {
  const router = Router();
  const runtime = deps.runtime;

  router.use(deps.authenticate, deps.requireUserSession);

  const send = <T>(
    res: Response,
    req: Request,
    status: number,
    data: T,
    queryAlreadyValidated = false,
  ): void => {
    // Account data and credentials must never be stored by shared caches.
    res.setHeader('Cache-Control', 'no-store');
    sendFormattedSuccess(res, {
      status,
      data,
      format: queryAlreadyValidated
        ? formatFromValidatedQuery(req)
        : formatFromQuery(req),
      requestId: req.requestId,
      timestamp: runtime.clock().toISOString(),
    });
  };

  router.get('/me', async (req, res) => {
    const { userId } = requireUserId(req);
    const user = await runtime.storage.getUserById(userId);
    if (!user) {
      throw new AuthenticationError('The session is no longer valid.', 'INVALID_SESSION');
    }
    send(res, req, 200, {
      id: user.id,
      identifierMasked: user.identifierMasked,
      role: user.role,
      createdAt: user.createdAt,
      lastLoginAt: user.lastLoginAt,
      emailVerified: Boolean(user.emailVerifiedAt),
      emailVerifiedAt: user.emailVerifiedAt ?? null,
      hasPassword: Boolean(user.passwordHash),
    });
  });

  router.get('/usage', async (req, res) => {
    const { userId } = requireUserId(req);
    const summary = await runtime.subscriptionService.getSummary(userId);
    const now = runtime.clock();
    const accountId = `user:${userId}`;
    const day = now.toISOString().slice(0, 10);
    // Monthly usage is account-wide; daily usage is summed across the account
    // session principal and every API key the account owns.
    const ownedKeys = await runtime.storage.listApiKeysByOwner(userId);
    const dailyUsed = await runtime.storage.sumDailyUsage(
      [accountId, ...ownedKeys.map((key) => `apiKey:${key.id}`)],
      day,
    );
    send(res, req, 200, {
      accountId,
      ...summary,
      dailyUsed,
      dailyLimit: runtime.config.security.dailyLookupQuota,
      dailyRemaining: Math.max(0, runtime.config.security.dailyLookupQuota - dailyUsed),
    });
  });

  router.get('/sessions', async (req, res) => {
    const { userId, sessionHash } = requireUserId(req);
    const sessions = await runtime.accountService.listSessions(userId, sessionHash);
    send(res, req, 200, { items: sessions, total: sessions.length });
  });

  /** Daily lookup totals over a trailing window (zero-filled), for charts/analytics. */
  router.get('/usage/history', async (req, res) => {
    const { userId } = requireUserId(req);
    const query = parseInput(accountUsageHistoryQuerySchema, req.query, 'The query string is invalid.');
    const history = await runtime.accountDataService.getUsageHistory(userId, query.days);
    send(res, req, 200, history, true);
  });

  /** Exportable usage report: CSV (default) or JSON. */
  router.get('/usage/export', async (req, res) => {
    const { userId } = requireUserId(req);
    const query = parseInput(accountUsageExportQuerySchema, req.query, 'The query string is invalid.');
    if (query.format === 'json') {
      const history = await runtime.accountDataService.getUsageHistory(userId, query.days);
      res.setHeader('Content-Disposition', `attachment; filename="caller-intel-usage-${history.to}.json"`);
      send(res, req, 200, history, true);
      return;
    }
    const csv = await runtime.accountDataService.getUsageHistoryCsv(userId, query.days);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="caller-intel-usage-${runtime.clock().toISOString().slice(0, 10)}.csv"`);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(csv);
  });

  /** Account-wide request history across the session principal and owned API keys. */
  router.get('/request-history', async (req, res) => {
    const { userId } = requireUserId(req);
    const query = parseInput(accountRequestHistoryQuerySchema, req.query, 'The query string is invalid.');
    const page = await runtime.accountDataService.getRequestHistory(userId, {
      limit: query.limit,
      offset: query.offset,
      ...(query.status !== undefined ? { status: query.status } : {}),
    });
    send(res, req, 200, page, true);
  });

  /** Security-relevant audit events attributed to this account. */
  router.get('/security-events', async (req, res) => {
    const { userId } = requireUserId(req);
    const query = parseInput(accountEventQuerySchema, req.query, 'The query string is invalid.');
    const page = await runtime.accountDataService.getSecurityEvents(userId, {
      limit: query.limit,
      offset: query.offset,
    });
    send(res, req, 200, page, true);
  });

  /** Full self-service data export (metadata, usage, history, keys, sessions, events). */
  router.get('/export', deps.adminRateLimit, async (req, res) => {
    const { userId, sessionHash } = requireUserId(req);
    const data = await runtime.accountDataService.exportAccount(userId, sessionHash);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="caller-intel-account-export-${data.exportedAt.slice(0, 10)}.json"`,
    );
    send(res, req, 200, data);
  });

  // ---- TOTP multi-factor authentication ----

  const requireMfa = () => {
    if (!runtime.mfaService) {
      throw new ServiceUnavailableError(
        'Multi-factor authentication is not enabled on this deployment.',
        'MFA_NOT_CONFIGURED',
      );
    }
    return runtime.mfaService;
  };

  router.get('/mfa', async (req, res) => {
    const { userId } = requireUserId(req);
    if (!runtime.mfaService) {
      send(res, req, 200, {
        enabled: false,
        available: false,
        pendingSetup: false,
        recoveryCodesRemaining: 0,
      });
      return;
    }
    const status = await runtime.mfaService.getStatus(userId);
    send(res, req, 200, status);
  });

  /** Starts enrollment: returns a fresh TOTP seed and otpauth:// URI once. */
  router.post('/mfa/setup', deps.adminRateLimit, async (req, res) => {
    const { userId } = requireUserId(req);
    const mfa = requireMfa();
    const user = await runtime.storage.getUserById(userId);
    if (!user) {
      throw new AuthenticationError('The session is no longer valid.', 'INVALID_SESSION');
    }
    const setup = await mfa.beginSetup(userId, user.identifierMasked, { requestId: req.requestId });
    res.setHeader('Cache-Control', 'no-store');
    send(res, req, 200, setup);
  });

  /** Activates MFA after proving possession of the pending authenticator. */
  router.post('/mfa/enable', deps.adminRateLimit, async (req, res) => {
    const { userId } = requireUserId(req);
    const mfa = requireMfa();
    const body = parseInput(mfaEnableSchema, req.body);
    const result = await mfa.enable(userId, body.code, { requestId: req.requestId });
    res.setHeader('Cache-Control', 'no-store');
    send(res, req, 200, result);
  });

  /** Disables MFA after verifying the password and a valid TOTP/recovery code. */
  router.post('/mfa/disable', deps.adminRateLimit, async (req, res) => {
    const { userId, sessionHash } = requireUserId(req);
    const mfa = requireMfa();
    const body = parseInput(mfaDisableSchema, req.body);
    const result = await mfa.disable(userId, body, {
      exceptTokenHash: sessionHash,
      requestId: req.requestId,
    });
    send(res, req, 200, result);
  });

  router.delete('/sessions/:id', deps.adminRateLimit, async (req, res) => {
    const { userId, sessionHash } = requireUserId(req);
    const params = parseInput(sessionParamsSchema, req.params);
    const revoked = await runtime.accountService.revokeSession(userId, params.id, {
      currentTokenHash: sessionHash,
      requestId: req.requestId,
    });
    send(res, req, 200, revoked);
  });

  router.get('/api-keys', async (req, res) => {
    const { userId } = requireUserId(req);
    const keys = await runtime.apiKeyService.listForUser(userId);
    send(res, req, 200, { items: keys, total: keys.length });
  });

  router.post('/api-keys', deps.adminRateLimit, async (req, res) => {
    const { userId } = requireUserId(req);
    const body = parseInput(accountApiKeyCreateSchema, req.body);
    const created = await runtime.apiKeyService.create({
      ownerUserId: userId,
      name: body.name,
      ...(body.scopes !== undefined ? { scopes: body.scopes as Scope[] } : {}),
      ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt } : {}),
      actorId: `user:${userId}`,
      requestId: req.requestId,
    });
    res.setHeader('Cache-Control', 'no-store');
    send(res, req, 201, created);
  });

  router.post('/api-keys/:id/rotate', deps.adminRateLimit, async (req, res) => {
    const { userId } = requireUserId(req);
    const params = parseInput(apiKeyParamsSchema, req.params);
    const rotated = await runtime.apiKeyService.rotateForUser(userId, params.id, {
      actorId: `user:${userId}`,
      requestId: req.requestId,
    });
    res.setHeader('Cache-Control', 'no-store');
    send(res, req, 200, rotated);
  });

  router.delete('/api-keys/:id', deps.adminRateLimit, async (req, res) => {
    const { userId } = requireUserId(req);
    const params = parseInput(apiKeyParamsSchema, req.params);
    const revoked = await runtime.apiKeyService.revokeForUser(userId, params.id, {
      actorId: `user:${userId}`,
      requestId: req.requestId,
    });
    send(res, req, 200, revoked);
  });

  router.delete('/', deps.authRateLimit, async (req, res) => {
    const { userId } = requireUserId(req);
    parseInput(accountDeleteSchema, req.body);
    const summary = await runtime.accountService.deleteAccount(userId, {
      requestId: req.requestId,
    });
    send(res, req, 200, summary);
  });

  return router;
}
