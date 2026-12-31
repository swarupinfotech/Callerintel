import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/api/app';
import { createRuntime, type ApplicationRuntime } from '../src/runtime';
import { createFakeClock } from '../src/utils/clock';
import { generateTotp } from '../src/utils/totp';
import { silentLogger } from '../src/utils/logger';
import { baseEnv, createTestRuntime, type TestEnv } from './helpers';
import { loadConfig } from '../src/config';

const PASSWORD = 'correct-horse-battery-staple';
const NOW = '2026-08-01T10:00:00.000Z';

interface Ctx {
  app: Express;
  runtime: ApplicationRuntime;
  fake: ReturnType<typeof createFakeClock>;
}

async function createCtx(overrides: TestEnv = {}): Promise<Ctx> {
  const fake = createFakeClock(NOW);
  const runtime = await createTestRuntime(
    {
      RATE_LIMIT_AUTH_MAX: '1000',
      SESSION_TTL_MINUTES: '10080',
      SESSION_IDLE_TIMEOUT_MINUTES: '10080',
      ...overrides,
    },
    { clock: fake.clock },
  );
  return { app: createApp(runtime), runtime, fake };
}

async function registerLogin(ctx: Ctx, email: string): Promise<{ token: string; userId: number }> {
  const registered = await request(ctx.app)
    .post('/api/v1/auth/register')
    .send({ email, password: PASSWORD });
  expect(registered.status).toBe(202);
  await request(ctx.app)
    .post('/api/v1/auth/verify-email')
    .send({ token: registered.body.data.developmentToken })
    .expect(200);
  const login = await request(ctx.app)
    .post('/api/v1/auth/password/login')
    .send({ email, password: PASSWORD })
    .expect(200);
  return { token: login.body.data.token as string, userId: login.body.data.user.id as number };
}

