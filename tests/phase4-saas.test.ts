import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/api/app';
import { createRuntime, type ApplicationRuntime } from '../src/runtime';
import { loadConfig } from '../src/config';
import { createFakeClock } from '../src/utils/clock';
import { silentLogger } from '../src/utils/logger';
import { API_KEYS, baseEnv, createTempDir, createTestRuntime, type TestEnv } from './helpers';

const PASSWORD = 'correct-horse-battery-staple';
const NOW = '2026-08-15T12:00:00.000Z';
const MONTH_END = '2026-09-01T00:00:00.000Z';

async function createAppWithFakeClock(overrides: TestEnv = {}) {
  const fake = createFakeClock(NOW);
  const runtime = await createTestRuntime(
    {
      RATE_LIMIT_AUTH_MAX: '1000',
      ...overrides,
    },
    { clock: fake.clock },
  );
  return { app: createApp(runtime), runtime, fake };
}

async function registerAndLogin(
  app: Express,
  email: string,
): Promise<{ userId: number; token: string }> {
  const registered = await request(app)
    .post('/api/v1/auth/register')
    .send({ email, password: PASSWORD });
  expect(registered.status).toBe(202);
  expect(registered.body.data.developmentToken).toEqual(expect.any(String));
  const verified = await request(app)
    .post('/api/v1/auth/verify-email')
    .send({ token: registered.body.data.developmentToken });
  expect(verified.status).toBe(200);
  const login = await request(app)
    .post('/api/v1/auth/password/login')
    .send({ email, password: PASSWORD });
  expect(login.status).toBe(200);
  return { userId: login.body.data.user.id, token: login.body.data.token };
}

async function createAccountKey(
  app: Express,
  token: string,
  body: Record<string, unknown> = { name: 'Primary key', scopes: ['search'] },
): Promise<{ id: string; secret: string; scopes: string[] }> {
  const created = await request(app)
    .post('/api/v1/account/api-keys')
    .set('Authorization', `Bearer ${token}`)
    .send(body);
  expect(created.status).toBe(201);
  expect(created.headers['cache-control']).toBe('no-store');
  return created.body.data;
}

function search(app: Express, number: string, credential: { apiKey?: string; bearer?: string }) {
  const req = request(app).post('/api/v1/search').send({ number });
  if (credential.apiKey) {
    return req.set('X-API-Key', credential.apiKey);
  }
  return req.set('Authorization', `Bearer ${credential.bearer}`);
}

async function activatePlan(
  runtime: ApplicationRuntime,
  userId: number,
  planId: 'starter' | 'professional' | 'enterprise',
): Promise<void> {
  // In production these rows are only written by BillingService from
  // signature-verified webhooks (covered in tests/phase4-billing.test.ts).
  await runtime.storage.upsertSubscription({
    userId,
    planId,
    status: 'active',
    billingProvider: 'stripe',
    billingCustomerId: 'cus_test_plan',
    billingSubscriptionId: `sub_test_${planId}_${userId}`,
    currentPeriodStart: NOW,
    currentPeriodEnd: '2026-09-15T12:00:00.000Z',
    cancelAtPeriodEnd: false,
    now: NOW,
  });
}

const HIGH_LIMITS: TestEnv = {
  RATE_LIMIT_SEARCH_PER_MINUTE: '100',
  RATE_LIMIT_BULK_PER_MINUTE: '100',
  RATE_LIMIT_ADMIN_PER_MINUTE: '100',
  PLAN_FREE_SEARCH_PER_MINUTE: '100',
  PLAN_FREE_BULK_PER_MINUTE: '100',
  PLAN_FREE_ADMIN_PER_MINUTE: '100',
  ABUSE_LOOKUPS_PER_HOUR: '1000',
  ABUSE_BULK_ENTRIES_PER_HOUR: '1000',
  DAILY_LOOKUP_QUOTA: '100',
  PLAN_FREE_MONTHLY_LOOKUPS: '1000',
};

