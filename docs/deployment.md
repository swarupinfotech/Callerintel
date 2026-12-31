# Deployment and operations

This guide covers running `caller-intel` in production: topology, configuration,
Docker, health probes, graceful shutdown, observability, migrations,
backup/restore, rollback, multi-instance operation, and incident handling. It
also states what has and has not been verified in the development environment.

## Production topology

```
              TLS (443)
  clients ───────────────► reverse proxy / load balancer (WAF, rate limiting)
                                   │  HTTP (private network)
                    ┌──────────────┼──────────────┐
                    ▼              ▼              ▼
              API instance   API instance   API instance   (node dist/api/server.js)
                    └──────────────┼──────────────┘
                                   ▼
                     PostgreSQL 14+ (recommended)   ── or SQLite (single instance)
                                   │
                    outbound HTTPS to configured providers:
                    data provider(s), OTP provider, email provider, Stripe
```

- The API speaks plain HTTP. Terminate TLS at a reverse proxy or load balancer
  and forward only from trusted networks. Set `TRUST_PROXY` to the number of
  proxies you operate (preferred over `true`) so per-IP auth limiting uses the
  real client address.
- For more than one API instance use `DATABASE_CLIENT=postgres` with a shared
  PostgreSQL database and keep `RATE_LIMIT_STORE=database` (the default).
  SQLite is suitable for a single instance with a persistent local volume; do
  not place a SQLite file on a network filesystem shared by multiple hosts.
- The bundled developer portal is served by the same process at `/` and
  `/portal`. There is no separate frontend build or static asset service.

## Production configuration

Start from `env.production.example` (copy it outside version control and fill
secrets from a secret manager). Do not reuse `.env.example` in production: it
uses the mock data provider, the development OTP provider, and the development
email provider, all rejected when `NODE_ENV=production`. All variables are
described in [docs/configuration.md](configuration.md), `.env.example`, and
`env.production.example`.

Minimum required values:

| Variable | Requirement |
| --- | --- |
| `NODE_ENV` | `production` (also set by the Docker image). |
| `HASH_SECRET` | ≥ 32 characters, random, not placeholder-like (`npm run generate:secrets`). |
| Data provider | Either `DATA_PROVIDERS` (non-empty JSON array) with `PROVIDER` naming the default entry, **or** the legacy single-provider variables: `PROVIDER=twilio` with `TWILIO_API_KEY_SID` (`SK` + 32 hex) and `TWILIO_API_KEY_SECRET` (≥ 24 non-whitespace characters, not placeholder-like), or a custom alias with an https `PROVIDER_BASE_URL` and `PROVIDER_API_KEY`. Mock entries and `ALLOW_MOCK_PROVIDER=true` are rejected. |
| OTP auth | `AUTH_PROVIDER=http` with https `AUTH_PROVIDER_BASE_URL` and `AUTH_PROVIDER_API_KEY`. `development` is rejected. |
| Storage | `DATABASE_CLIENT=sqlite` (default, `SQLITE_PATH`) or `DATABASE_CLIENT=postgres` with a `postgres://`/`postgresql://` `DATABASE_URL`; `DATABASE_SSL=true` for TLS. |

Optional production features:

- **Transactional email**: defaults to `EMAIL_PROVIDER=disabled` in production
  (account email endpoints return `503 EMAIL_PROVIDER_NOT_CONFIGURED`).
  Configure `EMAIL_PROVIDER=http` with `EMAIL_PROVIDER_BASE_URL` (https),
  `EMAIL_PROVIDER_API_KEY`, and optional paths/auth header. `development` is
  rejected.
