import { Pool } from 'pg';
import { PostgresStorage } from '../src/database/postgres.storage';
import type { ApiKeyRecord } from '../src/database/storage.interface';

/**
 * Real PostgreSQL integration tests. They are skipped unless TEST_POSTGRES_URL
 * points at a disposable database the test runner may create schemas in:
 *
 *   TEST_POSTGRES_URL=postgres://user:pass@127.0.0.1:5432/callerintel_test npm test
 *
 * Each run creates a uniquely named schema, runs all migrations there, and
 * drops the schema afterwards so other tables in the database are untouched.
 */
const TEST_POSTGRES_URL = process.env.TEST_POSTGRES_URL?.trim();
const describePostgres = TEST_POSTGRES_URL ? describe : describe.skip;

function withSearchPath(connectionString: string, schema: string): string {
  const url = new URL(connectionString);
  url.searchParams.set('options', `-c search_path=${schema}`);
  return url.toString();
}

describePostgres('PostgresStorage real database integration', () => {
  const schema = `callerintel_test_${process.pid}_${Date.now()}`;
  let admin: Pool;
  let storage: PostgresStorage;

  beforeAll(async () => {
    admin = new Pool({ connectionString: TEST_POSTGRES_URL });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    storage = new PostgresStorage({
      connectionString: withSearchPath(TEST_POSTGRES_URL as string, schema),
      max: 5,
    });
    await storage.init();
  });

  afterAll(async () => {
    await storage?.close().catch(() => undefined);
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  });

  it('applies migrations v1, v2, and v3 in order and is idempotent on re-init', async () => {
    await storage.init();
    await expect(storage.healthCheck()).resolves.toBeUndefined();
    const result = await admin.query<{ version: number }>(
      `SELECT version FROM "${schema}".schema_migrations ORDER BY version ASC`,
    );
    expect(result.rows.map((row) => row.version)).toEqual([1, 2, 3]);
  });

  it('supports session touch/revoke-all and durable API key CRUD', async () => {
    const user = await storage.upsertUserByIdentifier({
      identifierHash: 'pg-user-hash',
      identifierMasked: 'p***@example.test',
      role: 'user',
      now: '2026-01-01T10:00:00.000Z',
    });
    await storage.createSession({
      tokenHash: 'pg-token-1',
      userId: user.id,
      createdAt: '2026-01-01T10:00:00.000Z',
      expiresAt: '2026-01-01T11:00:00.000Z',
    });
    await storage.createSession({
      tokenHash: 'pg-token-2',
      userId: user.id,
      createdAt: '2026-01-01T10:00:00.000Z',
      expiresAt: '2026-01-01T11:00:00.000Z',
    });
    await storage.createSession({
      tokenHash: 'pg-token-expired',
      userId: user.id,
      createdAt: '2026-01-01T08:00:00.000Z',
      expiresAt: '2026-01-01T09:00:00.000Z',
    });

    const fresh = await storage.findSessionByTokenHash('pg-token-1');
    expect(fresh).toEqual({
      tokenHash: 'pg-token-1',
      userId: user.id,
      createdAt: '2026-01-01T10:00:00.000Z',
      expiresAt: '2026-01-01T11:00:00.000Z',
      revokedAt: null,
    });
    expect(await storage.touchSession('pg-token-1', '2026-01-01T10:05:00.000Z')).toBe(true);
    expect(await storage.touchSession('pg-token-expired', '2026-01-01T10:05:00.000Z')).toBe(false);
    expect((await storage.findSessionByTokenHash('pg-token-1'))?.lastSeenAt).toBe(
      '2026-01-01T10:05:00.000Z',
    );

    // Keep token-1 active; revoke the other active session for this user.
    expect(
      await storage.revokeAllUserSessions(user.id, '2026-01-01T10:10:00.000Z', 'pg-token-1'),
    ).toBe(1);
    expect((await storage.findSessionByTokenHash('pg-token-2'))?.revokedAt).toBe(
      '2026-01-01T10:10:00.000Z',
    );
    expect((await storage.findSessionByTokenHash('pg-token-1'))?.revokedAt).toBeNull();

    expect(await storage.purgeExpiredSessions('2026-01-01T10:06:00.000Z')).toBe(1);
    expect(await storage.findSessionByTokenHash('pg-token-expired')).toBeNull();
    expect(await storage.findSessionByTokenHash('pg-token-1')).not.toBeNull();

    const created: ApiKeyRecord = await storage.createApiKey({
      id: 'pg-key',
      name: 'Postgres Key',
      secretHash: 'pg-secret-hash-1',
      scopes: ['search', 'history'],
      now: '2026-01-01T10:00:00.000Z',
      expiresAt: '2026-02-01T10:00:00.000Z',
    });
    expect(created).toMatchObject({
      id: 'pg-key',
      name: 'Postgres Key',
      secretHash: 'pg-secret-hash-1',
      scopes: ['search', 'history'],
      expiresAt: '2026-02-01T10:00:00.000Z',
      revokedAt: null,
      lastUsedAt: null,
    });
    expect(await storage.findApiKeyBySecretHash('pg-secret-hash-1')).toMatchObject({ id: 'pg-key' });
    expect(await storage.findApiKeyById('pg-key')).toMatchObject({ id: 'pg-key' });
    expect((await storage.listApiKeys()).map((key) => key.id)).toContain('pg-key');
    await expect(
      storage.createApiKey({
        id: 'pg-key-2',
        name: 'Duplicate Secret',
        secretHash: 'pg-secret-hash-1',
        scopes: ['search'],
        now: '2026-01-01T10:00:00.000Z',
        expiresAt: null,
      }),
    ).rejects.toThrow();
    expect(await storage.touchApiKeyLastUsed('pg-key', '2026-01-01T10:15:00.000Z')).toBe(true);
    expect((await storage.findApiKeyById('pg-key'))?.lastUsedAt).toBe('2026-01-01T10:15:00.000Z');

    expect(await storage.rotateApiKeySecret('pg-key', 'pg-secret-hash-2', '2026-01-01T10:20:00.000Z')).toBe(true);
    expect(await storage.findApiKeyBySecretHash('pg-secret-hash-1')).toBeNull();
    expect((await storage.findApiKeyBySecretHash('pg-secret-hash-2'))?.lastUsedAt).toBeNull();

    expect(await storage.revokeApiKey('pg-key', '2026-01-01T10:25:00.000Z')).toBe(true);
    expect((await storage.findApiKeyById('pg-key'))?.revokedAt).toBe('2026-01-01T10:25:00.000Z');
    expect(await storage.rotateApiKeySecret('pg-key', 'pg-secret-hash-3', '2026-01-01T10:30:00.000Z')).toBe(false);
  });

  it('atomically enforces shared rate-limit and daily-quota buckets under concurrent requests', async () => {
    const windowMs = 60_000;
    const base = Math.floor(Date.now() / windowMs) * windowMs;
    const nowMs = base + 1_000;
    const resetAt = base + windowMs;
    const attempts = await Promise.all(
      Array.from({ length: 12 }, () =>
        storage.consumeRateLimit({
          bucketKey: 'search:apiKey:pg-key',
          windowMs,
          max: 3,
          cost: 1,
          nowMs,
        }),
      ),
    );
    const allowed = attempts.filter((attempt) => attempt.allowed);
    const denied = attempts.filter((attempt) => !attempt.allowed);
    expect(allowed).toHaveLength(3);
    expect(denied).toHaveLength(9);
    expect(allowed.map((attempt) => attempt.used).sort((a, b) => a - b)).toEqual([1, 2, 3]);
    expect(new Set(attempts.map((attempt) => attempt.resetAt))).toEqual(new Set([resetAt]));
    for (const attempt of denied) {
      expect(attempt).toMatchObject({ limit: 3, remaining: 0, used: 3, resetAt });
    }

    // A request costing more than the remaining budget is denied without incrementing.
    const overCost = await storage.consumeRateLimit({
      bucketKey: 'search:apiKey:pg-key',
      windowMs,
      max: 3,
      cost: 2,
      nowMs,
    });
    expect(overCost).toMatchObject({ allowed: false, used: 3, remaining: 0, resetAt });

    // The next window starts at zero.
    const nextNow = resetAt + 1_000;
    const nextWindow = await storage.consumeRateLimit({
      bucketKey: 'search:apiKey:pg-key',
      windowMs,
      max: 3,
      cost: 2,
      nowMs: nextNow,
    });
    expect(nextWindow).toMatchObject({
      allowed: true,
      used: 2,
      remaining: 1,
      resetAt: resetAt + windowMs,
    });

    // Expired buckets are purged once their reset time has passed.
    expect(await storage.purgeExpiredRateLimitBuckets(resetAt + windowMs)).toBe(1);
    expect(await storage.purgeExpiredRateLimitBuckets(resetAt + windowMs)).toBe(0);

    const quotaAttempts = await Promise.all(
      Array.from({ length: 8 }, () =>
        storage.consumeUsage({
          principalId: 'apiKey:pg-key',
          day: '2026-01-01',
          amount: 1,
          limit: 3,
        }),
      ),
    );
    expect(quotaAttempts.filter((attempt) => attempt.allowed)).toHaveLength(3);
    expect(quotaAttempts.every((attempt) => attempt.used <= 3)).toBe(true);
  });

  it('supports SaaS account tokens, subscriptions, combined quotas, audit filters, and atomic deletion', async () => {
    const user = await storage.upsertUserByIdentifier({
      identifierHash: 'pg-saas-user-hash',
      identifierMasked: 's***@example.test',
      role: 'user',
      now: '2026-01-02T10:00:00.000Z',
    });
    const accountId = `user:${user.id}`;

    // Single-use, purpose-scoped, expiring account tokens.
    await storage.createAccountToken({
      tokenHash: 'pg-verify-1',
      userId: user.id,
      purpose: 'email_verification',
      createdAt: '2026-01-02T10:00:00.000Z',
      expiresAt: '2026-01-03T10:00:00.000Z',
    });
    await storage.createAccountToken({
      tokenHash: 'pg-verify-expired',
      userId: user.id,
      purpose: 'email_verification',
      createdAt: '2026-01-02T08:00:00.000Z',
      expiresAt: '2026-01-02T09:00:00.000Z',
    });
    await storage.createAccountToken({
      tokenHash: 'pg-reset-1',
      userId: user.id,
      purpose: 'password_reset',
      createdAt: '2026-01-02T10:00:00.000Z',
      expiresAt: '2026-01-03T10:00:00.000Z',
    });
    expect(await storage.findAccountToken('pg-verify-1')).toMatchObject({
      tokenHash: 'pg-verify-1',
      userId: user.id,
      purpose: 'email_verification',
      consumedAt: null,
    });
    // Wrong purpose is rejected and does not consume the token.
    expect(
      await storage.consumeAccountToken('pg-verify-1', 'password_reset', '2026-01-02T10:05:00.000Z'),
    ).toBeNull();
    expect(
      await storage.consumeAccountToken(
        'pg-verify-1',
        'email_verification',
        '2026-01-02T10:05:00.000Z',
      ),
    ).toMatchObject({ tokenHash: 'pg-verify-1', consumedAt: '2026-01-02T10:05:00.000Z' });
    // Reuse and expired tokens are rejected.
    expect(
      await storage.consumeAccountToken(
        'pg-verify-1',
        'email_verification',
        '2026-01-02T10:06:00.000Z',
      ),
    ).toBeNull();
    expect(
      await storage.consumeAccountToken(
        'pg-verify-expired',
        'email_verification',
        '2026-01-02T10:06:00.000Z',
      ),
    ).toBeNull();
    expect(await storage.invalidateAccountTokens(user.id, 'password_reset', '2026-01-02T10:07:00.000Z')).toBe(
      1,
    );
    expect((await storage.findAccountToken('pg-reset-1'))?.consumedAt).toBe('2026-01-02T10:07:00.000Z');
    expect(await storage.purgeExpiredAccountTokens('2026-01-02T11:00:00.000Z')).toBe(1);
    expect(await storage.findAccountToken('pg-verify-expired')).toBeNull();

    // Account-owned keys and subscriptions.
    await storage.createApiKey({
      id: 'pg-owned-key',
      name: 'Owned Key',
      secretHash: 'pg-owned-secret-hash',
      scopes: ['search'],
      now: '2026-01-02T10:00:00.000Z',
      expiresAt: null,
      ownerUserId: user.id,
    });
    expect((await storage.listApiKeysByOwner(user.id)).map((key) => key.id)).toEqual(['pg-owned-key']);
    await storage.createSession({
      tokenHash: 'pg-saas-session',
      userId: user.id,
      createdAt: '2026-01-02T10:00:00.000Z',
      expiresAt: '2026-01-09T10:00:00.000Z',
    });

    const subscription = {
      userId: user.id,
      planId: 'starter' as const,
      status: 'active' as const,
      billingProvider: 'stripe',
      billingCustomerId: 'cus_pg',
      billingSubscriptionId: 'sub_pg_1',
      currentPeriodStart: '2026-01-02T10:00:00.000Z',
      currentPeriodEnd: '2026-02-02T10:00:00.000Z',
      cancelAtPeriodEnd: false,
      now: '2026-01-02T10:00:00.000Z',
    };
    expect(await storage.upsertSubscription(subscription)).toMatchObject({
      userId: user.id,
      planId: 'starter',
      status: 'active',
      billingProvider: 'stripe',
      billingCustomerId: 'cus_pg',
      billingSubscriptionId: 'sub_pg_1',
      cancelAtPeriodEnd: false,
    });
    expect((await storage.findSubscriptionByBillingId('stripe', 'sub_pg_1'))?.userId).toBe(user.id);

    // Billing events are idempotent and update the subscription in one transaction.
    const event = {
      eventId: 'evt_pg_1',
      provider: 'stripe',
      eventType: 'customer.subscription.updated',
      accountId,
      receivedAt: '2026-01-03T10:00:00.000Z',
    };
    expect(
      await storage.applyBillingEvent({
        event,
        subscription: {
          ...subscription,
          planId: 'professional',
          cancelAtPeriodEnd: true,
          now: '2026-01-03T10:00:00.000Z',
        },
      }),
    ).toBe(true);
    expect(await storage.getSubscription(user.id)).toMatchObject({
      planId: 'professional',
      status: 'active',
      cancelAtPeriodEnd: true,
    });
    expect(
      await storage.applyBillingEvent({
        event,
        subscription: { ...subscription, planId: 'enterprise', now: '2026-01-04T10:00:00.000Z' },
      }),
    ).toBe(false);
    expect((await storage.getSubscription(user.id))?.planId).toBe('professional');

    // Combined daily + monthly quota is atomic under concurrency.
    const combined = await Promise.all(
      Array.from({ length: 6 }, () =>
        storage.consumeQuota({
          principalId: 'apiKey:pg-owned-key',
          day: '2026-01-02',
          dailyLimit: 10,
          month: '2026-01',
          accountId,
          monthlyLimit: 3,
          amount: 1,
        }),
      ),
    );
    expect(combined.filter((result) => result.allowed)).toHaveLength(3);
    expect(combined.filter((result) => result.deniedBy === 'monthly')).toHaveLength(3);
    expect(combined.every((result) => (result.monthlyUsed ?? 0) <= 3)).toBe(true);
    expect(
      await storage.getUsageSnapshot({
        principalId: 'apiKey:pg-owned-key',
        day: '2026-01-02',
        accountId,
        month: '2026-01',
      }),
    ).toEqual({ dailyUsed: 3, monthlyUsed: 3 });

    // Daily usage aggregates across credentials; daily quota is still per credential.
    await storage.consumeUsage({
      principalId: accountId,
      day: '2026-01-02',
      amount: 2,
      limit: 10,
    });
    expect(await storage.sumDailyUsage([accountId, 'apiKey:pg-owned-key'], '2026-01-02')).toBe(5);
    expect(await storage.sumDailyUsage([], '2026-01-02')).toBe(0);

    // Audit filters (event type, principal, since) and total count.
    await storage.insertAuditEvent({
      eventType: 'billing.event_processed',
      principalId: accountId,
      requestId: 'pg-req-1',
      detail: { plan: 'starter' },
      createdAt: '2026-01-03T10:00:00.000Z',
      expiresAt: '2026-04-03T10:00:00.000Z',
    });
    await storage.insertAuditEvent({
      eventType: 'billing.event_processed',
      principalId: accountId,
      requestId: 'pg-req-2',
      detail: { plan: 'professional' },
      createdAt: '2026-01-04T10:00:00.000Z',
      expiresAt: '2026-04-04T10:00:00.000Z',
    });
    await storage.insertAuditEvent({
      eventType: 'apikey.created',
      principalId: accountId,
      requestId: 'pg-req-3',
      detail: { keyId: 'pg-owned-key' },
      createdAt: '2026-01-05T10:00:00.000Z',
      expiresAt: '2026-04-05T10:00:00.000Z',
    });
    await storage.insertAuditEvent({
      eventType: 'billing.event_processed',
      principalId: 'user:other',
      requestId: 'pg-req-4',
      detail: {},
      createdAt: '2026-01-04T10:00:00.000Z',
      expiresAt: '2026-04-04T10:00:00.000Z',
    });
    const filtered = await storage.listAuditEvents({
      limit: 10,
      offset: 0,
      now: '2026-01-06T00:00:00.000Z',
      eventType: 'billing.event_processed',
      principalId: accountId,
      since: '2026-01-04T00:00:00.000Z',
    });
    expect(filtered.total).toBe(1);
    expect(filtered.items[0]).toMatchObject({ requestId: 'pg-req-2', principalId: accountId });
    const paged = await storage.listAuditEvents({
      limit: 1,
      offset: 1,
      now: '2026-01-06T00:00:00.000Z',
      principalId: accountId,
    });
    expect(paged.total).toBe(3);
    expect(paged.items).toHaveLength(1);

    // Account deletion removes every account-owned row and reports exact counts.
    // Remaining account tokens: pg-verify-1 (consumed), pg-reset-1 (consumed).
    const deleted = await storage.deleteUserAccount(user.id);
    expect(deleted).toEqual({
      users: 1,
      sessions: 1,
      apiKeys: 1,
      subscriptions: 1,
      monthlyUsage: 1,
      dailyUsage: 2,
      lookupHistory: 0,
      auditEvents: 3,
      billingEvents: 1,
      accountTokens: 2,
    });
    expect(await storage.getUserById(user.id)).toBeNull();
    expect(await storage.findSubscriptionByBillingId('stripe', 'sub_pg_1')).toBeNull();
    expect(await storage.findApiKeyById('pg-owned-key')).toBeNull();
    expect(await storage.findSessionByTokenHash('pg-saas-session')).toBeNull();
    expect(await storage.findAccountToken('pg-verify-1')).toBeNull();
    expect(await storage.sumDailyUsage([accountId, 'apiKey:pg-owned-key'], '2026-01-02')).toBe(0);
    expect(
      await storage.listAuditEvents({
        limit: 10,
        offset: 0,
        now: '2026-01-06T00:00:00.000Z',
        principalId: accountId,
      }),
    ).toMatchObject({ total: 0, items: [] });
    // Deleting an unknown account is a harmless no-op.
    expect(await storage.deleteUserAccount(user.id)).toMatchObject({ users: 0, apiKeys: 0, sessions: 0 });
  });
});
