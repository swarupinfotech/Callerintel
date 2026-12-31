import { systemClock, type Clock } from '../utils/clock';
import { QuotaExceededError, ValidationError } from '../utils/errors';
import type { Storage } from '../database/storage.interface';
import { utcMonthBounds } from './subscription.service';

export interface QuotaConsumption {
  limit: number;
  used: number;
  remaining: number;
  resetAt: string;
  /** Present when the principal is governed by a monthly plan quota. */
  monthly?: {
    limit: number;
    used: number;
    remaining: number;
    resetAt: string;
  };
}

export interface QuotaConsumeContext {
  /** Billing account (`user:<id>`) whose monthly plan quota also applies. */
  billingAccountId?: string;
  /** Monthly lookup allowance for the account's effective plan. */
  monthlyLimit?: number;
}

/**
 * Persistent lookup quota. Every credential has a daily ceiling; credentials
 * owned by a SaaS account additionally consume from that account's monthly
 * plan allowance. Daily and monthly buckets are consumed atomically in the
 * database, so restarts and multiple API instances sharing a database cannot
 * over-grant quota.
 */
export class QuotaService {
  private readonly storage: Storage;
  private readonly dailyLimit: number;
  private readonly clock: Clock;

  constructor(options: { storage: Storage; dailyLimit: number; clock?: Clock }) {
    if (!Number.isInteger(options.dailyLimit) || options.dailyLimit < 1) {
      throw new Error('Daily lookup quota must be a positive integer.');
    }
    this.storage = options.storage;
    this.dailyLimit = options.dailyLimit;
    this.clock = options.clock ?? systemClock;
  }

  async consume(
    principalId: string,
    amount: number,
    context: QuotaConsumeContext = {},
  ): Promise<QuotaConsumption> {
    if (!Number.isInteger(amount) || amount < 1) {
      throw new ValidationError('Quota consumption amount must be a positive integer.');
    }
    const now = this.clock();
    const day = now.toISOString().slice(0, 10);
    const resetAt = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
    ).toISOString();

    const monthlyEnabled =
      typeof context.billingAccountId === 'string' &&
      context.billingAccountId.length > 0 &&
      context.monthlyLimit !== undefined &&
      Number.isInteger(context.monthlyLimit) &&
      context.monthlyLimit >= 1;

    if (!monthlyEnabled) {
      const result = await this.storage.consumeUsage({
        principalId,
        day,
        amount,
        limit: this.dailyLimit,
      });
      if (!result.allowed) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((Date.parse(resetAt) - now.getTime()) / 1_000),
        );
        throw new QuotaExceededError(
          'Daily lookup quota exceeded for this credential.',
          retryAfterSeconds,
          {
            scope: 'daily',
            limit: result.limit,
            used: result.used,
            requested: amount,
            resetAt,
          },
        );
      }
      return {
        limit: result.limit,
        used: result.used,
        remaining: Math.max(0, result.limit - result.used),
        resetAt,
      };
    }

    const monthlyLimit = context.monthlyLimit as number;
    const month = utcMonthBounds(now).month;
    const monthlyResetAt = utcMonthBounds(now).periodEnd;
    const result = await this.storage.consumeQuota({
      principalId,
      day,
      dailyLimit: this.dailyLimit,
      month,
      accountId: context.billingAccountId as string,
      monthlyLimit,
      amount,
    });

    if (!result.allowed) {
      if (result.deniedBy === 'monthly') {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((Date.parse(monthlyResetAt) - now.getTime()) / 1_000),
        );
        throw new QuotaExceededError(
          'Monthly lookup quota exceeded for your plan. Upgrade your plan or wait for the monthly reset.',
          retryAfterSeconds,
          {
            scope: 'monthly',
            limit: monthlyLimit,
            used: result.monthlyUsed ?? 0,
            requested: amount,
            resetAt: monthlyResetAt,
          },
          'MONTHLY_QUOTA_EXCEEDED',
        );
      }
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((Date.parse(resetAt) - now.getTime()) / 1_000),
      );
      throw new QuotaExceededError('Daily lookup quota exceeded for this credential.', retryAfterSeconds, {
        scope: 'daily',
        limit: result.dailyLimit,
        used: result.dailyUsed,
        requested: amount,
        resetAt,
      });
    }

    return {
      limit: result.dailyLimit,
      used: result.dailyUsed,
      remaining: Math.max(0, result.dailyLimit - result.dailyUsed),
      resetAt,
      monthly: {
        limit: monthlyLimit,
        used: result.monthlyUsed ?? 0,
        remaining: Math.max(0, monthlyLimit - (result.monthlyUsed ?? 0)),
        resetAt: monthlyResetAt,
      },
    };
  }
}
