import type { PaidPlanId } from '../types/billing';

export interface CreateCheckoutSessionInput {
  userId: number;
  planId: PaidPlanId;
  /** Provider-side recurring price identifier configured by the operator. */
  priceId: string;
  successUrl: string;
  cancelUrl: string;
  /** Optional provider idempotency key so retries do not create duplicate sessions. */
  idempotencyKey?: string;
}

export interface ProviderCheckoutSession {
  sessionId: string;
  checkoutUrl: string;
  expiresAt: string | null;
}

export interface UpdateSubscriptionInput {
  billingSubscriptionId: string;
  /** When true the subscription cancels at period end; false resumes it. */
  cancelAtPeriodEnd: boolean;
  idempotencyKey: string;
}

export interface CancelSubscriptionInput {
  billingSubscriptionId: string;
  idempotencyKey: string;
}

export interface ProviderSubscriptionUpdate {
  subscriptionId: string;
  cancelAtPeriodEnd: boolean;
  status: string | null;
}

export interface ChangeSubscriptionPlanInput {
  billingSubscriptionId: string;
  priceId: string;
  idempotencyKey: string;
}

export interface ProviderSubscriptionPlanUpdate {
  subscriptionId: string;
  priceId: string;
  changed: boolean;
}

export interface CreatePortalSessionInput {
  billingCustomerId: string;
  returnUrl: string;
  idempotencyKey: string;
}

export interface ProviderPortalSession {
  url: string;
}

export interface ListInvoicesInput {
  billingCustomerId: string;
  limit: number;
}

export interface ProviderInvoice {
  id: string;
  number: string | null;
  status: string;
  currency: string;
  /** Minor currency units (for example cents), exactly as reported by the provider. */
  amountDue: number;
  amountPaid: number;
  createdAt: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  hostedInvoiceUrl: string | null;
}

/** A billing-provider event whose authenticity has been verified. */
export interface VerifiedBillingEvent {
  eventId: string;
  eventType: string;
  /** The provider's event object payload (`data.object`). */
  data: Record<string, unknown>;
}

export interface VerifyWebhookInput {
  rawBody: Buffer;
  signatureHeader: string | undefined;
  /** Epoch milliseconds from the application clock. */
  nowMs: number;
}

/**
 * Documented billing-provider integration contract. Implementations must
 * verify webhook signatures against the raw request body before any event is
 * trusted. Paid entitlements are only ever changed from verified webhook
 * events — never from a browser redirect, a checkout return URL, or an
 * outbound provider API call.
 */
export interface BillingProvider {
  readonly name: 'stripe';
  createCheckoutSession(input: CreateCheckoutSessionInput): Promise<ProviderCheckoutSession>;
  /** Schedules cancellation at period end or resumes a subscription that was set to cancel. */
  updateSubscriptionCancelState(
    input: UpdateSubscriptionInput,
  ): Promise<ProviderSubscriptionUpdate>;
  /** Cancels a subscription immediately. Entitlements drop only after the verified webhook. */
  cancelSubscriptionImmediately(
    input: CancelSubscriptionInput,
  ): Promise<ProviderSubscriptionUpdate>;
  /** Changes the subscription's recurring price. Entitlements change only on webhook. */
  changeSubscriptionPlan(
    input: ChangeSubscriptionPlanInput,
  ): Promise<ProviderSubscriptionPlanUpdate>;
  createPortalSession(input: CreatePortalSessionInput): Promise<ProviderPortalSession>;
  listInvoices(input: ListInvoicesInput): Promise<ProviderInvoice[]>;
  verifyWebhook(input: VerifyWebhookInput): VerifiedBillingEvent;
}
