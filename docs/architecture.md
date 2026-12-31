# Architecture

`caller-intel` is a provider-agnostic caller-identification toolkit and a small SaaS platform built as four surfaces on top of one shared core:

```
┌──────────────────────────┐  ┌──────────────────────────────┐  ┌──────────────────────────┐
│  CLI (`src/cli`)         │  │  REST API (`src/api`)        │  │  SDK (`src/index.ts`)    │
│  Commander commands      │  │  Express 5 + middleware      │  │  `CallerIntel` facade    │
│  OTP login, search,      │  │  ─ /api/v1/* JSON API        │  │  Providers, bulk,        │
│  bulk, export, apikeys   │  │  ─ Developer portal at /,    │  │  formatters, observers   │
│                          │  │    /portal, /portal/app.js   │  │                          │
└────────────┬─────────────┘  └──────────────┬───────────────┘  └────────────┬─────────────┘
             │                               │                               │
             └──────────────┬────────────────┴───────────────┬───────────────┘
                            ▼                                ▼
        ┌───────────────────────────────────────┐   ┌──────────────────────────────────┐
        │ Services & domain (`src/services`,    │   │ Validators / Formatters          │
        │ `src/auth`, `src/billing`)            │   │ libphonenumber-js, Zod,          │
        │ Lookup, Bulk, History, Quota, Abuse,  │   │ JSON/XML/YAML/text/CSV           │
        │ Subscription, Billing, Account,       │   └──────────────────────────────────┘
        │ Auth, ApiKeys, Audit, Retention       │
        └──────────────────┬────────────────────┘
                           ▼
  ┌──────────────────────────────────────────────────────────────────────────────────────┐
  │ Adapters                                                                              │
  │  Data: ProviderPool(ManagedProvider(HTTP | Twilio Lookup v2 | mock)) + circuits       │
  │  Auth: OTP providers (development | HTTP)   Email: (development | disabled | HTTP)   │
  │  Billing: DisabledBillingProvider | StripeBillingProvider                             │
  │  Storage: SQLite (better-sqlite3) | PostgreSQL (pg) — migrations v1..v3              │
  │  Hasher: keyed HMAC-SHA256 + opaque tokens · Passwords: scrypt                       │
  └──────────────────────────────────────────────────────────────────────────────────────┘
```

## Composition root

`src/runtime.ts` (`createRuntime`) wires a fully validated `AppConfig` into an `ApplicationRuntime`. It is dependency-injected by construction: routes and services receive the runtime (or narrow interfaces) rather than importing singletons, and tests can inject a fake `Clock`, a logger, or a custom data provider through `ProviderPoolOptions.providerFactory`.

1. `loadConfig(env)` (`src/config.ts`) validates every variable with Zod and enforces production invariants (no mock or simulated providers, no development OTP or email provider, no placeholder secrets, HTTPS provider/Twilio/OTP/email/Stripe URLs, valid Stripe configuration, strong API keys, valid provider definitions). Secret values never appear in error messages.
2. `createStorage(config.database)` opens SQLite (`better-sqlite3`) or PostgreSQL (`pg.Pool`) and applies the append-only migrations in `src/database/migrations.ts`:
   - **v1** initial schema (`users`, `sessions`, `lookup_history`, `audit_events`, `usage_counters`);
   - **v2** `sessions.last_seen_at`, durable `api_keys`, shared `rate_limit_buckets`;
   - **v3** `users.password_hash` / `email_verified_at`, `api_keys.owner_user_id`, `monthly_usage`, `subscriptions`, `billing_events`, `account_tokens`.
3. `HashingService(config.security.hashSecret)` provides keyed HMAC-SHA256 hashing for identifiers, phone numbers, session/account tokens, static and durable API-key lookups, plus opaque token generation (`cis_`, `cik_`, `cev_`, `cpr_`).
4. `ProviderPool` is built from `config.providers.definitions` and `defaultName`. Each definition becomes a `ManagedProvider` wrapping an adapter from `createDataProviderFromConfig` (`http`, `twilio`, or development `mock`) with its own passive `ProviderHealthMonitor` and circuit breaker. In production the runtime refuses to start if any provider reports `simulated: true`. The pool is passed to `CallerIntel` as the single `DataProvider`.
5. The OTP provider (`createAuthProviderFromConfig`) and transactional email provider (`createEmailProviderFromConfig`) are created with the same production guards (`development` kinds rejected in production).
6. `CallerIntel` (public SDK facade) is constructed with the pool, default country, audit service, the `DatabaseLookupObserver` (history writer), logger, clock, and bulk limits.
7. Services are constructed over the same storage, hasher, and audit service:
   - `AuthService` — legacy OTP login/sessions (absolute TTL + idle timeout + logout-all);
   - `AccountService` — email/password registration, verification, password login, password reset, session review/revocation, account deletion;
   - `SubscriptionService` — plan catalog, effective plan resolution, usage summaries;
   - `ApiKeyService` — durable key lifecycle and account-owned key limits (static env key IDs reserved);
   - `BillingService` + `BillingProvider` (disabled or Stripe) — hosted checkout and verified, idempotent webhook processing;
   - `AbuseService` — hourly lookup/bulk-entry ceilings;
   - `HistoryService` — owner-scoped metadata-only history.
