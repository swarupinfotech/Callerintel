import type { BulkEntry, BulkSearchResult } from '../types/bulk';
import type { LookupResult } from '../types/caller';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Unwraps the REST envelope `{ success: true, data, meta }` for tabular/text output. */
export function unwrapEnvelope(data: unknown): unknown {
  if (isRecord(data) && data.success === true && 'data' in data && 'meta' in data) {
    return data.data;
  }
  return data;
}

export function isLookupResultLike(value: unknown): value is LookupResult {
  if (!isRecord(value)) {
    return false;
  }
  return (
    (value.status === 'found' || value.status === 'not_found') &&
    isRecord(value.phone) &&
    typeof value.phone.e164 === 'string' &&
    isRecord(value.provider) &&
    typeof value.provider.name === 'string' &&
    typeof value.disclaimer === 'string'
  );
}

export function isBulkResultLike(value: unknown): value is BulkSearchResult {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.batchId === 'string' &&
    Array.isArray(value.results) &&
    isRecord(value.summary) &&
    isRecord(value.provider) &&
    typeof value.provider.name === 'string'
  );
}

export function isBulkEntryLike(value: unknown): value is BulkEntry {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.index === 'number' &&
    typeof value.input === 'string' &&
    typeof value.status === 'string'
  );
}

export interface HistoryPageLike {
  items: Array<{
    id: number;
    numberMasked: string;
    status: string;
    provider: string;
    confidence: { score: number; level: string } | null;
    batchId: string | null;
    lookedUpAt: string;
    expiresAt: string;
  }>;
  total: number;
  limit: number;
  offset: number;
}

export function isHistoryPageLike(value: unknown): value is HistoryPageLike {
  if (!isRecord(value)) {
    return false;
  }
  if (!Array.isArray(value.items) || !isRecord(value)) {
    return false;
  }
  const hasPaging =
    typeof value.total === 'number' && typeof value.limit === 'number' && typeof value.offset === 'number';
  if (!hasPaging) {
    return false;
  }
  if (value.items.length === 0) {
    return true;
  }
  return value.items.every((item) => isRecord(item) && typeof item.numberMasked === 'string');
}
