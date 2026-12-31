/**
 * Self-hosted developer portal assets. Everything is embedded as strings so
 * the server needs no asset-copy build step and the Content-Security-Policy can
 * stay strict (`script-src 'self'; style-src 'self'`). There are no inline
 * scripts or styles.
 */

export const PORTAL_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>CallerIntel Developer Portal</title>
  <link rel="stylesheet" href="/portal/styles.css">
  <script src="/portal/app.js" defer></script>
</head>
<body>
  <header class="site-header">
    <div class="wrap header-inner">
      <a class="brand" href="#overview">CallerIntel <span>Developer Portal</span></a>
      <nav class="nav" aria-label="Primary">
        <a href="#quickstart">Quickstart</a>
        <a href="#api">API reference</a>
        <a href="#dashboard">Dashboard</a>
        <a href="#plans">Plans</a>
        <a href="#providers">Providers</a>
        <a href="#docs">Docs</a>
      </nav>
      <div class="auth-chip" id="auth-chip">Not signed in</div>
    </div>
  </header>

  <main class="wrap">
    <section id="overview" class="hero">
      <div>
        <p class="eyebrow">Authorized caller intelligence API</p>
        <h1>Look up caller names through providers you are authorized to use.</h1>
        <p class="lede">Create an account, verify your email, issue scoped API keys, and monitor monthly usage and provider health from one place. The toolkit never scrapes undocumented endpoints and never fabricates caller identities.</p>
        <div class="hero-actions">
          <a class="btn primary" href="#auth">Create an account</a>
          <a class="btn" href="#api">Explore the API</a>
          <a class="btn" href="/api/v1/health" target="_blank" rel="noopener">Health check</a>
        </div>
      </div>
      <div class="card status-card">
        <h2>Service status</h2>
        <div id="status-summary" class="muted">Loading provider status…</div>
        <ul id="status-list" class="plain-list"></ul>
        <button class="btn small" id="refresh-status" type="button">Refresh status</button>
      </div>
    </section>

    <section id="quickstart" class="section">
      <h2>Quickstart</h2>
      <div class="grid three">
        <article class="card">
          <h3>1. Create and verify an account</h3>
          <p>Register with email and password, then open the verification link (or paste the token shown in development).</p>
          <pre class="code" id="quickstart-curl-1"></pre>
        </article>
        <article class="card">
          <h3>2. Sign in and create an API key</h3>
          <p>Session tokens authorize account management. API keys authorize lookups and are shown only once.</p>
          <pre class="code" id="quickstart-curl-2"></pre>
        </article>
        <article class="card">
          <h3>3. Run a lookup</h3>
          <p>Send a phone number in E.164 or national format. Responses include attribution and a confidence score.</p>
          <pre class="code" id="quickstart-curl-3"></pre>
        </article>
      </div>
      <div class="grid two">
        <article class="card">
          <h3>Install the SDK</h3>
          <pre class="code">npm install caller-intel</pre>
          <p class="muted">Node.js 22+. TypeScript types are bundled. The package also ships the <code>callerintel</code> CLI.</p>
          <pre class="code">import { CallerIntel } from 'caller-intel';

const client = new CallerIntel({
  provider: 'twilio',
  twilio: {
    apiKeySid: process.env.TWILIO_API_KEY_SID!,
    apiKeySecret: process.env.TWILIO_API_KEY_SECRET!,
  },
});

const result = await client.search({ number: '+14155550123' });
console.log(result.status, result.caller?.displayName);</pre>
        </article>
        <article class="card">
          <h3>Install the CLI</h3>
          <pre class="code">npm install -g caller-intel
