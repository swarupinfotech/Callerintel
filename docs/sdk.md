# SDK reference

```ts
import { CallerIntel } from 'caller-intel';          // TypeScript / ESM-style import (CommonJS package)
const { CallerIntel } = require('caller-intel');      // CommonJS
```

The package is CommonJS (`dist/index.js` + `dist/index.d.ts`), targets Node 22+, and exposes only the public SDK from its entry point (`src/index.ts`). Runtime, REST, and storage internals are not exported there.

## `CallerIntel`

```ts
const client = new CallerIntel(options?: CallerIntelOptions);
```

### Options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `provider` | `string` | `CALLERINTEL_PROVIDER` env, else the single injected provider's alias, else `'http'` | Provider alias to use: a registered custom provider, `'mock'` (requires `allowMockProvider`), or the name of an HTTP provider configured with `baseUrl`/`apiKey`. Pattern: `^[a-z0-9][a-z0-9_-]{0,39}$`. The SDK facade does not build the `twilio` adapter from `PROVIDER=twilio`; inject a `TwilioLookupProvider` (see [Twilio lookup provider](#twilio-lookup-provider)). |
| `providers` | `DataProvider[] \| Record<string, DataProvider>` | — | Custom providers. Arrays register each provider under its `name`; records register under the key (which may differ from `provider.name`). |
| `baseUrl` | `string` | `PROVIDER_BASE_URL` | HTTP provider base URL (calls `POST {baseUrl}/lookup`). |
| `apiKey` | `string` | `PROVIDER_API_KEY` | HTTP provider credential. |
| `authHeader` | `string` | `PROVIDER_AUTH_HEADER` or `'Authorization'` | Credential header name. |
| `authScheme` | `string` | `PROVIDER_AUTH_SCHEME` (non-empty) or header default | Scheme prefix. Pass `authScheme: ''` to send the raw credential. (An empty `PROVIDER_AUTH_SCHEME` env value is treated as unset by the SDK.) |
| `timeoutMs` | `number` | `PROVIDER_TIMEOUT_MS` or `8000` | Per-attempt timeout. |
| `maxRetries` | `number` | `PROVIDER_MAX_RETRIES` or `2` | Retries for retryable HTTP provider failures. |
| `retryBaseDelayMs` / `retryMaxDelayMs` | `number` | `250` / `5000` (or `PROVIDER_RETRY_*`) | Exponential backoff bounds. |
| `rateLimitPerMinute` | `number` | `PROVIDER_RATE_LIMIT_PER_MINUTE` or `60` | Outbound per-instance provider request cap. |
| `allowMockProvider` | `boolean` | `ALLOW_MOCK_PROVIDER === 'true'` | Must be `true` to use `'mock'`. |
| `mockProviderOptions` | `MockProviderOptions` | `{ mode: 'found' }` | `{ mode?: 'found' \| 'not-found' \| 'error', delayMs?, callerName?, businessName?, clock? }`. |
| `defaultCountry` | `string` | `'IN'` | Country for national-format numbers; must be supported by libphonenumber. |
| `bulk` | `{ batchSize?, concurrency?, maxNumbers? }` | `{ 10, 5, 1000 }` | Defaults for `bulkSearch`. |
| `lookupObserver` | `LookupObserver` | — | `{ onLookup(observation): Promise<void> }`, called after every single/bulk provider lookup (also on failures). Errors are logged/audited and swallowed. |
| `auditService` | `AuditService` | — | Internal service instance for audit events (composition root uses this; not exported from the package root). |
| `logger` | `Logger` | silent | Pino-compatible logger. |
| `clock` | `Clock` | `systemClock` | `() => Date`; drives received-at timestamps and bulk timing. |

Constructor failures throw `ConfigurationError`:

- provider name invalid → `Provider name must be 1-40 characters using lowercase letters, digits, underscores, or hyphens.`
- `'mock'` without opt-in → `The synthetic mock provider is disabled. Set allowMockProvider: true for local development/testing only.`
- `'mock'` or any `simulated: true` custom provider while `process.env.NODE_ENV === 'production'` → `Simulated providers are disabled in production. Configure an authorized data provider.`
- HTTP provider without `baseUrl`/`apiKey` → `Provider "<name>" is not configured. Register a custom provider, enable "mock" for development, or supply baseUrl and apiKey (or PROVIDER_BASE_URL and PROVIDER_API_KEY).`
- Invalid `defaultCountry`, `baseUrl`, header, timeout, etc. are validated by `HttpDataProvider`/`PhoneValidator` and throw `ConfigurationError` as well.

