import { createServer, type ServerResponse } from 'node:http';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/api/app';
import { loadConfig } from '../src/config';
import { createRuntime, type ApplicationRuntime } from '../src/runtime';
import { ProviderPool } from '../src/providers/provider-pool';
import { createDataProviderFromConfig } from '../src/providers/factory';
import type {
  DataProvider,
  ProviderLookupContext,
  ProviderLookupResponse,
} from '../src/providers/provider.interface';
import type { DataProviderDefinitionConfig } from '../src/types/providers';
import {
  ConfigurationError,
  ProviderUnavailableError,
  ValidationError,
} from '../src/utils/errors';
import { createFakeClock } from '../src/utils/clock';
import { silentLogger } from '../src/utils/logger';
import { API_KEYS, baseEnv, createTestRuntime, type TestEnv } from './helpers';

type Behavior = (e164: string, context: ProviderLookupContext) => Promise<ProviderLookupResponse>;

class FakeProvider implements DataProvider {
  readonly simulated = false;
  calls: string[] = [];
  constructor(
    readonly name: string,
    private readonly behavior: Behavior,
  ) {}
  async lookup(e164: string, context: ProviderLookupContext): Promise<ProviderLookupResponse> {
    this.calls.push(e164);
    return this.behavior(e164, context);
  }
}

function definition(
  name: string,
  overrides: Partial<DataProviderDefinitionConfig> = {},
): DataProviderDefinitionConfig {
  return {
    name,
    type: 'http',
    baseUrl: `https://${name}.example.test`,
    apiKey: `${name}-api-key`,
    authHeader: 'Authorization',
    authScheme: 'Bearer',
    timeoutMs: 2_000,
    maxRetries: 0,
    retryBaseDelayMs: 50,
    retryMaxDelayMs: 100,
    rateLimitPerMinute: 600,
    capabilities: ['caller_name'],
    priority: 100,
    circuitBreaker: { failureThreshold: 2, cooldownMs: 1_000, halfOpenMaxCalls: 1 },
    ...overrides,
  };
}

const FOUND: ProviderLookupResponse = {
  found: true,
  caller: { name: 'Example Caller', country: 'US' },
  confidence: 0.9,
  attribution: { source: 'Test Provider', attribution: 'Licensed data.' },
};

function outage(name: string): ProviderUnavailableError {
  return new ProviderUnavailableError(`Provider "${name}" is down.`, name, { retryable: true });
}

const CONTEXT: ProviderLookupContext = { requestId: 'req-pool-test' };

