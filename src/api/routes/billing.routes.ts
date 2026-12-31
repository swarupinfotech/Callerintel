import { Router, type Request, type Response } from 'express';
import { AppError } from '../../utils/errors';
import {
  billingCancelSchema,
  billingCheckoutSchema,
  billingInvoicesQuerySchema,
  billingPlanChangeSchema,
  parseInput,
} from '../../validators/schemas';
import {
  formatFromQuery,
  formatFromValidatedQuery,
  type RouteDependencies,
} from '../route-dependencies';
import { sendFormattedSuccess } from '../respond';

/**
 * Subscription checkout, self-service billing lifecycle, and billing-provider
 * webhook endpoints.
 *
 * - POST /billing/checkout requires a user session and only creates a hosted
 *   checkout session; it never changes plan entitlements.
 * - Cancel/resume/change/portal/invoices calls are authenticated provider
 *   requests. Local entitlements change only after the provider's verified
 *   webhook is received and validated.
 * - POST /billing/webhook verifies the provider signature against the exact
 *   raw request bytes and applies subscription changes idempotently.
 */
export function createBillingRouter(deps: RouteDependencies): Router {
  const router = Router();
  const { runtime } = deps;

  const respond = <T>(
    res: Response,
    req: Request,
    status: number,
    data: T,
    queryAlreadyValidated = false,
  ): void => {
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

  const requireUserId = (req: Request): number => {
    const auth = req.auth;
    if (!auth?.userId) {
      throw new AppError('This endpoint requires a user session token.', {
        code: 'SESSION_REQUIRED',
        statusCode: 401,
      });
    }
    return auth.userId;
  };

  router.post('/checkout', deps.authenticate, deps.requireUserSession, deps.adminRateLimit, async (req, res) => {
    const userId = requireUserId(req);
    const body = parseInput(billingCheckoutSchema, req.body);
    const result = await runtime.billingService.createCheckout(userId, body.planId, {
      requestId: req.requestId,
    });
    respond(res, req, 200, result);
  });

  /** Schedules period-end cancellation (default) or requests immediate cancellation. */
  router.post(
    '/subscription/cancel',
    deps.authenticate,
    deps.requireUserSession,
    deps.adminRateLimit,
    async (req, res) => {
      const userId = requireUserId(req);
      const body = parseInput(billingCancelSchema, req.body ?? {});
      const result = await runtime.billingService.cancelSubscription(userId, body, {
        requestId: req.requestId,
      });
      respond(res, req, 200, result);
    },
  );

  /** Reverses a scheduled cancellation before the period ends. */
  router.post(
    '/subscription/resume',
    deps.authenticate,
    deps.requireUserSession,
    deps.adminRateLimit,
    async (req, res) => {
      const userId = requireUserId(req);
      parseInput(billingCancelSchema, req.body ?? {});
      const result = await runtime.billingService.resumeSubscription(userId, {
        requestId: req.requestId,
      });
      respond(res, req, 200, result);
    },
  );

  /** Requests a paid-plan upgrade/downgrade, pending verified webhook confirmation. */
  router.post(
    '/subscription/change',
    deps.authenticate,
    deps.requireUserSession,
    deps.adminRateLimit,
    async (req, res) => {
      const userId = requireUserId(req);
      const body = parseInput(billingPlanChangeSchema, req.body);
      const result = await runtime.billingService.changePlan(userId, body.planId, {
        requestId: req.requestId,
      });
      respond(res, req, 200, result);
    },
  );

  /** Creates a hosted Stripe Customer Portal session. */
  router.post(
    '/portal',
    deps.authenticate,
    deps.requireUserSession,
    deps.adminRateLimit,
    async (req, res) => {
      const userId = requireUserId(req);
      const result = await runtime.billingService.createPortalSession(userId, {
        requestId: req.requestId,
      });
      respond(res, req, 200, result);
    },
  );

  /** Lists provider invoices for the account's billing customer. */
  router.get(
    '/invoices',
    deps.authenticate,
    deps.requireUserSession,
    deps.adminRateLimit,
    async (req, res) => {
      const userId = requireUserId(req);
      const query = parseInput(billingInvoicesQuerySchema, req.query, 'The query string is invalid.');
      const result = await runtime.billingService.listInvoices(
        userId,
        { limit: query.limit },
        { requestId: req.requestId },
      );
      respond(res, req, 200, result, true);
    },
  );

  router.post('/webhook', async (req, res) => {
    const rawBody = req.rawBody;
    if (!Buffer.isBuffer(rawBody)) {
      throw new AppError('Webhook requests must carry a raw JSON body.', {
        code: 'INVALID_WEBHOOK_PAYLOAD',
        statusCode: 400,
      });
    }
    const result = await runtime.billingService.handleWebhook(
      rawBody,
      req.header('stripe-signature'),
      { requestId: req.requestId },
    );
    res.status(200).json(result);
  });

  return router;
}