### Properties

| Property | Type | Description |
| --- | --- | --- |
| `providerName` | `string` | The alias actually in use. |
| `providerSimulated` | `boolean` | `true` only for the mock provider or a custom provider that declares `simulated: true`. |
| `providers` | `string[]` | All registered provider aliases. |

### `search(input, context?)`

```ts
const result = await client.search(
  { number: '+14155552671', defaultCountry?: 'US' },
  { principalId?: 'sdk:app', requestId?: 'req-12345678', source?: 'sdk', signal?: abortController.signal },
);
```

- `number` is required (the SDK validates it with the same rules as the API; empty/non-string input throws `ValidationError`). National numbers use `defaultCountry` from the input, else the client's `defaultCountry`.
- Returns `LookupResult` (`status`, `phone`, `caller`, `confidence`, `dataTimestamp`, `provider`, `disclaimer`) — see [docs/api.md](api.md#post-apiv1search) for every field.
- `result.caller` is `null` when `status === 'not_found'`. `result.provider.simulated` is `true` only for simulated providers, and `result.disclaimer` always explains the data's nature.
- Throws `AppError` subclasses: `ValidationError` (`VALIDATION_ERROR`), `ConfigurationError`, `ProviderUnavailableError` (`PROVIDER_UNAVAILABLE`, `PROVIDER_RATE_LIMITED`, `PROVIDER_AUTH_FAILED`; has `provider` and `retryable`), `ProviderResponseError` (`PROVIDER_BAD_RESPONSE`), `ProviderRequestRejectedError` (`PROVIDER_REQUEST_REJECTED`). Unexpected exceptions thrown by custom providers are replaced by a safe `ProviderUnavailableError` (`The caller data provider failed to complete the lookup.`, `retryable: false`) so upstream messages/credentials never leak.
- When `signal` is aborted, lookups reject promptly (the HTTP provider cancels in-flight requests and retry sleeps).

### `bulkSearch(input, context?)`

```ts
const report = await client.bulkSearch(
  { numbers: ['+919876543210', '9876543210', 'bad-entry'], batchSize: 2, concurrency: 2 },
  { principalId: 'sdk:app', source: 'sdk', requestId: 'req-12345678', onProgress: (p) => { /* … */ } },
);
```

- `numbers`: 1..`maxNumbers` strings (non-blank, ≤ 64 chars after trimming). `batchSize` 1–30 (default `bulk.batchSize`), `concurrency` 1–10 (default `bulk.concurrency`). Violations throw `ValidationError` before any lookup runs.
- `onProgress(progress)` receives `{ batchId, processed, total, percentage, summary }` after each entry completes. Exceptions thrown by the callback are caught, logged, and audited (`bulk.progress_callback_failed`); they never fail the run.
- Returns `BulkSearchResult`:

  ```ts
  interface BulkSearchResult {
    batchId: string;
    startedAt: string;            // ISO-8601
    completedAt: string;          // ISO-8601
    batchSize: number;            // effective value
    concurrency: number;          // effective value
    totalBatches: number;         // ceil(unique valid entries / batchSize)
    provider: { name: string; simulated: boolean };
    summary: {
      requested: number; unique: number; success: number;
      notFound: number; invalid: number; duplicate: number; errors: number;
    };
    results: BulkEntry[];         // one per input entry, in input order
  }
  ```

- `BulkEntry` variants: `success` / `not_found` (`phone`, `result`), `invalid` (`error`), `duplicate` (`duplicateOf`, `phone`), `error` (`phone`, `error` with optional `retryable`). See [docs/api.md](api.md#post-apiv1searchbulk).
- Per-entry provider failures are captured as `error` entries; they never reject the returned promise. Only request-level validation errors throw.

### What the SDK does not enforce

Daily quotas, per-credential rate limits, session authentication, and history persistence are features of the REST/CLI runtime around the SDK. The SDK facade itself enforces provider configuration, input validation, provider retries/timeouts and the outbound provider rate limit.

## Custom data providers

```ts
import type { DataProvider, ProviderLookupResponse } from 'caller-intel';

const provider: DataProvider = {
  name: 'my-directory',
  simulated: false,
  async lookup(e164, { requestId, signal }): Promise<ProviderLookupResponse> {
    const hit = await findInAuthorizedSource(e164, { requestId, signal });
    if (!hit) return { found: false };
    return {
      found: true,
      caller: {
        name: hit.name ?? null,
        business: hit.business
          ? { name: hit.business.name, category: hit.business.category ?? null, website: hit.business.website ?? null }
          : null,
        country: hit.country ?? null,
        region: hit.region ?? null,
      },
      confidence: hit.confidence,                       // 0..1, required when found
      dataTimestamp: hit.updatedAt ?? null,             // ISO-8601 with timezone
      attribution: { source: hit.source, attribution: hit.attribution, url: hit.url ?? null },
    };
  },
};

const client = new CallerIntel({ providers: { directory: provider }, provider: 'directory' });
```

- Return `{ found: false }` when the source has no record. Never invent caller identities; fabricated data is only acceptable in clearly simulated fixtures.
- Responses are normalized by `normalizeProviderResponse` (the same validation applies to custom providers): `caller.name` or `caller.business.name` required; business callers become `kind: 'business'` with `displayName` = business name and `name: null`; confidence → `{ score, level }`; `dataTimestamp` normalized to UTC ISO; `attribution.source` falls back to the registered provider name.
- Mark a provider `simulated: true` only for synthetic fixtures; this adds the simulated disclaimer and blocks production use.
- `ProviderRegistry` (exported) is the small registry used internally: `register(provider, alias?)`, `get(alias)`, `has(alias)`, `list()`.

## HTTP provider adapter

`HttpDataProvider` is exported for embedders who want to build the provider directly (the `CallerIntel` constructor does this for you):

```ts
import { HttpDataProvider } from 'caller-intel';

const provider = new HttpDataProvider({
  name: 'acme-records',
  baseUrl: 'https://provider.example.com',
  apiKey: process.env.PROVIDER_API_KEY!,
  authHeader: 'Authorization',       // default
  authScheme: 'Bearer',              // optional; '' sends the raw key
  timeoutMs: 8000,
  maxRetries: 2,
  retryBaseDelayMs: 250,
  retryMaxDelayMs: 5000,
  rateLimitPerMinute: 60,
  now: () => Date.now(),             // optional () => number, for tests
  sleep,                             // optional, injectable backoff sleep for tests
});
```

Wire protocol and error mapping are documented in [docs/providers.md](providers.md#16-http-data-provider-httpdataprovider). `MockProvider` is exported with `new MockProvider({ name?, mode?, delayMs?, callerName?, businessName?, clock? })`.

## Twilio lookup provider

`TwilioLookupProvider` is the documented **Twilio Lookup v2 Caller Name** adapter. The CLI/REST runtime wires it automatically when `PROVIDER=twilio`; SDK embedders inject it explicitly:

```ts
import { CallerIntel, TwilioLookupProvider } from 'caller-intel';

const twilio = new TwilioLookupProvider({
  name: 'twilio',                                      // default
  apiKeySid: process.env.TWILIO_API_KEY_SID!,          // SK + 32 hex characters
  apiKeySecret: process.env.TWILIO_API_KEY_SECRET!,    // never logged
  baseUrl: 'https://lookups.twilio.com',               // default; override for proxies/tests
  timeoutMs: 8000,
  maxRetries: 2,
  retryBaseDelayMs: 250,
  retryMaxDelayMs: 5000,
  rateLimitPerMinute: 60,
  now: () => Date.now(),                               // optional, for tests
  sleep,                                               // optional, injectable backoff sleep
  random,                                              // optional, injectable jitter source
});

const client = new CallerIntel({ providers: [twilio], provider: 'twilio' });
```

- Requests: `GET {baseUrl}/v2/PhoneNumbers/{encodeURIComponent(E.164)}?Fields=caller_name` with HTTP Basic auth (`apiKeySid:apiKeySecret`), no redirects, 1 MiB response cap, configurable timeout/retries/rate limit.
- Mapping: a non-blank `caller_name.caller_name` becomes a found caller (business when `caller_type === 'BUSINESS'`, otherwise personal); `valid: false`, null/blank name, or a non-null `caller_name.error_code` becomes `{ found: false }`. `confidence.score` is the fixed constant `TWILIO_CALLER_NAME_CONFIDENCE` (`0.75`, `medium`) because Twilio does not provide a confidence score for Caller Name. `source` is `"Twilio Lookup v2 (Caller Name)"`.
- Errors: `401`/`403` → `ProviderUnavailableError` with `PROVIDER_AUTH_FAILED` (not retried); `408`/`429`/`5xx`/network → retried then `PROVIDER_UNAVAILABLE`/`PROVIDER_RATE_LIMITED`; other `4xx` → `ProviderRequestRejectedError`; redirects or unexpected shapes → `ProviderResponseError`.
- `simulated` is always `false`. Constructor validation throws `ConfigurationError` for an invalid SID, empty/CRLF secret, bad base URL, or out-of-range options.
- `TWILIO_LOOKUP_DOCS_URL`, `TWILIO_DEFAULT_BASE_URL`, and `TWILIO_CALLER_NAME_CONFIDENCE` are exported constants. See [docs/providers.md](providers.md#17-twilio-lookup-v2-provider-twiliolookupprovider) for the full contract.

## Passive provider health

```ts
import { ProviderHealthMonitor } from 'caller-intel';

const monitored = new ProviderHealthMonitor(provider, { clock });
const snapshot = monitored.snapshot();
// { status: 'configured' | 'degraded', health: { state, totalSuccesses, totalFailures,
//   consecutiveFailures, lastSuccessAt, lastFailureAt, lastErrorCode } }
```

`ProviderHealthMonitor` wraps any `DataProvider`, never makes probe calls, and records only counters, timestamps, and a sanitized error code. The REST server uses the same wrapper for `/api/v1/health`.

## Formatters

```ts
import {
  formatOutput, formatJson, formatXml, formatYaml, formatText, formatCsv,
  contentTypeFor, FORMAT_CONTENT_TYPES,
} from 'caller-intel';

formatOutput(data, 'json' | 'xml' | 'yaml' | 'text' | 'csv', { xmlRoot: 'callerintel' }); // xmlRoot defaults to 'response'
```

- All formatters accept lookup results, bulk reports, history pages, API envelopes, arrays, or plain objects. Lookup/bulk/history shapes get tailored text, CSV, and text-layout output; anything else falls back to generic serialization.
- JSON is pretty-printed with a trailing newline; YAML uses the `yaml` library; XML escapes text/attributes, drops invalid XML 1.0 control characters, renders arrays as repeated `<item>` elements and nulls as `<field nil="true"/>`; CSV uses CRLF, tailored headers for the known shapes, and neutralizes spreadsheet formula injection by prefixing `'` to cells starting with `=`, `@`, tab, CR, or `+`/`-` not followed by a digit (E.164 values remain intact).
- `contentTypeFor(format)` returns the MIME type used by the REST API (table in [docs/api.md](api.md#formats)).
- The low-level `escapeXml`, `sanitizeXmlName`, and `escapeCsvCell` helpers live in the internal formatter module (`dist/formatters/index.js`) and are not re-exported from the package root; use `formatXml`/`formatCsv`/`formatOutput` from the public entry point.

## Validation, errors, and helpers

```ts
import {
  PhoneValidator, ValidationError, ProviderUnavailableError, isAppError, toPublicError,
  loadConfig, parseApiKeyDefinitions, HashingService, maskPhone, maskEmail,
  systemClock, createFakeClock, createLogger, silentLogger, parseRetryAfterMs, getVersion,
  TwilioLookupProvider, TWILIO_CALLER_NAME_CONFIDENCE, ProviderHealthMonitor,
  ApiKeyService, ApiKeyAuthenticator, AuthService, StorageRateLimiter, FixedWindowRateLimiter,
} from 'caller-intel';
```

| Export | Description |
| --- | --- |
| `PhoneValidator` | `new PhoneValidator('IN').parse('9876543210')` → `PhoneInfo`; `parse(input, defaultCountryOverride?)`. The constructor throws `ConfigurationError` for an unsupported default country; `parse` throws `ValidationError` for invalid input or an unsupported per-call override. |
| `AppError` and subclasses | `ValidationError`, `AuthenticationError`, `AuthorizationError`, `NotFoundError`, `ConflictError`, `RateLimitError`, `QuotaExceededError`, `ConfigurationError`, `InternalError`, `ProviderUnavailableError`, `ProviderResponseError`, `ProviderRequestRejectedError`, `AuthProviderUnavailableError`, `AuthProviderResponseError`, `SessionStoreError`, plus `isAppError`, `toPublicError`, `toProviderAppError`. Each instance has `code`, `statusCode`, optional `details`, optional `retryAfterSeconds`. |
| `loadConfig(env?)` | Loads and validates a full `AppConfig` from an environment-like object; throws `ConfigurationError` listing issues (never secret values). Useful for embedding the runtime or pre-flighting deployment configuration. `AppConfig` type fields: `env`, `defaultCountry`, `server`, `database`, `provider`, `authProvider`, `security` (including `sessionTtlMs`, `sessionIdleTimeoutMs`, `rateLimits.store`), `bulk`. |
| `parseApiKeyDefinitions(raw, env)` | Parses `CALLERINTEL_API_KEYS` into `{ keys, errors }` using production (≥ 24) or non-production (≥ 8) secret-length rules without throwing. |
| `HashingService` | `new HashingService(secret)` (≥ 32 chars) with `hash(value)` (HMAC-SHA256 hex), `shortHash(value, length = 12)`, `equalsDigest(a, b)` (constant-time). |
| `maskPhone(e164)` / `maskEmail(email)` | Display masks: `+14155552671` → `+14*****2671`, `demo@example.test` → `d***@example.test`. |
| `systemClock`, `createFakeClock(start?)` | `systemClock` is a `Clock` (`() => Date`). `createFakeClock(start?)` returns `{ clock, advance(ms), set(value) }`; pass `clock` where a `Clock` is expected. |
| `createLogger({ level?, destination?, name? })`, `silentLogger()` | Pino logger with credential redaction paths; `destination`: `'stdout' \| 'stderr' \| 'silent'`. |
| `parseRetryAfterMs(value, nowMs?)` | Parses an HTTP `Retry-After` header (seconds or HTTP-date) to milliseconds (or `undefined`). |
| `getVersion()` | Reads the package version (`1.0.0`). |

Auth provider adapters (`DevelopmentOtpProvider`, `HttpOtpAuthProvider` and their option/interface types) are also exported for embedders composing their own `AuthService` flow; the stock runtime wires them from configuration. `DevelopmentOtpProvider` must never be used in production.

`AuthService` (`sessionIdleTimeoutMs`, `logoutAllSessions`, `logoutAllByToken`), `ApiKeyService` (durable API key create/list/get/rotate/revoke/authenticate; options `storage`, `hasher`, `clock`, `auditService`, `reservedIds`; audit context `actorId`/`requestId` on create/rotate/revoke), and `ApiKeyAuthenticator` (static env keys + optional `{ service }` durable lookup) are exported for embedders. `StorageRateLimiter` (`{ storage, windowMs, max, now }`, async `consume`) shares fixed-window buckets through any `Storage` implementation; `FixedWindowRateLimiter` is the in-memory variant. The stock runtime uses `StorageRateLimiter` when `RATE_LIMIT_STORE=database`.

`createRuntime`, `createApp`, `startServer`, `HistoryService`, and the storage drivers are internal modules (`dist/runtime.js`, `dist/api/*`, `dist/services/history.service.js`, `dist/database/*`) and are not part of the package's public entry point.

## Error handling example

```ts
import { CallerIntel, isAppError } from 'caller-intel';

const client = new CallerIntel({ provider: 'acme-records' }); // baseUrl/apiKey from PROVIDER_* env

try {
  const result = await client.search({ number: '+14155552671' });
  if (result.status === 'not_found') {
    console.log('No caller record from the authorized provider.');
  }
} catch (error) {
  if (isAppError(error)) {
    console.error(`[${error.code}] ${error.message}`);
    if (error.code === 'PROVIDER_UNAVAILABLE' && error.retryAfterSeconds) {
      console.error(`Retry in ~${error.retryAfterSeconds}s`);
    }
  } else {
    throw error;
  }
}
```

## Testing your integration

- Use `provider: 'mock'` with `allowMockProvider: true` (never in `NODE_ENV=production`) or inject a `DataProvider` stub.
- Use `const { clock, advance } = createFakeClock('2026-01-01T00:00:00.000Z')` and pass `clock` to make timestamps deterministic; call `advance(ms)` to move time forward.
- Pass `logger: silentLogger()` in tests.
- Use `signal` with an `AbortController` to test cancellation paths.
- `npm run typecheck:test` is a good template: the repository's own tests import the SDK in strict TypeScript.