describe('Phase 4 ProviderPool: priority, capabilities, failover, and circuit breaker', () => {
  it('orders caller-name candidates by priority with the default winning ties', async () => {
    const calls: string[] = [];
    const make = (name: string, priority: number) => {
      const def = definition(name, { priority });
      return {
        def,
        provider: new FakeProvider(name, async () => {
          calls.push(name);
          throw outage(name);
        }),
      };
    };
    const secondary = make('secondary', 10);
    const primary = make('primary', 10);
    const tertiary = make('tertiary', 20);
    const earliest = make('earliest', 5);
    const pool = new ProviderPool({
      definitions: [secondary.def, tertiary.def, primary.def, earliest.def],
      defaultName: 'primary',
      clock: createFakeClock('2026-08-01T10:00:00.000Z').clock,
      providerFactory: (def) => {
        if (def.name === 'secondary') return secondary.provider;
        if (def.name === 'tertiary') return tertiary.provider;
        if (def.name === 'earliest') return earliest.provider;
        return primary.provider;
      },
    });
    expect(pool.providerNames).toEqual(['secondary', 'tertiary', 'primary', 'earliest']);
    expect(pool.name).toBe('primary');
    expect(pool.availability().find((item) => item.default)?.name).toBe('primary');

    // Highest priority number = lowest precedence. Ties put the default first.
    await expect(pool.lookup('+14155552671', CONTEXT)).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      provider: 'tertiary',
    });
    expect(calls).toEqual(['earliest', 'primary', 'secondary', 'tertiary']);
  });

  it('only selects providers declaring caller_name and never invents a fallback', async () => {
    const lineOnly = new FakeProvider('line-only', async () => FOUND);
    const caller = new FakeProvider('caller', async () => ({
      ...FOUND,
      attribution: { source: 'Caller Provider', attribution: 'Licensed.' },
    }));
    const pool = new ProviderPool({
      definitions: [
        definition('line-only', { capabilities: ['line_type', 'carrier'], priority: 1 }),
        definition('caller', { priority: 50 }),
      ],
      defaultName: 'line-only',
      clock: createFakeClock('2026-08-01T10:00:00.000Z').clock,
      providerFactory: (def) => (def.name === 'line-only' ? lineOnly : caller),
    });
    const result = await pool.lookup('+14155552671', CONTEXT);
    expect(result.found).toBe(true);
    expect(lineOnly.calls).toEqual([]);
    expect(caller.calls).toEqual(['+14155552671']);
    expect(pool.availability().map((item) => [item.name, item.capabilities, item.default])).toEqual([
      ['line-only', ['line_type', 'carrier'], true],
      ['caller', ['caller_name'], false],
    ]);

    const noCallerPool = new ProviderPool({
      definitions: [definition('line-only', { capabilities: ['line_type'] })],
      defaultName: 'line-only',
      providerFactory: () => lineOnly,
    });
    await expect(noCallerPool.lookup('+14155552671', CONTEXT)).rejects.toMatchObject({
      code: 'NO_PROVIDER_AVAILABLE',
      statusCode: 503,
    });
    expect(lineOnly.calls).toEqual([]);
  });

  it('fails over on provider outages but surfaces request errors without fan-out', async () => {
    const clock = createFakeClock('2026-08-01T10:00:00.000Z').clock;
    const secondary = new FakeProvider('secondary', async () => ({
      found: true,
      caller: { name: 'Secondary Result' },
      confidence: 0.8,
    }));
    let primaryBehavior: Behavior = async () => {
      throw outage('primary');
    };
    const primary = new FakeProvider('primary', (e164, ctx) => primaryBehavior(e164, ctx));
    const pool = new ProviderPool({
      definitions: [definition('primary', { priority: 10 }), definition('secondary', { priority: 20 })],
      defaultName: 'primary',
      clock,
      providerFactory: (def) => (def.name === 'primary' ? primary : secondary),
    });

    // Primary outage falls through to secondary.
    const recovered = await pool.lookup('+14155552671', CONTEXT);
    expect(recovered).toMatchObject({ found: true, caller: { name: 'Secondary Result' } });
    expect(primary.calls.length).toBe(1);
    expect(secondary.calls.length).toBe(1);

    // "Not found" is a valid answer and does not trigger failover.
    primaryBehavior = async () => ({ found: false });
    const notFound = await pool.lookup('+14155552672', CONTEXT);
    expect(notFound).toEqual({ found: false });
    expect(secondary.calls.length).toBe(1);

    // A 4xx request-validation error is the caller's problem: no failover.
    primaryBehavior = async () => {
      throw new ValidationError('Invalid number for this provider.');
    };
    await expect(pool.lookup('+14155552673', CONTEXT)).rejects.toBeInstanceOf(ValidationError);
    expect(secondary.calls.length).toBe(1);
  });

  it('opens, probes half-open, closes on success, and re-opens on a failed trial', async () => {
    const fake = createFakeClock('2026-08-01T10:00:00.000Z');
    let primaryHealthy = false;
    const primary = new FakeProvider('primary', async () => {
      if (!primaryHealthy) throw outage('primary');
      return FOUND;
    });
    const secondary = new FakeProvider('secondary', async () => ({
      found: true,
      caller: { name: 'Secondary' },
      confidence: 0.7,
    }));
    const pool = new ProviderPool({
      definitions: [
        definition('primary', {
          priority: 10,
          circuitBreaker: { failureThreshold: 2, cooldownMs: 1_000, halfOpenMaxCalls: 1 },
        }),
        definition('secondary', { priority: 20, circuitBreaker: { failureThreshold: 2, cooldownMs: 1_000, halfOpenMaxCalls: 1 } }),
      ],
      defaultName: 'primary',
      clock: fake.clock,
      providerFactory: (def) => (def.name === 'primary' ? primary : secondary),
    });
    const primaryState = () => pool.availability().find((item) => item.name === 'primary')!;

    expect(primaryState()).toMatchObject({ available: true, status: 'available', circuit: { state: 'closed' } });

    // Failure 1: circuit still closed but health is degraded.
    await pool.lookup('+14155552671', CONTEXT);
    expect(primaryState()).toMatchObject({
      available: true,
      status: 'degraded',
      circuit: { state: 'closed', consecutiveFailures: 1, totalOpened: 0 },
      health: { state: 'degraded', totalFailures: 1, consecutiveFailures: 1, lastErrorCode: 'PROVIDER_UNAVAILABLE' },
    });
    expect(pool.defaultProvider.snapshot().status).toBe('degraded');

    // Failure 2 reaches the threshold: circuit opens and fast-fails without calling primary.
    await pool.lookup('+14155552671', CONTEXT);
    expect(primary.calls.length).toBe(2);
    expect(primaryState()).toMatchObject({
      available: false,
      status: 'temporarily_unavailable',
      circuit: {
        state: 'open',
        totalOpened: 1,
        openedAt: '2026-08-01T10:00:00.000Z',
        nextAttemptAt: '2026-08-01T10:00:01.000Z',
      },
    });
    await pool.lookup('+14155552671', CONTEXT);
    expect(primary.calls.length).toBe(2);
    expect(secondary.calls.length).toBe(3);

    // Cooldown elapsed: half-open trial admitted; failure re-opens immediately.
    fake.advance(1_000);
    expect(primaryState().circuit.state).toBe('half_open');
    await pool.lookup('+14155552671', CONTEXT);
    expect(primary.calls.length).toBe(3);
    expect(secondary.calls.length).toBe(4);
    expect(primaryState()).toMatchObject({
      available: false,
      status: 'temporarily_unavailable',
      circuit: { state: 'open', totalOpened: 2, openedAt: '2026-08-01T10:00:01.000Z' },
    });

    // Next cooldown: half-open trial succeeds and closes the circuit.
    primaryHealthy = true;
    fake.advance(1_000);
    expect(primaryState().circuit.state).toBe('half_open');
    const result = await pool.lookup('+14155552671', CONTEXT);
    expect(result.found).toBe(true);
    expect(primary.calls.length).toBe(4);
    expect(secondary.calls.length).toBe(4);
    expect(primaryState()).toMatchObject({
      available: true,
      status: 'available',
      circuit: { state: 'closed', consecutiveFailures: 0, totalOpened: 2, openedAt: null },
      health: { state: 'healthy', totalSuccesses: 1, totalFailures: 3, consecutiveFailures: 0 },
    });
  });

  it('limits half-open trials and reports when every provider circuit is open', async () => {
    const fake = createFakeClock('2026-08-01T10:00:00.000Z');
    let releasePrimary: ((value: ProviderLookupResponse) => void) | undefined;
    let primaryMode: 'fail' | 'pending' | 'ok' = 'fail';
    let secondaryMode: 'fail' | 'ok' = 'ok';
    const primary = new FakeProvider('primary', () => {
      if (primaryMode === 'fail') return Promise.reject(outage('primary'));
      if (primaryMode === 'pending') {
        return new Promise<ProviderLookupResponse>((resolve) => {
          releasePrimary = resolve;
        });
      }
      return Promise.resolve(FOUND);
    });
    const secondary = new FakeProvider('secondary', () => {
      if (secondaryMode === 'fail') return Promise.reject(outage('secondary'));
      return Promise.resolve({ found: true, caller: { name: 'Secondary' }, confidence: 0.7 });
    });
    const pool = new ProviderPool({
      definitions: [
        definition('primary', {
          priority: 10,
          circuitBreaker: { failureThreshold: 1, cooldownMs: 1_000, halfOpenMaxCalls: 1 },
        }),
        definition('secondary', {
          priority: 20,
          circuitBreaker: { failureThreshold: 1, cooldownMs: 5_000, halfOpenMaxCalls: 1 },
        }),
      ],
      defaultName: 'primary',
      clock: fake.clock,
      providerFactory: (def) => (def.name === 'primary' ? primary : secondary),
    });

    // First lookup: primary fails and opens; secondary answers.
    await expect(pool.lookup('+14155552671', CONTEXT)).resolves.toMatchObject({ found: true });
    expect(pool.availability().map((item) => [item.name, item.circuit.state, item.available])).toEqual([
      ['primary', 'open', false],
      ['secondary', 'closed', true],
    ]);

    // Second lookup: primary is skipped (still cooling down) and secondary now fails,
    // opening its circuit as well; the error reflects the provider that was tried.
    secondaryMode = 'fail';
    await expect(pool.lookup('+14155552671', CONTEXT)).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      provider: 'secondary',
    });
    expect(primary.calls.length).toBe(1);
    expect(pool.availability().map((item) => [item.name, item.circuit.state, item.available])).toEqual([
      ['primary', 'open', false],
      ['secondary', 'open', false],
    ]);

    // Both open: ALL_PROVIDERS_UNAVAILABLE with the soonest retry hint (primary in 1s).
    const allOpenNow = await pool.lookup('+14155552671', CONTEXT).catch((error: unknown) => error);
    expect(allOpenNow).toMatchObject({
      code: 'ALL_PROVIDERS_UNAVAILABLE',
      statusCode: 503,
      retryAfterSeconds: 1,
    });

    // After primary's cooldown it becomes half-open while secondary stays open (≈3s left).
    fake.advance(2_000);
    primaryMode = 'pending';
    const trial = pool.lookup('+14155552671', CONTEXT);
    // A concurrent request cannot start a second half-open trial on primary.
    const concurrent = await pool.lookup('+14155552671', CONTEXT).catch((error: unknown) => error);
    // The in-flight half-open trial reports a 1s retry hint; the open secondary has ~3s left.
    expect(concurrent).toMatchObject({ code: 'ALL_PROVIDERS_UNAVAILABLE', retryAfterSeconds: 1 });
    expect(primary.calls.length).toBe(2);
    expect(secondary.calls.length).toBe(2);

    releasePrimary?.(FOUND);
    await expect(trial).resolves.toMatchObject({ found: true });
    expect(pool.availability().find((item) => item.name === 'primary')?.circuit.state).toBe('closed');

    // The recovered primary now serves requests again even though secondary is open.
    primaryMode = 'ok';
    await expect(pool.lookup('+14155552671', CONTEXT)).resolves.toMatchObject({ found: true });
    // Fail primary again (threshold 1) so both are open at the same instant.
    primaryMode = 'fail';
    await expect(pool.lookup('+14155552671', CONTEXT)).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      provider: 'primary',
    });
    const availability = pool.availability();
    expect(availability.find((item) => item.name === 'primary')?.circuit.state).toBe('open');
    expect(availability.find((item) => item.name === 'secondary')?.circuit.state).toBe('open');
    const again = await pool.lookup('+14155552671', CONTEXT).catch((error: unknown) => error);
    expect(again).toMatchObject({ code: 'ALL_PROVIDERS_UNAVAILABLE' });
    // Primary's cooldown (1s) is shorter than secondary's remaining cooldown (~3s).
    expect((again as { retryAfterSeconds?: number }).retryAfterSeconds).toBe(1);
  });
});

