# Providers

`caller-intel` ships no caller-data source and no hardcoded undocumented endpoints. It talks only to providers you configure or inject, and it never bypasses OTP, CAPTCHA, or any other access control of an upstream service. Built-in data-provider adapters are the development `mock` provider, a generic HTTP adapter for a provider you operate, and an optional integration with Twilio's documented Lookup v2 Caller Name API that runs only when you supply your own Twilio API key credentials.

There are three independent provider contracts:

1. **Data providers** (`DataProvider`) supply caller information for an E.164 number. Several independently configured providers can run in one priority-ordered pool with per-provider circuit breakers.
2. **OTP authentication providers** (`OtpAuthProvider`) deliver and verify one-time login codes (the legacy OTP login flow).
3. **Transactional email providers** (`EmailProvider`) deliver account verification and password-reset messages for email/password accounts.

Every provider is explicit configuration. There is **no implicit fallback** to `mock`, to another vendor, or to any unconfigured endpoint. Failover between data providers happens only between providers you listed in `DATA_PROVIDERS` (or the single legacy provider).

---

## 1. Data providers

### 1.1 `DataProvider` interface

```ts
interface DataProvider {
  readonly name: string;
  /** Must be true only for synthetic development/test fixtures. */
  readonly simulated: boolean;
  lookup(e164: string, context: ProviderLookupContext): Promise<ProviderLookupResponse>;
  /**
   * Optional. Reports which configured provider actually served the response
   * so attribution, history, and logs name the real upstream after failover.
   */
  lookupWithProvider?(
    e164: string,
    context: ProviderLookupContext,
  ): Promise<{
    provider: string;
    simulated: boolean;
    response: ProviderLookupResponse;
  }>;
}

interface ProviderLookupContext {
  requestId: string;
  signal?: AbortSignal;
}
```

`ProviderLookupResponse` is a discriminated union on `found`:

```ts
interface ProviderLookupFound {
  found: true;
  caller: {
    name?: string | null;          // 1..200 chars
    business?: {
      name: string;                // 1..200 chars
      category?: string | null;    // 1..120 chars
      website?: string | null;     // http(s) URL, <= 2048 chars
    } | null;
    country?: string | null;       // 1..100 chars
    region?: string | null;        // 1..120 chars
  };
  confidence: number;              // finite, 0..1
  dataTimestamp?: string | null;   // ISO-8601 with timezone
  attribution?: {
    source?: string;               // 1..200 chars
    attribution?: string;          // 1..500 chars
    url?: string | null;           // http(s) URL
  } | null;
}

interface ProviderLookupNotFound {
  found: false;
  attribution?: { source?: string; attribution?: string; url?: string | null } | null;
}
```

Rules enforced by `normalizeProviderResponse`:

- A found response must contain either `caller.name` or `caller.business.name`. When `business` is present the caller is exposed as `kind: "business"` with `displayName` = business name and `name: null`; otherwise `kind: "personal"`.
- `confidence` becomes `{ score, level }` where `level` is `high` (≥ 0.8), `medium` (≥ 0.5), or `low`.
- `dataTimestamp` is normalized to UTC ISO-8601.
- `provider.simulated` determines the disclaimer: simulated providers always carry the simulated-data disclaimer; real providers carry the authorized-provider disclaimer.
- Unknown/extra JSON fields are rejected by the strict schema. `null` is only allowed where the schema says so.
- Return `{ found: false }` when the source has no record; never invent a caller identity.

### 1.2 Configuring one or more providers

There are two mutually exclusive configuration styles. Both resolve into a list of provider definitions plus one default provider name.

**Legacy single provider.** Set `PROVIDER`, `PROVIDER_BASE_URL`, `PROVIDER_API_KEY` (or `TWILIO_*` for Twilio). It becomes one definition with the deployment-wide `PROVIDER_*` tuning, `priority: 100`, and the default capability set for its type:

| Type | Default capabilities |
| --- | --- |
| `twilio` | `caller_name` |
| `mock` | `caller_name`, `business_name`, `line_type`, `carrier` |
| `http` | `caller_name`, `business_name` |

**Multiple providers.** Set `DATA_PROVIDERS` to a non-empty JSON array. Each entry is validated strictly:

```json
[
  {
    "name": "primary-http",
    "type": "http",
    "baseUrl": "https://lookup.example.com",
    "apiKey": "…",
    "priority": 10,
    "capabilities": ["caller_name", "business_name"],
    "timeoutMs": 4000,
    "circuitBreaker": { "failureThreshold": 3, "cooldownMs": 20000, "halfOpenMaxCalls": 1 }
  },
  {
    "name": "twilio-backup",
    "type": "twilio",
    "apiKeySid": "SK…",
    "apiKeySecret": "…",
    "priority": 20
  }
]
```

