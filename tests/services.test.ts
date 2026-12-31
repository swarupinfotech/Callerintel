import { CallerIntel } from '../src/services/caller-intel.service';
import { MockProvider } from '../src/providers/mock.provider';
import { ProviderRegistry } from '../src/providers/provider.registry';
import type {
  DataProvider,
  ProviderLookupContext,
  ProviderLookupResponse,
} from '../src/providers/provider.interface';
import { AuditService } from '../src/services/audit.service';
import { LookupService } from '../src/services/lookup.service';
import { BulkService } from '../src/services/bulk.service';
import { DatabaseLookupObserver } from '../src/services/lookup-observer';
import { HistoryService } from '../src/services/history.service';
import { QuotaService } from '../src/services/quota.service';
import { runRetentionCleanup } from '../src/services/retention.service';
import { SqliteStorage } from '../src/database/sqlite.storage';
import { HashingService } from '../src/utils/hashing';
import { createFakeClock } from '../src/utils/clock';
import { silentLogger } from '../src/utils/logger';
import { PhoneValidator } from '../src/validators/phone.validator';
import {
  ConfigurationError,
  ProviderUnavailableError,
  ValidationError,
} from '../src/utils/errors';
import type { BulkProgress } from '../src/types/bulk';
import type { LookupObservation } from '../src/types/caller';
import { TEST_SECRET } from './helpers';

const logger = silentLogger();

type LookupHandler = (e164: string, context: ProviderLookupContext) => Promise<ProviderLookupResponse>;

class StubProvider implements DataProvider {
  readonly name: string;
  readonly simulated: boolean;
  readonly calls: Array<{ e164: string; requestId: string }> = [];
  private handler: LookupHandler;

  constructor(handler: LookupHandler, options: { name?: string; simulated?: boolean } = {}) {
    this.handler = handler;
    this.name = options.name ?? 'stub-provider';
    this.simulated = options.simulated ?? false;
  }

  setHandler(handler: LookupHandler): void {
    this.handler = handler;
  }

  async lookup(e164: string, context: ProviderLookupContext): Promise<ProviderLookupResponse> {
    this.calls.push({ e164, requestId: context.requestId });
    return this.handler(e164, context);
  }
}

function found(e164: string): ProviderLookupResponse {
  return {
    found: true,
    caller: { name: `Caller ${e164.slice(-4)}`, country: 'US' },
    confidence: 0.9,
    dataTimestamp: '2026-01-01T00:00:00.000Z',
    attribution: { source: 'Test Partner', attribution: 'Licensed test data.' },
  };
}

const NOT_FOUND: ProviderLookupResponse = { found: false };

