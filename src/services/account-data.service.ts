import type { AccountService } from '../auth/account.service';
import type { ApiKeyService } from '../auth/api-key.service';
import type { ApiKeyMetadata } from '../types/auth';
import type { Storage } from '../database/storage.interface';
import type { DailyUsagePoint, LookupHistoryStatus } from '../database/storage.interface';
import { systemClock, type Clock } from '../utils/clock';
import type { MfaStatus } from './mfa.service';
import type { HistoryPage, HistoryService } from './history.service';
import type { SubscriptionService } from './subscription.service';
import { NotFoundError } from '../utils/errors';
import type { AuditEventRecord } from '../database/storage.interface';

const MS_PER_DAY = 86_400_000;

export interface UsageHistory {
  from: string;
  to: string;
  days: number;
  totalUsed: number;
  items: DailyUsagePoint[];
}

export interface SecurityEventItem {
  id: number;
  eventType: string;
  requestId: string | null;
  detail: Record<string, unknown> | null;
  createdAt: string;
}

export interface SecurityEventPage {
  items: SecurityEventItem[];
  total: number;
  limit: number;
  offset: number;
}

export interface AccountExport {
  exportedAt: string;
  formatVersion: 1;
  account: {
    id: number;
    identifierMasked: string;
    role: string;
    createdAt: string;
    lastLoginAt: string | null;
    emailVerifiedAt: string | null;
    mfa: MfaStatus | { enabled: boolean; available: false };
  };
  plan: Awaited<ReturnType<SubscriptionService['getSummary']>>;
  usageHistory: UsageHistory;
  requestHistory: HistoryPage;
  apiKeys: { items: ApiKeyMetadata[]; total: number };
  sessions: Awaited<ReturnType<AccountService['listSessions']>>;
  securityEvents: SecurityEventPage;
}

export interface AccountDataServiceOptions {
  storage: Storage;
  accountService: AccountService;
  apiKeyService: ApiKeyService;
  subscriptionService: SubscriptionService;
  historyService: HistoryService;
  clock?: Clock;
  getMfaStatus?: (userId: number) => Promise<MfaStatus>;
}

function dayString(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function csvCell(value: string | number): string {
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * Self-service account analytics and data portability. Every query derives its
 * principal list from the authenticated account (the user principal plus API
 * keys it owns), so one account can never read another account's usage,
 * request history, or security events.
 */
export class AccountDataService {
  private readonly storage: Storage;
  private readonly accountService: AccountService;
  private readonly apiKeyService: ApiKeyService;
  private readonly subscriptionService: SubscriptionService;
  private readonly historyService: HistoryService;
  private readonly clock: Clock;
  private readonly getMfaStatus: ((userId: number) => Promise<MfaStatus>) | undefined;

  constructor(options: AccountDataServiceOptions) {
    this.storage = options.storage;
    this.accountService = options.accountService;
    this.apiKeyService = options.apiKeyService;
    this.subscriptionService = options.subscriptionService;
    this.historyService = options.historyService;
    this.clock = options.clock ?? systemClock;
    this.getMfaStatus = options.getMfaStatus;
  }

  private async accountPrincipals(userId: number): Promise<string[]> {
    const keys = await this.storage.listApiKeysByOwner(userId);
    return [`user:${userId}`, ...keys.map((key) => `apiKey:${key.id}`)];
  }

  /** Daily lookup totals over a trailing window, with zero-filled missing days. */
  async getUsageHistory(userId: number, days: number): Promise<UsageHistory> {
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      throw new Error('days must be an integer between 1 and 365.');
    }
    const nowMs = this.clock().getTime();
    const todayMs = Date.UTC(
      new Date(nowMs).getUTCFullYear(),
      new Date(nowMs).getUTCMonth(),
      new Date(nowMs).getUTCDate(),
    );
    const fromMs = todayMs - (days - 1) * MS_PER_DAY;
    const from = dayString(fromMs);
    const to = dayString(todayMs);
    const principals = await this.accountPrincipals(userId);
    const recorded = await this.storage.listDailyUsage(principals, from, to);
    const byDay = new Map(recorded.map((point) => [point.day, point.used]));
    const items: DailyUsagePoint[] = [];
    let totalUsed = 0;
    for (let ms = fromMs; ms <= todayMs; ms += MS_PER_DAY) {
      const day = dayString(ms);
      const used = byDay.get(day) ?? 0;
      totalUsed += used;
      items.push({ day, used });
    }
    return { from, to, days, totalUsed, items };
  }

  /** CSV representation of daily usage safe for spreadsheet import. */
  async getUsageHistoryCsv(userId: number, days: number): Promise<string> {
    const history = await this.getUsageHistory(userId, days);
    const lines = ['day,used'];
    for (const point of history.items) {
      lines.push(`${csvCell(point.day)},${csvCell(point.used)}`);
    }
    return `${lines.join('\r\n')}\r\n`;
  }

  /** Unified request history across the account and all API keys it owns. */
  async getRequestHistory(
    userId: number,
    query: { limit: number; offset: number; status?: LookupHistoryStatus },
  ): Promise<HistoryPage> {
    const principals = await this.accountPrincipals(userId);
    return this.historyService.listForPrincipals(principals, query);
  }

  /** Recent security-relevant audit events attributed to this user account. */
  async getSecurityEvents(
    userId: number,
    query: { limit: number; offset: number },
  ): Promise<SecurityEventPage> {
    const now = this.clock().toISOString();
    const page = await this.storage.listAuditEvents({
      principalId: `user:${userId}`,
      limit: query.limit,
      offset: query.offset,
      now,
    });
    return {
      items: page.items.map((event: AuditEventRecord) => ({
        id: event.id,
        eventType: event.eventType,
        requestId: event.requestId,
        detail: event.detail,
        createdAt: event.createdAt,
      })),
      total: page.total,
      limit: query.limit,
      offset: query.offset,
    };
  }

  /**
   * Complete self-service export of account metadata, usage, history, keys,
   * sessions, and security events. Secrets (password hashes, API key hashes,
   * session token hashes, TOTP seeds) are never included.
   */
  async exportAccount(userId: number, currentTokenHash?: string): Promise<AccountExport> {
    const user = await this.storage.getUserById(userId);
    if (!user) {
      throw new NotFoundError('Account was not found.');
    }
    const [plan, usageHistory, requestHistory, apiKeys, sessions, securityEvents] =
      await Promise.all([
        this.subscriptionService.getSummary(userId),
        this.getUsageHistory(userId, 90),
        this.getRequestHistory(userId, { limit: 1000, offset: 0 }),
        this.apiKeyService.listForUser(userId),
        this.accountService.listSessions(userId, currentTokenHash),
        this.getSecurityEvents(userId, { limit: 1000, offset: 0 }),
      ]);
    const mfa = this.getMfaStatus
      ? await this.getMfaStatus(userId)
      : { enabled: false, available: false as const };
    return {
      exportedAt: this.clock().toISOString(),
      formatVersion: 1,
      account: {
        id: user.id,
        identifierMasked: user.identifierMasked,
        role: user.role,
        createdAt: user.createdAt,
        lastLoginAt: user.lastLoginAt,
        emailVerifiedAt: user.emailVerifiedAt ?? null,
        mfa,
      },
      plan,
      usageHistory,
      requestHistory,
      apiKeys: { items: apiKeys, total: apiKeys.length },
      sessions,
      securityEvents,
    };
  }
}
