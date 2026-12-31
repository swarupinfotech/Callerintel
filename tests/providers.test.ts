import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { HttpDataProvider } from '../src/providers/http.provider';
import { HttpOtpAuthProvider } from '../src/auth/http-otp.provider';
import {
  AuthProviderResponseError,
  AuthProviderUnavailableError,
  ConfigurationError,
  ProviderRequestRejectedError,
  ProviderResponseError,
  ProviderUnavailableError,
} from '../src/utils/errors';

interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: any;
}

type Handler = (request: RecordedRequest, response: ServerResponse) => void;

async function startHttpServer(initialHandler: Handler): Promise<{
  url: string;
  requests: RecordedRequest[];
  setHandler(handler: Handler): void;
  close(): Promise<void>;
}> {
  let handler = initialHandler;
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: unknown;
      if (raw.length > 0) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
      const recorded: RecordedRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body,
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

function sendJson(response: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  response.end(JSON.stringify(payload));
}

const FOUND_PAYLOAD = {
  found: true,
  caller: { name: 'Authorized Example', country: 'US' },
  confidence: 0.95,
  dataTimestamp: '2026-01-02T03:04:05Z',
  attribution: { source: 'Partner Records', attribution: 'Licensed data.' },
};

describe('HttpDataProvider', () => {
  let server: Awaited<ReturnType<typeof startHttpServer>>;

  beforeEach(async () => {
    server = await startHttpServer((_request, response) => sendJson(response, 200, FOUND_PAYLOAD));
  });

  afterEach(async () => {
    await server.close();
  });

  function createProvider(overrides: Partial<ConstructorParameters<typeof HttpDataProvider>[0]> = {}): HttpDataProvider {
    return new HttpDataProvider({
      name: 'acme-records',
      baseUrl: server.url,
      apiKey: 'provider-secret-key',
      maxRetries: 2,
      retryBaseDelayMs: 10,
      retryMaxDelayMs: 5_000,
      rateLimitPerMinute: 1_000,
      timeoutMs: 2_000,
      sleep: async () => undefined,
      random: () => 0,
      ...overrides,
    });
  }

  it('calls POST {baseUrl}/lookup with the E.164 payload, auth header, and request ID', async () => {
    server.setHandler((_request, response) => sendJson(response, 200, FOUND_PAYLOAD));
    const provider = createProvider({ baseUrl: `${server.url}/partner` });
    const result = await provider.lookup('+14155552671', { requestId: 'req-abc-123' });

    expect(result).toEqual(FOUND_PAYLOAD);
    expect(provider.endpoint).toBe(`${server.url}/partner/lookup`);
    expect(provider.simulated).toBe(false);
    expect(server.requests).toHaveLength(1);
    const request = server.requests[0] as RecordedRequest;
    expect(request.method).toBe('POST');
    expect(request.url).toBe('/partner/lookup');
    expect(request.body).toEqual({ phoneNumber: '+14155552671' });
    expect(request.headers.authorization).toBe('Bearer provider-secret-key');
    expect(request.headers['x-request-id']).toBe('req-abc-123');
    expect(request.headers['x-attempt']).toBe('1');
    expect(request.headers['user-agent']).toMatch(/^caller-intel\//);
  });

  it('supports a custom auth header with a raw credential', async () => {
    server.setHandler((_request, response) => sendJson(response, 200, { found: false }));
    const provider = createProvider({ authHeader: 'X-Provider-Key', authScheme: '' });
    await expect(provider.lookup('+14155552671', { requestId: 'req-raw-key' })).resolves.toEqual({ found: false });
    expect(server.requests[0]?.headers['x-provider-key']).toBe('provider-secret-key');
    expect(server.requests[0]?.headers.authorization).toBeUndefined();
  });

  it('maps 404 to a not-found result without retrying', async () => {
    server.setHandler((_request, response) => sendJson(response, 404, { message: 'no record' }));
    const sleep = jest.fn(async () => undefined);
    const provider = createProvider({ sleep });
    await expect(provider.lookup('+14155552671', { requestId: 'req-404' })).resolves.toEqual({ found: false });
    expect(server.requests).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('retries 5xx responses and succeeds on a later attempt', async () => {
    server.setHandler((request, response) => {
      if (server.requests.length === 1) {
        sendJson(response, 503, { error: 'temporarily unavailable' });
        return;
      }
      sendJson(response, 200, FOUND_PAYLOAD);
    });
    const sleeps: number[] = [];
    const provider = createProvider({
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    await expect(provider.lookup('+14155552671', { requestId: 'req-retry' })).resolves.toEqual(FOUND_PAYLOAD);
    expect(server.requests.map((request) => request.headers['x-attempt'])).toEqual(['1', '2']);
    expect(sleeps).toEqual([5]);
  });

  it('honors Retry-After on 429 up to the configured maximum delay', async () => {
    server.setHandler((_request, response) => {
      if (server.requests.length === 1) {
        sendJson(response, 429, { error: 'slow down' }, { 'Retry-After': '2' });
        return;
      }
      sendJson(response, 200, FOUND_PAYLOAD);
    });
    const sleeps: number[] = [];
    const provider = createProvider({
      retryMaxDelayMs: 5_000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    await expect(provider.lookup('+14155552671', { requestId: 'req-429' })).resolves.toEqual(FOUND_PAYLOAD);
    expect(sleeps).toEqual([2_000]);
    expect(server.requests).toHaveLength(2);
  });

  it('reports rate limiting after exhausting retries', async () => {
    server.setHandler((_request, response) => sendJson(response, 429, {}));
    const provider = createProvider({ maxRetries: 1, retryMaxDelayMs: 100 });
    await expect(provider.lookup('+14155552671', { requestId: 'req-429-fail' })).rejects.toMatchObject({
      name: 'ProviderUnavailableError',
      code: 'PROVIDER_RATE_LIMITED',
      retryable: true,
    });
    expect(server.requests).toHaveLength(2);
  });

  it('retries 5xx and 408 responses until exhausted, then reports unavailability', async () => {
    server.setHandler((_request, response) => sendJson(response, 500, { detail: 'internal stack trace' }));
    const provider = createProvider({ maxRetries: 1 });
    try {
      await provider.lookup('+14155552671', { requestId: 'req-500' });
      throw new Error('Expected lookup to fail.');
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderUnavailableError);
      expect(error).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', retryable: true, provider: 'acme-records' });
      expect((error as Error).message).not.toContain('stack trace');
    }
    expect(server.requests).toHaveLength(2);

    server.requests.length = 0;
    server.setHandler((_request, response) => sendJson(response, 408, {}));
    await expect(provider.lookup('+14155552671', { requestId: 'req-408' })).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      retryable: true,
    });
    expect(server.requests).toHaveLength(2);
  });

  it('does not retry credential failures (401/403)', async () => {
    server.setHandler((_request, response) => sendJson(response, 401, { hint: 'bad key' }));
    const sleep = jest.fn(async () => undefined);
    const provider = createProvider({ sleep });
    await expect(provider.lookup('+14155552671', { requestId: 'req-401' })).rejects.toMatchObject({
      name: 'ProviderUnavailableError',
      code: 'PROVIDER_AUTH_FAILED',
      retryable: false,
      statusCode: 503,
    });
    expect(server.requests).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('maps other 4xx responses to PROVIDER_REQUEST_REJECTED without retrying', async () => {
    server.setHandler((_request, response) => sendJson(response, 422, { reason: 'bad payload' }));
    const provider = createProvider();
    await expect(provider.lookup('+14155552671', { requestId: 'req-422' })).rejects.toBeInstanceOf(
      ProviderRequestRejectedError,
    );
    expect(server.requests).toHaveLength(1);
  });

  it('rejects redirects instead of following them', async () => {
    server.setHandler((_request, response) => {
      response.writeHead(302, { Location: 'http://127.0.0.1:1/elsewhere' });
      response.end();
    });
    const provider = createProvider();
    await expect(provider.lookup('+14155552671', { requestId: 'req-302' })).rejects.toMatchObject({
      code: 'PROVIDER_BAD_RESPONSE',
      statusCode: 502,
    });
    expect(server.requests).toHaveLength(1);
  });

  it('never retries or passes through malformed 2xx payloads', async () => {
    server.setHandler((_request, response) => sendJson(response, 200, { found: true, caller: { name: 'x' } }));
    const provider = createProvider();
    await expect(provider.lookup('+14155552671', { requestId: 'req-bad' })).rejects.toBeInstanceOf(
      ProviderResponseError,
    );
    expect(server.requests).toHaveLength(1);
  });

  it('retries network failures and reports unavailability', async () => {
    const closed = await startHttpServer((_request, response) => sendJson(response, 200, {}));
    const deadUrl = closed.url;
    await closed.close();

    const provider = createProvider({ baseUrl: deadUrl, maxRetries: 1, timeoutMs: 500 });
    await expect(provider.lookup('+14155552671', { requestId: 'req-net' })).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      retryable: true,
    });
  });

  it('times out slow providers and reports the timeout clearly', async () => {
    server.setHandler((_request, response) => {
      setTimeout(() => sendJson(response, 200, FOUND_PAYLOAD), 300);
    });
    const provider = createProvider({ timeoutMs: 40, maxRetries: 0 });
    await expect(provider.lookup('+14155552671', { requestId: 'req-timeout' })).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      retryable: true,
      message: 'Caller data provider timed out.',
    });
  });

  it('cancels in-flight requests when the abort signal fires', async () => {
    server.setHandler((_request, response) => {
      setTimeout(() => sendJson(response, 200, FOUND_PAYLOAD), 300);
    });
    const controller = new AbortController();
    const provider = createProvider({ timeoutMs: 2_000, maxRetries: 2 });
    const pending = provider.lookup('+14155552671', { requestId: 'req-cancel', signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    await expect(pending).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      retryable: false,
      message: 'Caller data provider request was cancelled.',
    });
    expect(server.requests.length).toBeLessThanOrEqual(1);
  });

  it('validates provider adapter configuration', () => {
    expect(() => createProvider({ name: 'Bad Name' })).toThrow(ConfigurationError);
    expect(() => createProvider({ apiKey: '  ' })).toThrow(ConfigurationError);
    expect(() => createProvider({ baseUrl: 'not a url' })).toThrow(ConfigurationError);
    expect(() => createProvider({ baseUrl: 'ftp://example.test' })).toThrow(ConfigurationError);
    expect(() => createProvider({ baseUrl: 'https://user:pass@example.test' })).toThrow(ConfigurationError);
    expect(() => createProvider({ baseUrl: 'https://example.test?x=1' })).toThrow(ConfigurationError);
    expect(() => createProvider({ authHeader: 'Bad Header!' })).toThrow(ConfigurationError);
    expect(() => createProvider({ authHeader: 'Host' })).toThrow(ConfigurationError);
    expect(() => createProvider({ authScheme: 'bad scheme' })).toThrow(ConfigurationError);
    expect(() => createProvider({ timeoutMs: 1 })).toThrow(ConfigurationError);
    expect(() => createProvider({ maxRetries: 99 })).toThrow(ConfigurationError);
    expect(() => createProvider({ retryBaseDelayMs: 500, retryMaxDelayMs: 100 })).toThrow(ConfigurationError);
    expect(() => createProvider({ rateLimitPerMinute: 0 })).toThrow(ConfigurationError);
  });
});

describe('HttpOtpAuthProvider', () => {
  let server: Awaited<ReturnType<typeof startHttpServer>>;

  beforeEach(async () => {
    server = await startHttpServer((_request, response) =>
      sendJson(response, 200, { challengeId: 'challenge-123', expiresAt: '2026-01-01T00:05:00Z' }),
    );
  });

  afterEach(async () => {
    await server.close();
  });

  function createProvider(overrides: Partial<ConstructorParameters<typeof HttpOtpAuthProvider>[0]> = {}): HttpOtpAuthProvider {
    return new HttpOtpAuthProvider({
      baseUrl: server.url,
      apiKey: 'auth-provider-key',
      timeoutMs: 2_000,
      ...overrides,
    });
  }

  it('sends OTPs with the documented wire payload and returns the normalized challenge', async () => {
    server.setHandler((_request, response) =>
      sendJson(response, 200, { challengeId: 'challenge-abc', expiresAt: '2026-01-01T05:30:00+05:30' }),
    );
    const provider = createProvider();
    const result = await provider.sendOtp({ destination: 'user@example.test', channel: 'email' });
    expect(result).toEqual({ challengeId: 'challenge-abc', expiresAt: '2026-01-01T00:00:00.000Z' });
    expect(provider.kind).toBe('http');
    expect(server.requests[0]).toMatchObject({
      method: 'POST',
      url: '/otp/send',
      body: { channel: 'email', destination: 'user@example.test', purpose: 'login' },
    });
    expect(server.requests[0]?.headers.authorization).toBe('Bearer auth-provider-key');
    expect(result).not.toHaveProperty('developmentCode');
  });

  it('verifies OTPs and treats 404/410 as a failed verification', async () => {
    server.setHandler((_request, response) => sendJson(response, 200, { verified: true }));
    const provider = createProvider();
    await expect(
      provider.verifyOtp({ destination: '+919876543210', challengeId: 'challenge-123', code: '123456' }),
    ).resolves.toEqual({ verified: true });
    expect(server.requests[0]).toMatchObject({
      method: 'POST',
      url: '/otp/verify',
      body: { challengeId: 'challenge-123', destination: '+919876543210', code: '123456', purpose: 'login' },
    });

    server.setHandler((_request, response) => sendJson(response, 200, { verified: false }));
    await expect(
      provider.verifyOtp({ destination: '+919876543210', challengeId: 'challenge-123', code: '000000' }),
    ).resolves.toEqual({ verified: false });

    for (const status of [404, 410]) {
      server.setHandler((_request, response) => sendJson(response, status, {}));
      await expect(
        provider.verifyOtp({ destination: '+919876543210', challengeId: 'missing', code: '123456' }),
      ).resolves.toEqual({ verified: false });
    }
  });

  it('supports custom paths, headers, and raw credentials', async () => {
    server.setHandler((_request, response) => sendJson(response, 200, { challengeId: 'c-1' }));
    const provider = createProvider({
      baseUrl: `${server.url}/v2`,
      sendPath: '/auth/start',
      verifyPath: '/auth/check',
      authHeader: 'X-Auth-Key',
      apiKey: 'raw-auth-key',
    });
    const result = await provider.sendOtp({ destination: '+919876543210', channel: 'sms' });
    expect(result).toEqual({ challengeId: 'c-1' });
    expect(server.requests[0]?.url).toBe('/v2/auth/start');
    expect(server.requests[0]?.headers['x-auth-key']).toBe('raw-auth-key');

    server.setHandler((_request, response) => sendJson(response, 200, { verified: true }));
    await provider.verifyOtp({ destination: '+919876543210', challengeId: 'c-1', code: '123456' });
    expect(server.requests[1]?.url).toBe('/v2/auth/check');
  });

  it('reports credential failures and service unavailability clearly', async () => {
    const provider = createProvider();

    server.setHandler((_request, response) => sendJson(response, 403, {}));
    await expect(provider.sendOtp({ destination: '+919876543210', channel: 'sms' })).rejects.toMatchObject({
      name: 'AuthProviderUnavailableError',
      code: 'AUTH_PROVIDER_AUTH_FAILED',
      statusCode: 503,
    });

    server.setHandler((_request, response) => sendJson(response, 429, {}, { 'Retry-After': '3' }));
    try {
      await provider.sendOtp({ destination: '+919876543210', channel: 'sms' });
      throw new Error('Expected sendOtp to fail.');
    } catch (error) {
      expect(error).toBeInstanceOf(AuthProviderUnavailableError);
      expect(error).toMatchObject({
        code: 'AUTH_PROVIDER_RATE_LIMITED',
        statusCode: 503,
        retryAfterSeconds: 3,
      });
    }

    server.setHandler((_request, response) => sendJson(response, 503, {}));
    await expect(
      provider.verifyOtp({ destination: '+919876543210', challengeId: 'c-1', code: '123456' }),
    ).rejects.toMatchObject({ code: 'AUTH_PROVIDER_UNAVAILABLE', statusCode: 503 });
  });

  it('rejects malformed responses, redirects, and unexpected statuses', async () => {
    const provider = createProvider();
    for (const payload of [{}, { challengeId: '' }, { challengeId: 'bad id with spaces' }, { challengeId: 'c-1', expiresAt: 'tomorrow' }]) {
      server.setHandler((_request, response) => sendJson(response, 200, payload));
      await expect(provider.sendOtp({ destination: '+919876543210', channel: 'sms' })).rejects.toBeInstanceOf(
        AuthProviderResponseError,
      );
    }

    server.setHandler((_request, response) => sendJson(response, 200, { verified: 'yes' }));
    await expect(
      provider.verifyOtp({ destination: '+919876543210', challengeId: 'c-1', code: '123456' }),
    ).rejects.toBeInstanceOf(AuthProviderResponseError);

    server.setHandler((_request, response) => {
      response.writeHead(302, { Location: 'http://127.0.0.1:1/' });
      response.end();
    });
    await expect(provider.sendOtp({ destination: '+919876543210', channel: 'sms' })).rejects.toMatchObject({
      code: 'AUTH_PROVIDER_BAD_RESPONSE',
    });

    server.setHandler((_request, response) => sendJson(response, 400, { error: 'bad request' }));
    await expect(provider.sendOtp({ destination: '+919876543210', channel: 'sms' })).rejects.toMatchObject({
      code: 'AUTH_PROVIDER_BAD_RESPONSE',
    });
  });

  it('reports network failures as provider unavailability', async () => {
    const closed = await startHttpServer((_request, response) => sendJson(response, 200, {}));
    const deadUrl = closed.url;
    await closed.close();
    const provider = createProvider({ baseUrl: deadUrl, timeoutMs: 500 });
    await expect(provider.sendOtp({ destination: '+919876543210', channel: 'sms' })).rejects.toBeInstanceOf(
      AuthProviderUnavailableError,
    );
  });

  it('validates construction options', () => {
    expect(() => createProvider({ apiKey: '' })).toThrow(ConfigurationError);
    expect(() => createProvider({ baseUrl: 'ftp://example.test' })).toThrow(ConfigurationError);
    expect(() => createProvider({ baseUrl: 'https://user:pass@example.test' })).toThrow(ConfigurationError);
    expect(() => createProvider({ sendPath: 'otp/send' })).toThrow(ConfigurationError);
    expect(() => createProvider({ sendPath: '/otp/../send' })).toThrow(ConfigurationError);
    expect(() => createProvider({ verifyPath: '/otp//verify' })).toThrow(ConfigurationError);
    expect(() => createProvider({ authHeader: 'Content-Type' })).toThrow(ConfigurationError);
    expect(() => createProvider({ authScheme: 'bad scheme' })).toThrow(ConfigurationError);
    expect(() => createProvider({ timeoutMs: 5 })).toThrow(ConfigurationError);
  });
});