describe('Phase 4 developer portal and public catalog', () => {
  it('serves the self-hosted portal with strict CSP and the public plan/provider catalogs', async () => {
    const runtime = await createTestRuntime({ RATE_LIMIT_AUTH_MAX: '1000' });
    const app = createApp(runtime);
    try {
      const root = await request(app).get('/').expect(200);
      expect(root.headers['content-type']).toContain('text/html');
      expect(root.headers['cache-control']).toBe('no-store');
      expect(root.headers['x-powered-by']).toBeUndefined();
      expect(root.text).toContain('<title>CallerIntel Developer Portal</title>');
      expect(root.text).toContain('href="/portal/styles.css"');
      expect(root.text).toContain('src="/portal/app.js"');
      expect(root.text).not.toContain('<script>');
      expect(root.text).not.toContain('<style>');
      expect(root.text).not.toContain('onclick=');
      expect(root.text).not.toContain('style=');
      expect(root.text).toContain('/api/v1/account/usage');
      expect(root.text).toContain('/api/v1/plans');
      expect(root.text).toContain('/api/v1/providers');

      const csp = String(root.headers['content-security-policy']);
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("style-src 'self'");
      expect(csp).toContain("connect-src 'self'");
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).not.toContain('unsafe-inline');
      expect(csp).not.toContain('upgrade-insecure-requests');
      expect(root.headers['x-content-type-options']).toBe('nosniff');

      for (const alias of ['/portal', '/portal/']) {
        const page = await request(app).get(alias).expect(200);
        expect(page.text).toBe(root.text);
        expect(page.headers['content-type']).toContain('text/html');
      }

      const script = await request(app).get('/portal/app.js').expect(200);
      expect(script.headers['content-type']).toContain('javascript');
      expect(script.headers['cache-control']).toBe('no-cache');
      expect(script.text).toContain('/api/v1');
      expect(script.text).toContain('sessionStorage');
      // The portal never sends inline scripts or styles; CSP allows only /portal assets.
      expect(String(script.headers['content-security-policy'])).toContain("script-src 'self'");

      const styles = await request(app).get('/portal/styles.css').expect(200);
      expect(styles.headers['content-type']).toContain('text/css');
      expect(styles.headers['cache-control']).toBe('no-cache');
      expect(styles.text.length).toBeGreaterThan(100);

      // Unknown routes keep the JSON error envelope.
      const missing = await request(app).get('/does-not-exist').expect(404);
      expect(missing.body).toMatchObject({
        success: false,
        error: { code: 'NOT_FOUND' },
      });

      const plans = await request(app).get('/api/v1/plans').expect(200);
      expect(plans.headers['content-type']).toContain('application/json');
      expect(plans.body.data.defaultPlan).toBe('free');
      expect(plans.body.data.billing).toEqual({ enabled: false, provider: 'disabled' });
      expect(plans.body.data.total).toBe(4);
      expect(plans.body.data.items.map((plan: { id: string }) => plan.id)).toEqual([
        'free',
        'starter',
        'professional',
        'enterprise',
      ]);
      expect(plans.body.data.items[0]).toMatchObject({
        id: 'free',
        monthlyLookups: 200,
        maxApiKeys: 2,
        purchaseAvailable: false,
        rateLimits: {
          searchPerMinute: 30,
          bulkPerMinute: 5,
          historyPerMinute: 30,
          adminPerMinute: 10,
        },
      });
      expect(plans.body.data.items.slice(1).every((plan: { purchaseAvailable: boolean }) => !plan.purchaseAvailable)).toBe(true);
      const planText = JSON.stringify(plans.body);
      expect(planText).not.toContain('STRIPE');
      expect(planText).not.toContain('price_');

      const providers = await request(app).get('/api/v1/providers').expect(200);
      expect(providers.body.data.default).toBe('mock');
      expect(providers.body.data.total).toBe(1);
      expect(providers.body.data.items[0]).toMatchObject({
        name: 'mock',
        type: 'mock',
        simulated: true,
        default: true,
        capabilities: ['caller_name', 'business_name', 'line_type', 'carrier'],
        available: true,
        status: 'available',
        circuit: { state: 'closed' },
        health: { state: 'unobserved' },
      });
    } finally {
      await runtime.close();
    }
  });
});

