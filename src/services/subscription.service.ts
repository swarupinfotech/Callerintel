import { systemClock, type Clock } from '../utils/clock';
import type { Storage } from '../database/storage.interface';
import type { SubscriptionsConfig } from '../types/config';
import {
  PAID_PLAN_IDS,
  PLAN_IDS,
  type PlanEntitlements,
  type PlanId,
  type PlanUsageSummary,
  type SubscriptionRecord,
} from '../types/billing';

export function isPlanId(value: unknown): value is PlanId {
  return typeof value === 'string' && (PLAN_IDS as readonly string[]).includes(value);
}

export function isPaidPlanId(value: unknown): boolean {
  return typeof value === 'string' && (PAID_PLAN_IDS as readonly string[]).includes(value);
}

/** Parses a billing account id (`user:<id>`) into its numeric user id. */
export function parseBillingAccountId(accountId: string | undefined): number | null {
  if (typeof accountId !== 'string') {
    return null;
  }
  const match = /^user:([1-9]\d{0,15})$/.exec(accountId);
  if (!match || !match[1]) {
    return null;
  }
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** UTC calendar month key (`YYYY-MM`) used for monthly usage buckets. */
export function utcMonthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Inclusive start / exclusive end of the UTC calendar month containing `date`. */
export function utcMonthBounds(date: Date): { month: string; periodStart: string; periodEnd: string } {
  const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  const end = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
  return {
    month: utcMonthKey(date),
    periodStart: new Date(start).toISOString(),
    periodEnd: new Date(end).toISOString(),
  };
}

/**
 * Resolves effective plan entitlements from subscription state.
 *
 * A subscription grants its paid plan only while its status is `active`
 * (`trialing` is normalized to `active` by the billing adapter). Past-due,
 * canceled, and incomplete subscriptions fall back to the Free plan. Accounts
 * without any subscription row use the configured default plan (Free unless
 * the operator explicitly changed it).
 */
export class SubscriptionService {
  private readonly storage: Storage;
  private readonly config: SubscriptionsConfig;
  private readonly clock: Clock;

  constructor(options: { storage: Storage; config: SubscriptionsConfig; clock?: Clock }) {
    this.storage = options.storage;
    this.config = options.config;
    this.clock = options.clock ?? systemClock;
  }

  getPlan(planId: PlanId): PlanEntitlements {
    return this.config.plans[planId];
  }

  get defaultPlan(): PlanEntitlements {
    return this.config.plans[this.config.defaultPlan];
  }

  /** Stored subscription row, or null when the account has none. */
  async getStoredSubscription(userId: number): Promise<SubscriptionRecord | null> {
    return this.storage.getSubscription(userId);
  }

  /**
   * Effective subscription view. Accounts without a row are presented as an
   * active subscription on the deployment's default plan.
   */
  async getSubscription(userId: number): Promise<SubscriptionRecord> {
    const stored = await this.storage.getSubscription(userId);
    if (stored) {
      return stored;
    }
    const nowIso = this.clock().toISOString();
    return {
      userId,
      planId: this.config.defaultPlan,
      status: 'active',
      billingProvider: 'none',
      billingCustomerId: null,
      billingSubscriptionId: null,
      currentPeriodStart: null,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  async getEffectivePlan(userId: number): Promise<PlanEntitlements> {
    const stored = await this.storage.getSubscription(userId);
    if (!stored) {
      return this.defaultPlan;
    }
    if (stored.status === 'active') {
      return this.config.plans[stored.planId] ?? this.config.plans.free;
    }
    return this.config.plans.free;
  }

  /**
   * Resolves the plan that governs a principal's monthly quota and rate
   * limits. Legacy API keys with no owning billing account return null and
   * keep the deployment-wide limits.
   */
  async getPlanForBillingAccount(billingAccountId: string | undefined): Promise<PlanEntitlements | null> {
    const userId = parseBillingAccountId(billingAccountId);
    if (userId === null) {
      return null;
    }
    return this.getEffectivePlan(userId);
  }

  /** Plan, effective subscription, and current-month usage for the usage dashboard. */
  async getSummary(userId: number): Promise<PlanUsageSummary> {
    const now = this.clock();
    const nowIso = now.toISOString();
    const stored = await this.storage.getSubscription(userId);
    const plan = await this.getEffectivePlan(userId);
    const subscription = stored ?? (await this.getSubscription(userId));
    const { month, periodStart, periodEnd } = utcMonthBounds(now);
    const accountId = `user:${userId}`;
    const snapshot = await this.storage.getUsageSnapshot({
      principalId: accountId,
      day: nowIso.slice(0, 10),
      accountId,
      month,
    });
    const monthlyUsed = snapshot.monthlyUsed ?? 0;
    return {
      plan,
      subscription,
      month,
      monthlyUsed,
      monthlyLimit: plan.monthlyLookups,
      monthlyRemaining: Math.max(0, plan.monthlyLookups - monthlyUsed),
      periodStart,
      periodEnd,
      resetsAt: periodEnd,
      rateLimits: plan.rateLimits,
    };
  }
}
