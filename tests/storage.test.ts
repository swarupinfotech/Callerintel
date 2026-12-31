import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { SqliteStorage } from '../src/database/sqlite.storage';
import { MIGRATIONS } from '../src/database/migrations';
import { createTempDir } from './helpers';

describe('SqliteStorage', () => {
  let storage: SqliteStorage;

  beforeEach(async () => {
    storage = new SqliteStorage({ path: ':memory:' });
    await storage.init();
  });

  afterEach(async () => {
    await storage.close();
  });

  it('initializes in memory, passes health checks, and applies migrations idempotently', async () => {
    await storage.healthCheck();
    await storage.init(); // second call is a no-op

    // A second independent database verifies migration SQL is replayable.
    const other = new SqliteStorage({ path: ':memory:' });
    await other.init();
    await expect(other.healthCheck()).resolves.toBeUndefined();
    await other.close();
    await expect(other.healthCheck()).rejects.toThrow();

    expect(MIGRATIONS[0]?.version).toBe(1);
  });

  it('creates parent directories and persists data across restarts in WAL mode', async () => {
    const temp = createTempDir();
    const dbPath = join(temp.dir, 'nested', 'callerintel.db');
    let fileStorage = new SqliteStorage({ path: dbPath });
    await fileStorage.init();
    try {
      const user = await fileStorage.upsertUserByIdentifier({
        identifierHash: 'hash-1',
        identifierMasked: 'a***@example.test',
        role: 'user',
        now: '2026-01-01T00:00:00.000Z',
      });
      await fileStorage.close();
      expect(existsSync(dbPath)).toBe(true);

      fileStorage = new SqliteStorage({ path: dbPath });
      await fileStorage.init();
      const reloaded = await fileStorage.getUserById(user.id);
      expect(reloaded).toEqual(user);
      expect(MIGRATIONS.every((migration) => migration.version >= 1)).toBe(true);
    } finally {
      await fileStorage.close();
      temp.cleanup();
    }
  });

  it('upserts users by identifier hash and preserves creation metadata', async () => {
    const first = await storage.upsertUserByIdentifier({
      identifierHash: 'user-hash-a',
      identifierMasked: '+91******3210',
      role: 'user',
      now: '2026-01-01T00:00:00.000Z',
    });
    expect(first).toEqual({
      id: 1,
      identifierHash: 'user-hash-a',
      identifierMasked: '+91******3210',
      role: 'user',
      createdAt: '2026-01-01T00:00:00.000Z',
      lastLoginAt: '2026-01-01T00:00:00.000Z',
    });

    const second = await storage.upsertUserByIdentifier({
      identifierHash: 'user-hash-a',
      identifierMasked: '+91******3210',
      role: 'admin',
      now: '2026-01-02T00:00:00.000Z',
    });
    expect(second.id).toBe(first.id);
    expect(second.createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(second.lastLoginAt).toBe('2026-01-02T00:00:00.000Z');
    expect(second.role).toBe('user');

    const other = await storage.upsertUserByIdentifier({
      identifierHash: 'user-hash-b',
      identifierMasked: 'b***@example.test',
      role: 'admin',
      now: '2026-01-02T00:00:00.000Z',
    });
    expect(other.id).not.toBe(first.id);
    expect(other.role).toBe('admin');

    expect(await storage.getUserById(first.id)).toEqual(second);
    expect(await storage.getUserById(999_999)).toBeNull();
  });

  it('creates, finds, revokes, and purges sessions', async () => {
    const user = await storage.upsertUserByIdentifier({
      identifierHash: 'user-hash',
      identifierMasked: 'u***@example.test',
      role: 'user',
      now: '2026-01-01T00:00:00.000Z',
    });
    await storage.createSession({
      tokenHash: 'token-hash-1',
      userId: user.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2026-01-01T01:00:00.000Z',
    });
    await storage.createSession({
      tokenHash: 'token-hash-expired',
      userId: user.id,
      createdAt: '2025-12-31T00:00:00.000Z',
      expiresAt: '2025-12-31T01:00:00.000Z',
    });

    const session = await storage.findSessionByTokenHash('token-hash-1');
    expect(session).toEqual({
      tokenHash: 'token-hash-1',
      userId: user.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2026-01-01T01:00:00.000Z',
      revokedAt: null,
      userAgent: null,
      ipHash: null,
    });
    expect(await storage.findSessionByTokenHash('missing')).toBeNull();

    expect(await storage.revokeSession('token-hash-1', '2026-01-01T00:30:00.000Z')).toBe(true);
    // Re-revoking keeps the first revocation time.
    expect(await storage.revokeSession('token-hash-1', '2026-01-01T00:45:00.000Z')).toBe(true);
    expect((await storage.findSessionByTokenHash('token-hash-1'))?.revokedAt).toBe('2026-01-01T00:30:00.000Z');
    expect(await storage.revokeSession('does-not-exist', '2026-01-01T00:30:00.000Z')).toBe(false);

    expect(await storage.purgeExpiredSessions('2026-01-01T00:00:00.000Z')).toBe(1);
    expect(await storage.findSessionByTokenHash('token-hash-expired')).toBeNull();
    expect(await storage.findSessionByTokenHash('token-hash-1')).not.toBeNull();
  });

  it('stores and lists lookup history by owner and expiry with pagination', async () => {
    const base = {
      numberHash: 'hash-x',
      numberMasked: '+91********10',
      status: 'found' as const,
      provider: 'acme-records',
      confidence: 0.9,
      batchId: null,
      requestId: 'req-1',
      expiresAt: '2026-02-01T00:00:00.000Z',
    };
    await storage.insertLookupHistory({ ...base, principalId: 'user:1', createdAt: '2026-01-01T00:00:00.000Z' });
    await storage.insertLookupHistory({
      ...base,
      status: 'not_found',
      confidence: null,
      principalId: 'user:1',
      requestId: 'req-2',
      batchId: 'batch-1',
      createdAt: '2026-01-02T00:00:00.000Z',
    });
    await storage.insertLookupHistory({
      ...base,
      principalId: 'user:1',
      createdAt: '2026-01-03T00:00:00.000Z',
      expiresAt: '2026-01-03T00:00:00.000Z', // already expired at query time
    });
    await storage.insertLookupHistory({
      ...base,
      principalId: 'apiKey:other',
      createdAt: '2026-01-04T00:00:00.000Z',
    });

    const page = await storage.listLookupHistory({
      principalId: 'user:1',
      limit: 1,
      offset: 0,
      now: '2026-01-15T00:00:00.000Z',
    });
    expect(page.total).toBe(2);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ id: 2, status: 'not_found', confidence: null, batchId: 'batch-1' });

    const secondPage = await storage.listLookupHistory({
      principalId: 'user:1',
      limit: 1,
      offset: 1,
      now: '2026-01-15T00:00:00.000Z',
    });
    expect(secondPage.total).toBe(2);
    expect(secondPage.items[0]).toMatchObject({ id: 1, status: 'found', confidence: 0.9, requestId: 'req-1' });

    const otherOwner = await storage.listLookupHistory({
      principalId: 'apiKey:other',
      limit: 10,
      offset: 0,
      now: '2026-01-15T00:00:00.000Z',
    });
    expect(otherOwner.total).toBe(1);

    // Expired rows are already hidden and cleanup removes them physically.
    expect(await storage.purgeExpiredLookupHistory('2026-01-15T00:00:00.000Z')).toBe(1);
    expect(await storage.purgeExpiredLookupHistory('2026-01-15T00:00:00.000Z')).toBe(0);
  });

  it('stores audit events with JSON details and expiry filtering', async () => {
    const inserted = await storage.insertAuditEvent({
      eventType: 'search.single',
      principalId: 'user:1',
      requestId: 'req-1',
      detail: { status: 'found', provider: 'acme-records', nested: { count: 2 } },
      createdAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2026-04-01T00:00:00.000Z',
    });
    expect(inserted.id).toBe(1);
    await storage.insertAuditEvent({
      eventType: 'auth.login_failed',
      principalId: null,
      requestId: null,
      detail: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2026-01-01T00:00:00.000Z',
    });

    const page = await storage.listAuditEvents({ limit: 10, offset: 0, now: '2026-01-15T00:00:00.000Z' });
    expect(page.total).toBe(1);
    expect(page.items[0]).toEqual(inserted);
    expect(page.items[0]?.detail).toEqual({ status: 'found', provider: 'acme-records', nested: { count: 2 } });

    expect(await storage.purgeExpiredAuditEvents('2026-01-15T00:00:00.000Z')).toBe(1);
    expect(await storage.purgeExpiredAuditEvents('2026-01-15T00:00:00.000Z')).toBe(0);
  });

  it('enforces daily usage quotas atomically and per principal/day', async () => {
    const first = await storage.consumeUsage({ principalId: 'user:1', day: '2026-01-01', amount: 2, limit: 5 });
    expect(first).toEqual({ allowed: true, used: 2, limit: 5 });

    const denied = await storage.consumeUsage({ principalId: 'user:1', day: '2026-01-01', amount: 4, limit: 5 });
    expect(denied).toEqual({ allowed: false, used: 2, limit: 5 });

    const exact = await storage.consumeUsage({ principalId: 'user:1', day: '2026-01-01', amount: 3, limit: 5 });
    expect(exact).toEqual({ allowed: true, used: 5, limit: 5 });

    const over = await storage.consumeUsage({ principalId: 'user:1', day: '2026-01-01', amount: 1, limit: 5 });
    expect(over).toEqual({ allowed: false, used: 5, limit: 5 });

    // Other principals and other UTC days have independent counters.
    expect(await storage.consumeUsage({ principalId: 'user:2', day: '2026-01-01', amount: 1, limit: 5 })).toEqual({
      allowed: true,
      used: 1,
      limit: 5,
    });
    expect(await storage.consumeUsage({ principalId: 'user:1', day: '2026-01-02', amount: 1, limit: 5 })).toEqual({
      allowed: true,
      used: 1,
      limit: 5,
    });

    await expect(
      storage.consumeUsage({ principalId: 'user:1', day: '2026-01-01', amount: 0, limit: 5 }),
    ).rejects.toThrow(/Invalid usage/);
    await expect(
      storage.consumeUsage({ principalId: 'user:1', day: '2026-01-01', amount: 1.5, limit: 5 }),
    ).rejects.toThrow(/Invalid usage/);
  });

  it('never over-grants quota under concurrent consumption', async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        storage.consumeUsage({ principalId: 'apiKey:burst', day: '2026-01-01', amount: 1, limit: 7 }),
      ),
    );
    expect(results.filter((result) => result.allowed)).toHaveLength(7);
    expect(results.filter((result) => !result.allowed).every((result) => result.used === 7)).toBe(true);
  });
});
