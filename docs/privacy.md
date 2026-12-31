# Privacy and data processing

This document describes what personal data `caller-intel` stores, how long it
keeps it, how users can erase it, and how responsibilities are divided between
the operator running a deployment and the third-party services it is configured
to use. It describes the software's behavior; it is not legal advice. Decide
your lawful basis, retention periods, and contractual terms with your own
counsel.

## Roles and responsibilities

- **Deployment operator (you).** The operator runs the API/database and
  configures the providers. In most deployments the operator is the **data
  controller** for account, usage, billing-reference, and audit data, and for
  any caller data returned by lookup providers. The operator is responsible for:
  lawful basis and purpose limitation; notices and consent where required;
  configuring retention (`HISTORY_RETENTION_DAYS`, `AUDIT_LOG_RETENTION_DAYS`,
  token/session lifetimes); access control to the database, logs, secrets, and
  backups; vendor due diligence and data-processing agreements; responding to
  data-subject requests; breach notification; and honoring local telecom,
  caller-ID, and data-protection law.
- **caller-intel (the software).** Provides data-minimizing storage, keyed
  hashing, retention cleanup, session management, account deletion, and safe
  logging. It ships no caller data, performs no lookups, sends no email, and
  charges no cards unless the operator configures authorized providers.
- **Configured third-party services.** Each is a separate relationship you
  establish and contract for. The software sends them only what the integration
  requires:

  | Service | Purpose | Data sent | Notes |
  | --- | --- | --- | --- |
  | Caller-data provider (Twilio Lookup v2 or your HTTP provider) | Lookup | The E.164 number being looked up, request ID, your credential | Responses are returned to the caller and are **not** stored in history. Provider-side retention and logging are governed by your agreement with them. |
  | OTP provider (`AUTH_PROVIDER=http`) | Login verification | Login identifier (email or phone), channel, purpose, challenge ID/code | The provider delivers and verifies one-time codes. The development OTP provider is in-memory and non-production only. |
  | Transactional email provider (`EMAIL_PROVIDER=http`) | Email verification and password reset | Recipient email address, template name, single-use opaque token, token expiry | Only used by the account endpoints. The token is embedded in a link by the provider; the software never logs it. |
  | Billing provider (Stripe) | Paid subscriptions | User ID in Checkout metadata/client reference; plan ID; Checkout success/cancel URLs | Stripe collects and processes payment details; the software never sees card data. Stripe sends subscription events back via signed webhooks. |
  | Database (SQLite file or PostgreSQL) | All persistent state | Rows described below | Under the operator's control (or a managed database sub-processor). |

- **Users of a SaaS deployment.** End users can view their plan/usage, review
  and revoke sessions, create/rotate/revoke their own API keys, and delete their
  account from the developer portal or REST API.

## Data inventory (what is stored)

The schema is created by migrations v1–v3 (`src/database/migrations.ts`). Raw
phone numbers are **never** written to history, audit, usage, or log tables.
Raw API keys, session tokens, verification/reset tokens, and passwords are
never stored in recoverable form.

