import { randomUUID } from 'node:crypto';
import {
  BULK_MAX_CONCURRENCY,
  BULK_MAX_NUMBERS_PER_BATCH,
  type BulkEntry,
  type BulkProgress,
  type BulkSearchContext,
  type BulkSearchInput,
  type BulkSearchResult,
  type BulkSummary,
} from '../types/bulk';
import type { LookupContext, PhoneInfo } from '../types/caller';
import { ConfigurationError, ValidationError, toPublicError } from '../utils/errors';
import { systemClock, type Clock } from '../utils/clock';
import type { Logger } from '../utils/logger';
import { resolveRequestId } from '../utils/request-id';
import { bulkSearchInputSchema, parseInput } from '../validators/schemas';
import type { AuditService } from './audit.service';
import { serializeError } from './audit.service';
import type { LookupService } from './lookup.service';

export interface BulkServiceOptions {
  lookup: LookupService;
  logger: Logger;
  defaultBatchSize: number;
  defaultConcurrency: number;
  maxNumbers: number;
  clock?: Clock;
  auditService?: AuditService;
  /** Test seam for deterministic batch IDs. */
  generateBatchId?: () => string;
}

export interface BulkProgressListenerContext extends BulkSearchContext {
  onProgress?: (progress: BulkProgress) => void;
}

interface LookupTask {
  index: number;
  input: string;
  phone: PhoneInfo;
}

/**
 * Bulk lookup orchestration with validation, duplicate detection, bounded
 * batching (hard maximum 30 per batch), bounded per-batch concurrency,
 * progress reporting, and per-item error isolation.
 *
 * Retries and outbound provider pacing belong to the DataProvider adapter, so
 * every lookup in a batch goes through the same retry/rate-limit policy.
 */
export class BulkService {
  private readonly lookup: LookupService;
  private readonly logger: Logger;
  private readonly defaultBatchSize: number;
  private readonly defaultConcurrency: number;
  private readonly maxNumbers: number;
  private readonly clock: Clock;
  private readonly auditService: AuditService | undefined;
  private readonly generateBatchId: () => string;

  constructor(options: BulkServiceOptions) {
    if (
      !Number.isInteger(options.defaultBatchSize) ||
      options.defaultBatchSize < 1 ||
      options.defaultBatchSize > BULK_MAX_NUMBERS_PER_BATCH
    ) {
      throw new ConfigurationError(
        `defaultBatchSize must be an integer between 1 and ${BULK_MAX_NUMBERS_PER_BATCH}.`,
      );
    }
    if (
      !Number.isInteger(options.defaultConcurrency) ||
      options.defaultConcurrency < 1 ||
      options.defaultConcurrency > BULK_MAX_CONCURRENCY
    ) {
      throw new ConfigurationError(
        `defaultConcurrency must be an integer between 1 and ${BULK_MAX_CONCURRENCY}.`,
      );
    }
    if (!Number.isInteger(options.maxNumbers) || options.maxNumbers < 1 || options.maxNumbers > 100_000) {
      throw new ConfigurationError('maxNumbers must be a positive integer.');
    }
    this.lookup = options.lookup;
    this.logger = options.logger;
    this.defaultBatchSize = options.defaultBatchSize;
    this.defaultConcurrency = options.defaultConcurrency;
    this.maxNumbers = options.maxNumbers;
    this.clock = options.clock ?? systemClock;
    this.auditService = options.auditService;
    this.generateBatchId = options.generateBatchId ?? randomUUID;
  }