8. Retention cleanup runs at startup unless disabled (`cleanupOnStart: false` in tests); the API server also schedules it hourly.
9. `createApp(runtime)` creates per-app middleware and services: the `ApiKeyAuthenticator` (static keys then durable store), a `QuotaService`, the express app, the rate limiters, and the routers. `startServer(env)` (`src/api/server.ts`) opens the HTTP listener and returns `{ server, runtime, close }`.

The REST server and the CLI both use the same composition root for configured providers, hashing, history, quotas, and audit behaviour. The `CallerIntel` SDK constructor remains usable standalone with injected providers.

### Service and data contracts

- **HTTP API contract** is versioned by path under `/api/v1`; response shapes are documented in [`docs/api.md`](api.md) and exercised by API contract tests.
- **Provider contracts** are explicit TypeScript interfaces: `DataProvider` (`src/providers/provider.interface.ts`), `OtpAuthProvider` (`src/auth/auth-provider.interface.ts`), `EmailProvider` (`src/auth/email-provider.interface.ts`), and `BillingProvider` (`src/billing/billing-provider.interface.ts`). Services depend on these interfaces, not concrete vendors, so another provider is added by implementing the interface and extending config validation.
- **Storage contract** is `Storage` (`src/database/storage.interface.ts`), implemented identically by SQLite and PostgreSQL. Schema evolution is versioned strictly through the append-only `MIGRATIONS` list; both drivers report the applied versions.
- **Service boundaries** are plain classes constructed in `createRuntime` with explicit option objects (storage, clock, logger, config). They share state only through the storage contract; there are no hidden module-level singletons.

## Runtime lifecycle, shutdown, and recovery

- **Startup:** config is validated before any I/O and fails fast with `ConfigurationError` (server prints `CallerIntel API failed to start: …` and exits non-zero). If runtime setup throws after storage opened, storage is closed before rethrowing. `server.started` logs host, port, env, default provider name, simulated flag, auth provider kind, and database client.
- **Periodic work:** an unref'd hourly timer runs retention cleanup (`runtime.cleanup()`); failures are logged as `retention.scheduled_cleanup_failed` and retried next hour. Cleanup is idempotent and safe to run from multiple instances.
- **Graceful shutdown:** `SIGINT`/`SIGTERM` (handled once) logs `server.shutdown_requested`, stops the retention timer, closes the HTTP server, closes idle connections, waits up to `SHUTDOWN_GRACE_MS` (default 10000 ms) for in-flight requests, then force-closes remaining connections, and finally `runtime.close()` closes storage (idempotent). `server.stopped` is logged. `RunningServer.close()` exposes the same path to embedders and tests.
- **Recovery:** no in-process caches hold authoritative quota, rate-limit, session, or billing state; all live in storage, so a restart or a second instance sees the same state. SQLite file databases use WAL and a busy timeout; PostgreSQL uses pool connections. The only intentionally process-local state is passive provider health and circuit-breaker state (fast-fail optimization) and the per-owner API-key creation lock. That lock serializes creates within one process; two processes racing to create the last allowed key for the same owner could both succeed (documented limitation).
- **Database failures:** readiness reports `503` while the database check fails and recovers without restart once it succeeds; request paths surface errors through the central handler without leaking driver details. See [`docs/deployment.md`](deployment.md) for recovery procedures.

## Multi-instance compatibility