describe('Phase 5 account analytics, request history, and data portability', () => {
  let ctx: Ctx | undefined;

  afterEach(async () => {
    await ctx?.runtime.close();
    ctx = undefined;
  });

  it('reports zero-filled usage history, CSV/JSON exports, unified request history, and security events', async () => {
    ctx = await createCtx();
    const { app, runtime, fake } = ctx;
    const owner = await registerLogin(ctx, 'owner@example.test');
    const other = await registerLogin(ctx, 'other@example.test');

    const created = await request(app)
      .post('/api/v1/account/api-keys')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: 'analytics', scopes: ['search', 'history'] })
      .expect(201);
    const apiKey = created.body.data.secret as string;
    const keyId = created.body.data.id as string;
    expect(apiKey).toMatch(/^cik_/);
    const firstSearch = await request(app)
      .post('/api/v1/search')
      .set('X-API-Key', apiKey)
      .send({ number: '+919876543210' });
    expect(firstSearch.status).toBe(200);

    // A second day of usage, then back to the original day for assertions.
    fake.advance(24 * 60 * 60 * 1_000);
    await request(app)
      .post('/api/v1/search')
      .set('X-API-Key', apiKey)
      .send({ number: '+919876543211' })
      .expect(200);

    // Return to the original day for date-anchored assertions below.
    fake.advance(-24 * 60 * 60 * 1_000);

    const history = await request(app)
      .get('/api/v1/account/usage/history?days=7')
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);
    expect(history.headers['cache-control']).toBe('no-store');
    expect(history.body.data).toMatchObject({ days: 7, from: '2026-07-26', to: '2026-08-01' });
    const days = history.body.data.items as Array<{ day: string; used: number }>;
    expect(days).toHaveLength(7);
    expect(days.map((point) => point.day)).toEqual([
      '2026-07-26',
      '2026-07-27',
      '2026-07-28',
      '2026-07-29',
      '2026-07-30',
      '2026-07-31',
      '2026-08-01',
    ]);
    expect(days.find((point) => point.day === '2026-08-01')?.used).toBeGreaterThanOrEqual(1);
    expect(days[0]?.used).toBe(0);
    expect(history.body.data.totalUsed).toBe(
      days.reduce((sum, point) => sum + point.used, 0),
    );

    const invalidDays = await request(app)
      .get('/api/v1/account/usage/history?days=0')
      .set('Authorization', `Bearer ${owner.token}`);
    expect(invalidDays.status).toBe(400);

    const csv = await request(app)
      .get('/api/v1/account/usage/export?days=7&format=csv')
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.headers['content-disposition']).toContain('attachment; filename="caller-intel-usage-');
    expect(csv.text.startsWith('day,used\r\n')).toBe(true);
    expect(csv.text.trim().split('\r\n')).toHaveLength(8);

    const jsonExport = await request(app)
      .get('/api/v1/account/usage/export?days=3&format=json')
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);
    expect(jsonExport.body.data).toMatchObject({ days: 3, to: '2026-08-01' });

    const requestHistory = await request(app)
      .get('/api/v1/account/request-history?limit=10')
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);
    expect(requestHistory.body.data.items.length).toBeGreaterThanOrEqual(1);
    expect(requestHistory.body.data.items[0]).toMatchObject({ status: 'found' });

    const filtered = await request(app)
      .get('/api/v1/account/request-history?limit=10&status=not_found')
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);
    expect(filtered.body.data.items).toEqual([]);

    const events = await request(app)
      .get('/api/v1/account/security-events?limit=20')
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);
    const eventTypes = (events.body.data.items as Array<{ eventType: string }>).map(
      (event) => event.eventType,
    );
    expect(eventTypes).toContain('auth.login_succeeded');

    const exported = await request(app)
      .get('/api/v1/account/export')
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);
    expect(exported.headers['content-disposition']).toContain(
      'attachment; filename="caller-intel-account-export-',
    );
    const data = exported.body.data;
    expect(data.formatVersion).toBe(1);
    expect(data.account).toMatchObject({ id: owner.userId, role: 'user', mfa: { available: true } });
    expect(data.usageHistory.items).toHaveLength(90);
    expect(data.apiKeys.items.map((key: { id: string }) => key.id)).toContain(keyId);
    expect(data.requestHistory.items.length).toBeGreaterThanOrEqual(1);
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain(apiKey);
    expect(serialized).not.toContain(owner.token);
    expect(serialized).not.toContain('passwordHash');
    expect(serialized).not.toContain('secretHash');
    expect(serialized).not.toContain('tokenHash');
    expect(serialized).not.toContain('secretCiphertext');

    // Another account cannot see the owner's key, usage, history, or events.
    const otherHistory = await request(app)
      .get('/api/v1/account/usage/history?days=7')
      .set('Authorization', `Bearer ${other.token}`)
      .expect(200);
    expect(otherHistory.body.data.totalUsed).toBe(0);
    const otherRequests = await request(app)
      .get('/api/v1/account/request-history')
      .set('Authorization', `Bearer ${other.token}`)
      .expect(200);
    expect(otherRequests.body.data.items).toEqual([]);
    const otherExport = await request(app)
      .get('/api/v1/account/export')
      .set('Authorization', `Bearer ${other.token}`)
      .expect(200);
    expect(otherExport.body.data.apiKeys.items.map((key: { id: string }) => key.id)).not.toContain(
      keyId,
    );
    expect(JSON.stringify(otherExport.body)).not.toContain(keyId);

    // All account data endpoints require a session; API keys are rejected.
    for (const path of ['/usage/history', '/request-history', '/security-events', '/export']) {
      await request(app)
        .get(`/api/v1/account${path}`)
        .set('X-API-Key', apiKey)
        .expect(401);
    }
  });

  it('removes MFA credentials, challenges, recovery codes, and lockout rows when an account is deleted', async () => {
    ctx = await createCtx();
    const { app, runtime, fake } = ctx;
    const owner = await registerLogin(ctx, 'erase@example.test');

    const setup = await request(app)
      .post('/api/v1/account/mfa/setup')
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);
    const secret = setup.body.data.secret as string;
    const enabled = await request(app)
      .post('/api/v1/account/mfa/enable')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ code: generateTotp(secret, fake.clock().getTime()) })
      .expect(200);
    expect(enabled.body.data.recoveryCodes).toHaveLength(8);

    // A failed password attempt creates a lockout counter row for the identifier.
    await request(app)
      .post('/api/v1/auth/password/login')
      .send({ email: 'erase@example.test', password: 'wrong-password-000' })
      .expect(401);
    const identifierHash = runtime.hasher.hash('erase@example.test');
    expect(await runtime.storage.getLoginLockout(identifierHash)).not.toBeNull();
    expect(await runtime.storage.getMfaCredential(owner.userId)).not.toBeNull();

    await request(app)
      .delete('/api/v1/account')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ confirm: 'DELETE' })
      .expect(200);

    expect(await runtime.storage.getUserById(owner.userId)).toBeNull();
    expect(await runtime.storage.getMfaCredential(owner.userId)).toBeNull();
    expect(await runtime.storage.countUnusedMfaRecoveryCodes(owner.userId)).toBe(0);
    expect(await runtime.storage.getLoginLockout(identifierHash)).toBeNull();

    const audit = await runtime.storage.listAuditEvents({
      limit: 20,
      offset: 0,
      now: fake.clock().toISOString(),
      eventType: 'account.deleted',
    });
    expect(audit.items[0]?.principalId).toBeNull();
  });

  it('purges expired MFA challenges and old lockout rows during retention cleanup', async () => {
    const fake = createFakeClock(NOW);
    const config = loadConfig(
      baseEnv({
        MFA_CHALLENGE_TTL_MINUTES: '5',
        AUTH_LOCKOUT_DURATION_MINUTES: '15',
        AUTH_LOCKOUT_MAX_FAILED_ATTEMPTS: '2',
      }),
    );
    const runtime = await createRuntime(config, { clock: fake.clock, logger: silentLogger() });
    try {
      const registered = await request(createApp(runtime))
        .post('/api/v1/auth/register')
        .send({ email: 'cleanup@example.test', password: PASSWORD });
      expect(registered.status).toBe(202);
      const identifierHash = runtime.hasher.hash('cleanup@example.test');
      const cleanupUser = await runtime.storage.findUserByIdentifierHash(identifierHash);
      expect(cleanupUser).not.toBeNull();
      await runtime.storage.registerLoginFailure({
        identifierHash,
        windowMs: 15 * 60_000,
        lockoutMs: 15 * 60_000,
        maxFailedAttempts: 2,
        now: NOW,
      });
      expect(await runtime.storage.getLoginLockout(identifierHash)).not.toBeNull();
      const challengeHash = runtime.hasher.hash('cmf_fake');
      await runtime.storage.createMfaChallenge({
        tokenHash: challengeHash,
        userId: cleanupUser!.id,
        createdAt: NOW,
        expiresAt: '2026-08-01T10:05:00.000Z',
      });
      expect(await runtime.storage.findMfaChallenge(challengeHash)).not.toBeNull();

      // Not yet old enough to purge.
      const early = await runtime.cleanup();
      expect(early).toMatchObject({
        sessions: expect.any(Number),
        lookupHistory: expect.any(Number),
        auditEvents: expect.any(Number),
        rateLimitBuckets: expect.any(Number),
      });
      expect(await runtime.storage.getLoginLockout(identifierHash)).not.toBeNull();

      fake.advance(25 * 60 * 60 * 1_000);
      await runtime.cleanup();
      expect(await runtime.storage.getLoginLockout(identifierHash)).toBeNull();
      expect(await runtime.storage.findMfaChallenge(challengeHash)).toBeNull();
    } finally {
      await runtime.close();
    }
  });
});
