import request from 'supertest';
import type { Express } from 'express';
import YAML from 'yaml';
import { createApp } from '../src/api/app';
import { createRuntime, type ApplicationRuntime } from '../src/runtime';
import { loadConfig } from '../src/config';
import { createFakeClock } from '../src/utils/clock';
import { silentLogger } from '../src/utils/logger';
import { API_KEYS, baseEnv, createTestRuntime, type TestEnv } from './helpers';
import { MockProvider } from '../src/providers/mock.provider';

interface TestApp {
  app: Express;
  runtime: ApplicationRuntime;
  fake: ReturnType<typeof createFakeClock>;
  close(): Promise<void>;
}

async function createTestApp(overrides: TestEnv = {}, clockStart = '2026-08-01T10:00:00.000Z'): Promise<TestApp> {
  const fake = createFakeClock(clockStart);
  const runtime = await createTestRuntime(overrides, { clock: fake.clock });
  const app = createApp(runtime);
  return { app, runtime, fake, close: () => runtime.close() };
}

const SEARCH_BODY = { number: '+919876543210' };

async function loginViaOtp(app: Express, identifier: string): Promise<{ token: string; userId: number }> {
  const requested = await request(app).post('/api/v1/auth/login').send({ identifier });
  expect(requested.status).toBe(200);
  const verified = await request(app)
    .post('/api/v1/auth/verify-otp')
    .send({ identifier, challengeId: requested.body.data.challengeId, code: requested.body.data.developmentCode });
  expect(verified.status).toBe(200);
  return { token: verified.body.data.token, userId: verified.body.data.user.id };
}