callerintel login --identifier you@example.com
callerintel search "+14155550123" --format table</pre>
          <p class="muted">Configure an authorized provider before searching. See <code>docs/providers.md</code> for Twilio Lookup v2 setup.</p>
        </article>
      </div>
    </section>

    <section id="auth" class="section">
      <h2>Account access</h2>
      <div class="grid three">
        <article class="card">
          <h3>Create account</h3>
          <form id="form-register" class="stack">
            <label>Email <input id="register-email" type="email" autocomplete="email" required></label>
            <label>Password <input id="register-password" type="password" autocomplete="new-password" minlength="10" maxlength="128" required></label>
            <p class="hint">10–128 characters. Use a unique password.</p>
            <button class="btn primary" type="submit">Register</button>
          </form>
        </article>
        <article class="card">
          <h3>Sign in</h3>
          <form id="form-login" class="stack">
            <label>Email <input id="login-email" type="email" autocomplete="email" required></label>
            <label>Password <input id="login-password" type="password" autocomplete="current-password" required></label>
            <button class="btn primary" type="submit">Sign in</button>
          </form>
          <hr>
          <h4>Verify email</h4>
          <form id="form-verify" class="stack">
            <label>Verification token <input id="verify-token" type="text" autocomplete="off" required></label>
            <button class="btn" type="submit">Verify email</button>
          </form>
          <form id="form-resend" class="stack compact-top">
            <label>Resend verification to <input id="resend-email" type="email" autocomplete="email" required></label>
            <button class="btn" type="submit">Resend verification</button>
          </form>
        </article>
        <article class="card">
          <h3>Reset password</h3>
          <form id="form-forgot" class="stack">
            <label>Email <input id="forgot-email" type="email" autocomplete="email" required></label>
            <button class="btn" type="submit">Send reset link</button>
          </form>
          <hr>
          <form id="form-reset" class="stack">
            <label>Reset token <input id="reset-token" type="text" autocomplete="off" required></label>
            <label>New password <input id="reset-password" type="password" autocomplete="new-password" minlength="10" maxlength="128" required></label>
            <button class="btn" type="submit">Reset password</button>
          </form>
        </article>
      </div>
      <div id="auth-message" class="notice" role="status" aria-live="polite"></div>
    </section>

    <section id="dashboard" class="section">
      <div class="section-head">
        <h2>Dashboard</h2>
        <div class="row">
          <button class="btn small" id="refresh-dashboard" type="button">Refresh</button>
          <button class="btn small danger" id="logout" type="button">Sign out</button>
        </div>
      </div>
      <div id="dashboard-message" class="notice" role="status" aria-live="polite"></div>
      <div id="dashboard-content" class="stack-lg">
        <div class="grid two">
          <article class="card">
            <h3>Account</h3>
            <dl class="kv" id="account-summary"></dl>
          </article>
          <article class="card">
            <h3>Usage this month</h3>
            <dl class="kv" id="usage-summary"></dl>
            <div class="meter"><div id="usage-meter" class="meter-fill"></div></div>
            <p class="muted" id="usage-reset"></p>
          </article>
        </div>

        <article class="card">
          <h3>API keys</h3>
          <p class="muted">Keys are scoped to your account and governed by your plan. Secrets are displayed once at creation or rotation.</p>
          <div id="secret-banner" class="secret hidden" role="status"></div>
          <form id="form-key" class="row wrap key-form">
            <label>Name <input id="key-name" type="text" maxlength="100" placeholder="Production backend" required></label>
            <label class="inline"><input id="scope-search" type="checkbox" checked> search</label>
            <label class="inline"><input id="scope-bulk" type="checkbox" checked> bulk</label>
            <label class="inline"><input id="scope-history" type="checkbox" checked> history</label>
            <button class="btn primary" type="submit">Create API key</button>
          </form>
          <div class="table-wrap">
            <table>
              <thead><tr><th>ID</th><th>Name</th><th>Scopes</th><th>Created</th><th>Last used</th><th>Status</th><th></th></tr></thead>
              <tbody id="keys-body"></tbody>
            </table>
          </div>
        </article>

        <article class="card">
          <h3>Sessions</h3>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Session</th><th>Created</th><th>Last seen</th><th>Expires</th><th></th></tr></thead>
              <tbody id="sessions-body"></tbody>
            </table>
          </div>
        </article>

        <article class="card danger-zone">
          <h3>Delete account</h3>
          <p class="muted">Permanently removes your account, sessions, API keys, usage counters, lookup history, and billing links. This cannot be undone.</p>
          <form id="form-delete" class="row wrap">
            <label>Type DELETE to confirm <input id="delete-confirm" type="text" autocomplete="off" required></label>
            <button class="btn danger" type="submit">Delete my account</button>
          </form>
        </article>
      </div>
    </section>

    <section id="plans" class="section">
      <h2>Plans</h2>
      <p class="muted">Paid plans activate only after a verified payment-provider webhook confirms an active subscription. Monthly quotas reset at the start of each UTC month.</p>
      <div id="plans-list" class="grid four"></div>
      <div id="billing-message" class="notice" role="status" aria-live="polite"></div>
    </section>

    <section id="providers" class="section">
      <div class="section-head">
        <h2>Provider availability</h2>
        <button class="btn small" id="refresh-providers" type="button">Refresh</button>
      </div>
      <p class="muted">Availability is observed passively from real traffic; health checks never call upstream providers or spend quota.</p>
      <div class="table-wrap card">
        <table>
          <thead><tr><th>Provider</th><th>Type</th><th>Default</th><th>Capabilities</th><th>Priority</th><th>Status</th><th>Circuit</th><th>Success / failure</th></tr></thead>
          <tbody id="providers-body"></tbody>
        </table>
      </div>
    </section>

    <section id="api" class="section">
      <h2>Interactive API reference</h2>
      <p class="muted">Base URL: <code id="base-url">/api/v1</code>. Authenticate lookups with <code>X-API-Key</code> or a session bearer token. JSON is the default; <code>?format=text|xml|csv|yaml</code> is also supported on lookup endpoints.</p>

      <div class="grid two">
        <article class="card">
          <h3>Authentication</h3>
          <ul class="doc-list">
            <li><strong>Session token</strong>: <code>Authorization: Bearer cis_…</code> from password login. Used for account management, API-key lifecycle, sessions, and billing checkout.</li>
            <li><strong>API key</strong>: <code>X-API-Key: cik_…</code> (or <code>Authorization: Bearer cik_…</code>). Used for <code>/search</code>, <code>/search/bulk</code>, and <code>/history</code> according to scope.</li>
            <li>Session tokens and API keys are never interchangeable for account administration. Admin-scoped keys are created only by deployment operators.</li>
            <li>No cookies are used by the API, so browser clients are not exposed to CSRF.</li>
          </ul>
          <h3>Endpoints</h3>
          <pre class="code">GET    /api/v1/health               Detailed service + default provider health
GET    /api/v1/health/live          Liveness probe
GET    /api/v1/health/ready         Readiness probe (DB + provider)
GET    /api/v1/plans                Plan catalog
GET    /api/v1/providers            Configured provider availability

POST   /api/v1/auth/login           Start OTP login (SMS or email)
POST   /api/v1/auth/verify-otp      Verify OTP, receive session token
POST   /api/v1/auth/register        Create email/password account
POST   /api/v1/auth/verify-email    Verify email with single-use token
POST   /api/v1/auth/resend-verification
POST   /api/v1/auth/password/login  Sign in with email/password
POST   /api/v1/auth/password/forgot Request password reset
POST   /api/v1/auth/password/reset  Reset password, revoke sessions
POST   /api/v1/auth/logout          Revoke current session (session auth)
POST   /api/v1/auth/logout-all      Revoke all sessions (session auth)

POST   /api/v1/search               Caller lookup (scope: search)
POST   /api/v1/search/bulk          Bulk lookup (scope: bulk)
GET    /api/v1/history              Lookup history (scope: history)

GET    /api/v1/account/me           Account profile (session auth)
GET    /api/v1/account/usage        Plan, subscription, daily + monthly usage
GET    /api/v1/account/sessions     List active sessions
DELETE /api/v1/account/sessions/:id Revoke one session
GET    /api/v1/account/api-keys     List account-owned keys
POST   /api/v1/account/api-keys     Create account-owned key
POST   /api/v1/account/api-keys/:id/rotate
DELETE /api/v1/account/api-keys/:id
DELETE /api/v1/account              Delete account {"confirm":"DELETE"}

