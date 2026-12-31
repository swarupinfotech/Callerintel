import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { loadConfig } from '../src/config';
import { createRuntime } from '../src/runtime';
import { createDataProviderFromConfig } from '../src/providers/factory';
import {
  TWILIO_CALLER_NAME_CONFIDENCE,
  TWILIO_DEFAULT_BASE_URL,
  TWILIO_LOOKUP_DOCS_URL,
  TwilioLookupProvider,
} from '../src/providers/twilio.provider';
import {
  AUTHORIZED_PROVIDER_DISCLAIMER,
  ProviderRequestRejectedError,
  ProviderResponseError,
  ProviderUnavailableError,
} from '../src/index';
import { silentLogger } from '../src/utils/logger';
import { baseEnv, TEST_SECRET } from './helpers';

interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
}

type Handler = (request: RecordedRequest, response: ServerResponse) => void;

async function startTwilioStub(initialHandler: Handler): Promise<{
  url: string;
  requests: RecordedRequest[];
  setHandler(handler: Handler): void;
  close(): Promise<void>;
}> {
  let handler = initialHandler;
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const recorded: RecordedRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
      };
      requests.push(recorded);
      handler(recorded, res);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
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

function sendJson(
  response: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  response.end(JSON.stringify(payload));
}

const API_KEY_SID = `SK${'a1b2c3d4e5f60718293a4b5c6d7e8f90'}`;
const API_KEY_SECRET = 'twilio-unit-test-secret-0123456789';
const E164 = '+14159929960';
const EXPECTED_BASIC = `Basic ${Buffer.from(`${API_KEY_SID}:${API_KEY_SECRET}`).toString('base64')}`;

function callerNamePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    calling_country_code: '1',
    country_code: 'US',
    phone_number: E164,
    national_format: '(415) 992-9960',
    valid: true,
    validation_errors: [],
    caller_name: {
      caller_name: 'Example Person',
      caller_type: 'CONSUMER',
      error_code: null,
    },
    ...overrides,
  };
}

function createProvider(
  overrides: Partial<ConstructorParameters<typeof TwilioLookupProvider>[0]> = {},
): TwilioLookupProvider {
  return new TwilioLookupProvider({
    name: 'twilio',
    apiKeySid: API_KEY_SID,
    apiKeySecret: API_KEY_SECRET,
    timeoutMs: 2_000,
    maxRetries: 2,
    retryBaseDelayMs: 0,
    retryMaxDelayMs: 0,
    rateLimitPerMinute: 1_000,
    sleep: async () => undefined,
    random: () => 0,
    ...overrides,
  });
}