| Concern | Shared via database? | Notes |
| --- | --- | --- |
| Sessions, account tokens, users, subscriptions | Yes | Hashed tokens, unique constraints, transactional token consumption. |
| Quotas (daily `usage_counters`, monthly `monthly_usage`) | Yes | Daily + monthly consumed atomically in one transaction by `storage.consumeQuota`. |
| Per-minute rate limits and hourly abuse ceilings | Yes when `RATE_LIMIT_STORE=database` (default) | Atomic `rate_limit_buckets`; `memory` mode is single-instance only. |
| Billing webhook idempotency | Yes | `billing_events` insert and subscription upsert share one transaction; duplicate `event_id` is a no-op. |
| Retention cleanup | Yes | Idempotent deletes by expiry; safe concurrently. |
| Migrations | Yes | PostgreSQL advisory lock; SQLite file lock/serialized transaction. |
| Provider health, circuit breakers, outbound provider rate cap | No (per process) | Each instance tracks its own; acceptable fast-fail/optimization state. |
| API-key creation limit per owner | In-process lock only | Serializes creates within one instance; concurrent creates from different instances can briefly exceed `maxApiKeys`. Re-checked on the next create. |

## Lookup pipeline

`LookupService.search(input, context)`:

1. **Validate and normalize the number** with `PhoneValidator` (libphonenumber-js `max` metadata). Input length ≤ 64, control characters rejected, only whitespace, `()`, `.`, `-` separators allowed, `00` international prefix converted to `+`, at most 15 digits. Numbers without a leading `+` use `defaultCountry` from the input or the configured `DEFAULT_COUNTRY`. Result: `PhoneInfo` with `e164`, `international`, `nationalNumber`, `countryCode`, `country`, `region`.
2. **Call the provider** with the E.164 number and a context containing a validated request ID and an optional `AbortSignal`. In the runtime the provider is a `ProviderPool`. The pool chooses candidate providers by ascending `priority` (default provider wins ties), skips open circuits, and calls each `ManagedProvider`. A provider failure falls through to the next candidate; successful results come from exactly one upstream. See [`docs/providers.md`](providers.md) for the pool, circuit-breaker, and adapter details (HTTP, Twilio Lookup v2, mock).
3. **Attribute the serving provider:** `lookupWithProvider` returns `{ provider, simulated, response }`, and `LookupService` uses those values for the result's `provider` block, disclaimer, history row, audit event, and log line. After failover the result names the provider that actually served the lookup.
4. **Normalize** the provider response into the public `LookupResult` (`found` | `not_found`, caller, confidence score + level, data timestamp, provider attribution, disclaimer). Provider responses are validated again at runtime with strict Zod schemas in `src/providers/schema.ts`; invalid shapes become `PROVIDER_BAD_RESPONSE` and nothing from an invalid response is forwarded. Simulated providers always produce `provider.simulated: true` and the simulated-data disclaimer. Attribution metadata is always preserved.
5. **Observe:** the `LookupObserver` writes a metadata-only history row (keyed phone hash, masked number, status, provider name, confidence, principal, batch/request IDs, timestamps). Observer failures are logged and audited but never fail the lookup.
6. **Audit:** `search.single`, `lookup.completed`, or `lookup.failed` events are appended (best-effort, non-blocking for the request path).
7. **Map failures:** `ProviderUnavailableError` → 503, `ProviderResponseError` → 502, `ProviderRequestRejectedError` → 502. Unexpected exceptions from custom providers are replaced by a safe generic `PROVIDER_UNAVAILABLE` error; upstream bodies and credentials are never returned. Pool-specific codes (`ALL_PROVIDERS_UNAVAILABLE`, `NO_PROVIDER_AVAILABLE`, `PROVIDER_CIRCUIT_OPEN`) use the same safe shape.

Default country note: a national-format number is ambiguous. The REST API uses the deployment `DEFAULT_COUNTRY` unless the request supplies `defaultCountry`; the CLI `search` accepts `--default-country`; the SDK accepts `defaultCountry` per `search` call and in the constructor.

## Bulk pipeline

`BulkService.bulkSearch(input, context)`:

1. Validates the request with Zod: `numbers` must contain 1..`maxNumbers` non-blank strings (≤ 64 chars each); `batchSize` 1..30; `concurrency` 1..10. The REST API caps `maxNumbers` at 30; the SDK/CLI use `BULK_MAX_NUMBERS` (default 1000).
2. **Pre-validates every entry** with `PhoneValidator`, preserving input order:
   - unparseable numbers → `status: "invalid"` with `INVALID_PHONE_NUMBER` (batches never fail because of one bad entry);
   - duplicates (same E.164, or same trimmed raw input when invalid) → `status: "duplicate"`, `duplicateOf: <first index>`, including the parsed `phone` when available.