POST   /api/v1/billing/checkout     Create hosted checkout session
POST   /api/v1/billing/webhook      Payment-provider webhook (signed)</pre>
        </article>

        <article class="card">
          <h3>Try it</h3>
          <form id="form-tryit" class="stack">
            <label>Request
              <select id="tryit-preset">
                <option value="search">POST /search — caller lookup</option>
                <option value="bulk">POST /search/bulk — bulk lookup</option>
                <option value="history">GET /history — lookup history</option>
                <option value="usage">GET /account/usage — usage dashboard</option>
                <option value="keys">GET /account/api-keys — list keys</option>
                <option value="providers">GET /providers — availability</option>
              </select>
            </label>
            <div class="row wrap">
              <label>Credential
                <select id="tryit-auth">
                  <option value="session">Session token (Bearer)</option>
                  <option value="apikey">API key (X-API-Key)</option>
                </select>
              </label>
              <label>API key (for lookups)
                <input id="tryit-apikey" type="text" placeholder="cik_…" autocomplete="off">
              </label>
            </div>
            <label>JSON body
              <textarea id="tryit-body" rows="6" spellcheck="false"></textarea>
            </label>
            <button class="btn primary" type="submit">Send request</button>
          </form>
          <h4>Response</h4>
          <pre class="code response" id="tryit-response">No request sent yet.</pre>
        </article>
      </div>

      <article class="card examples">
        <h3>Request and response examples</h3>
        <div class="grid two">
          <div>
            <h4>Search</h4>
            <pre class="code">curl -X POST "$BASE/api/v1/search" \\
  -H "X-API-Key: $CALLERINTEL_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"number":"+14155550123","format":"json"}'</pre>
            <pre class="code">{
  "success": true,
  "data": {
    "number": "+14155550123",
    "status": "found",
    "caller": { "kind": "personal", "displayName": "Example Person" },
    "confidence": { "score": 0.75, "level": "medium" },
    "provider": { "name": "twilio", "simulated": false },
    "disclaimer": "Caller identity data comes from an authorized provider…"
  },
  "meta": { "requestId": "…", "timestamp": "…" }
}</pre>
          </div>
          <div>
            <h4>Bulk search</h4>
            <pre class="code">curl -X POST "$BASE/api/v1/search/bulk" \\
  -H "X-API-Key: $CALLERINTEL_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"numbers":["+14155550123","+14155550124"]}'</pre>
            <h4>Error envelope</h4>
            <pre class="code">{
  "success": false,
  "error": {
    "code": "MONTHLY_QUOTA_EXCEEDED",
    "message": "Monthly lookup quota exceeded for your plan…",
    "details": { "scope": "monthly", "limit": 5000, "used": 5000 }
  },
  "meta": { "requestId": "…", "timestamp": "…" }
}</pre>
          </div>
        </div>
      </article>

      <article class="card" id="docs">
        <h3>Error codes</h3>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Code</th><th>HTTP</th><th>Meaning</th></tr></thead>
            <tbody>
              <tr><td><code>VALIDATION_ERROR</code></td><td>400</td><td>Invalid input or query parameters.</td></tr>
              <tr><td><code>INVALID_TOKEN</code></td><td>400</td><td>Verification or reset link is invalid, used, or expired.</td></tr>
              <tr><td><code>AUTHENTICATION_REQUIRED</code></td><td>401</td><td>No credential supplied.</td></tr>
              <tr><td><code>INVALID_CREDENTIALS</code></td><td>401</td><td>Unknown key, revoked/expired key, or wrong email/password.</td></tr>
              <tr><td><code>INVALID_SESSION</code></td><td>401</td><td>Session token expired, idle-expired, or revoked.</td></tr>
              <tr><td><code>SESSION_REQUIRED</code></td><td>401</td><td>Endpoint requires a user session, not an API key.</td></tr>
              <tr><td><code>INSUFFICIENT_SCOPE</code></td><td>403</td><td>Credential lacks the scope for this endpoint.</td></tr>
              <tr><td><code>EMAIL_NOT_VERIFIED</code></td><td>403</td><td>Verify the email address before signing in.</td></tr>
              <tr><td><code>NOT_FOUND</code></td><td>404</td><td>Resource does not exist or is not owned by this account.</td></tr>
              <tr><td><code>CONFLICT</code> / <code>API_KEY_EXISTS</code> / <code>API_KEY_LIMIT_REACHED</code></td><td>409</td><td>Duplicate key id or plan limit reached.</td></tr>
              <tr><td><code>RATE_LIMITED</code></td><td>429</td><td>Short-window rate limit exceeded; see <code>Retry-After</code>.</td></tr>
              <tr><td><code>DAILY_QUOTA_EXCEEDED</code></td><td>429</td><td>Daily lookup quota for this credential is exhausted.</td></tr>
              <tr><td><code>MONTHLY_QUOTA_EXCEEDED</code></td><td>429</td><td>Monthly plan allowance is exhausted; resets at period end.</td></tr>
              <tr><td><code>ABUSE_LIMIT_EXCEEDED</code></td><td>429</td><td>Hourly lookups or bulk entries exceeded the abuse ceiling.</td></tr>
              <tr><td><code>PROVIDER_UNAVAILABLE</code> / <code>ALL_PROVIDERS_UNAVAILABLE</code></td><td>503</td><td>All eligible authorized data providers failed or are circuit-open.</td></tr>
              <tr><td><code>BILLING_NOT_CONFIGURED</code></td><td>503</td><td>Billing is disabled on this deployment.</td></tr>
              <tr><td><code>EMAIL_PROVIDER_NOT_CONFIGURED</code></td><td>503</td><td>Transactional email is disabled on this deployment.</td></tr>
            </tbody>
          </table>
        </div>
        <h3>SDK and CLI guides</h3>
        <p>See <code>docs/api.md</code> in the repository for the complete endpoint reference, and <code>docs/providers.md</code> for configuring authorized providers. The SDK and CLI read the same environment variables documented in <code>.env.example</code>.</p>
      </article>
    </section>
  </main>

  <footer class="site-footer">
    <div class="wrap">
      <p>CallerIntel Developer Portal — only use authorized private data providers. Caller identity results may be incomplete or inaccurate and are provided with attribution and a confidence score.</p>
    </div>
  </footer>
</body>
</html>`;

export const PORTAL_CSS = `:root {
  color-scheme: light dark;
  --bg: #f6f7fb;
  --surface: #ffffff;
  --surface-2: #f0f2f8;
  --text: #161a2b;
  --muted: #5a6378;
  --border: #d9deea;
  --accent: #2557d6;
  --accent-2: #1a3fa3;
  --danger: #b42318;
  --ok: #147a4b;
  --warn: #9a6700;
  --radius: 12px;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d111c;
    --surface: #151b2b;
    --surface-2: #1c2438;
    --text: #e7ecf7;
    --muted: #9aa6bf;
    --border: #2a344b;
    --accent: #6c93ff;
    --accent-2: #8faaff;
    --danger: #ff7b72;
    --ok: #4cc38a;
    --warn: #e3b341;
  }
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.55;
}
.wrap { width: min(1180px, 92vw); margin: 0 auto; }
a { color: var(--accent); }
code { font-family: var(--mono); font-size: 0.92em; }
.site-header {
  position: sticky; top: 0; z-index: 10;
  background: color-mix(in srgb, var(--bg) 88%, transparent);
  backdrop-filter: blur(8px);
  border-bottom: 1px solid var(--border);
}
.header-inner { display: flex; align-items: center; gap: 1rem; padding: 0.7rem 0; flex-wrap: wrap; }
.brand { font-weight: 700; text-decoration: none; color: var(--text); font-size: 1.05rem; }
.brand span { color: var(--muted); font-weight: 500; }
.nav { display: flex; gap: 0.9rem; flex-wrap: wrap; flex: 1; }
.nav a { text-decoration: none; color: var(--muted); font-size: 0.92rem; }
.nav a:hover { color: var(--text); }
.auth-chip {
  font-size: 0.82rem; padding: 0.25rem 0.65rem; border-radius: 999px;
  border: 1px solid var(--border); background: var(--surface); color: var(--muted);
  max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.auth-chip.on { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 40%, var(--border)); }