describe('LookupService', () => {
  function createLookup(provider: DataProvider, options: {
    clock?: () => Date;
    observer?: { onLookup(observation: LookupObservation): Promise<void> };
    auditService?: AuditService;
  } = {}): LookupService {
    return new LookupService({
      provider,
      phoneValidator: new PhoneValidator('US'),
      logger,
      ...options,
    });
  }

  it('validates input and normalizes found results with provider metadata', async () => {
    const provider = new StubProvider(async (e164) => found(e164));
    const fake = createFakeClock('2026-05-05T12:00:00.000Z');
    const lookup = createLookup(provider, { clock: fake.clock });

    const result = await lookup.search({ number: '(415) 555-2671' }, { requestId: 'req-0001' });
    expect(result.status).toBe('found');
    expect(result.phone.e164).toBe('+14155552671');
    expect(result.caller).toMatchObject({ kind: 'personal', displayName: 'Caller 2671' });
    expect(result.confidence).toEqual({ score: 0.9, level: 'high' });
    expect(result.provider).toMatchObject({
      name: 'stub-provider',
      source: 'Test Partner',
      attribution: 'Licensed test data.',
      simulated: false,
      retrievedAt: '2026-05-05T12:00:00.000Z',
    });
    expect(provider.calls).toEqual([{ e164: '+14155552671', requestId: 'req-0001' }]);

    await expect(lookup.search({ number: 'not-a-number' })).rejects.toBeInstanceOf(ValidationError);
    await expect(lookup.search({ number: '+14155552671', extra: true } as never)).rejects.toBeInstanceOf(ValidationError);
    await expect(lookup.search({ number: '+14155552671', defaultCountry: 'ZZ' })).rejects.toBeInstanceOf(ValidationError);
    expect(provider.calls).toHaveLength(1);
  });

  it('supports a per-call default country and exposes parsePhone', async () => {
    const provider = new StubProvider(async (e164) => found(e164));
    const lookup = createLookup(provider);
    expect(lookup.parsePhone('9876543210', 'IN').e164).toBe('+919876543210');
    const result = await lookup.search({ number: '98765 43210', defaultCountry: 'in' });
    expect(result.phone).toMatchObject({ e164: '+919876543210', country: 'IN' });
    expect(provider.calls[0]?.e164).toBe('+919876543210');
  });

  it('returns provider-reported not-found results without inventing a caller', async () => {
    const provider = new StubProvider(async () => NOT_FOUND);
    const lookup = createLookup(provider);
    const result = await lookup.search({ number: '+14155552671' });
    expect(result).toMatchObject({
      status: 'not_found',
      caller: null,
      confidence: null,
      dataTimestamp: null,
    });
    expect(result.provider.source).toBe('stub-provider');
  });

  it('maps unexpected provider exceptions to a safe retryable error without leaking details', async () => {
    const provider = new StubProvider(async () => {
      throw new Error('upstream secret token=abc123');
    });
    const observations: LookupObservation[] = [];
    const lookup = createLookup(provider, {
      observer: {
        onLookup: async (observation) => {
          observations.push(observation);
        },
      },
    });
    try {
      await lookup.search({ number: '+14155552671' }, { requestId: 'req-err-0001', principalId: 'user:9' });
      throw new Error('Expected lookup to fail.');
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderUnavailableError);
      expect(error).toMatchObject({
        code: 'PROVIDER_UNAVAILABLE',
        statusCode: 503,
        retryable: false,
        provider: 'stub-provider',
      });
      expect((error as Error).message).not.toContain('abc123');
    }
    expect(observations).toEqual([
      {
        phoneE164: '+14155552671',
        status: 'error',
        provider: 'stub-provider',
        simulated: false,
        confidence: null,
        principalId: 'user:9',
        batchId: null,
        requestId: 'req-err-0001',
        source: 'sdk',
      },
    ]);
  });

  it('passes through typed provider errors unchanged', async () => {
    const provider = new StubProvider(async () => {
      throw new ProviderUnavailableError('Caller data provider timed out.', 'stub-provider', {
        code: 'PROVIDER_UNAVAILABLE',
        retryable: true,
      });
    });
    const lookup = createLookup(provider);
    await expect(lookup.search({ number: '+14155552671' })).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      message: 'Caller data provider timed out.',
      retryable: true,
    });
  });

  it('rejects malformed provider responses with a typed 502 error and records the failure', async () => {
    const provider = new StubProvider(async () => ({ found: true } as unknown as ProviderLookupResponse));
    const observations: LookupObservation[] = [];
    const lookup = createLookup(provider, {
      observer: {
        onLookup: async (observation) => {
          observations.push(observation);
        },
      },
    });
    await expect(lookup.search({ number: '+14155552671' })).rejects.toMatchObject({
      code: 'PROVIDER_BAD_RESPONSE',
      statusCode: 502,
    });
    expect(observations[0]).toMatchObject({ status: 'error' });
  });

  it('records audits and isolates observer failures', async () => {
    const fake = createFakeClock('2026-05-05T12:00:00.000Z');
    const storage = new SqliteStorage({ path: ':memory:' });
    await storage.init();
    const auditService = new AuditService({ storage, retentionDays: 90, clock: fake.clock });
    try {
      const provider = new StubProvider(async (e164) => found(e164));
      const failingObserver = {
        onLookup: async () => {
          throw new Error('observer down');
        },
      };
      const lookup = createLookup(provider, { observer: failingObserver, auditService, clock: fake.clock });
      const result = await lookup.search(
        { number: '+14155552671' },
        { principalId: 'user:1', requestId: 'req-audit', source: 'api' },
      );
      expect(result.status).toBe('found');

      const audit = await storage.listAuditEvents({ limit: 10, offset: 0, now: fake.clock().toISOString() });
      expect(audit.total).toBe(1);
      expect(audit.items[0]).toMatchObject({
        eventType: 'search.single',
        principalId: 'user:1',
        requestId: 'req-audit',
        detail: { status: 'found', provider: 'stub-provider', simulated: false, source: 'api' },
      });

      provider.setHandler(async () => {
        throw new ProviderUnavailableError('down', 'stub-provider');
      });
      await expect(lookup.search({ number: '+14155552671' }, { principalId: 'user:1', requestId: 'req-fail' })).rejects.toBeInstanceOf(
        ProviderUnavailableError,
      );
      const afterFailure = await storage.listAuditEvents({ limit: 10, offset: 0, now: fake.clock().toISOString() });
      expect(afterFailure.items[0]).toMatchObject({
        eventType: 'lookup.failed',
        detail: { code: 'PROVIDER_UNAVAILABLE', provider: 'stub-provider' },
      });
    } finally {
      await storage.close();
    }
  });
});