3. **Batches** the unique valid entries into chunks of `batchSize` (never more than 30) and runs at most `concurrency` (never more than 10) provider lookups in flight, each with its own request ID and a shared `batchId`.
4. **Per-entry results**: `success` (provider found), `not_found`, or `error` (provider failure with a safe `PublicErrorShape`). A failed lookup never aborts the run.
5. **Progress**: `onProgress` fires with `{ batchId, processed, total, percentage, summary }`. The CLI throttles progress lines to stderr by percentage change and always emits the final snapshot unless `--quiet`.
6. **Result** preserves input order and contains `batchId`, timestamps, effective `batchSize`/`concurrency`, `totalBatches`, provider descriptor (`name`, `simulated`), a `summary` (`requested`, `unique`, `success`, `notFound`, `invalid`, `duplicate`, `errors`), and `results`. The bulk result's `provider` is the client's default provider descriptor; each per-entry `result.provider` names the provider that served that entry (which can differ after failover).
7. **Quota and abuse (REST):** the route reserves `numbers.length` units on the hourly bulk abuse ceiling and on the caller's daily and monthly quota **before** processing, including duplicates and invalid entries, so probing is never free.

## Authentication and accounts

### Legacy OTP login (`AuthService`)

- **Identifier normalization** (`src/auth/identifier.ts`): identifiers are either email addresses (common syntax checks, length ≤ 254, local part rules) or phone numbers parsed by `PhoneValidator` and stored in E.164 form. The normalized string is never stored raw; only `HMAC(identifier)` and a masked display form (`u***@example.com`, `+91******3210`) are persisted.
- **Login request**: `OtpAuthProvider.sendOtp({ channel, destination })` returns a `challengeId` (and optional `expiresAt`). The response is identical for known and unknown destinations (no account enumeration). Only the non-production development provider returns `developmentCode`, which the API includes in the JSON response and the CLI prints to stderr.
- **Verification**: `OtpAuthProvider.verifyOtp({ destination, challengeId, code })` returns `{ verified }`. On success the user is upserted by identifier hash, an opaque `cis_` token (32 random bytes, base64url) is generated, only its HMAC hash is stored in `sessions`, and the public user + expiry are returned.
- **Session use**: `authenticateSession(token)` validates token shape, hash lookup, revocation, absolute expiry (`SESSION_TTL_MINUTES`), idle expiry (`SESSION_IDLE_TIMEOUT_MINUTES` since `last_seen_at`/`created_at`), and user existence; an idle-expired session is also marked revoked, and successful authentication touches `last_seen_at`. API middleware converts this into a principal `user:<id>` with scopes from the role and `billingAccountId: user:<id>`.
- **Logout**: `logout(token)` / `logoutBySessionHash(hash)` sets `revoked_at`; revoked/expired/idle-expired sessions fail authentication immediately. `logoutAllSessions(userId)` revokes every active session for a user (`POST /auth/logout-all`). `logoutAllByToken(token)` (CLI `logout --all`) first validates that the presented token is still an active session; invalid, expired, idle-expired, or revoked tokens revoke nothing.
- The development OTP provider keeps challenges in process memory (hashed codes, per-challenge salt, expiry, attempt limit) and is for local development only. Production requires an HTTP OTP provider.

### Email/password accounts (`AccountService`)

