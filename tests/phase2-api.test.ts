import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/api/app';
import { loadConfig } from '../src/config';
import { createRuntime, type ApplicationRuntime } from '../src/runtime';
import { createFakeClock } from '../src/utils/clock';
import { silentLogger } from '../src/utils/logger';
import { API_KEYS, baseEnv, createTempDir, createTestRuntime, type TestEnv } from './helpers';

const SEARCH_BODY = { number: '+919876543210' };
const FOUND_PAYLOAD = {
  found: true,
  caller: { name: 'Authorized Example', country: 'US' },
  confidence: 0.95,
  attribution: { source: 'Partner Records', attribution: 'Licensed data.' },
};

async function startProviderStub(initialHandler: (response: ServerResponse) => void): Promise<{
  url: string;
  setHandler(handler: (response: ServerResponse) => void): void;
  close(): Promise<void>;
}> {
  let handler = initialHandler;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => handler(res));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    setHandler: (next) => {
      handler = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(payload));
}

async function createTestApp(
  overrides: TestEnv = {},
  clockStart = '2026-08-01T10:00:00.000Z',
): Promise<{ app: Express; runtime: ApplicationRuntime; fake: ReturnType<typeof createFakeClock> }> {
  const fake = createFakeClock(clockStart);
  const runtime = await createTestRuntime(overrides, { clock: fake.clock });
  return { app: createApp(runtime), runtime, fake };
}

async function loginViaOtp(app: Express, identifier: string): Promise<{ token: string; userId: number }> {
  const requested = await request(app).post('/api/v1/auth/login').send({ identifier });
  expect(requested.status).toBe(200);
  const verified = await request(app)
    .post('/api/v1/auth/verify-otp')
    .send({ identifier, challengeId: requested.body.data.challengeId, code: requested.body.data.developmentCode });
  expect(verified.status).toBe(200);
  return { token: verified.body.data.token, userId: verified.body.data.user.id };
}

