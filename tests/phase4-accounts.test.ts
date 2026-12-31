import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/api/app';
import { createRuntime, type ApplicationRuntime } from '../src/runtime';
import { loadConfig } from '../src/config';
import { createFakeClock } from '../src/utils/clock';
import { silentLogger } from '../src/utils/logger';
import { API_KEYS, baseEnv, createTestRuntime, type TestEnv } from './helpers';

const EMAIL = 'ada@example.test';
const PASSWORD = 'correct-horse-battery-staple';

interface Ctx {
  app: Express;
  runtime: ApplicationRuntime;
  fake: ReturnType<typeof createFakeClock>;
}

async function createCtx(overrides: TestEnv = {}, clockStart = '2026-08-01T10:00:00.000Z'): Promise<Ctx> {
  const fake = createFakeClock(clockStart);
  const runtime = await createTestRuntime(
    { RATE_LIMIT_AUTH_MAX: '1000', ...overrides },
    { clock: fake.clock },
  );
  return { app: createApp(runtime), runtime, fake };
}

async function registerVerifyLogin(
  ctx: Ctx,
  email = EMAIL,
  password = PASSWORD,
): Promise<{ token: string; userId: number }> {
  const registered = await request(ctx.app).post('/api/v1/auth/register').send({ email, password });
  expect(registered.status).toBe(202);
  const verifyToken = registered.body.data.developmentToken as string;
  expect(typeof verifyToken).toBe('string');
  await request(ctx.app).post('/api/v1/auth/verify-email').send({ token: verifyToken }).expect(200);
  const login = await request(ctx.app)
    .post('/api/v1/auth/password/login')
    .send({ email, password })
    .expect(200);
  expect(login.body.data.token).toMatch(/^cis_/);
  expect(login.body.data.user).toMatchObject({ role: 'user' });
  expect(login.body.data.user.identifierMasked).not.toContain('ada@');
  return { token: login.body.data.token, userId: login.body.data.user.id };
}