- **Billing**: defaults to `BILLING_PROVIDER=disabled`. `stripe` requires
  `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, https `BILLING_SUCCESS_URL`,
  and https `BILLING_CANCEL_URL`, none placeholder-like. Configure
  `STRIPE_PRICE_*` for each purchasable tier. See [docs/billing.md](billing.md).
- **Plans, abuse ceilings, circuit breaker, shutdown grace, retention, bulk
  limits**: see the templates and configuration reference.

Startup validation (`loadConfig`) aggregates every problem and throws a
`ConfigurationError`; secret values never appear in the message. The server
prints `CallerIntel API failed to start: …` to stderr and exits non-zero.

## Server lifecycle

`src/api/server.ts`:

1. Loads config, creates the runtime (`createRuntime`): storage initializes and
   applies pending migrations, providers and services are constructed, and
   production guards re-check that no simulated data provider or development
   OTP/email provider is present.
2. Runs retention cleanup once at startup (unless disabled programmatically).
3. Listens on `HOST:PORT` and logs `server.started`.
4. Schedules retention cleanup hourly (process-local timer, unref'd).
5. On `SIGTERM` or `SIGINT` (first signal only): logs
   `server.shutdown_requested`, stops accepting connections, closes idle
   keep-alive connections, waits up to `SHUTDOWN_GRACE_MS` (default 10 000 ms,
   range 100–120 000) for in-flight requests, force-closes remaining
   connections after the grace period, closes the storage pool, logs
   `server.stopped`, and exits with code 0. A second signal is ignored while
   shutdown is in progress.
6. On failure during startup, closes any partially opened storage and exits
   with code 1.

The Docker image runs Node directly with `init: true` in Compose, so SIGTERM
reaches the server. In Kubernetes, set `terminationGracePeriodSeconds` higher
than `SHUTDOWN_GRACE_MS` (for example 30 s for a 10 s grace) and give the
readiness probe time to fail before termination if you need zero-downtime
rollouts.

## Docker and Docker Compose

The `Dockerfile` is a two-stage build on `node:22-bookworm-slim`:

1. **Build stage**: installs `python3 make g++` (for `better-sqlite3` fallback
   compilation), runs `npm ci`, copies `tsconfig.json` and `src/`, runs
   `npm run build`, then `npm prune --omit=dev`.
2. **Runtime stage**: `NODE_ENV=production`, `HOST=0.0.0.0`, `PORT=3000`,
   `SQLITE_PATH=/app/data/callerintel.db`, `SHUTDOWN_GRACE_MS=10000`. Creates
   `/app/data` owned by the non-root `node` user, copies only `package.json`,
   production `node_modules`, `dist`, and `scripts`, switches to `USER node`,
   exposes port 3000, declares `VOLUME /app/data`, adds a `HEALTHCHECK` that
   calls `GET /api/v1/health/live` with Node's built-in `fetch`, and runs
   `node dist/api/server.js`. `STOPSIGNAL SIGTERM`.

Build and run:

```bash
docker build -t caller-intel:1.0.0 .
docker run --rm -p 3000:3000 -v callerintel-data:/app/data \
  --env-file .env.production \
  caller-intel:1.0.0
```

`docker-compose.yml` defines the `api` service (`init: true`,
`stop_grace_period: 30s`, readiness `healthcheck` on
`/api/v1/health/ready`) and an optional `postgres` service behind the
`postgres` Compose profile. Compose interpolates variables from `--env-file`
(or `.env` in the project directory):

```bash
# .env.production contains the production values from env.production.example
docker compose --env-file .env.production up -d --build

