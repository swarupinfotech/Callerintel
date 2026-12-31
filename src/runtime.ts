import { randomUUID } from 'node:crypto';
import { createLogger, type Logger } from './utils/logger';
import { systemClock, type Clock } from './utils/clock';
import { RedisCircuitStore, RedisStore } from './utils/redis';
import { ConfigurationError } from './utils/errors';
import { HashingService } from './utils/hashing';
import type { AppConfig } from './types/config';
import { PhoneValidator } from './validators/phone.validator';
import { createStorage } from './database/factory';
import type { Storage } from './database/storage.interface';
import type { DataProvider } from './providers/provider.interface';
import { ProviderPool } from './providers/provider-pool';
import { createAuthProviderFromConfig } from './auth/factory';
import type { OtpAuthProvider } from './auth/auth-provider.interface';
import { createEmailProviderFromConfig } from './auth/email.factory';
import type { EmailProvider } from './auth/email-provider.interface';
import { ApiKeyService } from './auth/api-key.service';
import { AccountService } from './auth/account.service';
import { MfaService } from './services/mfa.service';
import { AccountDataService } from './services/account-data.service';
import { AuditService } from './services/audit.service';
import { DatabaseLookupObserver } from './services/lookup-observer';
import { CallerIntel } from './services/caller-intel.service';
import { AuthService } from './auth/auth.service';
import { HistoryService } from './services/history.service';
import { SubscriptionService } from './services/subscription.service';
import { BillingService } from './services/billing.service';
import { AbuseService } from './services/abuse.service';
import { createBillingProvider } from './billing/billing.factory';
import { runRetentionCleanup, type RetentionCleanupResult } from './services/retention.service';

export interface RuntimeOptions {
  logger?: Logger;
  clock?: Clock;
  /** Defaults to true. Useful in tests that want to inspect pre-existing rows. */
  cleanupOnStart?: boolean;
  /** Injection seam for a pre-built Redis store (tests/embedding). */
  redisStore?: RedisStore;
}

export interface ApplicationRuntime {
  config: AppConfig;
  logger: Logger;
  storage: Storage;
  hasher: HashingService;
  clock: Clock;
  /** Priority-ordered pool of configured providers (wrapped by health + circuits). */
  dataProvider: DataProvider;
  /** Priority-ordered pool of all configured providers. */
  providerPool: ProviderPool;
  /**
   * Health snapshot for the default provider. Kept under its historical name
   * for compatibility; exposes the same passive health contract as before.
   */
  providerHealth: ProviderPool['defaultProvider'];
  authProvider: OtpAuthProvider;
  emailProvider: EmailProvider;
  client: CallerIntel;
  auditService: AuditService;
  authService: AuthService;
  accountService: AccountService;
  /** Present only when MFA_ENABLED is true. */
  mfaService?: MfaService;
  accountDataService: AccountDataService;
  apiKeyService: ApiKeyService;
  historyService: HistoryService;
  subscriptionService: SubscriptionService;
  billingService: BillingService;
  abuseService: AbuseService;
  /** Present when REDIS_URL is configured. Used by Redis rate limits, leases, readiness. */
  redisStore?: RedisStore;
  cleanup(): Promise<RetentionCleanupResult>;
  close(): Promise<void>;
}

/**
 * Composition root shared by the REST server and the CLI. Dependencies flow
 * inward: config -> storage/providers -> services -> runtime.
 */