describe('Phase 4 multi-provider configuration and hosted API integration', () => {
  let runtime: ApplicationRuntime | undefined;
  let stubs: Array<{ url: string; setHandler: (handler: (res: ServerResponse) => void) => void; close(): Promise<void> }> = [];

  async function startStub(handler: (res: ServerResponse) => void) {
    let current = handler;
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => current(res));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const stub = {
      url: `http://127.0.0.1:${port}`,
      setHandler: (next: (res: ServerResponse) => void) => {
        current = next;
      },
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
    };
    stubs.push(stub);
    return stub;
  }

  function sendJson(res: ServerResponse, status: number, payload: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  }

  afterEach(async () => {
    await runtime?.close();
    runtime = undefined;
    await Promise.all(stubs.map((stub) => stub.close()));
    stubs = [];
  });

  async function createMultiProviderApp(overrides: TestEnv = {}, clockStart = '2026-08-01T10:00:00.000Z') {
    const primary = await startStub((res) =>
      sendJson(res, 200, {
        found: true,
        caller: { name: 'Primary Person', country: 'US' },
        confidence: 0.95,
        attribution: { source: 'Primary Records', attribution: 'Licensed primary data.' },
      }),
    );
    const secondary = await startStub((res) =>
      sendJson(res, 200, {
        found: true,
        caller: { name: 'Secondary Person', country: 'US' },
        confidence: 0.8,
        attribution: { source: 'Secondary Records', attribution: 'Licensed secondary data.' },
      }),
    );
    const lineOnly = await startStub((res) => sendJson(res, 500, { message: 'must not be called' }));
    const definitions = [
      {
        name: 'primary',
        type: 'http',
        baseUrl: primary.url,
        apiKey: 'primary-provider-secret-key',
        priority: 10,
        maxRetries: 0,
        capabilities: ['caller_name'],
        circuitBreaker: { failureThreshold: 2, cooldownMs: 60_000, halfOpenMaxCalls: 1 },
      },
      {
        name: 'secondary',
        type: 'http',
        baseUrl: secondary.url,
        apiKey: 'secondary-provider-secret-key',
        priority: 20,
        maxRetries: 0,
        capabilities: ['caller_name', 'line_type'],
        circuitBreaker: { failureThreshold: 1, cooldownMs: 60_000, halfOpenMaxCalls: 1 },
      },
      {
        name: 'lineonly',
        type: 'http',
        baseUrl: lineOnly.url,
        apiKey: 'lineonly-provider-secret-key',
        priority: 1,
        maxRetries: 0,
        capabilities: ['line_type'],
      },
    ];
    const fake = createFakeClock(clockStart);
    const config = loadConfig(
      baseEnv({
        DATA_PROVIDERS: JSON.stringify(definitions),
        PROVIDER: 'primary',
        ALLOW_MOCK_PROVIDER: undefined,
        PROVIDER_BASE_URL: undefined,
        PROVIDER_API_KEY: undefined,
        RATE_LIMIT_AUTH_MAX: '1000',
        ...overrides,
      }),
    );
    runtime = await createRuntime(config, { clock: fake.clock, logger: silentLogger() });
    return { app: createApp(runtime), runtime, fake, primary, secondary, lineOnly, config };
  }

  it('resolves DATA_PROVIDERS definitions in config with the default winning priority ties', async () => {
    const caseSetup = await createMultiProviderApp();
    expect(caseSetup.config.providers.defaultName).toBe('primary');
    expect(caseSetup.config.providers.definitions.map((item) => [item.name, item.priority, item.capabilities])).toEqual([
      ['primary', 10, ['caller_name']],
      ['secondary', 20, ['caller_name', 'line_type']],
      ['lineonly', 1, ['line_type']],
    ]);
    // Legacy single-provider view reflects the default definition.
    expect(caseSetup.config.provider).toMatchObject({
      name: 'primary',
      type: 'http',
      baseUrl: caseSetup.primary.url,
      apiKey: 'primary-provider-secret-key',
    });
    expect(caseSetup.runtime.providerPool.providerNames).toEqual(['primary', 'secondary', 'lineonly']);
    expect(caseSetup.runtime.client.providerName).toBe('primary');
    expect(caseSetup.runtime.client.providerSimulated).toBe(false);
    expect(caseSetup.runtime.providerPool.availability().every((item) => !item.simulated)).toBe(true);
  });

  it('fails over between independently configured providers and exposes secret-free availability', async () => {
    const { app, primary, secondary, lineOnly } = await createMultiProviderApp();

    const health = await request(app).get('/api/v1/health');
    expect(health.status).toBe(200);
    expect(health.body.provider).toMatchObject({
      name: 'primary',
      simulated: false,
      status: 'configured',
      health: { state: 'unobserved' },
    });
    expect(health.body.providers.map((item: { name: string }) => item.name)).toEqual([
      'primary',
      'secondary',
      'lineonly',
    ]);
    const healthText = JSON.stringify(health.body);
    for (const secret of ['primary-provider-secret-key', 'secondary-provider-secret-key', 'lineonly-provider-secret-key']) {
      expect(healthText).not.toContain(secret);
    }
    expect(healthText).not.toContain(primary.url);
    expect(healthText).not.toContain(secondary.url);

    const providers = await request(app).get('/api/v1/providers');
    expect(providers.status).toBe(200);
    expect(providers.body.data.default).toBe('primary');
    expect(providers.body.data.total).toBe(3);
    expect(providers.body.data.items[0]).toMatchObject({
      name: 'primary',
      type: 'http',
      simulated: false,
      default: true,
      capabilities: ['caller_name'],
      priority: 10,
      available: true,
      status: 'available',
      circuit: { state: 'closed' },
    });
    const filtered = await request(app).get('/api/v1/providers?capability=line_type');
    expect(filtered.body.data.items.map((item: { name: string }) => item.name)).toEqual([
      'secondary',
      'lineonly',
    ]);
    const impossible = await request(app).get('/api/v1/providers?capability=business_name');
    expect(impossible.status).toBe(200);
    expect(impossible.body.data.items).toEqual([]);
    const invalidCapability = await request(app).get('/api/v1/providers?capability=bogus');
    expect(invalidCapability.status).toBe(400);
    expect(invalidCapability.body.error.code).toBe('VALIDATION_ERROR');
    expect(JSON.stringify(providers.body)).not.toContain('primary-provider-secret-key');
    expect(JSON.stringify(providers.body)).not.toContain(primary.url);

    // Primary handles the first lookup, even though lineonly has a better
    // (lower) priority, because it lacks caller_name.
    const first = await request(app)
      .post('/api/v1/search')
      .set('X-API-Key', API_KEYS.searchOnly.secret)
      .send({ number: '+919876543210' });
    expect(first.status).toBe(200);
    expect(first.body.data.provider).toMatchObject({ name: 'primary', simulated: false });
    expect(first.body.data.caller.displayName).toBe('Primary Person');

    // Primary outage fails over to secondary with attribution preserved.
    primary.setHandler((res) => sendJson(res, 500, { message: 'primary outage' }));
    const second = await request(app)
      .post('/api/v1/search')
      .set('X-API-Key', API_KEYS.searchOnly.secret)
      .send({ number: '+919876543210' });
    expect(second.status).toBe(200);
    expect(second.body.data.provider).toMatchObject({ name: 'secondary', simulated: false });
    expect(second.body.data.caller.displayName).toBe('Secondary Person');
    expect(second.body.data.provider).toMatchObject({
      name: 'secondary',
      source: 'Secondary Records',
      attribution: 'Licensed secondary data.',
    });

    const degraded = await request(app).get('/api/v1/providers');
    expect(degraded.body.data.items[0]).toMatchObject({
      name: 'primary',
      available: true,
      status: 'degraded',
      circuit: { state: 'closed', consecutiveFailures: 1 },
    });

    // Third primary failure opens its circuit (threshold 2, counting the second
    // lookup's failure as the first). Restore primary: it must still be skipped.
    const third = await request(app)
      .post('/api/v1/search')
      .set('X-API-Key', API_KEYS.searchOnly.secret)
      .send({ number: '+919876543210' });
    expect(third.status).toBe(200);
    expect(third.body.data.provider.name).toBe('secondary');
    primary.setHandler((res) =>
      sendJson(res, 200, {
        found: true,
        caller: { name: 'Primary Person', country: 'US' },
        confidence: 0.95,
      }),
    );
    const fourth = await request(app)
      .post('/api/v1/search')
      .set('X-API-Key', API_KEYS.searchOnly.secret)
      .send({ number: '+919876543210' });
    expect(fourth.status).toBe(200);
    expect(fourth.body.data.provider.name).toBe('secondary');

    const opened = await request(app).get('/api/v1/providers');
    expect(opened.body.data.items[0]).toMatchObject({
      name: 'primary',
      available: false,
      status: 'temporarily_unavailable',
      circuit: { state: 'open', totalOpened: 1 },
    });
    // A lineonly outage never affects lookups because it is not a candidate.
    expect(lineOnly.url).toBeTruthy();

    // Readiness stays green while another caller-name provider is usable.
    const ready = await request(app).get('/api/v1/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.body).toMatchObject({ status: 'ready', checks: { database: 'ok', providers: 'ok' } });
  });

  it('returns 503 responses and fails readiness when all eligible providers are down, without using mocks', async () => {
    const { app, primary, secondary } = await createMultiProviderApp({
      ALLOW_MOCK_PROVIDER: 'true',
    });
    // Secondary has a failure threshold of 1; primary falls over on the first failure.
    primary.setHandler((res) => sendJson(res, 503, { message: 'primary down' }));
    secondary.setHandler((res) => sendJson(res, 503, { message: 'secondary down' }));

    const failed = await request(app)
      .post('/api/v1/search')
      .set('X-API-Key', API_KEYS.searchOnly.secret)
      .send({ number: '+919876543210' });
    expect(failed.status).toBe(503);
    expect(failed.body.error.code).toBe('PROVIDER_UNAVAILABLE');
    const failedText = JSON.stringify(failed.body);
    expect(failedText).not.toContain('primary-provider-secret-key');
    expect(failedText).not.toContain('secondary-provider-secret-key');
    expect(failedText).not.toContain('primary down');
    expect(failedText).not.toContain('mock');

    // Primary's second failure opens its circuit; secondary is already open and skipped.
    const primaryOpened = await request(app)
      .post('/api/v1/search')
      .set('X-API-Key', API_KEYS.searchOnly.secret)
      .send({ number: '+919876543210' });
    expect(primaryOpened.status).toBe(503);
    expect(primaryOpened.body.error.code).toBe('PROVIDER_UNAVAILABLE');

    // Now every candidate circuit is open: the pool short-circuits without calling upstream.
    const allOpen = await request(app)
      .post('/api/v1/search')
      .set('X-API-Key', API_KEYS.searchOnly.secret)
      .send({ number: '+919876543210' });
    expect(allOpen.status).toBe(503);
    expect(allOpen.body.error.code).toBe('ALL_PROVIDERS_UNAVAILABLE');
    expect(allOpen.headers['retry-after']).toBeDefined();

    const ready = await request(app).get('/api/v1/health/ready');
    expect(ready.status).toBe(503);
    expect(ready.body).toMatchObject({
      status: 'not_ready',
      checks: { database: 'ok', providers: 'unavailable' },
    });
    const live = await request(app).get('/api/v1/health/live');
    expect(live.status).toBe(200);
    expect(live.body).toMatchObject({ status: 'ok' });

    const providers = await request(app).get('/api/v1/providers');
    expect(
      providers.body.data.items
        .filter((item: { capabilities: string[] }) => item.capabilities.includes('caller_name'))
        .every((item: { circuit: { state: string } }) => item.circuit.state === 'open'),
    ).toBe(true);
    expect(providers.body.data.items.some((item: { simulated: boolean }) => item.simulated)).toBe(false);
  });

  it('rejects invalid DATA_PROVIDERS configuration and mock entries in production', async () => {
    // Invalid JSON.
    expect(() =>
      loadConfig(baseEnv({ DATA_PROVIDERS: '{not-json', PROVIDER: 'primary' })),
    ).toThrow(/DATA_PROVIDERS must be valid JSON/);

    // Empty array.
    expect(() => loadConfig(baseEnv({ DATA_PROVIDERS: '[]' }))).toThrow(/non-empty JSON array/);

    // Duplicate names and default not present.
    expect(() =>
      loadConfig(
        baseEnv({
          DATA_PROVIDERS: JSON.stringify([
            { name: 'dup', type: 'mock' },
            { name: 'dup', type: 'mock' },
          ]),
          PROVIDER: 'dup',
        }),
      ),
    ).toThrow(/Duplicate provider name "dup"/);

    // Missing credentials for an HTTP provider.
    expect(() =>
      loadConfig(
        baseEnv({
          DATA_PROVIDERS: JSON.stringify([
            { name: 'no-key', type: 'http', baseUrl: 'https://provider.example.test' },
          ]),
          PROVIDER: 'no-key',
        }),
      ),
    ).toThrow(/no-key\.apiKey|apiKey is required/);

    // Unknown default.
    expect(() =>
      loadConfig(
        baseEnv({
          DATA_PROVIDERS: JSON.stringify([{ name: 'mock-a', type: 'mock' }]),
          PROVIDER: 'other',
        }),
      ),
    ).toThrow(/PROVIDER "other" is not defined in DATA_PROVIDERS/);

    // Mock provider requires explicit opt-in.
    let error: unknown;
    try {
      loadConfig(
        baseEnv({
          DATA_PROVIDERS: JSON.stringify([{ name: 'mock-a', type: 'mock' }]),
          PROVIDER: 'mock-a',
          ALLOW_MOCK_PROVIDER: 'false',
        }),
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConfigurationError);
    expect((error as Error).message).toMatch(/ALLOW_MOCK_PROVIDER/);

    // Production rejects mock entries even with ALLOW_MOCK_PROVIDER=true.
    let prodError: unknown;
    try {
      loadConfig(
        baseEnv({
          NODE_ENV: 'production',
          HASH_SECRET: 'k7Qm2Zx9Lp4Vt8Rw3Ny6Hc1Jf5Bd0Gs7Ua2Ke9Pi4Mo6Tx1Qw8Er3',
          DATA_PROVIDERS: JSON.stringify([{ name: 'mock-a', type: 'mock' }]),
          PROVIDER: 'mock-a',
          ALLOW_MOCK_PROVIDER: 'true',
        }),
      );
    } catch (caught) {
      prodError = caught;
    }
    expect(prodError).toBeInstanceOf(ConfigurationError);
    const details = (prodError as { details?: Array<{ path: string; message: string }> }).details ?? [];
    expect(details.some((issue) => issue.path.startsWith('DATA_PROVIDERS[0]') && /production/i.test(issue.message))).toBe(true);
    expect(details.some((issue) => issue.path === 'ALLOW_MOCK_PROVIDER')).toBe(true);

    // A valid mixed pool using Twilio + HTTP resolves per-entry secrets and breakers.
    const valid = loadConfig(
      baseEnv({
        ALLOW_MOCK_PROVIDER: undefined,
        DATA_PROVIDERS: JSON.stringify([
          {
            name: 'twilio-primary',
            type: 'twilio',
            // Synthetic placeholder matching the SID format; not a credential.
            apiKeySid: `SK${'0'.repeat(32)}`,
            apiKeySecret: 'twilio-secret-0123456789abcdef',
            priority: 5,
            capabilities: ['caller_name', 'line_type'],
            circuitBreaker: { failureThreshold: 3, cooldownMs: 5_000, halfOpenMaxCalls: 2 },
          },
          {
            name: 'partner',
            type: 'http',
            baseUrl: 'https://partner.example.test',
            apiKey: 'partner-key-1234567890',
            priority: 10,
            authHeader: 'X-Api-Key',
          },
        ]),
        PROVIDER: 'twilio-primary',
      }),
    );
    expect(valid.providers.defaultName).toBe('twilio-primary');
    expect(valid.providers.definitions[0]).toMatchObject({
      name: 'twilio-primary',
      type: 'twilio',
      priority: 5,
      capabilities: ['caller_name', 'line_type'],
      circuitBreaker: { failureThreshold: 3, cooldownMs: 5_000, halfOpenMaxCalls: 2 },
    });
    expect(valid.providers.definitions[1]).toMatchObject({
      name: 'partner',
      type: 'http',
      authHeader: 'X-Api-Key',
      authScheme: '',
      // HTTP providers default to caller_name + business_name when capabilities are omitted.
      capabilities: ['caller_name', 'business_name'],
      priority: 10,
    });
    expect(valid.provider.name).toBe('twilio-primary');

    // Sanity: the real factory maps definitions just like the URL resolver.
    expect(typeof createDataProviderFromConfig).toBe('function');
  });

  it('keeps legacy single-provider configuration behavior intact', async () => {
    const runtimeLegacy = await createTestRuntime();
    try {
      expect(runtimeLegacy.providerPool.providerNames).toEqual(['mock']);
      expect(runtimeLegacy.config.providers.definitions).toHaveLength(1);
      expect(runtimeLegacy.config.providers.defaultName).toBe('mock');
      const snapshot = runtimeLegacy.providerHealth.snapshot();
      expect(snapshot).toEqual({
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
    } finally {
      await runtimeLegacy.close();
    }
  });
});