describe('BulkService', () => {
  function createBulkService(
    provider: DataProvider,
    options: { batchSize?: number; concurrency?: number; maxNumbers?: number; clock?: () => Date } = {},
  ): BulkService {
    const lookup = new LookupService({
      provider,
      phoneValidator: new PhoneValidator('US'),
      logger,
      ...(options.clock ? { clock: options.clock } : {}),
    });
    return new BulkService({
      lookup,
      logger,
      defaultBatchSize: options.batchSize ?? 10,
      defaultConcurrency: options.concurrency ?? 5,
      maxNumbers: options.maxNumbers ?? 1_000,
      ...(options.clock ? { clock: options.clock } : {}),
      generateBatchId: () => 'batch-fixed-id',
    });
  }

  it('validates, deduplicates, looks up unique numbers, and preserves input order', async () => {
    const provider = new StubProvider(async (e164) => {
      if (e164 === '+14155550123') return NOT_FOUND;
      if (e164 === '+14155550124') {
        throw new ProviderUnavailableError('upstream failure', 'stub-provider', { retryable: true });
      }
      return found(e164);
    });
    const fake = createFakeClock('2026-06-01T00:00:00.000Z');
    const bulk = createBulkService(provider, { clock: fake.clock, batchSize: 2, concurrency: 2 });

    const result = await bulk.bulkSearch(
      {
        numbers: [
          '4155552671',
          'not-a-number',
          '+1 (415) 555-2671', // duplicate of index 0 after normalization
          '+14155550123',
          '+14155550124',
          '+44 7911 123456',
          '  +1 415 555 2671  ', // duplicate of index 0
        ],
      },
      { requestId: 'req-bulk', principalId: 'apiKey:bulk' },
    );

    expect(result.batchId).toBe('batch-fixed-id');
    expect(result.batchSize).toBe(2);
    expect(result.concurrency).toBe(2);
    expect(result.totalBatches).toBe(2); // 4 unique tasks (indexes 0, 3, 4, 5), batch size 2
    expect(result.provider).toEqual({ name: 'stub-provider', simulated: false });
    expect(result.summary).toEqual({
      requested: 7,
      unique: 4,
      success: 2,
      notFound: 1,
      invalid: 1,
      duplicate: 2,
      errors: 1,
    });
    expect(result.results.map((entry) => entry.index)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(result.results.map((entry) => entry.status)).toEqual([
      'success',
      'invalid',
      'duplicate',
      'not_found',
      'error',
      'success',
      'duplicate',
    ]);
    expect(result.results[1]).toMatchObject({ error: { code: 'INVALID_PHONE_NUMBER' } });
    expect(result.results[2]).toMatchObject({ duplicateOf: 0, phone: { e164: '+14155552671' } });
    expect(result.results[3]).toMatchObject({ phone: { e164: '+14155550123' }, result: { status: 'not_found' } });
    expect(result.results[4]).toMatchObject({
      phone: { e164: '+14155550124' },
      error: { code: 'PROVIDER_UNAVAILABLE', retryable: true },
    });
    expect(result.results[6]).toMatchObject({ duplicateOf: 0 });
    // Every unique number was sent exactly once; duplicates and invalid entries never hit the provider.
    expect(provider.calls.map((call) => call.e164).sort()).toEqual([
      '+14155550123',
      '+14155550124',
      '+14155552671',
      '+447911123456',
    ]);
    expect(provider.calls.every((call) => call.requestId === 'req-bulk')).toBe(true);
  });

  it('never exceeds batchSize or concurrency limits and reports progress', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const provider = new StubProvider(async (e164) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return found(e164);
    });
    const bulk = createBulkService(provider, { batchSize: 30, concurrency: 3, maxNumbers: 100 });
    const progress: BulkProgress[] = [];
    const numbers = Array.from({ length: 65 }, (_value, index) => `+1415555${String(index).padStart(4, '0')}`);

    const result = await bulk.bulkSearch(
      { numbers },
      {
        onProgress: (snapshot) => {
          progress.push(snapshot);
        },
      },
    );

    expect(result.totalBatches).toBe(3); // 30 + 30 + 5
    expect(result.summary).toMatchObject({ requested: 65, unique: 65, success: 65, errors: 0 });
    expect(result.results.every((entry) => entry.status === 'success')).toBe(true);
    expect(provider.calls).toHaveLength(65);
    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(maxInFlight).toBeGreaterThan(1);

    expect(progress.length).toBeGreaterThanOrEqual(65);
    const last = progress[progress.length - 1] as BulkProgress;
    expect(last).toMatchObject({ processed: 65, total: 65, percentage: 100, batchId: 'batch-fixed-id' });
    expect(last.summary).toEqual(result.summary);
    for (let index = 1; index < progress.length; index += 1) {
      expect((progress[index] as BulkProgress).processed).toBeGreaterThanOrEqual(
        (progress[index - 1] as BulkProgress).processed,
      );
    }
    // Snapshots are copies, not live references.
    expect(progress[0]?.summary).not.toBe(progress[1]?.summary);
  });

  it('processes unique numbers one batch at a time', async () => {
    const provider = new StubProvider(async (e164) => found(e164));
    const bulk = createBulkService(provider, { batchSize: 2, concurrency: 2 });
    const result = await bulk.bulkSearch({
      numbers: ['+14155550101', '+14155550102', '+14155550103', '+14155550104', '+14155550105'],
    });
    expect(result.totalBatches).toBe(3);
    expect(result.summary.success).toBe(5);
  });

  it('omits the concurrency when batch size is smaller', async () => {
    const provider = new StubProvider(async (e164) => found(e164));
    const bulk = createBulkService(provider, { batchSize: 1, concurrency: 4 });
    const result = await bulk.bulkSearch({ numbers: ['+14155550101', '+14155550102'] });
    expect(result.concurrency).toBe(1);
  });

  it('handles all-invalid input without calling the provider and emits an initial snapshot', async () => {
    const provider = new StubProvider(async (e164) => found(e164));
    const bulk = createBulkService(provider, {});
    const progress: BulkProgress[] = [];
    const result = await bulk.bulkSearch(
      { numbers: ['bad', 'also bad'] },
      {
        onProgress: (snapshot) => {
          progress.push(snapshot);
        },
      },
    );
    expect(result.totalBatches).toBe(0);
    expect(result.results.map((entry) => entry.status)).toEqual(['invalid', 'invalid']);
    expect(result.summary).toEqual({
      requested: 2,
      unique: 0,
      success: 0,
      notFound: 0,
      invalid: 2,
      duplicate: 0,
      errors: 0,
    });
    expect(provider.calls).toHaveLength(0);
    expect(progress).toHaveLength(1);
    expect(progress[0]).toMatchObject({ processed: 2, total: 2, percentage: 100 });
  });

  it('ignores progress callback failures', async () => {
    const provider = new StubProvider(async (e164) => found(e164));
    const bulk = createBulkService(provider);
    await expect(
      bulk.bulkSearch(
        { numbers: ['+14155550101'] },
        {
          onProgress: () => {
            throw new Error('listener crashed');
          },
        },
      ),
    ).resolves.toMatchObject({ summary: { success: 1 } });
  });

  it('rejects invalid bulk inputs and batch limits', async () => {
    const provider = new StubProvider(async (e164) => found(e164));
    const bulk = createBulkService(provider, { maxNumbers: 5 });

    await expect(bulk.bulkSearch({ numbers: [] })).rejects.toBeInstanceOf(ValidationError);
    await expect(
      bulk.bulkSearch({ numbers: ['+14155550101', '+14155550102', '+14155550103', '+14155550104', '+14155550105', '+14155550106'] }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      bulk.bulkSearch({ numbers: ['+14155550101'], batchSize: 31 }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      bulk.bulkSearch({ numbers: ['+14155550101'], batchSize: 0 }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      bulk.bulkSearch({ numbers: ['+14155550101'], concurrency: 11 }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(bulk.bulkSearch({ numbers: ['   '] })).rejects.toBeInstanceOf(ValidationError);
    await expect(bulk.bulkSearch({ numbers: ['+14155550101'], extra: 1 } as never)).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(provider.calls).toHaveLength(0);
  });

  it('rejects invalid service construction options', () => {
    const lookup = new LookupService({
      provider: new StubProvider(async () => NOT_FOUND),
      phoneValidator: new PhoneValidator('US'),
      logger,
    });
    expect(
      () => new BulkService({ lookup, logger, defaultBatchSize: 31, defaultConcurrency: 1, maxNumbers: 10 }),
    ).toThrow(ConfigurationError);
    expect(
      () => new BulkService({ lookup, logger, defaultBatchSize: 1, defaultConcurrency: 11, maxNumbers: 10 }),
    ).toThrow(ConfigurationError);
    expect(
      () => new BulkService({ lookup, logger, defaultBatchSize: 1, defaultConcurrency: 1, maxNumbers: 0 }),
    ).toThrow(ConfigurationError);
  });

  it('treats batch size 30 as the hard maximum for the SDK defaults', async () => {
    const provider = new StubProvider(async (e164) => found(e164));
    const bulk = createBulkService(provider, { batchSize: 30, concurrency: 5, maxNumbers: 100 });
    const numbers = Array.from({ length: 31 }, (_value, index) => `+1415555${String(index).padStart(4, '0')}`);
    const result = await bulk.bulkSearch({ numbers });
    expect(result.totalBatches).toBe(2);
    expect(result.batchSize).toBe(30);
    expect(result.summary.success).toBe(31);
  });
});

describe('CallerIntel SDK facade', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    for (const key of ['NODE_ENV', 'CALLERINTEL_PROVIDER', 'ALLOW_MOCK_PROVIDER', 'PROVIDER_BASE_URL', 'PROVIDER_API_KEY']) {
      if (originalEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = originalEnv[key];
      }
    }
  });

  it('auto-selects a single injected custom provider and lists registered aliases', async () => {
    const first = new StubProvider(async (e164) => found(e164), { name: 'alpha' });
    const second = new StubProvider(async () => NOT_FOUND, { name: 'beta' });
    const client = new CallerIntel({ providers: [first] });
    expect(client.providerName).toBe('alpha');
    expect(client.providerSimulated).toBe(false);
    expect(client.providers).toEqual(['alpha']);
    const result = await client.search({ number: '+14155552671' });
    expect(result.status).toBe('found');

    const registryClient = new CallerIntel({ providers: { primary: first, secondary: second }, provider: 'secondary' });
    expect(registryClient.providerName).toBe('secondary');
    expect(registryClient.providers).toEqual(['primary', 'secondary']);
    await expect(registryClient.search({ number: '+14155552671' })).resolves.toMatchObject({ status: 'not_found' });
  });

  it('requires explicit opt-in for the mock provider and labels it simulated', async () => {
    expect(() => new CallerIntel({ provider: 'mock' })).toThrow(ConfigurationError);
    const client = new CallerIntel({
      provider: 'mock',
      allowMockProvider: true,
      mockProviderOptions: { callerName: 'Example Synthetic Caller', mode: 'found' },
    });
    expect(client.providerSimulated).toBe(true);
    const result = await client.search({ number: '+919876543210', defaultCountry: 'IN' });
    expect(result.caller?.displayName).toBe('Example Synthetic Caller');
    expect(result.provider.simulated).toBe(true);
    expect(result.disclaimer).toMatch(/simulated/i);
  });

  it('refuses the mock provider in production', () => {
    process.env.NODE_ENV = 'production';
    expect(() => new CallerIntel({ provider: 'mock', allowMockProvider: true })).toThrow(
      /Simulated providers are disabled in production/,
    );
    expect(() => new CallerIntel({ provider: 'mock', providers: [new MockProvider()] })).toThrow(
      /Simulated providers are disabled in production/,
    );
  });

  it('builds an HTTP provider from explicit options and falls back to environment configuration', async () => {
    const client = new CallerIntel({
      provider: 'acme',
      baseUrl: 'https://provider.example.test/v1',
      apiKey: 'explicit-key',
      maxRetries: 0,
      timeoutMs: 1_000,
      rateLimitPerMinute: 10,
    });
    expect(client.providerName).toBe('acme');
    expect(client.providerSimulated).toBe(false);
    expect(client.providers).toEqual(['acme']);

    process.env.CALLERINTEL_PROVIDER = 'env-provider';
    process.env.PROVIDER_BASE_URL = 'https://env.example.test';
    process.env.PROVIDER_API_KEY = 'env-key';
    const envClient = new CallerIntel();
    expect(envClient.providerName).toBe('env-provider');

    delete process.env.PROVIDER_API_KEY;
    expect(
      () => new CallerIntel({ provider: 'missing-provider', baseUrl: 'https://x.example.test', apiKey: '' }),
    ).toThrow(/is not configured/);
  });

  it('rejects invalid provider aliases and forwards bulk options', async () => {
    expect(() => new CallerIntel({ provider: 'Bad Name' })).toThrow(ConfigurationError);
    const provider = new StubProvider(async (e164) => found(e164), { name: 'bulk-provider' });
    const client = new CallerIntel({
      providers: [provider],
      bulk: { batchSize: 2, concurrency: 2, maxNumbers: 10 },
    });
    const result = await client.bulkSearch({ numbers: ['+14155550101', '+14155550102', '+14155550103'] });
    expect(result.batchSize).toBe(2);
    expect(result.totalBatches).toBe(2);
    await expect(
      client.bulkSearch({ numbers: Array.from({ length: 11 }, () => '+14155550101') }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('ProviderRegistry', () => {
  it('registers, retrieves, lists, and rejects duplicates or invalid names', () => {
    const registry = new ProviderRegistry();
    const provider = new MockProvider();
    const registered = registry.register(provider);
    expect(registered).toEqual({ name: 'mock', provider });
    expect(registry.has('mock')).toBe(true);
    expect(registry.get('mock')).toEqual(registered);
    expect(registry.list()).toEqual(['mock']);
    expect(() => registry.register(new MockProvider())).toThrow(ConfigurationError);
    expect(() => registry.register(provider, 'Bad Alias')).toThrow(ConfigurationError);
    expect(() => registry.get('missing')).toThrow(ConfigurationError);

    const aliased = registry.register(new MockProvider({ name: 'other' }), 'development');
    expect(aliased.name).toBe('development');
    expect(registry.list().sort()).toEqual(['development', 'mock']);
  });
});

describe('lookup history observer, history service, quotas, and retention', () => {
  async function setup() {
    const fake = createFakeClock('2026-07-01T10:00:00.000Z');
    const storage = new SqliteStorage({ path: ':memory:' });
    await storage.init();
    const hasher = new HashingService(TEST_SECRET);
    const observer = new DatabaseLookupObserver({
      storage,
      hasher,
      retentionDays: 30,
      clock: fake.clock,
    });
    const historyService = new HistoryService({ storage, clock: fake.clock });
    return { fake, storage, hasher, observer, historyService };
  }

  it('persists only keyed hashes and masked numbers for history', async () => {
    const { storage, hasher, observer, historyService, fake } = await setup();
    try {
      await observer.onLookup({
        phoneE164: '+919876543210',
        status: 'found',
        provider: 'acme-records',
        simulated: false,
        confidence: 0.9,
        principalId: 'user:42',
        batchId: 'batch-9',
        requestId: 'req-9',
        source: 'api',
      });
      await observer.onLookup({
        phoneE164: '+14155552671',
        status: 'error',
        provider: 'acme-records',
        simulated: false,
        confidence: null,
        principalId: 'apiKey:other',
        batchId: null,
        requestId: 'req-10',
        source: 'api',
      });

      const page = await historyService.list('user:42', { limit: 10, offset: 0 });
      expect(page.total).toBe(1);
      expect(page.items[0]).toMatchObject({
        numberMasked: '+91******3210',
        status: 'found',
        provider: 'acme-records',
        confidence: { score: 0.9, level: 'high' },
        batchId: 'batch-9',
        lookedUpAt: '2026-07-01T10:00:00.000Z',
        expiresAt: '2026-07-31T10:00:00.000Z',
      });

      const raw = await storage.listLookupHistory({
        principalId: 'user:42',
        limit: 10,
        offset: 0,
        now: fake.clock().toISOString(),
      });
      expect(raw.items[0]?.numberHash).toBe(hasher.hash('+919876543210'));
      expect(JSON.stringify(raw)).not.toContain('9876543210');
      expect(JSON.stringify(raw)).not.toContain('Caller');

      const other = await historyService.list('apiKey:other', { limit: 10, offset: 0 });
      expect(other.items[0]).toMatchObject({ numberMasked: '+14*****2671', status: 'error', confidence: null });
    } finally {
      await storage.close();
    }
  });

  it('enforces daily quotas with reset information', async () => {
    const fake = createFakeClock('2026-07-01T23:00:00.000Z');
    const storage = new SqliteStorage({ path: ':memory:' });
    await storage.init();
    try {
      const quota = new QuotaService({ storage, dailyLimit: 3, clock: fake.clock });
      const first = await quota.consume('user:1', 2);
      expect(first).toEqual({
        limit: 3,
        used: 2,
        remaining: 1,
        resetAt: '2026-07-02T00:00:00.000Z',
      });

      try {
        await quota.consume('user:1', 2);
        throw new Error('Expected quota failure.');
      } catch (error) {
        expect(error).toMatchObject({
          code: 'DAILY_QUOTA_EXCEEDED',
          statusCode: 429,
          retryAfterSeconds: 3600,
          details: { limit: 3, used: 2, requested: 2, resetAt: '2026-07-02T00:00:00.000Z' },
        });
      }

      await expect(quota.consume('user:1', 0)).rejects.toBeInstanceOf(ValidationError);
      await expect(quota.consume('user:1', 1.5)).rejects.toBeInstanceOf(ValidationError);

      // A different principal is unaffected, and the next UTC day resets the window.
      expect(await quota.consume('user:2', 1)).toMatchObject({ used: 1, remaining: 2 });
      fake.advance(2 * 3_600_000);
      expect(await quota.consume('user:1', 3)).toMatchObject({ used: 3, remaining: 0 });
    } finally {
      await storage.close();
    }
    expect(() => new QuotaService({ storage, dailyLimit: 0 })).toThrow();
  });

  it('runs retention cleanup for sessions, history, and audit events', async () => {
    const fake = createFakeClock('2026-07-01T00:00:00.000Z');
    const storage = new SqliteStorage({ path: ':memory:' });
    await storage.init();
    try {
      const user = await storage.upsertUserByIdentifier({
        identifierHash: 'u1',
        identifierMasked: 'u***@example.test',
        role: 'user',
        now: '2026-06-01T00:00:00.000Z',
      });
      await storage.createSession({
        tokenHash: 'expired-session',
        userId: user.id,
        createdAt: '2026-06-01T00:00:00.000Z',
        expiresAt: '2026-06-01T01:00:00.000Z',
      });
      await storage.insertLookupHistory({
        numberHash: 'h',
        numberMasked: '+1********71',
        status: 'found',
        provider: 'acme',
        confidence: 0.9,
        principalId: 'user:1',
        batchId: null,
        requestId: null,
        createdAt: '2026-05-01T00:00:00.000Z',
        expiresAt: '2026-06-01T00:00:00.000Z',
      });
      await storage.insertLookupHistory({
        numberHash: 'h2',
        numberMasked: '+1********72',
        status: 'found',
        provider: 'acme',
        confidence: 0.9,
        principalId: 'user:1',
        batchId: null,
        requestId: null,
        createdAt: '2026-06-20T00:00:00.000Z',
        expiresAt: '2026-07-20T00:00:00.000Z',
      });
      await storage.insertAuditEvent({
        eventType: 'old.event',
        principalId: null,
        requestId: null,
        detail: {},
        createdAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2026-02-01T00:00:00.000Z',
      });

      const result = await runRetentionCleanup(storage, fake.clock);
      expect(result).toEqual({ sessions: 1, lookupHistory: 1, auditEvents: 1, rateLimitBuckets: 0 });
      expect(await runRetentionCleanup(storage, fake.clock)).toEqual({
        sessions: 0,
        lookupHistory: 0,
        auditEvents: 0,
        rateLimitBuckets: 0,
      });
    } finally {
      await storage.close();
    }
  });
});
