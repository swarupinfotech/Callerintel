import { randomUUID } from 'node:crypto';
import { systemClock, type Clock } from '../utils/clock';
import { ConflictError, ServiceUnavailableError, ValidationError } from '../utils/errors';
import type { Logger } from '../utils/logger';
import type { Storage, SubscriptionRecord } from '../database/storage.interface';
import type { BillingConfig } from '../types/config';
import {
  PAID_PLAN_IDS,
  PLAN_IDS,
  type CheckoutSessionResult,
  type PaidPlanId,
  type PlanId,
  type SubscriptionStatus,
  type UpsertSubscriptionInput,
} from '../types/billing';
import type { BillingProvider, VerifiedBillingEvent } from '../billing/billing-provider.interface';
import type { AuditService } from './audit.service';

export interface BillingServiceOptions {
  storage: Storage;
  provider: BillingProvider;
  config: BillingConfig;
  auditService: AuditService;
  clock?: Clock;
  logger?: Logger;
}

export interface BillingWebhookResult {
  received: true;
  processed: boolean;
  duplicate: boolean;
  eventId: string;
  eventType: string;
}

interface MappedEvent {
  accountId: string | null;
  subscription?: UpsertSubscriptionInput;
}

export interface CancelSubscriptionRequestResult {
  provider: string;
  subscriptionId: string;
  cancelAtPeriodEnd: boolean;
  status: string | null;
  /** True until the provider confirms the cancellation through a verified webhook. */
  pendingWebhook: true;
}

export interface ResumeSubscriptionRequestResult {
  provider: string;
  subscriptionId: string;
  cancelAtPeriodEnd: boolean;
  status: string | null;
  pendingWebhook: true;
}

export interface ChangePlanRequestResult {
  provider: string;
  subscriptionId: string;
  requestedPlanId: PaidPlanId;
  priceId: string;
  changed: boolean;
  pendingWebhook: true;
  message: string;
}

export interface PortalSessionResult {
  provider: string;
  url: string;
}

export interface InvoiceListResult {
  provider: string;
  items: import('../billing/billing-provider.interface').ProviderInvoice[];
  total: number;
}

const SUBSCRIPTION_EVENT_TYPES = new Set([
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
]);

const INVOICE_EVENT_TYPES = new Set(['invoice.payment_failed', 'invoice.paid']);

function readString(value: unknown, maxLength = 255): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength ? value : null;
}

function readPositiveInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function unixSecondsToIso(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  const date = new Date(value * 1_000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function readMetadata(object: Record<string, unknown>): Record<string, unknown> {
  const metadata = object.metadata;
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>)
    : {};
}

function extractPriceIds(object: Record<string, unknown>): string[] {
  const ids: string[] = [];
  const items = object.items;
  if (!items || typeof items !== 'object' || Array.isArray(items)) {
    return ids;
  }
  const data = (items as { data?: unknown }).data;
  if (!Array.isArray(data)) {
    return ids;
  }
  for (const item of data) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const price = (item as { price?: unknown }).price;
    if (price && typeof price === 'object') {
      const priceId = readString((price as { id?: unknown }).id);
      if (priceId) {
        ids.push(priceId);
      }
    }
  }
  return ids;
}

/** Normalizes Stripe subscription statuses into the four application statuses. */
function normalizeStripeStatus(status: string, eventType: string): SubscriptionStatus {
  if (eventType === 'customer.subscription.deleted' || status === 'canceled' || status === 'incomplete_expired') {
    return 'canceled';
  }
  switch (status) {
    case 'active':
    case 'trialing':
      return 'active';
    case 'past_due':
    case 'unpaid':
    case 'paused':
      return 'past_due';
    case 'incomplete':
    default:
      return 'incomplete';
  }
}

/**
 * Subscription checkout and webhook orchestration.
 *
 * Paid plans are activated only from a cryptographically verified billing
 * webhook event. Creating a checkout session, visiting a success URL, or
 * replaying a captured webhook never grants entitlements: every event is
 * signature-checked, timestamp-checked, and recorded idempotently in the same
 * database transaction that updates the subscription.
 */