| Entry field | Required | Default | Notes |
| --- | --- | --- | --- |
| `name` | yes | — | `[a-z0-9][a-z0-9_-]{0,39}`, unique, used in results, history, audit, and logs. |
| `type` | yes | — | `http`, `twilio`, or `mock`. |
| `baseUrl` | http: yes; twilio: no | twilio: `TWILIO_LOOKUP_BASE_URL` or `https://lookups.twilio.com` | Same URL rules as `PROVIDER_BASE_URL`; `https` required in production. |
| `apiKey` | http: yes | — | Sent in the configured auth header; never logged or returned. |
| `apiKeySid` / `apiKeySecret` | twilio: yes | fall back to `TWILIO_API_KEY_SID` / `TWILIO_API_KEY_SECRET` | Same format and production placeholder checks as the legacy Twilio variables. |
| `authHeader` | no | `PROVIDER_AUTH_HEADER` (`Authorization`) | Reserved transport headers rejected in production. |
| `authScheme` | no | `PROVIDER_AUTH_SCHEME` semantics (`Bearer` for `Authorization`, raw otherwise) | Empty string sends the raw credential. Ignored for `twilio` (HTTP Basic). |
| `timeoutMs` | no | `PROVIDER_TIMEOUT_MS` | 500–60000. |
| `maxRetries` | no | `PROVIDER_MAX_RETRIES` | 0–5. |
| `retryBaseDelayMs` / `retryMaxDelayMs` | no | `PROVIDER_RETRY_BASE_DELAY_MS` / `PROVIDER_RETRY_MAX_DELAY_MS` | `retryMaxDelayMs` must be ≥ `retryBaseDelayMs`. |
| `rateLimitPerMinute` | no | `PROVIDER_RATE_LIMIT_PER_MINUTE` | Per-provider-instance outbound cap. |
| `capabilities` | no | Type defaults above | Non-empty subset of `caller_name`, `business_name`, `line_type`, `carrier`. |
| `priority` | no | `100` | Lower runs first. |
| `circuitBreaker` | no | `PROVIDER_CIRCUIT_FAILURE_THRESHOLD` (5), `PROVIDER_CIRCUIT_COOLDOWN_MS` (30000), `PROVIDER_CIRCUIT_HALF_OPEN_MAX_CALLS` (1) | Partial object allowed; fields validated to the same ranges. |

Default provider selection with `DATA_PROVIDERS`:

- If `PROVIDER` is explicitly set, it must name an entry in `DATA_PROVIDERS`; otherwise configuration fails with `PROVIDER "<name>" is not defined in DATA_PROVIDERS.`
- If `PROVIDER` is unset, the **first** entry in `DATA_PROVIDERS` is the default.
- `mock` entries require `ALLOW_MOCK_PROVIDER=true` and are rejected when `NODE_ENV=production`. The runtime additionally refuses to start if any configured provider reports `simulated: true` in production.
- `http` entries require `baseUrl` and `apiKey`. Duplicate names and unknown fields are configuration errors. Secret values never appear in error messages.

### 1.3 Pool selection, priority, and failover (`ProviderPool`)

`ProviderPool` implements `DataProvider` and plugs into the existing lookup pipeline, so callers see one provider while several may be configured.