# With the bundled PostgreSQL service, also set in .env.production:
#   DATABASE_CLIENT=postgres
#   POSTGRES_PASSWORD=<strong-password>
#   DATABASE_URL=postgres://callerintel:<strong-password>@postgres:5432/callerintel
#   DATABASE_SSL=false   (inside the Compose network; enable TLS for remote DBs)
docker compose --env-file .env.production --profile postgres up -d --build
```

Notes:

- `.dockerignore` excludes `node_modules`, `dist`, tests, docs, `data`, local
  databases, `.env*`, and the CLI session directory from the image context.
  `env.production.example` is not copied into the image.
- `PROVIDER_AUTH_SCHEME`, `AUTH_PROVIDER_AUTH_SCHEME`, and
  `EMAIL_PROVIDER_AUTH_SCHEME` use `${VAR-default}` interpolation so an omitted
  variable defaults to `Bearer`, while an explicitly empty value sends the raw
  credential.
- The bundled `postgres` service defaults `POSTGRES_PASSWORD` to `callerintel`
  only so `docker compose up` works without a profile; set a strong password and
  matching `DATABASE_URL` whenever the `postgres` profile is enabled.
- The image writes SQLite data only under `/app/data`; mount a volume there
  (or point `SQLITE_PATH` elsewhere with the right permissions) when using
  SQLite. Runtime migration/startup failures are visible in `docker logs`.

**Verification status:** Docker is not installed in the environment where
Phase 4 was developed, so `docker build` and `docker compose config/up` were
**not** executed here. The Dockerfile, compose file, and CI workflow were
reviewed statically and the YAML workflow was syntax-checked with the `yaml`
package; run the Docker build in CI or locally before relying on the image.

## Health probes and endpoints

| Endpoint | Use | Behavior |
| --- | --- | --- |
| `GET /api/v1/health/live` | Liveness | Always `200 { status: "ok", version, timestamp }` while the process serves HTTP. No dependency checks. Never call the provider. |
| `GET /api/v1/health/ready` | Readiness / load balancer | Runs `storage.healthCheck()` and checks provider availability. `200 { status: "ready", checks: { database: "ok", providers: "ok" } }` only when the database is reachable **and** at least one configured `caller_name`-capable provider is not circuit-open. Otherwise `503 { status: "not_ready", checks: { database: "ok"\|"error", providers: "ok"\|"unavailable" } }`. |
| `GET /api/v1/health` | Legacy detailed status | `200 { status: "ok", uptimeSeconds, checks: { database: "ok" }, provider: { name, simulated, status: "configured"\|"degraded", health }, providers: [...] }`; `503 { status: "degraded", checks: { database: "error" }, ... }` when the database check fails. Provider status is passive (never probes). |

All three set `Cache-Control: no-store`. The database failure is logged as
`health.database_unavailable` with the request ID; the response never includes
the database error message. Readiness recovers automatically on the next
request once the database is reachable and a provider is usable again (no
restart required).

Provider circuits are **process-local**: with several instances, a provider
outage may open circuits on each instance independently, and readiness must be
evaluated per instance. A provider circuit that is open on every `caller_name`
provider makes readiness fail and lookups return `503 ALL_PROVIDERS_UNAVAILABLE`
(with `retryAfterSeconds`) — there is no mock or implicit fallback.

## Observability

- **Logs**: Pino JSON to stdout. Each request emits an access log with
  `requestId`, method, resolved route, status, duration, and principal ID/type;
  bodies, query strings, headers, and phone numbers are never logged. Startup
  logs `server.started` with host, port, env, default provider name, simulated
  flag, auth provider kind, and database client. Lifecycle/error events include
  `server.shutdown_requested`, `server.stopped`, `retention.cleanup_completed`,
  `retention.cleanup_failed`, `health.database_unavailable`,
  `billing.event_processed`, `billing.event_duplicate`,
  `billing.checkout_created` (audit), `abuse.limit_exceeded`,
  `account.registered`, `account.email_delivery_failed`,
  `auth.login_succeeded`, `account.password_reset_completed`,
  `account.deleted`.
- **Request correlation**: clients may send `X-Request-Id` (validated) or a
  UUID is generated; it is echoed and included in logs, error envelopes, and
  audit rows.
- **Audit trail**: `audit_events` in the database (see
  [docs/privacy.md](privacy.md#safeguards-and-monitoring) for the event list).
  Not exposed via REST in this release; query the database or build an admin
  reporting job.
- **No Prometheus metrics or OpenTelemetry export** are implemented. Derive
  operational signals from access logs, readiness probes, `/api/v1/health`
  counters, and database audit queries.

Suggested alerts: readiness failures (`checks.database = error` or
`checks.providers = unavailable`), elevated 5xx/502/503 rates, provider circuit
opens (`PROVIDER_CIRCUIT_OPEN` / `ALL_PROVIDERS_UNAVAILABLE`), spikes in
`429` (`RATE_LIMITED`, `ABUSE_LIMIT_EXCEEDED`, `*_QUOTA_EXCEEDED`), auth
failures, `billing.event_processed` absence after checkout, and
`account.email_delivery_failed`.

## Database migrations

- Migrations are append-only and applied automatically by `storage.init()` on
  startup. Current versions: **v1** initial schema, **v2** (sessions
  `last_seen_at`, `api_keys`, `rate_limit_buckets`), **v3** (users
  `password_hash`/`email_verified_at`, `api_keys.owner_user_id`,
  `monthly_usage`, `subscriptions`, `billing_events`, `account_tokens`).
- PostgreSQL takes a transaction-scoped advisory lock so concurrent instances
  cannot race migrations; each migration runs in a transaction on both drivers.
- Rolling back to an older binary after a newer migration has run is not
  supported by the schema itself: older code ignores unknown tables/columns in
  most cases but cannot use new features safely. Prefer roll-forward; if you
  must roll back across a schema change, restore the pre-upgrade backup instead
  of editing `schema_migrations`.

## Backup and restore

What must be backed up: the SQLite database file (or PostgreSQL database) and
the secrets needed to use it (`HASH_SECRET`, provider keys, `STRIPE_*`,
`AUTH_PROVIDER_*`). Losing `HASH_SECRET` makes existing identifiers, history
hashes, sessions, account tokens, and durable API keys unusable. Never store
backups unencrypted or commit them.

### SQLite

Use SQLite's online backup while the API is running (WAL-safe), or stop the
process and copy the database together with any `-wal`/`-shm` sidecars:

```bash
# Online, consistent backup (recommended)
sqlite3 /app/data/callerintel.db ".backup '/backups/callerintel-$(date +%Y%m%dT%H%M%S).db'"
# Verify integrity
sqlite3 /backups/callerintel-YYYYMMDDTHHMMSS.db "PRAGMA integrity_check;"
```

Compressed Docker volume backup (stop the API first for a simple, consistent
copy):

```bash
docker run --rm -v callerintel-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/callerintel-data-$(date +%Y%m%d).tgz -C /data .
```

Restore: stop the API, put the backup file at `SQLITE_PATH` (and remove stale
`-wal`/`-shm` files), ensure ownership is the `node` user in Docker
(`chown -R node:node /app/data`), start the API, and check
`GET /api/v1/health/ready`. Migrations will apply if the backup predates the
current schema.

### PostgreSQL

```bash
# Custom-format dump (includes schema + data; use TLS/credentials as appropriate)
pg_dump --format=custom --no-owner --file=callerintel-$(date +%Y%m%d).dump "$DATABASE_URL"
# Restore into an empty database
pg_restore --clean --if-exists --no-owner --dbname "$DATABASE_URL" callerintel-YYYYMMDD.dump
```

Restoring over a live API requires stopping writers first. Migrations run on
startup after restore. Test restore regularly; the PostgreSQL integration suite
(tests against a disposable schema) is not a backup test.

Backup retention and deletion: deleted accounts still exist in older backups
until those backups expire, and a restored backup will contain rows deleted
after it was taken. Rotate backups according to your retention policy and
document this in your erasure procedure.

## Rollback

1. **Application code**: deploy the previous known-good image/artifact. Schema
   migrations are additive within v1–v3, so rolling back one Phase 4 patch
   release that added no migration is safe.
2. **Configuration**: keep the previous environment/secret version and redeploy.
   Billing can be disabled without data loss by setting
   `BILLING_PROVIDER=disabled`; existing subscription rows remain, and paid
   `active` rows still resolve while billing is disabled because entitlement
   comes from stored subscription rows. New checkouts and webhooks are refused
   with `503 BILLING_NOT_CONFIGURED` until billing is re-enabled.
3. **Schema-affecting rollback**: restore the pre-upgrade backup (SQLite file or
   `pg_restore`) together with the old binary. Do not hand-edit
   `schema_migrations`.
4. **After any rollback**: verify `/api/v1/health/ready` returns 200, run a
   smoke lookup with a non-sensitive test number, and confirm webhooks (if
   billing is enabled) still reach the endpoint.

## Multi-instance compatibility

- **Shared in the database**: sessions, account tokens, durable API keys,
  static-key digests (computed per process from the same env), daily/monthly
  quotas (atomic), rate-limit and abuse buckets (`RATE_LIMIT_STORE=database`),
  audit events, subscriptions, billing events, history. Any instance can
  authenticate any session/token and serve any webhook.
- **Process-local**: provider health counters and circuit breakers, the
  in-memory rate-limit store (not for multi-instance), the development OTP
  provider and development email provider (not for production), the hourly
  cleanup timer (harmless duplicate deletes across instances), and the
  in-process per-owner API-key creation lock (serializes key creation within
  one instance; see limitations below).
- **Outbound provider rate limits** (`PROVIDER_RATE_LIMIT_PER_MINUTE`) are
  enforced per API process, not globally across instances. Set them per
  instance according to your provider contract divided by expected concurrency,
  or keep provider capacity in mind when scaling out.
- Every instance must share the same `HASH_SECRET` and configuration (plans,
  prices, billing provider) or behavior will diverge.

## Incident response quick guide

- **Suspected `HASH_SECRET` or database leak**: rotate `HASH_SECRET` (this
  invalidates sessions, account tokens, identifier/history correlations, and
  durable API keys), rotate static API keys, disable/rotate configured provider
  and Stripe secrets, notify affected parties per your obligations, and review
  `audit_events`.
- **Suspected Stripe secret leak**: rotate the Stripe API key and webhook
  signing secret, update the secret manager and env, restart, and review
  `billing_events` and `subscriptions` for unexpected changes.
- **Data provider outage**: readiness returns 503 when every `caller_name`
  provider is open; lookups return `503 ALL_PROVIDERS_UNAVAILABLE` with a retry
  hint. Do not enable mock providers in production. Add a secondary authorized
  provider in `DATA_PROVIDERS` if you have one.
- **Database down**: liveness stays 200, readiness/`/health` return 503; fix the
  database, then confirm readiness recovers without restarting the API.

## Known deployment limitations

- Docker image/compose builds are not verified in this environment (Docker
  unavailable).
- The live PostgreSQL integration suite is gated by `TEST_POSTGRES_URL` and
  has not been run against a real PostgreSQL server here; SQLite is the
  verified storage driver.
- No live Twilio Lookup or Stripe credentials were available: both adapters are
  verified against local stub servers only.
- Per-owner API-key creation is serialized by an in-process lock. Two
  concurrent key-creation requests for the same account on **different**
  instances could both pass the active-key count check and exceed
  `maxApiKeys`; enforce this with a database constraint/transaction if you
  need a hard global guarantee.
- Provider health and circuit state are per process and not persisted.
- Billing has no customer portal, self-service cancel, invoices, tax, refunds,
  or usage reporting to the payment provider.
- No metrics/tracing exporters and no admin REST endpoint for audit logs or
  cross-account administration.
- Automatic retention does not expire `subscriptions`, `billing_events`,
  `monthly_usage`, `usage_counters`, or inactive API keys; see
  [docs/privacy.md](privacy.md#retention-and-cleanup).