export class BillingService {
  private readonly storage: Storage;
  private readonly provider: BillingProvider;
  private readonly config: BillingConfig;
  private readonly auditService: AuditService;
  private readonly clock: Clock;
  private readonly logger: Logger | undefined;

  constructor(options: BillingServiceOptions) {
    this.storage = options.storage;
    this.provider = options.provider;
    this.config = options.config;
    this.auditService = options.auditService;
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger;
  }

  get enabled(): boolean {
    return this.config.provider !== 'disabled';
  }

  get providerName(): string {
    return this.config.provider;
  }

  /** Creates a hosted checkout session for a paid plan. Does not change entitlements. */
  async createCheckout(
    userId: number,
    rawPlanId: unknown,
    context: { requestId?: string } = {},
  ): Promise<CheckoutSessionResult> {
    if (!this.enabled) {
      throw new ServiceUnavailableError(
        'Billing is not configured for this deployment. Paid plans cannot be purchased.',
        'BILLING_NOT_CONFIGURED',
      );
    }
    if (typeof rawPlanId !== 'string' || !(PAID_PLAN_IDS as readonly string[]).includes(rawPlanId)) {
      throw new ValidationError('planId must be one of starter, professional, or enterprise.', [
        { path: 'planId', message: 'Choose a paid plan: starter, professional, or enterprise.' },
      ]);
    }
    const planId = rawPlanId as PaidPlanId;
    const priceId = this.config.prices[planId];
    if (!priceId) {
      throw new ConflictError(
        `The ${planId} plan is not available for purchase because no billing price is configured.`,
        'BILLING_PLAN_NOT_CONFIGURED',
      );
    }
    const successUrl = this.config.successUrl;
    const cancelUrl = this.config.cancelUrl;
    if (!successUrl || !cancelUrl) {
      throw new ServiceUnavailableError(
        'Billing redirect URLs are not configured.',
        'BILLING_NOT_CONFIGURED',
      );
    }
    const session = await this.provider.createCheckoutSession({
      userId,
      planId,
      priceId,
      successUrl,
      cancelUrl,
    });
    await this.auditService.record(
      'billing.checkout_created',
      `user:${userId}`,
      context.requestId ?? null,
      { planId, provider: this.provider.name, sessionId: session.sessionId },
    );
    return {
      provider: this.provider.name,
      planId,
      checkoutUrl: session.checkoutUrl,
      sessionId: session.sessionId,
      expiresAt: session.expiresAt,
    };
  }

  private requireBilling(): void {
    if (!this.enabled) {
      throw new ServiceUnavailableError(
        'Billing is not configured for this deployment.',
        'BILLING_NOT_CONFIGURED',
      );
    }
  }

  /**
   * Loads the stored subscription for a self-service lifecycle operation.
   * Operations require a provider-backed subscription in a live state; no
   * outbound call ever changes local entitlements by itself.
   */
  private async requireLifecycleSubscription(userId: number): Promise<SubscriptionRecord> {
    const stored = await this.storage.getSubscription(userId);
    if (!stored || !stored.billingSubscriptionId) {
      throw new ConflictError(
        'No active billing subscription was found for this account.',
        'BILLING_SUBSCRIPTION_REQUIRED',
      );
    }
    if (stored.status !== 'active' && stored.status !== 'past_due') {
      throw new ConflictError(
        'This billing subscription is not in a changeable state.',
        'BILLING_SUBSCRIPTION_INACTIVE',
      );
    }
    return stored;
  }

  /**
   * Requests cancellation. By default cancellation takes effect at the end of
   * the paid period; `atPeriodEnd: false` cancels immediately. Local
   * entitlements are only revoked when the verified provider webhook arrives.
   */
  async cancelSubscription(
    userId: number,
    input: { atPeriodEnd?: boolean } = {},
    context: { requestId?: string } = {},
  ): Promise<CancelSubscriptionRequestResult> {
    this.requireBilling();
    const stored = await this.requireLifecycleSubscription(userId);
    const subscriptionId = stored.billingSubscriptionId as string;
    const atPeriodEnd = input.atPeriodEnd ?? true;
    const idempotencyKey = `cancel:${userId}:${randomUUID()}`;
    const result = atPeriodEnd
      ? await this.provider.updateSubscriptionCancelState({
          billingSubscriptionId: subscriptionId,
          cancelAtPeriodEnd: true,
          idempotencyKey,
        })
      : await this.provider.cancelSubscriptionImmediately({
          billingSubscriptionId: subscriptionId,
          idempotencyKey,
        });
    await this.auditService.record(
      atPeriodEnd ? 'billing.cancel_scheduled' : 'billing.cancel_requested',
      `user:${userId}`,
      context.requestId ?? null,
      {
        provider: this.provider.name,
        subscriptionId: result.subscriptionId,
        cancelAtPeriodEnd: result.cancelAtPeriodEnd,
      },
    );
    return {
      provider: this.provider.name,
      subscriptionId: result.subscriptionId,
      cancelAtPeriodEnd: result.cancelAtPeriodEnd,
      status: result.status,
      pendingWebhook: true,
    };
  }