| Table | Personal data | Form | Retention |
| --- | --- | --- | --- |
| `users` | Login identifier (email or phone), role, timestamps | `identifier_hash` = keyed HMAC-SHA256; `identifier_masked` (e.g. `d***@example.test`, `+91******3210`); `role`; `created_at`; `last_login_at`; `email_verified_at` (v3); `password_hash` (v3) | Until account deletion |
| `users.password_hash` (v3) | Account password | Node `scrypt` hash with a random per-password salt (`scrypt$N$r$p$salt$hash`); never plaintext | Until password change/reset or account deletion |
| `sessions` | Bearer session credentials and activity | `token_hash` = keyed HMAC of the opaque `cis_…` token; `user_id`; `created_at`; `expires_at`; `revoked_at`; `last_seen_at` | Row expires at `expires_at` (absolute TTL) and is purged by cleanup; idle-expired sessions are marked revoked |
| `account_tokens` (v3) | Email-verification and password-reset links | `token_hash` = keyed HMAC of `cev_…`/`cpr_…`; `user_id`; `purpose`; `created_at`; `expires_at`; `consumed_at` | Single-use; expired rows are purged by cleanup; superseded tokens are invalidated |
| `api_keys` | API credentials and metadata | `id`; `name`; `scopes`; `secret_hash` = keyed HMAC of the `cik_…` secret; `owner_user_id` (v3, nullable); `created_at`; `updated_at`; `expires_at`; `revoked_at`; `last_used_at` | Until revoked/deleted or account deletion (revoked/expired rows remain until account deletion) |
| `lookup_history` | Lookup metadata | `number_hash` = keyed HMAC of E.164; `number_masked`; `status`; `provider` alias; `confidence`; `principal_id`; `batch_id`; `request_id`; timestamps | Hidden after `HISTORY_RETENTION_DAYS` (default 30) and physically purged by cleanup; removed immediately on account deletion |
| `audit_events` | Security/audit trail | `event_type`; pseudonymous `principal_id` (e.g. `user:42`, `apiKey:id`, `identifier:<hash prefix>`, or null); `request_id`; `detail_json` (non-identifying metadata such as key ID, plan ID, event ID, counts, metric); timestamps | Hidden after `AUDIT_LOG_RETENTION_DAYS` (default 90) and purged by cleanup; account-owned rows removed on deletion; `account.deleted` is recorded with a null principal |
| `usage_counters` | Daily lookup counts | `(principal_id, day)`; `used` | Current and past days remain until account deletion; operator may purge old rows manually if desired |
| `monthly_usage` (v3) | Monthly plan lookup counts | `(account_id, month)`; `used` | Retained while the account exists and removed on account deletion; no automatic expiry |
| `subscriptions` (v3) | Billing state | `user_id`; `plan_id`; `status`; `billing_provider`; `billing_customer_id`; `billing_subscription_id`; `current_period_start`; `current_period_end`; `cancel_at_period_end`; timestamps | Until account deletion (it is not automatically removed when a subscription is canceled) |
| `billing_events` (v3) | Webhook deduplication log | `event_id`; `provider`; `event_type`; `account_id`; `received_at` | Until the owning account is deleted (or manual database maintenance) |
| `rate_limit_buckets` | Fixed-window counters | `bucket_key` (route/abuse prefix + pseudonymous principal ID, or keyed hash of client IP for auth); `count`; `reset_at` | Expired buckets (`reset_at <= now`) are purged by cleanup |

### What is never stored or logged

- Raw phone numbers in history, audit, usage, or logs. The lookup route receives
  the number in the request body and forwards it to the configured data
  provider; it is not written to the database or logs.
- Caller names, business names, addresses, or other lookup results in history.
  Results are returned to the caller only.
- Plaintext passwords, raw session tokens, raw API keys, or verification/reset
  tokens. The developer portal keeps the session token in browser
  `sessionStorage` only (cleared when the tab closes); it does not use cookies.
- Request bodies, query strings, `Authorization`/`X-API-Key`/cookie headers, or
  OTP codes in access logs. Pino redaction paths cover common secret fields as
  a second line of defense. Service logs add user IDs, request IDs, event IDs,
  metrics, and template names only.
- Raw client IP addresses in rate-limit storage (auth buckets use a keyed hash
  prefix).

## Data minimization and keyed hashing

