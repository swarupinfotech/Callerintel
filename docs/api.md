# REST API reference

- **Base path:** `/api/v1` for the JSON API. The developer portal is served at `/`, `/portal`, `/portal/`, `/portal/app.js`, and `/portal/styles.css` on the same server.
- **Server:** `node dist/api/server.js` (or `npm start`), built by `createApp(runtime)` in `src/api/app.ts`
- **Default bind:** `127.0.0.1:3000`
- **Content type:** JSON request bodies (`application/json` and `application/*+json`, except the billing webhook which is verified on raw bytes of the parsed JSON body); success responses are available as JSON, XML, YAML, text, or CSV on most routes; errors are always JSON.

Related documents: [`docs/billing.md`](billing.md) (plans, quota semantics, Stripe flow), [`docs/providers.md`](providers.md) (provider pool and availability), [`docs/security.md`](security.md) (account/key security, abuse limits), [`docs/privacy.md`](privacy.md) (data handling and deletion).

## Conventions

### Success envelope

```json
{
  "success": true,
  "data": {},
  "meta": { "requestId": "…", "timestamp": "2026-12-30T04:16:10.697Z" }
}
```

For `?format=json` (the default) the envelope is returned as JSON. For any other format the **whole envelope** is rendered by the shared formatters (`src/formatters`): XML uses root `<callerintel>`, text/CSV/YAML render the envelope's data, and the content type matches the format.

**Raw JSON responses (no envelope):** `GET /api/v1/health/live`, `GET /api/v1/health/ready`, `GET /api/v1/health`, and `POST /api/v1/billing/webhook`.

### Error envelope

```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "The request could not be validated.",
    "details": [{ "path": "(root)", "message": "Unrecognized key: \"bogus\"" }],
    "retryAfterSeconds": 30
  },
  "meta": { "requestId": "…", "timestamp": "…" }
}
```

`details` and `retryAfterSeconds` appear only when relevant. `details` is either an array of `{ path, message }` validation issues (never containing submitted values) or an object with safe metadata (for example `{ requiredScope }`, `{ limit, used, requested, resetAt, scope }`). Unknown errors become `INTERNAL_ERROR` with a generic message; nothing about the exception is returned. Every `401` carries `WWW-Authenticate: Bearer realm="callerintel"`; any error with a retry delay carries `Retry-After`.

### Authentication

- **User session:** `Authorization: Bearer cis_…` returned by `POST /auth/verify-otp` or `POST /auth/password/login`.
- **API key:** `X-API-Key: <secret>` or `Authorization: Bearer <secret>` (`cik_…` for durable keys, or a static key from `CALLERINTEL_API_KEYS`).
- If `X-API-Key` is present it takes precedence. Otherwise a Bearer credential is tried as an API key first and then as a session token. Missing credentials → `401 AUTHENTICATION_REQUIRED`; malformed/wrong credentials → `401 INVALID_CREDENTIALS`.
- **Session-only routes:** `/api/v1/auth/logout`, `/api/v1/auth/logout-all`, every `/api/v1/account/*` route, and `POST /api/v1/billing/checkout` reject API keys with `401 SESSION_REQUIRED`.
- **Scopes:** sessions carry `search`, `bulk`, `history`, and additionally `admin` only when the user's `role` is `admin`. API keys carry only their configured scopes (`search`, `bulk`, `history`, `admin`). Missing scope → `403 INSUFFICIENT_SCOPE` with `details.requiredScope`. Authentication is checked before scope, which is checked before rate limiting and business logic.

### Headers