  /** Reverses a scheduled period-end cancellation. Confirmed only via webhook. */
  async resumeSubscription(
    userId: number,
    context: { requestId?: string } = {},
  ): Promise<ResumeSubscriptionRequestResult> {
    this.requireBilling();
    const stored = await this.requireLifecycleSubscription(userId);
    const subscriptionId = stored.billingSubscriptionId as string;
    const result = await this.provider.updateSubscriptionCancelState({
      billingSubscriptionId: subscriptionId,
      cancelAtPeriodEnd: false,
      idempotencyKey: `resume:${userId}:${randomUUID()}`,
    });
    await this.auditService.record(
      'billing.resume_requested',
      `user:${userId}`,
      context.requestId ?? null,
      { provider: this.provider.name, subscriptionId: result.subscriptionId },
    );
    return {
      provider: this.provider.name,
      subscriptionId: result.subscriptionId,
      cancelAtPeriodEnd: result.cancelAtPeriodEnd,
      status: result.status,
      pendingWebhook: true,
    };
  }

  /**
   * Requests an upgrade/downgrade between paid plans by switching the billed
   * price. The effective plan changes only when the verified subscription
   * webhook carries the new price ID.
   */
  async changePlan(
    userId: number,
    rawPlanId: unknown,
    context: { requestId?: string } = {},
  ): Promise<ChangePlanRequestResult> {
    this.requireBilling();
    if (typeof rawPlanId !== 'string' || !(PAID_PLAN_IDS as readonly string[]).includes(rawPlanId)) {
      throw new ValidationError('planId must be one of starter, professional, or enterprise.', [
        { path: 'planId', message: 'Choose a paid plan: starter, professional, or enterprise.' },
      ]);
    }
    const planId = rawPlanId as PaidPlanId;
    const priceId = this.config.prices[planId];
    if (!priceId) {
      throw new ConflictError(
        `The ${planId} plan is not available because no billing price is configured.`,
        'BILLING_PLAN_NOT_CONFIGURED',
      );
    }
    const stored = await this.requireLifecycleSubscription(userId);
    if (stored.planId === planId) {
      throw new ConflictError(
        'The account is already subscribed to this plan.',
        'BILLING_PLAN_UNCHANGED',
      );
    }
    const subscriptionId = stored.billingSubscriptionId as string;
    const result = await this.provider.changeSubscriptionPlan({
      billingSubscriptionId: subscriptionId,
      priceId,
      idempotencyKey: `change:${userId}:${planId}:${randomUUID()}`,
    });
    await this.auditService.record(
      'billing.plan_change_requested',
      `user:${userId}`,
      context.requestId ?? null,
      {
        provider: this.provider.name,
        subscriptionId: result.subscriptionId,
        fromPlanId: stored.planId,
        requestedPlanId: planId,
        changed: result.changed,
      },
    );
    return {
      provider: this.provider.name,
      subscriptionId: result.subscriptionId,
      requestedPlanId: planId,
      priceId: result.priceId,
      changed: result.changed,
      pendingWebhook: true,
      message: 'Plan change submitted. Your plan updates after the billing provider confirms it.',
    };
  }