describe('REST API', () => {
  let ctx: TestApp;

  afterEach(async () => {
    await ctx.close();
  });

  describe('health, transport, and error envelope', () => {
    beforeEach(async () => {
      ctx = await createTestApp();
    });

    it('serves health without authentication and reports configured simulated provider', async () => {
      const response = await request(ctx.app).get('/api/v1/health');
      expect(response.status).toBe(200);
      expect(response.headers['x-powered-by']).toBeUndefined();
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['x-request-id']).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
      expect(response.body).toMatchObject({
        status: 'ok',
        version: '1.0.0',
        timestamp: '2026-08-01T10:00:00.000Z',
        checks: { database: 'ok' },
        provider: { name: 'mock', simulated: true, status: 'configured' },
      });
      expect(typeof response.body.uptimeSeconds).toBe('number');
    });

    it('propagates valid request IDs and replaces unsafe ones', async () => {
      const valid = await request(ctx.app).get('/api/v1/health').set('X-Request-Id', 'client-req-12345');
      expect(valid.headers['x-request-id']).toBe('client-req-12345');
      const invalid = await request(ctx.app).get('/api/v1/health').set('X-Request-Id', 'bad id with spaces');
      expect(invalid.headers['x-request-id']).not.toBe('bad id with spaces');
      expect(invalid.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('returns JSON error envelopes for unknown endpoints and methods', async () => {
      const response = await request(ctx.app).get('/api/v1/nope');
      expect(response.status).toBe(404);
      expect(response.type).toBe('application/json');
      expect(response.body).toMatchObject({
        success: false,
        error: { code: 'NOT_FOUND' },
        meta: { requestId: expect.any(String), timestamp: expect.any(String) },
      });
      expect(response.body.meta.requestId).toBe(response.headers['x-request-id']);

      const wrongMethod = await request(ctx.app).delete('/api/v1/health');
      expect(wrongMethod.status).toBe(404);
      expect(wrongMethod.body.success).toBe(false);
    });

    it('rejects malformed JSON and wrong content types as validation errors', async () => {
      const malformed = await request(ctx.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .set('Content-Type', 'application/json')
        .send('{"number": ');
      expect(malformed.status).toBe(400);
      expect(malformed.body).toMatchObject({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Request body must be valid JSON.' },
      });

      const wrongType = await request(ctx.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .set('Content-Type', 'text/plain')
        .send('number=+919876543210');
      expect(wrongType.status).toBe(400);
      expect(wrongType.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('accepts JSON bodies with vendor JSON content types', async () => {
      const response = await request(ctx.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .set('Content-Type', 'application/vnd.api+json')
        .send(JSON.stringify(SEARCH_BODY));
      expect(response.status).toBe(200);
    });

    it('rejects oversized bodies with 413', async () => {
      const small = await createTestApp({ API_BODY_LIMIT_KB: '1' });
      try {
        const response = await request(small.app)
          .post('/api/v1/auth/login')
          .send({ identifier: 'a'.repeat(3000) });
        expect(response.status).toBe(413);
        expect(response.body).toMatchObject({ success: false, error: { code: 'PAYLOAD_TOO_LARGE' } });
      } finally {
        await small.close();
      }
    });
  });

  describe('OTP authentication and sessions', () => {
    beforeEach(async () => {
      ctx = await createTestApp();
    });

    it('logs in with the development OTP provider and returns a labeled simulated search result', async () => {
      const requested = await request(ctx.app)
        .post('/api/v1/auth/login')
        .send({ identifier: '  User@Example.TEST ' });
      expect(requested.status).toBe(200);
      expect(requested.body).toMatchObject({
        success: true,
        data: {
          channel: 'email',
          destinationMasked: 'u***@example.test',
          expiresAt: '2026-08-01T10:05:00.000Z',
          developmentCode: expect.stringMatching(/^\d{6}$/),
        },
        meta: { requestId: requested.headers['x-request-id'], timestamp: '2026-08-01T10:00:00.000Z' },
      });
      expect(requested.body.data.message).toMatch(/verification code/i);

      const badCode = await request(ctx.app).post('/api/v1/auth/verify-otp').send({
        identifier: 'user@example.test',
        challengeId: requested.body.data.challengeId,
        code: '000000',
      });
      expect(badCode.status).toBe(401);
      expect(badCode.body).toMatchObject({ success: false, error: { code: 'INVALID_OTP' } });
      expect(badCode.headers['www-authenticate']).toContain('Bearer');

      const verified = await request(ctx.app).post('/api/v1/auth/verify-otp').send({
        identifier: 'user@example.test',
        challengeId: requested.body.data.challengeId,
        code: requested.body.data.developmentCode,
      });
      expect(verified.status).toBe(200);
      expect(verified.body.data).toMatchObject({
        tokenType: 'Bearer',
        expiresAt: '2026-08-01T11:00:00.000Z',
        user: { id: 1, identifierMasked: 'u***@example.test', role: 'user' },
      });
      const token = verified.body.data.token as string;
      expect(token).toMatch(/^cis_/);

      // The OTP is single use.
      const replay = await request(ctx.app).post('/api/v1/auth/verify-otp').send({
        identifier: 'user@example.test',
        challengeId: requested.body.data.challengeId,
        code: requested.body.data.developmentCode,
      });
      expect(replay.status).toBe(401);

      const search = await request(ctx.app)
        .post('/api/v1/search')
        .set('Authorization', `Bearer ${token}`)
        .send(SEARCH_BODY);
      expect(search.status).toBe(200);
      expect(search.body.data).toMatchObject({
        status: 'found',
        phone: { e164: '+919876543210', country: 'IN' },
        caller: { kind: 'personal', displayName: 'Simulated Caller' },
        provider: { name: 'mock', simulated: true, source: 'Development mock provider' },
      });
      expect(search.body.data.disclaimer).toMatch(/simulated/i);

      const history = await request(ctx.app).get('/api/v1/history').set('Authorization', `Bearer ${token}`);
      expect(history.status).toBe(200);
      expect(history.body.data).toMatchObject({
        total: 1,
        limit: 20,
        offset: 0,
        items: [
          {
            numberMasked: '+91******3210',
            status: 'found',
            provider: 'mock',
            confidence: { score: 0.6, level: 'medium' },
            batchId: null,
            expiresAt: '2026-08-31T10:00:00.000Z',
          },
        ],
      });
      expect(JSON.stringify(history.body)).not.toContain('9876543210');
      expect(JSON.stringify(history.body)).not.toContain('Simulated Caller');
    });

    it('logs out only user sessions and invalidates the token', async () => {
      const { token } = await loginViaOtp(ctx.app, '+919876543210');

      const apiKeyLogout = await request(ctx.app)
        .post('/api/v1/auth/logout')
        .set('X-API-Key', API_KEYS.full.secret);
      expect(apiKeyLogout.status).toBe(401);
      expect(apiKeyLogout.body.error.code).toBe('SESSION_REQUIRED');

      const loggedOut = await request(ctx.app)
        .post('/api/v1/auth/logout')
        .set('Authorization', `Bearer ${token}`);
      expect(loggedOut.status).toBe(200);
      expect(loggedOut.body.data).toEqual({ message: 'Logged out successfully.' });

      const afterLogout = await request(ctx.app).get('/api/v1/history').set('Authorization', `Bearer ${token}`);
      expect(afterLogout.status).toBe(401);
      expect(afterLogout.body.error.code).toBe('INVALID_CREDENTIALS');
    });

    it('rejects invalid login payloads and identifiers', async () => {
      const missing = await request(ctx.app).post('/api/v1/auth/login').send({});
      expect(missing.status).toBe(400);
      expect(missing.body.error).toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(missing.body.error.details).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: 'identifier' })]),
      );

      const invalidIdentifier = await request(ctx.app)
        .post('/api/v1/auth/login')
        .send({ identifier: 'not-an-email-or-phone' });
      expect(invalidIdentifier.status).toBe(400);
      expect(invalidIdentifier.body.error.code).toBe('VALIDATION_ERROR');

      const extraField = await request(ctx.app)
        .post('/api/v1/auth/login')
        .send({ identifier: 'user@example.test', admin: true });
      expect(extraField.status).toBe(400);

      const badChallenge = await request(ctx.app).post('/api/v1/auth/verify-otp').send({
        identifier: 'user@example.test',
        challengeId: 'bad id!',
        code: '123456',
      });
      expect(badChallenge.status).toBe(400);
    });

    it('expires sessions according to SESSION_TTL_MINUTES', async () => {
      ctx = await createTestApp({ SESSION_TTL_MINUTES: '5' });
      const { token } = await loginViaOtp(ctx.app, 'user@example.test');
      expect((await request(ctx.app).get('/api/v1/history').set('Authorization', `Bearer ${token}`)).status).toBe(200);
      ctx.fake.advance(5 * 60_000);
      const expired = await request(ctx.app).get('/api/v1/history').set('Authorization', `Bearer ${token}`);
      expect(expired.status).toBe(401);
      expect(expired.body.error.code).toBe('INVALID_CREDENTIALS');
    });
  });

  describe('API key authentication and scopes', () => {
    beforeEach(async () => {
      ctx = await createTestApp();
    });

    it('requires credentials and returns WWW-Authenticate when missing', async () => {
      const response = await request(ctx.app).post('/api/v1/search').send(SEARCH_BODY);
      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({
        success: false,
        error: { code: 'AUTHENTICATION_REQUIRED' },
      });
      expect(response.headers['www-authenticate']).toBe('Bearer realm="callerintel"');
    });

    it.each([
      ['unknown X-API-Key', { 'X-API-Key': 'not-a-real-key-000000' }],
      ['malformed Authorization header', { Authorization: 'Basic dXNlcjpwYXNz' }],
      ['unknown Bearer token', { Authorization: 'Bearer cis_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }],
    ])('rejects invalid credentials: %s', async (_label, headers) => {
      const response = await request(ctx.app).post('/api/v1/search').set(headers).send(SEARCH_BODY);
      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ success: false, error: { code: 'INVALID_CREDENTIALS' } });
    });

    it('authenticates API keys through X-API-Key and Bearer headers', async () => {
      const viaHeader = await request(ctx.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.full.secret)
        .send(SEARCH_BODY);
      expect(viaHeader.status).toBe(200);

      const viaBearer = await request(ctx.app)
        .post('/api/v1/search')
        .set('Authorization', `Bearer ${API_KEYS.full.secret}`)
        .send(SEARCH_BODY);
      expect(viaBearer.status).toBe(200);
    });

    it('enforces scopes per endpoint', async () => {
      const searchOnlyBulk = await request(ctx.app)
        .post('/api/v1/search/bulk')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send({ numbers: ['+919876543210'] });
      expect(searchOnlyBulk.status).toBe(403);
      expect(searchOnlyBulk.body).toMatchObject({
        success: false,
        error: {
          code: 'INSUFFICIENT_SCOPE',
          details: { requiredScope: 'bulk' },
        },
      });

      const bulkOnlySearch = await request(ctx.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.bulkOnly.secret)
        .send(SEARCH_BODY);
      expect(bulkOnlySearch.status).toBe(403);
      expect(bulkOnlySearch.body.error.details).toEqual({ requiredScope: 'search' });

      const historyOnlySearch = await request(ctx.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.historyOnly.secret)
        .send(SEARCH_BODY);
      expect(historyOnlySearch.status).toBe(403);

      const searchOnlyHistory = await request(ctx.app)
        .get('/api/v1/history')
        .set('X-API-Key', API_KEYS.searchOnly.secret);
      expect(searchOnlyHistory.status).toBe(403);

      const bulkOnlyHistory = await request(ctx.app)
        .get('/api/v1/history')
        .set('X-API-Key', API_KEYS.bulkOnly.secret);
      expect(bulkOnlyHistory.status).toBe(200);
      expect(bulkOnlyHistory.body.data.total).toBe(0);
    });
  });

  describe('search, formats, validation, and bulk', () => {
    beforeEach(async () => {
      ctx = await createTestApp();
    });

    it('validates search request bodies strictly', async () => {
      const missing = await request(ctx.app).post('/api/v1/search').set('X-API-Key', API_KEYS.searchOnly.secret).send({});
      expect(missing.status).toBe(400);
      expect(missing.body).toMatchObject({ success: false, error: { code: 'VALIDATION_ERROR' } });
      expect(missing.body.error.details[0]).toMatchObject({ path: 'number' });

      const extra = await request(ctx.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send({ number: '+919876543210', includeRaw: true });
      expect(extra.status).toBe(400);

      const invalidNumber = await request(ctx.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send({ number: 'not-a-phone' });
      expect(invalidNumber.status).toBe(400);
      expect(invalidNumber.body.error.code).toBe('VALIDATION_ERROR');

      const badCountry = await request(ctx.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send({ number: '9876543210', defaultCountry: 'ZZ' });
      expect(badCountry.status).toBe(400);
    });

    it('rejects unknown or unsupported query parameters', async () => {
      const badFormat = await request(ctx.app)
        .post('/api/v1/search?format=html')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send(SEARCH_BODY);
      expect(badFormat.status).toBe(400);
      expect(badFormat.body.error.code).toBe('VALIDATION_ERROR');

      const unknownParam = await request(ctx.app)
        .post('/api/v1/search?debug=1')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send(SEARCH_BODY);
      expect(unknownParam.status).toBe(400);
    });

    it('renders every supported output format with correct content types', async () => {
      const json = await request(ctx.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send(SEARCH_BODY);
      expect(json.headers['content-type']).toBe('application/json; charset=utf-8');
      expect(json.body).toMatchObject({
        success: true,
        data: { status: 'found', phone: { e164: '+919876543210' } },
        meta: { requestId: json.headers['x-request-id'], timestamp: '2026-08-01T10:00:00.000Z' },
      });

      const xml = await request(ctx.app)
        .post('/api/v1/search?format=xml')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send(SEARCH_BODY);
      expect(xml.status).toBe(200);
      expect(xml.headers['content-type']).toBe('application/xml; charset=utf-8');
      expect(xml.text.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
      expect(xml.text).toContain('<callerintel>');
      expect(xml.text).toContain('<success>true</success>');
      expect(xml.text).toContain('<displayName>Simulated Caller</displayName>');
      expect(xml.text).toContain('<simulated>true</simulated>');
      expect(xml.text).toContain('</callerintel>');

      const yamlResponse = await request(ctx.app)
        .post('/api/v1/search?format=yaml')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send(SEARCH_BODY);
      expect(yamlResponse.status).toBe(200);
      expect(yamlResponse.headers['content-type']).toBe('application/yaml; charset=utf-8');
      expect(YAML.parse(yamlResponse.text)).toMatchObject({
        success: true,
        data: { status: 'found', phone: { e164: '+919876543210' } },
      });

      const csv = await request(ctx.app)
        .post('/api/v1/search?format=csv')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send(SEARCH_BODY);
      expect(csv.status).toBe(200);
      expect(csv.headers['content-type']).toBe('text/csv; charset=utf-8');
      expect(csv.text.split('\r\n')[0]).toBe(
        'status,e164,country,region,display_name,caller_kind,business_name,category,website,provider,source,confidence,confidence_level,data_timestamp,retrieved_at,simulated,disclaimer',
      );
      expect(csv.text).toContain('found,+919876543210,IN,India,Simulated Caller,personal,');

      const text = await request(ctx.app)
        .post('/api/v1/search?format=text')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send(SEARCH_BODY);
      expect(text.status).toBe(200);
      expect(text.headers['content-type']).toBe('text/plain; charset=utf-8');
      expect(text.text).toContain('Caller Intelligence Result');
      expect(text.text).toContain('SIMULATED DEVELOPMENT DATA');
    });

    it('returns provider failures as clear 503 errors without leaking internals', async () => {
      const runtime = ctx.runtime;
      jest
        .spyOn(runtime.dataProvider, 'lookupWithProvider')
        .mockRejectedValueOnce(new Error('socket hang up token=leak'));
      const response = await request(ctx.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send(SEARCH_BODY);
      expect(response.status).toBe(503);
      expect(response.body).toMatchObject({
        success: false,
        error: { code: 'PROVIDER_UNAVAILABLE', message: 'The caller data provider failed to complete the lookup.' },
      });
      expect(JSON.stringify(response.body)).not.toContain('leak');

      jest
        .spyOn(runtime.dataProvider, 'lookupWithProvider')
        .mockResolvedValueOnce({
          provider: runtime.dataProvider.name,
          simulated: runtime.dataProvider.simulated,
          response: { found: true },
        } as unknown as never);
      const badResponse = await request(ctx.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send(SEARCH_BODY);
      expect(badResponse.status).toBe(502);
      expect(badResponse.body.error.code).toBe('PROVIDER_BAD_RESPONSE');
    });

    it('handles real HTTP provider failures through the API', async () => {
      const failing = await createTestApp({
        PROVIDER: 'acme-records',
        ALLOW_MOCK_PROVIDER: undefined,
        PROVIDER_BASE_URL: 'http://127.0.0.1:1',
        PROVIDER_API_KEY: 'provider-key-123',
        PROVIDER_TIMEOUT_MS: '500',
        PROVIDER_MAX_RETRIES: '0',
      });
      try {
        const response = await request(failing.app)
          .post('/api/v1/search')
          .set('X-API-Key', API_KEYS.searchOnly.secret)
          .send(SEARCH_BODY);
        expect(response.status).toBe(503);
        expect(response.body.error.code).toBe('PROVIDER_UNAVAILABLE');
      } finally {
        await failing.close();
      }
    });

    it('bulk search validates, deduplicates, and returns per-entry results', async () => {
      const response = await request(ctx.app)
        .post('/api/v1/search/bulk')
        .set('X-API-Key', API_KEYS.full.secret)
        .send({
          numbers: ['9876543210', '+91 98765 43210', 'not-a-number', '+14155552671'],
          batchSize: 2,
          concurrency: 2,
        });
      expect(response.status).toBe(200);
      expect(response.body.data).toMatchObject({
        batchSize: 2,
        concurrency: 2,
        totalBatches: 1,
        provider: { name: 'mock', simulated: true },
        summary: { requested: 4, unique: 2, success: 2, notFound: 0, invalid: 1, duplicate: 1, errors: 0 },
      });
      expect(response.body.data.batchId).toEqual(expect.any(String));
      expect(response.body.data.results.map((entry: { status: string }) => entry.status)).toEqual([
        'success',
        'duplicate',
        'invalid',
        'success',
      ]);
      expect(response.body.data.results[1]).toMatchObject({ duplicateOf: 0 });
      expect(response.body.data.results[3].phone.e164).toBe('+14155552671');
    });

    it('bulk search enforces the 30-entry API limit and schema rules', async () => {
      const numbers = Array.from({ length: 31 }, (_value, index) => `+9198765${String(index).padStart(5, '0')}`);

      const tooManyForQuota = await request(ctx.app)
        .post('/api/v1/search/bulk')
        .set('X-API-Key', API_KEYS.full.secret)
        .send({ numbers: [...numbers, '+9198765000000'] });
      expect(tooManyForQuota.status).toBe(400);
      expect(tooManyForQuota.body.error.code).toBe('VALIDATION_ERROR');

      const empty = await request(ctx.app)
        .post('/api/v1/search/bulk')
        .set('X-API-Key', API_KEYS.full.secret)
        .send({ numbers: [] });
      expect(empty.status).toBe(400);

      const badBatch = await request(ctx.app)
        .post('/api/v1/search/bulk')
        .set('X-API-Key', API_KEYS.full.secret)
        .send({ numbers: ['+919876543210'], batchSize: 31 });
      expect(badBatch.status).toBe(400);

      const badConcurrency = await request(ctx.app)
        .post('/api/v1/search/bulk')
        .set('X-API-Key', API_KEYS.full.secret)
        .send({ numbers: ['+919876543210'], concurrency: 11 });
      expect(badConcurrency.status).toBe(400);

      const nonString = await request(ctx.app)
        .post('/api/v1/search/bulk')
        .set('X-API-Key', API_KEYS.full.secret)
        .send({ numbers: [919876543210] });
      expect(nonString.status).toBe(400);

      const exactThirty = await request(ctx.app)
        .post('/api/v1/search/bulk')
        .set('X-API-Key', API_KEYS.full.secret)
        .send({ numbers: numbers.slice(0, 30) });
      expect(exactThirty.status).toBe(200);
      expect(exactThirty.body.data.summary.requested).toBe(30);
    });

    it('bulk search returns formatted CSV aligned with input order', async () => {
      const response = await request(ctx.app)
        .post('/api/v1/search/bulk?format=csv')
        .set('X-API-Key', API_KEYS.full.secret)
        .send({ numbers: ['+919876543210', 'bad'] });
      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toBe('text/csv; charset=utf-8');
      const rows = response.text.trimEnd().split('\r\n');
      expect(rows).toHaveLength(3);
      expect(rows[0]?.startsWith('index,input,status,e164,')).toBe(true);
      expect(rows[1]?.startsWith('0,+919876543210,success,+919876543210,IN,India,Simulated Caller')).toBe(true);
      expect(rows[2]?.startsWith('1,bad,invalid,,,,,')).toBe(true);
    });
  });

  describe('history ownership and pagination', () => {
    beforeEach(async () => {
      ctx = await createTestApp();
    });

    it('isolates history per principal and paginates newest first', async () => {
      const alice = await loginViaOtp(ctx.app, 'alice@example.test');
      const bob = await loginViaOtp(ctx.app, 'bob@example.test');

      const aliceNumbers = ['+919876543210', '+14155552671', '+447911123456'];
      for (const number of aliceNumbers) {
        ctx.fake.advance(1_000);
        const response = await request(ctx.app)
          .post('/api/v1/search')
          .set('Authorization', `Bearer ${alice.token}`)
          .send({ number });
        expect(response.status).toBe(200);
      }
      ctx.fake.advance(1_000);
      await request(ctx.app)
        .post('/api/v1/search')
        .set('Authorization', `Bearer ${bob.token}`)
        .send({ number: '+12025550123' })
        .expect(200);

      const alicePage = await request(ctx.app)
        .get('/api/v1/history?limit=2&offset=0')
        .set('Authorization', `Bearer ${alice.token}`);
      expect(alicePage.status).toBe(200);
      expect(alicePage.body.data.total).toBe(3);
      expect(alicePage.body.data.limit).toBe(2);
      expect(alicePage.body.data.items).toHaveLength(2);
      expect(alicePage.body.data.items.map((item: { numberMasked: string }) => item.numberMasked)).toEqual([
        '+44******3456',
        '+14*****2671',
      ]);

      const secondPage = await request(ctx.app)
        .get('/api/v1/history?limit=2&offset=2')
        .set('Authorization', `Bearer ${alice.token}`);
      expect(secondPage.body.data.items).toHaveLength(1);
      expect(secondPage.body.data.items[0].numberMasked).toBe('+91******3210');

      const bobPage = await request(ctx.app).get('/api/v1/history').set('Authorization', `Bearer ${bob.token}`);
      expect(bobPage.body.data.total).toBe(1);
      expect(bobPage.body.data.items[0].numberMasked).toBe('+12*****0123');

      // API keys have their own history namespace (scoped per key id).
      await request(ctx.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.full.secret)
        .send({ number: '+919876543210' })
        .expect(200);
      const keyHistory = await request(ctx.app).get('/api/v1/history').set('X-API-Key', API_KEYS.full.secret);
      expect(keyHistory.body.data.total).toBe(1);
      // A different API key does not see the first key's lookups.
      const otherKeyHistory = await request(ctx.app).get('/api/v1/history').set('X-API-Key', API_KEYS.historyOnly.secret);
      expect(otherKeyHistory.body.data.total).toBe(0);
      const aliceStill = await request(ctx.app).get('/api/v1/history').set('Authorization', `Bearer ${alice.token}`);
      expect(aliceStill.body.data.total).toBe(3);
    });

    it('keeps batch IDs for bulk history entries and validates history query params', async () => {
      const bulk = await request(ctx.app)
        .post('/api/v1/search/bulk')
        .set('X-API-Key', API_KEYS.full.secret)
        .send({ numbers: ['+919876543210', '+14155552671'] });
      expect(bulk.status).toBe(200);
      const batchId = bulk.body.data.batchId as string;

      const history = await request(ctx.app).get('/api/v1/history').set('X-API-Key', API_KEYS.full.secret);
      expect(history.body.data.total).toBe(2);
      expect(history.body.data.items.every((item: { batchId: string }) => item.batchId === batchId)).toBe(true);

      const badLimit = await request(ctx.app)
        .get('/api/v1/history?limit=101')
        .set('X-API-Key', API_KEYS.full.secret);
      expect(badLimit.status).toBe(400);
      const badOffset = await request(ctx.app)
        .get('/api/v1/history?offset=-1')
        .set('X-API-Key', API_KEYS.full.secret);
      expect(badOffset.status).toBe(400);
      const unknown = await request(ctx.app)
        .get('/api/v1/history?user=someone-else')
        .set('X-API-Key', API_KEYS.full.secret);
      expect(unknown.status).toBe(400);

      const csv = await request(ctx.app)
        .get('/api/v1/history?format=csv')
        .set('X-API-Key', API_KEYS.full.secret);
      expect(csv.status).toBe(200);
      expect(csv.headers['content-type']).toBe('text/csv; charset=utf-8');
      expect(csv.text).toContain(batchId);
    });
  });

  describe('rate limiting and daily quotas', () => {
    it('enforces search rate limits per credential with standard headers', async () => {
      ctx = await createTestApp({ RATE_LIMIT_SEARCH_PER_MINUTE: '2' });
      const first = await request(ctx.app).post('/api/v1/search').set('X-API-Key', API_KEYS.searchOnly.secret).send(SEARCH_BODY);
      expect(first.status).toBe(200);
      expect(first.headers['ratelimit-limit']).toBe('2');
      expect(first.headers['ratelimit-remaining']).toBe('1');
      expect(first.headers['ratelimit-reset']).toBeDefined();

      const second = await request(ctx.app).post('/api/v1/search').set('X-API-Key', API_KEYS.searchOnly.secret).send(SEARCH_BODY);
      expect(second.status).toBe(200);
      expect(second.headers['ratelimit-remaining']).toBe('0');

      const third = await request(ctx.app).post('/api/v1/search').set('X-API-Key', API_KEYS.searchOnly.secret).send(SEARCH_BODY);
      expect(third.status).toBe(429);
      expect(third.headers['retry-after']).toMatch(/^\d+$/);
      expect(third.body).toMatchObject({
        success: false,
        error: {
          code: 'RATE_LIMITED',
          retryAfterSeconds: expect.any(Number),
          details: { limit: 2, resetAt: expect.any(String) },
        },
      });

      // Another credential has its own bucket.
      const otherCredential = await request(ctx.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.full.secret)
        .send(SEARCH_BODY);
      expect(otherCredential.status).toBe(200);

      // After the window rolls over the same credential is allowed again.
      ctx.fake.advance(60_000);
      const afterReset = await request(ctx.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send(SEARCH_BODY);
      expect(afterReset.status).toBe(200);
    });

    it('enforces bulk, history, and auth rate limits', async () => {
      ctx = await createTestApp({
        RATE_LIMIT_BULK_PER_MINUTE: '1',
        RATE_LIMIT_HISTORY_PER_MINUTE: '1',
        RATE_LIMIT_AUTH_MAX: '2',
        RATE_LIMIT_AUTH_WINDOW_MINUTES: '1',
      });

      await request(ctx.app)
        .post('/api/v1/search/bulk')
        .set('X-API-Key', API_KEYS.full.secret)
        .send({ numbers: ['+919876543210'] })
        .expect(200);
      const bulkLimited = await request(ctx.app)
        .post('/api/v1/search/bulk')
        .set('X-API-Key', API_KEYS.full.secret)
        .send({ numbers: ['+919876543210'] });
      expect(bulkLimited.status).toBe(429);
      expect(bulkLimited.body.error.code).toBe('RATE_LIMITED');

      await request(ctx.app).get('/api/v1/history').set('X-API-Key', API_KEYS.historyOnly.secret).expect(200);
      const historyLimited = await request(ctx.app).get('/api/v1/history').set('X-API-Key', API_KEYS.historyOnly.secret);
      expect(historyLimited.status).toBe(429);
      expect(historyLimited.headers['retry-after']).toBeDefined();

      await request(ctx.app).post('/api/v1/auth/login').send({ identifier: 'a@example.test' }).expect(200);
      await request(ctx.app).post('/api/v1/auth/login').send({ identifier: 'b@example.test' }).expect(200);
      const authLimited = await request(ctx.app).post('/api/v1/auth/login').send({ identifier: 'c@example.test' });
      expect(authLimited.status).toBe(429);
      expect(authLimited.body).toMatchObject({ success: false, error: { code: 'RATE_LIMITED' } });
    });

    it('enforces the daily lookup quota across searches and resets at UTC midnight', async () => {
      ctx = await createTestApp({ DAILY_LOOKUP_QUOTA: '2' }, '2026-08-01T23:59:00.000Z');

      await request(ctx.app).post('/api/v1/search').set('X-API-Key', API_KEYS.searchOnly.secret).send(SEARCH_BODY).expect(200);
      await request(ctx.app).post('/api/v1/search').set('X-API-Key', API_KEYS.searchOnly.secret).send(SEARCH_BODY).expect(200);

      const blocked = await request(ctx.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send(SEARCH_BODY);
      expect(blocked.status).toBe(429);
      expect(blocked.headers['retry-after']).toBe('60');
      expect(blocked.body).toMatchObject({
        success: false,
        error: {
          code: 'DAILY_QUOTA_EXCEEDED',
          retryAfterSeconds: 60,
          details: {
            scope: 'daily',
            limit: 2,
            used: 2,
            requested: 1,
            resetAt: '2026-08-02T00:00:00.000Z',
          },
        },
      });

      // A different credential still has quota.
      await request(ctx.app).post('/api/v1/search').set('X-API-Key', API_KEYS.full.secret).send(SEARCH_BODY).expect(200);

      ctx.fake.advance(60_000);
      const afterMidnight = await request(ctx.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.searchOnly.secret)
        .send(SEARCH_BODY);
      expect(afterMidnight.status).toBe(200);
    });

    it('charges bulk quota for every submitted entry including duplicates and invalid values', async () => {
      ctx = await createTestApp({ DAILY_LOOKUP_QUOTA: '4' });
      const firstBulk = await request(ctx.app)
        .post('/api/v1/search/bulk')
        .set('X-API-Key', API_KEYS.full.secret)
        .send({ numbers: ['+919876543210', '+919876543210', 'invalid', '+14155552671'] });
      expect(firstBulk.status).toBe(200);

      const overQuota = await request(ctx.app).post('/api/v1/search').set('X-API-Key', API_KEYS.full.secret).send(SEARCH_BODY);
      expect(overQuota.status).toBe(429);
      expect(overQuota.body.error.code).toBe('DAILY_QUOTA_EXCEEDED');

      ctx.fake.advance(24 * 3_600_000);
      const bulkTooLargeForRemainingQuota = await request(ctx.app)
        .post('/api/v1/search/bulk')
        .set('X-API-Key', API_KEYS.full.secret)
        .send({ numbers: ['+919876543210', '+919876543211', '+919876543212', '+919876543213', '+919876543214'] });
      expect(bulkTooLargeForRemainingQuota.status).toBe(429);
      expect(bulkTooLargeForRemainingQuota.body.error).toMatchObject({
        code: 'DAILY_QUOTA_EXCEEDED',
        details: { limit: 4, used: 0, requested: 5 },
      });

      // The rejected bulk request must not have partially consumed quota.
      const afterRejectedBulk = await request(ctx.app)
        .post('/api/v1/search')
        .set('X-API-Key', API_KEYS.full.secret)
        .send(SEARCH_BODY);
      expect(afterRejectedBulk.status).toBe(200);
    });
  });
});

describe('runtime creation boundaries', () => {
  it('refuses to construct a production runtime with simulated providers', async () => {
    const config = loadConfig(
      baseEnv({
        NODE_ENV: 'production',
        PROVIDER: 'acme-records',
        ALLOW_MOCK_PROVIDER: undefined,
        PROVIDER_BASE_URL: 'https://provider.example.test',
        PROVIDER_API_KEY: 'provider-key-123',
        AUTH_PROVIDER: 'http',
        AUTH_PROVIDER_BASE_URL: 'https://auth.example.test',
        AUTH_PROVIDER_API_KEY: 'auth-key-123',
        HASH_SECRET: 'k7Qm2Zx9Lp4Vt8Rw3Ny6Hc1Jf5Bd0Gs7Ua2Ke9Pi4Mo6Tx1Qw8Er3',
        SQLITE_PATH: ':memory:',
        CALLERINTEL_API_KEYS: '',
      }),
    );
    // Simulate a factory defect by returning a simulated provider in production.
    const factory = await import('../src/providers/factory');
    const spy = jest.spyOn(factory, 'createDataProviderFromConfig').mockReturnValue(new MockProvider());
    try {
      await expect(createRuntime(config, { logger: silentLogger() })).rejects.toThrow(
        /Simulated caller-data providers are not allowed in production/,
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('propagates provider construction failures without leaking resources', async () => {
    const config = loadConfig(baseEnv());
    const factory = await import('../src/providers/factory');
    const spy = jest.spyOn(factory, 'createDataProviderFromConfig').mockImplementation(() => {
      throw new Error('provider factory failed');
    });
    try {
      await expect(createRuntime(config, { logger: silentLogger() })).rejects.toThrow('provider factory failed');
    } finally {
      spy.mockRestore();
    }
  });
});