describe('TwilioLookupProvider', () => {
  let stub: Awaited<ReturnType<typeof startTwilioStub>>;

  beforeEach(async () => {
    stub = await startTwilioStub((_request, response) => sendJson(response, 200, callerNamePayload()));
  });

  afterEach(async () => {
    await stub.close();
  });

  it('builds the documented Caller Name URL and encodes the E.164 path value', async () => {
    const provider = createProvider({ baseUrl: `${stub.url}/` });
    expect(provider.name).toBe('twilio');
    expect(provider.simulated).toBe(false);
    expect(provider.lookupUrl(E164)).toBe(`${stub.url}/v2/PhoneNumbers/%2B14159929960?Fields=caller_name`);

    const result = await provider.lookup(E164, { requestId: 'req-twilio-1' });
    expect(result).toMatchObject({
      found: true,
      caller: { name: 'Example Person', country: 'US' },
      confidence: TWILIO_CALLER_NAME_CONFIDENCE,
    });

    expect(stub.requests).toHaveLength(1);
    const request = stub.requests[0];
    expect(request?.method).toBe('GET');
    expect(request?.url).toBe('/v2/PhoneNumbers/%2B14159929960?Fields=caller_name');
    expect(request?.headers.authorization).toBe(EXPECTED_BASIC);
    expect(request?.headers.accept).toContain('application/json');
    expect(request?.headers['user-agent']).toMatch(/^caller-intel\//);
  });

  it('maps a BUSINESS caller to a business name with honest attribution', async () => {
    stub.setHandler((_request, response) =>
      sendJson(
        response,
        200,
        callerNamePayload({
          caller_name: {
            caller_name: 'Acme Plumbing LLC',
            caller_type: 'BUSINESS',
            error_code: null,
          },
        }),
      ),
    );
    const provider = createProvider({ baseUrl: stub.url });
    const result = await provider.lookup(E164, { requestId: 'req-twilio-2' });
    expect(result).toEqual({
      found: true,
      caller: { business: { name: 'Acme Plumbing LLC' }, country: 'US' },
      confidence: 0.75,
      attribution: {
        source: 'Twilio Lookup v2 (Caller Name)',
        attribution: expect.stringContaining('CNAM'),
        url: TWILIO_LOOKUP_DOCS_URL,
      },
    });
  });

  it.each([
    ['invalid number', callerNamePayload({ valid: false })],
    ['null caller_name object', callerNamePayload({ caller_name: null })],
    [
      'null caller name',
      callerNamePayload({
        caller_name: { caller_name: null, caller_type: null, error_code: null },
      }),
    ],
    [
      'caller name error code',
      callerNamePayload({
        caller_name: { caller_name: 'Must Not Be Used', caller_type: 'CONSUMER', error_code: 12345 },
      }),
    ],
    [
      'blank caller name',
      callerNamePayload({
        caller_name: { caller_name: '   ', caller_type: 'CONSUMER', error_code: null },
      }),
    ],
  ])('returns found=false without inventing a name for %s', async (_label, payload) => {
    stub.setHandler((_request, response) => sendJson(response, 200, payload));
    const provider = createProvider({ baseUrl: stub.url });
    const result = await provider.lookup(E164, { requestId: 'req-twilio-3' });
    expect(result).toEqual({
      found: false,
      attribution: {
        source: 'Twilio Lookup v2 (Caller Name)',
        attribution: expect.stringContaining('CNAM'),
        url: TWILIO_LOOKUP_DOCS_URL,
      },
    });
    expect(JSON.stringify(result)).not.toContain('Must Not Be Used');
  });

  it('reports rejected credentials as a non-retryable provider auth failure without leaking secrets', async () => {
    stub.setHandler((_request, response) => sendJson(response, 401, { code: 20003, message: 'Authenticate' }));
    const provider = createProvider({ baseUrl: stub.url, maxRetries: 3 });
    const error = await provider.lookup(E164, { requestId: 'req-twilio-4' }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error).toMatchObject({
      code: 'PROVIDER_AUTH_FAILED',
      retryable: false,
      statusCode: 503,
    });
    expect(stub.requests).toHaveLength(1);
    const text = `${(error as Error).message} ${JSON.stringify(error)}`;
    expect(text).not.toContain(API_KEY_SECRET);
    expect(text).not.toContain(API_KEY_SID);
    expect(text).not.toContain(EXPECTED_BASIC);
  });

  it('surfaces 4xx lookup rejections as provider request errors without retrying', async () => {
    stub.setHandler((_request, response) => sendJson(response, 404, { code: 20404, message: 'Not found' }));
    const provider = createProvider({ baseUrl: stub.url, maxRetries: 2 });
    await expect(provider.lookup(E164, { requestId: 'req-twilio-5' })).rejects.toBeInstanceOf(
      ProviderRequestRejectedError,
    );
    expect(stub.requests).toHaveLength(1);
  });

  it('retries 429 responses honoring Retry-After and then succeeds', async () => {
    let calls = 0;
    stub.setHandler((_request, response) => {
      calls += 1;
      if (calls === 1) {
        sendJson(response, 429, { code: 20429 }, { 'Retry-After': '1' });
        return;
      }
      sendJson(response, 200, callerNamePayload());
    });
    const provider = createProvider({ baseUrl: stub.url, maxRetries: 1 });
    const result = await provider.lookup(E164, { requestId: 'req-twilio-6' });
    expect(result.found).toBe(true);
    expect(stub.requests).toHaveLength(2);
  });

  it('retries 5xx failures up to the configured limit', async () => {
    stub.setHandler((_request, response) => sendJson(response, 503, { message: 'Unavailable' }));
    const provider = createProvider({ baseUrl: stub.url, maxRetries: 1 });
    await expect(provider.lookup(E164, { requestId: 'req-twilio-7' })).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      retryable: true,
    });
    expect(stub.requests).toHaveLength(2);
  });

  it('rejects unexpected response shapes as provider response errors', async () => {
    stub.setHandler((_request, response) => sendJson(response, 200, { valid: 'yes', caller_name: 'nope' }));
    const provider = createProvider({ baseUrl: stub.url });
    await expect(provider.lookup(E164, { requestId: 'req-twilio-8' })).rejects.toBeInstanceOf(
      ProviderResponseError,
    );
  });

  it('validates constructor inputs and never echoes credentials in errors', () => {
    expect(() => createProvider({ apiKeySid: 'not-a-sid' })).toThrow(/TWILIO_API_KEY_SID|API key SID/);
    expect(() => createProvider({ apiKeySecret: '' })).toThrow(/API key secret/);
    expect(() => createProvider({ baseUrl: 'ftp://lookups.example.test' })).toThrow(/http or https/);
    expect(() => createProvider({ baseUrl: 'https://user:pass@lookups.example.test' })).toThrow(
      /embedded credentials/,
    );
    try {
      createProvider({ apiKeySid: 'bad', apiKeySecret: API_KEY_SECRET });
      throw new Error('Expected validation to fail.');
    } catch (error) {
      expect((error as Error).message).not.toContain(API_KEY_SECRET);
    }
  });
});

