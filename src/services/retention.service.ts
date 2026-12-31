import { systemClock, type Clock } from '../utils/clock';
import type { Logger } from '../utils/logger';
import type { Storage } from '../database/storage.interface';
import { serializeError } from './audit.service';

export interface RetentionCleanupResult {
  sessions: number;
  lookupHistory: number;
  auditEvents: number;
  rateLimitBuckets: number;
}

/**
 * Enforces retention windows. Expired rows are already excluded from queries,
 * so cleanup is defense in depth that actually removes stale personal-data
 * metadata from disk.
 */
export async function runRetentionCleanup(
  storage: Storage,
  clock: Clock = systemClock,
  logger?: Logger,
): Promise<RetentionCleanupResult> {
  const nowDate = clock();
  const now = nowDate.toISOString();
  try {
    const lockoutWindowCutoff = new Date(nowDate.getTime() - 24 * 60 * 60 * 1_000).toISOString();
    const [sessions, lookupHistory, auditEvents, rateLimitBuckets, accountTokens, mfaChallenges, loginLockouts] =
      await Promise.all([
        storage.purgeExpiredSessions(now),
        storage.purgeExpiredLookupHistory(now),
        storage.purgeExpiredAuditEvents(now),
        storage.purgeExpiredRateLimitBuckets(nowDate.getTime()),
        storage.purgeExpiredAccountTokens(now),
        storage.purgeExpiredMfaChallenges(now),
        storage.purgeExpiredLoginLockouts(now, lockoutWindowCutoff),
      ]);
    const result = { sessions, lookupHistory, auditEvents, rateLimitBuckets };
    if (
      sessions + lookupHistory + auditEvents + rateLimitBuckets + accountTokens + mfaChallenges + loginLockouts >
      0
    ) {
      logger?.info(
        { ...result, accountTokens, mfaChallenges, loginLockouts },
        'retention.cleanup_completed',
      );
    }
    return result;
  } catch (error) {
    logger?.error({ err: serializeError(error) }, 'retention.cleanup_failed');
    throw error;
  }
}