describe('Phase 4 subscription entitlements, quotas, and usage', () => {
  it('enforces the monthly plan quota for account-owned keys, aggregates usage, and unlocks on upgrade', async () => {
    const { app, runtime, fake } = await createAppWithFakeClock({
      ...HIGH_LIMITS,
      DAILY_LOOKUP_QUOTA: '10',
      PLAN_FREE_MONTHLY_LOOKUPS: '3',
      PLAN_STARTER_MONTHLY_LOOKUPS: '50',
    });
    try {
      const { userId, token } = await registerAndLogin(app, 'quota@example.test');
      const key = await createAccountKey(app, token);
      expect(key.scopes).toEqual(['search']);

      // One session-authorized lookup and two API-key lookups exhaust the Free monthly quota.
      const sessionSearch = await search(app, '+919876543210', { bearer: token });
      expect(sessionSearch.status).toBe(200);
      for (const number of ['+919876543211', '+919876543212']) {
        const ok = await search(app, number, { apiKey: key.secret });
        expect(ok.status).toBe(200);
      }

      const denied = await search(app, '+919876543213', { apiKey: key.secret });
      expect(denied.status).toBe(429);
      expect(denied.body.error.code).toBe('MONTHLY_QUOTA_EXCEEDED');
      expect(denied.body.error.details).toEqual({
        scope: 'monthly',
        limit: 3,
        used: 3,
        requested: 1,
        resetAt: MONTH_END,
      });
      expect(denied.body.error.retryAfterSeconds).toBeGreaterThan(0);
      expect(denied.headers['retry-after']).toBe(String(denied.body.error.retryAfterSeconds));

      const usage = await request(app)
        .get('/api/v1/account/usage')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(usage.headers['cache-control']).toBe('no-store');
      expect(usage.body.data).toMatchObject({
        accountId: `user:${userId}`,
        month: '2026-08',
        periodStart: '2026-08-01T00:00:00.000Z',
        periodEnd: MONTH_END,
        resetsAt: MONTH_END,
        monthlyUsed: 3,
        monthlyLimit: 3,
        monthlyRemaining: 0,
        // Daily usage aggregates the session principal and every owned API key.
        dailyUsed: 3,
        dailyLimit: 10,
        dailyRemaining: 7,
        plan: { id: 'free', monthlyLookups: 3 },
        subscription: { status: 'active', billingProvider: 'none', planId: 'free' },
      });
      expect(usage.body.data.rateLimits).toEqual({
        searchPerMinute: 100,
        bulkPerMinute: 100,
        historyPerMinute: 30,
        adminPerMinute: 100,
      });

      // An active paid subscription raises the monthly ceiling for the same key.
      await activatePlan(runtime, userId, 'starter');
      const afterUpgrade = await search(app, '+919876543214', { apiKey: key.secret });
      expect(afterUpgrade.status).toBe(200);

      const upgradedUsage = await request(app)
        .get('/api/v1/account/usage')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(upgradedUsage.body.data).toMatchObject({
        monthlyUsed: 4,
        monthlyLimit: 50,
        monthlyRemaining: 46,
        dailyUsed: 4,
        dailyRemaining: 6,
        plan: { id: 'starter' },
        subscription: { status: 'active', planId: 'starter', billingProvider: 'stripe' },
      });

      // A past-due subscription falls back to Free and re-applies the Free ceiling.
      await runtime.storage.upsertSubscription({
        userId,
        planId: 'starter',
        status: 'past_due',
        billingProvider: 'stripe',
        billingCustomerId: 'cus_test_plan',
        billingSubscriptionId: `sub_test_starter_${userId}`,
        currentPeriodStart: NOW,
        currentPeriodEnd: '2026-09-15T12:00:00.000Z',
        cancelAtPeriodEnd: false,
        now: NOW,
      });
      const lapsedUsage = await request(app)
        .get('/api/v1/account/usage')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(lapsedUsage.body.data).toMatchObject({
        plan: { id: 'free', monthlyLookups: 3 },
        monthlyUsed: 4,
        monthlyLimit: 3,
        monthlyRemaining: 0,
        subscription: { status: 'past_due' },
      });
      const afterLapse = await search(app, '+919876543215', { apiKey: key.secret });
      expect(afterLapse.status).toBe(429);
      expect(afterLapse.body.error.code).toBe('MONTHLY_QUOTA_EXCEEDED');

      // A new UTC month resets the monthly bucket without manual intervention.
      // Advancing ~16 days also expires the original session, so sign in again.
      fake.advance(Date.parse(MONTH_END) - fake.clock().getTime() + 1_000);
      const expiredSession = await request(app)
        .get('/api/v1/account/usage')
        .set('Authorization', `Bearer ${token}`);
      expect(expiredSession.status).toBe(401);
      const relogin = await request(app)
        .post('/api/v1/auth/password/login')
        .send({ email: 'quota@example.test', password: PASSWORD })
        .expect(200);
      const nextMonth = await request(app)
        .get('/api/v1/account/usage')
        .set('Authorization', `Bearer ${relogin.body.data.token}`)
        .expect(200);
      expect(nextMonth.body.data).toMatchObject({
        month: '2026-09',
        monthlyUsed: 0,
        monthlyLimit: 3,
        monthlyRemaining: 3,
        periodStart: MONTH_END,
        periodEnd: '2026-10-01T00:00:00.000Z',
        dailyUsed: 0,
      });
    } finally {
      await runtime.close();
    }
  });

  it('keeps the daily quota for every credential and monthly-only enforcement for legacy keys', async () => {
    const { app, runtime } = await createAppWithFakeClock({
      ...HIGH_LIMITS,
      DAILY_LOOKUP_QUOTA: '2',
      PLAN_FREE_MONTHLY_LOOKUPS: '10',
    });
    try {
      const { token } = await registerAndLogin(app, 'daily@example.test');
      const key = await createAccountKey(app, token);

      expect((await search(app, '+919876543210', { apiKey: key.secret })).status).toBe(200);
      expect((await search(app, '+919876543211', { apiKey: key.secret })).status).toBe(200);
      // Two different numbers for the same key stay within the 10/month plan but exceed 2/day.
      const dailyDenied = await search(app, '+919876543212', { apiKey: key.secret });
      expect(dailyDenied.status).toBe(429);
      expect(dailyDenied.body.error.code).toBe('DAILY_QUOTA_EXCEEDED');
      expect(dailyDenied.body.error.details).toEqual({
        scope: 'daily',
        limit: 2,
        used: 2,
        requested: 1,
        resetAt: '2026-08-16T00:00:00.000Z',
      });

      // Legacy deployment keys have no billing account, so only the daily quota applies
      // even though PLAN_FREE_MONTHLY_LOOKUPS is configured.
      expect((await search(app, '+919876543210', { apiKey: API_KEYS.searchOnly.secret })).status).toBe(200);
      expect((await search(app, '+919876543211', { apiKey: API_KEYS.searchOnly.secret })).status).toBe(200);
      const legacyDenied = await search(app, '+919876543212', { apiKey: API_KEYS.searchOnly.secret });
      expect(legacyDenied.status).toBe(429);
      expect(legacyDenied.body.error.code).toBe('DAILY_QUOTA_EXCEEDED');
      expect(legacyDenied.body.error.details).toMatchObject({
        scope: 'daily',
        limit: 2,
        used: 2,
        requested: 1,
      });

      // Both credentials are independent; the account key is not blocked by the legacy key.
      const usage = await request(app)
        .get('/api/v1/account/usage')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(usage.body.data).toMatchObject({ monthlyUsed: 2, dailyUsed: 2 });
    } finally {
      await runtime.close();
    }
  });

  it('applies the lower of the plan and deployment rate limits per account-owned credential', async () => {
    const { app, runtime } = await createAppWithFakeClock({
      ...HIGH_LIMITS,
      PLAN_FREE_SEARCH_PER_MINUTE: '2',
      PLAN_STARTER_SEARCH_PER_MINUTE: '4',
      RATE_LIMIT_SEARCH_PER_MINUTE: '100',
    });
    try {
      const { userId, token } = await registerAndLogin(app, 'ratelimit@example.test');
      const key = await createAccountKey(app, token);

      const first = await search(app, '+919876543210', { apiKey: key.secret });
      expect(first.status).toBe(200);
      expect(first.headers['ratelimit-limit']).toBe('2');
      expect(first.headers['ratelimit-remaining']).toBe('1');
      const second = await search(app, '+919876543211', { apiKey: key.secret });
      expect(second.status).toBe(200);
      expect(second.headers['ratelimit-remaining']).toBe('0');

      const limited = await search(app, '+919876543212', { apiKey: key.secret });
      expect(limited.status).toBe(429);
      expect(limited.body.error.code).toBe('RATE_LIMITED');
      expect(limited.body.error.details).toMatchObject({ limit: 2 });
      expect(limited.headers['ratelimit-limit']).toBe('2');
      expect(limited.headers['retry-after']).toBeDefined();

      // Legacy keys keep the deployment-wide ceiling (100/min).
      const legacy = await search(app, '+919876543210', { apiKey: API_KEYS.searchOnly.secret });
      expect(legacy.status).toBe(200);
      expect(legacy.headers['ratelimit-limit']).toBe('100');

      // Upgrading the plan raises the ceiling for the same key without resetting the window.
      await activatePlan(runtime, userId, 'starter');
      const upgraded = await search(app, '+919876543213', { apiKey: key.secret });
      expect(upgraded.status).toBe(200);
      expect(upgraded.headers['ratelimit-limit']).toBe('4');
      expect(upgraded.headers['ratelimit-remaining']).toBe('1');
      const upgradedLast = await search(app, '+919876543214', { apiKey: key.secret });
      expect(upgradedLast.status).toBe(200);
      expect(upgradedLast.headers['ratelimit-remaining']).toBe('0');
      const upgradedLimited = await search(app, '+919876543215', { apiKey: key.secret });
      expect(upgradedLimited.status).toBe(429);
      expect(upgradedLimited.headers['ratelimit-limit']).toBe('4');
    } finally {
      await runtime.close();
    }
  });

  it('never exceeds the monthly quota or API-key allowance under concurrency', async () => {
    const { app, runtime } = await createAppWithFakeClock({
      ...HIGH_LIMITS,
      PLAN_FREE_MONTHLY_LOOKUPS: '3',
      PLAN_FREE_MAX_API_KEYS: '2',
    });
    try {
      const { token } = await registerAndLogin(app, 'concurrent@example.test');
      const key = await createAccountKey(app, token);

      const attempts = await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          search(app, `+91987654${String(3000 + index).padStart(4, '0')}`, { apiKey: key.secret }),
        ),
      );
      const allowed = attempts.filter((response) => response.status === 200);
      const denied = attempts.filter((response) => response.status === 429);
      expect(allowed).toHaveLength(3);
      expect(denied).toHaveLength(5);
      expect(
        denied.every((response) => response.body.error.code === 'MONTHLY_QUOTA_EXCEEDED'),
      ).toBe(true);

      const usage = await request(app)
        .get('/api/v1/account/usage')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(usage.body.data).toMatchObject({ monthlyUsed: 3, monthlyRemaining: 0, dailyUsed: 3 });

      // Concurrent key creation is serialized so the plan's key allowance cannot be exceeded.
      const creations = await Promise.all(
        Array.from({ length: 3 }, (_, index) =>
          request(app)
            .post('/api/v1/account/api-keys')
            .set('Authorization', `Bearer ${token}`)
            .send({ name: `Concurrent key ${index}`, scopes: ['search'] }),
        ),
      );
      expect(creations.filter((response) => response.status === 201)).toHaveLength(1);
      expect(creations.filter((response) => response.status === 409)).toHaveLength(2);
      expect(
        creations
          .filter((response) => response.status === 409)
          .every((response) => response.body.error.code === 'API_KEY_LIMIT_REACHED'),
      ).toBe(true);

      const listed = await request(app)
        .get('/api/v1/account/api-keys')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(listed.body.data.total).toBe(2);
    } finally {
      await runtime.close();
    }
  });
});