| Header | Direction | Notes |
| --- | --- | --- |
| `X-Request-Id` | request (optional) / response (always) | Accepted only if it matches `^[A-Za-z0-9._:-]{8,128}$`; otherwise a UUID is generated. Mirrored in `meta.requestId` and all logs for the request. |
| `X-API-Key` | request | API key secret. Takes precedence over `Authorization`. |
| `Authorization` | request | `Bearer <session token>` (`cis_…`) or `Bearer <api key secret>`. `POST /billing/webhook` uses `Stripe-Signature` instead. |
| `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` | response | Present on rate-limited routes: auth endpoints (`/auth/login`, `/verify-otp`, `/register`, `/verify-email`, `/resend-verification`, `/password/login`, `/password/forgot`, `/password/reset`, and `DELETE /account`), search, bulk, history, `/api-keys` management, `/account` key/session mutations, and `POST /billing/checkout`. `Reset` is seconds until the window resets. |
| `Retry-After` | response | Present on `429` responses and on provider/billing/email errors that carry a known retry delay. |
| `WWW-Authenticate` | response | `Bearer realm="callerintel"` on every `401`. |
| `Cache-Control` | response | `no-store` on responses carrying tokens, account data, API-key secrets, or checkout URLs (auth token/account responses, all `/account/*`, key create/rotate on `/api-keys` and `/account/api-keys`, `/billing/checkout`, health probes, portal HTML); `no-cache` on portal JS/CSS. |
| `Content-Security-Policy` and Helmet headers | response | Strict self-only CSP on every response (see [Developer portal](#developer-portal)). `X-Powered-By` is disabled. |

### Formats

`?format=json|xml|yaml|text|csv` is accepted on every success route **except** health (`/health`, `/health/live`, `/health/ready`), the portal, and `POST /billing/webhook`. That includes auth endpoints, account endpoints, `/plans`, `/providers`, and `/billing/checkout`. `GET /history` accepts `format` alongside `limit` and `offset`; `GET /providers` accepts `format` alongside `capability`. On these routes, unknown formats or unknown query parameters are rejected with `400 VALIDATION_ERROR` (`The query string is invalid.`). Health endpoints ignore query parameters.

| `format` | `Content-Type` | Notes |
| --- | --- | --- |
| `json` (default) | `application/json; charset=utf-8` | Envelope serialized as pretty JSON. |
| `xml` | `application/xml; charset=utf-8` | Envelope rendered under `<callerintel>`; arrays become repeated `<item>` elements; `null` becomes `nil="true"`. |
| `yaml` | `application/yaml; charset=utf-8` | Envelope rendered as YAML. |
| `text` | `text/plain; charset=utf-8` | Human-readable rendering (lookup, bulk report, history page, or generic). |
| `csv` | `text/csv; charset=utf-8` | CRLF rows with tailored headers for lookup results, bulk reports, history pages; generic flattened CSV otherwise. |

`POST /api/v1/api-keys`, `POST /api/v1/api-keys/:id/rotate`, `POST /api/v1/account/api-keys`, and `POST /api/v1/account/api-keys/:id/rotate` include the raw secret in the response body only; those responses carry `Cache-Control: no-store`. Their `?format=` variants are rendered from the same data, so treat non-JSON responses from these routes as secrets too.

### Validation rules

- Request bodies and the query strings of routes that accept `format` are validated with **strict** Zod schemas: unrecognized keys are errors. Health endpoints and the portal take no body and ignore query parameters.
- Malformed JSON → `400 VALIDATION_ERROR` with message `Request body must be valid JSON.` Bodies exceeding `API_BODY_LIMIT_KB` → `413 PAYLOAD_TOO_LARGE`. A missing or non-JSON content type leaves `req.body` undefined and fails schema validation with `VALIDATION_ERROR` (including the billing webhook, which then fails as `INVALID_WEBHOOK_PAYLOAD`).
- Phone inputs: 1–64 characters after trimming, digits with an optional leading `+` and common separators (spaces, `()`, `.`, `-`); control characters are rejected. National-format numbers use `defaultCountry` or the server's `DEFAULT_COUNTRY`.
- `defaultCountry` (where accepted): two ASCII letters, case-insensitive; must be a country supported by libphonenumber.
- `challengeId`: `^[A-Za-z0-9._:~-]{1,256}$`. `code`: 4–10 digits.
- Account emails: 3–254 characters after trimming; validated by `normalizeEmailAddress` (lowercased, common syntax rules). Account passwords: 1–512 characters at the schema level; account creation/reset additionally enforce the password policy (10–128 characters, not blank, no control characters) → `400 VALIDATION_ERROR` with `details` targeting `password`. Password login treats passwords longer than 256 characters as invalid without verifying.
- Account tokens (`token`): 1–256 characters trimmed; `verify-email` and `password/reset` additionally require the opaque token format (20–200 characters, `^[A-Za-z0-9_-]+$`) and otherwise fail with `400 INVALID_TOKEN` (a malformed token is reported as invalid, not as a schema error, once it is a non-empty trimmed string ≤ 256).
- API-key `id`: `[A-Za-z0-9_-]{1,64}`; session `id`: `^[A-Za-z0-9_-]{8,64}$`; provider capability filter: one of `caller_name`, `business_name`, `line_type`, `carrier`.
- `POST /account` deletion requires `{"confirm":"DELETE"}` exactly; `POST /billing/checkout` `planId` must be one of `starter`, `professional`, `enterprise`.

---

## Endpoints

### Health

#### `GET /api/v1/health`

Legacy detailed health endpoint. Raw JSON, no envelope, query parameters ignored, `Cache-Control: no-store`. Never calls a data provider and never spends quota.

```json
{
  "status": "ok",
  "version": "1.0.0",
  "timestamp": "2026-12-30T04:16:10.157Z",
  "uptimeSeconds": 4,
  "checks": { "database": "ok" },
  "provider": {
    "name": "mock",
    "simulated": true,
    "status": "configured",
    "health": {
      "state": "unobserved",
      "totalSuccesses": 0,
      "totalFailures": 0,
      "consecutiveFailures": 0,
      "lastSuccessAt": null,
      "lastFailureAt": null,
      "lastErrorCode": null
    }
  },
  "providers": [
    {
      "name": "mock",
      "default": true,
      "simulated": true,
      "capabilities": ["caller_name", "business_name", "line_type", "carrier"],
      "available": true,
      "status": "available",
      "circuit": "closed"
    }
  ]
}
```

- `200` when the database health check succeeds; `503` with `status: "degraded"` and `checks.database: "error"` otherwise. Database error details are logged, never returned.
- `provider` is the **default** provider's passive summary (kept for compatibility): `name`, `simulated`, `status` (`"configured"` or `"degraded"`), and `health` (passive counters/state since process start, never active probes).
- `providers` lists every configured provider with its name, default flag, simulated flag, declared capabilities, `available`, availability status, and circuit state.
- A failed lookup sets passive health to `degraded` and `/health` still returns `200` while the database check passes; the next successful lookup resets it. Health never contains phone numbers, response bodies, provider messages, URLs, or credentials.

#### `GET /api/v1/health/live`

Liveness probe, raw JSON, `Cache-Control: no-store`, no dependency checks. Always `200` while the process can serve HTTP.

```json
{ "status": "ok", "version": "1.0.0", "timestamp": "2026-12-30T04:16:10.157Z" }
```

#### `GET /api/v1/health/ready`

Readiness probe, raw JSON, `Cache-Control: no-store`. Checks that the database answers a health query **and** at least one configured provider that declares `caller_name` is usable (availability status is not `temporarily_unavailable`, i.e. its circuit is not open). It never calls a provider.

```json
{
  "status": "ready",
  "version": "1.0.0",
  "timestamp": "2026-12-30T04:16:10.157Z",
  "checks": { "database": "ok", "providers": "ok" }
}
```

Not ready → `503`:

```json
{
  "status": "not_ready",
  "version": "1.0.0",
  "timestamp": "2026-12-30T04:16:10.157Z",
  "checks": { "database": "error", "providers": "unavailable" }
}
```

- `checks.database` is `"ok"` or `"error"`; `checks.providers` is `"ok"` or `"unavailable"`.
- Readiness recovers without a restart once the database is reachable again and at least one caller-name provider is available (for example after a cooldown moves an open circuit to half-open). See [`docs/deployment.md`](deployment.md) for probe wiring.
- A degraded or half-open circuit still counts as available for readiness; only open circuits make all providers unavailable. A pool with no `caller_name` provider is never ready.

### Authentication — one-time-code (OTP) login

These routes remain available for compatibility and CLI login. Email/password accounts use the routes in the next subsection.

#### `POST /api/v1/auth/login`

Requests a one-time verification code. Rate limited per client IP (`RATE_LIMIT_AUTH_*`, shared with all other auth routes and account deletion).

**Body**

```json
{ "identifier": "demo@example.test" }
```

`identifier` (required, 3–254 chars): email address or phone number. Emails are lowercased. Phone numbers become E.164 using `DEFAULT_COUNTRY` for national-format input. Invalid identifiers → `400 VALIDATION_ERROR`.

**Response `200`**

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
  "meta": { "requestId": "…", "timestamp": "…" }
}
```

| Field | Notes |
| --- | --- |
| `challengeId` | Opaque provider challenge identifier, passed back to `verify-otp`. |
| `expiresAt` | Challenge expiry (provider-supplied, or server-side `AUTH_PROVIDER_OTP_TTL_MINUTES` fallback). |
| `channel` | `email` or `sms`. |
| `destinationMasked` | Masked destination: `d***@example.test` for emails, `+91******3210` for phones. |
| `message` | Neutral wording used for every destination (no account enumeration). |
| `developmentCode` | **Only** with the non-production development OTP provider. Never present with `AUTH_PROVIDER=http`, and that provider is required in production. |

**Errors:** `400 VALIDATION_ERROR`, `429 RATE_LIMITED`, `503 AUTH_PROVIDER_UNAVAILABLE` / `AUTH_PROVIDER_AUTH_FAILED` / `AUTH_PROVIDER_RATE_LIMITED`, `502 AUTH_PROVIDER_BAD_RESPONSE`.

#### `POST /api/v1/auth/verify-otp`

Verifies the code and creates a bearer session. Rate limited per client IP (shares the auth limiter). Response carries `Cache-Control: no-store`.

**Body**

```json
{ "identifier": "demo@example.test", "challengeId": "98b8ef96-9e75-410e-92c1-4b252feb42a3", "code": "537162" }
```

`identifier` must be the same login identifier used for the challenge. `code` is 4–10 digits.

**Response `200`** (the token is shown here for documentation; treat it as a secret)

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
  "meta": { "requestId": "…", "timestamp": "…" }
}
```

- The user account is created on first successful OTP verification, keyed by `HMAC(identifier)`. Only the HMAC of the token is stored. `expiresAt` = now + `SESSION_TTL_MINUTES` (absolute lifetime). Separately, a session is rejected once `SESSION_IDLE_TIMEOUT_MINUTES` (default 30, capped at the absolute lifetime) pass without an authenticated request; each successful authenticated request refreshes the idle deadline.
- `role` is `user` by default. There is no API to create admin users; roles are managed directly in the `users` table if needed. Session scopes are derived from the role: `search`, `bulk`, and `history` for `role: "user"`, plus `admin` for `role: "admin"`.

**Errors:** `400 VALIDATION_ERROR` (bad identifier, challenge id, or code format), `401 INVALID_OTP` (code rejected, expired, or challenge unknown — carries `WWW-Authenticate`), `429 RATE_LIMITED`, `503`/`502` auth-provider errors.

### Authentication — email/password accounts

All routes in this subsection are rate limited per client IP by the shared auth limiter (`RATE_LIMIT_AUTH_MAX` per `RATE_LIMIT_AUTH_WINDOW_MINUTES`) and set `Cache-Control: no-store`. Support `?format=`. Registration, resend, and forgot responses are deliberately identical for existing and non-existing addresses (no account enumeration).

#### `POST /api/v1/auth/register`

**Body** (strict)

```json
{ "email": "user@example.com", "password": "a-long-passphrase" }
```

- `email`: 3–254 chars, trimmed, valid email syntax, lowercased.
- `password`: must satisfy the new-password policy (10–128 chars, not blank, no control characters) → otherwise `400 VALIDATION_ERROR` with `details: [{ path: "password", message }]`.

**Response `202`**

```json
{
  "success": true,
  "data": {
    "message": "If this address can receive email, a verification link has been sent. Verify your email before signing in.",
    "developmentToken": "cev_…"
  },
  "meta": { "requestId": "…", "timestamp": "…" }
}
```

- `developmentToken` is present **only** outside production when `EMAIL_PROVIDER=development` and token issuance succeeded. Never returned with the HTTP email provider or in production.
- Existing addresses (including OTP-only users without a password) return the same message without `developmentToken` and record `account.registration_skipped`. New accounts are created with `role: "user"`, unverified email, and the scrypt password hash.
- The verification token is single-use, stored only as a keyed hash, and expires after `EMAIL_VERIFICATION_TTL_MINUTES` (default 60). Requesting a new token invalidates earlier unused verification tokens for that account.

**Errors:** `400 VALIDATION_ERROR`, `429 RATE_LIMITED`, `503 EMAIL_PROVIDER_NOT_CONFIGURED` (when `EMAIL_PROVIDER=disabled`). With `EMAIL_PROVIDER=http`, a delivery outage still returns `202` (logged `account.email_delivery_failed`) without `developmentToken`.

#### `POST /api/v1/auth/verify-email`

**Body** `{ "token": "cev_…" }`

**Response `200`**

```json
{ "success": true, "data": { "message": "Email address verified. You can now sign in." }, "meta": { "requestId": "…", "timestamp": "…" } }
```

- Consumes the token atomically, marks the email verified, invalidates other verification tokens of the account, and audits `account.email_verified`.
- Invalid, already-used, expired, or wrong-purpose tokens → `400 INVALID_TOKEN` (`details` absent). Tokens are single-use; a second verification attempt returns `INVALID_TOKEN`.
- Works regardless of the current email provider mode (a previously issued token can still be verified when email is later disabled).

**Errors:** `400 VALIDATION_ERROR`, `400 INVALID_TOKEN`, `429 RATE_LIMITED`.

#### `POST /api/v1/auth/resend-verification`

**Body** `{ "email": "user@example.com" }`

**Response `202`** — same shape as register:

```json
{ "success": true, "data": { "message": "If this address is registered and unverified, a new verification link has been sent." }, "meta": { "requestId": "…", "timestamp": "…" } }
```

- Sends a new verification token only when the address belongs to an unverified account with a password. Unknown, already-verified, and OTP-only accounts get the same response. A new token invalidates earlier unused verification tokens. `developmentToken` follows the same rule as register.

**Errors:** `400 VALIDATION_ERROR`, `429 RATE_LIMITED`, `503 EMAIL_PROVIDER_NOT_CONFIGURED`.

#### `POST /api/v1/auth/password/login`

**Body** `{ "email": "user@example.com", "password": "a-long-passphrase" }`

**Response `200`**

```json
{
  "success": true,
  "data": {
    "token": "cis_…",
    "tokenType": "Bearer",
    "expiresAt": "2026-12-30T05:16:10.427Z",
    "user": {
      "id": 1,
      "identifierMasked": "u***@example.com",
      "role": "user",
      "createdAt": "2026-12-30T04:16:10.427Z",
      "lastLoginAt": "2026-12-30T04:16:10.427Z"
    }
  },
  "meta": { "requestId": "…", "timestamp": "…" }
}
```

- Wrong password, unknown email, and accounts without a password hash all return the same `401 INVALID_CREDENTIALS` after comparable scrypt work. Passwords > 256 characters are rejected as invalid credentials without running scrypt.
- Correct password but unverified email → `403 EMAIL_NOT_VERIFIED`.
- Success records `lastLoginAt`, creates a normal `cis_` session (same TTL/idle rules as OTP sessions), and audits `auth.login_succeeded` with `channel: "email", method: "password"`.
- `role` and session scopes follow the user record as above.

**Errors:** `400 VALIDATION_ERROR` (or `INVALID_CREDENTIALS` for non-string/oversized password via schema? schema requires 1–512 string), `401 INVALID_CREDENTIALS`, `403 EMAIL_NOT_VERIFIED`, `429 RATE_LIMITED`.

#### `POST /api/v1/auth/password/forgot`

**Body** `{ "email": "user@example.com" }`

**Response `202`**

```json
{ "success": true, "data": { "message": "If an account exists for this address, a password reset link has been sent." }, "meta": { "requestId": "…", "timestamp": "…" } }
```

- Issues a reset token (`cpr_…`, TTL `PASSWORD_RESET_TTL_MINUTES`, default 30) only for existing accounts with a password; invalidates earlier unused reset tokens; response is identical for all addresses. `developmentToken` follows the same rule as register.

**Errors:** `400 VALIDATION_ERROR`, `429 RATE_LIMITED`, `503 EMAIL_PROVIDER_NOT_CONFIGURED`.

#### `POST /api/v1/auth/password/reset`

**Body** `{ "token": "cpr_…", "password": "a-new-long-passphrase" }`

**Response `200`**

```json
{ "success": true, "data": { "message": "Password has been reset. Sign in with your new password.", "revokedSessions": 3 }, "meta": { "requestId": "…", "timestamp": "…" } }
```

- Validates the new password policy first, consumes the reset token atomically, stores the new scrypt hash, invalidates remaining reset tokens, and **revokes every active session** of the account (`revokedSessions` is the number revoked). Audited as `account.password_reset_completed`.
- Invalid, used, expired, or wrong-purpose tokens → `400 INVALID_TOKEN`. A reset does not verify an unverified email; login still requires verification.

**Errors:** `400 VALIDATION_ERROR` (password policy), `400 INVALID_TOKEN`, `429 RATE_LIMITED`.

### Authentication — sessions

#### `POST /api/v1/auth/logout`

Revokes the session used for the request. **User session only**; API keys receive `401 SESSION_REQUIRED`. No request body is required.

```json
{ "success": true, "data": { "message": "Logged out successfully." }, "meta": { "requestId": "…", "timestamp": "…" } }
```

After logout, the same token returns `401 INVALID_CREDENTIALS` on every protected route.

**Errors:** `401 AUTHENTICATION_REQUIRED`, `401 INVALID_CREDENTIALS`, `401 SESSION_REQUIRED`, `400 VALIDATION_ERROR` (unexpected query parameters).

#### `POST /api/v1/auth/logout-all`

Revokes **every** active session for the authenticated user, including the one used for the request. **User session only**; API keys receive `401 SESSION_REQUIRED`. No request body is required.

```json
{
  "success": true,
  "data": { "message": "All sessions have been logged out.", "revokedSessions": 3 },
  "meta": { "requestId": "…", "timestamp": "…" }
}
```

An audit event `auth.logout_all` records `{ revokedSessions }` under the user principal. Every revoked token (including the caller's) returns `401 INVALID_CREDENTIALS` afterward.

**Errors:** `401 AUTHENTICATION_REQUIRED`, `401 INVALID_CREDENTIALS`, `401 SESSION_REQUIRED`, `400 VALIDATION_ERROR` (unexpected query parameters).

### Account self-service (`/api/v1/account`)

Every route in this group requires a **user session** (`authenticate` + `requireUserSession`); API keys receive `401 SESSION_REQUIRED`. All responses set `Cache-Control: no-store` and support `?format=`. Users can only see or modify their own account, sessions, and API keys; another user's key/session ID is reported as `404` (existence is not disclosed).

#### `GET /api/v1/account/me`

**Response `200`**

```json
{
  "success": true,
  "data": {
    "id": 42,
    "identifierMasked": "u***@example.com",
    "role": "user",
    "createdAt": "2026-12-30T04:16:10.427Z",
    "lastLoginAt": "2026-12-30T04:16:10.427Z",
    "emailVerified": true,
    "emailVerifiedAt": "2026-12-30T04:20:00.000Z",
    "hasPassword": true
  },
  "meta": { "requestId": "…", "timestamp": "…" }
}
```

- `emailVerified` is `Boolean(emailVerifiedAt)`; `hasPassword` is `Boolean(passwordHash)` (false for OTP-only users). The email address is never returned in full.
- If the user row no longer exists for a still-valid session → `401 INVALID_SESSION`.

**Errors:** `400 VALIDATION_ERROR` (unexpected query parameters), `401 AUTHENTICATION_REQUIRED`, `401 INVALID_CREDENTIALS`, `401 SESSION_REQUIRED`, `401 INVALID_SESSION`.

#### `GET /api/v1/account/usage`

Plan, subscription state, monthly and daily usage. Field semantics are detailed in [`docs/billing.md`](billing.md#usage-dashboard).

**Response `200`**

```json
{
  "success": true,
  "data": {
    "accountId": "user:42",
    "plan": {
      "id": "free",
      "name": "Free",
      "monthlyLookups": 200,
      "maxApiKeys": 2,
      "rateLimits": { "searchPerMinute": 30, "bulkPerMinute": 5, "historyPerMinute": 30, "adminPerMinute": 10 }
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
      "createdAt": "2026-12-30T04:16:10.000Z",
      "updatedAt": "2026-12-30T04:16:10.000Z"
    },
    "month": "2026-12",
    "monthlyUsed": 3,
    "monthlyLimit": 200,
    "monthlyRemaining": 197,
    "periodStart": "2026-12-01T00:00:00.000Z",
    "periodEnd": "2027-01-01T00:00:00.000Z",
    "resetsAt": "2027-01-01T00:00:00.000Z",
    "rateLimits": { "searchPerMinute": 30, "bulkPerMinute": 5, "historyPerMinute": 30, "adminPerMinute": 10 },
    "dailyUsed": 3,
    "dailyLimit": 200,
    "dailyRemaining": 197
  },
  "meta": { "requestId": "…", "timestamp": "…" }
}
```

- `plan` is the **effective** plan: the default plan when no subscription row exists, the stored plan only while `status === "active"`, otherwise `free`. `subscription` is the stored row, or a synthetic active default-plan view with `billingProvider: "none"` when none exists.
- `monthlyUsed` is account-wide across the session principal and all account-owned API keys for the current UTC month (`month` = `YYYY-MM`, `periodStart`/`periodEnd`/`resetsAt` are UTC month bounds).
- `dailyUsed` is the sum of today's (UTC) usage for `user:<id>` and every API key owned by the account. Per-credential daily quotas (`DAILY_LOOKUP_QUOTA`) remain independent buckets; this aggregate is a dashboard view.
- A lapsed subscription (`past_due`, `canceled`, `incomplete`) shows `plan.id: "free"` with the stored `subscription.status`; usage is not reset.

**Errors:** `400`, `401` (as above).

#### `GET /api/v1/account/sessions`

Lists the account's active (unrevoked, unexpired) sessions. Newest first per storage order.

**Response `200`**

```json
{
  "success": true,
  "data": {
    "items": [
      {
        "id": "Xh3k9Q2mZ1s7aB4c",
        "createdAt": "2026-12-30T04:16:10.427Z",
        "expiresAt": "2026-12-30T05:16:10.427Z",
        "lastSeenAt": "2026-12-30T04:20:00.000Z",
        "current": true
      }
    ],
    "total": 1
  },
  "meta": { "requestId": "…", "timestamp": "…" }
}
```

- `id` is a non-reversible public identifier derived from the session token hash (16-character base64url shortened hash), not the token or its hash. `current` marks the session used for this request. `lastSeenAt` may be `null`. Token hashes are never returned. This read is not separately rate limited beyond authentication.

**Errors:** `400`, `401` (as above).

#### `DELETE /api/v1/account/sessions/:id`

Revokes one of the account's own active sessions. Rate limited with the per-credential admin limiter (`RATE_LIMIT_ADMIN_PER_MINUTE` with the effective plan ceiling).

- `:id` must match `^[A-Za-z0-9_-]{8,64}$` → otherwise `400 VALIDATION_ERROR`.

**Response `200`**

```json
{ "success": true, "data": { "id": "Xh3k9Q2mZ1s7aB4c", "revoked": true, "current": false }, "meta": { "requestId": "…", "timestamp": "…" } }
```

- `current: true` when the caller revoked its own session (the response is still returned; subsequent requests with that token fail with `401 INVALID_CREDENTIALS`). Audited as `auth.session_revoked` with `{ current }`.
- Unknown, already revoked, expired, or another user's session → `404 NOT_FOUND`.

**Errors:** `400 VALIDATION_ERROR`, `401` (as above), `404 NOT_FOUND`, `429 RATE_LIMITED`.

#### `GET /api/v1/account/api-keys`

Lists metadata for API keys owned by the account. Never includes secrets or hashes; does not include keys with `owner_user_id = null` (legacy/admin-created keys).

**Response `200`**

```json
{
  "success": true,
  "data": {
    "items": [
      {
        "id": "key_a1b2c3d4e5f6",
        "name": "Production backend",
        "scopes": ["search", "bulk", "history"],
        "createdAt": "2026-12-30T04:16:10.000Z",
        "expiresAt": null,
        "revokedAt": null,
        "lastUsedAt": null
      }
    ],
    "total": 1
  },
  "meta": { "requestId": "…", "timestamp": "…" }
}
```

**Errors:** `400`, `401` (as above).

#### `POST /api/v1/account/api-keys`

Creates an account-owned API key. Rate limited with the admin limiter (effective plan ceiling applies). Response `Cache-Control: no-store`.

**Body** (strict)

```json
{ "name": "Production backend", "scopes": ["search", "bulk", "history"], "expiresAt": "2027-01-01T00:00:00.000Z" }
```

- `name` (required): 1–100 chars trimmed, non-blank.
- `scopes` (optional): non-empty array drawn only from `search`, `bulk`, `history` (the `admin` scope is rejected as a validation error — it is reserved for deployment administrators). Defaults to all three.
- `expiresAt` (optional): ISO-8601 timestamp with timezone; must be in the future. Omit for a non-expiring key.
- The key `id` is always generated by the server (`key_<12 hex>`). Unknown body fields are rejected.

**Response `201`** — metadata plus the raw secret **once**:

```json
{
  "success": true,
  "data": {
    "id": "key_a1b2c3d4e5f6",
    "name": "Production backend",
    "scopes": ["search", "bulk", "history"],
    "createdAt": "2026-12-30T04:16:10.000Z",
    "expiresAt": "2027-01-01T00:00:00.000Z",
    "revokedAt": null,
    "lastUsedAt": null,
    "secret": "cik_…"
  },
  "meta": { "requestId": "…", "timestamp": "…" }
}
```

- Secrets are `cik_` + 32 random bytes (base64url); only the keyed HMAC is stored.
- The number of active (unrevoked, unexpired) owned keys is checked against the effective plan's `maxApiKeys`; exceeding it → `409 API_KEY_LIMIT_REACHED` (details include `limit`). Creation for the same owner is serialized in-process; across multiple API instances the limit is not strictly atomic (see [`docs/billing.md`](billing.md)).
- Audited as `apikey.created` with actor `user:<id>`, `keyId`, `scopes`, `expiresAt`, `ownerUserId`; the secret is never audited or logged.

**Errors:** `400 VALIDATION_ERROR`, `401` (as above), `409 API_KEY_LIMIT_REACHED`, `429 RATE_LIMITED`.

#### `POST /api/v1/account/api-keys/:id/rotate`

Replaces the secret of an owned key; the old secret stops working immediately. Rate limited with the admin limiter. Response `Cache-Control: no-store`.

- `:id` must match `[A-Za-z0-9_-]{1,64}`.

**Response `200`** — same shape as create (metadata + new `secret` once). `createdAt` is retained; `lastUsedAt` resets/reflects the record.

**Errors:** `400 VALIDATION_ERROR`, `401`, `404 NOT_FOUND` (unknown key or owned by another user), `409 API_KEY_REVOKED` (revoked key), `409 API_KEY_EXPIRED` (expired key), `409 API_KEY_CONFLICT` (generated secret collided; retry), `429 RATE_LIMITED`. Rotation does not consume the active-key allowance.

#### `DELETE /api/v1/account/api-keys/:id`

Revokes an owned key. Idempotent if already revoked; the secret stops working immediately. Rate limited with the admin limiter.

**Response `200`** — key metadata without `secret`.

**Errors:** `400 VALIDATION_ERROR`, `401`, `404 NOT_FOUND` (unknown key or owned by another user), `429 RATE_LIMITED`.

#### `DELETE /api/v1/account`

Permanently deletes the authenticated account and every account-owned row in one transaction. Rate limited with the auth IP limiter. Response `Cache-Control: no-store`.

**Body** (required, strict)

```json
{ "confirm": "DELETE" }
```

**Response `200`**

```json
{
  "success": true,
  "data": {
    "deleted": true,
    "removed": {
      "sessions": 2,
      "apiKeys": 1,
      "subscriptions": 1,
      "lookupHistory": 4,
      "auditEvents": 3,
      "monthlyUsage": 1,
      "dailyUsage": 2,
      "billingEvents": 0
    }
  },
  "meta": { "requestId": "…", "timestamp": "…" }
}
```

- Removes: all sessions, all account-owned API keys, the subscription row, lookup history for `user:<id>` and every owned key principal, audit events for the user and owned key principals, monthly usage, daily usage counters, account tokens, and billing events linked to the account. The caller's session is deleted, so the token is invalid immediately after the response.
- After deletion an audit event `account.deleted` is recorded with a **null principal** and the removed counts only, so the deleted account's identifiers are not reintroduced. Equivalent rows of other accounts are unaffected.
- Deletion does **not** cancel a live billing-provider subscription; cancel it with the provider first (see [`docs/billing.md`](billing.md)).
- Wrong/missing confirmation → `400 VALIDATION_ERROR`.

**Errors:** `400 VALIDATION_ERROR`, `401` (as above), `429 RATE_LIMITED`.

### Durable API keys — administrative (`/api/v1/api-keys`)

Administrative lifecycle endpoints for API keys stored in the database, including legacy/deployment-level keys not owned by an account. Every route requires authentication, the `admin` scope, and the per-credential admin rate limit (`RATE_LIMIT_ADMIN_PER_MINUTE`, default 30/minute). The `admin` scope is granted to API keys configured with `admin` in `CALLERINTEL_API_KEYS`, durable keys created here with the `admin` scope, and user sessions whose user has `role: "admin"` in the `users` table (no role API). Ordinary user sessions (`role: "user"`) never have it. Keys created here have no owning account, so they consume only the daily quota (not monthly plan quota) and use deployment-wide rate limits. Keep admin credentials few and rotate them.

| Method & path | Success | Purpose |
| --- | --- | --- |
| `GET /api/v1/api-keys` | `200` | Lists key metadata: `{ items, total }` for **all** durable keys (owned and unowned). Never includes secrets or hashes. |
| `POST /api/v1/api-keys` | `201` | Creates a key. Returns metadata plus the raw `secret` **once** (`Cache-Control: no-store`). |
| `POST /api/v1/api-keys/:id/rotate` | `200` | Replaces the key's secret. Returns metadata plus a new raw `secret` **once**; the old secret stops working immediately. |
| `DELETE /api/v1/api-keys/:id` | `200` | Revokes the key (idempotent if already revoked). The secret stops working immediately. |

**Create body** (all fields optional; unknown fields rejected):

```json
{ "id": "svc-billing", "name": "Billing service", "scopes": ["search", "history"], "expiresAt": "2027-01-01T00:00:00.000Z" }
```

- `id`: `[A-Za-z0-9_-]{1,64}`; generated as `key_<12 hex>` when omitted. IDs configured in `CALLERINTEL_API_KEYS` (and any existing durable key ID) cannot be reused.
- `name`: 1–100 characters; defaults to the id.
- `scopes`: non-empty subset of `search`, `bulk`, `history`, `admin`; defaults to `search`, `bulk`, `history`.
- `expiresAt`: ISO-8601 timestamp with timezone, must be in the future. Omit for a non-expiring key.
- Admin-created keys have no owning account (`owner_user_id = null`), so they are not listed or manageable under `/account/api-keys`, do not consume monthly plan quota, and keep deployment-wide rate limits.

**Create / rotate response `data`** (`?format=` supported):

```json
{
  "id": "svc-billing",
  "name": "Billing service",
  "scopes": ["search", "history"],
  "createdAt": "2026-12-30T04:16:10.000Z",
  "expiresAt": "2027-01-01T00:00:00.000Z",
  "revokedAt": null,
  "lastUsedAt": null,
  "secret": "cik_…"
}
```

- Generated secrets are `cik_` + 32 random bytes (base64url); only the keyed HMAC hash is stored. `lastUsedAt` is updated (best-effort) on successful authentication. List/revoke responses contain metadata only (`{ id, name, scopes, createdAt, expiresAt, revokedAt, lastUsedAt }`).
- Expired, revoked, unknown, and malformed keys all fail authentication identically (`401 INVALID_CREDENTIALS`).
- Lifecycle events `apikey.created`, `apikey.rotated`, and `apikey.revoked` are audited with the authenticated admin principal and request ID, the key ID, and never the secret.

**Errors:** `400 VALIDATION_ERROR`, `401 AUTHENTICATION_REQUIRED` / `INVALID_CREDENTIALS`, `403 INSUFFICIENT_SCOPE` (`details.requiredScope: "admin"`), `404 NOT_FOUND` (unknown key id on rotate/revoke), `409 API_KEY_EXISTS` (id already exists or is reserved by `CALLERINTEL_API_KEYS`), `409 API_KEY_REVOKED` (rotate on a revoked key), `409 API_KEY_EXPIRED` (rotate on an expired key), `429 RATE_LIMITED`.

### Search and history

#### `POST /api/v1/search`

Single phone-number lookup. Requires the `search` scope.

**Body**

```json
{ "number": "+14155552671", "defaultCountry": "US" }
```

`number` (required, trimmed 1–64 chars); `defaultCountry` (optional two-letter code). No other fields are accepted.

**Processing order:** authenticate → require `search` scope → per-credential rate limit (effective limit = `min(RATE_LIMIT_SEARCH_PER_MINUTE, plan.searchPerMinute)` for account-owned credentials) → validate body → hourly abuse ceiling (`cost 1`) → consume 1 unit of daily quota, and for account-owned credentials 1 unit of monthly plan quota atomically → lookup → observe/audit → format response.

**Response `200`** — `data` is a `LookupResult`:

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

`LookupResult` fields:

| Field | Type | Notes |
| --- | --- | --- |
| `status` | `"found" \| "not_found"` | `not_found` when the provider has no record (or answered `404`). |
| `phone` | `PhoneInfo` | `e164`, `international`, `nationalNumber`, `countryCode`, `country` (ISO code or `null`), `region` (display name or `null`). |
| `caller` | `CallerInfo \| null` | `null` when `status` is `not_found`. Otherwise `{ kind: "personal" \| "business", displayName, name, business: { name, category, website } \| null, location: { country, region } \| null }`. For businesses `kind` is `"business"`, `displayName` is the business name, and `name` is `null`. |
| `confidence` | `{ score: number, level: "high" \| "medium" \| "low" } \| null` | `null` when not found. `high` ≥ 0.8, `medium` ≥ 0.5. |
| `dataTimestamp` | ISO string \| `null` | Freshness of the provider's data, if the provider supplied it. |
| `provider` | `ProviderAttributionInfo` | `name` is the configured name of the provider that **served** this lookup (after pool failover this is the actual upstream, not necessarily the default alias), `source`, `attribution`, `url` (or `null`), `retrievedAt`, `simulated`. |
| `disclaimer` | string | Simulated-data disclaimer when `provider.simulated` is `true`; authorized-provider disclaimer otherwise. |

**Errors:** `400 VALIDATION_ERROR` (bad phone, unknown field), `401`, `403 INSUFFICIENT_SCOPE`, `429 RATE_LIMITED`, `429 ABUSE_LIMIT_EXCEEDED` (details `{ metric: "lookups", limit, requested, resetAt }`), `429 DAILY_QUOTA_EXCEEDED` (details `{ scope: "daily", limit, used, requested, resetAt }`), `429 MONTHLY_QUOTA_EXCEEDED` (details `{ scope: "monthly", limit, used, requested, resetAt }`), provider errors (`503`/`502` — see error table).

#### `POST /api/v1/search/bulk`

Bulk lookup within a single request. Requires the `bulk` scope. **Maximum 30 numbers per request** (the SDK/CLI maximum is `BULK_MAX_NUMBERS`; the REST route is fixed at 30).

**Body**

```json
{ "numbers": ["+919876543210", "not-a-number", "+919876543210"], "batchSize": 2, "concurrency": 2 }
```

- `numbers`: required array of 1–30 trimmed non-blank strings (each ≤ 64 chars).
- `batchSize`: optional integer 1–30 (default from `runtime.client.bulk` → `BULK_BATCH_SIZE`).
- `concurrency`: optional integer 1–10 (default `BULK_CONCURRENCY`).
- No other fields are accepted.

**Processing order:** authenticate → require `bulk` scope → per-credential rate limit (effective plan ceiling) → validate body → reserve `numbers.length` units on the hourly bulk abuse ceiling (`ABUSE_BULK_ENTRIES_PER_HOUR`) → consume `numbers.length` units of daily quota and (for account-owned credentials) monthly plan quota atomically → bulk engine → format response. Duplicates and invalid entries are charged.

**Response `200`** — `data` is a `BulkSearchResult` (`results` truncated here for readability):

```json
{
  "success": true,
  "data": {
    "batchId": "46c76350-8173-4a80-bc71-6c1b3d677716",
    "startedAt": "2026-12-30T04:16:10.728Z",
    "completedAt": "2026-12-30T04:16:10.751Z",
    "batchSize": 2,
    "concurrency": 2,
    "totalBatches": 1,
    "provider": { "name": "mock", "simulated": true },
    "summary": { "requested": 3, "unique": 1, "success": 1, "notFound": 0, "invalid": 1, "duplicate": 1, "errors": 0 },
    "results": [
      {
        "index": 0,
        "input": "+919876543210",
        "status": "success",
        "phone": { "e164": "+919876543210", "international": "+91 98765 43210", "nationalNumber": "9876543210", "countryCode": "91", "country": "IN", "region": "India" },
        "result": { "status": "found", "phone": { "…": "…" }, "caller": { "…": "…" }, "confidence": { "score": 0.6, "level": "medium" }, "dataTimestamp": "…", "provider": { "…": "…" }, "disclaimer": "…" }
      },
      {
        "index": 1,
        "input": "not-a-number",
        "status": "invalid",
        "error": { "code": "INVALID_PHONE_NUMBER", "message": "Invalid phone number. Use digits with an optional leading + and common separators only." }
      },
      {
        "index": 2,
        "input": "+919876543210",
        "status": "duplicate",
        "duplicateOf": 0,
        "phone": { "e164": "+919876543210", "…": "…" }
      }
    ]
  },
  "meta": { "requestId": "791a5515-dcaa-4f54-afb8-06c03aa9c575", "timestamp": "2026-12-30T04:16:10.752Z" }
}
```

Entry variants (discriminated by `status`):

| `status` | Extra fields |
| --- | --- |
| `success` | `phone`, `result` (a `LookupResult` with `status: "found"`) |
| `not_found` | `phone`, `result` (a `LookupResult` with `status: "not_found"`, `caller: null`) |
| `invalid` | `error: { code, message }` (typically `INVALID_PHONE_NUMBER`) |
| `duplicate` | `duplicateOf` (first index with the same normalized number), `phone` |
| `error` | `phone`, `error: { code, message, retryable? }` — a provider failure isolated to this entry |

`results` always has exactly `numbers.length` entries in input order. `summary` counts: `requested`, `unique` (distinct valid entries), `success`, `notFound`, `invalid`, `duplicate`, `errors`. `totalBatches` = number of `batchSize` chunks of unique valid entries (0 when none are valid). The top-level `provider` describes the default provider; each successful entry's `result.provider.name` names the provider that served it.

**Errors:** as for `/search` with the `bulk` scope, plus `400 VALIDATION_ERROR` for more than 30 numbers or invalid `batchSize`/`concurrency`, `429 ABUSE_LIMIT_EXCEEDED` (details `{ metric: "bulk_entries", limit, requested, resetAt }`), and the quota errors with `requested = numbers.length`.

**CSV format:** `POST /search/bulk?format=csv` returns the bulk CSV (columns listed in the README: `index,input,status,e164,country,region,display_name,…,error_code,error_message,duplicate_of`) rendered over the envelope's data.

#### `GET /api/v1/history`

Owner-scoped, metadata-only lookup history for the authenticated principal (a user and an API key never see each other's rows; account-owned keys still have their own `apiKey:<id>` history). Requires the `history` scope. Newest first. Rate limited per credential (effective plan ceiling applies for account-owned credentials).

**Query parameters** (no others accepted)

| Parameter | Default | Rules |
| --- | --- | --- |
| `limit` | `20` | integer 1–100 |
| `offset` | `0` | integer 0–100000 |
| `format` | `json` | `json`, `xml`, `yaml`, `text`, `csv` |

**Response `200`**

```json
{
  "success": true,
  "data": {
    "items": [
      {
        "id": 2,
        "numberMasked": "+91******3210",
        "status": "found",
        "provider": "mock",
        "confidence": { "score": 0.6, "level": "medium" },
        "batchId": "46c76350-8173-4a80-bc71-6c1b3d677716",
        "lookedUpAt": "2026-12-30T04:16:10.749Z",
        "expiresAt": "2027-01-29T04:16:10.749Z"
      }
    ],
    "total": 2,
    "limit": 1,
    "offset": 0
  },
  "meta": { "requestId": "…", "timestamp": "…" }
}
```

Each item is `{ id, numberMasked, status: "found" | "not_found" | "error", provider, confidence: { score, level } | null, batchId, lookedUpAt, expiresAt }`. Only rows whose `expiresAt` is in the future are returned and counted in `total`. Raw numbers and caller names are never stored; the request ID is stored for correlation but is not returned by this endpoint. `provider` is the name of the provider that served the lookup (the actual upstream after failover, or the default provider name in a pool failure); `simulated` is not stored per history row.

**CSV format** (`?format=csv`) uses the history CSV columns; **text** (`?format=text`) renders:

```text
Lookup History
==============
Showing 1 of 2 records (limit 1, offset 0).
History contains metadata only: numbers are masked and caller identities are not stored.

#2 2026-12-30T04:16:10.749Z  FOUND  +91******3210  provider=mock | confidence medium (0.6)
```

**Errors:** `400 VALIDATION_ERROR` (bad limit/offset/format, unknown parameter), `401`, `403 INSUFFICIENT_SCOPE`, `429 RATE_LIMITED`.

### Plans and providers (public)

#### `GET /api/v1/plans`

Public, secret-free catalog of configured plans. Supports `?format=` only. No authentication.

```json
{
  "success": true,
  "data": {
    "defaultPlan": "free",
    "billing": { "enabled": false, "provider": "disabled" },
    "items": [
      {
        "id": "free",
        "name": "Free",
        "monthlyLookups": 200,
        "maxApiKeys": 2,
        "rateLimits": { "searchPerMinute": 30, "bulkPerMinute": 5, "historyPerMinute": 30, "adminPerMinute": 10 },
        "purchaseAvailable": false
      },
      {
        "id": "starter",
        "name": "Starter",
        "monthlyLookups": 5000,
        "maxApiKeys": 5,
        "rateLimits": { "searchPerMinute": 60, "bulkPerMinute": 10, "historyPerMinute": 60, "adminPerMinute": 30 },
        "purchaseAvailable": false
      }
    ],
    "total": 4
  },
  "meta": { "requestId": "…", "timestamp": "…" }
}
```

- `billing.enabled` is true only when `BILLING_PROVIDER` is not `disabled`; `billing.provider` is `"disabled"` or `"stripe"`.
- `purchaseAvailable` is true only for a paid plan when billing is enabled and a price ID is configured for that tier. Free is always false. Stripe price IDs, API keys, and webhook secrets are never returned.
- Values reflect this deployment's `PLAN_*` configuration, which may differ from the defaults shown.

**Errors:** `400 VALIDATION_ERROR` (bad format / unknown query parameter).

#### `GET /api/v1/providers`

Public, secret-free provider availability. Supports `?format=` and optional `?capability=caller_name|business_name|line_type|carrier`. No authentication and no active provider calls.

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

- `get /providers?capability=caller_name` filters to providers declaring that capability. An unknown capability or query parameter → `400 VALIDATION_ERROR`; a valid capability that no provider declares → `200` with `items: []`, `total: 0`.
- `status` is `available`, `degraded` (half-open circuit or passive health degraded), or `temporarily_unavailable` (open circuit); `available` is `status !== "temporarily_unavailable"`.
- `default` at top level is the pool's default provider name; each item's `default` flag marks that provider. See [`docs/providers.md`](providers.md) for pool ordering and circuit semantics.

**Errors:** `400 VALIDATION_ERROR`.

### Billing (`/api/v1/billing`)

Full flow, Stripe status/price mapping, idempotency, and setup are in [`docs/billing.md`](billing.md).

#### `POST /api/v1/billing/checkout`

Creates a hosted subscription Checkout Session for the authenticated account. **User session only** (API keys → `401 SESSION_REQUIRED`), rate limited with the per-credential admin limiter (effective plan ceiling). Response `Cache-Control: no-store`; supports `?format=`. It does **not** change entitlements or write a subscription.

**Body** (strict)

```json
{ "planId": "starter" }
```

`planId` must be `starter`, `professional`, or `enterprise` (`free` or anything else → `400 VALIDATION_ERROR` with `details` path `planId`).

**Response `200`**

```json
{
  "success": true,
  "data": {
    "provider": "stripe",
    "planId": "starter",
    "checkoutUrl": "https://checkout.stripe.com/c/pay/cs_test_…",
    "sessionId": "cs_test_…",
    "expiresAt": "2026-12-30T05:16:10.000Z"
  },
  "meta": { "requestId": "…", "timestamp": "…" }
}
```

- Audited as `billing.checkout_created` with `{ planId, provider, sessionId }`. The provider's verified webhook is the only thing that activates a paid plan.

**Errors:** `400 VALIDATION_ERROR`, `401 AUTHENTICATION_REQUIRED` / `INVALID_CREDENTIALS` / `SESSION_REQUIRED`, `409 BILLING_PLAN_NOT_CONFIGURED` (plan has no configured price or billing disabled at service level — disabled gives `503`), `429 RATE_LIMITED`, `502 BILLING_PROVIDER_REJECTED` (non-2xx from Stripe; upstream body never forwarded) / `BILLING_PROVIDER_BAD_RESPONSE`, `503 BILLING_NOT_CONFIGURED` (billing disabled) / `BILLING_PROVIDER_UNAVAILABLE` (network/timeout).

#### `POST /api/v1/billing/webhook`

Receives billing-provider webhook events (Stripe). No caller authentication; authenticity is the signature. Response is **plain JSON** (no envelope, no `?format=`), HTTP `200`.

- **Headers:** `Stripe-Signature: t=<unix>,v1=<hex hmac-sha256>[,v1=…]` over `${t}.${rawBody}` using `STRIPE_WEBHOOK_SECRET`. The route uses the exact raw bytes captured by the JSON body parser (`req.rawBody`), so the request must be sent as JSON so the parser captures a buffer.
- **Verification order:** header present/shape → timestamp within `BILLING_WEBHOOK_TOLERANCE_SECONDS` → constant-time HMAC comparison → JSON parse + minimal event schema (`id`, `type`, `data.object`). Multiple `v1` signatures are accepted if one matches; header length is capped at 4 KiB.

**Response `200`**

```json
{ "received": true, "processed": true, "duplicate": false, "eventId": "evt_123", "eventType": "customer.subscription.updated" }
```

| Field | Meaning |
| --- | --- |
| `received` | Always `true` on `200`. |
| `processed` | `true` when the event was accepted and handled/recorded; `false` for duplicates. |
| `duplicate` | `true` when `eventId` was already recorded; no entitlement change. |
| `eventId` / `eventType` | Values from the verified event. |

- Handled event types: `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted` (update `subscriptions`). Any other event type (for example `checkout.session.completed`, `invoice.paid`) is recorded idempotently and returns `processed: true, duplicate: false` without changing entitlements.
- Processing inserts the event into `billing_events` and upserts the subscription in one transaction; a duplicate `event_id` is a no-op returning `duplicate: true`. Events that cannot be associated with an existing account or lack a subscription ID are recorded without entitlement changes.
- Plan selection: if at least one `STRIPE_PRICE_*` is configured, only billed price IDs in `data.object.items.data[*].price.id` select the plan (metadata cannot upgrade); otherwise `metadata.plan_id` is the documented fallback. Status mapping and other details are in [`docs/billing.md`](billing.md).
- Credited plans require stored `status = "active"`.

**Errors:** `400 INVALID_WEBHOOK_PAYLOAD` (missing raw body, invalid JSON, missing `id`/`type`/`data.object`), `400 INVALID_WEBHOOK_SIGNATURE` (missing/malformed header or HMAC mismatch), `400 WEBHOOK_TIMESTAMP_INVALID` (timestamp outside tolerance), `503 BILLING_NOT_CONFIGURED` (billing disabled). Raw body bytes and secrets are never logged.

### Developer portal

Served by the same Express app at the application root, outside `/api/v1`, with no authentication (the portal itself asks for credentials and keeps session tokens in `sessionStorage`).

| Method & path | Response | Notes |
| --- | --- | --- |
| `GET /`, `GET /portal`, `GET /portal/` | `200 text/html` | Single-page portal (`PORTAL_HTML`), `Cache-Control: no-store`. |
| `GET /portal/app.js` | `200 text/javascript` | Portal script (`PORTAL_JS`), `Cache-Control: no-cache`. |
| `GET /portal/styles.css` | `200 text/css` | Portal stylesheet (`PORTAL_CSS`), `Cache-Control: no-cache`. |

- The portal provides a quickstart (account creation/verification, sign-in, API key, lookup, SDK/CLI install), account forms (register, sign in, verify email, resend verification, forgot/reset password), a dashboard (profile, usage meter, API-key create/rotate/revoke with one-time secret banner, session list/revoke, account deletion), plans with checkout buttons when available, provider availability, an interactive API reference with "Try it" presets, request/response examples, error-code documentation, and SDK/CLI guides.
- **CSP and assets:** Helmet sends `Content-Security-Policy` with `default-src 'self'`, `base-uri 'self'`, `script-src 'self'`, `style-src 'self'`, `img-src 'self' data:`, `font-src 'self'`, `connect-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`, `form-action 'self'`, and no `upgrade-insecure-requests`. The HTML contains no inline `<script>`, `<style>`, `style=` attributes, or `on*=` handlers; JS/CSS are served from the same origin.
- **No cookies/CSRF:** the portal stores the bearer session token in `sessionStorage` (cleared when the tab closes) and sends it via `Authorization: Bearer`. API keys entered in the "Try it" form stay in page memory. All dynamic text is escaped before insertion.

### Unknown endpoints

Any unmatched method/path (including `/api/v1/...` routes not listed here, and non-GET requests to portal paths) returns JSON `404`:

```json
{
  "success": false,
  "error": { "code": "NOT_FOUND", "message": "The requested endpoint GET /api/v1/nope does not exist." },
  "meta": { "requestId": "6bb082b5-2ebf-49e7-a4aa-c758cadf5a7b", "timestamp": "2026-12-30T04:16:10.815Z" }
}
```

The echoed method and path are truncated to 120 characters.

---

## Error code reference

| Code | HTTP | Retryable by client | Typical cause |
| --- | --- | --- | --- |
| `VALIDATION_ERROR` | 400 | No | Schema/phone/email/password-policy/format/query failure, malformed JSON, unknown field, `free` plan at checkout, bad confirmation. |
| `INVALID_TOKEN` | 400 | No | Verification or password-reset token missing/malformed, already used, expired, or wrong purpose. |
| `AUTHENTICATION_REQUIRED` | 401 | No | No credentials supplied. |
| `INVALID_CREDENTIALS` | 401 | No | Unknown/revoked/expired API key; malformed/non-Bearer `Authorization`; invalid/expired/revoked/idle-expired session; wrong email/password or unknown account on password login. |
| `INVALID_OTP` | 401 | No | OTP rejected, expired, or challenge unknown. |
| `INVALID_SESSION` | 401 | No | Session was valid but its user row no longer exists (`GET /account/me`). |
| `SESSION_REQUIRED` | 401 | No | API key used on a session-only route (`/auth/logout`, `/auth/logout-all`, `/account/*`, `/billing/checkout`). |
| `EMAIL_NOT_VERIFIED` | 403 | No | Correct password on an account whose email is not verified. |
| `INSUFFICIENT_SCOPE` | 403 | No | Missing scope; `details.requiredScope`. |
| `NOT_FOUND` | 404 | No | Unknown endpoint; unknown API key id on admin rotate/revoke; unknown/not-owned/expired/revoked session or account-owned key id. |
| `API_KEY_EXISTS` | 409 | No | Durable API key id already exists or is reserved by `CALLERINTEL_API_KEYS`. |
| `API_KEY_REVOKED` | 409 | No | Attempt to rotate a revoked API key. |
| `API_KEY_EXPIRED` | 409 | No | Attempt to rotate an expired API key. |
| `API_KEY_CONFLICT` | 409 | Yes | Generated secret collided with an existing hash; retry the rotation. |
| `API_KEY_LIMIT_REACHED` | 409 | No | Account already has the effective plan's maximum number of active owned API keys. |
| `BILLING_PLAN_NOT_CONFIGURED` | 409 | No | Checkout for a paid plan with no configured Stripe price ID. |
| `PAYLOAD_TOO_LARGE` | 413 | No | Body exceeds `API_BODY_LIMIT_KB`. |
| `RATE_LIMITED` | 429 | After `Retry-After` | Auth IP limit, per-credential rate limit (global or plan ceiling), or DB rate-limit bucket exhausted. `details: { limit, resetAt }`. |
| `ABUSE_LIMIT_EXCEEDED` | 429 | After `Retry-After` | Hourly abuse ceiling exhausted. `details: { metric, limit, requested, resetAt }`. Audited. |
| `DAILY_QUOTA_EXCEEDED` | 429 | After `Retry-After` (until `details.resetAt`) | Daily quota exhausted. `details: { scope: "daily", limit, used, requested, resetAt }`. |
| `MONTHLY_QUOTA_EXCEEDED` | 429 | After `Retry-After` (until `details.resetAt`) | Account-wide monthly plan quota exhausted. `details: { scope: "monthly", limit, used, requested, resetAt }`. |
| `PROVIDER_UNAVAILABLE` | 503 | Yes (with backoff) | Data provider unreachable, timed out, or exhausted retries (`408`/`5xx`/network). |
| `PROVIDER_RATE_LIMITED` | 503 | Yes (honor `Retry-After`/`retryAfterSeconds`) | Data provider returned `429`. |
| `PROVIDER_AUTH_FAILED` | 503 | No | Data provider returned `401`/`403`. Fix provider credentials. |
| `PROVIDER_BAD_RESPONSE` | 502 | No | Invalid JSON, schema mismatch, oversized response, or redirect from a data provider. |
| `PROVIDER_REQUEST_REJECTED` | 502 | No | Data provider rejected the request with another `4xx`. |
| `PROVIDER_CIRCUIT_OPEN` | 503 | After `retryAfterSeconds` | Single-provider circuit is open (or a provider's circuit-open error surfaced directly); in a pool, open providers are skipped. |
| `ALL_PROVIDERS_UNAVAILABLE` | 503 | After `retryAfterSeconds` | Every caller-name candidate's circuit is open; no upstream was called. |
| `NO_PROVIDER_AVAILABLE` | 503 | No | No configured provider declares `caller_name`. |
| `AUTH_PROVIDER_UNAVAILABLE` | 503 | Yes (with backoff) | OTP provider unreachable, timed out, or returned `408`/`5xx`. |
| `AUTH_PROVIDER_AUTH_FAILED` | 503 | No | OTP provider returned `401`/`403`. |
| `AUTH_PROVIDER_RATE_LIMITED` | 503 | Yes (honor `retryAfterSeconds`) | OTP provider returned `429`. |
| `AUTH_PROVIDER_BAD_RESPONSE` | 502 | No | OTP provider returned invalid JSON/schema, a redirect, or an unexpected status. |
| `EMAIL_PROVIDER_NOT_CONFIGURED` | 503 | No | `POST /auth/register`, `/resend-verification`, or `/password/forgot` while `EMAIL_PROVIDER=disabled`. |
| `BILLING_NOT_CONFIGURED` | 503 | No | Checkout or webhook while `BILLING_PROVIDER=disabled`. |
| `BILLING_PROVIDER_UNAVAILABLE` | 503 | Yes (with backoff) | Billing provider unreachable/timed out during checkout. |
| `BILLING_PROVIDER_REJECTED` | 502 | No | Billing provider returned non-2xx during checkout (body never forwarded). |
| `BILLING_PROVIDER_BAD_RESPONSE` | 502 | No | Billing provider returned an unexpected checkout payload. |
| `INVALID_WEBHOOK_SIGNATURE` | 400 | No | Missing/malformed signature header, unsupported algorithm, or HMAC mismatch. |
| `WEBHOOK_TIMESTAMP_INVALID` | 400 | No | Webhook timestamp outside the configured tolerance. |
| `INVALID_WEBHOOK_PAYLOAD` | 400 | No | Raw body unavailable, invalid JSON, or missing required event fields. |
| `INTERNAL_ERROR` | 500 | Maybe | Unexpected server failure; details are logged with the request ID. |

Rate-limited and quota responses include both `Retry-After` and `error.retryAfterSeconds` (integer seconds, minimum 1). Provider errors never include upstream response bodies, headers, URLs, or credential fragments.

**Email-provider codes** (`EMAIL_PROVIDER_UNAVAILABLE`, `EMAIL_PROVIDER_AUTH_FAILED`, `EMAIL_PROVIDER_RATE_LIMITED`, `EMAIL_PROVIDER_BAD_RESPONSE`, `EMAIL_PROVIDER_REQUEST_REJECTED`) are thrown internally by `HttpEmailProvider`; on the account endpoints that send email they are caught and logged as `account.email_delivery_failed`, and the HTTP response remains the generic `202`. They are not returned to clients.

---

## Format examples

### XML (`?format=xml`; history page)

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

### YAML (`?format=yaml`; history page)

```yaml
success: true
data:
  items:
    - id: 2
      numberMasked: +91******3210
      status: found
      provider: mock
      confidence:
        score: 0.6
        level: medium
      batchId: 46c76350-8173-4a80-bc71-6c1b3d677716
      lookedUpAt: 2026-12-30T04:16:10.749Z
      expiresAt: 2027-01-29T04:16:10.749Z
  total: 2
  limit: 1
  offset: 0
meta:
  requestId: 51fb41d8-5939-4aad-a1af-c34d5e1e7e2e
  timestamp: 2026-12-30T04:16:10.871Z
```

### CSV (`POST /search?format=csv`; lookup)

```text
status,e164,country,region,display_name,caller_kind,business_name,category,website,provider,source,confidence,confidence_level,data_timestamp,retrieved_at,simulated,disclaimer
found,+14155552671,US,United States,Simulated Caller,personal,,,,mock,Development mock provider,0.6,medium,2026-12-30T03:51:23.166Z,2026-12-30T03:51:23.166Z,true,Simulated development data. This is not a real caller identity and must not be used to identify anyone.
```

### Text (`POST /search?format=text`)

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

---

## Logging and observability

- One structured JSON access log per request (`http.request`) with method, resolved route, status, duration, request ID, and principal ID/type. Bodies, query strings, headers, emails, tokens, and phone numbers are never logged. Rejected requests log `http.request_rejected` (4xx) or `http.error` (5xx) with code and status.
- Server lifecycle events: `server.started`, `server.shutdown_requested`, `server.stopped`. Retention cleanup failures log `retention.scheduled_cleanup_failed`; database probe failures log `health.database_unavailable`. Email delivery failures log `account.email_delivery_failed` (request ID, user ID, template, code — no address/token).
- Audit events persisted in `audit_events` (best-effort):
  - **Auth/OTP:** `auth.otp_requested`, `auth.login_succeeded` (OTP and password), `auth.login_failed` (`reasonCode`, `channel`), `auth.logout`, `auth.logout_all` (`{ revokedSessions }`), `auth.session_revoked` (`{ current }`).
  - **Accounts:** `account.registered`, `account.registration_skipped`, `account.verification_requested`, `account.email_verified`, `account.password_reset_requested`, `account.password_reset_completed` (`{ revokedSessions }`), `account.deleted` (null principal, removed counts).
  - **API keys:** `apikey.created`, `apikey.rotated`, `apikey.revoked` (`{ keyId }`, plus scopes/expiry/owner for creates; never secrets).
  - **Lookups:** `search.single`, `search.bulk`, `lookup.completed`, `lookup.failed`, `bulk.completed`, `bulk.lookup_unexpected_error`, `lookup.observer_failed`, `bulk.progress_callback_failed`.
  - **Abuse:** `abuse.limit_exceeded` (`{ metric, limit, requested, resetAt }`).
  - **Billing:** `billing.checkout_created` (`{ planId, provider, sessionId }`), `billing.event_processed` (`{ eventId, eventType, planId?, status? }`), duplicate events are logged as `billing.event_duplicate`.
  - Each event carries the request ID and a pseudonymous principal (`user:<id>`, `apiKey:<id>`, `identifier:<hash prefix>`, or null). No event records raw secrets, tokens, phone numbers, or email addresses.

## Quick curl walkthrough

```bash
BASE=http://127.0.0.1:3000/api/v1

# 1. Create an email/password account (development email provider returns developmentToken)
curl -s -X POST "$BASE/auth/register" -H 'Content-Type: application/json' \
  -d '{"email":"demo@example.test","password":"correct-horse-battery"}'

# 2. Verify the email with the developmentToken (or the token from your email link)
curl -s -X POST "$BASE/auth/verify-email" -H 'Content-Type: application/json' \
  -d '{"token":"cev_…"}'

# 3. Sign in and keep the session token
curl -s -X POST "$BASE/auth/password/login" -H 'Content-Type: application/json' \
  -d '{"email":"demo@example.test","password":"correct-horse-battery"}'
TOKEN="cis_…"

# 4. Account profile, usage, plans, providers
curl -s "$BASE/account/me" -H "Authorization: Bearer $TOKEN"
curl -s "$BASE/account/usage" -H "Authorization: Bearer $TOKEN"
curl -s "$BASE/plans"
curl -s "$BASE/providers?capability=caller_name"

# 5. Create an account-owned API key (secret is shown once)
curl -s -X POST "$BASE/account/api-keys" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"name":"demo key","scopes":["search","history"]}'
API_KEY="cik_…"

# 6. Search and bulk with the API key
curl -s -X POST "$BASE/search?format=csv" \
  -H "X-API-Key: $API_KEY" -H 'Content-Type: application/json' \
  -d '{"number":"+14155552671"}'
curl -s -X POST "$BASE/search/bulk" \
  -H "X-API-Key: $API_KEY" -H 'Content-Type: application/json' \
  -d '{"numbers":["+919876543210","9876543210","bad-entry"],"batchSize":2,"concurrency":2}'

# 7. History as text, sessions, and key management
curl -s "$BASE/history?limit=5&format=text" -H "X-API-Key: $API_KEY"
curl -s "$BASE/account/sessions" -H "Authorization: Bearer $TOKEN"
curl -s -X POST "$BASE/account/api-keys/$KEY_ID/rotate" -H "Authorization: Bearer $TOKEN"
curl -s -X DELETE "$BASE/account/api-keys/$KEY_ID" -H "Authorization: Bearer $TOKEN"

# 8. Logout (current session) or all sessions for this user
curl -s -X POST "$BASE/auth/logout" -H "Authorization: Bearer $TOKEN"
curl -s -X POST "$BASE/auth/logout-all" -H "Authorization: Bearer $TOKEN"

# 9. Delete the account (irreversible)
curl -s -X DELETE "$BASE/account" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"confirm":"DELETE"}'

# 10. Durable API-key lifecycle (requires an API key/session with the admin scope)
curl -s -X POST "$BASE/api-keys" -H "X-API-Key: $ADMIN_KEY" -H 'Content-Type: application/json' \
  -d '{"id":"svc-billing","name":"Billing service","scopes":["search","history"]}'
curl -s "$BASE/api-keys" -H "X-API-Key: $ADMIN_KEY"
curl -s -X POST "$BASE/api-keys/svc-billing/rotate" -H "X-API-Key: $ADMIN_KEY"
curl -s -X DELETE "$BASE/api-keys/svc-billing" -H "X-API-Key: $ADMIN_KEY"
```

The legacy OTP flow (`POST /auth/login` → `POST /auth/verify-otp`) and CLI commands are unchanged; see the README and [`docs/cli.md`](cli.md).