describe('Phase 2 provider health monitoring', () => {
  let stub: Awaited<ReturnType<typeof startProviderStub>>;
  let runtime: ApplicationRuntime | undefined;

  afterEach(async () => {
    await runtime?.close();
    runtime = undefined;
    await stub?.close();
  });

  it('reports passive provider health transitions without spending extra provider quota', async () => {
    stub = await startProviderStub((response) => sendJson(response, 500, { message: 'outage' }));
    const fake = createFakeClock('2026-08-01T10:00:00.000Z');
    const config = loadConfig(
      baseEnv({
        PROVIDER: 'acme-health',
        ALLOW_MOCK_PROVIDER: undefined,
        PROVIDER_BASE_URL: stub.url,
        PROVIDER_API_KEY: 'provider-secret-that-must-not-leak',
        PROVIDER_MAX_RETRIES: '0',
      }),
    );
    runtime = await createRuntime(config, { clock: fake.clock, logger: silentLogger() });
    const app = createApp(runtime);

    const initial = await request(app).get('/api/v1/health');
    expect(initial.status).toBe(200);
    expect(initial.body.provider).toEqual({
      name: 'acme-health',
      simulated: false,
      status: 'configured',
      health: {
        state: 'unobserved',
        totalSuccesses: 0,
        totalFailures: 0,
        consecutiveFailures: 0,
        lastSuccessAt: null,
        lastFailureAt: null,
        lastErrorCode: null,
      },
    });

    const failed = await request(app)
      .post('/api/v1/search')
      .set('X-API-Key', API_KEYS.searchOnly.secret)
      .send(SEARCH_BODY);
    expect(failed.status).toBe(503);
    expect(failed.body.error.code).toBe('PROVIDER_UNAVAILABLE');
    expect(JSON.stringify(failed.body)).not.toContain('provider-secret-that-must-not-leak');

    const degraded = await request(app).get('/api/v1/health');
    expect(degraded.status).toBe(200);
    expect(degraded.body.provider).toMatchObject({
      name: 'acme-health',
      simulated: false,
      status: 'degraded',
      health: {
        state: 'degraded',
        totalSuccesses: 0,
        totalFailures: 1,
        consecutiveFailures: 1,
        lastSuccessAt: null,
        lastErrorCode: 'PROVIDER_UNAVAILABLE',
      },
    });
    expect(degraded.body.provider.health.lastFailureAt).toBe('2026-08-01T10:00:00.000Z');
    expect(JSON.stringify(degraded.body)).not.toContain('provider-secret-that-must-not-leak');

    stub.setHandler((response) => sendJson(response, 200, FOUND_PAYLOAD));
    fake.set('2026-08-01T10:01:00.000Z');
    const recovered = await request(app)
      .post('/api/v1/search')
      .set('X-API-Key', API_KEYS.searchOnly.secret)
      .send(SEARCH_BODY);
    expect(recovered.status).toBe(200);

    const healthy = await request(app).get('/api/v1/health');
    expect(healthy.status).toBe(200);
    expect(healthy.body.provider).toMatchObject({
      name: 'acme-health',
      simulated: false,
      status: 'configured',
      health: {
        state: 'healthy',
        totalSuccesses: 1,
        totalFailures: 1,
        consecutiveFailures: 0,
        lastSuccessAt: '2026-08-01T10:01:00.000Z',
        lastErrorCode: null,
      },
    });
  });

  it('marks the response degraded when the database check fails without leaking errors', async () => {
    const ctx = await createTestApp();
    runtime = ctx.runtime;
    jest.spyOn(ctx.runtime.storage, 'healthCheck').mockRejectedValueOnce(new Error('db down password=leak'));
    const response = await request(ctx.app).get('/api/v1/health');
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      status: 'degraded',
      checks: { database: 'error' },
      provider: { name: 'mock', simulated: true, status: 'configured' },
    });
    expect(JSON.stringify(response.body)).not.toContain('leak');

    const recovered = await request(ctx.app).get('/api/v1/health');
    expect(recovered.status).toBe(200);
    expect(recovered.body.checks.database).toBe('ok');
  });
});