- **Registration** (`POST /auth/register`): normalizes and validates the email and new-password policy (`scrypt` hash), creates a user with `role = "user"`, `password_hash`, and no `email_verified_at`. It creates a single-use verification token (`cev_` + 32 random bytes) stored only as a keyed hash in `account_tokens` with `purpose = 'email_verification'` and `EMAIL_VERIFICATION_TTL_MINUTES` expiry, invalidates earlier tokens of the same purpose, and asks the `EmailProvider` to deliver it. The response is identical for existing and new addresses (existing → audit `account.registration_skipped`). Outside production with the development email provider the opaque token is returned as `developmentToken`.
- **Verification** (`POST /auth/verify-email`): atomically consumes the token (`consumed_at` set only if unused and unexpired), marks `email_verified_at`, invalidates remaining verification tokens, audits `account.email_verified`. Invalid, used, or expired tokens → `400 INVALID_TOKEN`.
- **Password login** (`POST /auth/password/login`): looks up by identifier hash; unknown accounts and missing password hashes verify against a dummy scrypt hash so timing is comparable; wrong password and unknown account both return the same `401 INVALID_CREDENTIALS`; correct password with an unverified email returns `403 EMAIL_NOT_VERIFIED`; success records `last_login_at`, creates a `cis_` session, and audits `auth.login_succeeded` (`method: "password"`). Passwords longer than 256 characters are treated as invalid without running scrypt.
- **Password reset** (`POST /auth/password/forgot` → `POST /auth/password/reset`): forgot always returns a generic message, invalidates earlier reset tokens, and issues a `cpr_` token valid for `PASSWORD_RESET_TTL_MINUTES`. Reset consumes the token atomically, validates and stores the new scrypt hash, invalidates remaining reset tokens, revokes **every** session of the user, and audits `account.password_reset_completed` with `revokedSessions`.
- **Anti-enumeration and email outages:** register, resend-verification, and forgot return the same message and status (`202`) for all addresses. If an `http` email provider is unavailable, `issueToken` logs `account.email_delivery_failed` and returns `null`; the response stays generic and no `developmentToken` is returned. With `EMAIL_PROVIDER=disabled`, these three endpoints return `503 EMAIL_PROVIDER_NOT_CONFIGURED` before any account lookup.
- **Passwords** (`src/utils/password.ts`): Node `scrypt` with a random salt, stored as `scrypt$N$r$p$saltB64url$hashB64url`; verification is timing-safe and rejects malformed records. Policy: 10–128 characters, not blank, no control characters.
- **Session review and deletion:** `GET /account/sessions` lists active sessions using a non-reversible public ID (`shortHash("session:" + tokenHash, 16)`), never the token hash. `DELETE /account/sessions/:id` revokes an owned active session and audits `auth.session_revoked`. `DELETE /account` (body `{"confirm":"DELETE"}`) atomically removes the user and every account-owned row (sessions, owned API keys, subscription, lookup history for `user:<id>` and owned key principals, audit events, monthly and daily usage, account tokens, billing events) and then records `account.deleted` with a null principal so no identifier is reintroduced.
- **Account tokens** are single-use, expiring, hashed in `account_tokens`, purged when expired by retention cleanup, and scoped by purpose.

### API keys and ownership (`ApiKeyService`, `ApiKeyAuthenticator`)

- **Static API keys** come from `CALLERINTEL_API_KEYS` (`id:secret[:scopes];…`), are kept in memory as hashes + metadata, take precedence in `ApiKeyAuthenticator`, and cannot be modified at runtime. Their IDs are reserved.
- **Durable API keys** live in `api_keys` with `secret_hash` (HMAC only), scopes, optional expiry, and `owner_user_id` (null for legacy/admin-created keys). Secrets are `cik_` + 32 random bytes returned once at create/rotate. Lifecycle changes audit `apikey.created`/`apikey.rotated`/`apikey.revoked` without secrets.
- **Admin lifecycle** (`/api/v1/api-keys`) requires the `admin` scope; only static/durable keys configured with `admin` or sessions of users with `role = "admin"` have it. Admin-created keys may use any scope including `admin` and may omit/choose an `id`; `owner_user_id` stays null.
- **Account-owned keys** (`/api/v1/account/api-keys`) are created/listed/rotated/revoked only by their owner's user session. The server generates the ID, accepts only non-admin scopes (`search`, `bulk`, `history`; default all three), enforces the active-key allowance of the owner's effective plan (`maxApiKeys`, serialized per owner in-process, `409 API_KEY_LIMIT_REACHED`), and hides other users' keys as `404 NOT_FOUND`.
- **Principal resolution:** `authenticate` returns an API-key principal `apiKey:<id>` with its configured scopes; for owner keys it additionally attaches `userId` and `billingAccountId: user:<id>`, which activates monthly plan quota, plan-aware rate limits, and admin-created/owned key semantics without changing the history principal. Expired, revoked, unknown, and malformed keys all fail identically with `401 INVALID_CREDENTIALS`; `last_used_at` is updated best-effort.

## Subscriptions, quota, abuse, and billing

Detailed in [`docs/billing.md`](billing.md) and [`docs/privacy.md`](privacy.md). Summary:

