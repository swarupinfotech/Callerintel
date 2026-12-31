# caller-intel

A provider-agnostic **caller identification toolkit and small SaaS platform** for TypeScript and Node.js 22+. It ships a programmatic SDK, a Commander CLI, an Express REST API, an embedded developer portal, email/password SaaS accounts with secure sessions and account-owned API keys, subscription plans with monthly quotas and plan-aware rate limits, an optional Stripe billing integration, multi-provider lookup pools with circuit breakers, bulk processing, five output formatters (JSON, XML, YAML, text, CSV), privacy-preserving storage, and tests.

> **What this is — and is not**
>
> - `caller-intel` bundles **no caller-data source, no scrapers, and no undocumented endpoints**. It only talks to data providers you configure and are authorized to use: generic HTTP providers you operate, a custom provider you inject, or the optional documented **Twilio Lookup v2 Caller Name** API with your own Twilio API key credentials. Several authorized providers can be configured in `DATA_PROVIDERS`; failover occurs only between providers you explicitly listed.
> - The bundled `mock` provider returns **synthetic data**, is always labeled `SIMULATED`, and is rejected in production configuration. It is never used as an implicit fallback.
> - It does not bypass OTP, CAPTCHA, or any upstream access control, and it is not a tool for obtaining Aadhaar, PAN, financial records, or leaked data. Caller identity results come only from the authorized provider you connect.
> - If a provider fails, the failure is reported clearly. The toolkit never invents a caller identity to fill the gap. Twilio results are real provider responses marked `simulated: false`; mock results are always marked `simulated: true`; after failover the response names the provider that actually served the lookup.
> - Paid plans are activated **only** by a signature-verified billing-provider (Stripe) webhook. Checkout never grants entitlements; billing is disabled by default (`BILLING_PROVIDER=disabled`).

---

## Table of contents