describe('Phase 4 abuse protection and authorization boundaries', () => {
  it('enforces hourly lookup and bulk-entry abuse ceilings and audits violations', async () => {
    const { app, runtime, fake } = await createAppWithFakeClock({
      ...HIGH_LIMITS,
      ABUSE_LOOKUPS_PER_HOUR: '2',
      ABUSE_BULK_ENTRIES_PER_HOUR: '3',
    });
    try {
      expect((await search(app, '+919876543210', { apiKey: API_KEYS.full.secret })).status).toBe(200);
      expect((await search(app, '+919876543211', { apiKey: API_KEYS.full.secret })).status).toBe(200);

      const lookupDenied = await search(app, '+919876543212', { apiKey: API_KEYS.full.secret });
      expect(lookupDenied.status).toBe(429);
      expect(lookupDenied.body.error.code).toBe('ABUSE_LIMIT_EXCEEDED');
      expect(lookupDenied.body.error.details).toMatchObject({
        metric: 'lookups',
        limit: 2,
        requested: 1,
      });
      expect(lookupDenied.body.error.retryAfterSeconds).toBeGreaterThan(0);
      expect(lookupDenied.headers['retry-after']).toBe(
        String(lookupDenied.body.error.retryAfterSeconds),
      );

      const bulkOk = await request(app)
        .post('/api/v1/search/bulk')
        .set('X-API-Key', API_KEYS.full.secret)
        .send({ numbers: ['+919876543220', '+919876543221', '+919876543222'] });
      expect(bulkOk.status).toBe(200);

      const bulkDenied = await request(app)
        .post('/api/v1/search/bulk')
        .set('X-API-Key', API_KEYS.full.secret)
        .send({ numbers: ['+919876543223'] });
      expect(bulkDenied.status).toBe(429);
      expect(bulkDenied.body.error.code).toBe('ABUSE_LIMIT_EXCEEDED');
      expect(bulkDenied.body.error.details).toMatchObject({
        metric: 'bulk_entries',
        limit: 3,
        requested: 1,
      });

      const audit = await runtime.storage.listAuditEvents({
        limit: 50,
        offset: 0,
        now: fake.clock().toISOString(),
        eventType: 'abuse.limit_exceeded',
        principalId: 'apiKey:full-key',
      });
      expect(audit.total).toBe(2);
      expect(audit.items.map((event) => event.detail?.metric).sort()).toEqual([
        'bulk_entries',
        'lookups',
      ]);
      expect(audit.items.every((event) => event.principalId === 'apiKey:full-key')).toBe(true);
      expect(JSON.stringify(audit.items)).not.toContain(API_KEYS.full.secret);
    } finally {
      await runtime.close();
    }
  });

  it('enforces session-only account routes, key ownership, and scope boundaries', async () => {
    const { app, runtime } = await createAppWithFakeClock(HIGH_LIMITS);
    try {
      const alice = await registerAndLogin(app, 'alice@example.test');
      const bob = await registerAndLogin(app, 'bob@example.test');
      const aliceKey = await createAccountKey(app, alice.token, {
        name: 'Alice search key',
        scopes: ['search'],
      });

      // API keys cannot use account or billing endpoints.
      for (const path of [
        '/api/v1/account/me',
        '/api/v1/account/usage',
        '/api/v1/account/sessions',
        '/api/v1/account/api-keys',
      ]) {
        const byKey = await request(app).get(path).set('X-API-Key', aliceKey.secret);
        expect(byKey.status).toBe(401);
        expect(byKey.body.error.code).toBe('SESSION_REQUIRED');
      }
      const createByKey = await request(app)
        .post('/api/v1/account/api-keys')
        .set('X-API-Key', aliceKey.secret)
        .send({ name: 'nope' });
      expect(createByKey.status).toBe(401);
      expect(createByKey.body.error.code).toBe('SESSION_REQUIRED');
      const deleteByKey = await request(app)
        .delete('/api/v1/account')
        .set('X-API-Key', aliceKey.secret)
        .send({ confirm: 'DELETE' });
      expect(deleteByKey.status).toBe(401);
      expect(deleteByKey.body.error.code).toBe('SESSION_REQUIRED');

      // Missing credentials never reach account data.
      const anonymous = await request(app).get('/api/v1/account/me');
      expect(anonymous.status).toBe(401);
      expect(anonymous.body.error.code).toBe('AUTHENTICATION_REQUIRED');

      // A search-only key cannot call bulk or history endpoints.
      const bulkBySearchKey = await request(app)
        .post('/api/v1/search/bulk')
        .set('X-API-Key', aliceKey.secret)
        .send({ numbers: ['+919876543210'] });
      expect(bulkBySearchKey.status).toBe(403);
      expect(bulkBySearchKey.body.error.code).toBe('INSUFFICIENT_SCOPE');
      const historyBySearchKey = await request(app)
        .get('/api/v1/history')
        .set('X-API-Key', aliceKey.secret);
      expect(historyBySearchKey.status).toBe(403);

      // Account-owned keys cannot be granted admin scope or an empty scope list.
      for (const scopes of [['admin'], []]) {
        const bad = await request(app)
          .post('/api/v1/account/api-keys')
          .set('Authorization', `Bearer ${alice.token}`)
          .send({ name: 'Bad scopes', scopes });
        expect(bad.status).toBe(400);
        expect(bad.body.error.code).toBe('VALIDATION_ERROR');
      }

      // Bob cannot see, rotate, or revoke Alice's key or sessions.
      const bobKeys = await request(app)
        .get('/api/v1/account/api-keys')
        .set('Authorization', `Bearer ${bob.token}`)
        .expect(200);
      expect(bobKeys.body.data.items).toEqual([]);
      const bobRotate = await request(app)
        .post(`/api/v1/account/api-keys/${aliceKey.id}/rotate`)
        .set('Authorization', `Bearer ${bob.token}`);
      expect(bobRotate.status).toBe(404);
      const bobRevoke = await request(app)
        .delete(`/api/v1/account/api-keys/${aliceKey.id}`)
        .set('Authorization', `Bearer ${bob.token}`);
      expect(bobRevoke.status).toBe(404);

      const aliceSessions = await request(app)
        .get('/api/v1/account/sessions')
        .set('Authorization', `Bearer ${alice.token}`)
        .expect(200);
      expect(aliceSessions.body.data.total).toBe(1);
      const aliceSessionId = aliceSessions.body.data.items[0].id as string;
      const bobRevokeSession = await request(app)
        .delete(`/api/v1/account/sessions/${aliceSessionId}`)
        .set('Authorization', `Bearer ${bob.token}`);
      expect(bobRevokeSession.status).toBe(404);

      // Deletion requires explicit confirmation and invalidates the session.
      const noConfirm = await request(app)
        .delete('/api/v1/account')
        .set('Authorization', `Bearer ${alice.token}`)
        .send({});
      expect(noConfirm.status).toBe(400);
      expect(noConfirm.body.error.code).toBe('VALIDATION_ERROR');
      const deleted = await request(app)
        .delete('/api/v1/account')
        .set('Authorization', `Bearer ${alice.token}`)
        .send({ confirm: 'DELETE' });
      expect(deleted.status).toBe(200);
      expect(deleted.body.data.deleted).toBe(true);
      const afterDelete = await request(app).get('/api/v1/account/me').set('Authorization', `Bearer ${alice.token}`);
      expect(afterDelete.status).toBe(401);
      const keyAfterDelete = await search(app, '+919876543210', { apiKey: aliceKey.secret });
      expect(keyAfterDelete.status).toBe(401);
      expect(keyAfterDelete.body.error.code).toBe('INVALID_CREDENTIALS');
      // Bob's account is unaffected.
      await request(app)
        .get('/api/v1/account/me')
        .set('Authorization', `Bearer ${bob.token}`)
        .expect(200);
    } finally {
      await runtime.close();
    }
  });
});

