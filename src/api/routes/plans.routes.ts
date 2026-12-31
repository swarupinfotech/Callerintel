import { Router } from 'express';
import { PLAN_IDS } from '../../types/billing';
import { sendFormattedSuccess } from '../respond';
import { formatFromQuery, type RouteDependencies } from '../route-dependencies';

/**
 * Public, secret-free catalog of subscription plans. Price identifiers and
 * billing credentials are never exposed; `purchaseAvailable` only reports
 * whether checkout is configured for that paid tier.
 */
export function createPlansRouter(deps: RouteDependencies): Router {
  const router = Router();
  const { runtime } = deps;
  const { config } = runtime;

  router.get('/', async (req, res) => {
    const format = formatFromQuery(req);
    const billingEnabled = config.billing.provider !== 'disabled';
    const items = PLAN_IDS.map((planId) => {
      const plan = config.subscriptions.plans[planId];
      const purchaseAvailable =
        planId !== 'free' && billingEnabled && Boolean(config.billing.prices[planId]);
      return { ...plan, purchaseAvailable };
    });
    sendFormattedSuccess(res, {
      status: 200,
      data: {
        defaultPlan: config.subscriptions.defaultPlan,
        billing: {
          enabled: billingEnabled,
          provider: config.billing.provider,
        },
        items,
        total: items.length,
      },
      format,
      requestId: req.requestId,
      timestamp: runtime.clock().toISOString(),
    });
  });

  return router;
}