- **Plans:** `free`, `starter`, `professional`, `enterprise`, each with configurable `monthlyLookups`, `maxApiKeys`, and per-minute `rateLimits` (`search`, `bulk`, `history`, `admin`). `SubscriptionService.getEffectivePlan` returns the default plan when no subscription row exists, the stored plan only when `status === "active"`, and `free` otherwise. Plan rate limits are applied as `min(global deployment limit, plan limit)` for account-owned credentials; legacy credentials keep global limits only.
- **Quota layers:** after authentication, scope, and per-minute rate limit, lookup routes enforce (1) hourly abuse ceilings (`ABUSE_LOOKUPS_PER_HOUR` / `ABUSE_BULK_ENTRIES_PER_HOUR`, `429 ABUSE_LIMIT_EXCEEDED`, audit `abuse.limit_exceeded`), (2) a persistent daily per-credential quota (`DAILY_LOOKUP_QUOTA`, `DAILY_QUOTA_EXCEEDED`), and (3) for credentials with a billing account, the account-wide monthly plan quota (`monthly_usage`, `MONTHLY_QUOTA_EXCEEDED`). Daily and monthly buckets are consumed atomically together; when either is exhausted neither is charged. Details include `scope: "daily" | "monthly"`.
- **Usage dashboard:** `GET /account/usage` is account-wide for the monthly bucket and sums the session principal plus all owned API-key principals for `dailyUsed`; each credential still has its own independent daily bucket.
- **Billing (`BillingService`):** `BILLING_PROVIDER=disabled` (default) or `stripe`. Checkout creates a hosted Stripe Checkout Session only and never changes entitlements. The webhook (`POST /api/v1/billing/webhook`) verifies `Stripe-Signature` HMAC-SHA256 against the exact raw body bytes and timestamp tolerance, records the event in `billing_events` and updates `subscriptions` in the same transaction, and is idempotent on `event_id`. Only signature-verified events grant paid plans; price IDs select the plan when any `STRIPE_PRICE_*` is configured, otherwise `metadata.plan_id` is the documented fallback. Other event types are recorded for deduplication without changing entitlements.

## REST API request lifecycle

`createApp(runtime)` (`src/api/app.ts`):

```
helmet (strict self-only CSP) → request context (request ID + access log)
  → express.json (strict, size-limited, captures rawBody for webhook verification)
  → portal router (mounted at app root): GET /, /portal, /portal/, /portal/app.js, /portal/styles.css
  → /api/v1 router
      health   → GET /live, GET /ready, GET / (raw JSON; no envelope; no query)
      auth     → POST /login, /verify-otp (IP auth limiter)
                 POST /register, /verify-email, /resend-verification, /password/login,
                      /password/forgot, /password/reset (IP auth limiter)
                 POST /logout, /logout-all (auth + user session)
      search   → POST / (auth + scope search + search rate limit + abuse + quota 1)
                 POST /bulk (auth + scope bulk + bulk rate limit + abuse + quota numbers.length)
      history  → GET / (auth + scope history + history rate limit)
      api-keys → GET /, POST /, POST /:id/rotate, DELETE /:id
                 (auth + admin scope + admin rate limit)
      account  → GET /me, /usage, /sessions, /api-keys
                 DELETE /sessions/:id (admin rate limit)
                 POST /api-keys (admin rate limit), POST /api-keys/:id/rotate (admin rate limit),
                      DELETE /api-keys/:id (admin rate limit)
                 DELETE / (auth rate limit)
                 (all: auth + user session only; API keys → 401 SESSION_REQUIRED)
      plans    → GET / (public catalog)
      providers→ GET /?capability=… (public availability)
      billing  → POST /checkout (auth + user session + admin rate limit)
                 POST /webhook (signature-verified; raw JSON, no envelope)
  → not-found handler → central error handler (JSON envelope, Retry-After, WWW-Authenticate)
```