describe('Phase 2 shared persistent rate limiting', () => {
  it('enforces one combined search limit across two app instances sharing SQLite', async () => {
    const temp = createTempDir('caller-intel-shared-rl-');
    const fake = createFakeClock('2026-08-01T10:00:00.000Z');
    const runs: ApplicationRuntime[] = [];
    try {
      const makeInstance = async (): Promise<{ app: Express; runtime: ApplicationRuntime }> => {
        const config = loadConfig(
          baseEnv({
            SQLITE_PATH: join(temp.dir, 'shared.db'),
            RATE_LIMIT_STORE: 'database',
            RATE_LIMIT_SEARCH_PER_MINUTE: '2',
            RATE_LIMIT_HISTORY_PER_MINUTE: '2',
            RATE_LIMIT_BULK_PER_MINUTE: '2',
            RATE_LIMIT_ADMIN_PER_MINUTE: '2',
          }),
        );
        const runtime = await createRuntime(config, {
          clock: fake.clock,
          logger: silentLogger(),
          cleanupOnStart: false,
        });
        runs.push(runtime);
        return { app: createApp(runtime), runtime };
      };
      const first = await makeInstance();
      const second = await makeInstance();

      const one = await request(first.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send(SEARCH_BODY);
      expect(one.status).toBe(200);
      expect(one.headers['ratelimit-limit']).toBe('2');
      expect(one.headers['ratelimit-remaining']).toBe('1');

      const two = await request(second.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send(SEARCH_BODY);
      expect(two.status).toBe(200);
      expect(two.headers['ratelimit-remaining']).toBe('0');

      const blockedFirst = await request(first.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send(SEARCH_BODY);
      expect(blockedFirst.status).toBe(429);
      expect(blockedFirst.headers['retry-after']).toBe('60');
      expect(blockedFirst.body.error).toMatchObject({
        code: 'RATE_LIMITED',
        details: { limit: 2, resetAt: '2026-08-01T10:01:00.000Z' },
      });

      const blockedSecond = await request(second.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send(SEARCH_BODY);
      expect(blockedSecond.status).toBe(429);

      fake.advance(60_000);
      const afterReset = await request(second.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send(SEARCH_BODY);
      expect(afterReset.status).toBe(200);

      // A concurrent burst across both instances must never allow more than
      // the remaining shared window budget.
      fake.advance(60_000);
      const burst = await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          request(index % 2 === 0 ? first.app : second.app)
            .post('/api/v1/search')
            .set('X-API-Key', API_KEYS.searchOnly.secret)
            .send(SEARCH_BODY),
        ),
      );
      const statuses = burst.map((response) => response.status);
      expect(statuses.filter((status) => status === 200)).toHaveLength(2);
      expect(statuses.filter((status) => status === 429)).toHaveLength(6);

      // Auth, bulk, history, and admin endpoints also use shared buckets.
      const authBurst = await Promise.all(
        Array.from({ length: 3 }, (_, index) =>
          request(index % 2 === 0 ? first.app : second.app)
            .post('/api/v1/auth/login')
            .send({ identifier: `shared-${index}@example.test` }),
        ),
      );
      // Default auth limit is 10, so these are not limited; bulk and history
      // use the specifically lowered limits below.
      expect(authBurst.every((response) => response.status === 200)).toBe(true);

      fake.advance(60_000);
      const bulkOne = await request(first.app)
        .post('/api/v1/search/bulk')
        .set('X-API-Key', API_KEYS.full.secret)
        .send({ numbers: ['+919876543210'] });
      expect(bulkOne.status).toBe(200);
      const bulkTwo = await request(second.app)
        .post('/api/v1/search/bulk')
        .set('X-API-Key', API_KEYS.full.secret)
        .send({ numbers: ['+919876543210'] });
      expect(bulkTwo.status).toBe(200);
      const bulkThree = await request(first.app)
        .post('/api/v1/search/bulk')
        .set('X-API-Key', API_KEYS.full.secret)
        .send({ numbers: ['+919876543210'] });
      expect(bulkThree.status).toBe(429);

      const historyOne = await request(first.app)
        .get('/api/v1/history')
        .set('X-API-Key', API_KEYS.historyOnly.secret);
      expect(historyOne.status).toBe(200);
      const historyTwo = await request(second.app)
        .get('/api/v1/history')
        .set('X-API-Key', API_KEYS.historyOnly.secret);
      expect(historyTwo.status).toBe(200);
      const historyThree = await request(first.app)
        .get('/api/v1/history')
        .set('X-API-Key', API_KEYS.historyOnly.secret);
      expect(historyThree.status).toBe(429);
    } finally {
      await Promise.all(runs.map((run) => run.close()));
      temp.cleanup();
    }
  });

  it('keeps memory-store limits independent per instance when explicitly configured', async () => {
    const first = await createTestApp({
      RATE_LIMIT_STORE: 'memory',
      RATE_LIMIT_SEARCH_PER_MINUTE: '1',
    });
    const second = await createTestApp({
      RATE_LIMIT_STORE: 'memory',
      RATE_LIMIT_SEARCH_PER_MINUTE: '1',
    });
    try {
      await request(first.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send(SEARCH_BODY)
        .expect(200);
      await request(first.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send(SEARCH_BODY)
        .expect(429);
      await request(second.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send(SEARCH_BODY)
        .expect(200);
    } finally {
      await first.runtime.close();
      await second.runtime.close();
    }
  });
});

describe('Phase 2 durable API key lifecycle', () => {
  it('creates, lists, rotates, expires, and revokes hashed API keys with admin scope', async () => {
    const ctx = await createTestApp();
    try {
      const { app, runtime, fake } = ctx;
      const admin = await runtime.apiKeyService.create({
        id: 'admin-key',
        name: 'Administrator',
        scopes: ['search', 'admin'],
      });
      expect(admin.secret).toMatch(/^cik_[A-Za-z0-9_-]{32,}$/);
      expect(admin).not.toHaveProperty('secretHash');

      const stored = await runtime.storage.listApiKeys();
      expect(stored.map((key) => key.id)).toEqual(['admin-key']);
      expect(stored[0]?.secretHash).not.toBe(admin.secret);
      expect(JSON.stringify(stored)).not.toContain(admin.secret);

      const expiresAt = '2026-08-01T12:00:00.000Z';
      const created = await request(app)
        .post('/api/v1/api-keys')
        .set('X-API-Key', admin.secret)
        .send({ id: 'svc-key', name: 'Service Key', scopes: ['search', 'history'], expiresAt });
      expect(created.status).toBe(201);
      expect(created.headers['cache-control']).toBe('no-store');
      expect(created.body).toMatchObject({
        success: true,
        data: {
          id: 'svc-key',
          name: 'Service Key',
          scopes: ['search', 'history'],
          createdAt: '2026-08-01T10:00:00.000Z',
          expiresAt,
          revokedAt: null,
          lastUsedAt: null,
          secret: expect.stringMatching(/^cik_/),
        },
      });
      expect(created.body.data).not.toHaveProperty('secretHash');
      const serviceSecret = created.body.data.secret as string;
      expect(serviceSecret).not.toBe(admin.secret);

      // REST-originated lifecycle events attribute the authenticated admin
      // principal and request ID without ever recording the raw secret.
      const createdEvents = await runtime.storage.listAuditEvents({
        limit: 100,
        offset: 0,
        now: runtime.clock().toISOString(),
      });
      const createdEvent = createdEvents.items.find(
        (event) => event.eventType === 'apikey.created' && event.detail?.keyId === 'svc-key',
      );
      expect(createdEvent).toMatchObject({
        principalId: 'apiKey:admin-key',
        requestId: expect.any(String),
        detail: { keyId: 'svc-key', scopes: ['search', 'history'], expiresAt },
      });
      expect(JSON.stringify(createdEvents.items)).not.toContain(serviceSecret);

      // The durable key works for search and records last-used metadata.
      const searched = await request(app)
        .post('/api/v1/search')
        .set('X-API-Key', serviceSecret)
        .send(SEARCH_BODY);
      expect(searched.status).toBe(200);

      const listed = await request(app).get('/api/v1/api-keys').set('X-API-Key', admin.secret);
      expect(listed.status).toBe(200);
      expect(listed.body.data.total).toBe(2);
      expect(JSON.stringify(listed.body)).not.toContain(serviceSecret);
      expect(JSON.stringify(listed.body)).not.toContain(admin.secret);
      expect(JSON.stringify(listed.body)).not.toContain('secretHash');
      const listedService = (listed.body.data.items as Array<Record<string, unknown>>).find(
        (item) => item.id === 'svc-key',
      );
      expect(listedService).toMatchObject({ lastUsedAt: '2026-08-01T10:00:00.000Z' });

      // Non-admin API keys cannot manage keys.
      const forbidden = await request(app).get('/api/v1/api-keys').set('X-API-Key', serviceSecret);
      expect(forbidden.status).toBe(403);
      expect(forbidden.body.error).toMatchObject({
        code: 'INSUFFICIENT_SCOPE',
        details: { requiredScope: 'admin' },
      });

      // Ordinary user sessions do not have the admin scope; sessions for
      // users whose database role is "admin" do.
      const user = await loginViaOtp(app, 'member@example.test');
      const userDenied = await request(app)
        .get('/api/v1/api-keys')
        .set('Authorization', `Bearer ${user.token}`);
      expect(userDenied.status).toBe(403);
      expect(userDenied.body.error.code).toBe('INSUFFICIENT_SCOPE');

      await runtime.storage.upsertUserByIdentifier({
        identifierHash: runtime.hasher.hash('role-admin@example.test'),
        identifierMasked: 'r***@example.test',
        role: 'admin',
        now: runtime.clock().toISOString(),
      });
      const roleAdmin = await loginViaOtp(app, 'role-admin@example.test');
      const roleAdminList = await request(app)
        .get('/api/v1/api-keys')
        .set('Authorization', `Bearer ${roleAdmin.token}`);
      expect(roleAdminList.status).toBe(200);
      expect(roleAdminList.body.data.total).toBe(2);
      expect(JSON.stringify(roleAdminList.body)).not.toContain(admin.secret);

      // Conflicts, validation errors, and reserved environment key ids.
      const reserved = await request(app)
        .post('/api/v1/api-keys')
        .set('X-API-Key', admin.secret)
        .send({ id: API_KEYS.full.id, scopes: ['search'] });
      expect(reserved.status).toBe(409);
      expect(reserved.body.error.code).toBe('API_KEY_EXISTS');

      const duplicate = await request(app)
        .post('/api/v1/api-keys')
        .set('X-API-Key', admin.secret)
        .send({ id: 'svc-key', scopes: ['search'] });
      expect(duplicate.status).toBe(409);

      const badScope = await request(app)
        .post('/api/v1/api-keys')
        .set('X-API-Key', admin.secret)
        .send({ id: 'bad-key', scopes: ['root'] });
      expect(badScope.status).toBe(400);
      expect(badScope.body.error).toMatchObject({ code: 'VALIDATION_ERROR' });

      const pastExpiry = await request(app)
        .post('/api/v1/api-keys')
        .set('X-API-Key', admin.secret)
        .send({ id: 'past-key', expiresAt: '2026-08-01T09:00:00.000Z' });
      expect(pastExpiry.status).toBe(400);
      expect(pastExpiry.body.error.message).toMatch(/future/);

      // Rotation invalidates the old secret immediately.
      const rotated = await request(app)
        .post('/api/v1/api-keys/svc-key/rotate')
        .set('X-API-Key', admin.secret);
      expect(rotated.status).toBe(200);
      expect(rotated.headers['cache-control']).toBe('no-store');
      expect(rotated.body.data.secret).toMatch(/^cik_/);
      expect(rotated.body.data.secret).not.toBe(serviceSecret);
      const rotatedSecret = rotated.body.data.secret as string;

      const oldSecretSearch = await request(app)
        .post('/api/v1/search')
        .set('X-API-Key', serviceSecret)
        .send(SEARCH_BODY);
      expect(oldSecretSearch.status).toBe(401);
      expect(oldSecretSearch.headers['www-authenticate']).toBe('Bearer realm="callerintel"');
      await request(app)
        .post('/api/v1/search')
        .set('X-API-Key', rotatedSecret)
        .send(SEARCH_BODY)
        .expect(200);

      // Revocation invalidates the rotated secret and prevents further rotation.
      const revoked = await request(app)
        .delete('/api/v1/api-keys/svc-key')
        .set('X-API-Key', admin.secret);
      expect(revoked.status).toBe(200);
      expect(revoked.body.data.revokedAt).toBe('2026-08-01T10:00:00.000Z');

      const revokedSearch = await request(app)
        .post('/api/v1/search')
        .set('X-API-Key', rotatedSecret)
        .send(SEARCH_BODY);
      expect(revokedSearch.status).toBe(401);

      const rotateRevoked = await request(app)
        .post('/api/v1/api-keys/svc-key/rotate')
        .set('X-API-Key', admin.secret);
      expect(rotateRevoked.status).toBe(409);
      expect(rotateRevoked.body.error.code).toBe('API_KEY_REVOKED');

      const missing = await request(app)
        .delete('/api/v1/api-keys/does-not-exist')
        .set('X-API-Key', admin.secret);
      expect(missing.status).toBe(404);

      // Expiry is enforced using the runtime clock.
      const shortLived = await request(app)
        .post('/api/v1/api-keys')
        .set('X-API-Key', admin.secret)
        .send({ id: 'short-key', scopes: ['search'], expiresAt: '2026-08-01T10:01:00.000Z' });
      expect(shortLived.status).toBe(201);
      const shortSecret = shortLived.body.data.secret as string;
      await request(app)
        .post('/api/v1/search')
        .set('X-API-Key', shortSecret)
        .send(SEARCH_BODY)
        .expect(200);

      fake.advance(61_000);
      const expiredSearch = await request(app)
        .post('/api/v1/search')
        .set('X-API-Key', shortSecret)
        .send(SEARCH_BODY);
      expect(expiredSearch.status).toBe(401);
      expect(expiredSearch.body.error.code).toBe('INVALID_CREDENTIALS');

      // Rotating an expired key would hand out a secret that can never
      // authenticate, so it is rejected instead.
      const rotateExpired = await request(app)
        .post('/api/v1/api-keys/short-key/rotate')
        .set('X-API-Key', admin.secret);
      expect(rotateExpired.status).toBe(409);
      expect(rotateExpired.body.error).toMatchObject({ code: 'API_KEY_EXPIRED' });

      const lifecycleEvents = await runtime.storage.listAuditEvents({
        limit: 100,
        offset: 0,
        now: runtime.clock().toISOString(),
      });
      for (const eventType of ['apikey.rotated', 'apikey.revoked']) {
        const event = lifecycleEvents.items.find(
          (item) => item.eventType === eventType && item.detail?.keyId === 'svc-key',
        );
        expect(event).toMatchObject({ principalId: 'apiKey:admin-key' });
        expect(event?.requestId).toEqual(expect.any(String));
      }
      expect(JSON.stringify(lifecycleEvents.items)).not.toContain(shortSecret);
      expect(JSON.stringify(lifecycleEvents.items)).not.toContain(rotatedSecret);
      expect(JSON.stringify(lifecycleEvents.items)).not.toContain(admin.secret);

      // Environment-configured keys remain valid alongside durable keys.
      await request(app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.full.secret)
        .send(SEARCH_BODY)
        .expect(200);
    } finally {
      await ctx.runtime.close();
    }
  });

  it('supports ?format= on API-key routes and keeps secret responses no-store', async () => {
    const ctx = await createTestApp();
    try {
      const { app, runtime } = ctx;
      const admin = await runtime.apiKeyService.create({ id: 'admin-format', scopes: ['admin'] });

      const createdXml = await request(app)
        .post('/api/v1/api-keys?format=xml')
        .set('X-API-Key', admin.secret)
        .send({ id: 'fmt-key', name: 'Format Key', scopes: ['search'] });
      expect(createdXml.status).toBe(201);
      expect(createdXml.headers['content-type']).toContain('application/xml');
      expect(createdXml.headers['cache-control']).toBe('no-store');
      expect(createdXml.text).toContain('fmt-key');
      const createdSecret = /cik_[A-Za-z0-9_-]+/.exec(createdXml.text)?.[0];
      expect(createdSecret).toBeDefined();

      // The rendered XML secret is the real one-time secret and authenticates.
      await request(app)
        .post('/api/v1/search')
        .set('X-API-Key', createdSecret as string)
        .send(SEARCH_BODY)
        .expect(200);

      const rotatedYaml = await request(app)
        .post('/api/v1/api-keys/fmt-key/rotate?format=yaml')
        .set('X-API-Key', admin.secret);
      expect(rotatedYaml.status).toBe(200);
      expect(rotatedYaml.headers['content-type']).toContain('application/yaml');
      expect(rotatedYaml.headers['cache-control']).toBe('no-store');
      expect(rotatedYaml.text).toMatch(/cik_[A-Za-z0-9_-]+/);

      const listedYaml = await request(app)
        .get('/api/v1/api-keys?format=yaml')
        .set('X-API-Key', admin.secret);
      expect(listedYaml.status).toBe(200);
      expect(listedYaml.headers['content-type']).toContain('application/yaml');
      expect(listedYaml.text).toContain('fmt-key');
      expect(listedYaml.text).not.toMatch(/cik_/);
      expect(listedYaml.headers['cache-control']).toBeUndefined();

      const badFormat = await request(app)
        .get('/api/v1/api-keys?format=bogus')
        .set('X-API-Key', admin.secret);
      expect(badFormat.status).toBe(400);
      expect(badFormat.body.error.code).toBe('VALIDATION_ERROR');

      const unexpectedQuery = await request(app)
        .post('/api/v1/api-keys?extra=1')
        .set('X-API-Key', admin.secret)
        .send({ id: 'never-created' });
      expect(unexpectedQuery.status).toBe(400);
      expect(unexpectedQuery.body.error.code).toBe('VALIDATION_ERROR');

      const unknownRotate = await request(app)
        .post('/api/v1/api-keys/nope/rotate')
        .set('X-API-Key', admin.secret);
      expect(unknownRotate.status).toBe(404);
      expect(unknownRotate.body.error.code).toBe('NOT_FOUND');

      const unknownRevoke = await request(app)
        .delete('/api/v1/api-keys/nope')
        .set('X-API-Key', admin.secret);
      expect(unknownRevoke.status).toBe(404);
      expect(unknownRevoke.body.error.code).toBe('NOT_FOUND');
    } finally {
      await ctx.runtime.close();
    }
  });

  it('validates API key service inputs directly', async () => {
    const ctx = await createTestApp();
    try {
      const { apiKeyService } = ctx.runtime;
      await expect(
        apiKeyService.create({ id: 'bad id!', scopes: ['search'] }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      await expect(apiKeyService.create({ id: 'empty-scopes', scopes: [] })).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      });
      await expect(
        apiKeyService.create({ id: 'unknown-scope', scopes: ['root' as never] }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      await expect(apiKeyService.create({ id: 'bad-time', expiresAt: 'not-a-date' })).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      });
      await expect(apiKeyService.rotate('missing')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(apiKeyService.revoke('missing')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(await apiKeyService.authenticate('not-a-key')).toBeNull();
      expect(await apiKeyService.authenticate(null)).toBeNull();
      expect(await apiKeyService.authenticate('x'.repeat(513))).toBeNull();
    } finally {
      await ctx.runtime.close();
    }
  });
});

describe('Phase 2 session idle timeout and logout-all', () => {
  it('expires and revokes sessions after the idle timeout while extending on activity', async () => {
    const ctx = await createTestApp({
      SESSION_IDLE_TIMEOUT_MINUTES: '1',
      SESSION_TTL_MINUTES: '60',
    });
    try {
      const { app, runtime, fake } = ctx;
      const { token } = await loginViaOtp(app, 'idle@example.test');

      await request(app).get('/api/v1/history').set('Authorization', `Bearer ${token}`).expect(200);
      fake.advance(50_000);
      await request(app).get('/api/v1/history').set('Authorization', `Bearer ${token}`).expect(200);
      fake.advance(50_000);
      await request(app).get('/api/v1/history').set('Authorization', `Bearer ${token}`).expect(200);
      // Activity at t+100s reset the idle deadline; the session is rejected
      // only after a further full idle window without use.
      fake.advance(61_000);
      const expired = await request(app).get('/api/v1/history').set('Authorization', `Bearer ${token}`);
      expect(expired.status).toBe(401);
      expect(expired.headers['www-authenticate']).toBe('Bearer realm="callerintel"');
      expect(expired.body.error.code).toBe('INVALID_CREDENTIALS');

      const tokenHash = runtime.hasher.hash(token);
      const session = await runtime.storage.findSessionByTokenHash(tokenHash);
      expect(session?.revokedAt).toBe('2026-08-01T10:02:41.000Z');

      // Even if the idle timeout is later relaxed, the revoked token stays dead.
      const stillInvalid = await request(app)
        .get('/api/v1/history')
        .set('Authorization', `Bearer ${token}`);
      expect(stillInvalid.status).toBe(401);
    } finally {
      await ctx.runtime.close();
    }
  });

  it('revokes every session for the user via logout-all and rejects API keys', async () => {
    const ctx = await createTestApp();
    try {
      const { app, runtime } = ctx;
      const first = await loginViaOtp(app, 'multi@example.test');
      const second = await loginViaOtp(app, 'multi@example.test');

      await request(app)
        .get('/api/v1/history')
        .set('Authorization', `Bearer ${first.token}`)
        .expect(200);
      await request(app)
        .get('/api/v1/history')
        .set('Authorization', `Bearer ${second.token}`)
        .expect(200);

      const apiKeyAttempt = await request(app)
        .post('/api/v1/auth/logout-all')
        .set('X-API-Key', API_KEYS.full.secret);
      expect(apiKeyAttempt.status).toBe(401);
      expect(apiKeyAttempt.body.error.code).toBe('SESSION_REQUIRED');

      const unauthenticated = await request(app).post('/api/v1/auth/logout-all');
      expect(unauthenticated.status).toBe(401);
      expect(unauthenticated.body.error.code).toBe('AUTHENTICATION_REQUIRED');

      const loggedOut = await request(app)
        .post('/api/v1/auth/logout-all')
        .set('Authorization', `Bearer ${first.token}`);
      expect(loggedOut.status).toBe(200);
      expect(loggedOut.body.data).toMatchObject({
        message: 'All sessions have been logged out.',
        revokedSessions: 2,
      });

      const firstAfter = await request(app)
        .get('/api/v1/history')
        .set('Authorization', `Bearer ${first.token}`);
      const secondAfter = await request(app)
        .get('/api/v1/history')
        .set('Authorization', `Bearer ${second.token}`);
      expect(firstAfter.status).toBe(401);
      expect(secondAfter.status).toBe(401);

      const events = await runtime.storage.listAuditEvents({
        limit: 100,
        offset: 0,
        now: runtime.clock().toISOString(),
      });
      expect(events.items.some((event) => event.eventType === 'auth.logout_all')).toBe(true);
    } finally {
      await ctx.runtime.close();
    }
  });

  it('refuses to revoke other sessions when the presented token is idle-expired or already revoked', async () => {
    const ctx = await createTestApp({
      SESSION_IDLE_TIMEOUT_MINUTES: '1',
      SESSION_TTL_MINUTES: '60',
    });
    try {
      const { app, runtime, fake } = ctx;
      const first = await loginViaOtp(app, 'stale@example.test');
      const second = await loginViaOtp(app, 'stale@example.test');

      // Keep the second session active while the first goes idle.
      await request(app).get('/api/v1/history').set('Authorization', `Bearer ${second.token}`).expect(200);
      fake.advance(40_000);
      await request(app).get('/api/v1/history').set('Authorization', `Bearer ${second.token}`).expect(200);
      fake.advance(25_000);
      expect(await runtime.authService.logoutAllByToken(first.token)).toBe(0);
      await request(app).get('/api/v1/history').set('Authorization', `Bearer ${second.token}`).expect(200);

      // An explicitly revoked token cannot revoke the remaining active session.
      const third = await loginViaOtp(app, 'stale@example.test');
      await request(app)
        .post('/api/v1/auth/logout')
        .set('Authorization', `Bearer ${third.token}`)
        .expect(200);
      expect(await runtime.authService.logoutAllByToken(third.token)).toBe(0);
      await request(app).get('/api/v1/history').set('Authorization', `Bearer ${second.token}`).expect(200);

      // Sanity check: the valid token still performs logout-all for every session.
      expect(await runtime.authService.logoutAllByToken(second.token)).toBe(1);
      await request(app).get('/api/v1/history').set('Authorization', `Bearer ${second.token}`).expect(401);
    } finally {
      await ctx.runtime.close();
    }
  });
});