  async bulkSearch(
    input: BulkSearchInput,
    context: BulkProgressListenerContext = {},
  ): Promise<BulkSearchResult> {
    const parsed = parseInput(bulkSearchInputSchema(this.maxNumbers), input);
    const numbers = parsed.numbers;
    const batchSize = parsed.batchSize ?? this.defaultBatchSize;
    const concurrency = parsed.concurrency ?? this.defaultConcurrency;
    const batchId = this.generateBatchId();
    const requestId = resolveRequestId(context.requestId);
    const principalId =
      typeof context.principalId === 'string' && context.principalId.length > 0
        ? context.principalId
        : 'sdk:anonymous';
    const source = context.source ?? 'sdk';
    const startedAt = this.clock().toISOString();

    const summary: BulkSummary = {
      requested: numbers.length,
      unique: 0,
      success: 0,
      notFound: 0,
      invalid: 0,
      duplicate: 0,
      errors: 0,
    };
    const entries: Array<BulkEntry | undefined> = new Array(numbers.length);
    const tasks: LookupTask[] = [];
    const firstIndexByE164 = new Map<string, number>();
    let processed = 0;

    // Pre-pass: validate, normalize, and detect duplicates before any provider call.
    for (let index = 0; index < numbers.length; index += 1) {
      const rawInput = numbers[index] as string;
      let phone: PhoneInfo;
      try {
        phone = this.lookup.parsePhone(rawInput);
      } catch (error) {
        if (error instanceof ValidationError) {
          entries[index] = {
            index,
            input: rawInput,
            status: 'invalid',
            error: {
              code: 'INVALID_PHONE_NUMBER',
              message: error.message,
            },
          };
          summary.invalid += 1;
          processed += 1;
          continue;
        }
        throw error;
      }

      const previousIndex = firstIndexByE164.get(phone.e164);
      if (previousIndex !== undefined) {
        entries[index] = {
          index,
          input: rawInput,
          status: 'duplicate',
          duplicateOf: previousIndex,
          phone,
        };
        summary.duplicate += 1;
        processed += 1;
        continue;
      }

      firstIndexByE164.set(phone.e164, index);
      tasks.push({ index, input: rawInput, phone });
      summary.unique += 1;
    }

    const totalBatches = Math.ceil(tasks.length / batchSize);
    const emitProgress = (): void => {
      if (!context.onProgress) {
        return;
      }
      const snapshot: BulkProgress = {
        batchId,
        processed,
        total: numbers.length,
        percentage: numbers.length === 0 ? 100 : Math.round((processed / numbers.length) * 100),
        summary: { ...summary },
      };
      try {
        context.onProgress(snapshot);
      } catch (error) {
        this.logger.warn(
          { requestId, batchId, errorName: serializeError(error).name },
          'bulk.progress_callback_failed',
        );
      }
    };

    // Emit an initial snapshot when validation/duplicate detection already resolved items.
    if (processed > 0) {
      emitProgress();
    }

    const lookupContextBase: LookupContext = {
      principalId,
      requestId,
      batchId,
      source,
    };

    for (let batchIndex = 0; batchIndex < totalBatches; batchIndex += 1) {
      const batch = tasks.slice(batchIndex * batchSize, (batchIndex + 1) * batchSize);
      const workerCount = Math.min(concurrency, batch.length);
      let cursor = 0;

      const worker = async (): Promise<void> => {
        for (;;) {
          const current = cursor;
          cursor += 1;
          const task = batch[current];
          if (!task) {
            return;
          }
          const entry = await this.processTask(task, lookupContextBase);
          entries[task.index] = entry;
          switch (entry.status) {
            case 'success':
              summary.success += 1;
              break;
            case 'not_found':
              summary.notFound += 1;
              break;
            case 'error':
              summary.errors += 1;
              break;
            default:
              break;
          }
          processed += 1;
          emitProgress();
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    }

    const results: BulkEntry[] = [];
    for (let index = 0; index < numbers.length; index += 1) {
      const entry = entries[index];
      if (!entry) {
        // Defensive: every input must be accounted for before returning a report.
        throw new Error(`Bulk processing did not produce a result for entry ${index}.`);
      }
      results.push(entry);
    }

    const completedAt = this.clock().toISOString();
    await this.auditService?.record('search.bulk', principalId, requestId, {
      batchId,
      requested: summary.requested,
      unique: summary.unique,
      success: summary.success,
      notFound: summary.notFound,
      invalid: summary.invalid,
      duplicate: summary.duplicate,
      errors: summary.errors,
      totalBatches,
      batchSize,
      concurrency,
      provider: this.lookup.providerName,
      simulated: this.lookup.providerSimulated,
      source,
    });
    this.logger.info(
      {
        requestId,
        batchId,
        requested: summary.requested,
        unique: summary.unique,
        success: summary.success,
        notFound: summary.notFound,
        invalid: summary.invalid,
        duplicate: summary.duplicate,
        errors: summary.errors,
        totalBatches,
        provider: this.lookup.providerName,
      },
      'bulk.completed',
    );

    return {
      batchId,
      startedAt,
      completedAt,
      batchSize,
      concurrency: Math.min(concurrency, Math.max(1, batchSize)),
      totalBatches,
      provider: {
        name: this.lookup.providerName,
        simulated: this.lookup.providerSimulated,
      },
      summary,
      results,
    };
  }

  private async processTask(task: LookupTask, context: LookupContext): Promise<BulkEntry> {
    try {
      const result = await this.lookup.search({ number: task.phone.e164 }, context);
      if (result.status === 'found') {
        return {
          index: task.index,
          input: task.input,
          status: 'success',
          phone: result.phone,
          result,
        };
      }
      return {
        index: task.index,
        input: task.input,
        status: 'not_found',
        phone: result.phone,
        result,
      };
    } catch (error) {
      if (!(error instanceof Error && 'statusCode' in error)) {
        this.logger.error(
          {
            requestId: context.requestId ?? null,
            batchId: context.batchId ?? null,
            errorName: error instanceof Error ? error.name : typeof error,
          },
          'bulk.lookup_unexpected_error',
        );
      }
      return {
        index: task.index,
        input: task.input,
        status: 'error',
        phone: task.phone,
        error: toPublicError(error),
      };
    }
  }
}