- **Candidates:** only providers whose `capabilities` include `caller_name`. They are ordered by ascending `priority`; the default provider wins priority ties, then configuration order.
- **Attempt:** the first candidate that is not circuit-open is called. A `found` or `not_found` response is a success returned immediately — never failed over. A provider error (after that adapter's own retry loop) is recorded by its passive health monitor and the pool falls through to the next candidate.
- **Request errors vs provider errors:** an `AppError` with status < 500 (for example validation) is surfaced immediately rather than fanned out. Provider unavailable/rate-limited/auth/rejected/bad-response errors (502/503) fail over.
- **Circuit-open skipping:** a provider whose circuit is open is skipped without a network call. If **every** candidate circuit is open, the pool throws `503 ALL_PROVIDERS_UNAVAILABLE` with `retryAfterSeconds` set to the smallest remaining cooldown.
- **No capable provider:** if no configured provider declares `caller_name`, lookups fail with `503 NO_PROVIDER_AVAILABLE` (`retryable: false`). `/api/v1/health/ready` also reports `checks.providers: "unavailable"` in that case.
- **Last error:** if some providers were attempted (not just skipped) and all failed, the last provider error is rethrown with its original code and status.
- **Attribution after failover:** `LookupService` uses `lookupWithProvider` and takes `provider` / `simulated` from the serving provider. The lookup result (`provider.name`), history row, audit event, and logs therefore name the real upstream provider (for example `twilio-backup`), not just the default alias. A failover is still a normal lookup result; the response does not list which earlier providers failed (their passive health/circuit state is visible via `/api/v1/providers` and `/api/v1/health`).
- **Only one provider serves a lookup.** The pipeline does not merge fields from multiple providers and does not use the declared `business_name`, `line_type`, or `carrier` capabilities yet; those capabilities currently only describe availability/filtering. Caller name results come from whichever single provider served the request.

### 1.4 Circuit breaker and passive health

Each configured provider is wrapped in a `ManagedProvider` with its own circuit breaker and passive `ProviderHealthMonitor`. State is **process-local** and not persisted: it is a fast-fail optimization, while quotas and per-minute limits live in the shared database.

- **closed** — requests flow. `failureThreshold` consecutive provider failures open the circuit.
- **open** — every lookup for that provider fails fast with `503 PROVIDER_CIRCUIT_OPEN` and a `retryAfterSeconds` until `cooldownMs` has elapsed, then the circuit moves to `half_open`.
- **half_open** — at most `halfOpenMaxCalls` trial requests are admitted concurrently (excess calls fail fast as circuit-open). A single success closes the circuit; any failure immediately re-opens it.

Only failures thrown by the provider adapter count (after its configured retries). A successful `not_found` response counts as a success. In a multi-provider pool, circuit-open errors from skipped providers are not surfaced individually: the call just falls through to the next candidate, or ends as `ALL_PROVIDERS_UNAVAILABLE` if all candidates were skipped.

`ProviderHealthMonitor` is passive: it never makes probe calls and stores only sanitized counters (`state`: `unobserved` | `healthy` | `degraded`, `totalSuccesses`, `totalFailures`, `consecutiveFailures`, `lastSuccessAt`, `lastFailureAt`, `lastErrorCode`). No phone numbers, response bodies, messages, or credentials are captured.

### 1.5 Provider availability (`GET /api/v1/providers`)

Public, secret-free availability for every configured provider. Optional query parameters: `format` and `capability` (`caller_name`, `business_name`, `line_type`, `carrier`). An unknown capability or query parameter returns `400 VALIDATION_ERROR`; a valid capability no provider declares returns `200` with an empty list.

```json
{
  "success": true,
  "data": {
    "default": "primary-http",
    "items": [
      {
        "name": "primary-http",
        "type": "http",
        "simulated": false,
        "default": true,
        "capabilities": ["caller_name", "business_name"],
        "priority": 10,
        "available": true,
        "status": "available",
        "circuit": {
          "state": "closed",
          "consecutiveFailures": 0,
          "totalOpened": 0,
          "openedAt": null,
          "nextAttemptAt": null,
          "lastFailureAt": null,
          "lastErrorCode": null
        },
        "health": {
          "state": "unobserved",
          "totalSuccesses": 0,
          "totalFailures": 0,
          "consecutiveFailures": 0,
          "lastSuccessAt": null,
          "lastFailureAt": null,
          "lastErrorCode": null
        }
      }
    ],
    "total": 1
  },
  "meta": { "requestId": "…", "timestamp": "…" }
}
```

`status` is `temporarily_unavailable` when the circuit is `open` (`available: false`), `degraded` when the circuit is `half_open` or passive health is `degraded` (`available: true`), otherwise `available`. Response never includes URLs, API keys, account SIDs, or phone numbers, and makes no active provider calls. Availability state is per API process; `/api/v1/health` includes a compact summary (`name`, `default`, `simulated`, `capabilities`, `available`, `status`, `circuit` state) for each provider.

---

### 1.6 HTTP data provider (`HttpDataProvider`)

Used for a legacy single `PROVIDER` alias (any short lowercase alias other than `mock` or `twilio`) or a `DATA_PROVIDERS` entry with `"type": "http"`.

#### Wire contract

```http
POST {baseUrl}/lookup
Content-Type: application/json
Accept: application/json
User-Agent: caller-intel/1.0.0
{AUTH_HEADER}: {credential}          # default: Authorization: Bearer <apiKey>
X-Request-Id: <validated request id> # deterministic per lookup attempt chain
X-Attempt: <1-based attempt number>

{"phoneNumber":"+14155552671"}
```

`{baseUrl}` is used verbatim with trailing slashes removed; the `/lookup` path is fixed.

**Response handling**

| Upstream result | Toolkit behaviour |
| --- | --- |
| `2xx` with valid `ProviderLookupResponse` JSON | Normalized and returned; `found: false` yields `status: "not_found"` |
| `2xx` with invalid JSON or schema mismatch | `PROVIDER_BAD_RESPONSE` (HTTP 502), not retried |
| `404` | Treated as "not found" (`{ found: false }`), not an error |
| `408`, `429`, `5xx` | Retryable `PROVIDER_UNAVAILABLE` (503); `429` becomes `PROVIDER_RATE_LIMITED` and honours `Retry-After` |
| Network error / connection refused / timeout | Retryable `PROVIDER_UNAVAILABLE` (503) |
| `401`, `403` | `PROVIDER_AUTH_FAILED` (503 in the public error, `retryable: false`), not retried |
| `3xx` redirect | `PROVIDER_BAD_RESPONSE` (redirects are disabled; `maxRedirects: 0`) |
| Other `4xx` | `PROVIDER_REQUEST_REJECTED` (502), not retried |

**Transport limits and protections**

- No redirects (`maxRedirects: 0`), response size capped at 1 MiB, request body capped at 16 KiB, JSON only.
- Per-attempt timeout `timeoutMs` (default `PROVIDER_TIMEOUT_MS` 8000, range 500–60000).
- **Retries:** `maxRetries` (default 2, range 0–5) with exponential backoff (`retryDelay = min(maxDelay, baseDelay * 2^retry)` plus jitter), bounded by `retryMaxDelayMs` ≥ `retryBaseDelayMs`. `Retry-After` from a 429 raises the delay (bounded by max delay). Abort signals cancel both requests and sleeps. Retries happen inside the provider adapter before the pool considers failover.
- **Outbound rate limit:** a per-provider-instance fixed-window limiter caps provider requests at `rateLimitPerMinute` (default 60). Lookups wait for capacity (abortable). Each configured provider has its own limiter.
- **Auth header:** `authHeader` (default `Authorization`), `authScheme` (default `Bearer` when the header is `Authorization`, otherwise raw). Set an empty scheme to send the raw key even with `Authorization`. Header names and schemes are validated; production rejects reserved transport headers (`host`, `content-length`, `content-type`, `accept`, `connection`, `transfer-encoding`).
- **Base URL validation:** absolute `http(s)` URL, no embedded credentials/query/fragment; must be `https` in production.
- **What is never sent:** no raw phone numbers in headers or logs, no user identifiers, no session tokens. Only the E.164 number in the JSON body.
- **What is never returned to callers:** upstream response bodies, headers, or exception messages. Failures are mapped to safe messages and codes as above.

Minimal upstream example (Node/Express-like pseudocode):

```js
app.post('/lookup', requireProviderCredentials, async (req, res) => {
  const { phoneNumber } = req.body; // already validated as E.164 by the toolkit
  const record = await yourAuthorizedLookup(phoneNumber);
  if (!record) return res.status(404).json({ found: false });
  res.json({
    found: true,
    caller: {
      name: record.name ?? null,
      business: record.business
        ? { name: record.business.name, category: record.business.category ?? null, website: record.business.website ?? null }
        : null,
      country: record.country ?? null,
      region: record.region ?? null,
    },
    confidence: record.confidence, // 0..1
    dataTimestamp: record.updatedAt ?? null,
    attribution: { source: record.source, attribution: record.attribution, url: record.url ?? null },
  });
});
```

### 1.7 Twilio Lookup v2 provider (`TwilioLookupProvider`)

An adapter for Twilio's documented, authorized **Lookup v2 Caller Name** API. It is used when `PROVIDER=twilio` or a `DATA_PROVIDERS` entry has `"type": "twilio"`; you must supply your own Twilio API key credentials. No Twilio call is made unless you configure this provider, and it is never used as a fallback unless you explicitly list it as another provider in `DATA_PROVIDERS`.

- Official documentation: <https://www.twilio.com/docs/lookup/v2-api/caller-name>
- Credentials: a Twilio **API Key SID** (`apiKeySid` / `TWILIO_API_KEY_SID`, `SK` + 32 hex characters) and **API Key Secret** (`apiKeySecret` / `TWILIO_API_KEY_SECRET`). Do not use the Account SID/Auth Token pair.
- Optional base URL: `baseUrl` (per entry) or `TWILIO_LOOKUP_BASE_URL`; default `https://lookups.twilio.com`; must be `https://` in production.
- `authHeader` and `authScheme` do not apply to Twilio (it always uses HTTP Basic).

#### Wire contract

```http
GET {baseUrl}/v2/PhoneNumbers/{URL-encoded E.164}?Fields=caller_name
Authorization: Basic base64(apiKeySid:apiKeySecret)
Accept: application/json
```

The API key secret is sent only in the Authorization header and is never logged or returned.

**Response mapping**

| Twilio response | Toolkit behaviour |
| --- | --- |
| `caller_name.caller_name` is a non-blank string, `caller_type` is `BUSINESS` | `found` with `caller.kind: "business"`, `caller.business.name` = the returned name, `caller.name: null` |
| `caller_name.caller_name` is a non-blank string (other `caller_type`, e.g. `CONSUMER`) | `found` with `caller.kind: "personal"`, `caller.name` = the returned name |
| `valid: false`, `caller_name` null/absent/blank, or `caller_name.error_code` is non-null | `{ found: false }` → `status: "not_found"` (no identity is synthesized) |
| `401` / `403` | `PROVIDER_AUTH_FAILED` (503), not retried |
| `408`, `429`, `5xx`, network error, timeout | Retried with bounded exponential backoff, honoring `Retry-After`, then `PROVIDER_UNAVAILABLE` / `PROVIDER_RATE_LIMITED` |
| `3xx` redirect | `PROVIDER_BAD_RESPONSE` (502); redirects are disabled |
| Other `4xx` | `PROVIDER_REQUEST_REJECTED` (502), not retried |
| Invalid JSON or unexpected response shape | `PROVIDER_BAD_RESPONSE` (502) |

**Result metadata**

- `provider.name` is the configured provider name (legacy `twilio`, or the `DATA_PROVIDERS` entry name), `provider.simulated` is `false` (never simulated).
- `provider.source` is `"Twilio Lookup v2 (Caller Name)"`; attribution points to the Twilio documentation URL above.
- `confidence.score` is the fixed constant `0.75` (`medium`). **Twilio does not return a statistical confidence score for Caller Name**; this toolkit reports a deliberately modest documented constant instead of inventing one. `TWILIO_CALLER_NAME_CONFIDENCE` is exported from the SDK.
- `caller.country` / `caller.region` are not populated from Twilio Lookup v2 (only `country_code` / `calling_country_code` exist in the response and are not used to claim a caller location).
- Caller Name coverage is limited (primarily US numbers) and data may be incomplete or outdated. A `not_found` result means Twilio had no caller name for that number, not that the number has no owner.
- `timeoutMs`, `maxRetries`, `retryBaseDelayMs`, `retryMaxDelayMs`, and `rateLimitPerMinute` apply exactly as for the HTTP provider. Responses are capped at 1 MiB; request bodies are not sent (GET only).

#### Programmatic use

`PROVIDER=twilio` or a `DATA_PROVIDERS` entry wires this adapter automatically in the CLI and REST server runtime. The `CallerIntel` SDK facade does not select it from environment variables; embedders inject it explicitly:

```ts
import { CallerIntel, TwilioLookupProvider } from 'caller-intel';

const twilio = new TwilioLookupProvider({
  apiKeySid: process.env.TWILIO_API_KEY_SID!,
  apiKeySecret: process.env.TWILIO_API_KEY_SECRET!,
});
const client = new CallerIntel({ providers: [twilio], provider: 'twilio' });
```

#### Testing without live credentials

No live Twilio call is made by the test suite. `tests/twilio.test.ts` runs the adapter against a local stub HTTP server, verifying request path/encoding/query, Basic authentication, response mapping, retry behavior, error mapping, and config/runtime wiring. `tests/phase4-providers.test.ts` covers the multi-provider pool, priority/failover, attribution, circuits, availability filtering, and no-mock guarantees against local stubs. Run them with `npx jest tests/twilio.test.ts tests/phase4-providers.test.ts --runInBand`. Neither suite proves behavior against a live Twilio account.

### 1.8 Mock provider (`MockProvider`)

- Synthetic fixture provider for development, tests, examples, and demos. It never contacts a network and never represents a real identity.
- Options: `mode: "found" | "not-found" | "error"` (default `found`), `delayMs` (artificial latency), `callerName` (default `"Simulated Caller"`), `businessName`, `name`.
- Found results use confidence `0.6` (`medium`), source `"Development mock provider"`, attribution `"Synthetic development data. This is not a real caller identity."`, and `provider.simulated: true`.
- **Where it is allowed**
  - Server/CLI config: a legacy `PROVIDER=mock` or a `DATA_PROVIDERS` entry with `"type": "mock"` requires `ALLOW_MOCK_PROVIDER=true`, and mock providers are rejected whenever `NODE_ENV=production` (at config load and again at runtime for any simulated provider, including a custom adapter that reports `simulated: true`).
  - SDK: requires `provider: "mock"` (or `CALLERINTEL_PROVIDER=mock`) and `allowMockProvider: true` / `ALLOW_MOCK_PROVIDER=true`. Constructing it while `process.env.NODE_ENV === 'production'` throws `ConfigurationError`.
- Every simulated result carries `provider.simulated === true`, the simulated disclaimer, a `[SIMULATED]` tag in text output, and a `SIMULATED DEVELOPMENT DATA` banner in lookup text output. Health and availability endpoints report `simulated: true`. A lookup is never silently served by `mock` unless `mock` is the configured provider (or an explicitly configured pool member outside production).

### 1.9 Custom providers (SDK)

```ts
const client = new CallerIntel({
  providers: [myProvider],          // or { alias: myProvider }
  provider: 'my-provider',          // defaults to the only provider when exactly one is supplied
});
```

- If `providers` is an array, each provider registers under `provider.name`. A record registers under its key (so the alias can differ from `provider.name`).
- A custom provider that implements `lookupWithProvider` gets the same failover-attribution behavior as `ProviderPool`.
- Setting `simulated: true` on a custom provider marks its results as simulated (and triggers the simulated disclaimer). Only do this for synthetic fixtures; production code must never mark fabricated data as real.
- When `NODE_ENV=production` and the selected provider reports `simulated: true`, the `CallerIntel` constructor throws `ConfigurationError`.

### 1.10 Data-provider error code summary

| Code | HTTP status | Meaning |
| --- | --- | --- |
| `PROVIDER_UNAVAILABLE` | 503 | Provider unreachable, timed out, or temporarily failed after retries |
| `PROVIDER_RATE_LIMITED` | 503 (with `retryAfterSeconds` when known) | Upstream returned 429 |
| `PROVIDER_AUTH_FAILED` | 503 | Upstream rejected the configured credentials (not retryable) |
| `PROVIDER_BAD_RESPONSE` | 502 | Upstream returned invalid JSON, an unexpected schema, or a redirect |
| `PROVIDER_REQUEST_REJECTED` | 502 | Upstream rejected the lookup request (for example 400/422) |
| `PROVIDER_CIRCUIT_OPEN` | 503 (with `retryAfterSeconds`) | That provider's circuit is open; in a single-provider setup this is the lookup error, in a pool the provider is skipped |
| `ALL_PROVIDERS_UNAVAILABLE` | 503 (with `retryAfterSeconds`) | Every caller-name candidate circuit is open; no upstream call was made |
| `NO_PROVIDER_AVAILABLE` | 503 (`retryable: false`) | No configured provider declares the `caller_name` capability |

Inside bulk runs these appear per entry as `status: "error"` with `error.code`, `error.message`, and `retryable` when applicable. In a multi-provider pool, a normal lookup that fails over does not expose `PROVIDER_CIRCUIT_OPEN` to the client unless every candidate was skipped or the last attempted provider failed.

---

## 2. OTP authentication providers

These providers serve the one-time-code login flow (`POST /api/v1/auth/login`, `POST /api/v1/auth/verify-otp`, and the CLI `login` command). Email/password accounts use the email provider in section 3 instead.

### 2.1 `OtpAuthProvider` interface

```ts
interface OtpAuthProvider {
  readonly name: string;
  readonly kind: 'development' | 'http';
  sendOtp(input: { channel: 'sms' | 'email'; destination: string }): Promise<{
    challengeId: string;
    expiresAt?: string;
    developmentCode?: string; // development provider only, non-production only
  }>;
  verifyOtp(input: { channel: 'sms' | 'email'; destination: string; challengeId: string; code: string }): Promise<{ verified: boolean }>;
}
```

Challenges and codes are owned by the provider. `AuthService` never stores OTP codes and only persists sessions after `verified: true`.

### 2.2 Development provider (`DevelopmentOtpProvider`)

- Selected when `AUTH_PROVIDER=development` (the default outside production). Rejected when `NODE_ENV=production`.
- Generates a 6-digit cryptographically random code per challenge, stores a salted SHA-256 hash in memory with an expiry (`AUTH_PROVIDER_OTP_TTL_MINUTES`, default 5) and a maximum of 5 verification attempts. Single-use; expired or over-attempted challenges fail closed.
- Returns `developmentCode` only in non-production; the API includes it as `data.developmentCode` and the CLI prints `Development OTP provider active. One-time code: <code>` to stderr. Never use this provider for real accounts.
- In-memory state is per process: with `AUTH_PROVIDER=development`, an OTP requested by one CLI/API process can only be verified by that same process. That is why the API login/verify pair and the CLI login command each complete within one runtime.

### 2.3 HTTP OTP provider (`HttpOtpAuthProvider`)

Configured by `AUTH_PROVIDER=http`, `AUTH_PROVIDER_BASE_URL`, `AUTH_PROVIDER_API_KEY`, optional header/scheme/path/TTL settings. This is the required mode in production.

#### Wire contract

**Send**

```http
POST {AUTH_PROVIDER_BASE_URL}{AUTH_PROVIDER_SEND_PATH}    # default path: /otp/send
Content-Type: application/json
Accept: application/json
User-Agent: caller-intel/1.0.0
{AUTH_HEADER}: {credential}                               # default: Authorization: Bearer <AUTH_PROVIDER_API_KEY>

{"channel":"email","destination":"user@example.com","purpose":"login"}
```

```json
{"challengeId":"ch_abc123","expiresAt":"2026-08-01T10:05:00.000Z"}
```

- `challengeId` must match `^[A-Za-z0-9._:~-]{1,256}$`; `expiresAt` is optional (ISO-8601 with timezone; server-side `AUTH_PROVIDER_OTP_TTL_MINUTES` is used as fallback).

**Verify**

```http
POST {AUTH_PROVIDER_BASE_URL}{AUTH_PROVIDER_VERIFY_PATH}  # default path: /otp/verify

{"challengeId":"ch_abc123","destination":"user@example.com","code":"123456","purpose":"login"}
```

```json
{"verified":true}
```

- Return `200 {"verified": false}` for a wrong or expired code; `404`/`410` are also treated as a failed verification (`INVALID_OTP`, HTTP 401 from the toolkit API).
- The provider must enforce OTP expiry, attempt limits, and single use; the toolkit does not re-verify codes itself in HTTP mode.

**Failure mapping**

| Upstream result | Toolkit error (HTTP) |
| --- | --- |
| Network error / timeout | `AUTH_PROVIDER_UNAVAILABLE` (503) |
| `401` / `403` | `AUTH_PROVIDER_AUTH_FAILED` (503) |
| `429` | `AUTH_PROVIDER_RATE_LIMITED` (503, `Retry-After` propagated as `retryAfterSeconds`) |
| `408` / `5xx` | `AUTH_PROVIDER_UNAVAILABLE` (503) |
| `3xx` redirect, invalid JSON, invalid `challengeId`/`verified` shape, other `4xx` | `AUTH_PROVIDER_BAD_RESPONSE` (502) |

**Transport limits**: no redirects, 256 KiB max response, 16 KiB max request body, `AUTH_PROVIDER_TIMEOUT_MS` per request (default 8000, range 500–60000). `AUTH_PROVIDER_BASE_URL` follows the same URL rules as the data provider (`https` required in production). Destinations are always normalized (lowercased email, E.164 phone) before being sent.

### 2.4 Embedding a custom OTP provider

When embedding, construct `AuthService` yourself with any `OtpAuthProvider` implementation. The stock `createRuntime` only assembles `development` and `http` providers, and refuses `kind === 'development'` in production.

---

## 3. Transactional email providers

Email/password accounts (`POST /api/v1/auth/register`, `resend-verification`, `password/forgot`) need an authorized provider to deliver single-use verification and password-reset tokens. The toolkit does **not** bundle an SMTP client; it defines an `EmailProvider` contract and ships three implementations selected by `EMAIL_PROVIDER`:

| Mode | Selection | Behaviour |
| --- | --- | --- |
| `development` | Default when `NODE_ENV` is not `production` | Does not send mail; records the request in memory. Outside production, API responses include `developmentToken` so local flows can complete. Rejected in production. |
| `disabled` | Default in production | No account email is sent. `register`, `resend-verification`, and `password/forgot` fail fast with `503 EMAIL_PROVIDER_NOT_CONFIGURED`. Verification/reset links cannot be issued. |
| `http` | `EMAIL_PROVIDER=http` + `EMAIL_PROVIDER_BASE_URL` + `EMAIL_PROVIDER_API_KEY` | Calls your authorized email service. Required for real self-service email accounts in production. |

```ts
interface EmailProvider {
  readonly name: string;
  readonly kind: 'http' | 'development' | 'disabled';
  sendEmail(input: {
    to: string;                    // normalized lowercase address
    template: 'email_verification' | 'password_reset';
    token: string;                 // single-use opaque token (cev_… / cpr_…)
    expiresAt: string;             // ISO-8601
  }): Promise<void>;
}
```

### 3.1 HTTP email provider (`HttpEmailProvider`)

```http
POST {EMAIL_PROVIDER_BASE_URL}{EMAIL_PROVIDER_SEND_PATH}   # default path: /emails/send
Content-Type: application/json
Accept: application/json
User-Agent: caller-intel/1.0.0
{EMAIL_AUTH_HEADER}: {credential}                          # default: Authorization: Bearer <EMAIL_PROVIDER_API_KEY>

{"to":"user@example.com","template":"email_verification","token":"cev_…","expiresAt":"2026-08-01T10:05:00.000Z"}
```

- Any `2xx` response means the provider accepted the message. The provider is responsible for composing the email and embedding `token` in the appropriate verification or reset link. The toolkit never sends a link template or app URL; the provider owns branding and URL construction.
- Auth header/scheme follow the same rules as data/OTP providers (`EMAIL_PROVIDER_AUTH_HEADER`, `EMAIL_PROVIDER_AUTH_SCHEME`; an explicitly empty scheme sends the raw credential). `EMAIL_PROVIDER_AUTH_SCHEME` is one of the variables where blank does *not* mean unset.
- Transport: no redirects, 256 KiB max response, 16 KiB max request body, `EMAIL_PROVIDER_TIMEOUT_MS` per request (default 8000, 500–60000), `https` base URL and a simple absolute send path required in production.

**Failure mapping**

| Upstream result | Error code |
| --- | --- |
| Network error / timeout / `408` / `5xx` | `EMAIL_PROVIDER_UNAVAILABLE` (503) |
| `401` / `403` | `EMAIL_PROVIDER_AUTH_FAILED` (503) |
| `429` | `EMAIL_PROVIDER_RATE_LIMITED` (503, `retryAfterSeconds` from `Retry-After`) |
| `3xx` redirect | `EMAIL_PROVIDER_BAD_RESPONSE` (502) |
| Other `4xx` | `EMAIL_PROVIDER_REQUEST_REJECTED` (502) |

**Account-service handling (anti-enumeration during outages).** In `http` mode, `AccountService.issueToken` catches `EmailProviderUnavailableError` from the adapter, logs `account.email_delivery_failed` (request ID, user ID, template, code — never the address or token), and returns `null`. `register`, `resend-verification`, and `password/forgot` still return their normal generic `202` message, and audit events record `verificationSent: false` / `resetSent: false`. An email-provider outage therefore does not reveal which addresses are registered, and `developmentToken` is only returned when token issuance and development delivery succeeded. In `disabled` mode the request is rejected before any account lookup with `503 EMAIL_PROVIDER_NOT_CONFIGURED`.

### 3.2 Embedding a custom email provider

Construct `AccountService` directly with any `EmailProvider` implementation. `createRuntime` supports only `development`, `disabled`, and `http`.

---

## 4. Provider checklist before production

- [ ] You are contractually and legally authorized to query each data provider for every number you look up (and, for Twilio, that your Twilio account and Caller Name usage comply with Twilio's terms and applicable law).
- [ ] Every data provider you list is one you configured deliberately. `DATA_PROVIDERS` entries use HTTPS base URLs, valid credentials, and unique names; you understand that a lookup fails over to lower-priority providers you list, and that the response `provider.name` identifies the one that served it.
- [ ] Priority and circuit-breaker values match your cost and latency expectations. Circuit state is per-process, so each API instance opens its own circuits after `failureThreshold` consecutive failures.
- [ ] Provider credentials (`PROVIDER_API_KEY`, `TWILIO_API_KEY_SID` / `TWILIO_API_KEY_SECRET`, per-entry `apiKey` / `apiKeySecret`) are stored in a secret manager, not in the repository or image. Note that `DATA_PROVIDERS` contains credentials inline in one environment variable.
- [ ] `PROVIDER=mock`, any `"type": "mock"` entry, `ALLOW_MOCK_PROVIDER=true`, and `AUTH_PROVIDER=development` are absent.
- [ ] `AUTH_PROVIDER=http` with an OTP provider that enforces expiry, attempt limits, single use, and sender identification (if you use OTP/CLI login).
- [ ] `EMAIL_PROVIDER=http` pointing at an authorized transactional-email service that delivers verification/reset links (or `disabled` if you intentionally do not offer self-service email accounts). `EMAIL_PROVIDER=development` is rejected in production.
- [ ] `HASH_SECRET` and API keys were generated with `npm run generate:secrets`; durable keys are created deliberately and rotated on schedule.
- [ ] You have tested each provider's 404/429/5xx/auth-failure behaviour against the mapping above (for Twilio, including `401`/`403`, `429`, and a number with no Caller Name). No live Twilio, Stripe, or email-provider call has been made in this repository's own test runs; adapters are verified against local stub servers only.
- [ ] `/api/v1/health/ready` is your orchestrator readiness probe and `/api/v1/health/live` your liveness probe; `/api/v1/health` and `/api/v1/providers` are monitored for degraded providers, open circuits, and `checks.database: "error"`.