`HASH_SECRET` (≥ 32 characters) keys HMAC-SHA256 for identifiers, phone numbers,
session tokens, account tokens, and API-key lookups. A database copy without the
secret cannot be dictionary-attacked for emails or phone numbers and cannot
correlate principals across deployments. Rotating `HASH_SECRET` invalidates
existing identifier links, history correlations, sessions, account tokens, and
durable API keys; see [docs/security.md](security.md#keyed-hashing-and-password-hashing).

Passwords use a memory-hard `scrypt` hash with a random salt, independent of
`HASH_SECRET`, so rotating the HMAC key does not lock users out of password
login. Password policy: 10–128 characters, not blank, no control characters.
Unknown-account logins still perform a dummy scrypt verification to reduce
timing differences.

## Retention and cleanup

- `HISTORY_RETENTION_DAYS` (default 30, 1–3650) and `AUDIT_LOG_RETENTION_DAYS`
  (default 90, 1–3650) set `expires_at` on new rows. Queries filter out expired
  rows immediately; cleanup physically deletes them.
- Cleanup runs at runtime startup (unless disabled for tests), hourly in the API
  server process, and on demand via `runtime.cleanup()`. It purges expired
  sessions, lookup history, audit events, rate-limit buckets, and account
  tokens. The returned summary reports `{ sessions, lookupHistory, auditEvents,
  rateLimitBuckets }`; purged account-token counts are logged.
- Account-token lifetimes are configured with `EMAIL_VERIFICATION_TTL_MINUTES`
  (default 60) and `PASSWORD_RESET_TTL_MINUTES` (default 30). Issuing a new token
  invalidates the prior unconsumed token of the same purpose.
- Session retention is governed by `SESSION_TTL_MINUTES` (default 60) and
  `SESSION_IDLE_TIMEOUT_MINUTES` (default 30). Revoked sessions remain until
  their absolute expiry passes.
- **No automatic expiry** exists for `users`, `api_keys` (non-account-owned
  legacy keys), `subscriptions`, `billing_events`, `usage_counters`, or
  `monthly_usage`. Use account deletion or direct database maintenance per your
  retention policy. In multi-instance deployments every instance runs cleanup
  on startup and hourly; the operations are idempotent deletes.

## Account deletion and data-subject requests

- **Self-service deletion**: `DELETE /api/v1/account` with a user session and
  body `{ "confirm": "DELETE" }`. In one database transaction it deletes the
  `users` row and every dependent row owned by that user: sessions, API keys
  (`owner_user_id`), account tokens, lookup history for `user:<id>` and the
  user's `apiKey:<id>` principals, daily/monthly usage, subscription, billing
  events for `user:<id>`, and audit events addressed to the account (or the
  deleted user's API keys). The response reports exact removed counts. An
  `account.deleted` audit event is written with a **null principal** and only
  counts, so no identifier is re-introduced after erasure.
- Deletion is immediate for the database rows the software controls. It does
  **not** delete: backups (follow your backup retention rotation), stdout/stderr
  log archives, data held by third parties (Twilio/your data provider, OTP
  provider, email provider, Stripe), or `billing_events` rows with a null
  `account_id` that were not associated with the account. Cancel any live
  Stripe subscription first; deleting an account does not cancel billing.
- **Access/portability/erasure requests**: account self-service covers usage,
  sessions, API keys, masked identity, and erasure. Other requests (audit log
  extracts, backup copies, third-party records) must be handled by the operator
  through database queries and vendor processes.
- **Legacy OTP-only users** (created before accounts existed or via OTP login)
  can also delete their account through the same endpoint; rows keyed to their
  `user:<id>` and `apiKey:<id>` principals are removed the same way.

## Safeguards and monitoring

- **Audit events** cover authentication (`auth.otp_requested`,
  `auth.login_succeeded`, `auth.login_failed`, `auth.logout`, `auth.logout_all`,
  `auth.session_revoked`), account lifecycle (`account.registered`,
  `account.registration_skipped`, `account.email_verified`,
  `account.verification_requested`, `account.password_reset_requested`,
  `account.password_reset_completed`, `account.deleted`), API keys
  (`apikey.created`, `apikey.rotated`, `apikey.revoked`), lookups/bulk
  (`search.single`, `search.bulk`, `lookup.completed`, `lookup.failed`,
  `bulk.completed`), abuse (`abuse.limit_exceeded`), and billing
  (`billing.checkout_created`, `billing.event_processed`).
- **Monitoring**: the audit table is not exposed through a REST endpoint. In
  production, monitor it directly in the database (`audit_events` is indexed on
  `created_at` and `expires_at`; filters on `event_type` and `principal_id`
  scan the retained window, matching `listAuditEvents` semantics:
  `expires_at > now`, optional `eventType`, `principalId`, `since`). Alert on
  spikes in `auth.login_failed`,
  `abuse.limit_exceeded`, `account.email_delivery_failed` logs, provider
  failures, and readiness failures.
- **No analytics, tracking pixels, or third-party scripts** are included in
  the developer portal. It is self-hosted with a strict same-origin CSP.
- **Data location and transfers** are determined by where you host the
  database/API and which providers you configure. Choose providers and regions
  consistent with your transfer mechanism and customer commitments.

## Privacy limitations

- **Caller data received from providers is third-party personal data.** The
  software minimizes storage, but displaying or using lookup results may itself
  be regulated. Do not use it for unlawful profiling, stalking, or unauthorized
  identification.
- **Backups and logs** are outside the deletion transaction. Encrypt them, set
  retention, and include them in your erasure procedure.
- **Billing and email providers** receive data under your contracts with them;
  review their retention and sub-processor terms.
- **No automated retention exists for `monthly_usage`, `subscriptions`,
  `billing_events`, or inactive API keys.** If your policy requires shorter
  retention, schedule database maintenance or delete accounts.
- **Webhook events for unknown accounts** are stored with `account_id = null`
  and are not automatically purged; delete by `received_at` if required.
- **Compliance certifications** (GDPR/DPDP/CCPA/etc.) are not asserted here;
  the operator must assess applicability and complete any required agreements.