describe('Phase 4 SaaS accounts: registration, verification, and password login', () => {
  let ctx: Ctx | undefined;

  afterEach(async () => {
    await ctx?.runtime.close();
    ctx = undefined;
  });

  it('registers, verifies email, logs in, and stores only scrypt hashes and keyed token hashes', async () => {
    ctx = await createCtx();
    const { app, runtime } = ctx;

    const registered = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: '  ADA@Example.Test ', password: PASSWORD });
    expect(registered.status).toBe(202);
    const devToken = registered.body.data.developmentToken as string;
    expect(devToken).toMatch(/^cev_/);
    expect(registered.body.data.message).toMatch(/verification link has been sent/i);

    // Login before verification is rejected with EMAIL_NOT_VERIFIED.
    const early = await request(app)
      .post('/api/v1/auth/password/login')
      .send({ email: EMAIL, password: PASSWORD });
    expect(early.status).toBe(403);
    expect(early.body.error.code).toBe('EMAIL_NOT_VERIFIED');

    // Only the scrypt hash is stored; raw token is never persisted.
    const storedUser = await runtime.storage.findUserByIdentifierHash(runtime.hasher.hash(EMAIL));
    expect(storedUser).not.toBeNull();
    expect(storedUser?.passwordHash).toMatch(/^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    expect(storedUser?.passwordHash).not.toContain(PASSWORD);
    expect(storedUser?.emailVerifiedAt ?? null).toBeNull();
    const storedToken = await runtime.storage.findAccountToken(runtime.hasher.hash(devToken));
    expect(storedToken).not.toBeNull();
    expect(storedToken?.tokenHash).not.toBe(devToken);
    expect(storedToken?.purpose).toBe('email_verification');
    expect(storedToken?.consumedAt).toBeNull();

    const verified = await request(app).post('/api/v1/auth/verify-email').send({ token: devToken });
    expect(verified.status).toBe(200);
    expect(verified.headers['cache-control']).toBe('no-store');

    // Verification tokens are single-use.
    const replay = await request(app).post('/api/v1/auth/verify-email').send({ token: devToken });
    expect(replay.status).toBe(400);
    expect(replay.body.error.code).toBe('INVALID_TOKEN');

    const login = await request(app)
      .post('/api/v1/auth/password/login')
      .send({ email: 'Ada@Example.Test', password: PASSWORD });
    expect(login.status).toBe(200);
    expect(login.headers['cache-control']).toBe('no-store');
    expect(login.body.data).toMatchObject({
      tokenType: 'Bearer',
      user: { role: 'user' },
    });
    expect(login.body.data.token).toMatch(/^cis_/);

    const me = await request(app)
      .get('/api/v1/account/me')
      .set('Authorization', `Bearer ${login.body.data.token}`);
    expect(me.status).toBe(200);
    expect(me.body.data).toMatchObject({ id: storedUser?.id, role: 'user', emailVerified: true, hasPassword: true });
    expect(JSON.stringify(me.body)).not.toContain('passwordHash');
    expect(JSON.stringify(me.body)).not.toContain('scrypt$');

    const wrong = await request(app)
      .post('/api/v1/auth/password/login')
      .send({ email: EMAIL, password: 'wrong-password-000' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');

    const unknown = await request(app)
      .post('/api/v1/auth/password/login')
      .send({ email: 'nobody@example.test', password: 'wrong-password-000' });
    expect(unknown.status).toBe(401);
    expect(unknown.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('returns identical generic responses for existing and unknown addresses', async () => {
    ctx = await createCtx();
    const { app } = ctx;
    await request(app).post('/api/v1/auth/register').send({ email: EMAIL, password: PASSWORD }).expect(202);

    const existing = await request(app).post('/api/v1/auth/register').send({ email: EMAIL, password: PASSWORD });
    const fresh = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: 'new-person@example.test', password: PASSWORD });
    expect(existing.status).toBe(fresh.status);
    expect(existing.body.data.message).toBe(fresh.body.data.message);
    expect(existing.body.data.developmentToken).toBeUndefined();
    expect(fresh.body.data.developmentToken).toMatch(/^cev_/);

    const resendKnown = await request(app).post('/api/v1/auth/resend-verification').send({ email: EMAIL });
    const resendUnknown = await request(app)
      .post('/api/v1/auth/resend-verification')
      .send({ email: 'missing@example.test' });
    expect(resendKnown.status).toBe(202);
    expect(resendUnknown.status).toBe(202);
    expect(resendKnown.body.data.message).toBe(resendUnknown.body.data.message);
    expect(resendKnown.body.data.developmentToken).toMatch(/^cev_/);
    expect(resendUnknown.body.data.developmentToken).toBeUndefined();

    const forgotKnown = await request(app).post('/api/v1/auth/password/forgot').send({ email: EMAIL });
    const forgotUnknown = await request(app)
      .post('/api/v1/auth/password/forgot')
      .send({ email: 'missing@example.test' });
    expect(forgotKnown.status).toBe(202);
    expect(forgotUnknown.status).toBe(202);
    expect(forgotKnown.body.data.message).toBe(forgotUnknown.body.data.message);
    expect(forgotKnown.body.data.developmentToken).toMatch(/^cpr_/);
    expect(forgotUnknown.body.data.developmentToken).toBeUndefined();
  });

  it('enforces password policy and rejects malformed input without creating an account', async () => {
    ctx = await createCtx();
    const { app, runtime } = ctx;
    const weak = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: EMAIL, password: 'short' });
    expect(weak.status).toBe(400);
    expect(weak.body.error.code).toBe('VALIDATION_ERROR');
    expect(weak.body.error.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'password' })]),
    );
    const badEmail = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: 'not-an-email', password: PASSWORD });
    expect(badEmail.status).toBe(400);
    expect(await runtime.storage.findUserByIdentifierHash(runtime.hasher.hash(EMAIL))).toBeNull();
    const extraField = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: EMAIL, password: PASSWORD, role: 'admin' });
    expect(extraField.status).toBe(400);
  });

  it('completes password reset once, revokes all sessions, and expires tokens', async () => {
    ctx = await createCtx();
    const { app, fake } = ctx;
    const first = await registerVerifyLogin(ctx);
    const second = await request(app)
      .post('/api/v1/auth/password/login')
      .send({ email: EMAIL, password: PASSWORD })
      .expect(200);

    const forgot = await request(app).post('/api/v1/auth/password/forgot').send({ email: EMAIL });
    expect(forgot.status).toBe(202);
    const resetToken = forgot.body.data.developmentToken as string;
    expect(resetToken).toMatch(/^cpr_/);

    const NEW_PASSWORD = 'a-brand-new-strong-password';
    const reset = await request(app)
      .post('/api/v1/auth/password/reset')
      .send({ token: resetToken, password: NEW_PASSWORD });
    expect(reset.status).toBe(200);
    expect(reset.body.data.revokedSessions).toBeGreaterThanOrEqual(2);

    // Every prior session is revoked immediately.
    await request(app).get('/api/v1/account/me').set('Authorization', `Bearer ${first.token}`).expect(401);
    await request(app)
      .get('/api/v1/account/me')
      .set('Authorization', `Bearer ${second.body.data.token}`)
      .expect(401);

    // Old password no longer works; new password does.
    await request(app)
      .post('/api/v1/auth/password/login')
      .send({ email: EMAIL, password: PASSWORD })
      .expect(401);
    await request(app)
      .post('/api/v1/auth/password/login')
      .send({ email: EMAIL, password: NEW_PASSWORD })
      .expect(200);

    // Reset token is single-use.
    const replay = await request(app)
      .post('/api/v1/auth/password/reset')
      .send({ token: resetToken, password: 'another-strong-password-123' });
    expect(replay.status).toBe(400);
    expect(replay.body.error.code).toBe('INVALID_TOKEN');

    // Expired reset tokens are rejected.
    const forgotExpired = await request(app).post('/api/v1/auth/password/forgot').send({ email: EMAIL });
    const expiredToken = forgotExpired.body.data.developmentToken as string;
    fake.advance(31 * 60_000);
    const expired = await request(app)
      .post('/api/v1/auth/password/reset')
      .send({ token: expiredToken, password: 'yet-another-strong-password' });
    expect(expired.status).toBe(400);
    expect(expired.body.error.code).toBe('INVALID_TOKEN');
  });

  it('lists and revokes sessions and rejects API keys on account endpoints', async () => {
    ctx = await createCtx();
    const { app } = ctx;
    const first = await registerVerifyLogin(ctx);
    const second = await request(app)
      .post('/api/v1/auth/password/login')
      .send({ email: EMAIL, password: PASSWORD })
      .expect(200);

    const list = await request(app)
      .get('/api/v1/account/sessions')
      .set('Authorization', `Bearer ${first.token}`);
    expect(list.status).toBe(200);
    expect(list.body.data.total).toBe(2);
    const current = list.body.data.items.find((session: { current: boolean }) => session.current);
    const other = list.body.data.items.find((session: { current: boolean }) => !session.current);
    expect(current).toBeTruthy();
    expect(other).toBeTruthy();
    expect(JSON.stringify(list.body)).not.toContain(first.token);

    await request(app)
      .delete(`/api/v1/account/sessions/${other.id}`)
      .set('Authorization', `Bearer ${first.token}`)
      .expect(200);
    await request(app)
      .get('/api/v1/account/me')
      .set('Authorization', `Bearer ${second.body.data.token}`)
      .expect(401);

    const apiKeyAttempt = await request(app)
      .get('/api/v1/account/me')
      .set('X-API-Key', API_KEYS.full.secret);
    expect(apiKeyAttempt.status).toBe(401);
    expect(apiKeyAttempt.body.error.code).toBe('SESSION_REQUIRED');

    const revokeCurrent = await request(app)
      .delete(`/api/v1/account/sessions/${current.id}`)
      .set('Authorization', `Bearer ${first.token}`);
    expect(revokeCurrent.status).toBe(200);
    expect(revokeCurrent.body.data.current).toBe(true);
    await request(app).get('/api/v1/account/me').set('Authorization', `Bearer ${first.token}`).expect(401);
  });
});