describe('Twilio configuration and runtime integration', () => {
  const twilioEnv = (overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
    NODE_ENV: 'test',
    HASH_SECRET: TEST_SECRET,
    PROVIDER: 'twilio',
    TWILIO_API_KEY_SID: API_KEY_SID,
    TWILIO_API_KEY_SECRET: API_KEY_SECRET,
    AUTH_PROVIDER: 'development',
    SQLITE_PATH: ':memory:',
    LOG_LEVEL: 'silent',
    ...overrides,
  });

  const productionTwilioEnv = (overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
    NODE_ENV: 'production',
    HASH_SECRET: 'k7Qm2Zx9Lp4Vt8Rw3Ny6Hc1Jf5Bd0Gs7Ua2Ke9Pi4Mo6Tx1Qw8Er3',
    PROVIDER: 'twilio',
    TWILIO_API_KEY_SID: API_KEY_SID,
    TWILIO_API_KEY_SECRET: 'Tw9lioProdSecretKey_0123456789abcdef',
    AUTH_PROVIDER: 'http',
    AUTH_PROVIDER_BASE_URL: 'https://auth.example.test',
    AUTH_PROVIDER_API_KEY: 'auth-provider-key-123',
    CALLERINTEL_API_KEYS: `ci-key:${'a'.repeat(32)}:search|bulk|history`,
    ...overrides,
  });

  it('loads PROVIDER=twilio with documented defaults and factory wiring', () => {
    const config = loadConfig(twilioEnv());
    expect(config.provider).toMatchObject({
      name: 'twilio',
      type: 'twilio',
      baseUrl: TWILIO_DEFAULT_BASE_URL,
      apiKeySid: API_KEY_SID,
      apiKeySecret: API_KEY_SECRET,
    });
    expect(config.provider.authScheme).toBe('Bearer');
    const provider = createDataProviderFromConfig(config.provider);
    expect(provider).toBeInstanceOf(TwilioLookupProvider);
    expect(provider.name).toBe('twilio');
    expect(provider.simulated).toBe(false);
  });

  it('accepts a complete production Twilio configuration and rejects unsafe variants', () => {
    const config = loadConfig(productionTwilioEnv());
    expect(config.provider.type).toBe('twilio');
    expect(config.authProvider.mode).toBe('http');

    expect(() =>
      loadConfig(twilioEnv({ TWILIO_API_KEY_SID: undefined, TWILIO_API_KEY_SECRET: undefined })),
    ).toThrow(/TWILIO_API_KEY_SID is required.*TWILIO_API_KEY_SECRET is required/);
    expect(() => loadConfig(twilioEnv({ TWILIO_API_KEY_SID: 'SK123' }))).toThrow(/TWILIO_API_KEY_SID/);
    expect(() => loadConfig(twilioEnv({ TWILIO_API_KEY_SECRET: 'too-short' }))).toThrow(
      /at least 16 characters/,
    );
    expect(() => loadConfig(twilioEnv({ TWILIO_API_KEY_SECRET: 'has whitespace in secret 123456' }))).toThrow(
      /no whitespace/,
    );
    expect(() =>
      loadConfig(productionTwilioEnv({ TWILIO_API_KEY_SECRET: 'change-me-placeholder-secret-0123456789' })),
    ).toThrow(/placeholder/);
    expect(() =>
      loadConfig(productionTwilioEnv({ TWILIO_LOOKUP_BASE_URL: 'http://lookups.twilio.com' })),
    ).toThrow(/TWILIO_LOOKUP_BASE_URL must use https in production/);
    const custom = loadConfig(twilioEnv({ TWILIO_LOOKUP_BASE_URL: 'https://proxy.example.test/lookup' }));
    expect(custom.provider.baseUrl).toBe('https://proxy.example.test/lookup');
  });

  it('wires Twilio through the runtime, SDK, and passive provider health', async () => {
    const stub = await startTwilioStub((_request, response) => sendJson(response, 200, callerNamePayload()));
    let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
    try {
      const config = loadConfig(
        twilioEnv({
          TWILIO_LOOKUP_BASE_URL: stub.url,
          PROVIDER_MAX_RETRIES: '0',
        }),
      );
      runtime = await createRuntime(config, { logger: silentLogger() });
      expect(runtime.client.providerSimulated).toBe(false);
      expect(runtime.providerHealth.snapshot()).toMatchObject({
        status: 'configured',
        health: { state: 'unobserved', totalSuccesses: 0, totalFailures: 0 },
      });

      const result = await runtime.client.search({ number: E164 });
      expect(result).toMatchObject({
        status: 'found',
        caller: { kind: 'personal', displayName: 'Example Person', name: 'Example Person' },
        confidence: { score: 0.75, level: 'medium' },
        disclaimer: AUTHORIZED_PROVIDER_DISCLAIMER,
        provider: {
          name: 'twilio',
          simulated: false,
          source: 'Twilio Lookup v2 (Caller Name)',
          url: TWILIO_LOOKUP_DOCS_URL,
        },
      });
      expect(runtime.providerHealth.snapshot()).toMatchObject({
        status: 'configured',
        health: {
          state: 'healthy',
          totalSuccesses: 1,
          totalFailures: 0,
          consecutiveFailures: 0,
          lastErrorCode: null,
        },
      });

      stub.setHandler((_request, response) => sendJson(response, 500, { message: 'outage' }));
      await expect(runtime.client.search({ number: E164 })).rejects.toMatchObject({
        code: 'PROVIDER_UNAVAILABLE',
      });
      const degraded = runtime.providerHealth.snapshot();
      expect(degraded).toMatchObject({
        status: 'degraded',
        health: {
          state: 'degraded',
          totalSuccesses: 1,
          totalFailures: 1,
          consecutiveFailures: 1,
          lastErrorCode: 'PROVIDER_UNAVAILABLE',
        },
      });
      expect(JSON.stringify(degraded)).not.toContain(API_KEY_SECRET);
      expect(JSON.stringify(degraded)).not.toContain('+14159929960');
    } finally {
      await runtime?.close();
      await stub.close();
    }
  });
});