.hero { display: grid; grid-template-columns: 1.5fr 1fr; gap: 2rem; padding: 3rem 0 2rem; align-items: start; }
.eyebrow { text-transform: uppercase; letter-spacing: 0.08em; font-size: 0.78rem; color: var(--accent); font-weight: 700; margin: 0 0 0.4rem; }
h1 { font-size: clamp(1.8rem, 4vw, 2.7rem); line-height: 1.15; margin: 0 0 1rem; }
h2 { font-size: 1.5rem; margin: 0 0 0.8rem; }
h3 { font-size: 1.08rem; margin: 0 0 0.6rem; }
h4 { font-size: 0.95rem; margin: 1rem 0 0.4rem; }
.lede { color: var(--muted); font-size: 1.05rem; max-width: 62ch; }
.hero-actions { display: flex; gap: 0.6rem; flex-wrap: wrap; margin-top: 1.2rem; }
.section { padding: 2rem 0; border-top: 1px solid var(--border); }
.section-head { display: flex; align-items: center; justify-content: space-between; gap: 1rem; flex-wrap: wrap; }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 1.1rem 1.2rem; }
.grid { display: grid; gap: 1rem; }
.grid.two { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.grid.three { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.grid.four { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.stack { display: flex; flex-direction: column; gap: 0.65rem; }
.stack-lg { display: flex; flex-direction: column; gap: 1rem; }
.compact-top { margin-top: 0.6rem; }
.row { display: flex; align-items: center; gap: 0.6rem; }
.row.wrap { flex-wrap: wrap; align-items: flex-end; }
label { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.86rem; color: var(--muted); }
label.inline { flex-direction: row; align-items: center; gap: 0.35rem; color: var(--text); }
input, select, textarea {
  font: inherit; color: var(--text); background: var(--surface-2);
  border: 1px solid var(--border); border-radius: 8px; padding: 0.45rem 0.6rem; min-width: 0;
}
textarea { font-family: var(--mono); font-size: 0.86rem; resize: vertical; }
input:focus, select:focus, textarea:focus, button:focus, a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 0.4rem;
  font: inherit; font-weight: 600; font-size: 0.9rem; cursor: pointer; text-decoration: none;
  padding: 0.5rem 0.95rem; border-radius: 8px; border: 1px solid var(--border);
  background: var(--surface); color: var(--text);
}
.btn:hover { border-color: var(--accent); }
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.btn.primary:hover { background: var(--accent-2); }
.btn.danger { color: var(--danger); border-color: color-mix(in srgb, var(--danger) 45%, var(--border)); background: transparent; }
.btn.small { padding: 0.3rem 0.65rem; font-size: 0.82rem; }
.btn:disabled { opacity: 0.55; cursor: not-allowed; }
.muted { color: var(--muted); }
.hint { font-size: 0.8rem; color: var(--muted); margin: 0; }
.notice { margin: 0.8rem 0 0; padding: 0; font-size: 0.92rem; color: var(--muted); white-space: pre-wrap; }
.notice:not(:empty) { padding: 0.65rem 0.85rem; border-radius: 8px; border: 1px solid var(--border); background: var(--surface); }
.notice.ok { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 40%, var(--border)); }
.notice.error { color: var(--danger); border-color: color-mix(in srgb, var(--danger) 40%, var(--border)); }
pre.code {
  font-family: var(--mono); font-size: 0.8rem; line-height: 1.5; overflow-x: auto;
  background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px;
  padding: 0.75rem 0.85rem; margin: 0.5rem 0; white-space: pre;
}
pre.response { max-height: 420px; overflow: auto; white-space: pre-wrap; word-break: break-word; }
.plain-list { list-style: none; padding: 0; margin: 0.6rem 0; display: flex; flex-direction: column; gap: 0.35rem; font-size: 0.88rem; }
.plain-list li { display: flex; justify-content: space-between; gap: 0.6rem; border-bottom: 1px dashed var(--border); padding-bottom: 0.3rem; }
.badge { display: inline-block; padding: 0.08rem 0.5rem; border-radius: 999px; font-size: 0.75rem; font-weight: 700; border: 1px solid var(--border); }
.badge.ok { color: var(--ok); }
.badge.warn { color: var(--warn); }
.badge.bad { color: var(--danger); }
.kv { display: grid; grid-template-columns: minmax(120px, auto) 1fr; gap: 0.35rem 0.9rem; margin: 0.4rem 0 0; font-size: 0.9rem; }
.kv dt { color: var(--muted); }
.kv dd { margin: 0; word-break: break-word; }
.meter { height: 10px; border-radius: 999px; background: var(--surface-2); border: 1px solid var(--border); overflow: hidden; margin-top: 0.8rem; }
.meter-fill { height: 100%; width: 0; background: var(--accent); transition: width 0.3s ease; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 0.86rem; }
th, td { text-align: left; padding: 0.5rem 0.55rem; border-bottom: 1px solid var(--border); vertical-align: top; }
th { color: var(--muted); font-weight: 600; white-space: nowrap; }
td code { word-break: break-all; }
.key-form { margin: 0.6rem 0 0.9rem; }
.secret { margin: 0.6rem 0; padding: 0.7rem 0.85rem; border-radius: 8px; border: 1px solid color-mix(in srgb, var(--warn) 45%, var(--border)); background: var(--surface-2); font-size: 0.86rem; }
.secret code { display: block; margin-top: 0.35rem; padding: 0.45rem; background: var(--surface); border-radius: 6px; word-break: break-all; user-select: all; }
.hidden { display: none; }
.plan-price { font-size: 0.86rem; color: var(--muted); margin: 0.2rem 0 0.7rem; }
.plan-card ul { padding-left: 1.1rem; margin: 0 0 0.9rem; font-size: 0.88rem; }
.plan-card { display: flex; flex-direction: column; }
.plan-card .btn { margin-top: auto; }
.doc-list { padding-left: 1.1rem; font-size: 0.9rem; }
.doc-list li { margin-bottom: 0.4rem; }
.examples { margin-top: 1rem; }
.danger-zone { border-color: color-mix(in srgb, var(--danger) 35%, var(--border)); }
hr { border: 0; border-top: 1px solid var(--border); margin: 0.9rem 0; }
.site-footer { border-top: 1px solid var(--border); padding: 1.5rem 0 2.5rem; color: var(--muted); font-size: 0.82rem; }
@media (max-width: 960px) {
  .hero, .grid.two, .grid.three, .grid.four { grid-template-columns: 1fr; }
  .hero { padding-top: 1.8rem; }
}
`;

export const PORTAL_JS = `(function () {
  'use strict';

  var API = '/api/v1';
  var TOKEN_KEY = 'callerintel_portal_session';
  var state = { token: null, user: null, plans: [], usage: null };

  function $(id) { return document.getElementById(id); }

  function esc(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function setNotice(id, message, kind) {
    var el = $(id);
    if (!el) { return; }
    el.textContent = message || '';
    el.className = 'notice' + (kind ? ' ' + kind : '');
  }

  function getToken() {
    try { return window.sessionStorage.getItem(TOKEN_KEY); } catch (err) { return null; }
  }
  function setToken(token) {
    state.token = token;
    try {
      if (token) { window.sessionStorage.setItem(TOKEN_KEY, token); }
      else { window.sessionStorage.removeItem(TOKEN_KEY); }
    } catch (err) { /* storage disabled: token stays in memory */ }
    renderAuthChip();
  }

  function renderAuthChip() {
    var chip = $('auth-chip');
    if (state.user) {
      chip.textContent = state.user.identifierMasked + ' — ' + state.user.role;
      chip.className = 'auth-chip on';
    } else if (state.token) {
      chip.textContent = 'Signed in';
      chip.className = 'auth-chip on';
    } else {
      chip.textContent = 'Not signed in';
      chip.className = 'auth-chip';
    }
  }

  async function api(path, options) {
    options = options || {};
    var headers = {};
    if (options.body !== undefined) { headers['Content-Type'] = 'application/json'; }
    if (options.auth !== false && state.token) { headers['Authorization'] = 'Bearer ' + state.token; }
    if (options.headers) {
      for (var key in options.headers) {
        if (Object.prototype.hasOwnProperty.call(options.headers, key)) {
          headers[key] = options.headers[key];
        }
      }
    }
    var response;
    try {
      response = await fetch(API + path, {
        method: options.method || 'GET',
        headers: headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined
      });
    } catch (err) {
      return { ok: false, status: 0, body: { error: { code: 'NETWORK_ERROR', message: 'Could not reach the API.' } } };
    }
    var body = null;
    var text = await response.text();
    if (text) {
      try { body = JSON.parse(text); } catch (err) { body = { raw: text }; }
    }
    return { ok: response.ok, status: response.status, body: body || {} };
  }

  function errorText(result, fallback) {
    if (result && result.body && result.body.error) {
      var err = result.body.error;
      return (err.code ? err.code + ': ' : '') + (err.message || fallback);
    }
    return fallback || ('Request failed with HTTP ' + (result ? result.status : '?'));
  }

  function formatDate(value) {
    if (!value) { return '—'; }
    var date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
  }

  function badgeForStatus(status) {
    if (status === 'available' || status === 'active' || status === 'ok') { return 'ok'; }
    if (status === 'degraded' || status === 'past_due' || status === 'incomplete') { return 'warn'; }
    return 'bad';
  }

  // ---- Providers / status ----

  async function loadProviders() {
    var result = await api('/providers', { auth: false });
    var summary = $('status-summary');
    var list = $('status-list');
    var tbody = $('providers-body');
    if (!result.ok) {
      summary.textContent = errorText(result, 'Provider status unavailable.');
      tbody.innerHTML = '';
      return;
    }
    var items = result.body.data.items || [];
    var available = items.filter(function (item) { return item.available; }).length;
    summary.textContent = available + ' of ' + items.length + ' configured providers currently available. Default: ' + result.body.data.default + '.';
    list.innerHTML = items.map(function (item) {
      return '<li><span>' + esc(item.name) + (item.simulated ? ' (synthetic)' : '') + '</span><span class="badge ' + badgeForStatus(item.status) + '">' + esc(item.status.replace(/_/g, ' ')) + '</span></li>';
    }).join('');
    tbody.innerHTML = items.map(function (item) {
      return '<tr>' +
        '<td><strong>' + esc(item.name) + '</strong></td>' +
        '<td>' + esc(item.type) + (item.simulated ? ' <span class="badge warn">synthetic</span>' : '') + '</td>' +
        '<td>' + (item.default ? 'Yes' : 'No') + '</td>' +
        '<td>' + esc(item.capabilities.join(', ')) + '</td>' +
        '<td>' + esc(item.priority) + '</td>' +
        '<td><span class="badge ' + badgeForStatus(item.status) + '">' + esc(item.status.replace(/_/g, ' ')) + '</span></td>' +
        '<td>' + esc(item.circuit.state) + (item.circuit.totalOpened ? ' (opened ' + esc(item.circuit.totalOpened) + '×)' : '') + '</td>' +
        '<td>' + esc(item.health.totalSuccesses) + ' / ' + esc(item.health.totalFailures) + '</td>' +
        '</tr>';
    }).join('') || '<tr><td colspan="8" class="muted">No providers configured.</td></tr>';
  }

  // ---- Plans / billing ----

  async function loadPlans() {
    var result = await api('/plans', { auth: false });
    var container = $('plans-list');
    if (!result.ok) {
      container.innerHTML = '<p class="muted">' + esc(errorText(result, 'Plans unavailable.')) + '</p>';
      return;
    }
    state.plans = result.body.data.items || [];
    var billing = result.body.data.billing || {};
    container.innerHTML = state.plans.map(function (plan) {
      var isPaid = plan.id !== 'free';
      var action;
      if (!isPaid) {
        action = '<span class="badge ok">Included by default</span>';
      } else if (!billing.enabled) {
        action = '<button class="btn" type="button" disabled>Billing disabled</button>';
      } else if (!plan.purchaseAvailable) {
        action = '<button class="btn" type="button" disabled>Not configured</button>';
      } else {
        action = '<button class="btn primary plan-buy" type="button" data-plan="' + esc(plan.id) + '">Choose ' + esc(plan.name) + '</button>';
      }
      return '<article class="card plan-card">' +
        '<h3>' + esc(plan.name) + '</h3>' +
        '<p class="plan-price">' + esc(plan.monthlyLookups.toLocaleString()) + ' lookups / month · up to ' + esc(plan.maxApiKeys) + ' API keys</p>' +
        '<ul>' +
          '<li>Search: ' + esc(plan.rateLimits.searchPerMinute) + ' req/min</li>' +
          '<li>Bulk: ' + esc(plan.rateLimits.bulkPerMinute) + ' req/min</li>' +
          '<li>History: ' + esc(plan.rateLimits.historyPerMinute) + ' req/min</li>' +
          '<li>Key management: ' + esc(plan.rateLimits.adminPerMinute) + ' req/min</li>' +
        '</ul>' + action + '</article>';
    }).join('');
    var buttons = container.querySelectorAll('.plan-buy');
    for (var i = 0; i < buttons.length; i += 1) {
      buttons[i].addEventListener('click', function (event) {
        startCheckout(event.currentTarget.getAttribute('data-plan'));
      });
    }
  }

  async function startCheckout(planId) {
    if (!state.token) {
      setNotice('billing-message', 'Sign in to upgrade a plan.', 'error');
      window.location.hash = '#auth';
      return;
    }
    setNotice('billing-message', 'Creating checkout session…', '');
    var result = await api('/billing/checkout', { method: 'POST', body: { planId: planId } });
    if (!result.ok) {
      setNotice('billing-message', errorText(result, 'Checkout could not be created.'), 'error');
      return;
    }
    var data = result.body.data;
    var link = data.checkoutUrl;
    setNotice('billing-message', 'Checkout session created. Your plan changes only after the payment provider confirms an active subscription via signed webhook.', 'ok');
    var msg = $('billing-message');
    var anchor = document.createElement('a');
    anchor.href = link;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    anchor.textContent = ' Open secure checkout';
    msg.appendChild(anchor);
  }

  // ---- Account / auth ----

  function clearDashboard() {
    state.user = null;
    state.usage = null;
    $('account-summary').innerHTML = '<dt>Status</dt><dd>Sign in to view your account.</dd>';
    $('usage-summary').innerHTML = '';
    $('usage-meter').style.width = '0%';
    $('keys-body').innerHTML = '';
    $('sessions-body').innerHTML = '';
    $('secret-banner').className = 'secret hidden';
    renderAuthChip();
  }

  async function refreshAccount() {
    if (!state.token) {
      clearDashboard();
      return;
    }
    var results = await Promise.all([
      api('/account/me'),
      api('/account/usage'),
      api('/account/api-keys'),
      api('/account/sessions')
    ]);
    var me = results[0], usage = results[1], keys = results[2], sessions = results[3];
    if (me.status === 401 || me.status === 403) {
      setToken(null);
      clearDashboard();
      setNotice('auth-message', 'Your session has expired. Sign in again.', 'error');
      return;
    }
    if (!me.ok) {
      setNotice('dashboard-message', errorText(me, 'Could not load account.'), 'error');
      return;
    }
    state.user = me.body.data;
    state.usage = usage.ok ? usage.body.data : null;
    renderAuthChip();
    renderAccount();
    if (usage.ok) { renderUsage(usage.body.data); }
    if (keys.ok) { renderKeys(keys.body.data.items || []); }
    if (sessions.ok) { renderSessions(sessions.body.data.items || []); }
  }

  function renderAccount() {
    var user = state.user;
    $('account-summary').innerHTML =
      '<dt>Account</dt><dd>' + esc(user.identifierMasked) + '</dd>' +
      '<dt>Role</dt><dd>' + esc(user.role) + '</dd>' +
      '<dt>Email verified</dt><dd>' + (user.emailVerified ? 'Yes' : 'No') + '</dd>' +
      '<dt>Signed in with</dt><dd>' + (user.hasPassword ? 'Email + password' : 'One-time code') + '</dd>' +
      '<dt>Created</dt><dd>' + esc(formatDate(user.createdAt)) + '</dd>' +
      '<dt>Last login</dt><dd>' + esc(formatDate(user.lastLoginAt)) + '</dd>';
  }

  function renderUsage(data) {
    var plan = data.plan || {};
    var sub = data.subscription || {};
    var used = data.monthlyUsed || 0;
    var limit = data.monthlyLimit || 1;
    var pct = Math.max(0, Math.min(100, Math.round((used / limit) * 100)));
    $('usage-summary').innerHTML =
      '<dt>Plan</dt><dd>' + esc(plan.name || plan.id || '—') + '</dd>' +
      '<dt>Subscription</dt><dd>' + esc(sub.status || 'active') + (sub.billingProvider && sub.billingProvider !== 'none' ? ' (' + esc(sub.billingProvider) + ')' : '') + '</dd>' +
      '<dt>Monthly lookups</dt><dd>' + esc(used.toLocaleString()) + ' / ' + esc(limit.toLocaleString()) + ' (' + esc((data.monthlyRemaining || 0).toLocaleString()) + ' remaining)</dd>' +
      '<dt>Daily lookups</dt><dd>' + esc((data.dailyUsed || 0).toLocaleString()) + ' / ' + esc((data.dailyLimit || 0).toLocaleString()) + '</dd>' +
      '<dt>Billing period ends</dt><dd>' + esc(formatDate(sub.currentPeriodEnd)) + '</dd>';
    $('usage-meter').style.width = pct + '%';
    $('usage-reset').textContent = 'Monthly quota resets at ' + formatDate(data.resetsAt) + ' (' + (data.month || '') + ').';
  }

  function renderKeys(items) {
    var tbody = $('keys-body');
    if (!items.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="muted">No API keys yet.</td></tr>';
      return;
    }
    tbody.innerHTML = items.map(function (key) {
      var expired = key.expiresAt && Date.parse(key.expiresAt) <= Date.now();
      var status = key.revokedAt ? 'revoked' : (expired ? 'expired' : 'active');
      var cls = status === 'active' ? 'ok' : (status === 'expired' ? 'warn' : 'bad');
      var actions = '';
      if (status === 'active') {
        actions = '<button class="btn small key-rotate" type="button" data-id="' + esc(key.id) + '">Rotate</button> ' +
                  '<button class="btn small danger key-revoke" type="button" data-id="' + esc(key.id) + '">Revoke</button>';
      }
      return '<tr>' +
        '<td><code>' + esc(key.id) + '</code></td>' +
        '<td>' + esc(key.name) + '</td>' +
        '<td>' + esc(key.scopes.join(', ')) + '</td>' +
        '<td>' + esc(formatDate(key.createdAt)) + '</td>' +
        '<td>' + esc(formatDate(key.lastUsedAt)) + '</td>' +
        '<td><span class="badge ' + cls + '">' + esc(status) + '</span></td>' +
        '<td>' + actions + '</td>' +
        '</tr>';
    }).join('');
    bindKeyActions();
  }

  function bindKeyActions() {
    var rotateButtons = document.querySelectorAll('.key-rotate');
    for (var i = 0; i < rotateButtons.length; i += 1) {
      rotateButtons[i].addEventListener('click', async function (event) {
        var id = event.currentTarget.getAttribute('data-id');
        setNotice('dashboard-message', 'Rotating key ' + id + '…', '');
        var result = await api('/account/api-keys/' + encodeURIComponent(id) + '/rotate', { method: 'POST' });
        if (!result.ok) {
          setNotice('dashboard-message', errorText(result, 'Key rotation failed.'), 'error');
          return;
        }
        showSecret(result.body.data);
        setNotice('dashboard-message', 'Key rotated. Store the new secret now; it will not be shown again.', 'ok');
        refreshAccount();
      });
    }
    var revokeButtons = document.querySelectorAll('.key-revoke');
    for (var j = 0; j < revokeButtons.length; j += 1) {
      revokeButtons[j].addEventListener('click', async function (event) {
        var id = event.currentTarget.getAttribute('data-id');
        if (!window.confirm('Revoke API key ' + id + '? Requests using it will fail immediately.')) { return; }
        var result = await api('/account/api-keys/' + encodeURIComponent(id), { method: 'DELETE' });
        if (!result.ok) {
          setNotice('dashboard-message', errorText(result, 'Key revocation failed.'), 'error');
          return;
        }
        setNotice('dashboard-message', 'Key ' + id + ' revoked.', 'ok');
        refreshAccount();
      });
    }
  }

  function showSecret(created) {
    var banner = $('secret-banner');
    banner.className = 'secret';
    banner.textContent = 'New secret for "' + created.name + '" (' + created.id + '). Copy it now — it cannot be retrieved again:';
    var code = document.createElement('code');
    code.textContent = created.secret;
    banner.appendChild(code);
  }

  function renderSessions(items) {
    var tbody = $('sessions-body');
    if (!items.length) {
      tbody.innerHTML = '<tr><td colspan="5" class="muted">No active sessions.</td></tr>';
      return;
    }
    tbody.innerHTML = items.map(function (session) {
      return '<tr>' +
        '<td><code>' + esc(session.id) + '</code> ' + (session.current ? '<span class="badge ok">current</span>' : '') + '</td>' +
        '<td>' + esc(formatDate(session.createdAt)) + '</td>' +
        '<td>' + esc(formatDate(session.lastSeenAt || session.createdAt)) + '</td>' +
        '<td>' + esc(formatDate(session.expiresAt)) + '</td>' +
        '<td><button class="btn small danger session-revoke" type="button" data-id="' + esc(session.id) + '" data-current="' + (session.current ? '1' : '0') + '">Revoke</button></td>' +
        '</tr>';
    }).join('');
    var buttons = document.querySelectorAll('.session-revoke');
    for (var i = 0; i < buttons.length; i += 1) {
      buttons[i].addEventListener('click', async function (event) {
        var id = event.currentTarget.getAttribute('data-id');
        var current = event.currentTarget.getAttribute('data-current') === '1';
        var result = await api('/account/sessions/' + encodeURIComponent(id), { method: 'DELETE' });
        if (!result.ok) {
          setNotice('dashboard-message', errorText(result, 'Session revocation failed.'), 'error');
          return;
        }
        if (current) {
          setToken(null);
          clearDashboard();
          setNotice('auth-message', 'Current session revoked. Sign in again.', 'ok');
          return;
        }
        setNotice('dashboard-message', 'Session revoked.', 'ok');
        refreshAccount();
      });
    }
  }

  function formValue(id) {
    return ($(id).value || '').trim();
  }

  function bindForms() {
    $('form-register').addEventListener('submit', async function (event) {
      event.preventDefault();
      var result = await api('/auth/register', {
        method: 'POST', auth: false,
        body: { email: formValue('register-email'), password: $('register-password').value }
      });
      if (!result.ok) { setNotice('auth-message', errorText(result, 'Registration failed.'), 'error'); return; }
      var data = result.body.data;
      var key = data.developmentToken;
      if (key) { $('verify-token').value = key; }
      setNotice('auth-message', data.message + (key ? ' Development token filled in for you.' : ' Check your inbox for the verification link.'), 'ok');
    });

    $('form-verify').addEventListener('submit', async function (event) {
      event.preventDefault();
      var result = await api('/auth/verify-email', { method: 'POST', auth: false, body: { token: formValue('verify-token') } });
      if (!result.ok) { setNotice('auth-message', errorText(result, 'Verification failed.'), 'error'); return; }
      setNotice('auth-message', result.body.data.message, 'ok');
    });

    $('form-resend').addEventListener('submit', async function (event) {
      event.preventDefault();
      var result = await api('/auth/resend-verification', { method: 'POST', auth: false, body: { email: formValue('resend-email') } });
      if (!result.ok) { setNotice('auth-message', errorText(result, 'Could not resend verification.'), 'error'); return; }
      var data = result.body.data;
      if (data.developmentToken) { $('verify-token').value = data.developmentToken; }
      setNotice('auth-message', data.message + (data.developmentToken ? ' Development token filled in.' : ''), 'ok');
    });

    $('form-login').addEventListener('submit', async function (event) {
      event.preventDefault();
      var result = await api('/auth/password/login', {
        method: 'POST', auth: false,
        body: { email: formValue('login-email'), password: $('login-password').value }
      });
      if (!result.ok) { setNotice('auth-message', errorText(result, 'Sign in failed.'), 'error'); return; }
      setToken(result.body.data.token);
      $('login-password').value = '';
      setNotice('auth-message', 'Signed in. Your dashboard is ready below.', 'ok');
      await refreshAccount();
      window.location.hash = '#dashboard';
    });

    $('form-forgot').addEventListener('submit', async function (event) {
      event.preventDefault();
      var result = await api('/auth/password/forgot', { method: 'POST', auth: false, body: { email: formValue('forgot-email') } });
      if (!result.ok) { setNotice('auth-message', errorText(result, 'Could not start password reset.'), 'error'); return; }
      var data = result.body.data;
      if (data.developmentToken) { $('reset-token').value = data.developmentToken; }
      setNotice('auth-message', data.message + (data.developmentToken ? ' Development token filled in.' : ''), 'ok');
    });

    $('form-reset').addEventListener('submit', async function (event) {
      event.preventDefault();
      var result = await api('/auth/password/reset', {
        method: 'POST', auth: false,
        body: { token: formValue('reset-token'), password: $('reset-password').value }
      });
      if (!result.ok) { setNotice('auth-message', errorText(result, 'Password reset failed.'), 'error'); return; }
      $('reset-password').value = '';
      setToken(null);
      clearDashboard();
      setNotice('auth-message', result.body.data.message, 'ok');
    });

    $('form-key').addEventListener('submit', async function (event) {
      event.preventDefault();
      var scopes = [];
      if ($('scope-search').checked) { scopes.push('search'); }
      if ($('scope-bulk').checked) { scopes.push('bulk'); }
      if ($('scope-history').checked) { scopes.push('history'); }
      if (!scopes.length) { setNotice('dashboard-message', 'Select at least one scope.', 'error'); return; }
      var result = await api('/account/api-keys', { method: 'POST', body: { name: formValue('key-name'), scopes: scopes } });
      if (!result.ok) { setNotice('dashboard-message', errorText(result, 'Could not create API key.'), 'error'); return; }
      $('key-name').value = '';
      showSecret(result.body.data);
      setNotice('dashboard-message', 'API key created.', 'ok');
      await refreshAccount();
    });

    $('form-delete').addEventListener('submit', async function (event) {
      event.preventDefault();
      var confirmText = formValue('delete-confirm');
      if (confirmText !== 'DELETE') { setNotice('dashboard-message', 'Type DELETE exactly to confirm account deletion.', 'error'); return; }
      if (!window.confirm('Permanently delete this account and all of its data?')) { return; }
      var result = await api('/account', { method: 'DELETE', body: { confirm: 'DELETE' } });
      if (!result.ok) { setNotice('dashboard-message', errorText(result, 'Account deletion failed.'), 'error'); return; }
      setToken(null);
      clearDashboard();
      $('delete-confirm').value = '';
      setNotice('auth-message', 'Account deleted. All account-owned data has been removed.', 'ok');
    });

    $('logout').addEventListener('click', async function () {
      await api('/auth/logout', { method: 'POST' });
      setToken(null);
      clearDashboard();
      setNotice('auth-message', 'Signed out.', 'ok');
    });

    $('refresh-dashboard').addEventListener('click', async function () {
      setNotice('dashboard-message', '', '');
      await refreshAccount();
    });
    $('refresh-status').addEventListener('click', loadProviders);
    $('refresh-providers').addEventListener('click', loadProviders);
  }

  // ---- Interactive API reference ----

  var TRYIT_PRESETS = {
    search: { method: 'POST', path: '/search', body: JSON.stringify({ number: '+14155550123', format: 'json' }, null, 2) },
    bulk: { method: 'POST', path: '/search/bulk', body: JSON.stringify({ numbers: ['+14155550123', '+14155550124'] }, null, 2) },
    history: { method: 'GET', path: '/history?limit=10', body: '' },
    usage: { method: 'GET', path: '/account/usage', body: '' },
    keys: { method: 'GET', path: '/account/api-keys', body: '' },
    providers: { method: 'GET', path: '/providers', body: '' }
  };

  function applyPreset() {
    var preset = TRYIT_PRESETS[$('tryit-preset').value] || TRYIT_PRESETS.search;
    $('tryit-body').value = preset.body;
    $('tryit-body').disabled = preset.method === 'GET';
  }

  function bindTryIt() {
    applyPreset();
    $('tryit-preset').addEventListener('change', applyPreset);
    $('form-tryit').addEventListener('submit', async function (event) {
      event.preventDefault();
      var preset = TRYIT_PRESETS[$('tryit-preset').value] || TRYIT_PRESETS.search;
      var mode = $('tryit-auth').value;
      var headers = {};
      if (mode === 'apikey') {
        var key = formValue('tryit-apikey');
        if (!key) { $('tryit-response').textContent = 'Enter an API key first.'; return; }
        headers['X-API-Key'] = key;
      } else if (state.token) {
        headers['Authorization'] = 'Bearer ' + state.token;
      }
      var init = { method: preset.method, headers: headers, auth: false };
      if (preset.method !== 'GET') {
        var raw = $('tryit-body').value.trim();
        var parsed;
        try { parsed = JSON.parse(raw); } catch (err) {
          $('tryit-response').textContent = 'Request body is not valid JSON: ' + err.message;
          return;
        }
        init.body = parsed;
      }
      $('tryit-response').textContent = 'Sending ' + preset.method + ' ' + preset.path + '…';
      var result = await api(preset.path, init);
      $('tryit-response').textContent =
        'HTTP ' + result.status + '\\n\\n' + JSON.stringify(result.body, null, 2);
      if (preset.path === '/providers') { loadProviders(); }
      if (result.status === 401) { setNotice('auth-message', 'Credential missing, invalid, or expired for this request.', 'error'); }
    });
  }

  function bindQuickstart() {
    var base = window.location.origin;
    $('base-url').textContent = base + API;
    $('quickstart-curl-1').textContent =
      'curl -X POST "' + base + API + '/auth/register" \\\\\\n' +
      '  -H "Content-Type: application/json" \\\\\\n' +
      '  -d \\'{"email":"you@example.com","password":"a-long-unique-password"}\\'';
    $('quickstart-curl-2').textContent =
      'curl -X POST "' + base + API + '/auth/password/login" \\\\\\n' +
      '  -H "Content-Type: application/json" \\\\\\n' +
      '  -d \\'{"email":"you@example.com","password":"a-long-unique-password"}\\'\\n\\n' +
      'curl -X POST "' + base + API + '/account/api-keys" \\\\\\n' +
      '  -H "Authorization: Bearer $SESSION_TOKEN" \\\\\\n' +
      '  -H "Content-Type: application/json" \\\\\\n' +
      '  -d \\'{"name":"backend","scopes":["search","history"]}\\'';
    $('quickstart-curl-3').textContent =
      'curl -X POST "' + base + API + '/search" \\\\\\n' +
      '  -H "X-API-Key: $CALLERINTEL_API_KEY" \\\\\\n' +
      '  -H "Content-Type: application/json" \\\\\\n' +
      '  -d \\'{"number":"+14155550123"}\\'';
  }

  async function init() {
    state.token = getToken();
    bindForms();
    bindTryIt();
    bindQuickstart();
    renderAuthChip();
    await Promise.all([loadProviders(), loadPlans()]);
    if (state.token) { await refreshAccount(); } else { clearDashboard(); }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
`;