  /** Creates a hosted billing-portal session for payment methods and invoices. */
  async createPortalSession(
    userId: number,
    context: { requestId?: string } = {},
  ): Promise<PortalSessionResult> {
    this.requireBilling();
    const stored = await this.storage.getSubscription(userId);
    if (!stored?.billingCustomerId) {
      throw new ConflictError(
        'No billing customer exists for this account yet. Start a subscription first.',
        'BILLING_CUSTOMER_REQUIRED',
      );
    }
    const returnUrl = this.config.portalReturnUrl ?? this.config.successUrl;
    if (!returnUrl) {
      throw new ServiceUnavailableError(
        'Billing redirect URLs are not configured.',
        'BILLING_NOT_CONFIGURED',
      );
    }
    const session = await this.provider.createPortalSession({
      billingCustomerId: stored.billingCustomerId,
      returnUrl,
      idempotencyKey: `portal:${userId}:${randomUUID()}`,
    });
    await this.auditService.record(
      'billing.portal_session_created',
      `user:${userId}`,
      context.requestId ?? null,
      { provider: this.provider.name },
    );
    return { provider: this.provider.name, url: session.url };
  }

  /** Lists billing-provider invoices for the account's billing customer. */
  async listInvoices(
    userId: number,
    input: { limit: number },
    context: { requestId?: string } = {},
  ): Promise<InvoiceListResult> {
    this.requireBilling();
    const stored = await this.storage.getSubscription(userId);
    if (!stored?.billingCustomerId) {
      return { provider: this.provider.name, items: [], total: 0 };
    }
    const items = await this.provider.listInvoices({
      billingCustomerId: stored.billingCustomerId,
      limit: input.limit,
    });
    this.logger?.info(
      { requestId: context.requestId ?? null, userId, count: items.length },
      'billing.invoices_listed',
    );
    return { provider: this.provider.name, items, total: items.length };
  }

  /** Verifies and applies a billing webhook event exactly once. */
  async handleWebhook(
    rawBody: Buffer,
    signatureHeader: string | undefined,
    context: { requestId?: string } = {},
  ): Promise<BillingWebhookResult> {
    if (!this.enabled) {
      throw new ServiceUnavailableError(
        'Billing is not configured for this deployment.',
        'BILLING_NOT_CONFIGURED',
      );
    }
    const now = this.clock();
    const verified = this.provider.verifyWebhook({
      rawBody,
      signatureHeader,
      nowMs: now.getTime(),
    });
    const mapped = await this.mapEvent(verified, now);
    const inserted = await this.storage.applyBillingEvent({
      event: {
        eventId: verified.eventId,
        provider: this.provider.name,
        eventType: verified.eventType,
        accountId: mapped.accountId,
        receivedAt: now.toISOString(),
      },
      ...(mapped.subscription ? { subscription: mapped.subscription } : {}),
    });

    if (inserted) {
      await this.auditService.record(
        'billing.event_processed',
        mapped.accountId,
        context.requestId ?? null,
        {
          eventId: verified.eventId,
          eventType: verified.eventType,
          ...(mapped.subscription
            ? { planId: mapped.subscription.planId, status: mapped.subscription.status }
            : {}),
        },
      );
      this.logger?.info(
        {
          requestId: context.requestId ?? null,
          eventId: verified.eventId,
          eventType: verified.eventType,
          accountId: mapped.accountId,
          applied: Boolean(mapped.subscription),
        },
        'billing.event_processed',
      );
    } else {
      this.logger?.info(
        { requestId: context.requestId ?? null, eventId: verified.eventId, eventType: verified.eventType },
        'billing.event_duplicate',
      );
    }
    return {
      received: true,
      processed: inserted,
      duplicate: !inserted,
      eventId: verified.eventId,
      eventType: verified.eventType,
    };
  }

