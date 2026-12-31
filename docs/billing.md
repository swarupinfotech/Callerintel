# Subscriptions, quotas, and billing

`caller-intel` includes SaaS account plans, monthly lookup quotas, plan-aware
rate limits, and a documented Stripe integration for hosted checkout and
subscription webhooks. Billing is **disabled by default** (`BILLING_PROVIDER=disabled`):
the API runs with plan entitlements and quotas, but no paid plan can be
purchased and the checkout/webhook endpoints return
`503 BILLING_NOT_CONFIGURED`.

> **Activation rule.** Paid plans are granted **only** by a signature-verified
> billing webhook event that is recorded exactly once in the database. Creating
> a checkout session, visiting a success URL, or replaying an old webhook never
> changes entitlements. Checkout returns a hosted payment URL; the provider's
> webhook is the sole source of truth for subscription state.

## Plans and configuration

Four plan IDs exist: `free`, `starter`, `professional`, `enterprise`. Every
value is configurable per deployment; the defaults are:

| Plan | Monthly lookups | Active API keys per account | Search / min | Bulk / min | History / min | Account-management / min |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `free` | 200 | 2 | 30 | 5 | 30 | 10 |
| `starter` | 5,000 | 5 | 60 | 10 | 60 | 30 |
| `professional` | 50,000 | 20 | 300 | 30 | 300 | 60 |
| `enterprise` | 500,000 | 100 | 1,000 | 100 | 1,000 | 120 |

Environment variables (see `.env.example` for the full commented list):

- `DEFAULT_PLAN` — plan for accounts with no subscription row (default `free`).
- `PLAN_<TIER>_MONTHLY_LOOKUPS`, `PLAN_<TIER>_MAX_API_KEYS`,
  `PLAN_<TIER>_SEARCH_PER_MINUTE`, `PLAN_<TIER>_BULK_PER_MINUTE`,
  `PLAN_<TIER>_HISTORY_PER_MINUTE`, `PLAN_<TIER>_ADMIN_PER_MINUTE`
  for `FREE`, `STARTER`, `PROFESSIONAL`, `ENTERPRISE`.

Plan limits are **ceilings on top of deployment limits**. The effective
per-minute rate limit for an account-owned credential is
`min(RATE_LIMIT_<METRIC>, plan limit)`. A deployment-wide limit therefore always
wins when it is lower, and raising a plan never exceeds the deployment ceiling.
Legacy API keys and admin-created durable keys with no owning account keep the
deployment-wide limits only.

`GET /api/v1/plans` is public and exposes the configured plan catalog, default
plan, whether billing is enabled, the billing provider name, and
`purchaseAvailable` per plan. It never exposes Stripe price IDs, API keys, or
webhook secrets.

## Effective subscription state

`SubscriptionService` resolves a user's effective plan from the `subscriptions`
row (one row per user):

| Stored subscription | Effective plan |
| --- | --- |
| No row | `DEFAULT_PLAN` (synthetic view: `status: "active"`, `billingProvider: "none"`) |
| `status = "active"` | The stored `plan_id` |
| `status = "past_due"`, `"canceled"`, or `"incomplete"` | `free` |

Stripe subscription statuses normalize as follows:

| Stripe status / event | Stored status |
| --- | --- |
| `active`, `trialing` | `active` |
| `past_due`, `unpaid`, `paused` | `past_due` |
| `customer.subscription.deleted`, `canceled`, `incomplete_expired` | `canceled` |
| `incomplete` or anything else | `incomplete` |

`currentPeriodStart`, `currentPeriodEnd`, and `cancelAtPeriodEnd` are copied
from the subscription object when present (otherwise the previous values are
kept). Period dates are informational; monthly quota resets follow the UTC
calendar month, not the billing anniversary.

## Usage accounting and quota semantics

There are three independent protection layers on lookup routes, evaluated in
this order after authentication, scope, and the per-minute rate limit:

1. **Hourly abuse ceiling** (`ABUSE_LOOKUPS_PER_HOUR` for single search,
   `ABUSE_BULK_ENTRIES_PER_HOUR` for bulk; see [docs/security.md](security.md)).
   Bulk reserves one unit per **submitted** entry, including duplicates and
   invalid entries. Exceeding the ceiling returns `429 ABUSE_LIMIT_EXCEEDED`
   with `details: { metric, limit, requested, resetAt }`, records an
   `abuse.limit_exceeded` audit event, and is logged.
