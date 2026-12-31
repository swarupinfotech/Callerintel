import { MS_PER_DAY, systemClock, type Clock } from '../utils/clock';
import type { Logger } from '../utils/logger';
import type { Storage } from '../database/storage.interface';

export function serializeError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    const shaped: Record<string, unknown> = { name: error.name, message: error.message };
    if ('code' in error && typeof (error as { code?: unknown }).code === 'string') {
      shaped.code = (error as { code: string }).code;
    }
    return shaped;
  }
  return { message: String(error) };
}

/**
 * Append-only audit trail for security-relevant events. Audit records contain
 * pseudonymous principals and non-identifying metadata only. A failed audit
 * write is logged and does not take down the request path, but it is never
 * silently ignored.
 */
export class AuditService {
  private readonly storage: Storage;
  private readonly retentionDays: number;
  private readonly clock: Clock;
  private readonly logger: Logger | undefined;

  constructor(options: {
    storage: Storage;
    retentionDays: number;
    clock?: Clock;
    logger?: Logger;
  }) {
    if (!Number.isInteger(options.retentionDays) || options.retentionDays < 1) {
      throw new Error('Audit retentionDays must be a positive integer.');
    }
    this.storage = options.storage;
    this.retentionDays = options.retentionDays;
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger;
  }

  async record(
    eventType: string,
    principalId: string | null,
    requestId: string | null,
    detail: Record<string, unknown> = {},
  ): Promise<void> {
    const now = this.clock();
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + this.retentionDays * MS_PER_DAY).toISOString();
    try {
      await this.storage.insertAuditEvent({
        eventType,
        principalId,
        requestId,
        detail,
        createdAt,
        expiresAt,
      });
    } catch (error) {
      this.logger?.error(
        { err: serializeError(error), eventType, requestId },
        'audit.write_failed',
      );
    }
  }
}