  /**
   * Maps a verified provider event to a subscription change.
   *
   * Plan selection is driven by the billed price ID when prices are configured
   * so metadata alone can never upgrade an account to a plan it is not paying
   * for. Events that do not describe a subscription are recorded for
   * idempotency but do not change entitlements.
   */
  private async mapInvoiceEvent(event: VerifiedBillingEvent, now: Date): Promise<MappedEvent> {
    const object = event.data;
    const customerId = readString(object.customer);
    if (!customerId) {
      return { accountId: null };
    }
    const existing = await this.storage.findSubscriptionByBillingCustomerId(
      this.provider.name,
      customerId,
    );
    if (!existing || !existing.billingSubscriptionId) {
      return { accountId: null };
    }
    const accountId = `user:${existing.userId}`;
    // A canceled subscription is never revived by a late invoice event.
    if (existing.status === 'canceled') {
      return { accountId };
    }
    if (event.eventType === 'invoice.payment_failed') {
      if (existing.status === 'past_due') {
        return { accountId };
      }
      return {
        accountId,
        subscription: {
          userId: existing.userId,
          planId: existing.planId,
          status: 'past_due',
          billingProvider: this.provider.name,
          billingCustomerId: existing.billingCustomerId,
          billingSubscriptionId: existing.billingSubscriptionId,
          currentPeriodStart: existing.currentPeriodStart,
          currentPeriodEnd: existing.currentPeriodEnd,
          cancelAtPeriodEnd: existing.cancelAtPeriodEnd,
          now: now.toISOString(),
        },
      };
    }
    // invoice.paid: recover a past-due or incomplete subscription.
    if (existing.status === 'active') {
      return { accountId };
    }
    return {
      accountId,
      subscription: {
        userId: existing.userId,
        planId: existing.planId,
        status: 'active',
        billingProvider: this.provider.name,
        billingCustomerId: existing.billingCustomerId,
        billingSubscriptionId: existing.billingSubscriptionId,
        currentPeriodStart: existing.currentPeriodStart,
        currentPeriodEnd: existing.currentPeriodEnd,
        cancelAtPeriodEnd: existing.cancelAtPeriodEnd,
        now: now.toISOString(),
      },
    };
  }

  private async mapEvent(event: VerifiedBillingEvent, now: Date): Promise<MappedEvent> {
    if (INVOICE_EVENT_TYPES.has(event.eventType)) {
      return this.mapInvoiceEvent(event, now);
    }
    if (!SUBSCRIPTION_EVENT_TYPES.has(event.eventType)) {
      return { accountId: null };
    }
    const object = event.data;
    const billingSubscriptionId = readString(object.id);
    if (!billingSubscriptionId) {
      return { accountId: null };
    }
    const existing = await this.storage.findSubscriptionByBillingId(
      this.provider.name,
      billingSubscriptionId,
    );
    const metadata = readMetadata(object);
    let userId = existing?.userId ?? readPositiveInt(metadata.user_id);
    if (userId === null) {
      return { accountId: null };
    }
    if (!existing) {
      const user = await this.storage.getUserById(userId);
      if (!user) {
        return { accountId: null };
      }
    }

    const priceIds = extractPriceIds(object);
    let mappedPlan: PlanId | undefined;
    for (const plan of PAID_PLAN_IDS) {
      const configuredPrice = this.config.prices[plan];
      if (configuredPrice && priceIds.includes(configuredPrice)) {
        mappedPlan = plan;
        break;
      }
    }
    if (!mappedPlan && Object.keys(this.config.prices).length === 0) {
      const metadataPlan = metadata.plan_id;
      if (typeof metadataPlan === 'string' && (PLAN_IDS as readonly string[]).includes(metadataPlan)) {
        mappedPlan = metadataPlan as PlanId;
      }
    }
    const planId: PlanId = mappedPlan ?? existing?.planId ?? 'free';

    const rawStatus = typeof object.status === 'string' ? object.status : '';
    const status = normalizeStripeStatus(rawStatus, event.eventType);
    const customerId = readString(object.customer);
    const currentPeriodStart =
      unixSecondsToIso(object.current_period_start) ?? existing?.currentPeriodStart ?? null;
    const currentPeriodEnd =
      unixSecondsToIso(object.current_period_end) ?? existing?.currentPeriodEnd ?? null;
    const cancelAtPeriodEnd =
      typeof object.cancel_at_period_end === 'boolean'
        ? object.cancel_at_period_end
        : (existing?.cancelAtPeriodEnd ?? false);

    userId = existing?.userId ?? (userId as number);
    return {
      accountId: `user:${userId}`,
      subscription: {
        userId,
        planId,
        status,
        billingProvider: this.provider.name,
        billingCustomerId: customerId ?? existing?.billingCustomerId ?? null,
        billingSubscriptionId,
        currentPeriodStart,
        currentPeriodEnd,
        cancelAtPeriodEnd,
        now: now.toISOString(),
      },
    };
  }
}