2. **Daily quota** (`DAILY_LOOKUP_QUOTA`, default 200) per credential principal
   per UTC day, stored in `usage_counters`. **This applies to every credential,
   including account-owned API keys and user sessions.** Two API keys owned by
   the same account each have their own daily bucket, so a single key cannot
   exceed the daily limit; the account-wide view of today's usage is shown by
   `GET /api/v1/account/usage`.
3. **Monthly plan quota** (account-wide, UTC calendar month) for credentials
   with an owning billing account (`user:<id>`): the session principal
   `user:<id>` and every account-owned API key `apiKey:<keyId>` consume from the
   same `monthly_usage (account_id, month)` bucket. The effective plan's
   `monthlyLookups` is the ceiling. Legacy static/durable keys with no owner
   have no billing account and consume **only** the daily quota.

Daily and monthly buckets are consumed atomically in one database transaction
or immediate SQLite transaction, so concurrent requests across one or many API
instances cannot over-grant quota. When either bucket is exhausted, none is
charged.

| Failure | HTTP | `error.code` | `error.details` |
| --- | --- | --- | --- |
| Daily bucket exhausted | 429 | `DAILY_QUOTA_EXCEEDED` | `{ scope: "daily", limit, used, requested, resetAt }` |
| Monthly plan bucket exhausted | 429 | `MONTHLY_QUOTA_EXCEEDED` | `{ scope: "monthly", limit, used, requested, resetAt }` (monthly `resetAt` is the first day of the next UTC month) |

Both include `error.retryAfterSeconds` and a `Retry-After` header. A single
search costs 1 lookup; a bulk request costs `numbers.length` lookups (the same
amount is reserved from the daily, monthly, and bulk-abuse buckets before
processing).

### Usage dashboard

`GET /api/v1/account/usage` (user session only) returns:

```json
{
  "accountId": "user:42",
  "plan": {
    "id": "free",
    "name": "Free",
    "monthlyLookups": 200,
    "maxApiKeys": 2,
    "rateLimits": {
      "searchPerMinute": 30,
      "bulkPerMinute": 5,
      "historyPerMinute": 30,
      "adminPerMinute": 10
    }
  },
  "subscription": {
    "userId": 42,
    "planId": "free",
    "status": "active",
    "billingProvider": "none",
    "billingCustomerId": null,
    "billingSubscriptionId": null,
    "currentPeriodStart": null,
    "currentPeriodEnd": null,
    "cancelAtPeriodEnd": false,
    "createdAt": "2026-08-15T12:00:00.000Z",
    "updatedAt": "2026-08-15T12:00:00.000Z"
  },
  "month": "2026-08",
  "monthlyUsed": 3,
  "monthlyLimit": 200,
  "monthlyRemaining": 197,
  "periodStart": "2026-08-01T00:00:00.000Z",
  "periodEnd": "2026-09-01T00:00:00.000Z",
  "resetsAt": "2026-09-01T00:00:00.000Z",
  "rateLimits": { "searchPerMinute": 30, "bulkPerMinute": 5, "historyPerMinute": 30, "adminPerMinute": 10 },
  "dailyUsed": 3,
  "dailyLimit": 200,
  "dailyRemaining": 197
}
```

- `monthlyUsed` is account-wide across the session and all owned API keys for
  the current UTC month.
- `dailyUsed` is the sum of today's usage for the session principal and every
  API key owned by the account. Per-key daily quotas remain independent; this
  aggregate is a dashboard view, not a shared daily bucket.
- When a subscription lapses to `past_due`/`canceled`/`incomplete`, the
  response shows `plan.id: "free"` while `subscription.status` reflects the
  stored status. Existing usage is not reset; the free ceiling immediately
  applies to new lookups.

Monthly buckets for a calendar month are not deleted when the month rolls
over; the previous month's row remains in `monthly_usage` until the account is
deleted. It contains only an account ID, month key, and count.

## Stripe integration

Only documented Stripe API surfaces are used:

- **Checkout**: `POST https://api.stripe.com/v1/checkout/sessions`
  (`application/x-www-form-urlencoded`, `Authorization: Bearer <STRIPE_SECRET_KEY>`)
  with `mode=subscription`, `line_items[0][price]`, `line_items[0][quantity]=1`,
  `success_url`, `cancel_url`, `client_reference_id=user:<id>`, and
  `metadata[user_id]`, `metadata[plan_id]`, `subscription_data[metadata][user_id]`,
  `subscription_data[metadata][plan_id]`.
- **Webhooks**: `Stripe-Signature: t=<unix>,v1=<hex hmac-sha256>` over
  `${t}.${rawRequestBody}` using `STRIPE_WEBHOOK_SECRET`.