describe('Phase 4 health, readiness, and database failure recovery', () => {
  it('separates liveness from readiness and recovers when the database becomes reachable again', async () => {
    const runtime = await createTestRuntime({ RATE_LIMIT_AUTH_MAX: '1000' });
    const app = createApp(runtime);
    const healthCheckSpy = jest.spyOn(runtime.storage, 'healthCheck');
    try {
      const live = await request(app).get('/api/v1/health/live').expect(200);
      expect(live.body).toMatchObject({ status: 'ok', version: expect.any(String) });
      expect(live.headers['cache-control']).toBe('no-store');

      const ready = await request(app).get('/api/v1/health/ready').expect(200);
      expect(ready.body).toMatchObject({
        status: 'ready',
        checks: { database: 'ok', providers: 'ok' },
      });

      // Simulate a database outage: liveness stays green, readiness and detailed health fail.
      healthCheckSpy.mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'));
      const notReady = await request(app).get('/api/v1/health/ready');
      expect(notReady.status).toBe(503);
      expect(notReady.body).toMatchObject({
        status: 'not_ready',
        checks: { database: 'error', providers: 'ok' },
      });

      healthCheckSpy.mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'));
      const degraded = await request(app).get('/api/v1/health');
      expect(degraded.status).toBe(503);
      expect(degraded.body).toMatchObject({
        status: 'degraded',
        checks: { database: 'error' },
      });
      expect(JSON.stringify(degraded.body)).not.toContain('SQLITE_BUSY');

      await request(app).get('/api/v1/health/live').expect(200);

      // The next health check succeeds without restarting the process (recovery path).
      const recovered = await request(app).get('/api/v1/health/ready').expect(200);
      expect(recovered.body).toMatchObject({
        status: 'ready',
        checks: { database: 'ok', providers: 'ok' },
      });
    } finally {
      healthCheckSpy.mockRestore();
      await runtime.close();
    }
  });

  it('fails startup cleanly when the configured database path is unusable', async () => {
    // A directory cannot be opened as a SQLite database file; startup must fail
    // with an error rather than serving traffic with an uninitialized store.
    const temp = createTempDir('caller-intel-bad-db-');
    try {
      const config = loadConfig(
        baseEnv({
          SQLITE_PATH: temp.dir,
          RATE_LIMIT_AUTH_MAX: '1000',
        }),
      );
      await expect(
        createRuntime(config, { logger: silentLogger() }).then((runtime) => runtime.close()),
      ).rejects.toThrow();
    } finally {
      temp.cleanup();
    }
  });
});