- [Features](#features)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [How it fits together](#how-it-fits-together)
- [Configuration](#configuration)
- [Authentication and accounts](#authentication-and-accounts)
- [Developer portal](#developer-portal)
- [SaaS plans and billing](#saas-plans-and-billing)
- [CLI](#cli)
- [SDK](#sdk)
- [REST API](#rest-api)
- [Bulk processing](#bulk-processing)
- [Output formats](#output-formats)
- [Providers](#providers)
- [Testing](#testing)
- [Docker and CI/CD](#docker-and-cicd)
- [Security and privacy](#security-and-privacy)
- [Project structure](#project-structure)
- [Limitations and roadmap](#limitations-and-roadmap)
- [Documentation](#documentation)
- [License](#license)

---

## Features

| Area | What you get |
| --- | --- |
| **SDK** | `CallerIntel` facade with `search()` and `bulkSearch()`, injectable `DataProvider`s, formatters, phone validation, typed errors, clock injection. Strict TypeScript types. |
| **CLI** | `callerintel login`, `logout [--all]`, `apikeys create|list|rotate|revoke`, `search <number>`, `bulksearch <file>`, `export <results.json>` with `--json/--xml/--yaml/--text/--csv`, `--format`, `--output`. |
| **REST API** | Express 5 + Helmet under `/api/v1`: liveness/readiness/detailed health, OTP and email/password authentication, account self-service (profile, usage, sessions, API keys, deletion), plans, provider availability, billing checkout + webhook, durable API-key management, single search, bulk search (≤ 30 numbers per request), owner-scoped history. Format negotiation via `?format=`. |
| **Developer portal** | Embedded single-page portal at `/portal` (also `/`): quickstart, account forms (register, verify, sign in, resend, forgot/reset password), usage dashboard, API-key create/rotate/revoke with one-time secret display, session review/revoke, account deletion, plans and checkout, provider availability, interactive API reference with "Try it" presets, error-code docs, SDK/CLI install guides. Strict self-only CSP, no inline scripts/styles, session token in `sessionStorage` (no cookies/CSRF). |
| **Phone validation** | `libphonenumber-js` (max metadata): E.164 normalization, national-format parsing with a default country, careful input sanitization. |
| **Auth** | Email/password accounts: registration, email verification, secure `scrypt` password hashing, password login, password reset (revokes all sessions), session listing/revocation, account deletion. Legacy OTP login (email or phone) through a development provider (non-production only) or an HTTP OTP provider. Opaque `cis_` bearer sessions with absolute lifetime (`SESSION_TTL_MINUTES`) and idle timeout (`SESSION_IDLE_TIMEOUT_MINUTES`), logout/logout-all. Scoped static API keys (`CALLERINTEL_API_KEYS`), admin-managed durable API keys, and account-owned API keys (create/list/rotate/revoke, plan-limited allowance, non-admin scopes only, one-time `cik_` secret). Transactional email through a `development`, `disabled`, or HTTP provider. |
| **Providers** | Multi-provider pool (`DATA_PROVIDERS` JSON) with per-provider priority, capabilities, timeouts, retries, outbound rate caps, passive health, and circuit breakers (`closed`/`open`/`half_open`), failover across configured providers with serving-provider attribution. Built-in adapters: generic HTTP provider for your own authorized service, documented Twilio Lookup v2 Caller Name adapter (API Key SID/secret, HTTP Basic), development `mock` provider, custom SDK providers. Public `/providers` availability endpoint. |
| **SaaS plans** | Four configurable tiers (`free`, `starter`, `professional`, `enterprise`) with monthly lookup quotas, active API-key allowances, and per-minute search/bulk/history/admin ceilings. Effective plan is `free` unless a subscription row is `active`. Account-wide monthly quota consumed atomically with per-credential daily quota. Usage dashboard. |
| **Billing** | Disabled by default (`BILLING_PROVIDER=disabled`). Documented Stripe integration: hosted Checkout session creation and a signature-verified (`Stripe-Signature`, raw body, timestamp tolerance) idempotent webhook that is the sole path to paid entitlements. Billing/plan webhook events recorded in `billing_events` in the same transaction as the subscription write. |
| **Bulk** | Batch size 1–30, concurrency 1–10, validation, duplicate detection with first-index tracking, per-entry error isolation, progress callbacks, JSON + CSV reports. |
| **Storage** | SQLite (`better-sqlite3`, default) or PostgreSQL (`pg`, optional). Versioned migrations (schema v3), metadata-only lookup history, audit trail, daily + monthly quotas, durable and account-owned API keys, account tokens, subscriptions, billing events, shared rate-limit/abuse buckets. |
| **Privacy** | Phone numbers and login identifiers stored only as keyed HMAC hashes plus masked display values; passwords stored only as salted `scrypt` hashes; API-key/session/account tokens stored only as keyed hashes; no caller names in history; configurable retention cleanup for sessions, history, audit events, account tokens, and rate-limit buckets; full account deletion; logs never contain bodies, query strings, raw numbers, emails, or secrets. See [docs/privacy.md](docs/privacy.md). |
| **Protection** | Per-IP auth rate limits (shared across all auth/account flows), per-credential search/bulk/history/admin rate limits capped by plan limits, shared through the database by default (`RATE_LIMIT_STORE=database`); persistent daily per-credential quota and monthly account quota (invalid and duplicate bulk entries count); hourly abuse ceilings; anti-enumeration responses; strict Zod schemas rejecting unknown fields; bounded request bodies; production guards for mock/dev/HTTP/secret settings. |
| **Ops** | Pino structured JSON logs, request IDs, `/api/v1/health/live` and `/api/v1/health/ready` probes plus detailed `/health`, graceful shutdown with bounded drain (`SHUTDOWN_GRACE_MS`), startup/hourly retention cleanup, multi-stage non-root `Dockerfile`, `docker-compose.yml` with optional PostgreSQL profile and readiness healthcheck, GitHub Actions CI (`verify`, PostgreSQL integration, Docker build), `env.production.example`, deployment/backup/rollback docs, `npm run security:scan` repository check. |

---

## Requirements

- **Node.js 22 or newer** (developed and tested on Node 24.19).
- npm (a `package-lock.json` is included; `npm ci` works).
- A C++ toolchain is only needed if npm cannot find a prebuilt `better-sqlite3` binary for your platform. The Dockerfile installs `python3 make g++` in its build stage for that reason.
- Optional: Docker / Docker Compose for containerized deployment, PostgreSQL 14+ if you choose `DATABASE_CLIENT=postgres`.

---

## Quick start

```bash
# 1. Install dependencies and build
npm install
npm run build

# 2. Create a local development configuration (synthetic mock provider, dev OTP + dev email providers)
cp .env.example .env            # PowerShell: Copy-Item .env.example .env

# Optional: generate strong secrets for HASH_SECRET / CALLERINTEL_API_KEYS
npm run generate:secrets

# 3. Run the test suite, type checks, and repository security scan
npm test
npm run typecheck:test
npm run security:scan

# 4. Start the REST API (default http://127.0.0.1:3000)
npm start
# → developer portal:   http://127.0.0.1:3000/portal
# → interactive reference + account dashboard + provider status are in the portal
# → in another terminal: node examples/api-flow.mjs

# 5. Or use the CLI (npm link exposes `callerintel` on your PATH)
npm link
callerintel login
callerintel search "+14155552671"
callerintel search "+14155552671" --json
callerintel logout
# optional: manage durable database-backed API keys
callerintel apikeys create --id demo-service --name "Demo service" --scopes search,history
callerintel apikeys list
# without npm link: node dist/cli/index.js login
```

With `.env.example` copied as-is you get a **development-only** setup:

- `PROVIDER=mock` + `ALLOW_MOCK_PROVIDER=true` → every lookup returns clearly labeled synthetic data.
- `AUTH_PROVIDER=development` → the OTP is printed to the CLI's stderr or returned as `developmentCode` by the API in non-production.
- `EMAIL_PROVIDER=development` → account verification and password-reset tokens are returned as `developmentToken` by the API in non-production (no email is sent).
- `BILLING_PROVIDER=disabled` → plans and quotas are active, but checkout and the billing webhook return `503 BILLING_NOT_CONFIGURED`.
- The API server loads `.env` from the working directory (`dotenv/config`); existing environment variables win. The CLI entry point does the same.

Starting the server with `NODE_ENV=production` and the development values fails fast with a readable list of problems, for example:

```text
CallerIntel API failed to start: Invalid configuration: HASH_SECRET: HASH_SECRET still looks like a placeholder. Generate a random secret.; ALLOW_MOCK_PROVIDER: Mock providers are not allowed in production.; PROVIDER: PROVIDER=mock is not allowed in production.; AUTH_PROVIDER: The development OTP provider is not allowed in production. Configure AUTH_PROVIDER=http.; EMAIL_PROVIDER: The development email provider is not allowed in production. Configure EMAIL_PROVIDER=http or disabled.
```

For a production template see [`env.production.example`](env.production.example) and [`docs/deployment.md`](docs/deployment.md).

**Runnable examples** (after `npm run build`):

| Example | What it shows |
| --- | --- |
| `node examples/sdk-mock-lookup.cjs` | SDK single lookups, text/CSV/JSON formatting, mock `not-found`/`error` modes. |
| `node examples/sdk-custom-provider.cjs` | Injecting your own `DataProvider`, `simulated: true` labeling, provider context. |
| `node examples/sdk-bulk.cjs` | Bulk lookups with duplicates, invalid entries, progress callbacks, CSV report. |
| `node examples/api-flow.mjs` | Full REST flow against a running dev server (health → login → verify → search → CSV → bulk → history → logout). |

---

## How it fits together

```text
CLI (Commander)   REST API + Portal (Express 5)   SDK (CallerIntel)
        \                    |                         /
         +-------------------+------------------------+
                             v
   LookupService · BulkService · HistoryService · QuotaService · AbuseService
   AccountService · AuthService · ApiKeyService · SubscriptionService · BillingService
   AuditService · Retention
                             v
   DataProvider pool: ProviderPool(ManagedProvider(HTTP | Twilio Lookup v2 | mock))
        with per-provider passive health + circuit breaker
   OtpAuthProvider (HTTP | development) · EmailProvider (development | disabled | HTTP)
   BillingProvider (disabled | Stripe)
   Storage (SQLite | PostgreSQL, migrations v1..v3) · Shared rate-limit/abuse buckets
   HMAC hashing · scrypt passwords · Formatters (JSON/XML/YAML/text/CSV)
```

All three surfaces share one composition root (`src/runtime.ts`), so lookup, hashing, history, quota, and audit behavior is identical everywhere. See [docs/architecture.md](docs/architecture.md) for the request lifecycle, storage schema, lifecycle/shutdown, and formatter details.

---

## Configuration

All settings come from environment variables. `.env.example` documents every variable with its default and valid range; [docs/configuration.md](docs/configuration.md) is the full reference. The essentials:

| Variable | Default | Notes |
| --- | --- | --- |
| `NODE_ENV` | `development` | `development`, `test`, or `production`. Production enables strict invariants below. |
| `HOST` / `PORT` | `127.0.0.1` / `3000` | REST API bind address. Use `HOST=0.0.0.0` in containers. |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`. |
| `DEFAULT_COUNTRY` | `IN` | ISO 3166-1 alpha-2 country used for national-format numbers. |
| `DATABASE_CLIENT` | `sqlite` | `sqlite` or `postgres`. `SQLITE_PATH` defaults to `./data/callerintel.db`; PostgreSQL needs `DATABASE_URL`. |
| `PROVIDER` | `http` | `mock` (explicit opt-in, non-production only), `twilio` (documented Twilio Lookup v2 Caller Name), or an alias (e.g. `acme-records`) for your HTTP provider. With `DATA_PROVIDERS`, this names the default provider entry (defaults to the first entry). |
| `DATA_PROVIDERS` | unset | Optional JSON array of independently configured authorized providers (`name`, `type`, `baseUrl`/`apiKey` or `apiKeySid`/`apiKeySecret`, `capabilities`, `priority`, `timeoutMs`, `maxRetries`, `rateLimitPerMinute`, `circuitBreaker`, …). Replaces the single-provider variables; failover runs across entries in priority order. See [docs/providers.md](docs/providers.md#12-configuring-one-or-more-providers). |
| `PROVIDER_CIRCUIT_FAILURE_THRESHOLD` / `PROVIDER_CIRCUIT_COOLDOWN_MS` / `PROVIDER_CIRCUIT_HALF_OPEN_MAX_CALLS` | `5` / `30000` / `1` | Per-provider circuit-breaker defaults (overridable per `DATA_PROVIDERS` entry): consecutive failures to open, open cooldown, concurrent half-open trial calls. |
| `SHUTDOWN_GRACE_MS` | `10000` | Milliseconds the server waits for in-flight requests on `SIGINT`/`SIGTERM` before force-closing connections and storage. |
| `PROVIDER_BASE_URL` / `PROVIDER_API_KEY` | — | Required for custom HTTP provider aliases. Calls `POST {baseUrl}/lookup`. HTTPS required in production. Rate limits, retries, and timeouts (`PROVIDER_TIMEOUT_MS`, `PROVIDER_MAX_RETRIES`, `PROVIDER_RETRY_*`, `PROVIDER_RATE_LIMIT_PER_MINUTE`) apply to HTTP and Twilio providers. |
| `TWILIO_API_KEY_SID` / `TWILIO_API_KEY_SECRET` | — | Required when `PROVIDER=twilio`. API Key SID (`SK` + 32 hex) and secret (no whitespace; ≥ 24 chars in production, ≥ 16 otherwise). HTTP Basic auth to `https://lookups.twilio.com/v2/PhoneNumbers/{E.164}?Fields=caller_name`. Never logged. |
| `TWILIO_LOOKUP_BASE_URL` | `https://lookups.twilio.com` | Optional override for proxies/tests; `https://` required in production. |
| `ALLOW_MOCK_PROVIDER` | `false` | Must be `true` to use `PROVIDER=mock`. Rejected in production. |
| `AUTH_PROVIDER` | `development` (non-prod), `http` (prod) | `development` is rejected in production. `http` requires `AUTH_PROVIDER_BASE_URL`, `AUTH_PROVIDER_API_KEY`. |
| `EMAIL_PROVIDER` | `development` (non-prod), `disabled` (prod) | `development` (in-memory; returns `developmentToken`, rejected in production), `disabled` (`503 EMAIL_PROVIDER_NOT_CONFIGURED` on register/resend/forgot), or `http` (`EMAIL_PROVIDER_BASE_URL`, `EMAIL_PROVIDER_API_KEY`, optional header/scheme/timeout/send path). `EMAIL_VERIFICATION_TTL_MINUTES` (60) and `PASSWORD_RESET_TTL_MINUTES` (30) control token lifetimes. |
| `HASH_SECRET` | — (required, ≥ 32 chars) | Keys all HMAC hashes. Placeholder-looking values are rejected in production. Generate with `npm run generate:secrets`. |
| `CALLERINTEL_API_KEYS` | empty | Static API keys: `id:secret:scope1\|scope2;id2:secret`. Secrets need ≥ 24 non-whitespace chars in production (≥ 8 otherwise). Scopes: `search`, `bulk`, `history`, `admin`; omitted scopes default to `search\|bulk\|history` (never `admin`). Durable keys are created with `callerintel apikeys create` or the admin `/api-keys` routes; account-owned keys via `/account/api-keys`. |
| `DAILY_LOOKUP_QUOTA` | `200` | Per credentialed principal, per UTC day. Bulk consumes one unit per submitted entry. Account-owned credentials also consume account-wide monthly plan quota. |
| `SESSION_TTL_MINUTES` / `SESSION_IDLE_TIMEOUT_MINUTES` | `60` / `30` | Absolute session lifetime (5–10080) and inactivity timeout (1–10080, capped at the absolute lifetime). |
| `HISTORY_RETENTION_DAYS` / `AUDIT_LOG_RETENTION_DAYS` | `30` / `90` | Expired rows are hidden immediately and physically removed by cleanup (along with expired account tokens and rate-limit buckets). |
| `RATE_LIMIT_AUTH_MAX` / `RATE_LIMIT_AUTH_WINDOW_MINUTES` | `10` / `15` | Auth endpoint requests per client IP per window: OTP login/verify, register, verify-email, resend-verification, password login/forgot/reset, and account deletion. |
| `RATE_LIMIT_SEARCH_PER_MINUTE` / `RATE_LIMIT_BULK_PER_MINUTE` / `RATE_LIMIT_HISTORY_PER_MINUTE` / `RATE_LIMIT_ADMIN_PER_MINUTE` | `60` / `10` / `60` / `30` | Global per-credential ceilings; account-owned credentials use `min(global, effective plan limit)`. Admin covers `/api-keys`, account key/session mutations, and billing checkout. |
| `RATE_LIMIT_STORE` | `database` | `database` shares rate-limit and abuse buckets across API instances through the configured database; `memory` is per-process (single-instance development/tests). |
| `ABUSE_LOOKUPS_PER_HOUR` / `ABUSE_BULK_ENTRIES_PER_HOUR` | `1000` / `5000` | Hourly abuse ceilings per principal/account (lookup units / bulk entries), enforced before quota consumption with audit `abuse.limit_exceeded`. |
| `DEFAULT_PLAN` + `PLAN_{FREE,STARTER,PROFESSIONAL,ENTERPRISE}_*` | `free`; see [Plans](#saas-plans-and-billing) | Monthly lookup quota, active API-key allowance, and per-minute search/bulk/history/admin ceilings for each tier. |
| `BILLING_PROVIDER` + `STRIPE_*` + `BILLING_*` | `disabled` | Optional `stripe` billing: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `BILLING_SUCCESS_URL`, `BILLING_CANCEL_URL` required; optional `STRIPE_PRICE_{STARTER,PROFESSIONAL,ENTERPRISE}`, `STRIPE_API_BASE_URL`, `BILLING_WEBHOOK_TOLERANCE_SECONDS` (300). No paid plan activates without a verified webhook. |
| `BULK_BATCH_SIZE` / `BULK_CONCURRENCY` / `BULK_MAX_NUMBERS` | `10` / `5` / `1000` | SDK/CLI defaults; batch size capped at 30, concurrency at 10. The REST bulk route always accepts at most 30 numbers. |

**Production invariants** (violations fail at startup with a `ConfigurationError` listing every problem; the runtime additionally rejects any simulated data provider and any `development` OTP/email provider):

- `PROVIDER=mock`, any `DATA_PROVIDERS` entry with `"type": "mock"`, `ALLOW_MOCK_PROVIDER=true`, `AUTH_PROVIDER=development`, and `EMAIL_PROVIDER=development` are rejected.
- `HASH_SECRET` must not look like a placeholder (`change-me`, `example`, `insecure`, `placeholder`, `dev-only`, `replace-me`); the same applies to Twilio and Stripe secrets.
- For a custom HTTP provider (legacy or `DATA_PROVIDERS`), base URL and API key are required. For Twilio, the API Key SID must be `SK` + 32 hex characters and the API Key Secret must be ≥ 24 non-whitespace characters and not placeholder-like.
- Data, Twilio, OTP, email, Stripe API, and billing redirect URLs must be `https://` absolute URLs without embedded credentials, query strings, or fragments (billing redirect URLs are absolute `http(s)`; HTTPS in production).
- `EMAIL_PROVIDER=http` requires `EMAIL_PROVIDER_BASE_URL` (HTTPS) and `EMAIL_PROVIDER_API_KEY`.
- `BILLING_PROVIDER=stripe` requires both Stripe secrets and both redirect URLs; HTTPS in production.
- Static API-key secrets need at least 24 characters and no whitespace; every scope must be valid.
- Blank values count as "unset" for every variable **except** `PROVIDER_AUTH_SCHEME`, `AUTH_PROVIDER_AUTH_SCHEME`, and `EMAIL_PROVIDER_AUTH_SCHEME`, where an explicitly empty value means "send the raw credential with no scheme prefix".

Secret values never appear in validation errors. Settings not listed above (retry/backoff, OTP/email provider paths and headers, body limit, proxy trust, storage pool, plan limits, CLI-only variables) are documented in [docs/configuration.md](docs/configuration.md), `.env.example`, and [`env.production.example`](env.production.example).

---

## Authentication and accounts

There are two ways to call protected API endpoints (API key or user session) and two ways to obtain a user session (email/password account or legacy OTP login). Self-service accounts live under `/api/v1/auth/*` and `/api/v1/account/*`; the developer portal uses the same endpoints. Every account route is described in full in [docs/api.md](docs/api.md#authentication--emailpassword-accounts).

### Email/password accounts

```text
POST /api/v1/auth/register             { email, password }           → 202 generic message (+ developmentToken only in dev with EMAIL_PROVIDER=development)
POST /api/v1/auth/verify-email         { token }                     → 200 verified
POST /api/v1/auth/resend-verification  { email }                     → 202 generic message
POST /api/v1/auth/password/login       { email, password }           → 200 { token: "cis_…", tokenType, expiresAt, user }
POST /api/v1/auth/password/forgot      { email }                     → 202 generic message
POST /api/v1/auth/password/reset       { token, password }           → 200 { message, revokedSessions }
```

- **Password policy:** 10–128 characters, not blank, no control characters. Passwords are stored as salted `scrypt` hashes (`scrypt$N$r$p$salt$hash`); unknown accounts and accounts without a password verify against a dummy hash so login timing does not reveal whether an email exists. A correct password on an unverified account returns `403 EMAIL_NOT_VERIFIED`; wrong password/unknown email returns the same `401 INVALID_CREDENTIALS`.
- **Email verification and reset tokens** are single-use, purpose-scoped (`cev_…` / `cpr_…`), stored only as keyed HMACs in `account_tokens`, and expire after `EMAIL_VERIFICATION_TTL_MINUTES` (60) / `PASSWORD_RESET_TTL_MINUTES` (30). Invalid, used, expired, or wrong-purpose tokens return `400 INVALID_TOKEN`. A successful password reset revokes **every** active session for the account.
- **No account enumeration:** register, resend-verification, and forgot always return the same `202` message for existing and non-existing addresses. If the HTTP email provider is down, the failure is logged (`account.email_delivery_failed`) and the answer stays generic; `developmentToken` appears only in non-production with `EMAIL_PROVIDER=development` and only when delivery succeeded. With `EMAIL_PROVIDER=disabled`, those three endpoints return `503 EMAIL_PROVIDER_NOT_CONFIGURED`.
- **Email provider:** `EMAIL_PROVIDER=development` (in-memory, non-production only), `disabled` (production default), or `http` — `POST {EMAIL_PROVIDER_BASE_URL}{EMAIL_PROVIDER_SEND_PATH}` with JSON `{ to, template: "email_verification" | "password_reset", token, expiresAt }`. Your email service composes the message and link. See [docs/providers.md](docs/providers.md#3-transactional-email-providers).
- **Session management:** `GET /account/sessions` lists active sessions using a non-reversible public ID (never the token hash) and a `current` flag; `DELETE /account/sessions/:id` revokes an owned session (revoking the current session is allowed and invalidates that token immediately). `POST /auth/logout-all` revokes all sessions.
- **Account deletion:** `DELETE /account` with body `{ "confirm": "DELETE" }` removes the user and every account-owned row (sessions, owned API keys, subscription, lookup history for the user and owned keys, audit events, monthly/daily usage, account tokens, billing events) in one transaction and returns `{ deleted, removed: { … } }`. It does **not** cancel a live Stripe subscription; cancel at Stripe first.
- **Profile and usage:** `GET /account/me` returns `{ id, identifierMasked, role, createdAt, lastLoginAt, emailVerified, emailVerifiedAt, hasPassword }`; `GET /account/usage` returns the effective plan, stored subscription, monthly usage/limit/remaining, UTC period bounds, aggregated daily usage, and plan rate limits. See [SaaS plans and billing](#saas-plans-and-billing).

### OTP login flow

```text
POST /api/v1/auth/login       { identifier }                  → challengeId + expiry (+ developmentCode in non-prod)
POST /api/v1/auth/verify-otp  { identifier, challengeId, code } → { token: "cis_…", tokenType: "Bearer", expiresAt, user }
POST /api/v1/auth/logout      Authorization: Bearer cis_…      → revokes the current session
POST /api/v1/auth/logout-all  Authorization: Bearer cis_…      → revokes every active session for the user
```

- `identifier` is an email address or a phone number (national numbers use `DEFAULT_COUNTRY`; international numbers should include `+`).
- The database stores only `HMAC(identifier)` and a masked form (`d***@example.test`, `+91******3210`). The response is the same whether or not the destination has logged in before.
- Session tokens are 32 random bytes (`cis_…`); only their HMAC is stored, with an absolute expiry (`SESSION_TTL_MINUTES`) and an idle timeout (`SESSION_IDLE_TIMEOUT_MINUTES`, default 30; each authenticated request refreshes the idle deadline). Logout revokes server-side immediately; logout-all revokes every session for that user (`revokedSessions` in the response). Expired, idle-expired, revoked, and unknown tokens all return the same `401 INVALID_CREDENTIALS`.
- **Development OTP provider** (`AUTH_PROVIDER=development`, non-production only): generates a random 6-digit code per challenge, holds a salted hash in memory with a TTL and a 5-attempt limit, and exposes the code as `developmentCode` in the API response / on CLI stderr. Because state is in memory, `login` and `verify-otp` must reach the same server process.
- **HTTP OTP provider** (`AUTH_PROVIDER=http`, required in production): calls your authorized OTP service. Wire contract:

  ```http
  POST {AUTH_PROVIDER_BASE_URL}{AUTH_PROVIDER_SEND_PATH}      # default /otp/send
  Authorization: Bearer <AUTH_PROVIDER_API_KEY>
  {"channel":"email"|"sms","destination":"user@example.com","purpose":"login"}
  → 200 {"challengeId":"ch_abc123","expiresAt":"2026-08-01T10:05:00.000Z"}   # expiresAt optional

  POST {AUTH_PROVIDER_BASE_URL}{AUTH_PROVIDER_VERIFY_PATH}    # default /otp/verify
  {"challengeId":"ch_abc123","destination":"user@example.com","code":"123456","purpose":"login"}
  → 200 {"verified":true}       # {"verified":false}, 404, or 410 mean "code not accepted"
  ```

  Your OTP provider owns expiry, attempt limits, and single-use enforcement. Redirects are refused; failures map to `AUTH_PROVIDER_UNAVAILABLE` (503), `AUTH_PROVIDER_AUTH_FAILED` (503), `AUTH_PROVIDER_RATE_LIMITED` (503), or `AUTH_PROVIDER_BAD_RESPONSE` (502). Full details: [docs/providers.md](docs/providers.md#2-otp-authentication-providers).

### Credentials for API routes

| Caller | How to authenticate | Principal for history/quota | Scopes |
| --- | --- | --- | --- |
| Static API key | `X-API-Key: <secret>` or `Authorization: Bearer <secret>` | `apiKey:<keyId>` (daily quota only; global rate limits) | From `CALLERINTEL_API_KEYS` (`search`, `bulk`, `history`, optionally `admin`) |
| Admin-created durable API key | `X-API-Key: <secret>` or `Authorization: Bearer <secret>` | `apiKey:<keyId>` (daily quota only; global rate limits) | Stored with the key at create time (`search`, `bulk`, `history`, optionally `admin`); optional `expiresAt`; `owner_user_id = null` |
| Account-owned API key | `X-API-Key: <secret>` or `Authorization: Bearer <secret>` | `apiKey:<keyId>` for history + own daily bucket; billing account `user:<ownerId>` for monthly plan quota and plan-aware rate limits | Only `search`, `bulk`, `history` (no `admin`); default all three; optional `expiresAt` |
| User session (OTP or password) | `Authorization: Bearer cis_…` | `user:<userId>` (own daily bucket + account monthly quota; plan-aware rate limits) | `search`, `bulk`, `history`; plus `admin` only when the user's database `role` is `admin` |

- Missing credentials → `401 AUTHENTICATION_REQUIRED`; bad/expired/revoked/idle-expired credentials → `401 INVALID_CREDENTIALS`; every 401 carries `WWW-Authenticate: Bearer realm="callerintel"`.
- Missing scope → `403 INSUFFICIENT_SCOPE` with `details.requiredScope`. `admin` is required for `/api/v1/api-keys` and is available to API keys explicitly granted it and to user sessions whose user has `role: "admin"` in the `users` table (roles are set directly in the database; new users are always `role: "user"`; there is no role API).
- `POST /auth/logout`, `POST /auth/logout-all`, every `/api/v1/account/*` route, and `POST /api/v1/billing/checkout` require a user session; API keys get `401 SESSION_REQUIRED`. All account responses carry `Cache-Control: no-store`.
- History is isolated per principal: an API key never sees a user's history and vice versa, and each account-owned key keeps its own `apiKey:<keyId>` history. Account-owned keys still consume the owning account's **monthly** plan quota and use plan-capped rate limits; legacy keys (static and admin-created) use only the daily quota and global limits. `GET /account/usage` aggregates daily usage across the session and all owned keys for display, while each credential's own daily bucket remains an independent hard limit.
- Provider base URLs must be absolute `http(s)` URLs without embedded credentials, query strings, or fragments (`https` in production); the provider HTTP clients refuse redirects. For custom HTTP/OTP/email providers, auth header names and schemes are configurable (default `Authorization: Bearer <key>`; set `PROVIDER_AUTH_SCHEME=`, `AUTH_PROVIDER_AUTH_SCHEME=`, or `EMAIL_PROVIDER_AUTH_SCHEME=` to send the raw key).

#### Durable API keys

Besides static keys from `CALLERINTEL_API_KEYS`, API keys can live in the database and be managed at runtime:

```bash
callerintel apikeys create --id svc-billing --name "Billing service" --scopes search,history --expires-in-days 90
callerintel apikeys list
callerintel apikeys rotate svc-billing
callerintel apikeys revoke svc-billing
```

The generated secret (`cik_` + 32 random bytes) is printed **once** at create/rotate; only its keyed HMAC hash is stored, and it cannot be retrieved later. `apikeys list` prints metadata JSON without secrets. The same lifecycle is available over REST with an `admin`-scoped API key or a `role: "admin"` user session (`GET/POST /api/v1/api-keys`, `POST /api/v1/api-keys/:id/rotate`, `DELETE /api/v1/api-keys/:id`; see [docs/api.md](docs/api.md#durable-api-keys--administrative-apiv1api-keys)); create/rotate responses carry `Cache-Control: no-store` because they contain the one-time raw secret. Static key IDs are reserved and cannot be reused for durable keys. Expired, revoked, unknown, and malformed keys all fail with the same `401`. Rotating an expired or revoked key is rejected (`409 API_KEY_EXPIRED` / `API_KEY_REVOKED`); create a new key instead. Durable keys stop working if `HASH_SECRET` is rotated. Rotate the `admin` key on a schedule and keep the number of admin keys minimal.

#### Account-owned API keys

Signed-in users manage their own keys under `/api/v1/account/api-keys` (user session required):

| Method & path | Purpose |
| --- | --- |
| `GET /account/api-keys` | List metadata for the account's own keys (`{ items, total }`); never secrets or hashes. |
| `POST /account/api-keys` | Body `{ name, scopes?, expiresAt? }` → creates a key; returns metadata + raw `secret` **once** (`201`, `Cache-Control: no-store`). `scopes` is a non-empty subset of `search`, `bulk`, `history` (default all three); `admin` is rejected. Server generates the `id`. |
| `POST /account/api-keys/:id/rotate` | Replaces the secret (new `secret` returned once); old secret stops working immediately. Revoked/expired keys → `409`. |
| `DELETE /account/api-keys/:id` | Revokes the key (idempotent); returns metadata only. |

The number of active owned keys is limited by the effective plan's `maxApiKeys` (`409 API_KEY_LIMIT_REACHED`); other users' key IDs return `404 NOT_FOUND`. Legacy admin-created keys (`owner_user_id = null`) are listed only by the admin `/api-keys` routes and are not visible in `/account/api-keys`.

### CLI sessions

`callerintel login` performs the same OTP flow locally and stores the session at `~/.callerintel/session.json` (override with `CALLERINTEL_SESSION_FILE`). The directory is created with mode `0700` and the file with mode `0600` where the OS supports POSIX modes; writes are atomic (temp file + rename). `search` and `bulksearch` validate the local expiry and the server-side session (including idle timeout) on every run, deleting stale files and asking you to log in again. `callerintel logout` always removes the local file first, then tries to revoke the session server-side; if revocation cannot run it prints a warning and still exits `0`. `callerintel logout --all` revokes every active session for the logged-in user; it only does so when the presented token is still a valid active session, so a stale or revoked local token revokes `0` sessions.

---

## Developer portal

The same Express server hosts a dependency-free, single-page developer portal at `/`, `/portal`, and `/portal/` (assets: `/portal/app.js`, `/portal/styles.css`). It is built from embedded TypeScript strings in `src/portal/assets.ts` — no separate build or asset copy step.

- **Docs and reference:** quickstart (account → sign in → API key → lookup), SDK/CLI install guides, authentication instructions (bearer session and `X-API-Key`), request/response examples, `?format=` negotiation, an interactive endpoint reference with **Try it** presets (public, session, API key, admin), plan catalog, provider availability filtered by capability, error-code reference, and endpoint list.
- **Account dashboard:** register, verify email (with development token support in local dev), sign in, resend verification, forgot/reset password, profile, usage meter (monthly plan quota, daily aggregate, plan rate limits), API-key create/rotate/revoke with a one-time secret banner, session list/revoke, account deletion, and checkout buttons for purchasable plans.
- **Security model:** the session token is kept in `sessionStorage` only (no cookies → no CSRF surface) and sent as `Authorization: Bearer`; API keys typed into "Try it" stay in page memory. Helmet sends a strict self-only CSP (`default-src 'self'`, `script-src 'self'`, `style-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`, no `upgrade-insecure-requests`); the HTML contains no inline scripts, inline styles, `style=` attributes, or `on*=` handlers; all dynamic text is escaped before rendering (`esc()`). Portal HTML is served `Cache-Control: no-store`; JS/CSS `no-cache`.
- **Formats:** the portal's interactive reference targets the JSON API under `/api/v1`; `?format=xml|yaml|text|csv` works for API clients on the routes documented in [docs/api.md](docs/api.md).

---

## SaaS plans and billing

Four plan IDs exist: `free`, `starter`, `professional`, `enterprise`. Every value is configurable; defaults:

| Plan | Monthly lookups | Active API keys | Search / min | Bulk / min | History / min | Account-admin / min |
| --- | --- | --- | --- | --- | --- | --- |
| `free` | 200 | 2 | 30 | 5 | 30 | 10 |
| `starter` | 5,000 | 5 | 60 | 10 | 60 | 30 |
| `professional` | 50,000 | 20 | 300 | 30 | 300 | 60 |
| `enterprise` | 500,000 | 100 | 1000 | 100 | 1000 | 120 |

- **Effective plan:** an account with no subscription row gets `DEFAULT_PLAN` (default `free`). An account with a stored subscription gets the stored plan **only while `status = "active"`**; `past_due`, `canceled`, and `incomplete` fall back to `free`. Usage is never reset by a plan change.
- **Quota layers:** after authentication, scope, and per-minute rate limit, lookup routes apply (1) hourly abuse ceilings, (2) daily per-credential quota (`DAILY_LOOKUP_QUOTA`, always enforced, invalid/duplicate bulk entries count), and (3) for credentials linked to an account (user sessions and account-owned API keys), the account-wide monthly plan quota (`monthly_usage`). Daily and monthly buckets are consumed atomically in one transaction; if either is exhausted neither is charged. Errors: `429 DAILY_QUOTA_EXCEEDED` or `429 MONTHLY_QUOTA_EXCEEDED` with `details: { scope: "daily" | "monthly", limit, used, requested, resetAt }`.
- **Rate limits:** account-owned credentials use `min(global RATE_LIMIT_*, plan ceiling)`; legacy static/admin keys keep global limits. Headers: `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`; rejections `429 RATE_LIMITED` with `Retry-After`.
- **Public catalog:** `GET /api/v1/plans` returns `{ defaultPlan, billing: { enabled, provider }, items: [{ id, name, monthlyLookups, maxApiKeys, rateLimits, purchaseAvailable }], total }` without credentials or price IDs. `purchaseAvailable` is true only when billing is enabled and a price is configured for that paid tier.
- **Usage dashboard:** `GET /api/v1/account/usage` returns effective `plan`, stored `subscription`, `month`, `monthlyUsed` (account-wide), `monthlyLimit`, `monthlyRemaining`, `periodStart`/`periodEnd`/`resetsAt` (UTC month bounds), `dailyUsed` (sum of today's usage across the session principal and all account-owned API keys), `dailyLimit` (`DAILY_LOOKUP_QUOTA`), `dailyRemaining`, and `rateLimits`.
- **Billing (Stripe, disabled by default):** `BILLING_PROVIDER=stripe` enables `POST /api/v1/billing/checkout` and `POST /api/v1/billing/webhook`. Checkout (`{ planId: "starter" | "professional" | "enterprise" }`) creates a hosted Stripe Checkout Session and never changes entitlements; it returns `409 BILLING_PLAN_NOT_CONFIGURED` if the tier has no configured price. The webhook verifies `Stripe-Signature` HMAC-SHA256 over the exact raw body with a configurable timestamp tolerance, records the event in `billing_events` and updates `subscriptions` in one transaction (idempotent on event ID), and is the **only** path that grants a paid plan.
- **Event handling:** only `customer.subscription.created`, `customer.subscription.updated`, and `customer.subscription.deleted` change subscriptions (Stripe `active`/`trialing` → toolkit `active`; `past_due`/`unpaid`/`paused` → `past_due`; `canceled`/`deleted`/`incomplete_expired` → `canceled`; `incomplete` → `incomplete`). Other event types (for example `checkout.session.completed`, `invoice.paid`) are recorded for deduplication without changing entitlements. When any `STRIPE_PRICE_*` is configured, the billed price ID selects the plan; `metadata.plan_id` is only a fallback when no prices are configured. Unknown prices do not upgrade an account.
- **Testing without Stripe:** `tests/phase4-billing.test.ts` and `tests/phase4-saas.test.ts` exercise the Stripe adapter and webhook against a **local stub HTTP server** and locally signed webhook payloads. No live Stripe account or real payment was used or verified in this repository; verify in Stripe test mode with your own keys before charging anyone.

Full setup, event mapping, idempotency, and limitations: [docs/billing.md](docs/billing.md).

---

## CLI

```text
Usage: callerintel [options] [command]

Options:
  -V, --version                    Print the CLI version
  -h, --help                       Display help

Commands:
  login [options]                  Log in with a one-time code
  logout [options]                 Revoke the current session (or --all sessions) and delete the local session file
  apikeys <command>                Manage durable API keys in the database (create, list, rotate, revoke)
  search [options] <number>        Look up caller information for a single phone number
  bulksearch [options] <file>      Look up caller information for many phone numbers from a file
  export [options] <results.json>  Convert saved JSON results to JSON, XML, YAML, text, or CSV

apikeys commands:
  apikeys create [--id <id>] [--name <name>] [--scopes <list>] [--expires-in-days <days>]
  apikeys list
  apikeys rotate <id>
  apikeys revoke <id>
```

Every command reads configuration from the environment (and `.env` when run through `dist/cli/index.js`). `search` and `bulksearch` require a valid CLI session. `apikeys` commands use the configured database (`SQLITE_PATH` / `DATABASE_CLIENT`) and `HASH_SECRET`; the raw secret is shown once on `create`/`rotate`, while `list` prints metadata JSON only. Full details: [docs/cli.md](docs/cli.md).

### Format options (search, bulksearch, export)

`--format <json|xml|yaml|text|csv>` and the shorthands `--json`, `--xml`, `--yaml`, `--text`, `--csv`, plus `-o, --output <file>`. Combining two format flags, or a `--format` that conflicts with a flag, is an error (`Choose only one output format flag.` / `Conflicting output formats were requested.`). With `--output`, output is written atomically (owner-only permissions where supported) and a confirmation line goes to stderr (`Wrote CSV report for 4 entries to /abs/path/report.csv`).

### `login`

```bash
callerintel login                                  # prompts: "Email address or phone number: " then "Enter verification code: "
callerintel login --identifier me@example.test     # prompts only for the code
callerintel login --identifier +919876543210 --code 123456   # fully non-interactive
```

With the development OTP provider the code is printed to **stderr**:

```text
Development OTP provider active. One-time code: 482913
(This code is shown only in non-production environments because no SMS/email transport is configured.)
```

On success (stdout):

```text
Logged in as m***@example.test.
Session expires at 2026-12-30T05:16:10.427Z.
Session stored at C:\Users\you\.callerintel\session.json (owner-only permissions where supported).
```

The session token itself is never printed.

### `search <number>`

```bash
callerintel search "+14155552671"                          # default: human-readable text
callerintel search "+14155552671" --json
callerintel search "+14155552671" --xml
callerintel search "9876543210" --default-country IN --format yaml
callerintel search "+14155552671" --csv --output lookup.csv
```

`--default-country <code>` supplies the country for national-format numbers (defaults to `DEFAULT_COUNTRY`). With `--output lookup.yaml` the format is whatever you selected; the file path is resolved to an absolute path in the confirmation message. To save JSON for later `export`, use `--json --output results.json` (or redirect stdout).

Sample text output (development mock provider — simulated data):

```text
Caller Intelligence Result
===========================
** SIMULATED DEVELOPMENT DATA - NOT A REAL CALLER IDENTITY **
Status: FOUND
Phone: +91 98765 43210 (E.164: +919876543210)
Country: India (IN)
Caller: Simulated Caller [personal]
Confidence: MEDIUM (60%)
Data timestamp: 2026-12-30T04:06:27.144Z
Provider: mock (source: Development mock provider) [SIMULATED]
Retrieved at: 2026-12-30T04:06:27.154Z
Attribution: Synthetic development data. This is not a real caller identity.
Disclaimer: Simulated development data. This is not a real caller identity and must not be used to identify anyone.
```

### `bulksearch <file>`

```bash
callerintel bulksearch examples/numbers.txt
callerintel bulksearch numbers.txt --batch-size 20 --concurrency 8 --format csv --output report.csv
callerintel bulksearch numbers.json --quiet --yaml
```

- **Input file**: plain text with one number per line (blank lines and `#` comment lines ignored), or a JSON file containing an array of strings. A UTF-8 BOM is tolerated.
- `--batch-size <1-30>` (default `BULK_BATCH_SIZE`), `--concurrency <1-10>` (default `BULK_CONCURRENCY`). The maximum number of entries per run is `BULK_MAX_NUMBERS` (default 1000); there is no `--max` flag.
- Output format defaults to **JSON**; progress lines go to **stderr** and are suppressed by `--quiet`:

  ```text
  Progress: 2/4 (50%) - found 1, not found 0, invalid 0, duplicate 1, errors 0
  Progress: 4/4 (100%) - found 2, not found 0, invalid 1, duplicate 1, errors 0
  ```

- Duplicates, invalid entries, and per-number provider failures appear in the report and never abort the run; result order matches input order.
- Output summary for `examples/numbers.txt`-style input (`--batch-size 2 --concurrency 2`): `requested 6, unique 3, success 3, notFound 0, invalid 1, duplicate 2, errors 0`.

### `export <results.json>`

```bash
callerintel export results.json                         # default: text
callerintel export results.json --yaml
callerintel export bulk-results.json --output report.csv   # format inferred from .csv
callerintel export search-response.json --xml --output search.xml
```

- Accepts the JSON output of `search`/`bulksearch`, any saved lookup object/array, or a REST API success envelope `{ "success": true, "data": ... }` (unwrapped automatically). API error envelopes (`"success": false`) are rejected with a validation error.
- Format precedence: `--format`/format flag → extension of `--output` (`.json`, `.xml`, `.yaml`/`.yml`, `.csv`, `.txt`/`.text`) → `text`.
- XML exported by `export` uses the root element `<callerintel>`.

### Exit codes and errors

| Exit code | Meaning |
| --- | --- |
| `0` | Success (including `--help`, `--version`, and `logout` / `logout --all` when only local cleanup was possible). |
| `1` | Application error (printed as `Error [CODE]: message` on stderr), unexpected CLI error, or Commander usage error (unknown command/option, missing argument). |
| `2` | Reserved for Commander usage errors that request it; current commands return `1`. |

Error format:

```text
Error [VALIDATION_ERROR]: Choose only one output format flag.
  - format: Combine at most one of --json, --xml, --yaml, --text, and --csv.
```

Provider failures are reported by code and safe message, for example `Error [PROVIDER_UNAVAILABLE]: Caller data provider could not be reached.` Stack traces are only printed for unexpected errors when `CALLERINTEL_DEBUG=true`. Full CLI reference: [docs/cli.md](docs/cli.md).

---

## SDK

```ts
import { CallerIntel, formatOutput } from 'caller-intel';

// 1. Development / demo: synthetic data, always labeled simulated.
const demo = new CallerIntel({
  provider: 'mock',
  allowMockProvider: true,
  defaultCountry: 'IN',
  mockProviderOptions: { mode: 'found' },
});

const result = await demo.search({ number: '9876543210' });
console.log(result.status);                 // 'found' | 'not_found'
console.log(result.caller?.displayName);    // 'Simulated Caller' (mock)
console.log(result.provider.simulated);     // true
console.log(formatOutput(result, 'yaml'));

// 2. Production: an authorized HTTP provider you configure.
const client = new CallerIntel({
  provider: 'acme-records',
  baseUrl: 'https://provider.example.com',
  apiKey: process.env.PROVIDER_API_KEY,
  defaultCountry: 'US',
});
const found = await client.search({ number: '(415) 555-2671' });
```

Constructor options (`CallerIntelOptions`):

| Option | Description |
| --- | --- |
| `provider` | Alias of a registered custom provider, `mock` (with `allowMockProvider`), or an HTTP provider name. Falls back to `CALLERINTEL_PROVIDER`, then the single custom provider, then `http`. The Twilio adapter is not auto-selected here; inject `new TwilioLookupProvider({ apiKeySid, apiKeySecret })` via `providers` (or use `PROVIDER=twilio` in the CLI/REST runtime). |
| `providers` | `DataProvider[]` or `Record<alias, DataProvider>` injected into the registry. |
| `baseUrl`, `apiKey`, `authHeader`, `authScheme`, `timeoutMs`, `maxRetries`, `retryBaseDelayMs`, `retryMaxDelayMs`, `rateLimitPerMinute` | HTTP provider settings; fall back to `PROVIDER_*` environment variables. |
| `allowMockProvider`, `mockProviderOptions` | Opt in to the synthetic provider (`mode: 'found' \| 'not-found' \| 'error'`, `delayMs`, `callerName`, `businessName`). Throws in `NODE_ENV=production`. |
| `defaultCountry` | Country for national-format numbers (default `IN`). Can be overridden per `search({ defaultCountry })`. |
| `bulk` | `{ batchSize, concurrency, maxNumbers }` defaults (defaults `10`, `5`, `1000`). |
| `lookupObserver`, `auditService`, `logger`, `clock` | Integration seams: persist lookup metadata, write audit events, structured logging, fake time. |

Methods:

- `client.search({ number, defaultCountry? }, context?) → Promise<LookupResult>` — `context`: `{ principalId?, requestId?, source?, signal? }`.
- `client.bulkSearch({ numbers, batchSize?, concurrency? }, context?) → Promise<BulkSearchResult>` — `context`: `{ principalId?, requestId?, source?, onProgress? }`.
- Getters: `providerName`, `providerSimulated`, `providers`.

Custom providers implement a tiny interface:

```ts
import type { DataProvider, ProviderLookupResponse } from 'caller-intel';

const myProvider: DataProvider = {
  name: 'my-directory',
  simulated: false,
  async lookup(e164, { requestId, signal }): Promise<ProviderLookupResponse> {
    const record = await myAuthorizedClient.find(e164, { requestId, signal });
    if (!record) return { found: false };
    return {
      found: true,
      caller: { name: record.name, country: record.country ?? null, region: null },
      confidence: record.confidence,                  // 0..1
      dataTimestamp: record.updatedAt ?? null,
      attribution: { source: record.source, attribution: record.attribution, url: record.url ?? null },
    };
  },
};

const client = new CallerIntel({ providers: [myProvider] });   // selected automatically (single provider)
```

Bulk with progress:

```ts
const report = await client.bulkSearch(
  { numbers: ['+919876543210', '9876543210', 'bad-entry', '+14155552671'], batchSize: 2, concurrency: 2 },
  {
    principalId: 'sdk:example',
    onProgress: (p) => console.log(`${p.processed}/${p.total} (${p.percentage}%)`, p.summary),
  },
);
console.log(report.summary);        // { requested, unique, success, notFound, invalid, duplicate, errors }
console.log(formatOutput(report, 'csv'));
```

The public SDK (`import … from 'caller-intel'`) exports the facade, all domain types, errors, provider/auth contracts and adapters (`HttpDataProvider`, `MockProvider`, `TwilioLookupProvider`, `ProviderHealthMonitor`, `ProviderPool`, `ManagedProvider`, OTP providers), `ApiKeyService`, `ApiKeyAuthenticator`, `AuthService`, `AccountService`, `SubscriptionService`, `BillingService`, `AbuseService`, plan/provider configuration types and constants, `FixedWindowRateLimiter`, `StorageRateLimiter`, `PhoneValidator`, formatters, `loadConfig`, `parseApiKeyDefinitions`, hashing/mask helpers, clocks, loggers, `parseRetryAfterMs`, and `getVersion`. Runtime/API/storage internals and HTTP route wiring remain internal to the package entry point; SaaS accounts, billing, and the portal are consumed over REST. Full reference: [docs/sdk.md](docs/sdk.md).

---

## REST API

Base path: `/api/v1`. Default development credentials: `CALLERINTEL_API_KEYS=local-dev:local-dev-only-change-me:search|bulk|history` from `.env.example`.

| Method & path | Auth | Scope | Purpose |
| --- | --- | --- | --- |
| `GET /api/v1/health` | none | — | Detailed passive health: version, uptime, database check, default provider summary and every configured provider (`name`, `default`, `simulated`, `capabilities`, `available`, `status`, circuit `state`). `503` with `status: "degraded"` if the database check fails. Never probes providers. |
| `GET /api/v1/health/live` | none | — | Liveness probe: always `200 { status: "ok", version, timestamp }` while the process serves HTTP. |
| `GET /api/v1/health/ready` | none | — | Readiness probe: `200` only when the database check passes **and** at least one caller-name provider is available (circuit not open); otherwise `503 { status: "not_ready", checks: { database, providers } }`. |
| `POST /api/v1/auth/login` | none (IP rate limit) | — | OTP login: body `{ identifier }` → challenge. |
| `POST /api/v1/auth/verify-otp` | none (IP rate limit) | — | Body `{ identifier, challengeId, code }` → bearer session. |
| `POST /api/v1/auth/register` | none (IP rate limit) | — | Email/password signup: body `{ email, password }` → `202` generic message (+ `developmentToken` in dev). |
| `POST /api/v1/auth/verify-email` | none (IP rate limit) | — | Body `{ token }` → verifies email; invalid/used/expired token → `400 INVALID_TOKEN`. |
| `POST /api/v1/auth/resend-verification` | none (IP rate limit) | — | Body `{ email }` → `202` generic message. |
| `POST /api/v1/auth/password/login` | none (IP rate limit) | — | Body `{ email, password }` → bearer session; `403 EMAIL_NOT_VERIFIED` until verified. |
| `POST /api/v1/auth/password/forgot` | none (IP rate limit) | — | Body `{ email }` → `202` generic message. |
| `POST /api/v1/auth/password/reset` | none (IP rate limit) | — | Body `{ token, password }` → resets password, revokes all sessions. |
| `POST /api/v1/auth/logout` | user session only | — | Revokes the current session. |
| `POST /api/v1/auth/logout-all` | user session only | — | Revokes every active session for the user. |
| `GET /api/v1/account/me` | user session only | — | Profile: id, masked identifier, role, timestamps, `emailVerified`, `hasPassword`. |
| `GET /api/v1/account/usage` | user session only | — | Effective plan, stored subscription, monthly usage/limit/remaining, period bounds, aggregated daily usage, plan rate limits. |
| `GET /api/v1/account/sessions` | user session only | — | Lists active sessions (`id`, timestamps, `lastSeenAt`, `current`). |
| `DELETE /api/v1/account/sessions/:id` | user session only | — | Revokes an owned session (admin rate limit). |
| `GET /api/v1/account/api-keys` | user session only | — | Lists the account's own API-key metadata. |
| `POST /api/v1/account/api-keys` | user session only | — | Body `{ name, scopes?, expiresAt? }` → creates an owned key; returns raw `secret` once (`201`, `Cache-Control: no-store`); plan `maxApiKeys` enforced. |
| `POST /api/v1/account/api-keys/:id/rotate` | user session only | — | Rotates an owned key; returns new raw `secret` once. |
| `DELETE /api/v1/account/api-keys/:id` | user session only | — | Revokes an owned key. |
| `DELETE /api/v1/account` | user session only (auth rate limit) | — | Body `{ confirm: "DELETE" }` → atomically deletes the account and all owned rows. |
| `GET /api/v1/api-keys` | API key or admin session | `admin` | Lists durable API-key metadata (`{ items, total }`); never secrets. |
| `POST /api/v1/api-keys` | API key or admin session | `admin` | Body `{ id?, name?, scopes?, expiresAt? }` → creates a durable key; returns the raw `secret` once (`Cache-Control: no-store`). |
| `POST /api/v1/api-keys/:id/rotate` | API key or admin session | `admin` | Replaces the key's secret; returns the new raw `secret` once; old secret invalid immediately. |
| `DELETE /api/v1/api-keys/:id` | API key or admin session | `admin` | Revokes a durable key. |
| `POST /api/v1/search` | API key or session | `search` | Body `{ number, defaultCountry? }` → lookup result. Costs 1 quota unit (+ hourly abuse unit). |
| `POST /api/v1/search/bulk` | API key or session | `bulk` | Body `{ numbers, batchSize?, concurrency? }`, **1–30 numbers per request**. Costs `numbers.length` quota units (+ abuse units). |
| `GET /api/v1/history` | API key or session | `history` | Query `limit` (1–100, default 20), `offset` (≥ 0, default 0), `format?` → owner-scoped metadata-only page. |
| `GET /api/v1/plans` | none | — | Public, secret-free plan catalog with `billing: { enabled, provider }` and `purchaseAvailable`. |
| `GET /api/v1/providers` | none | — | Public, secret-free provider availability (`?capability=` filter); status/circuit/passive health per provider. |
| `POST /api/v1/billing/checkout` | user session only (admin rate limit) | — | Body `{ planId: "starter" \| "professional" \| "enterprise" }` → Stripe Checkout URL; never changes entitlements. `503 BILLING_NOT_CONFIGURED` when disabled. |
| `POST /api/v1/billing/webhook` | `Stripe-Signature` | — | Signed Stripe webhook (raw body); idempotently records the event and updates subscriptions. Plain JSON response (no envelope). |

### Developer portal routes (outside `/api/v1`)

| Method & path | Response |
| --- | --- |
| `GET /`, `GET /portal`, `GET /portal/` | Developer portal HTML (`Cache-Control: no-store`). |
| `GET /portal/app.js` | Portal script (`Cache-Control: no-cache`). |
| `GET /portal/styles.css` | Portal stylesheet (`Cache-Control: no-cache`). |

Every endpoint above with a JSON body validates it with a strict Zod schema (unknown fields rejected). Full schemas, examples, and errors for each route are in [docs/api.md](docs/api.md).

### Response envelope

Every success (in JSON form):

```json
{
  "success": true,
  "data": { "...": "endpoint-specific payload" },
  "meta": { "requestId": "7c6b3413-89ce-4856-9f6c-2ba962a32737", "timestamp": "2026-12-30T04:16:10.697Z" }
}
```

Every error, in every format:

```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "The request could not be validated.",
    "details": [{ "path": "(root)", "message": "Unrecognized key: \"bogus\"" }]
  },
  "meta": { "requestId": "56d8699b-c633-4606-b513-cda90008dccf", "timestamp": "2026-12-30T04:16:10.492Z" }
}
```

`error.details` (when present), `error.retryAfterSeconds` (when present), and `meta.requestId` are the only optional fields. Unknown fields in request bodies are rejected, and routes that accept a query (`format`, plus `limit`/`offset` on `/history` and `capability` on `/providers`) reject unknown query parameters.

**Raw JSON without an envelope:** `GET /health`, `GET /health/live`, `GET /health/ready`, and `POST /billing/webhook` return plain JSON objects (not the `{ success, data, meta }` envelope). All errors still use the error envelope.

### `?format=` negotiation

Every success response except health (`/health`, `/health/live`, `/health/ready`), the portal, and `POST /billing/webhook` accepts `?format=json|xml|yaml|text|csv` (default `json`). `GET /history` and `GET /providers` validate `format` as one of their query parameters; health endpoints return raw JSON and ignore query parameters. The envelope is rendered as-is in the requested format: for example XML uses root `<callerintel>` (`Content-Type: application/xml; charset=utf-8`), CSV renders the payload columns, text renders a human-readable summary. Errors are always JSON. An unknown format or parameter → `400 VALIDATION_ERROR`. Account, auth, and portal responses that carry tokens or account data are `Cache-Control: no-store`; for non-JSON variants of key-secret responses, treat them as secrets too.

| Format | Content-Type |
| --- | --- |
| `json` | `application/json; charset=utf-8` |
| `xml` | `application/xml; charset=utf-8` |
| `yaml` | `application/yaml; charset=utf-8` |
| `text` | `text/plain; charset=utf-8` |
| `csv` | `text/csv; charset=utf-8` |

### Example: login, verify, search

```bash
curl -s -X POST http://127.0.0.1:3000/api/v1/auth/login \
  -H 'Content-Type: application/json' -d '{"identifier":"demo@example.test"}'
```

```json
{
  "success": true,
  "data": {
    "challengeId": "98b8ef96-9e75-410e-92c1-4b252feb42a3",
    "expiresAt": "2026-12-30T04:21:10.360Z",
    "channel": "email",
    "destinationMasked": "d***@example.test",
    "message": "If this destination can receive messages, a single-use verification code has been sent. It expires shortly.",
    "developmentCode": "537162"
  },
  "meta": { "requestId": "a7eb65c8-6535-4e2c-87cc-0993ad989991", "timestamp": "2026-12-30T04:16:10.363Z" }
}
```

`developmentCode` only exists with the development OTP provider (never in production). Verify:

```bash
curl -s -X POST http://127.0.0.1:3000/api/v1/auth/verify-otp \
  -H 'Content-Type: application/json' \
  -d '{"identifier":"demo@example.test","challengeId":"98b8ef96-…","code":"537162"}'
```

```json
{
  "success": true,
  "data": {
    "token": "cis_uQfRNe4uKsYqvimlTzcq2z-PYDADepJYhKj1KIiIo00",
    "tokenType": "Bearer",
    "expiresAt": "2026-12-30T05:16:10.427Z",
    "user": {
      "id": 1,
      "identifierMasked": "d***@example.test",
      "role": "user",
      "createdAt": "2026-12-30T04:16:10.427Z",
      "lastLoginAt": "2026-12-30T04:16:10.427Z"
    }
  },
  "meta": { "requestId": "e7a9036a-cd10-4732-b075-249910f08f66", "timestamp": "2026-12-30T04:16:10.433Z" }
}
```

A wrong code returns `401`:

```json
{
  "success": false,
  "error": { "code": "INVALID_OTP", "message": "Invalid or expired verification code." },
  "meta": { "requestId": "b3b041ab-3bc5-4010-a2e5-d542d4dd8eae", "timestamp": "2026-12-30T04:16:10.404Z" }
}
```

with `WWW-Authenticate: Bearer realm="callerintel"`.

Single lookup with an API key (development mock data):

```bash
curl -s -X POST http://127.0.0.1:3000/api/v1/search \
  -H 'X-API-Key: local-dev-only-change-me' \
  -H 'Content-Type: application/json' -d '{"number":"+14155552671"}'
```

```json
{
  "success": true,
  "data": {
    "status": "found",
    "phone": {
      "e164": "+14155552671",
      "international": "+1 415 555 2671",
      "nationalNumber": "4155552671",
      "countryCode": "1",
      "country": "US",
      "region": "United States"
    },
    "caller": {
      "kind": "personal",
      "displayName": "Simulated Caller",
      "name": "Simulated Caller",
      "business": null,
      "location": null
    },
    "confidence": { "score": 0.6, "level": "medium" },
    "dataTimestamp": "2026-12-30T04:16:10.678Z",
    "provider": {
      "name": "mock",
      "source": "Development mock provider",
      "attribution": "Synthetic development data. This is not a real caller identity.",
      "url": null,
      "retrievedAt": "2026-12-30T04:16:10.678Z",
      "simulated": true
    },
    "disclaimer": "Simulated development data. This is not a real caller identity and must not be used to identify anyone."
  },
  "meta": { "requestId": "7c6b3413-89ce-4856-9f6c-2ba962a32737", "timestamp": "2026-12-30T04:16:10.697Z" }
}
```

Text format of the same lookup (`?format=text`):

```text
Caller Intelligence Result
===========================
** SIMULATED DEVELOPMENT DATA - NOT A REAL CALLER IDENTITY **
Status: FOUND
Phone: +1 415 555 2671 (E.164: +14155552671)
Country: United States (US)
Caller: Simulated Caller [personal]
Confidence: MEDIUM (60%)
Data timestamp: 2026-12-30T03:51:23.236Z
Provider: mock (source: Development mock provider) [SIMULATED]
Retrieved at: 2026-12-30T03:51:23.236Z
Attribution: Synthetic development data. This is not a real caller identity.
Disclaimer: Simulated development data. This is not a real caller identity and must not be used to identify anyone.
```

XML format (`?format=xml`, history page shown):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<callerintel>
  <success>true</success>
  <data>
    <items>
      <item>
        <id>2</id>
        <numberMasked>+91******3210</numberMasked>
        <status>found</status>
        <provider>mock</provider>
        <confidence>
          <score>0.6</score>
          <level>medium</level>
        </confidence>
        <batchId>46c76350-8173-4a80-bc71-6c1b3d677716</batchId>
        <lookedUpAt>2026-12-30T04:16:10.749Z</lookedUpAt>
        <expiresAt>2027-01-29T04:16:10.749Z</expiresAt>
      </item>
    </items>
    <total>2</total>
    <limit>1</limit>
    <offset>0</offset>
  </data>
  <meta>
    <requestId>055ffb9e-c142-4a46-b289-2ce0a24d631e</requestId>
    <timestamp>2026-12-30T04:16:10.855Z</timestamp>
  </meta>
</callerintel>
```

### Rate limits, quota, and headers

| Header | When | Meaning |
| --- | --- | --- |
| `X-Request-Id` | every response | Echo of a valid inbound `X-Request-Id` (`^[A-Za-z0-9._:-]{8,128}$`) or a generated UUID. Also included in `meta.requestId`. |
| `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` | auth routes, account key/session mutations, `DELETE /account`, `/search`, `/search/bulk`, `/history`, `/api-keys`, `/billing/checkout` | Fixed-window limit, remaining permits, seconds until reset (`Reset` = seconds to reset). |
| `Retry-After` | `429` (and provider/billing errors with a known delay) | Seconds to wait. Mirrors `error.retryAfterSeconds`. |
| `WWW-Authenticate` | every `401` | `Bearer realm="callerintel"`. |
| `Cache-Control` | auth token/account responses, all `/account/*`, key create/rotate, `/billing/checkout`, health probes, portal HTML | `no-store` (portal JS/CSS `no-cache`). |
| `Content-Security-Policy` | every response | Strict self-only CSP from Helmet (see [Developer portal](#developer-portal)); `X-Powered-By` disabled. |

- **Auth IP limit**: `RATE_LIMIT_AUTH_MAX` per `RATE_LIMIT_AUTH_WINDOW_MINUTES`, shared across OTP login/verify, register, verify-email, resend-verification, password login/forgot/reset, and account deletion. IPs are stored only as keyed hashes. Configure `TRUST_PROXY` only behind a proxy you control.
- **Per-credential limits**: fixed 1-minute windows for search, bulk, history, and admin/account-management (`RATE_LIMIT_*_PER_MINUTE`). Account-owned credentials use `min(global ceiling, effective plan ceiling)`; legacy static/admin keys keep the global ceiling.
- **Shared store**: `RATE_LIMIT_STORE=database` (default) stores buckets in `rate_limit_buckets` and consumes them atomically, so multiple API instances sharing a database enforce one combined limit and counters survive restarts. `RATE_LIMIT_STORE=memory` keeps counters per process (single-instance development/tests only). Expired buckets are purged by retention cleanup.
- **Hourly abuse ceilings**: `ABUSE_LOOKUPS_PER_HOUR` (lookup units, default 1000) and `ABUSE_BULK_ENTRIES_PER_HOUR` (bulk entries, default 5000) per principal/account, applied before quota consumption → `429 ABUSE_LIMIT_EXCEEDED` with audit `abuse.limit_exceeded`.
- **Daily quota**: persistent per credentialed principal, keyed by UTC date, always stored in the database. `429 DAILY_QUOTA_EXCEEDED` carries `retryAfterSeconds` and `details: { scope: "daily", limit, used, requested, resetAt }`. A bulk request reserves `numbers.length` units before processing (duplicates and invalid entries included).
- **Monthly quota**: account-wide per UTC month (`monthly_usage`) for user sessions and account-owned API keys, consumed atomically with the daily quota. `429 MONTHLY_QUOTA_EXCEEDED` has `details: { scope: "monthly", limit, used, requested, resetAt }`. Legacy static/admin keys have no billing account and use only the daily quota.

### Error codes

| Code | HTTP | Raised when |
| --- | --- | --- |
| `VALIDATION_ERROR` | 400 | Invalid body/query/phone/identifier/code/OTP challenge/email/password policy, unknown field, malformed JSON, `free` plan at checkout, wrong account-deletion confirmation (`details` lists field paths and messages, never submitted values). |
| `INVALID_TOKEN` | 400 | Email-verification or password-reset token missing/malformed, already used, expired, or wrong purpose. |
| `AUTHENTICATION_REQUIRED` | 401 | No credentials supplied. |
| `INVALID_CREDENTIALS` | 401 | Unknown/revoked/expired API key, malformed `Authorization` header, invalid/expired/revoked/idle-expired session, or wrong email/password (or unknown account) on password login. |
| `INVALID_OTP` | 401 | Verification code rejected or expired. |
| `INVALID_SESSION` | 401 | Session was valid but its user row no longer exists. |
| `SESSION_REQUIRED` | 401 | API key used on a user-session-only route (`/auth/logout`, `/auth/logout-all`, `/account/*`, `/billing/checkout`). |
| `EMAIL_NOT_VERIFIED` | 403 | Correct password on an account whose email is not verified. |
| `INSUFFICIENT_SCOPE` | 403 | Credential lacks the required scope (`details.requiredScope`), e.g. `admin` for `/api-keys`. |
| `NOT_FOUND` | 404 | Unknown endpoint, unknown API key id on `/api-keys/:id` rotate/revoke, or unknown/not-owned/expired/revoked session or account-owned key id. |
| `API_KEY_EXISTS` | 409 | Durable API-key id already exists or is reserved by `CALLERINTEL_API_KEYS`. |
| `API_KEY_REVOKED` | 409 | Rotate attempted on a revoked API key. |
| `API_KEY_EXPIRED` | 409 | Rotate attempted on an expired API key. |
| `API_KEY_CONFLICT` | 409 | Generated secret collided with an existing hash; retry the rotation. |
| `API_KEY_LIMIT_REACHED` | 409 | Account already has the effective plan's maximum number of active owned API keys. |
| `BILLING_PLAN_NOT_CONFIGURED` | 409 | Checkout for a paid tier with no configured Stripe price ID. |
| `PAYLOAD_TOO_LARGE` | 413 | JSON body exceeds `API_BODY_LIMIT_KB`. |
| `RATE_LIMITED` | 429 | Per-IP, per-credential (global or plan ceiling), or shared database rate limit exceeded. |
| `ABUSE_LIMIT_EXCEEDED` | 429 | Hourly abuse ceiling exhausted (`details: { metric, limit, requested, resetAt }`); audited. |
| `DAILY_QUOTA_EXCEEDED` | 429 | Persistent daily lookup quota exceeded (`details.scope: "daily"`). |
| `MONTHLY_QUOTA_EXCEEDED` | 429 | Account-wide monthly plan quota exceeded (`details.scope: "monthly"`). |
| `PROVIDER_UNAVAILABLE` | 503 | Data provider unreachable, timed out, or still failing after retries. |
| `PROVIDER_RATE_LIMITED` | 503 | Data provider returned `429`. |
| `PROVIDER_AUTH_FAILED` | 503 | Data provider rejected the configured credentials (`401`/`403`); not retried. |
| `PROVIDER_BAD_RESPONSE` | 502 | Data provider returned invalid JSON, a schema mismatch, or a redirect. |
| `PROVIDER_REQUEST_REJECTED` | 502 | Data provider rejected the lookup (other `4xx`). |
| `PROVIDER_CIRCUIT_OPEN` | 503 | Single-provider circuit is open; in a pool, open providers are skipped. |
| `ALL_PROVIDERS_UNAVAILABLE` | 503 | Every caller-name candidate's circuit is open (`retryAfterSeconds` = smallest cooldown). |
| `NO_PROVIDER_AVAILABLE` | 503 | No configured provider declares the `caller_name` capability (`retryable: false`). |
| `AUTH_PROVIDER_UNAVAILABLE` | 503 | OTP provider unreachable, timed out, or `408`/`5xx`. |
| `AUTH_PROVIDER_AUTH_FAILED` | 503 | OTP provider rejected the configured credentials. |
| `AUTH_PROVIDER_RATE_LIMITED` | 503 | OTP provider returned `429`. |
| `AUTH_PROVIDER_BAD_RESPONSE` | 502 | OTP provider returned an invalid response, redirect, or unexpected status. |
| `EMAIL_PROVIDER_NOT_CONFIGURED` | 503 | Register/resend-verification/forgot while `EMAIL_PROVIDER=disabled`. |
| `BILLING_NOT_CONFIGURED` | 503 | Checkout or webhook while `BILLING_PROVIDER=disabled`. |
| `BILLING_PROVIDER_UNAVAILABLE` | 503 | Billing provider unreachable or timed out during checkout. |
| `BILLING_PROVIDER_REJECTED` | 502 | Billing provider returned non-2xx during checkout (upstream body never forwarded). |
| `BILLING_PROVIDER_BAD_RESPONSE` | 502 | Billing provider returned an unexpected checkout payload. |
| `INVALID_WEBHOOK_SIGNATURE` | 400 | Missing/malformed `Stripe-Signature` header, unsupported algorithm, or HMAC mismatch. |
| `WEBHOOK_TIMESTAMP_INVALID` | 400 | Webhook signature timestamp outside the configured tolerance. |
| `INVALID_WEBHOOK_PAYLOAD` | 400 | Raw webhook body unavailable, invalid JSON, or missing required event fields. |
| `INTERNAL_ERROR` | 500 | Unexpected failure; message is generic and details are only logged. |

Internal email-provider failure codes (`EMAIL_PROVIDER_UNAVAILABLE`, `EMAIL_PROVIDER_AUTH_FAILED`, `EMAIL_PROVIDER_RATE_LIMITED`, `EMAIL_PROVIDER_BAD_RESPONSE`, `EMAIL_PROVIDER_REQUEST_REJECTED`) are caught in account flows, logged as `account.email_delivery_failed`, and never returned to clients; the generic `202` response is preserved. Full request/response schemas: [docs/api.md](docs/api.md).

---

## Bulk processing

The SDK and CLI share one bulk engine (`BulkService`); the REST route calls the same engine with a hard cap of 30 numbers per request.

1. **Validate the request**: 1..max entries (≤ 64 chars each), `batchSize` 1–30, `concurrency` 1–10.
2. **Pre-validate every entry**, keeping input order:
   - unparseable → `status: "invalid"` with `error: { code: "INVALID_PHONE_NUMBER", message }`;
   - same normalized E.164 as an earlier valid entry (or same trimmed raw text as an earlier invalid entry) → `status: "duplicate"`, `duplicateOf: <first index>`.
3. **Batch** the unique valid entries into chunks of `batchSize` and run at most `concurrency` provider lookups at a time. Each lookup gets its own request ID; all rows share a `batchId`.
4. **Per-entry outcome**: `success`, `not_found`, or `error` (safe provider error code, message, and `retryable` when applicable). One failure never aborts the run.
5. **Progress** (`onProgress` / CLI stderr): `{ batchId, processed, total, percentage, summary }`.
6. **Report**: input order is preserved; `summary` counts `requested`, `unique`, `success`, `notFound`, `invalid`, `duplicate`, `errors`.

Example summary object:

```json
{
  "requested": 4,
  "unique": 2,
  "success": 2,
  "notFound": 0,
  "invalid": 1,
  "duplicate": 1,
  "errors": 0
}
```

Entry shapes:

```json
{ "index": 0, "input": "+919876543210", "status": "success", "phone": { "e164": "+919876543210", "...": "..." }, "result": { "status": "found", "...": "..." } }
{ "index": 1, "input": "not-a-number", "status": "invalid", "error": { "code": "INVALID_PHONE_NUMBER", "message": "Invalid phone number. Use digits with an optional leading + and common separators only." } }
{ "index": 2, "input": "+919876543210", "status": "duplicate", "duplicateOf": 0, "phone": { "e164": "+919876543210", "...": "..." } }
```

CSV bulk reports contain one row per input entry with header:

```text
index,input,status,e164,country,region,display_name,caller_kind,business_name,category,website,provider,source,confidence,confidence_level,data_timestamp,retrieved_at,simulated,error_code,error_message,duplicate_of
```

Input file for the CLI (`examples/numbers.txt`):

```text
# Sample bulk input (one number per line; blank lines and # comments are ignored)
+919876543210
+1 (415) 555-2671
+44 7911 123456
not-a-number

9876543210
```

---

## Output formats

`formatOutput(data, format, { xmlRoot? })` (and the individual `formatJson`, `formatXml`, `formatYaml`, `formatText`, `formatCsv`) powers the CLI, SDK, and API. Formatters recognize lookup results, bulk reports, history pages, and API envelopes, and include a simulated-data banner/tag whenever data is simulated.

**CSV** of a lookup (header + row):

```text
status,e164,country,region,display_name,caller_kind,business_name,category,website,provider,source,confidence,confidence_level,data_timestamp,retrieved_at,simulated,disclaimer
found,+14155552671,US,United States,Simulated Caller,personal,,,,mock,Development mock provider,0.6,medium,2026-12-30T03:51:23.166Z,2026-12-30T03:51:23.166Z,true,Simulated development data. This is not a real caller identity and must not be used to identify anyone.
```

**YAML** (single lookup, abridged):

```yaml
status: found
phone:
  e164: "+14155552671"
  international: +1 415 555 2671
  nationalNumber: "4155552671"
  countryCode: "1"
  country: US
  region: United States
caller:
  kind: personal
  displayName: Simulated Caller
  name: Simulated Caller
  business: null
  location: null
confidence:
  score: 0.6
  level: medium
provider:
  name: mock
  source: Development mock provider
  simulated: true
disclaimer: Simulated development data. This is not a real caller identity and must not be used to identify anyone.
```

**XML** of a CLI lookup uses root `<response>`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<response>
  <status>found</status>
  <phone>
    <e164>+14155552671</e164>
    ...
```

Formatter behavior worth knowing:

- **XML**: XML 1.0 control characters are stripped, text is escaped, arrays become repeated `<item>` elements, `null` becomes `<field nil="true"/>`. CLI `search`/`bulksearch` use `<response>`; `export` and the API use `<callerintel>`.
- **CSV**: CRLF line endings; cells beginning with `=`, `@`, tab, CR, or `+`/`-` not followed by a digit are prefixed with `'` to neutralize spreadsheet formula injection (E.164 values like `+14155552671` stay intact).
- **Text**: human-readable layout tailored to lookup, bulk, and history data.
- **JSON**: pretty-printed with a trailing newline.

---

## Providers

There are three independent provider contracts: **data providers** (`DataProvider`), **OTP auth providers** (`OtpAuthProvider`), and **transactional email providers** (`EmailProvider`). Every provider is explicit configuration; there is no implicit fallback to a vendor, endpoint, or `mock`. Full contracts, wire formats, error mappings, and the email provider are in [docs/providers.md](docs/providers.md).

### Multi-provider pool, failover, and circuit breakers

Set `DATA_PROVIDERS` to a JSON array to configure several independently authorized data providers:

```bash
DATA_PROVIDERS='[
  {"name":"primary-http","type":"http","baseUrl":"https://lookup.example.com","apiKey":"…","priority":10,"timeoutMs":4000,
   "capabilities":["caller_name","business_name"],"circuitBreaker":{"failureThreshold":3,"cooldownMs":20000,"halfOpenMaxCalls":1}},
  {"name":"twilio-backup","type":"twilio","apiKeySid":"SK…","apiKeySecret":"…","priority":20,"capabilities":["caller_name"]}
]'
# PROVIDER=primary-http   # optional: names the default provider (defaults to the first entry)
```

- **Ordering:** only providers declaring the `caller_name` capability are candidates. Lower `priority` runs first; the default provider wins ties, then configuration order.
- **Failover:** a provider error (after that adapter's own retries) falls through to the next candidate. A `found` or `not_found` response succeeds immediately and is never failed over. Errors with status `< 500` (for example validation) are returned immediately. If every candidate fails, the last provider error is rethrown; if all candidates were skipped because their circuits are open, the response is `503 ALL_PROVIDERS_UNAVAILABLE` with `retryAfterSeconds` = the smallest remaining cooldown. If no configured provider declares `caller_name`, lookups return `503 NO_PROVIDER_AVAILABLE` (`retryable: false`) and readiness reports `checks.providers: "unavailable"`.
- **Attribution:** `LookupService` uses `lookupWithProvider`, so the lookup result's `provider.name`, history row, audit event, and logs name the provider that actually served the lookup (for example `twilio-backup` after failover), not just the default.
- **Circuit breaker (per provider, per process):** `closed` → `open` after `PROVIDER_CIRCUIT_FAILURE_THRESHOLD` consecutive provider failures (default 5; overridable per entry via `circuitBreaker`); `open` fails fast with `503 PROVIDER_CIRCUIT_OPEN` and `retryAfterSeconds`; after `PROVIDER_CIRCUIT_COOLDOWN_MS` (default 30000) it becomes `half_open`, admits at most `PROVIDER_CIRCUIT_HALF_OPEN_MAX_CALLS` (default 1) concurrent trials, closes on a success, and reopens on any trial failure. Successful `not_found` responses count as successes. Circuit state is process-local, not persisted.
- **Capabilities:** `caller_name`, `business_name`, `line_type`, `carrier`. Defaults by type: `twilio` → `[caller_name]`; `mock` → all four; `http` → `[caller_name, business_name]`. Only `caller_name` lookups are wired into the lookup pipeline today; the other capabilities describe availability/filtering via `GET /api/v1/providers?capability=`.
- **Availability endpoint:** `GET /api/v1/providers` (public, no active provider calls, secret-free) returns `{ default, items: [{ name, type, simulated, default, capabilities, priority, available, status, circuit: { state, consecutiveFailures, totalOpened, openedAt, nextAttemptAt, lastFailureAt, lastErrorCode }, health: { … } }], total }`. `status` is `available`, `degraded` (half-open circuit or passive health degraded), or `temporarily_unavailable` (open circuit, `available: false`). An unknown capability returns `400 VALIDATION_ERROR`; a valid capability no provider declares returns an empty list.
- **No accidental mock fallback:** a `mock` entry requires `ALLOW_MOCK_PROVIDER=true` and is rejected in production; the runtime refuses to start in production if any configured provider reports `simulated: true`.

### Twilio Lookup v2 (documented, authorized provider)

Set `PROVIDER=twilio` with your own Twilio **API Key** credentials:

```bash
PROVIDER=twilio
TWILIO_API_KEY_SID=SKxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
# Supply TWILIO_API_KEY_SECRET from your secret manager (never commit it).
# Optional, default https://lookups.twilio.com (https required in production)
# TWILIO_LOOKUP_BASE_URL=https://lookups.twilio.com
```

The adapter calls the documented endpoint <https://www.twilio.com/docs/lookup/v2-api/caller-name>:

```http
GET https://lookups.twilio.com/v2/PhoneNumbers/{URL-encoded E.164}?Fields=caller_name
Authorization: Basic base64(TWILIO_API_KEY_SID:TWILIO_API_KEY_SECRET)
```

- A returned caller name becomes a `found` result (`caller.kind: "business"` when Twilio reports `caller_type: "BUSINESS"`, otherwise personal); `source` is `"Twilio Lookup v2 (Caller Name)"`, `simulated: false`, and `confidence.score` is the fixed documented constant `0.75` (`medium`) because Twilio does not return a Caller Name confidence score.
- No caller name (`valid: false`, null/blank name, or a non-null `caller_name.error_code`) becomes `not_found`; no identity is synthesized. Caller Name coverage is limited (primarily US numbers) and may be incomplete or outdated.
- `401`/`403` → `PROVIDER_AUTH_FAILED` (not retried); `408`/`429`/`5xx`/network/timeout → retried with bounded backoff (`PROVIDER_MAX_RETRIES`, `PROVIDER_RETRY_*`, `Retry-After`) then `PROVIDER_UNAVAILABLE`/`PROVIDER_RATE_LIMITED`; other `4xx` → `PROVIDER_REQUEST_REJECTED`; redirects or invalid shapes → `PROVIDER_BAD_RESPONSE`. No undocumented endpoint or fallback provider is used.
- `PROVIDER_TIMEOUT_MS`, `PROVIDER_RATE_LIMIT_PER_MINUTE`, `PROVIDER_AUTH_HEADER`/`PROVIDER_AUTH_SCHEME` (ignored for Twilio) follow the same rules as the HTTP provider below. The API key secret is sent only in the Authorization header and is never logged or returned.
- The test suite verifies this adapter against a **local stub HTTP server** (`tests/twilio.test.ts`); **no live Twilio call is made or verified in this repository** — validate with your own Twilio account before production use.
- SDK embedders inject `new TwilioLookupProvider({ apiKeySid, apiKeySecret })` explicitly (the `CallerIntel` facade does not auto-select `twilio` from `PROVIDER`).

### HTTP data provider (your authorized source)

`PROVIDER` is a short alias (e.g. `acme-records`), `PROVIDER_BASE_URL` the base URL, `PROVIDER_API_KEY` the credential.

```http
POST {PROVIDER_BASE_URL}/lookup
Content-Type: application/json
Accept: application/json
Authorization: Bearer <PROVIDER_API_KEY>     # header/scheme configurable
X-Request-Id: <request id>
X-Attempt: <1-based attempt>

{"phoneNumber":"+14155552671"}
```

The provider must answer with one of:

```json
{
  "found": true,
  "caller": {
    "name": "Jane Example",
    "business": null,
    "country": "United States",
    "region": "California"
  },
  "confidence": 0.82,
  "dataTimestamp": "2026-08-01T09:00:00.000Z",
  "attribution": { "source": "Authorized directory", "attribution": "Example terms text", "url": "https://provider.example.com/terms" }
}
```

```json
{ "found": false }
```

- `caller` must include `name` or `business.name`. `business` is `{ name, category?, website? }`. `confidence` is required when `found` is `true` (0..1 → `high` ≥ 0.8, `medium` ≥ 0.5, otherwise `low`). `dataTimestamp` must be ISO-8601 with timezone if present. Extra fields are rejected (strict schema).
- `404` → `not_found`. `408`/`429`/`5xx`/network/timeout → retried with exponential backoff + jitter, then `PROVIDER_UNAVAILABLE` (or `PROVIDER_RATE_LIMITED`, honoring `Retry-After`). `401`/`403` → `PROVIDER_AUTH_FAILED` (not retried). Other `4xx`, redirects, invalid JSON, or schema mismatches → `PROVIDER_BAD_RESPONSE` / `PROVIDER_REQUEST_REJECTED`.
- Transport protections: no redirects, 1 MiB response cap, 16 KiB request cap, per-attempt timeout, outbound per-minute rate limit, and no secrets or upstream error bodies returned to callers.
- In `NODE_ENV=production` the base URL must be HTTPS and the resolved provider must not be simulated.

Full wire contract, error mapping, and OTP provider contract: [docs/providers.md](docs/providers.md).

### Mock provider (development only)

`MockProvider` returns synthetic fixtures (`"Simulated Caller"`, confidence `0.6`, source `"Development mock provider"`) and sets `provider.simulated: true` plus the disclaimer `"Simulated development data. This is not a real caller identity and must not be used to identify anyone."` Modes: `found` (default), `not-found`, `error` (throws a retryable-looking `PROVIDER_UNAVAILABLE` to exercise failure paths). It requires explicit opt-in (`ALLOW_MOCK_PROVIDER=true` / `allowMockProvider: true`) and is rejected in production by both `loadConfig` and the `CallerIntel` constructor. In the REST API, `GET /api/v1/health` reports `provider.simulated`.

### Passive provider health

Each configured provider is wrapped in a `ProviderHealthMonitor`. `GET /api/v1/health` reports the default provider's `provider.status` (`configured` or `degraded`) and `provider.health` (`state: unobserved | healthy | degraded`, success/failure counters, `consecutiveFailures`, `lastSuccessAt`, `lastFailureAt`, sanitized `lastErrorCode`), plus a compact `providers` list for every configured provider. It is **passive**: health endpoints never call a provider, so checks cannot spend provider quota or incur Twilio Caller Name charges. A failed lookup marks that provider degraded until its next successful lookup. Only counters, timestamps, and stable error codes are tracked — never phone numbers, bodies, messages, or credentials. `GET /api/v1/health/live` is the liveness probe; `GET /api/v1/health/ready` is the readiness probe (database check + at least one caller-name provider with a non-open circuit). State is per process and not aggregated across instances.

### Transactional email provider (accounts)

`EMAIL_PROVIDER` selects how verification and password-reset tokens are delivered: `development` (in-memory, non-production only; returns `developmentToken`), `disabled` (production default; `503 EMAIL_PROVIDER_NOT_CONFIGURED`), or `http` (`POST {EMAIL_PROVIDER_BASE_URL}{EMAIL_PROVIDER_SEND_PATH}` with JSON `{ to, template, token, expiresAt }`). See [docs/providers.md](docs/providers.md#3-transactional-email-providers).

---

## Testing

```bash
npm test                  # Jest (--runInBand): 16 suites passed, 1 skipped; 282 passed, 4 skipped (~3 min on Windows)
npm run test:coverage     # same with coverage (text + lcov in coverage/)
npm run test:postgres     # live PostgreSQL integration suite; skipped unless TEST_POSTGRES_URL is set
npm run typecheck         # strict TypeScript, src
npm run typecheck:test    # strict TypeScript, tests
npm run build             # emit dist/
npm run security:scan     # lightweight repository secret/PII/source scan
npm audit                 # dependency advisory check
```

What the suite covers:

| Suite | Focus |
| --- | --- |
| `tests/phone-config.test.ts` | Phone validation/normalization, config parsing, production invariants, API key definitions, formatting/config errors. |
| `tests/auth.test.ts` | Identifier normalization, development and HTTP OTP providers, `AuthService` sessions/logout/expiry, API key authentication. |
| `tests/providers.test.ts` | Mock and HTTP providers against local stub HTTP servers: retries, `Retry-After`, timeouts, redirects, bad payloads, rate limiting, auth failures, schema strictness. |
| `tests/twilio.test.ts` | Twilio Lookup v2 adapter against a **local stub HTTP server**: URL/encoding/query/Basic auth/headers, CONSUMER/BUSINESS mapping, not-found variants, 401/403 no-retry, other 4xx, 429/5xx retry, invalid response rejection, constructor/config validation, factory/runtime/SDK/passive-health wiring. |
| `tests/formatters.test.ts` | JSON/XML/YAML/text/CSV output for lookups, bulk, history, envelopes; XML escaping and CSV injection defenses. |
| `tests/retry-and-utils.test.ts` | Retry/backoff helpers, rate limiter, hashing/masking, request IDs, clock, retry-after parsing. |
| `tests/storage.test.ts` | SQLite storage: migrations, sessions, history isolation, quotas, audit events, cleanup. |
| `tests/services.test.ts` | `LookupService`, `BulkService` ordering/dedupe/concurrency/progress, history, quotas, audit, retention, SDK facade. |
| `tests/api.test.ts` | Supertest against `createApp`: auth flow, scopes, validation, rate limits, quotas, formats, history ownership, error envelopes. |
| `tests/cli.test.ts` | In-process `runCli` with fake IO and temp SQLite/session files: login/logout, search/bulk/export formats, error messages, exit codes, provider failure reporting. |
| `tests/phase2-api.test.ts` | Passive provider health transitions, shared SQLite rate limiting across two runtimes (search/bulk/history, concurrent bursts), explicit memory-store independence, durable API-key creation/listing/`?format=` rendering/scope/expiry/rotation/revocation/audit attribution/static-key compatibility, role-based admin scope, session idle timeout, `logout-all` and stale-token protection. |
| `tests/phase2-cli.test.ts` | Subprocess E2E spawning `dist/cli/index.js`: interactive development-OTP login, search, `logout --all`, and `apikeys create/list/rotate/revoke` against a shared SQLite database. |
| `tests/phase4-accounts.test.ts` | Email/password accounts: registration, verification, password policy and `scrypt` hashing, password login, reset (revokes all sessions), anti-enumeration responses, disabled/HTTP email provider outage handling, session listing/revocation, account deletion, owned API-key lifecycle and plan key limits. |
| `tests/phase4-billing.test.ts` | Plans, subscriptions, quota layering, Stripe adapter and webhook handling against a local stub HTTP server: signature verification (bad/she stale signatures, raw body), event idempotency, plan resolution by price ID vs metadata, status downgrade, checkout creation, billing-disabled behavior. |
| `tests/phase4-providers.test.ts` | Multi-provider pool: ordering/priority/ties, capability filtering, failover, attribution of the serving provider, circuit breaker transitions (`closed`/`open`/`half_open`), `PROVIDER_CIRCUIT_OPEN`/`ALL_PROVIDERS_UNAVAILABLE`/`NO_PROVIDER_AVAILABLE`, `/providers` filtering and secret-free availability, config validation for `DATA_PROVIDERS`. |
| `tests/phase4-saas.test.ts` | Supertest end-to-end SaaS flows against a real runtime: account self-service, usage dashboard aggregation, plan-capped rate limits, daily + monthly quota atomicity and errors, abuse ceilings + audit, session/account authz boundaries, key ownership isolation, billing checkout/webhook, CSP/portal asset checks, health probes. |
| `tests/postgres.integration.test.ts` | **Requires `TEST_POSTGRES_URL`** (skipped otherwise): isolated-schema PostgreSQL parity tests for migrations v1–v3, sessions, durable/owned API-key CRUD, concurrent rate-limit buckets and quotas, transactional idempotent billing events, account token consumption, audit listing, exact account deletion counts, and retention purges. Run with `npm run test:postgres`. |

`tests/cli.test.ts` uses the real clock and temporary directories under the OS temp folder; it does not touch your home directory or a repository `.env`. `tests/phase2-cli.test.ts` requires a built `dist/` (`npm run build`). No test contacts Twilio, Stripe, an email service, an OTP service, or any other live provider; provider, email, and billing contracts are exercised against local stub servers only.

---

## Docker and CI/CD

The `Dockerfile` is a multi-stage build on `node:22-bookworm-slim`:

1. **build stage** — installs build tooling (for `better-sqlite3` fallback compilation), runs `npm ci`, copies `src`/`tsconfig.json`, runs `npm run build`, then `npm prune --omit=dev`.
2. **runtime stage** — copies `package.json`, pruned `node_modules`, `dist`, and `scripts`; runs as the non-root `node` user with `NODE_ENV=production`, `HOST=0.0.0.0`, `PORT=3000`, `SQLITE_PATH=/app/data/callerintel.db`, `SHUTDOWN_GRACE_MS=10000`; declares `VOLUME /app/data`; adds a `HEALTHCHECK` that calls the liveness probe `http://127.0.0.1:${PORT}/api/v1/health/live` using Node's built-in `fetch` (use `/api/v1/health/ready` as the orchestrator readiness probe); starts with `node dist/api/server.js`.

Because the runtime stage forces `NODE_ENV=production`, mock, development OTP, and development email providers are rejected at startup. Provide real provider/auth/email settings and secrets at run time. Two examples — Twilio Lookup v2 or your own HTTP provider:

```bash
docker build -t caller-intel:1.0.0 .

# Twilio Lookup v2 (documented Caller Name API) + admin key for durable API-key management
docker run --rm -p 3000:3000 -v callerintel-data:/app/data \
  -e HASH_SECRET="$(openssl rand -base64 48)" \
  -e CALLERINTEL_API_KEYS="app-full:<24+-char-secret>:search|bulk|history;app-admin:<24+-char-secret>:admin" \
  -e PROVIDER=twilio \
  -e TWILIO_API_KEY_SID=SKxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx \
  -e TWILIO_API_KEY_SECRET=<twilio-api-key-secret> \
  -e AUTH_PROVIDER=http \
  -e AUTH_PROVIDER_BASE_URL=https://auth.example.com \
  -e AUTH_PROVIDER_API_KEY=<otp-provider-key> \
  caller-intel:1.0.0

# Custom HTTP provider
docker run --rm -p 3000:3000 -v callerintel-data:/app/data \
  -e HASH_SECRET="$(openssl rand -base64 48)" \
  -e CALLERINTEL_API_KEYS="app-full:<24+-char-secret>:search|bulk|history" \
  -e PROVIDER=acme-records \
  -e PROVIDER_BASE_URL=https://provider.example.com \
  -e PROVIDER_API_KEY=<provider-key> \
  -e AUTH_PROVIDER=http \
  -e AUTH_PROVIDER_BASE_URL=https://auth.example.com \
  -e AUTH_PROVIDER_API_KEY=<otp-provider-key> \
  caller-intel:1.0.0
```

`docker-compose.yml` mirrors the same settings (including `TWILIO_*`, `DATA_PROVIDERS`, provider circuit settings, `SHUTDOWN_GRACE_MS`, abuse ceilings, email provider settings, plan settings, billing/Stripe settings, and `RATE_LIMIT_STORE`), runs with `init: true` and `stop_grace_period: 30s` so `SIGTERM` reaches the server's graceful shutdown, uses `/api/v1/health/ready` as the container healthcheck, and exposes an optional `postgres` service behind the `postgres` Compose profile:

```bash
cp .env.example .env    # then replace secrets and switch to production provider/auth/email values
docker compose up -d --build
# with PostgreSQL: also add to .env:
#   DATABASE_CLIENT=postgres
#   POSTGRES_PASSWORD=<strong-password>
#   DATABASE_URL=postgres://callerintel:<strong-password>@postgres:5432/callerintel
docker compose --profile postgres up -d --build
```

For a production-oriented starting point use [`env.production.example`](env.production.example) (PostgreSQL, blank secrets to fill from your secret manager, `EMAIL_PROVIDER=disabled`, `BILLING_PROVIDER=disabled`, HTTPS placeholders). Never commit a filled-in `.env` or production secret.

Notes:

- The compose file passes `provider`/`auth`/`email` variables from your `.env`; `PROVIDER_AUTH_SCHEME`, `AUTH_PROVIDER_AUTH_SCHEME`, and `EMAIL_PROVIDER_AUTH_SCHEME` use `${VAR-Bearer}` interpolation so an explicitly empty value sends the raw credential while an omitted variable defaults to `Bearer`.
- The optional `postgres` service defaults `POSTGRES_PASSWORD` to `callerintel` only so the base `docker compose up` works without PostgreSQL values; set a strong `POSTGRES_PASSWORD` and the matching `DATABASE_URL` whenever you enable the `postgres` profile.
- If your provider, OTP, or email service runs on the Docker host, uncomment the `extra_hosts` entry (`host.docker.internal:host-gateway`) and use that hostname in the base URL.
- The SQLite volume must be writable by the `node` user (the compose volume and image directory are).
- Docker is not installed in the development environment where this repository was built, so the image and compose file have not been built here; the application's production-mode startup checks and compiled server were verified directly with Node. See [docs/deployment.md](docs/deployment.md) for backup/restore, rollback, probes, migrations, and multi-instance guidance.

**CI/CD:** [`.github/workflows/ci.yml`](.github/workflows/ci.yml) defines three jobs on push/PR: `verify` (`typecheck`, `typecheck:test`, `build`, `npm test`, `security:scan`, `npm audit --omit=dev --audit-level=high`), `postgres` (PostgreSQL 17 service, `TEST_POSTGRES_URL`, `npm run test:postgres`), and `docker` (`docker build --tag caller-intel:ci .`, needs `verify`). The workflow has not been executed on GitHub from this environment; it is syntax-checked locally only.

---

## Security and privacy

- **Data minimization**: history rows contain a keyed HMAC of the E.164 number (`number_hash`), a masked display value (`+91******3210`), status, provider, confidence, principal, batch/request IDs, and timestamps. Raw numbers and caller identities are never written to history. Audit events contain pseudonymous principals and non-identifying metadata. Users store only `HMAC(identifier)`, a masked identifier, role, and timestamps — plus, for email/password accounts, a salted `scrypt` password hash (`users.password_hash`) and verification timestamps. Session tokens, static/durable/account API keys, account verification/reset tokens, and IPs are stored/compared via keyed HMAC; password hashing is salted `scrypt`, never HMAC or plaintext. Subscription and billing-event tables store provider customer/subscription IDs, plan ID, status, and Stripe event IDs; no card data ever reaches this service. Shared rate-limit/abuse buckets contain only pseudonymous keys, counts, and reset times. Full table inventory: [docs/privacy.md](docs/privacy.md).
- **Durable API keys**: `cik_` secrets (256 bits) are shown once at create/rotate and never stored in plaintext, logged, or included in audit events. Only credentials granted `admin` can manage keys: API keys explicitly configured/created with `admin`, or user sessions for users whose database `role` is `admin` (new users are always created as `user`; there is no role API). Lifecycle actions (`apikey.created`/`rotated`/`revoked`) are audited with the key ID and, for REST calls, the acting admin principal and request ID. Revoked/expired keys fail closed with the same `401` as unknown keys.
- **Sessions**: absolute TTL plus idle timeout (`SESSION_IDLE_TIMEOUT_MINUTES`, default 30); activity refreshes the idle deadline; idle-expired sessions are marked revoked. `POST /auth/logout-all` and `callerintel logout --all` revoke every session for a user. CLI `logout --all` only acts when the presented token is still valid and active, so a stale local token cannot revoke other sessions.
- **No secrets in logs or errors**: Pino logs emit JSON with request ID, method, route, status, duration, and principal ID only. Config errors list variable paths and messages, never values. Provider upstream bodies/exception messages are replaced with safe errors. Twilio API key secrets are sent only in the Basic Authorization header.
- **Input handling**: strict Zod schemas reject unknown fields; phone inputs are length-capped, control characters rejected, and separators stripped before parsing; request bodies are size-limited (`API_BODY_LIMIT_KB`); Helmet sets security headers; `x-powered-by` is disabled; defaults bind to `127.0.0.1`.
- **Abuse resistance**: per-IP auth limits, per-credential search/bulk/history/admin limits shared through the database by default (`RATE_LIMIT_STORE=database`), persistent per-principal daily quotas (invalid and duplicate bulk entries count), bulk request caps (30 via REST), login responses that do not reveal whether an identifier exists, and bulk/API history isolation per principal.
- **Retention**: sessions, lookup history, audit events, and account tokens carry `expires_at`. Expired rows are excluded from all queries and physically deleted at runtime startup, hourly in the API server, and via `runtime.cleanup()`. Expired account tokens and rate-limit buckets (`reset_at <= now`) are purged too; cleanup returns `{ sessions, lookupHistory, auditEvents, rateLimitBuckets }` (purged account-token counts are included in the `retention.cleanup_completed` log event). Retention windows are configurable (`HISTORY_RETENTION_DAYS`, `AUDIT_LOG_RETENTION_DAYS`, `EMAIL_VERIFICATION_TTL_MINUTES`, `PASSWORD_RESET_TTL_MINUTES`, `SESSION_TTL_MINUTES`).
- **Account deletion**: `DELETE /api/v1/account` (`{ confirm: "DELETE" }`, user session, auth rate limit) atomically removes the user and every account-owned row (sessions, owned API keys, subscription, lookup history for the user and owned keys, audit events, monthly/daily usage, account tokens, billing events) and returns exact removed counts. Deletion does not cancel an external Stripe subscription; cancel at Stripe first. See [docs/privacy.md](docs/privacy.md#account-deletion-and-data-subject-requests).
- **Hashing**: `HASH_SECRET` keys HMAC-SHA256 digests of login identifiers, phone numbers, session tokens, static/durable/account API keys, account verification/reset tokens, and client IPs. Inputs come from disjoint formats (email/E.164 values vs `cis_`/`cik_`/`cev_`/`cpr_`-prefixed tokens), so digests cannot be replayed across credential types; a phone number used both as a login identifier and as a lookup target yields the same digest in `users.identifier_hash` and `lookup_history.number_hash`. Rotating `HASH_SECRET` invalidates existing identifier links, history correlations, all active sessions, durable/account API keys, and pending verification/reset tokens; static `CALLERINTEL_API_KEYS` keep working. Passwords are independent of `HASH_SECRET` (salted `scrypt`).
- **CLI storage**: session file mode `0600` in a `0700` directory where supported; atomic replace; never printed. `logout` removes it first and warns if server-side revocation fails. `apikeys create`/`rotate` print the raw secret once; `list` never prints secrets.
- **Provider health and circuits**: passive only, derived from real lookup outcomes; health endpoints never probe a provider or spend quota, and expose only counters, timestamps, circuit state, and sanitized error codes. Circuit state is process-local and not aggregated across instances.
- **Billing safety**: paid entitlements change only via a signature-verified Stripe webhook (`Stripe-Signature` over the exact raw body, timestamp tolerance, idempotent event insert + subscription update in one transaction). Checkout sessions never change entitlements. Billing is disabled by default; no card data is handled.
- **Abuse and enumeration**: per-IP auth limits, plan-capped per-credential rate limits shared through the database by default, hourly abuse ceilings (`ABUSE_LOOKUPS_PER_HOUR`, `ABUSE_BULK_ENTRIES_PER_HOUR`, audited), persistent daily per-credential quotas and monthly account quotas consumed atomically, bulk request caps (30 via REST), generic anti-enumeration responses for registration/verification/reset, constant-time dummy-hash password verification for unknown accounts, and per-principal history isolation. Account-owned keys cannot be granted `admin` or managed by another user.
- **Ethics/scope guardrails**: no scraper/undocumented endpoints; optional Twilio Lookup v2 (documented API), generic HTTP providers you operate, and an inert synthetic `mock` provider only; no OTP/CAPTCHA bypass; no Aadhaar/PAN/financial/leaked-data features; synthetic data always labeled; production rejects simulated providers and development OTP/email providers. `npm run security:scan` checks the working tree (see [docs/security.md](docs/security.md#security-scanning)); it is a lightweight pattern scan, not a replacement for gitleaks/trufflehog/SAST.
- **Reverse proxy**: set `TRUST_PROXY` only when a proxy you control sets `X-Forwarded-For`; otherwise clients could spoof IPs to evade auth rate limits.

More detail: [docs/security.md](docs/security.md).

---

## Project structure

```text
caller-intel/
├── src/
│   ├── index.ts                 Public SDK entry point
│   ├── config.ts                loadConfig, parseApiKeyDefinitions, DATA_PROVIDERS, plans, billing/email config, production invariants
│   ├── runtime.ts               Composition root shared by API and CLI (provider pool, services, cleanup)
│   ├── api/                     Express app, server lifecycle/graceful shutdown, middleware, routes (health, auth, account, plans, providers, billing, search, history, api-keys, portal)
│   ├── auth/                    Email/password + OTP providers, AccountService, AuthService, ApiKeyService/ApiKeyAuthenticator, EmailProvider (development/disabled/http), identifier normalization
│   ├── billing/                 BillingProvider interface, Stripe adapter (Checkout + webhook verification), factory
│   ├── cli/                      Commander program, commands (incl. apikeys, logout --all), IO, session store, services
│   ├── database/                Storage interface, SQLite + PostgreSQL drivers, migrations (v1, v2, v3)
│   ├── formatters/              JSON, XML, YAML, text, CSV + shape detection
│   ├── portal/                  Embedded developer portal HTML/CSS/JS assets
│   ├── providers/               DataProvider interface, ProviderPool (failover + circuit breakers), HTTP + Twilio Lookup v2 + mock providers, health monitor, registry, strict schema
│   ├── services/                CallerIntel facade, lookup, bulk, history, quota, abuse, subscription, billing, audit, retention
│   ├── types/                   Domain, auth, billing, provider, bulk, config types
│   ├── utils/                   Errors, hashing, scrypt passwords, logger with redaction, retry, rate limiters (memory + storage), clock, request IDs, file writes
│   └── validators/              Phone validator, Zod request schemas
├── tests/                       Jest suites (unit, integration, supertest API, in-process + subprocess CLI, Twilio/Stripe/email stubs, SaaS flows, gated PostgreSQL)
├── examples/                    Runnable SDK, custom-provider, bulk, and REST examples + sample input
├── docs/                        Architecture, configuration, API, CLI, SDK, providers, billing, privacy, deployment, security
├── scripts/generate-secrets.mjs Secret generator (npm run generate:secrets)
├── scripts/security-scan.mjs    Dependency-free repository secret/PII/source scan (npm run security:scan)
├── .github/workflows/ci.yml     GitHub Actions: verify, PostgreSQL integration, Docker build
├── Dockerfile / docker-compose.yml / .dockerignore
├── .env.example                 Every variable, documented with dev-safe defaults
├── env.production.example       Production template (PostgreSQL, blank secrets, billing disabled)
└── package.json                 Scripts, bin, engines (Node >= 22)
```

---

## Limitations and roadmap

### Verification status in this environment

- **You must supply authorized data, OTP, and email providers for production.** No live third-party service is bundled or called by default. The development mock provider only produces synthetic data. `EMAIL_PROVIDER` defaults to `disabled` in production, so registration, resend-verification, and forgot-password return `503 EMAIL_PROVIDER_NOT_CONFIGURED` until you configure your own HTTP email service.
- **Twilio Lookup v2**: verified against a **local stub HTTP server only** — no live Twilio credentials or network call were available, so validate against your own account before production use. Caller Name coverage is limited (primarily US numbers) and may be incomplete or outdated; `not_found` means Twilio returned no caller name, not that the number has no owner. `confidence.score` is the fixed constant `0.75`. The adapter is never an implicit fallback for another provider.
- **Stripe billing**: the adapter, Checkout call, signature verification, event mapping, and idempotency are verified against a **local stub HTTP server and locally signed payloads only**. No live Stripe account, Checkout Session, or real payment was used or verified. Validate with Stripe test mode and the Stripe CLI before charging anyone.
- **Transactional email provider and OTP provider**: verified against local stub servers and test doubles only; any live delivery endpoint is your responsibility to test.
- **PostgreSQL**: the driver implements the same schema and migration/advisory-lock logic as SQLite, and `tests/postgres.integration.test.ts` covers Phase 4 parity, but the live suite is **skipped unless `TEST_POSTGRES_URL` is set**. No PostgreSQL server was available here, so the live suite was not executed (type-checked and collected as skipped). Validate against your PostgreSQL version before relying on it. The GitHub Actions `postgres` job will run it in CI.
- **Docker / Compose / GitHub Actions**: Docker was unavailable, so `docker build`, `docker compose config/up`, and the workflow were not executed. YAML files are syntax-checked locally only. Production startup checks, compiled server, and graceful shutdown were validated directly with Node.
- **Security scan**: `npm run security:scan` is a lightweight dependency-free pattern scan. `gitleaks`/`trufflehog`, SAST tooling, and hosted secret scanners were not available here; run them in CI in addition to `npm audit`.
- **Provider health and circuit state are passive and per-process**: `/api/v1/health` and `/api/v1/providers` derive state from lookups handled by that process since startup; they never probe providers and are not aggregated across instances. Readiness in one instance can differ from another. Rate limits, quotas, abuse counters, and billing events are shared through the database.
- **In-process locks**: account API-key creation is serialized per owner with an in-process lock only; the `maxApiKeys` check is not a database-level constraint under multiple instances. Treat the limit as best-effort under concurrent multi-instance key creation.
- **Development OTP/email providers keep state in-process and in-memory**, so flows must hit the same process (always true for the CLI and a single API process) and are rejected in production.
- **Billing lifecycle limitations**: account deletion does not cancel an external Stripe subscription; cancel it in Stripe first. Billing handles only subscription lifecycle events (not invoices, refunds, tax, dunning emails, or proration); Stripe is expected to collect payment and send webhooks. `STRIPE_PORTAL` / customer self-service billing portal is not implemented. When any `STRIPE_PRICE_*` is configured, events carrying an unknown price are ignored for plan resolution (no upgrade).
- **Plan changes do not reset usage**; downgrades take effect for quotas immediately but already-consumed monthly usage is retained.
- **CLI/SDK** remain single-user developer tools: accounts, plans, and owned API keys are managed over REST/portal. There is no role-management API (set `users.role = 'admin'` directly in the database); there is no MFA, email-change flow, or social login.
- **Email/phone login identifier rules** follow standard syntax checks (not full RFC 5322); deliverability is the email/OTP provider's responsibility.
- Output format details (for example YAML quoting of E.164 values) follow the underlying libraries and may quote values such as `"+14155552671"`.

### Roadmap

- Stripe Customer Portal link and invoice/receipt visibility; subscription cancellation initiated from the account dashboard.
- Live-PostgreSQL and Docker CI verification runs, plus a container image publish workflow and SBOM/signing.
- Database-level enforcement or advisory locking for per-owner API-key allowances across instances.
- Persisted/shared circuit-breaker and provider-health state, and active (opt-in) health probes.
- Role-management endpoints, MFA, email change, and organization/team accounts.
- Additional documented data-provider adapters beyond Twilio Lookup v2 and the generic HTTP provider.

---

## Documentation

- [docs/architecture.md](docs/architecture.md) — four surfaces, composition root, provider pool/circuits, account/email/billing services, lifecycle/shutdown, multi-instance matrix, pipelines, REST lifecycle, storage v3, formatters, extension points.
- [docs/configuration.md](docs/configuration.md) — every environment variable with defaults, ranges, and production rules.
- [docs/api.md](docs/api.md) — all REST endpoints (including accounts, plans, providers, billing, health), schemas, examples, headers, error codes, formats, audit/logging.
- [docs/cli.md](docs/cli.md) — commands, options, inputs, outputs, exit codes, session storage.
- [docs/sdk.md](docs/sdk.md) — `CallerIntel` options, result shapes, providers, formatters, configuration helpers.
- [docs/providers.md](docs/providers.md) — data provider pool/failover/circuits, `DataProvider`/`OtpAuthProvider`/`EmailProvider` contracts, wire protocols, error mapping.
- [docs/billing.md](docs/billing.md) — plans, quotas, Stripe Checkout and webhook flow, event mapping, configuration, limitations.
- [docs/privacy.md](docs/privacy.md) — roles, data inventory per table (v1–v3), hashing, sharing, retention, deletion, audit events.
- [docs/deployment.md](docs/deployment.md) — topology, Docker/Compose, probes, migrations, backup/restore, rollback, multi-instance, incident response.
- [docs/security.md](docs/security.md) — threat model, data minimization, auth, quotas, retention, logging, CSP/portal hardening, production checklist, limitations.

---

## License

[MIT](LICENSE)