### Configuration

| Variable | Purpose |
| --- | --- |
| `BILLING_PROVIDER` | `disabled` (default) or `stripe`. |
| `STRIPE_SECRET_KEY` | Required for `stripe`; placeholder-like values are rejected in production. Never logged or returned. |
| `STRIPE_WEBHOOK_SECRET` | Required for `stripe`; placeholder-like values rejected in production. |
| `STRIPE_API_BASE_URL` | Optional; default `https://api.stripe.com`; must be https in production, no credentials/query/fragment. |
| `BILLING_SUCCESS_URL`, `BILLING_CANCEL_URL` | Required absolute URLs for Checkout redirects; https in production. |
| `STRIPE_PRICE_STARTER`, `STRIPE_PRICE_PROFESSIONAL`, `STRIPE_PRICE_ENTERPRISE` | Optional Stripe Price IDs mapped to paid plans. A paid plan without a configured price cannot be checked out (`409 BILLING_PLAN_NOT_CONFIGURED`) and reports `purchaseAvailable: false`. |
| `BILLING_WEBHOOK_TOLERANCE_SECONDS` | Maximum allowed clock skew between the webhook timestamp and the server clock (default 300, range 30–3600). |

When `BILLING_PROVIDER=stripe`, startup validation requires the secret key,
webhook secret, and both redirect URLs, and fails fast with a
`ConfigurationError` listing missing fields (never their values).

### `POST /api/v1/billing/checkout`

- Auth: **user session only** (`Authorization: Bearer cis_…`). API keys receive
  `401 SESSION_REQUIRED`. Per-credential account-management rate limit
  (`admin` limiter) applies.
- Body: `{ "planId": "starter" | "professional" | "enterprise" }` (strict schema).
- Response `200` (`Cache-Control: no-store`):

  ```json
  {
    "provider": "stripe",
    "planId": "starter",
    "checkoutUrl": "https://checkout.stripe.com/c/pay/cs_test_...",
    "sessionId": "cs_test_...",
    "expiresAt": "2026-08-15T13:00:00.000Z"
  }
  ```

- Errors: `503 BILLING_NOT_CONFIGURED`, `409 BILLING_PLAN_NOT_CONFIGURED`,
  `400 VALIDATION_ERROR`, `503 BILLING_PROVIDER_UNAVAILABLE` (network/timeout),
  `502 BILLING_PROVIDER_REJECTED` (non-2xx from Stripe, upstream body never
  forwarded), `502 BILLING_PROVIDER_BAD_RESPONSE` (unexpected payload).
- Side effects: creates a Stripe Checkout Session and records a
  `billing.checkout_created` audit event `{ planId, provider, sessionId }`. It
  does **not** write a subscription or change entitlements.

### `POST /api/v1/billing/webhook`

- No caller authentication; authenticity comes from the signature.
- Body: the exact raw JSON bytes; the route reads a raw-body buffer captured by
  the JSON body parser before parsing. A missing/non-buffer body yields
  `400 INVALID_WEBHOOK_PAYLOAD`.
- Headers: `Stripe-Signature: t=<unix>,v1=<hex>` (multiple `v1` signatures are
  accepted; any valid one matches; 4 KiB header limit).
- Verification and validation, in order:
  1. Header structure and timestamp presence (`400 INVALID_WEBHOOK_SIGNATURE`).
  2. Timestamp within `BILLING_WEBHOOK_TOLERANCE_SECONDS`
     (`400 WEBHOOK_TIMESTAMP_INVALID`).
  3. HMAC-SHA256 comparison in constant time (`400 INVALID_WEBHOOK_SIGNATURE`).
  4. JSON parse and minimal event schema (`id`, `type`, `data.object`):
     `400 INVALID_WEBHOOK_PAYLOAD`.
- Processing: the verified event is inserted into `billing_events`
  (`event_id` primary key, provider, type, account ID, `received_at`) in the
  **same database transaction** as the subscription upsert. A duplicate
  `event_id` is a no-op for entitlements and returns
  `{ received: true, processed: false, duplicate: true, eventId, eventType }`
  with HTTP 200 so Stripe stops retrying.
- Handled event types:
  - `customer.subscription.created` / `updated` / `deleted` — update the
    subscription row and status as mapped above.
  - Any other event type (for example `checkout.session.completed`,
    `invoice.paid`) — recorded idempotently for deduplication, returns
    `processed: true, duplicate: false`, and does **not** change entitlements.
