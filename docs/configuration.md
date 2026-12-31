# Configuration reference

All runtime configuration is read from environment variables by `loadConfig(env)` in `src/config.ts`. Both entry points (`src/api/server.ts` and `src/cli/index.ts`) import `dotenv/config`, so a `.env` file in the current working directory is loaded first; variables already present in the real environment take precedence. `.env.example` is a working development configuration that documents every variable inline. `env.production.example` is a blank-secret production template (PostgreSQL, HTTP email provider disabled by default, billing disabled by default). It is deliberately **not** named `.env.*` so it is not ignored by Git and does not trip the local-secret-file rule in `npm run security:scan`.

General rules:

- **Blank values count as unset** for every variable except `PROVIDER_AUTH_SCHEME`, `AUTH_PROVIDER_AUTH_SCHEME`, and `EMAIL_PROVIDER_AUTH_SCHEME`, where an empty value explicitly means "send the raw credential without a scheme prefix".
- Integers are validated with strict ranges; invalid values fail configuration loading with a `ConfigurationError` that lists every problem as `VARIABLE: message`. Secret values are never echoed.
- Configuration is validated once at startup. The API server prints `CallerIntel API failed to start: …` to stderr and exits `1`; the CLI prints `Error [CONFIGURATION_ERROR]: …` and exits `1`.
- Production (`NODE_ENV=production`) enables additional invariants listed in [Production checklist](#production-checklist).

## Runtime and HTTP server

| Variable | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `NODE_ENV` | `development` | `development`, `test`, `production` | Enables production invariants and selects default provider modes (`AUTH_PROVIDER=http`, `EMAIL_PROVIDER=disabled` in production; development modes elsewhere). |
| `HOST` | `127.0.0.1` | non-empty string, ≤ 255 chars | REST API bind address. Use `0.0.0.0` in containers. |
| `PORT` | `3000` | integer 1–65535 | REST API port. |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` | Pino log level for the API server (JSON logs on stdout). |
| `TRUST_PROXY` | `false` | `false`, `true`, integer 0–20 | Express `trust proxy` setting, used for client IPs in auth rate limiting. Enable only behind a reverse proxy you control. |
| `API_BODY_LIMIT_KB` | `128` | integer 1–1024 | Maximum JSON request body size in KiB. Larger bodies → `413 PAYLOAD_TOO_LARGE`. |
| `SHUTDOWN_GRACE_MS` | `10000` | integer 100–120000 | Milliseconds `SIGINT`/`SIGTERM` shutdown waits for in-flight requests before force-closing connections and storage. See [`docs/deployment.md`](deployment.md). |
| `DEFAULT_COUNTRY` | `IN` | ISO 3166-1 alpha-2 (case-insensitive), supported by libphonenumber | Country used to parse national-format numbers (lookups and phone-number login identifiers). |

## Storage

| Variable | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `DATABASE_CLIENT` | `sqlite` | `sqlite`, `postgres` | Storage backend. |
| `SQLITE_PATH` | `./data/callerintel.db` | non-empty path, ≤ 1024 chars | SQLite database file. The file and its parent directory are created automatically (use `:memory:` for an ephemeral database). |
| `DATABASE_URL` | — | `postgres://…` or `postgresql://…` | Required when `DATABASE_CLIENT=postgres`. |
| `DATABASE_SSL` | `false` | `true`, `false` | Enable TLS for PostgreSQL connections. |
| `DATABASE_POOL_MAX` | `10` | integer 1–50 | PostgreSQL pool size. |

SQLite opens file databases in WAL mode with foreign keys enabled and a busy timeout. Both drivers run the same append-only migrations (`src/database/migrations.ts`):

- **v1** — `users`, `sessions`, `lookup_history`, `audit_events`, `usage_counters`;
- **v2** — `sessions.last_seen_at`, durable `api_keys`, shared `rate_limit_buckets`;
- **v3** — `users.password_hash`, `users.email_verified_at`, `api_keys.owner_user_id`, `monthly_usage`, `subscriptions`, `billing_events`, `account_tokens`.

PostgreSQL takes a transaction-scoped advisory lock while migrating. Rate-limit, abuse-bucket, and daily+monthly quota consumption are atomic in both drivers (immediate SQLite transaction under WAL; `INSERT … ON CONFLICT` / row locks in PostgreSQL). See [`docs/deployment.md`](deployment.md) for backup/restore and migration guidance.

The default test suite does not require a live PostgreSQL server. To exercise the PostgreSQL driver against a real database, set `TEST_POSTGRES_URL` (for example `postgres://callerintel:password@127.0.0.1:5432/callerintel_test`) and run `npm run test:postgres`; the suite creates and drops an isolated schema and verifies migrations v1–v3, account tokens, owned API keys, sessions, subscriptions, transactional idempotent billing events, concurrent daily+monthly quota consumption, `sumDailyUsage`, audit listing, `deleteUserAccount`, durable API-key CRUD, concurrent rate-limit buckets, and retention purges. Without `TEST_POSTGRES_URL` those tests are skipped. (**Not executed against a live PostgreSQL in this workspace**: no `psql` or `TEST_POSTGRES_URL` was available; CI runs it against a `postgres:17-alpine` service.)

## Data providers

Two configuration styles resolve into a list of provider definitions plus one default provider name (see [`docs/providers.md`](providers.md)).

### Legacy single provider

| Variable | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `PROVIDER` | `http` | `mock`, `twilio`, or `^[a-z0-9][a-z0-9_-]{0,39}$` | `mock` selects the synthetic provider (explicit opt-in required, never in production). `twilio` selects the documented Twilio Lookup v2 Caller Name provider. Any other value is the alias of your HTTP provider and appears in results, history, and logs. When `DATA_PROVIDERS` is set, `PROVIDER` instead names the default provider entry (defaults to the first entry) and must match a definition name. |
| `PROVIDER_BASE_URL` | — | absolute `http(s)` URL, no credentials/query/fragment; `https` in production | Required when `PROVIDER` is a custom HTTP alias (not `mock` or `twilio`). The toolkit calls `POST {baseUrl}/lookup`. Trailing slashes are stripped. |
| `PROVIDER_API_KEY` | — | non-empty | Required when `PROVIDER` is a custom HTTP alias (not `mock` or `twilio`). Sent in the configured header; never logged or returned. |
| `PROVIDER_AUTH_HEADER` | `Authorization` | header name matching `[A-Za-z0-9-]+` | Header that carries the provider credential. Reserved headers (`host`, `content-length`, `content-type`, `accept`, `connection`, `transfer-encoding`) are rejected in production. |
| `PROVIDER_AUTH_SCHEME` | unset → `Bearer` for `Authorization`, raw otherwise | token matching `^[A-Za-z][A-Za-z0-9._-]*$`, or empty | Prefix placed before the credential (`Bearer <key>`). Set to an empty value to send the raw key even with `Authorization`. |
| `PROVIDER_TIMEOUT_MS` | `8000` | integer 500–60000 | Per-attempt request timeout. |
| `PROVIDER_MAX_RETRIES` | `2` | integer 0–5 | Retries for retryable failures (`408`, `429`, `5xx`, network errors, timeouts). |
| `PROVIDER_RETRY_BASE_DELAY_MS` | `250` | integer 10–10000 | Base delay for exponential backoff. |
| `PROVIDER_RETRY_MAX_DELAY_MS` | `5000` | integer 50–60000, ≥ base delay | Upper bound for backoff delays (including `Retry-After`-driven delays). |
| `PROVIDER_RATE_LIMIT_PER_MINUTE` | `60` | integer 1–60000 | Outbound per-provider-instance cap on provider requests per minute; lookups wait for capacity. |
| `ALLOW_MOCK_PROVIDER` | `false` | `true`, `false` | Explicit opt-in for `mock` providers (legacy `PROVIDER=mock` or a `DATA_PROVIDERS` `"type": "mock"` entry). Rejected in production. |
| `TWILIO_API_KEY_SID` | — | `SK` + 32 hex characters | Required when `PROVIDER=twilio` or a `twilio` `DATA_PROVIDERS` entry omits `apiKeySid`. Twilio API Key SID used as the HTTP Basic username. Never logged or returned. |
| `TWILIO_API_KEY_SECRET` | — | non-empty, no whitespace; ≥ 24 characters in production, ≥ 16 outside production | Required when `PROVIDER=twilio` or a `twilio` `DATA_PROVIDERS` entry omits `apiKeySecret`. Twilio API Key Secret used as the HTTP Basic password. Placeholder-looking values are rejected in production. |
| `TWILIO_LOOKUP_BASE_URL` | `https://lookups.twilio.com` | absolute `http(s)` URL, no credentials/query/fragment; `https` in production | Base URL for Twilio Lookup requests; override only for proxies or tests (`GET {baseUrl}/v2/PhoneNumbers/{E.164}?Fields=caller_name`). |

### Multiple providers and circuit breakers

| Variable | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `DATA_PROVIDERS` | unset | non-empty JSON array of provider definition objects | Independently configured authorized providers. When set, it replaces the single-provider variables above (entries may still fall back to the legacy Twilio/credential variables noted below). Strict schema; unknown fields, duplicate names, invalid URLs/credentials, and retry-max < retry-base are configuration errors. |
| `PROVIDER` (with `DATA_PROVIDERS`) | first entry's name | must equal an entry `name` | Default provider; wins priority ties. |
| `PROVIDER_CIRCUIT_FAILURE_THRESHOLD` | `5` | integer 1–100 | Default consecutive provider failures that open a provider's circuit. |
| `PROVIDER_CIRCUIT_COOLDOWN_MS` | `30000` | integer 100–3600000 | Default time an open circuit stays open before a half-open trial. |
| `PROVIDER_CIRCUIT_HALF_OPEN_MAX_CALLS` | `1` | integer 1–10 | Default concurrent trial calls admitted while half-open. |

`DATA_PROVIDERS` entry fields (all objects are strict; details in [`docs/providers.md`](providers.md#12-configuring-one-or-more-providers)):

| Field | Required | Default | Notes |
| --- | --- | --- | --- |
| `name` | yes | — | `[a-z0-9][a-z0-9_-]{0,39}`, unique. |
| `type` | yes | — | `http`, `twilio`, or `mock`. |
| `baseUrl` | http: yes; twilio: no | Twilio: `TWILIO_LOOKUP_BASE_URL` or `https://lookups.twilio.com` | `https` in production. |
| `apiKey` | http: yes | — | Never logged or returned. |
| `apiKeySid` / `apiKeySecret` | twilio: yes | fall back to `TWILIO_API_KEY_SID` / `TWILIO_API_KEY_SECRET` | Same validation as the legacy Twilio variables. |
| `authHeader` / `authScheme` | no | `PROVIDER_AUTH_HEADER` / `PROVIDER_AUTH_SCHEME` semantics | Ignored for `twilio` (HTTP Basic). |
| `timeoutMs`, `maxRetries`, `retryBaseDelayMs`, `retryMaxDelayMs`, `rateLimitPerMinute` | no | `PROVIDER_*` values | Same ranges as above. |
| `capabilities` | no | `twilio` → `[caller_name]`; `mock` → all four; `http` → `[caller_name, business_name]` | Non-empty subset of `caller_name`, `business_name`, `line_type`, `carrier`. |
| `priority` | no | `100` | Integer 0–1000; lower runs first; default provider wins ties. |
| `circuitBreaker` | no | `PROVIDER_CIRCUIT_*` defaults | Partial strict object `{ failureThreshold, cooldownMs, halfOpenMaxCalls }`. |

`PROVIDER_TIMEOUT_MS`, `PROVIDER_MAX_RETRIES`, `PROVIDER_RETRY_*`, `PROVIDER_RATE_LIMIT_PER_MINUTE`, and the circuit defaults apply to `twilio` as well as HTTP providers. `authHeader`/`authScheme` are ignored for `twilio`. A `mock` entry requires `ALLOW_MOCK_PROVIDER=true`, and the runtime refuses to start in production if any provider reports `simulated: true`.

## OTP authentication provider

| Variable | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `AUTH_PROVIDER` | `development` outside production; `http` in production | `development`, `http` | `development` is rejected in production. |
| `AUTH_PROVIDER_BASE_URL` | — | absolute `http(s)` URL; `https` in production | Required for `AUTH_PROVIDER=http`. |
| `AUTH_PROVIDER_API_KEY` | — | non-empty | Required for `AUTH_PROVIDER=http`. |
| `AUTH_PROVIDER_AUTH_HEADER` | `Authorization` | header name | Header carrying the OTP provider credential (same rules as the data provider). |
| `AUTH_PROVIDER_AUTH_SCHEME` | unset → `Bearer` for `Authorization`, raw otherwise | scheme token or empty | Empty sends the raw credential. |
| `AUTH_PROVIDER_TIMEOUT_MS` | `8000` | integer 500–60000 | Per-request timeout for send/verify calls. |
| `AUTH_PROVIDER_SEND_PATH` | `/otp/send` | simple absolute path (`/` + `[A-Za-z0-9._~\-/]`, no `..` or `//`) | Path appended to the base URL for sending a code. |
| `AUTH_PROVIDER_VERIFY_PATH` | `/otp/verify` | same as above | Path appended to the base URL for verifying a code. |
| `AUTH_PROVIDER_OTP_TTL_MINUTES` | `5` | integer 1–15 | Fallback challenge lifetime when the provider does not return `expiresAt`; also the lifetime used by the development provider. |

## Transactional email provider (accounts and password reset)

Used by `POST /api/v1/auth/register`, `/resend-verification`, and `/password/forgot` to deliver verification and password-reset links.

| Variable | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `EMAIL_PROVIDER` | `development` outside production; `disabled` in production | `development`, `disabled`, `http` | `development` records messages in memory and (outside production only) returns `developmentToken`; rejected in production. `disabled` makes email-dependent endpoints return `503 EMAIL_PROVIDER_NOT_CONFIGURED`. `http` calls your authorized email service. |
| `EMAIL_PROVIDER_BASE_URL` | — | absolute `http(s)` URL; `https` in production, no credentials/query/fragment | Required for `EMAIL_PROVIDER=http`. |
| `EMAIL_PROVIDER_API_KEY` | — | non-empty | Required for `EMAIL_PROVIDER=http`. |
| `EMAIL_PROVIDER_AUTH_HEADER` | `Authorization` | header name matching `[A-Za-z0-9-]+` | Header carrying the email-provider credential; reserved transport headers rejected in production. |
| `EMAIL_PROVIDER_AUTH_SCHEME` | unset → `Bearer` for `Authorization`, raw otherwise | scheme token `^[A-Za-z][A-Za-z0-9._-]*$`, or empty | Empty sends the raw credential (blank is **not** treated as unset for this variable). |
| `EMAIL_PROVIDER_TIMEOUT_MS` | `8000` | integer 500–60000 | Per-request timeout for sending an email. |
| `EMAIL_PROVIDER_SEND_PATH` | `/emails/send` | simple absolute path (same rules as OTP paths) | Path appended to the base URL (`POST {baseUrl}{sendPath}`). |
| `EMAIL_VERIFICATION_TTL_MINUTES` | `60` | integer 5–1440 | Lifetime of email verification tokens. |
| `PASSWORD_RESET_TTL_MINUTES` | `30` | integer 5–240 | Lifetime of password reset tokens. |

The HTTP email provider wire contract is `POST {EMAIL_PROVIDER_BASE_URL}{EMAIL_PROVIDER_SEND_PATH}` with JSON `{ to, template: "email_verification" | "password_reset", token, expiresAt }`; any `2xx` means accepted. Failure mapping and anti-enumeration behavior are documented in [`docs/providers.md`](providers.md#3-transactional-email-providers).

## Security, quotas, and retention

| Variable | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `HASH_SECRET` | — (required) | string, ≥ 32 characters | HMAC-SHA256 key for identifiers, phone numbers, session tokens, account tokens, and API-key lookups. In production, values containing placeholder-like words (`change-me`, `replace-me`, `dev-only`, `example`, `insecure`, `placeholder`, with optional `-`, `_`, or space) are rejected. Generate with `npm run generate:secrets`. |
| `CALLERINTEL_API_KEYS` | empty | `id:secret[:scope1\|scope2];…` | Semicolon-separated static API keys. `id` matches `[A-Za-z0-9_-]{1,64}` and must be unique. Secrets must be ≥ 24 characters with no whitespace in production (≥ 8 outside production). Scopes come from `search`, `bulk`, `history`, `admin`; omitting the scope part (or leaving it blank) grants `search\|bulk\|history`. |
| `SESSION_TTL_MINUTES` | `60` | integer 5–10080 | Bearer session lifetime (absolute). Applies to OTP and password-login sessions. |
| `SESSION_IDLE_TIMEOUT_MINUTES` | `30` | integer 1–10080 | Sessions expire after this many minutes without an authenticated request. The effective idle timeout is capped at `SESSION_TTL_MINUTES`. Idle-expired sessions are rejected and marked revoked on first use after the deadline. |
| `DAILY_LOOKUP_QUOTA` | `200` | integer 1–1000000 | Daily lookup units per credentialed principal per UTC day. A search costs 1; a bulk request costs `numbers.length` (invalid and duplicate entries included). Account-owned credentials additionally consume the account-wide monthly plan quota; legacy API keys (static keys and unowned durable keys) use only the daily quota. |
| `HISTORY_RETENTION_DAYS` | `30` | integer 1–3650 | Retention for lookup-history metadata rows. |
| `AUDIT_LOG_RETENTION_DAYS` | `90` | integer 1–3650 | Retention for audit events. |

## Rate limits and abuse ceilings (REST API)

| Variable | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `RATE_LIMIT_AUTH_MAX` | `10` | integer 1–1000 | Requests per client IP per window across `POST /auth/login`, `/verify-otp`, `/register`, `/verify-email`, `/resend-verification`, `/password/login`, `/password/forgot`, `/password/reset`, and `DELETE /account`. |
| `RATE_LIMIT_AUTH_WINDOW_MINUTES` | `15` | integer 1–1440 | Auth rate-limit window. |
| `RATE_LIMIT_SEARCH_PER_MINUTE` | `60` | integer 1–10000 | Global ceiling for `POST /search` per credential per minute. For account-owned credentials the effective ceiling is `min(this, plan.searchPerMinute)`. |
| `RATE_LIMIT_BULK_PER_MINUTE` | `10` | integer 1–1000 | Global ceiling for `POST /search/bulk` per credential per minute; effective ceiling is `min(this, plan.bulkPerMinute)` for account-owned credentials. |
| `RATE_LIMIT_HISTORY_PER_MINUTE` | `60` | integer 1–10000 | Global ceiling for `GET /history` per credential per minute; plan-capped like search. |
| `RATE_LIMIT_ADMIN_PER_MINUTE` | `30` | integer 1–10000 | Global ceiling per credential per minute for `/api-keys` management, `DELETE /account/sessions/:id`, `POST /account/api-keys`, `POST /account/api-keys/:id/rotate`, `DELETE /account/api-keys/:id`, and `POST /billing/checkout`; plan-capped (`plan.adminPerMinute`) for account-owned credentials and session-admin routes. |
| `RATE_LIMIT_STORE` | `database` | `database`, `memory` | Where fixed-window rate-limit and abuse buckets live. `database` uses the configured SQLite/PostgreSQL database so multiple API instances share one limit and buckets survive restarts; `memory` keeps counters in each process (single-instance development/tests). |
| `ABUSE_LOOKUPS_PER_HOUR` | `1000` | integer 1–10000000 | Hourly abuse ceiling (UTC hour, shared through the rate-limit store) on lookup units per principal: 1 per single search, `numbers.length` per bulk request. Exceeding it → `429 ABUSE_LIMIT_EXCEEDED` and audit `abuse.limit_exceeded`. |
| `ABUSE_BULK_ENTRIES_PER_HOUR` | `5000` | integer 1–10000000 | Hourly abuse ceiling on bulk entries per principal (`numbers.length` per bulk request). Exceeding it → `429 ABUSE_LIMIT_EXCEEDED`. |

With the default `RATE_LIMIT_STORE=database`, buckets are stored in `rate_limit_buckets` and consumed atomically, so several API instances sharing one database enforce combined limits. Bucket keys are prefixed by scope (`auth:ip:`, `search:`, `bulk:`, `history:`, `admin:`, `abuse:lookups:`, `abuse:bulk:`) and the auth IP key is a keyed hash, never a raw IP. Expired buckets (`reset_at <= now`) are removed by the hourly retention cleanup. `memory` mode uses per-process fixed windows and is not shared between instances. Daily and monthly quotas are always stored in the database and shared.

## Bulk processing

| Variable | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `BULK_BATCH_SIZE` | `10` | integer 1–30 | Numbers per internal batch for SDK-run and CLI bulk searches. `batchSize` in a request can lower or raise it within 1–30. |
| `BULK_CONCURRENCY` | `5` | integer 1–10 | In-flight provider lookups per batch. |
| `BULK_MAX_NUMBERS` | `1000` | integer 1–10000 | Maximum entries accepted by a single SDK/CLI bulk run. The REST bulk endpoint always caps a request at 30 entries regardless of this value. |

## SaaS plans

Every value is configurable; defaults are shown below. Plan IDs are fixed (`free`, `starter`, `professional`, `enterprise`). See [`docs/billing.md`](billing.md) for how the effective plan is resolved.

| Variable | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `DEFAULT_PLAN` | `free` | `free`, `starter`, `professional`, `enterprise` | Plan that applies to accounts with **no** subscription row. Accounts with a stored subscription use the stored plan only while `status = "active"`; any other stored status resolves to `free`. |
| `PLAN_FREE_MONTHLY_LOOKUPS` | `200` | integer 1–100000000 | Monthly lookup quota. |
| `PLAN_FREE_MAX_API_KEYS` | `2` | integer 0–1000 | Active account-owned API-key allowance. |
| `PLAN_FREE_SEARCH_PER_MINUTE` | `30` | integer 1–1000000 | Plan search ceiling per minute. |
| `PLAN_FREE_BULK_PER_MINUTE` | `5` | integer 1–100000 | Plan bulk ceiling per minute. |
| `PLAN_FREE_HISTORY_PER_MINUTE` | `30` | integer 1–1000000 | Plan history ceiling per minute. |
| `PLAN_FREE_ADMIN_PER_MINUTE` | `10` | integer 1–1000000 | Plan admin/account-management ceiling per minute. |
| `PLAN_STARTER_*` | `5000` / `5` / `60` / `10` / `60` / `30` | same ranges as above | `PLAN_STARTER_MONTHLY_LOOKUPS`, `_MAX_API_KEYS`, `_SEARCH_PER_MINUTE`, `_BULK_PER_MINUTE`, `_HISTORY_PER_MINUTE`, `_ADMIN_PER_MINUTE`. |
| `PLAN_PROFESSIONAL_*` | `50000` / `20` / `300` / `30` / `300` / `60` | same ranges as above | Same six variables for the `professional` plan. |
| `PLAN_ENTERPRISE_*` | `500000` / `100` / `1000` / `100` / `1000` / `120` | same ranges as above | Same six variables for the `enterprise` plan. |

## Billing (optional; disabled by default)

| Variable | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `BILLING_PROVIDER` | `disabled` | `disabled`, `stripe` | `stripe` enables hosted checkout (`POST /api/v1/billing/checkout`) and the signed webhook (`POST /api/v1/billing/webhook`). Paid plans are activated **only** by signature-verified webhook events. |
| `STRIPE_SECRET_KEY` | — | non-empty, ≤ 256 chars | Required when `BILLING_PROVIDER=stripe`. Placeholder-like values rejected in production. Secret API key; never logged or returned. |
| `STRIPE_WEBHOOK_SECRET` | — | non-empty, ≤ 256 chars | Required when `BILLING_PROVIDER=stripe`. Placeholder-like values rejected in production. Used for `Stripe-Signature` HMAC-SHA256 verification. |
| `STRIPE_API_BASE_URL` | `https://api.stripe.com` | absolute `http(s)` URL, no credentials/query/fragment; `https` in production | Stripe API base URL override (proxies/tests). |
| `STRIPE_PRICE_STARTER` | — | non-empty, ≤ 255 chars | Stripe Price ID for the `starter` plan. Used for checkout and to resolve the plan from billed prices on webhook events. |
| `STRIPE_PRICE_PROFESSIONAL` | — | non-empty, ≤ 255 chars | Stripe Price ID for `professional`. |
| `STRIPE_PRICE_ENTERPRISE` | — | non-empty, ≤ 255 chars | Stripe Price ID for `enterprise`. |
| `BILLING_SUCCESS_URL` | — | absolute `http(s)` URL; `https` in production | Required when `BILLING_PROVIDER=stripe`. Stripe Checkout success redirect. |
| `BILLING_CANCEL_URL` | — | absolute `http(s)` URL; `https` in production | Required when `BILLING_PROVIDER=stripe`. Stripe Checkout cancel redirect. |
| `BILLING_WEBHOOK_TOLERANCE_SECONDS` | `300` | integer 30–3600 | Maximum accepted age of the `Stripe-Signature` timestamp. |

When `BILLING_PROVIDER=stripe`, prices are optional: if at least one `STRIPE_PRICE_*` is configured, the subscription's billed price selects the plan and `metadata.plan_id` cannot upgrade an account; if none are configured, `metadata.plan_id` is the fallback. Without a price for a paid tier, checkout for that tier returns `409 BILLING_PLAN_NOT_CONFIGURED` and `/plans` reports `purchaseAvailable: false`. Full setup and event mapping are in [`docs/billing.md`](billing.md).

## CLI-only settings

These variables are read by the CLI directly and are not part of `loadConfig`.

| Variable | Default | Description |
| --- | --- | --- |
| `CALLERINTEL_SESSION_FILE` | `~/.callerintel/session.json` (`%USERPROFILE%\.callerintel\session.json` on Windows) | Location of the stored CLI session. Relative paths resolve against the current working directory. Created with owner-only permissions where supported. |
| `CALLERINTEL_CLI_LOG_LEVEL` | `silent` | Pino level for CLI logs written to stderr; stdout is reserved for results. |
| `CALLERINTEL_DEBUG` | unset | Set to `true` to print stack traces for unexpected (non-`AppError`) CLI errors. Application errors never print stacks. |

## SDK-only convenience variable

| Variable | Default | Description |
| --- | --- | --- |
| `CALLERINTEL_PROVIDER` | unset | Default provider alias for `new CallerIntel()` when the `provider` option is omitted. The server and CLI ignore it and use `PROVIDER`. |

The SDK also reads `PROVIDER_BASE_URL`, `PROVIDER_API_KEY`, `PROVIDER_AUTH_HEADER`, `PROVIDER_AUTH_SCHEME`, `PROVIDER_TIMEOUT_MS`, `PROVIDER_MAX_RETRIES`, `PROVIDER_RETRY_BASE_DELAY_MS`, `PROVIDER_RETRY_MAX_DELAY_MS`, `PROVIDER_RATE_LIMIT_PER_MINUTE`, `ALLOW_MOCK_PROVIDER`, and `NODE_ENV` as fallbacks for constructor options. One difference from `loadConfig`: the SDK treats an empty `PROVIDER_AUTH_SCHEME` environment value as unset (default `Bearer` for `Authorization`); to send a raw credential from the SDK, pass the constructor option `authScheme: ''` explicitly. The `CallerIntel` facade does not select the `twilio` adapter from `PROVIDER`; embedders who want Twilio through the SDK construct and inject `TwilioLookupProvider` explicitly (see [docs/sdk.md](sdk.md#twilio-lookup-provider)). See [docs/sdk.md](sdk.md).

## Production checklist

With `NODE_ENV=production`, `loadConfig` enforces all of the following (in addition to the range checks above). `createRuntime` adds a second layer: it rejects any data provider reporting `simulated: true` and any `development` OTP or email provider.

- `HASH_SECRET` is present, at least 32 characters, and not placeholder-like.
- `ALLOW_MOCK_PROVIDER` is not `true`, and no provider is `mock` (legacy `PROVIDER=mock` or a `DATA_PROVIDERS` entry with `"type": "mock"`).
- With `DATA_PROVIDERS`: the array is valid JSON, non-empty, every entry passes schema validation, names are unique, `PROVIDER` (if set) names an entry, URL and credential rules below apply to each entry, and every `baseUrl` is `https://`.
- Without `DATA_PROVIDERS`, for a custom HTTP provider (`PROVIDER` neither `mock` nor `twilio`), `PROVIDER_BASE_URL` and `PROVIDER_API_KEY` are set and the URL is `https://`.
- For `twilio` (legacy or `DATA_PROVIDERS`): `TWILIO_API_KEY_SID` matches `SK` + 32 hex characters and `TWILIO_API_KEY_SECRET` is at least 24 non-whitespace characters and not placeholder-like (per-entry `apiKeySid`/`apiKeySecret` override the legacy variables; `https` required for the lookup base URL).
- `AUTH_PROVIDER` is `http` (or unset, which defaults to `http`), with `AUTH_PROVIDER_BASE_URL` (`https://`) and `AUTH_PROVIDER_API_KEY`.
- `EMAIL_PROVIDER` is not `development` (unset defaults to `disabled`). If `http`, `EMAIL_PROVIDER_BASE_URL` (`https://`) and `EMAIL_PROVIDER_API_KEY` are set and `EMAIL_PROVIDER_SEND_PATH` is a valid path.
- Provider, OTP auth, and email auth header names are not reserved transport headers; header names and schemes are syntactically valid.
- API-key secrets are at least 24 non-whitespace characters, IDs are unique and valid, and all scopes are valid.
- `PROVIDER_RETRY_MAX_DELAY_MS` is not less than `PROVIDER_RETRY_BASE_DELAY_MS` (per entry too).
- If `BILLING_PROVIDER=stripe`: `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` are set and not placeholder-like, `BILLING_SUCCESS_URL` and `BILLING_CANCEL_URL` are absolute URLs, and `STRIPE_API_BASE_URL` (if set) is `https://`.
- If `DATABASE_CLIENT=postgres`, `DATABASE_URL` begins with `postgres://` or `postgresql://`.

`npm run generate:secrets` prints a random 64-character `HASH_SECRET` and three example API keys with different scopes (`app-full`, `app-search`, `app-history`; none with `admin`); nothing is written to disk. Provider, Twilio, email, and Stripe credentials must be generated/issued by those services and pasted from a secret manager.