export async function createRuntime(config: AppConfig, options: RuntimeOptions = {}): Promise<ApplicationRuntime> {
  const logger =
    options.logger ??
    createLogger({
      level: config.server.logLevel,
      destination: 'stdout',
      name: 'caller-intel-api',
    });
  const clock = options.clock ?? systemClock;
  const storage = createStorage(config.database, logger);
  await storage.init();

  try {
    const hasher = new HashingService(config.security.hashSecret);
    const auditService = new AuditService({
      storage,
      retentionDays: config.security.auditRetentionDays,
      clock,
      logger,
    });

    // Optional Redis connection. Startup continues if Redis is temporarily
    // unreachable: limiters fall back locally, circuits stay process-local, and
    // readiness reports the degraded dependency until it recovers.
    const redisStore =
      options.redisStore ??
      (config.redis.url ? new RedisStore({ url: config.redis.url, logger }) : undefined);
    if (redisStore) {
      try {
        await redisStore.ping();
        logger.info({ keyPrefix: config.redis.keyPrefix }, 'redis.connected');
      } catch (error) {
        logger.warn(
          { errorName: error instanceof Error ? error.name : typeof error },
          'redis.unavailable_at_startup',
        );
      }
    }
    const sharedCircuitStore =
      config.circuitStateStore === 'redis' && redisStore
        ? new RedisCircuitStore(redisStore, config.redis.keyPrefix)
        : undefined;

    const providerPool = new ProviderPool({
      definitions: config.providers.definitions,
      defaultName: config.providers.defaultName,
      clock,
      logger,
      deduplicateInFlight: config.providers.deduplicateInFlight,
      ...(sharedCircuitStore ? { circuitStore: sharedCircuitStore } : {}),
    });
    if (config.env === 'production' && providerPool.availability().some((provider) => provider.simulated)) {
      throw new ConfigurationError('Simulated caller-data providers are not allowed in production.');
    }
    const providerHealth = providerPool.defaultProvider;
    const dataProvider: DataProvider = providerPool;

    const authProvider = createAuthProviderFromConfig(config.authProvider, { clock });
    if (config.env === 'production' && authProvider.kind === 'development') {
      throw new ConfigurationError('The development OTP provider is not allowed in production.');
    }
    const emailProvider = createEmailProviderFromConfig(config.emailProvider);
    if (config.env === 'production' && emailProvider.kind === 'development') {
      throw new ConfigurationError('The development email provider is not allowed in production.');
    }

    const phoneValidator = new PhoneValidator(config.defaultCountry);
    const observer = new DatabaseLookupObserver({
      storage,
      hasher,
      retentionDays: config.security.historyRetentionDays,
      clock,
      logger,
    });
    const client = new CallerIntel({
      providers: [dataProvider],
      provider: dataProvider.name,
      defaultCountry: config.defaultCountry,
      lookupObserver: observer,
      auditService,
      logger,
      clock,
      bulk: {
        batchSize: config.bulk.batchSize,
        concurrency: config.bulk.concurrency,
        maxNumbers: config.bulk.maxNumbers,
      },
    });
    const authService = new AuthService({
      storage,
      authProvider,
      hasher,
      phoneValidator,
      auditService,
      clock,
      sessionTtlMs: config.security.sessionTtlMs,
      sessionIdleTimeoutMs: config.security.sessionIdleTimeoutMs,
      otpTtlMs: config.authProvider.otpTtlMs,
      logger,
    });
    const mfaConfig = config.security.mfa;
    const mfaService = mfaConfig.enabled
      ? new MfaService({
          storage,
          hasher,
          auditService,
          clock,
          secretKey: config.security.hashSecret,
          issuer: mfaConfig.issuer,
          challengeTtlMs: mfaConfig.challengeTtlMs,
          setupTtlMs: mfaConfig.setupTtlMs,
          maxAttempts: mfaConfig.maxAttempts,
          recoveryCodeCount: mfaConfig.recoveryCodeCount,
          logger,
        })
      : undefined;
    const accountService = new AccountService({
      storage,
      emailProvider,
      hasher,
      auditService,
      clock,
      sessionTtlMs: config.security.sessionTtlMs,
      verificationTokenTtlMs: config.emailProvider.verificationTokenTtlMs,
      passwordResetTokenTtlMs: config.emailProvider.passwordResetTokenTtlMs,
      allowDevelopmentTokens: config.env !== 'production',
      lockout: config.security.lockout,
      ...(mfaService ? { mfaService } : {}),
      logger,
    });
    const subscriptionService = new SubscriptionService({
      storage,
      config: config.subscriptions,
      clock,
    });
    const apiKeyService = new ApiKeyService({
      storage,
      hasher,
      clock,
      auditService,
      reservedIds: config.security.apiKeys.map((definition) => definition.id),
      maxActiveKeysForUser: async (userId) =>
        (await subscriptionService.getEffectivePlan(userId)).maxApiKeys,
    });
    const billingService = new BillingService({
      storage,
      provider: createBillingProvider(config.billing),
      config: config.billing,
      auditService,
      clock,
      logger,
    });
    const abuseService = new AbuseService({
      storage,
      store: config.security.rateLimits.store,
      lookupsPerHour: config.abuse.lookupsPerHour,
      bulkEntriesPerHour: config.abuse.bulkEntriesPerHour,
      auditService,
      clock,
      logger,
    });
    const historyService = new HistoryService({ storage, clock });
    const accountDataService = new AccountDataService({
      storage,
      accountService,
      apiKeyService,
      subscriptionService,
      historyService,
      clock,
      ...(mfaService ? { getMfaStatus: (userId: number) => mfaService.getStatus(userId) } : {}),
    });

    // Retention runs with an in-process overlap guard and, when Redis is
    // configured, a distributed lease so scheduled cleanups across instances
    // do not stampede the database.
    let cleanupInFlight: Promise<RetentionCleanupResult> | null = null;
    const cleanup = async (): Promise<RetentionCleanupResult> => {
      if (cleanupInFlight) {
        return cleanupInFlight;
      }
      cleanupInFlight = (async () => {
        const leaseKey = `${config.redis.keyPrefix}:lease:retention`;
        const leaseToken = randomUUID();
        let leaseHeld = false;
        if (redisStore) {
          try {
            leaseHeld = await redisStore.acquireLease(
              leaseKey,
              leaseToken,
              config.retention.leaseTtlMs,
            );
            if (!leaseHeld) {
              logger.info('retention.cleanup_skipped_lease_held');
              return { sessions: 0, lookupHistory: 0, auditEvents: 0, rateLimitBuckets: 0 };
            }
          } catch (error) {
            // Redis outage: cleanup is idempotent and safe per instance; log and proceed.
            logger.warn(
              { errorName: error instanceof Error ? error.name : typeof error },
              'retention.lease_unavailable',
            );
          }
        }
        try {
          return await runRetentionCleanup(storage, clock, logger);
        } finally {
          if (leaseHeld && redisStore) {
            await redisStore.releaseLease(leaseKey, leaseToken).catch((error: unknown) => {
              logger.warn(
                { errorName: error instanceof Error ? error.name : typeof error },
                'retention.lease_release_failed',
              );
            });
          }
        }
      })().finally(() => {
        cleanupInFlight = null;
      });
      return cleanupInFlight;
    };
    if (options.cleanupOnStart !== false) {
      await cleanup();
    }

    let closed = false;
    return {
      config,
      logger,
      storage,
      hasher,
      clock,
      dataProvider,
      providerPool,
      providerHealth,
      authProvider,
      emailProvider,
      client,
      auditService,
      authService,
      accountService,
      ...(mfaService ? { mfaService } : {}),
      accountDataService,
      apiKeyService,
      historyService,
      subscriptionService,
      billingService,
      abuseService,
      ...(redisStore ? { redisStore } : {}),
      cleanup,
      close: async () => {
        if (closed) {
          return;
        }
        closed = true;
        try {
          await storage.close();
        } finally {
          await redisStore?.close().catch(() => undefined);
        }
      },
    };
  } catch (error) {
    await storage.close().catch(() => undefined);
    throw error;
  }
}
