import { systemClock, type Clock } from '../utils/clock';
import type { LookupHistoryRecord, LookupHistoryStatus, Storage } from '../database/storage.interface';
import { confidenceLevel } from '../types/caller';

export interface HistoryItem {
  id: number;
  numberMasked: string;
  status: 'found' | 'not_found' | 'error';
  provider: string;
  confidence: { score: number; level: 'high' | 'medium' | 'low' } | null;
  batchId: string | null;
  lookedUpAt: string;
  expiresAt: string;
}

export interface HistoryPage {
  items: HistoryItem[];
  total: number;
  limit: number;
  offset: number;
}

/**
 * Owner-scoped, metadata-only lookup history. Callers can only ever see
 * records written under their own principal identifier.
 */
export class HistoryService {
  private readonly storage: Storage;
  private readonly clock: Clock;

  constructor(options: { storage: Storage; clock?: Clock }) {
    this.storage = options.storage;
    this.clock = options.clock ?? systemClock;
  }

  async list(principalId: string, options: { limit: number; offset: number }): Promise<HistoryPage> {
    const now = this.clock().toISOString();
    const page = await this.storage.listLookupHistory({
      principalId,
      limit: options.limit,
      offset: options.offset,
      now,
    });
    return {
      items: page.items.map(toHistoryItem),
      total: page.total,
      limit: options.limit,
      offset: options.offset,
    };
  }

  /**
   * Account-wide request history across the account session principal and
   * every API key it owns. Callers must pass principals derived from the
   * authenticated account, never from request input.
   */
  async listForPrincipals(
    principalIds: readonly string[],
    options: { limit: number; offset: number; status?: LookupHistoryStatus },
  ): Promise<HistoryPage> {
    const now = this.clock().toISOString();
    const page = await this.storage.listLookupHistoryForPrincipals({
      principalIds,
      limit: options.limit,
      offset: options.offset,
      now,
      ...(options.status !== undefined ? { status: options.status } : {}),
    });
    return {
      items: page.items.map(toHistoryItem),
      total: page.total,
      limit: options.limit,
      offset: options.offset,
    };
  }
}

function toHistoryItem(item: LookupHistoryRecord): HistoryItem {
  return {
    id: item.id,
    numberMasked: item.numberMasked,
    status: item.status,
    provider: item.provider,
    confidence:
      item.confidence === null
        ? null
        : { score: item.confidence, level: confidenceLevel(item.confidence) },
    batchId: item.batchId,
    lookedUpAt: item.createdAt,
    expiresAt: item.expiresAt,
  };
}
