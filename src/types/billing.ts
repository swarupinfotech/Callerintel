/** Subscription plans and billing-provider contracts. */

export const PLAN_IDS = ['free', 'starter', 'professional', 'enterprise'] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export const PAID_PLAN_IDS = ['starter', 'professional', 'enterprise'] as const;
export type PaidPlanId = (typeof PAID_PLAN_IDS)[number];

export const SUBSCRIPTION_STATUSES = ['active', 'past_due', 'canceled', 'incomplete'] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

export type BillingProviderName = 'disabled' | 'stripe';

export type PlanRateLimits = {
  searchPerMinute: number;
  bulkPerMinute: number;
  historyPerMinute: number;
  adminPerMinute: number;
};

export interface PlanEntitlements {
  id: PlanId;
  name: string;
  /** Monthly lookup units. Bulk requests consume one unit per submitted entry. */
  monthlyLookups: number;
  /** Maximum active durable API keys an account on this plan may own. */
  maxApiKeys: number;
  /** Per-credential requests per minute applied to account-owned credentials. */
  rateLimits: PlanRateLimits;
}

export interface SubscriptionRecord {
  userId: number;
  planId: PlanId;
  status: SubscriptionStatus;
  billingProvider: string;
  billingCustomerId: string | null;
  billingSubscriptionId: string | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertSubscriptionInput {
  userId: number;
  planId: PlanId;
  status: SubscriptionStatus;
  billingProvider: string;
  billingCustomerId: string | null;
  billingSubscriptionId: string | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  now: string;
}

export interface BillingEventRecordInput {
  eventId: string;
  provider: string;
  eventType: string;
  accountId: string | null;
  receivedAt: string;
}

export interface PlanUsageSummary {
  plan: PlanEntitlements;
  subscription: SubscriptionRecord;
  month: string;
  monthlyUsed: number;
  monthlyLimit: number;
  monthlyRemaining: number;
  periodStart: string;
  periodEnd: string;
  resetsAt: string;
  rateLimits: PlanRateLimits;
}

export interface CheckoutSessionResult {
  provider: 'stripe';
  planId: PaidPlanId;
  checkoutUrl: string;
  sessionId: string;
  expiresAt: string | null;
}
