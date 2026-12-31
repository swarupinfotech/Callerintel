import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/api/app';
import { loadConfig } from '../src/config';
import { createRuntime, type ApplicationRuntime } from '../src/runtime';
import { createFakeClock } from '../src/utils/clock';
import { silentLogger } from '../src/utils/logger';
import { API_KEYS, baseEnv, createTestRuntime } from './helpers';

const EMAIL = 'billing@example.test';
const PASSWORD = 'correct-horse-battery-staple';
const STRIPE_SECRET = 'sk_test_billing_secret_0123456789';
const WEBHOOK_SECRET = 'whsec_test_billing_secret_0123456789';
const NOW = '2026-08-01T10:00:00.000Z';
const NOW_SECONDS = Math.floor(Date.parse(NOW) / 1_000);

interface StripeStub {
  url: string;
  requests: Array<{ url?: string; method?: string; headers: IncomingMessage['headers']; body: string }>;
  respond: (res: ServerResponse) => void;
  close(): Promise<void>;
}

async function startStripeStub(): Promise<StripeStub> {
  const state: StripeStub = {
    url: '',
    requests: [],
    respond: (res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'cs_test_123',
          url: 'https://checkout.stripe.test/c/cs_test_123',
          expires_at: NOW_SECONDS + 1_800,
        }),
      );
    },
    close: async (): Promise<void> => undefined,
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      state.requests.push({
        url: req.url,
        method: req.method,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      state.respond(res);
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

function stripeEnv(stub: StripeStub, overrides: Record<string, string | undefined> = {}) {
  return baseEnv({
    BILLING_PROVIDER: 'stripe',
    STRIPE_SECRET_KEY: STRIPE_SECRET,
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    STRIPE_API_BASE_URL: stub.url,
    STRIPE_PRICE_STARTER: 'price_starter',
    STRIPE_PRICE_PROFESSIONAL: 'price_professional',
    BILLING_SUCCESS_URL: 'https://app.example.test/billing/success',
    BILLING_CANCEL_URL: 'https://app.example.test/billing/cancel',
    RATE_LIMIT_AUTH_MAX: '1000',
    ...overrides,
  });
}

function signedWebhook(
  event: Record<string, unknown>,
  options: { secret?: string; timestamp?: number; raw?: string } = {},
): { raw: string; signature: string } {
  const raw = options.raw ?? JSON.stringify(event);
  const timestamp = options.timestamp ?? NOW_SECONDS;
  const signature = createHmac('sha256', options.secret ?? WEBHOOK_SECRET)
    .update(`${timestamp}.`)
    .update(raw)
    .digest('hex');
  return { raw, signature: `t=${timestamp},v1=${signature}` };
}

function subscriptionEvent(
  id: string,
  type: string,
  object: Record<string, unknown>,
): Record<string, unknown> {
  return { id, type, data: { object } };
}

function subscriptionObject(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'sub_123',
    customer: 'cus_123',
    status: 'active',
    current_period_start: NOW_SECONDS,
    current_period_end: NOW_SECONDS + 30 * 86_400,
    cancel_at_period_end: false,
    items: { data: [{ price: { id: 'price_starter' } }] },
    ...overrides,
  };
}

async function createAppWithStripe(
  stub: StripeStub,
  overrides: Record<string, string | undefined> = {},
): Promise<{ app: Express; runtime: ApplicationRuntime; fake: ReturnType<typeof createFakeClock>; userId: number; token: string }> {
  const fake = createFakeClock(NOW);
  const runtime = await createRuntime(loadConfig(stripeEnv(stub, overrides)), {
    logger: silentLogger(),
    clock: fake.clock,
  });
  const app = createApp(runtime);
  const registered = await request(app)
    .post('/api/v1/auth/register')
    .send({ email: EMAIL, password: PASSWORD })
    .expect(202);
  await request(app)
    .post('/api/v1/auth/verify-email')
    .send({ token: registered.body.data.developmentToken })
    .expect(200);
  const login = await request(app)
    .post('/api/v1/auth/password/login')
    .send({ email: EMAIL, password: PASSWORD })
    .expect(200);
  return { app, runtime, fake, userId: login.body.data.user.id, token: login.body.data.token };
}

describe('Phase 4 billing: disabled mode and plan catalog', () => {
  it('reports billing disabled, refuses checkout, and keeps paid plans unavailable', async () => {
    const runtime = await createTestRuntime({ RATE_LIMIT_AUTH_MAX: '1000' });
    const app = createApp(runtime);
    try {
      const register = await request(app)
        .post('/api/v1/auth/register')
        .send({ email: EMAIL, password: PASSWORD })
        .expect(202);
      await request(app)
        .post('/api/v1/auth/verify-email')
        .send({ token: register.body.data.developmentToken })
        .expect(200);
      const login = await request(app)
        .post('/api/v1/auth/password/login')
        .send({ email: EMAIL, password: PASSWORD })
        .expect(200);

      const plans = await request(app).get('/api/v1/plans').expect(200);
      expect(plans.body.data.billing).toEqual({ enabled: false, provider: 'disabled' });
      expect(plans.body.data.items.map((plan: { id: string }) => plan.id)).toEqual([
        'free',
        'starter',
        'professional',
        'enterprise',
      ]);
      for (const plan of plans.body.data.items) {
        expect(plan.purchaseAvailable).toBe(false);
      }
      expect(JSON.stringify(plans.body)).not.toContain('STRIPE');
      expect(plans.body.data.items.find((plan: { id: string }) => plan.id === 'free')).toMatchObject({
        monthlyLookups: 200,
        maxApiKeys: 2,
      });

      const checkout = await request(app)
        .post('/api/v1/billing/checkout')
        .set('Authorization', `Bearer ${login.body.data.token}`)
        .send({ planId: 'starter' });
      expect(checkout.status).toBe(503);
      expect(checkout.body.error.code).toBe('BILLING_NOT_CONFIGURED');

      const webhook = await request(app)
        .post('/api/v1/billing/webhook')
        .set('Content-Type', 'application/json')
        .set('Stripe-Signature', 't=1,v1=' + '0'.repeat(64))
        .send('{"id":"evt_x","type":"customer.subscription.created","data":{"object":{}}}');
      expect(webhook.status).toBe(503);
      expect(webhook.body.error.code).toBe('BILLING_NOT_CONFIGURED');

      // Checkout requires a user session, never an API key.
      const byKey = await request(app)
        .post('/api/v1/billing/checkout')
        .set('X-API-Key', API_KEYS.full.secret)
        .send({ planId: 'starter' });
      expect(byKey.status).toBe(401);
      expect(byKey.body.error.code).toBe('SESSION_REQUIRED');
    } finally {
      await runtime.close();
    }
  });

  it('rejects partial Stripe configuration at startup without leaking secrets', () => {
    const env = baseEnv({
      BILLING_PROVIDER: 'stripe',
      STRIPE_SECRET_KEY: STRIPE_SECRET,
    });
    let error: unknown;
    try {
      loadConfig(env);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeDefined();
    const message = (error as Error).message;
    expect(message).toContain('STRIPE_WEBHOOK_SECRET');
    expect(message).toContain('BILLING_SUCCESS_URL');
    expect(message).toContain('BILLING_CANCEL_URL');
    expect(message).not.toContain(STRIPE_SECRET);
  });
});

describe('Phase 4 billing: Stripe checkout and verified webhooks', () => {
  let stub: StripeStub | undefined;
  let runtime: ApplicationRuntime | undefined;

  afterEach(async () => {
    await runtime?.close();
    runtime = undefined;
    await stub?.close();
    stub = undefined;
  });

  it('creates checkout sessions without granting entitlements, and validates plan selection', async () => {
    stub = await startStripeStub();
    const setup = await createAppWithStripe(stub);
    runtime = setup.runtime;
    const { app, token, userId, fake } = setup;

    const plans = await request(app).get('/api/v1/plans').expect(200);
    expect(plans.body.data.billing).toEqual({ enabled: true, provider: 'stripe' });
    expect(
      plans.body.data.items.find((plan: { id: string }) => plan.id === 'starter').purchaseAvailable,
    ).toBe(true);
    // No enterprise price configured, so it is shown as unavailable.
    expect(
      plans.body.data.items.find((plan: { id: string }) => plan.id === 'enterprise')
        .purchaseAvailable,
    ).toBe(false);
    expect(JSON.stringify(plans.body)).not.toContain('price_starter');

    const freeCheckout = await request(app)
      .post('/api/v1/billing/checkout')
      .set('Authorization', `Bearer ${token}`)
      .send({ planId: 'free' });
    expect(freeCheckout.status).toBe(400);
    expect(freeCheckout.body.error.code).toBe('VALIDATION_ERROR');

    const unconfigured = await request(app)
      .post('/api/v1/billing/checkout')
      .set('Authorization', `Bearer ${token}`)
      .send({ planId: 'enterprise' });
    expect(unconfigured.status).toBe(409);
    expect(unconfigured.body.error.code).toBe('BILLING_PLAN_NOT_CONFIGURED');

    const checkout = await request(app)
      .post('/api/v1/billing/checkout')
      .set('Authorization', `Bearer ${token}`)
      .send({ planId: 'starter' });
    expect(checkout.status).toBe(200);
    expect(checkout.headers['cache-control']).toBe('no-store');
    expect(checkout.body.data).toEqual({
      provider: 'stripe',
      planId: 'starter',
      checkoutUrl: 'https://checkout.stripe.test/c/cs_test_123',
      sessionId: 'cs_test_123',
      expiresAt: new Date((NOW_SECONDS + 1_800) * 1_000).toISOString(),
    });
    expect(JSON.stringify(checkout.body)).not.toContain(STRIPE_SECRET);

    // The documented Stripe endpoint and form encoding were used.
    expect(stub.requests.length).toBe(1);
    const sent = stub.requests[0]!;
    expect(sent.method).toBe('POST');
    expect(sent.url).toBe('/v1/checkout/sessions');
    expect(sent.headers.authorization).toBe(`Bearer ${STRIPE_SECRET}`);
    expect(sent.headers['content-type']).toContain('application/x-www-form-urlencoded');
    const form = new URLSearchParams(sent.body);
    expect(form.get('mode')).toBe('subscription');
    expect(form.get('line_items[0][price]')).toBe('price_starter');
    expect(form.get('line_items[0][quantity]')).toBe('1');
    expect(form.get('success_url')).toBe('https://app.example.test/billing/success');
    expect(form.get('cancel_url')).toBe('https://app.example.test/billing/cancel');
    expect(form.get('client_reference_id')).toBe(`user:${userId}`);
    expect(form.get('metadata[user_id]')).toBe(String(userId));
    expect(form.get('metadata[plan_id]')).toBe('starter');
    expect(form.get('subscription_data[metadata][user_id]')).toBe(String(userId));

    // Creating a checkout session never grants a paid plan.
    const usage = await request(app)
      .get('/api/v1/account/usage')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(usage.body.data.plan.id).toBe('free');
    expect(usage.body.data.subscription.status).toBe('active');
    expect(usage.body.data.subscription.billingProvider).toBe('none');
    expect(usage.body.data.monthlyLimit).toBe(200);
    expect(usage.body.data.monthlyUsed).toBe(0);
    expect((await runtime.subscriptionService.getEffectivePlan(userId)).id).toBe('free');

    // Provider rejections surface as 502 without leaking the provider body.
    stub.respond = (res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'internal stripe error with secret' } }));
    };
    const rejected = await request(app)
      .post('/api/v1/billing/checkout')
      .set('Authorization', `Bearer ${token}`)
      .send({ planId: 'starter' });
    expect(rejected.status).toBe(502);
    expect(rejected.body.error.code).toBe('BILLING_PROVIDER_REJECTED');
    expect(JSON.stringify(rejected.body)).not.toContain('internal stripe error');
    void fake;
  });

  it('enforces webhook signature, raw body, and timestamp tolerance', async () => {
    stub = await startStripeStub();
    const setup = await createAppWithStripe(stub);
    runtime = setup.runtime;
    const { app, token, userId, fake } = setup;

    const event = subscriptionEvent(
      'evt_sig_1',
      'customer.subscription.created',
      subscriptionObject({ metadata: { user_id: String(userId) } }),
    );

    const missing = await request(app)
      .post('/api/v1/billing/webhook')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify(event));
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

    const wrongSecret = signedWebhook(event, { secret: 'whsec_wrong_secret_000000000000000000' });
    const badSig = await request(app)
      .post('/api/v1/billing/webhook')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', wrongSecret.signature)
      .send(wrongSecret.raw);
    expect(badSig.status).toBe(400);
    expect(badSig.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

    // Any change to the body invalidates the signature (tampering check).
    const good = signedWebhook(event);
    const tampered = good.raw.replace('"active"', '"active" ');
    const tamperedRes = await request(app)
      .post('/api/v1/billing/webhook')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', good.signature)
      .send(tampered);
    expect(tamperedRes.status).toBe(400);
    expect(tamperedRes.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

    // Expired timestamp is rejected even with a valid HMAC for that timestamp.
    const stale = signedWebhook(event, { timestamp: NOW_SECONDS - 301 });
    const staleRes = await request(app)
      .post('/api/v1/billing/webhook')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', stale.signature)
      .send(stale.raw);
    expect(staleRes.status).toBe(400);
    expect(staleRes.body.error.code).toBe('WEBHOOK_TIMESTAMP_INVALID');

    // Multiple v1 signatures in one header are accepted when one matches.
    const multi = signedWebhook(event);
    const multiHeader = `t=${NOW_SECONDS},v1=${'a'.repeat(64)},${multi.signature}`;
    const ok = await request(app)
      .post('/api/v1/billing/webhook')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', multiHeader)
      .send(multi.raw);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ received: true, processed: true, duplicate: false });

    // None of the rejected requests changed the subscription.
    expect((await runtime.storage.getSubscription(userId))?.planId).toBe('starter');
    void token;
    void fake;
  });

  it('activates paid plans from verified events, maps statuses and prices, and is idempotent', async () => {
    stub = await startStripeStub();
    const setup = await createAppWithStripe(stub);
    runtime = setup.runtime;
    const { app, token, userId, fake } = setup;

    const postWebhook = async (event: Record<string, unknown>) => {
      const signed = signedWebhook(event);
      return request(app)
        .post('/api/v1/billing/webhook')
        .set('Content-Type', 'application/json')
        .set('Stripe-Signature', signed.signature)
        .send(signed.raw);
    };

    // Non-subscription events are recorded for idempotency but never grant plans,
    // even when they carry a paid plan in metadata.
    const checkoutCompleted = subscriptionEvent('evt_checkout_completed', 'checkout.session.completed', {
      id: 'cs_test_123',
      customer: 'cus_123',
      metadata: { user_id: String(userId), plan_id: 'enterprise' },
    });
    const completedRes = await postWebhook(checkoutCompleted);
    expect(completedRes.status).toBe(200);
    expect(completedRes.body).toEqual({
      received: true,
      processed: true,
      duplicate: false,
      eventId: 'evt_checkout_completed',
      eventType: 'checkout.session.completed',
    });
    expect((await runtime.storage.getSubscription(userId))?.planId ?? 'free').toBe('free');

    // Price ID drives the plan even if metadata tries to claim a larger plan.
    const created = await postWebhook(
      subscriptionEvent(
        'evt_sub_created',
        'customer.subscription.created',
        subscriptionObject({
          status: 'active',
          metadata: { user_id: String(userId), plan_id: 'enterprise' },
        }),
      ),
    );
    expect(created.status).toBe(200);
    expect(created.body.processed).toBe(true);

    let stored = await runtime.storage.getSubscription(userId);
    expect(stored).toMatchObject({
      userId,
      planId: 'starter',
      status: 'active',
      billingProvider: 'stripe',
      billingCustomerId: 'cus_123',
      billingSubscriptionId: 'sub_123',
      cancelAtPeriodEnd: false,
    });
    expect((await runtime.subscriptionService.getEffectivePlan(userId)).id).toBe('starter');
    expect(stored?.currentPeriodEnd).toBe(new Date((NOW_SECONDS + 30 * 86_400) * 1_000).toISOString());

    // Exact replay of the same event is a harmless duplicate.
    const replay = await postWebhook(
      subscriptionEvent(
        'evt_sub_created',
        'customer.subscription.created',
        subscriptionObject({
          status: 'active',
          metadata: { user_id: String(userId), plan_id: 'enterprise' },
        }),
      ),
    );
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ received: true, processed: false, duplicate: true });
    expect((await runtime.storage.getSubscription(userId))?.planId).toBe('starter');

    // Cancel-at-period-end update keeps the active entitlement until period end.
    const updated = await postWebhook(
      subscriptionEvent(
        'evt_sub_updated_1',
        'customer.subscription.updated',
        subscriptionObject({
          status: 'active',
          cancel_at_period_end: true,
          items: { data: [{ price: { id: 'price_professional' } }] },
        }),
      ),
    );
    expect(updated.status).toBe(200);
    stored = await runtime.storage.getSubscription(userId);
    expect(stored).toMatchObject({ planId: 'professional', status: 'active', cancelAtPeriodEnd: true });
    expect((await runtime.subscriptionService.getEffectivePlan(userId)).id).toBe('professional');

    // past_due / unpaid / paused lose paid entitlements until the provider confirms active again.
    for (const stripeStatus of ['past_due', 'unpaid', 'paused']) {
      const eventId = `evt_status_${stripeStatus}`;
      const res = await postWebhook(
        subscriptionEvent(
          eventId,
          'customer.subscription.updated',
          subscriptionObject({
            status: stripeStatus,
            items: { data: [{ price: { id: 'price_professional' } }] },
          }),
        ),
      );
      expect(res.status).toBe(200);
      expect((await runtime.storage.getSubscription(userId))?.status).toBe('past_due');
      expect((await runtime.subscriptionService.getEffectivePlan(userId)).id).toBe('free');
      // Existing billing subscription id resolves the user even without metadata.
    }

    // trialing is treated as active for entitlements.
    const trialing = await postWebhook(
      subscriptionEvent(
        'evt_status_trialing',
        'customer.subscription.updated',
        subscriptionObject({
          status: 'trialing',
          items: { data: [{ price: { id: 'price_professional' } }] },
        }),
      ),
    );
    expect(trialing.status).toBe(200);
    expect((await runtime.storage.getSubscription(userId))?.status).toBe('active');
    expect((await runtime.subscriptionService.getEffectivePlan(userId)).id).toBe('professional');

    // An event with an unknown price keeps the previously stored plan but maps status.
    const unknownPrice = await postWebhook(
      subscriptionEvent(
        'evt_unknown_price',
        'customer.subscription.updated',
        subscriptionObject({
          status: 'active',
          items: { data: [{ price: { id: 'price_unknown' } }] },
          metadata: { plan_id: 'enterprise' },
        }),
      ),
    );
    expect(unknownPrice.status).toBe(200);
    expect((await runtime.storage.getSubscription(userId))?.planId).toBe('professional');

    // incomplete never grants a paid plan.
    const incomplete = await postWebhook(
      subscriptionEvent(
        'evt_status_incomplete',
        'customer.subscription.updated',
        subscriptionObject({
          status: 'incomplete',
          items: { data: [{ price: { id: 'price_professional' } }] },
        }),
      ),
    );
    expect(incomplete.status).toBe(200);
    expect((await runtime.storage.getSubscription(userId))?.status).toBe('incomplete');
    expect((await runtime.subscriptionService.getEffectivePlan(userId)).id).toBe('free');

    // Deletion cancels the subscription and returns the account to free.
    const deleted = await postWebhook(
      subscriptionEvent(
        'evt_sub_deleted',
        'customer.subscription.deleted',
        subscriptionObject({
          status: 'canceled',
          items: { data: [{ price: { id: 'price_professional' } }] },
        }),
      ),
    );
    expect(deleted.status).toBe(200);
    stored = await runtime.storage.getSubscription(userId);
    expect(stored).toMatchObject({ planId: 'professional', status: 'canceled' });
    expect((await runtime.subscriptionService.getEffectivePlan(userId)).id).toBe('free');

    // Usage endpoint reflects the effective free plan and the stored subscription status.
    const usage = await request(app)
      .get('/api/v1/account/usage')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(usage.body.data.plan.id).toBe('free');
    expect(usage.body.data.subscription.status).toBe('canceled');
    expect(usage.body.data.monthlyLimit).toBe(200);

    // Events for unknown accounts are recorded without creating subscriptions.
    const orphan = await postWebhook(
      subscriptionEvent(
        'evt_orphan',
        'customer.subscription.created',
        subscriptionObject({
          id: 'sub_orphan',
          metadata: { user_id: '999999' },
        }),
      ),
    );
    expect(orphan.status).toBe(200);
    expect(orphan.body.processed).toBe(true);
    expect(await runtime.storage.findSubscriptionByBillingId('stripe', 'sub_orphan')).toBeNull();

    // Audit trail records processed billing events with the account principal.
    const audit = await runtime.storage.listAuditEvents({
      limit: 50,
      offset: 0,
      now: fake.clock().toISOString(),
      eventType: 'billing.event_processed',
      principalId: `user:${userId}`,
    });
    expect(audit.total).toBeGreaterThanOrEqual(8);
    expect(JSON.stringify(audit.items)).not.toContain(STRIPE_SECRET);
    expect(JSON.stringify(audit.items)).not.toContain(WEBHOOK_SECRET);
  });

  it('maps plans from metadata only when no price IDs are configured', async () => {
    stub = await startStripeStub();
    const setup = await createAppWithStripe(stub, {
      STRIPE_PRICE_STARTER: undefined,
      STRIPE_PRICE_PROFESSIONAL: undefined,
    });
    runtime = setup.runtime;
    const { app, userId } = setup;

    const event = subscriptionEvent(
      'evt_meta_plan',
      'customer.subscription.created',
      subscriptionObject({
        status: 'active',
        items: { data: [] },
        metadata: { user_id: String(userId), plan_id: 'enterprise' },
      }),
    );
    const signed = signedWebhook(event);
    await request(app)
      .post('/api/v1/billing/webhook')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', signed.signature)
      .send(signed.raw)
      .expect(200);
    expect((await runtime.storage.getSubscription(userId))?.planId).toBe('enterprise');
    expect((await runtime.subscriptionService.getEffectivePlan(userId)).id).toBe('enterprise');

    // Checkout remains unavailable because no price is configured, even though webhook
    // mapping via metadata is allowed for a deployment that sells plans elsewhere.
    const noPrice = await request(app)
      .post('/api/v1/billing/checkout')
      .set('Authorization', `Bearer ${setup.token}`)
      .send({ planId: 'starter' });
    expect(noPrice.status).toBe(409);
    expect(noPrice.body.error.code).toBe('BILLING_PLAN_NOT_CONFIGURED');
  });
});
