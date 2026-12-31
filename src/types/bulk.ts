import type { LookupResult, PhoneInfo } from './caller';
import type { PublicErrorShape } from '../utils/errors';

export const BULK_MAX_NUMBERS_PER_BATCH = 30;
export const BULK_MAX_CONCURRENCY = 10;

export type BulkEntryStatus = 'success' | 'not_found' | 'invalid' | 'duplicate' | 'error';

interface BulkEntryBase {
  /** Zero-based position in the original input array. */
  index: number;
  /** Original input as submitted (trimmed around the whole value by validation). */
  input: string;
}

export interface BulkInvalidEntry extends BulkEntryBase {
  status: 'invalid';
  error: PublicErrorShape;
}

export interface BulkDuplicateEntry extends BulkEntryBase {
  status: 'duplicate';
  duplicateOf: number;
  phone: PhoneInfo;
}

export interface BulkLookupEntry extends BulkEntryBase {
  status: 'success' | 'not_found';
  phone: PhoneInfo;
  result: LookupResult;
}

export interface BulkErrorEntry extends BulkEntryBase {
  status: 'error';
  phone: PhoneInfo;
  error: PublicErrorShape;
}

export type BulkEntry = BulkInvalidEntry | BulkDuplicateEntry | BulkLookupEntry | BulkErrorEntry;

export interface BulkSummary {
  requested: number;
  unique: number;
  success: number;
  notFound: number;
  invalid: number;
  duplicate: number;
  errors: number;
}

export interface BulkSearchInput {
  numbers: string[];
  /** Size of each internally processed batch. Must be between 1 and 30. */
  batchSize?: number;
  /** Maximum in-flight provider lookups per batch. Must be between 1 and 10. */
  concurrency?: number;
}

export interface BulkProgress {
  batchId: string;
  processed: number;
  total: number;
  percentage: number;
  summary: BulkSummary;
}

export interface BulkSearchContext {
  principalId?: string;
  requestId?: string;
  source?: 'api' | 'cli' | 'sdk';
  onProgress?: (progress: BulkProgress) => void;
}

export interface BulkSearchResult {
  batchId: string;
  startedAt: string;
  completedAt: string;
  batchSize: number;
  concurrency: number;
  totalBatches: number;
  provider: {
    name: string;
    simulated: boolean;
  };
  summary: BulkSummary;
  /** One entry per input, in the same order as the input array. */
  results: BulkEntry[];
}