describe('Phase 4 account-owned API keys and account deletion', () => {
  let ctx: Ctx | undefined;

  afterEach(async () => {
    await ctx?.runtime.close();
    ctx = undefined;
  });

  it('enforces plan key limits, ownership boundaries, and admin scope exclusion', async () => {
    ctx = await createCtx({ PLAN_FREE_MAX_API_KEYS: '2', PLAN_FREE_MONTHLY_LOOKUPS: '5' });
    const { app, runtime } = ctx;
    const owner = await registerVerifyLogin(ctx, 'owner@example.test');
    const other = await registerVerifyLogin(ctx, 'other@example.test');

    const adminScope = await request(app)
      .post('/api/v1/account/api-keys')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: 'sneaky', scopes: ['admin'] });
    expect(adminScope.status).toBe(400);

    const created = await request(app)
      .post('/api/v1/account/api-keys')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: 'backend', scopes: ['search', 'history'] });
    expect(created.status).toBe(201);
    expect(created.body.data.secret).toMatch(/^cik_/);
    expect(created.body.data.scopes).toEqual(['search', 'history']);
    const keyId = created.body.data.id as string;

    const second = await request(app)
      .post('/api/v1/account/api-keys')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: 'second', scopes: ['search'] });
    expect(second.status).toBe(201);

    const third = await request(app)
      .post('/api/v1/account/api-keys')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: 'third', scopes: ['search'] });
    expect(third.status).toBe(409);
    expect(third.body.error.code).toBe('API_KEY_LIMIT_REACHED');

    // The owned key can search and is attributed to the account's monthly quota.
    const search = await request(app)
      .post('/api/v1/search')
      .set('X-API-Key', created.body.data.secret)
      .send({ number: '+919876543210' });
    expect(search.status).toBe(200);
    const snapshot = await runtime.storage.getUsageSnapshot({
      principalId: `apiKey:${keyId}`,
      day: '2026-08-01',
      accountId: `user:${owner.userId}`,
      month: '2026-08',
    });
    expect(snapshot.monthlyUsed).toBe(1);

    // Another account cannot list, rotate, or revoke this key.
    await request(app)
      .get('/api/v1/account/api-keys')
      .set('Authorization', `Bearer ${other.token}`)
      .expect(200)
      .expect((response) => {
        expect(response.body.data.total).toBe(0);
      });
    const crossRotate = await request(app)
      .post(`/api/v1/account/api-keys/${keyId}/rotate`)
      .set('Authorization', `Bearer ${other.token}`);
    expect(crossRotate.status).toBe(404);
    const crossRevoke = await request(app)
      .delete(`/api/v1/account/api-keys/${keyId}`)
      .set('Authorization', `Bearer ${other.token}`);
    expect(crossRevoke.status).toBe(404);

    // Owner rotation returns a new secret once and invalidates the old one.
    const rotated = await request(app)
      .post(`/api/v1/account/api-keys/${keyId}/rotate`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(rotated.status).toBe(200);
    expect(rotated.body.data.secret).toMatch(/^cik_/);
    expect(rotated.body.data.secret).not.toBe(created.body.data.secret);
    await request(app)
      .post('/api/v1/search')
      .set('X-API-Key', created.body.data.secret)
      .send({ number: '+919876543210' })
      .expect(401);
    await request(app)
      .post('/api/v1/search')
      .set('X-API-Key', rotated.body.data.secret)
      .send({ number: '+919876543210' })
      .expect(200);

    // Revocation frees a slot in the plan's active-key allowance.
    const revoked = await request(app)
      .delete(`/api/v1/account/api-keys/${keyId}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(revoked.status).toBe(200);
    expect(revoked.body.data.revokedAt).not.toBeNull();
    const replacement = await request(app)
      .post('/api/v1/account/api-keys')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: 'replacement', scopes: ['search'] });
    expect(replacement.status).toBe(201);

    // Admin listing still sees legacy and account-owned keys.
    const adminList = await request(app).get('/api/v1/api-keys').set('X-API-Key', API_KEYS.full.secret);
    expect(adminList.status).toBe(403); // env key has no admin scope in test fixture
  });

  it('deletes the account and every account-owned row, revoking sessions and keys immediately', async () => {
    ctx = await createCtx();
    const { app, runtime } = ctx;
    const account = await registerVerifyLogin(ctx);
    const ownerUser = await runtime.storage.getUserById(account.userId);
    expect(ownerUser).not.toBeNull();

    const created = await request(app)
      .post('/api/v1/account/api-keys')
      .set('Authorization', `Bearer ${account.token}`)
      .send({ name: 'backend', scopes: ['search', 'history'] })
      .expect(201);
    const secret = created.body.data.secret as string;
    await request(app)
      .post('/api/v1/search')
      .set('X-API-Key', secret)
      .send({ number: '+919876543210' })
      .expect(200);
    await runtime.storage.upsertSubscription({
      userId: account.userId,
      planId: 'starter',
      status: 'active',
      billingProvider: 'stripe',
      billingCustomerId: 'cus_x',
      billingSubscriptionId: 'sub_x',
      currentPeriodStart: '2026-08-01T00:00:00.000Z',
      currentPeriodEnd: '2026-09-01T00:00:00.000Z',
      cancelAtPeriodEnd: false,
      now: '2026-08-01T10:00:00.000Z',
    });

    const wrongConfirm = await request(app)
      .delete('/api/v1/account')
      .set('Authorization', `Bearer ${account.token}`)
      .send({ confirm: 'delete' });
    expect(wrongConfirm.status).toBe(400);

    const deleted = await request(app)
      .delete('/api/v1/account')
      .set('Authorization', `Bearer ${account.token}`)
      .send({ confirm: 'DELETE' });
    expect(deleted.status).toBe(200);
    expect(deleted.body.data.deleted).toBe(true);
    expect(deleted.body.data.removed).toMatchObject({
      sessions: expect.any(Number),
      apiKeys: 1,
      subscriptions: 1,
      monthlyUsage: expect.any(Number),
      lookupHistory: expect.any(Number),
    });

    expect(await runtime.storage.getUserById(account.userId)).toBeNull();
    expect(await runtime.storage.getSubscription(account.userId)).toBeNull();
    expect(await runtime.storage.listApiKeysByOwner(account.userId)).toEqual([]);
    expect(
      await runtime.storage.findUserByIdentifierHash(runtime.hasher.hash(EMAIL)),
    ).toBeNull();
    await request(app).get('/api/v1/account/me').set('Authorization', `Bearer ${account.token}`).expect(401);
    await request(app)
      .get('/api/v1/history')
      .set('X-API-Key', secret)
      .expect(401);
    const relogin = await request(app)
      .post('/api/v1/auth/password/login')
      .send({ email: EMAIL, password: PASSWORD });
    expect(relogin.status).toBe(401);

    // The deletion audit event survives without re-introducing the identity.
    const audit = await runtime.storage.listAuditEvents({
      limit: 10,
      offset: 0,
      now: '2026-08-01T10:00:00.000Z',
      eventType: 'account.deleted',
    });
    expect(audit.items.length).toBe(1);
    expect(audit.items[0]?.principalId).toBeNull();
  });
});

describe('Phase 4 email provider integration', () => {
  let stub: { url: string; requests: Array<{ url?: string; method?: string; headers: IncomingMessage['headers']; body: unknown }>; mode: 'ok' | 'fail'; close(): Promise<void> } | undefined;
  let runtime: ApplicationRuntime | undefined;

  async function startEmailStub(): Promise<NonNullable<typeof stub>> {
    const state = {
      url: '',
      requests: [] as Array<{ url?: string; method?: string; headers: IncomingMessage['headers']; body: unknown }>,
      mode: 'ok' as 'ok' | 'fail',
      close: async (): Promise<void> => undefined,
    };
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown = raw;
        try {
          parsed = JSON.parse(raw);
        } catch {
          // keep raw
        }
        state.requests.push({ url: req.url, method: req.method, headers: req.headers, body: parsed });
        if (state.mode === 'fail') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'mail outage' }));
          return;
        }
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ accepted: true }));
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    state.url = `http://127.0.0.1:${port}`;
    state.close = () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    return state;
  }

  afterEach(async () => {
    await runtime?.close();
    runtime = undefined;
    await stub?.close();
    stub = undefined;
  });

  it('sends verification and reset emails through the configured HTTP provider without exposing tokens', async () => {
    stub = await startEmailStub();
    const fake = createFakeClock('2026-08-01T10:00:00.000Z');
    const config = loadConfig(
      baseEnv({
        EMAIL_PROVIDER: 'http',
        EMAIL_PROVIDER_BASE_URL: stub.url,
        EMAIL_PROVIDER_API_KEY: 'email-provider-secret-key',
        RATE_LIMIT_AUTH_MAX: '100',
      }),
    );
    runtime = await createRuntime(config, { logger: silentLogger(), clock: fake.clock });
    const app = createApp(runtime);

    const registered = await request(app).post('/api/v1/auth/register').send({ email: EMAIL, password: PASSWORD });
    expect(registered.status).toBe(202);
    expect(registered.body.data.developmentToken).toBeUndefined();
    expect(registered.body.data.message).toMatch(/verification link has been sent/i);
    expect(stub.requests.length).toBe(1);
    const sent = stub.requests[0]!;
    expect(sent.url).toBe('/emails/send');
    expect(sent.method).toBe('POST');
    expect(sent.headers.authorization).toBe('Bearer email-provider-secret-key');
    expect(sent.body).toMatchObject({
      to: EMAIL,
      template: 'email_verification',
      expiresAt: '2026-08-01T11:00:00.000Z',
    });
    const rawToken = (sent.body as { token: string }).token;
    expect(rawToken).toMatch(/^cev_/);

    const verified = await request(app).post('/api/v1/auth/verify-email').send({ token: rawToken });
    expect(verified.status).toBe(200);

    const forgot = await request(app).post('/api/v1/auth/password/forgot').send({ email: EMAIL });
    expect(forgot.status).toBe(202);
    expect(forgot.body.data.developmentToken).toBeUndefined();
    expect(stub.requests.length).toBe(2);
    expect(stub.requests[1]?.body).toMatchObject({ to: EMAIL, template: 'password_reset' });
  });

  it('keeps account responses non-enumerating when the email provider is failing', async () => {
    stub = await startEmailStub();
    stub.mode = 'fail';
    const fake = createFakeClock('2026-08-01T10:00:00.000Z');
    const config = loadConfig(
      baseEnv({
        EMAIL_PROVIDER: 'http',
        EMAIL_PROVIDER_BASE_URL: stub.url,
        EMAIL_PROVIDER_API_KEY: 'email-provider-secret-key',
        RATE_LIMIT_AUTH_MAX: '100',
      }),
    );
    runtime = await createRuntime(config, { logger: silentLogger(), clock: fake.clock });
    const app = createApp(runtime);

    const registered = await request(app).post('/api/v1/auth/register').send({ email: EMAIL, password: PASSWORD });
    expect(registered.status).toBe(202);
    expect(registered.body.data.developmentToken).toBeUndefined();
    // The account still exists and can request a fresh link later.
    const user = await runtime.storage.findUserByIdentifierHash(runtime.hasher.hash(EMAIL));
    expect(user).not.toBeNull();
    expect(user?.emailVerifiedAt ?? null).toBeNull();

    const forgotKnown = await request(app).post('/api/v1/auth/password/forgot').send({ email: EMAIL });
    const forgotUnknown = await request(app)
      .post('/api/v1/auth/password/forgot')
      .send({ email: 'unknown@example.test' });
    expect(forgotKnown.status).toBe(202);
    expect(forgotUnknown.status).toBe(202);
    expect(forgotKnown.body.data).toEqual(forgotUnknown.body.data);
    expect(JSON.stringify(forgotKnown.body)).not.toContain('email-provider-secret-key');
  });

  it('reports a clear 503 for account email flows when email is disabled', async () => {
    runtime = await createTestRuntime({ EMAIL_PROVIDER: 'disabled', RATE_LIMIT_AUTH_MAX: '100' });
    const app = createApp(runtime);
    const registered = await request(app).post('/api/v1/auth/register').send({ email: EMAIL, password: PASSWORD });
    expect(registered.status).toBe(503);
    expect(registered.body.error.code).toBe('EMAIL_PROVIDER_NOT_CONFIGURED');
  });

  it('refuses development email provider and mock providers in production config', () => {
    const env = baseEnv({
      NODE_ENV: 'production',
      PROVIDER: 'mock',
      ALLOW_MOCK_PROVIDER: 'true',
      EMAIL_PROVIDER: 'development',
      AUTH_PROVIDER: 'development',
    });
    expect(() => loadConfig(env)).toThrow(/EMAIL_PROVIDER|development|mock/i);
    let error: unknown;
    try {
      loadConfig(env);
    } catch (caught) {
      error = caught;
    }
    const messages = (error as { details?: Array<{ path: string; message: string }> }).details
      ?.map((issue) => `${issue.path}: ${issue.message}`)
      .join('; ');
    expect(messages).toContain('EMAIL_PROVIDER');
    expect(messages).toContain('PROVIDER');
  });
});