- **Security headers:** `helmet` is configured explicitly with a strict self-only Content-Security-Policy (`default-src 'self'`, `base-uri 'self'`, `script-src 'self'`, `style-src 'self'`, `img-src 'self' data:`, `font-src 'self'`, `connect-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`, `form-action 'self'`, no `upgrade-insecure-requests` so plain-HTTP local development works). `x-powered-by` is disabled. The portal ships no inline scripts, styles, or event handlers: `PORTAL_HTML`, `PORTAL_CSS`, and `PORTAL_JS` are embedded strings in `src/portal/assets.ts` served from same-origin URLs with no build-time asset copy step.
- **Portal auth model:** the portal keeps the session bearer token (`cis_…`) in `sessionStorage` only (no cookies, so no CSRF surface); it is a static same-origin app that calls the JSON API with `fetch`. It never stores API key secrets beyond the current page display and escapes all rendered values (`esc()` before `innerHTML`).
- **Formats:** every success route except health, portal, and the billing webhook validates `?format=json|xml|yaml|text|csv` strictly and rejects unknown query parameters; plans, providers, account, and history routes parse their own strict query schemas. Success responses are `{ success: true, data, meta: { requestId, timestamp } }`. JSON uses `application/json`; XML/YAML/CSV/text are rendered by the shared formatters. Errors are always JSON envelopes. Responses containing secrets or account data set `Cache-Control: no-store` (auth token/account endpoints, account routes, API-key create/rotate, checkout, health probes; portal HTML no-store, JS/CSS no-cache).
- **Authentication precedence:** `X-API-Key` header first; otherwise `Authorization: Bearer <credential>` is tried as an API key and then as a session token; malformed/missing credentials return `401 AUTHENTICATION_REQUIRED`/`INVALID_CREDENTIALS` with `WWW-Authenticate: Bearer realm="callerintel"`. Every `/account/*` and `/billing/checkout` route rejects API keys with `401 SESSION_REQUIRED`.
- **Rate limiters:** fixed-window. With `RATE_LIMIT_STORE=database` (default) each limiter is a `StorageRateLimiter` backed by atomic updates to `rate_limit_buckets`, so all instances sharing a database enforce one combined limit; `RATE_LIMIT_STORE=memory` uses per-app `FixedWindowRateLimiter`s. Headers are `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` (seconds until reset); rejections are `429` with `Retry-After`. The auth limiter keys on a keyed hash of the client IP; per-credential limiters key on `req.auth.id`. Plan-specific ceilings are passed to the limiter per request as `maxOverride = min(global, plan limit)`.
- **Request bodies** are validated with strict Zod schemas (unknown fields rejected). Malformed JSON → `400 VALIDATION_ERROR`; oversized bodies → `413 PAYLOAD_TOO_LARGE`.
- **Access logs** contain method, resolved route, status, duration, request ID, and principal ID/type only — never bodies, query strings, headers, phone numbers, emails, or tokens.

## Storage model

Both drivers implement `Storage` (`src/database/storage.interface.ts`). Migrations are applied once and recorded in `schema_migrations`; PostgreSQL additionally takes a transaction-scoped advisory lock so concurrent instances cannot race migrations. SQLite connections use WAL (for file databases), foreign keys, and a busy timeout.

| Table | Purpose | Notable columns |
| --- | --- | --- |
| `users` | Local accounts (created on first OTP verification or by email/password registration) | `identifier_hash` (unique HMAC), `identifier_masked`, `role`, `created_at`, `last_login_at`, `password_hash` (v3, scrypt), `email_verified_at` (v3) |
| `sessions` | Opaque bearer sessions | `token_hash` (PK), `user_id`, `created_at`, `expires_at`, `revoked_at`, `last_seen_at` (v2) |
| `account_tokens` | Single-use email verification / password reset tokens (v3) | `token_hash` (PK), `user_id`, `purpose`, `created_at`, `expires_at`, `consumed_at` |
| `lookup_history` | Metadata-only lookup history | `number_hash`, `number_masked`, `status`, `provider`, `confidence`, `principal_id`, `batch_id`, `request_id`, `created_at`, `expires_at` |
| `audit_events` | Security-relevant audit trail | `event_type`, `principal_id`, `request_id`, `detail_json`, `created_at`, `expires_at` |
| `usage_counters` | Persistent daily quota | `(principal_id, day)` PK, `used` |
| `monthly_usage` | Account-wide monthly plan quota (v3) | `(account_id, month)` PK, `used` |
| `api_keys` | Durable API keys (v2/v3) | `id` PK, `name`, `secret_hash` (unique HMAC), `scopes`, `created_at`, `updated_at`, `expires_at`, `revoked_at`, `last_used_at`, `owner_user_id` (v3) |
| `subscriptions` | One stored subscription per user (v3) | `user_id` PK, `plan_id`, `status`, `billing_provider`, `billing_customer_id`, `billing_subscription_id`, `current_period_start`, `current_period_end`, `cancel_at_period_end`, `created_at`, `updated_at` |
| `billing_events` | Idempotent billing webhook deduplication (v3) | `event_id` PK, `provider`, `event_type`, `account_id`, `received_at` |
| `rate_limit_buckets` | Shared fixed-window rate limits and abuse ceilings (v2) | `bucket_key` PK, `count`, `reset_at` (epoch ms) |

History and audit queries filter on `expires_at > now`; cleanup physically deletes expired rows (sessions where `expires_at <= now`, history, audit, account tokens, rate-limit buckets where `reset_at <= now`) — at startup, hourly in the API server, and manually via `runtime.cleanup()`. The return value is `{ sessions, lookupHistory, auditEvents, rateLimitBuckets }`.