- Account resolution: an existing subscription is found by
  `(billing_provider, billing_subscription_id)`; otherwise `metadata.user_id`
  (positive integer) is used and the user must exist. Events that cannot be
  associated with an account or lack a subscription ID are recorded without
  entitlement changes.
- Plan selection:
  - If **at least one** `STRIPE_PRICE_*` is configured, only the billed price
    IDs in `data.object.items.data[*].price.id` select a plan. If none matches, the
    existing stored plan is kept (or `free` for a new row) — metadata can never
    upgrade an account in this mode.
  - If **no** `STRIPE_PRICE_*` is configured, `metadata.plan_id` is used as a
    documented fallback (must be a valid plan ID), else existing/free.
- Response is plain JSON (not the success envelope), HTTP 200. Errors use the
  normal JSON error envelope (`400`, `503 BILLING_NOT_CONFIGURED`). Processed
  events record an audit event `billing.event_processed` with the account
  principal `user:<id>` (null if unassociated) and detail
  `{ eventId, eventType, planId?, status? }`; duplicates are logged as
  `billing.event_duplicate`. Raw webhook bodies and secrets are never logged.

### Stripe setup checklist

1. Create one Stripe Product/Price per paid tier (recurring). Put the Price IDs
   in `STRIPE_PRICE_STARTER` / `STRIPE_PRICE_PROFESSIONAL` / `STRIPE_PRICE_ENTERPRISE`.
2. Create a webhook endpoint pointing at
   `https://<your-api-host>/api/v1/billing/webhook` subscribed to at least
   `customer.subscription.created`, `customer.subscription.updated`, and
   `customer.subscription.deleted` (other events are recorded only). Copy the
   endpoint signing secret into `STRIPE_WEBHOOK_SECRET`.
3. Set `BILLING_SUCCESS_URL` and `BILLING_CANCEL_URL` to your portal/site pages.
4. Start the API with `BILLING_PROVIDER=stripe` and the secrets from a secret
   manager. Confirm `GET /api/v1/plans` shows `purchaseAvailable: true` for the
   tiers you priced.
5. Test end to end with Stripe test-mode cards and the Stripe CLI before
   enabling live keys. Never grant entitlements from a success redirect.

`/api/v1/billing/webhook` must be reachable from Stripe's servers. It is
mounted on the same Express server as the API; if you put a reverse proxy or
WAF in front, allow `POST` to that path and preserve the raw request body
byte-for-byte (no JSON re-serialization). The route is not IP-allowlisted by the
application because Stripe recommends signature verification over fixed IPs.

## Billing provider extension point

`BillingProvider` (`src/billing/billing-provider.interface.ts`) defines
`createCheckoutSession` and `verifyWebhook`. `createBillingProvider`
(`src/billing/billing.factory.ts`) currently returns a `DisabledBillingProvider`
or the documented `StripeBillingProvider`. Adding another provider requires a
typed adapter that verifies its own webhook signatures against raw bytes and a
config/validation extension; do not add undocumented payment endpoints.

## Operational notes and limitations

- **One stored subscription per user.** A user has at most one row in
  `subscriptions`; starting a second Checkout for an already-subscribed user
  creates a second Stripe subscription, and the last processed webhook for any
  of the account's subscriptions determines the row. Create a Stripe Customer
  Portal / prevent duplicate checkouts before charging real customers if this
  matters for your business.
- **No cancellation or self-service portal endpoint is provided.** Cancellation
  and payment-method changes happen in Stripe (for example the Stripe Customer
  Portal) or through support; resulting status changes arrive via webhooks.
- **No refunds, proration, invoices, tax, or usage-based metering** are
  implemented. Quotas are enforced locally in `monthly_usage`; usage is not
  reported back to Stripe.
- **Webhook timestamp tolerance** limits replay of old captures; the
  `billing_events` primary key blocks duplicate event IDs forever (the table is
  removed only when the owning account is deleted, or by manual database
  maintenance).
- **Deletion**: deleting an account removes its subscription row, billing
  events, usage rows, and audit rows atomically. It does **not** cancel a live
  Stripe subscription — cancel it in Stripe first (or accept that the webhook
  for a deleted account is recorded without recreating the user).
- **Verified scope**: the Stripe adapter and webhook flow are covered by local
  stub-server tests (HMAC signing, status/price mapping, idempotency, error
  mapping) in `tests/phase4-billing.test.ts`. They have **not** been exercised
  against live Stripe keys or a real Stripe webhook in this environment. No real
  payment has been charged.
- `GET /api/v1/account/usage` reports usage to the signed-in user; there is no
  admin usage report or CSV export.