**Transactions and concurrency:**

- Daily + monthly quota consumption is one atomic database transaction (`storage.consumeQuota`): SQLite uses an immediate transaction under WAL; PostgreSQL uses a transaction with row locks/upserts so concurrent requests across instances cannot over-grant quota, and a denial in one bucket charges neither.
- Rate-limit and abuse bucket consumption is atomic (SQLite immediate transaction; PostgreSQL `INSERT … ON CONFLICT` + row lock).
- Account token consumption is a conditional atomic update (`consumed_at IS NULL AND expires_at > now`), so a token can be used at most once even under concurrent requests.
- Account deletion runs in a single transaction deleting all owned rows; audit events for the account are deleted and the summary is recorded afterward with a null principal.
- Billing webhook processing inserts the `billing_events` row and upserts the subscription in one transaction; a duplicate event ID rolls back/no-ops as a duplicate.
- API-key rotation and revocation are single conditional statements so concurrent rotations cannot leave an invalid key active.
- Owner isolation: history rows are written with `principal_id` = `user:<id>` for sessions or `apiKey:<keyId>` for API keys, and `HistoryService.list` only ever queries the authenticated principal's own rows. Account-owned keys add account-wide monthly quota and dashboard aggregation without merging per-credential history.

## Output formatters

`src/formatters` provides a single `formatOutput(data, format, { xmlRoot? })` used by the SDK, CLI, export command, and API:

- **JSON** — pretty-printed, trailing newline.
- **XML** — `<?xml version="1.0" encoding="UTF-8"?>`, escaped text/attributes, safe element names, arrays as repeated `<item>` elements, `nil="true"` for null/undefined, XML 1.0 control characters stripped. CLI `search` and `bulksearch` use root `<response>`; `export` and the API use `<callerintel>`.
- **YAML** — `yaml` library output with standard quoting; a trailing newline.
- **Text** — human-readable layout tailored to lookup results, bulk reports, and history pages, including a simulated-data banner whenever provider data is simulated.
- **CSV** — CRLF line endings; tailored headers for lookup results, bulk reports, and history pages; generic flattening fallback for other objects/arrays; spreadsheet formula injection neutralized by prefixing a single quote to cells beginning with `=`, `@`, tab, CR, or `+`/`-` not followed by a digit (E.164 values like `+14155552671` stay intact).

Formatters understand the API envelope and nested result shapes, so the same function can render SDK results, CLI output, and API response bodies.

## Error model

All expected failures derive from `AppError` (`src/utils/errors.ts`) with a stable machine `code`, an HTTP `statusCode`, optional structured `details`, and optional `retryAfterSeconds`. Key codes are listed in `docs/api.md`. Unknown errors are converted to `INTERNAL_ERROR` (HTTP 500) without leaking messages; provider exceptions are converted to safe provider errors. `WWW-Authenticate` is added to `401` responses; `Retry-After` is added when `retryAfterSeconds` is present.

## Extension points

- **Custom data providers:** implement `DataProvider` (optionally `lookupWithProvider`) and pass it via `new CallerIntel({ providers: [...], provider: '<name>' })`, or inject a `providerFactory` into `ProviderPool`. The server composition root builds providers from config (`DATA_PROVIDERS` or legacy `PROVIDER*`); `TwilioLookupProvider` is exported for direct construction and injection.
- **Custom OTP providers:** implement `OtpAuthProvider` for use with `AuthService` when embedding; the stock composition root supports `development` and `http`.
- **Custom email providers:** implement `EmailProvider` and construct `AccountService` directly; the stock composition root supports `development`, `disabled`, and `http`.
- **Custom billing providers:** implement `BillingProvider` (`createCheckoutSession`, `verifyWebhook`) and extend config/factory; the stock composition root supports `disabled` and `stripe`.
- **Custom storage:** implement `Storage` to plug in another database.
- **Observers/audit:** pass `lookupObserver` and `auditService` options to `CallerIntel`.
- **Clocks:** every time-dependent component accepts a `Clock` (`src/utils/clock.ts`), which is how tests fake expiry, rate-limit windows, provider circuit cooldowns, and UTC-midnight/month quota resets.
- **Developer portal content:** `src/portal/assets.ts` exports `PORTAL_HTML`, `PORTAL_CSS`, `PORTAL_JS` as strings; update them directly and keep the no-inline-handler CSP constraint.
