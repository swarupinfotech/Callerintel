export interface Migration {
  version: number;
  name: string;
  sqlite: string;
  postgres: string;
}

/** Append-only schema migrations shared by both storage drivers. */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    sqlite: `
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        identifier_hash TEXT NOT NULL UNIQUE,
        identifier_masked TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
        created_at TEXT NOT NULL,
        last_login_at TEXT
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

      CREATE TABLE IF NOT EXISTS lookup_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        number_hash TEXT NOT NULL,
        number_masked TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('found', 'not_found', 'error')),
        provider TEXT NOT NULL,
        confidence REAL,
        principal_id TEXT NOT NULL,
        batch_id TEXT,
        request_id TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_lookup_history_owner
        ON lookup_history(principal_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_lookup_history_expires_at
        ON lookup_history(expires_at);

      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        principal_id TEXT,
        request_id TEXT,
        detail_json TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_events_created_at ON audit_events(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_events_expires_at ON audit_events(expires_at);

      CREATE TABLE IF NOT EXISTS usage_counters (
        principal_id TEXT NOT NULL,
        day TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0),
        PRIMARY KEY (principal_id, day)
      );
    `,
    postgres: `
      CREATE TABLE IF NOT EXISTS users (
        id BIGSERIAL PRIMARY KEY,
        identifier_hash TEXT NOT NULL UNIQUE,
        identifier_masked TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
        created_at TIMESTAMPTZ NOT NULL,
        last_login_at TIMESTAMPTZ
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        revoked_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

      CREATE TABLE IF NOT EXISTS lookup_history (
        id BIGSERIAL PRIMARY KEY,
        number_hash TEXT NOT NULL,
        number_masked TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('found', 'not_found', 'error')),
        provider TEXT NOT NULL,
        confidence DOUBLE PRECISION,
        principal_id TEXT NOT NULL,
        batch_id TEXT,
        request_id TEXT,
        created_at TIMESTAMPTZ NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_lookup_history_owner
        ON lookup_history(principal_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_lookup_history_expires_at
        ON lookup_history(expires_at);

      CREATE TABLE IF NOT EXISTS audit_events (
        id BIGSERIAL PRIMARY KEY,
        event_type TEXT NOT NULL,
        principal_id TEXT,
        request_id TEXT,
        detail_json JSONB,
        created_at TIMESTAMPTZ NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_events_created_at ON audit_events(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_events_expires_at ON audit_events(expires_at);

      CREATE TABLE IF NOT EXISTS usage_counters (
        principal_id TEXT NOT NULL,
        day TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0),
        PRIMARY KEY (principal_id, day)
      );
    `,
  },
  {
    version: 2,
    name: 'phase2_security_and_shared_rate_limits',
    sqlite: `
      ALTER TABLE sessions ADD COLUMN last_seen_at TEXT;

      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        secret_hash TEXT NOT NULL UNIQUE,
        scopes TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        expires_at TEXT,
        revoked_at TEXT,
        last_used_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_api_keys_revoked_at ON api_keys(revoked_at);
      CREATE INDEX IF NOT EXISTS idx_api_keys_expires_at ON api_keys(expires_at);

      CREATE TABLE IF NOT EXISTS rate_limit_buckets (
        bucket_key TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
        reset_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_reset_at
        ON rate_limit_buckets(reset_at);
    `,
    postgres: `
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;

      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        secret_hash TEXT NOT NULL UNIQUE,
        scopes TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        expires_at TIMESTAMPTZ,
        revoked_at TIMESTAMPTZ,
        last_used_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_api_keys_revoked_at ON api_keys(revoked_at);
      CREATE INDEX IF NOT EXISTS idx_api_keys_expires_at ON api_keys(expires_at);

      CREATE TABLE IF NOT EXISTS rate_limit_buckets (
        bucket_key TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
        reset_at BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_reset_at
        ON rate_limit_buckets(reset_at);
    `,
  },
  {
    version: 3,
    name: 'saas_accounts_subscriptions_and_monthly_usage',
    sqlite: `
      ALTER TABLE users ADD COLUMN password_hash TEXT;
      ALTER TABLE users ADD COLUMN email_verified_at TEXT;

      ALTER TABLE api_keys ADD COLUMN owner_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
      CREATE INDEX IF NOT EXISTS idx_api_keys_owner_user_id ON api_keys(owner_user_id);

      CREATE TABLE IF NOT EXISTS monthly_usage (
        account_id TEXT NOT NULL,
        month TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0),
        PRIMARY KEY (account_id, month)
      );

      CREATE TABLE IF NOT EXISTS subscriptions (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        plan_id TEXT NOT NULL CHECK (plan_id IN ('free', 'starter', 'professional', 'enterprise')),
        status TEXT NOT NULL CHECK (status IN ('active', 'past_due', 'canceled', 'incomplete')),
        billing_provider TEXT NOT NULL,
        billing_customer_id TEXT,
        billing_subscription_id TEXT,
        current_period_start TEXT,
        current_period_end TEXT,
        cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_subscriptions_billing_id
        ON subscriptions(billing_provider, billing_subscription_id);

      CREATE TABLE IF NOT EXISTS billing_events (
        event_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        event_type TEXT NOT NULL,
        account_id TEXT,
        received_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_billing_events_account ON billing_events(account_id);

      CREATE TABLE IF NOT EXISTS account_tokens (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        purpose TEXT NOT NULL CHECK (purpose IN ('email_verification', 'password_reset')),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_account_tokens_user_purpose
        ON account_tokens(user_id, purpose);
      CREATE INDEX IF NOT EXISTS idx_account_tokens_expires_at
        ON account_tokens(expires_at);
    `,
    postgres: `
      ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;

      ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS owner_user_id BIGINT REFERENCES users(id) ON DELETE CASCADE;
      CREATE INDEX IF NOT EXISTS idx_api_keys_owner_user_id ON api_keys(owner_user_id);

      CREATE TABLE IF NOT EXISTS monthly_usage (
        account_id TEXT NOT NULL,
        month TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0),
        PRIMARY KEY (account_id, month)
      );

      CREATE TABLE IF NOT EXISTS subscriptions (
        user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        plan_id TEXT NOT NULL CHECK (plan_id IN ('free', 'starter', 'professional', 'enterprise')),
        status TEXT NOT NULL CHECK (status IN ('active', 'past_due', 'canceled', 'incomplete')),
        billing_provider TEXT NOT NULL,
        billing_customer_id TEXT,
        billing_subscription_id TEXT,
        current_period_start TIMESTAMPTZ,
        current_period_end TIMESTAMPTZ,
        cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_subscriptions_billing_id
        ON subscriptions(billing_provider, billing_subscription_id);

      CREATE TABLE IF NOT EXISTS billing_events (
        event_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        event_type TEXT NOT NULL,
        account_id TEXT,
        received_at TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_billing_events_account ON billing_events(account_id);

      CREATE TABLE IF NOT EXISTS account_tokens (
        token_hash TEXT PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        purpose TEXT NOT NULL CHECK (purpose IN ('email_verification', 'password_reset')),
        created_at TIMESTAMPTZ NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        consumed_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_account_tokens_user_purpose
        ON account_tokens(user_id, purpose);
      CREATE INDEX IF NOT EXISTS idx_account_tokens_expires_at
        ON account_tokens(expires_at);
    `,
  },
  {
    version: 4,
    name: 'phase5_mfa_lockout_session_metadata_and_indexes',
    sqlite: `
      ALTER TABLE sessions ADD COLUMN user_agent TEXT;
      ALTER TABLE sessions ADD COLUMN ip_hash TEXT;

      CREATE TABLE IF NOT EXISTS mfa_credentials (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        secret_ciphertext TEXT NOT NULL,
        enabled_at TEXT,
        last_used_step INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mfa_recovery_codes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        used_at TEXT,
        UNIQUE (user_id, code_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_mfa_recovery_codes_user ON mfa_recovery_codes(user_id);

      CREATE TABLE IF NOT EXISTS mfa_challenges (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_at TEXT,
        attempts INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_mfa_challenges_user ON mfa_challenges(user_id);
      CREATE INDEX IF NOT EXISTS idx_mfa_challenges_expires_at ON mfa_challenges(expires_at);

      CREATE TABLE IF NOT EXISTS login_lockouts (
        identifier_hash TEXT PRIMARY KEY,
        failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
        window_started_at TEXT NOT NULL,
        locked_until TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_login_lockouts_locked_until ON login_lockouts(locked_until);

      CREATE INDEX IF NOT EXISTS idx_usage_counters_day ON usage_counters(day);
      CREATE INDEX IF NOT EXISTS idx_subscriptions_billing_customer
        ON subscriptions(billing_provider, billing_customer_id);
    `,
    postgres: `
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS user_agent TEXT;
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ip_hash TEXT;

      CREATE TABLE IF NOT EXISTS mfa_credentials (
        user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        secret_ciphertext TEXT NOT NULL,
        enabled_at TIMESTAMPTZ,
        last_used_step BIGINT,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mfa_recovery_codes (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL,
        used_at TIMESTAMPTZ,
        UNIQUE (user_id, code_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_mfa_recovery_codes_user ON mfa_recovery_codes(user_id);

      CREATE TABLE IF NOT EXISTS mfa_challenges (
        token_hash TEXT PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        consumed_at TIMESTAMPTZ,
        attempts INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_mfa_challenges_user ON mfa_challenges(user_id);
      CREATE INDEX IF NOT EXISTS idx_mfa_challenges_expires_at ON mfa_challenges(expires_at);

      CREATE TABLE IF NOT EXISTS login_lockouts (
        identifier_hash TEXT PRIMARY KEY,
        failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
        window_started_at TIMESTAMPTZ NOT NULL,
        locked_until TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_login_lockouts_locked_until ON login_lockouts(locked_until);

      CREATE INDEX IF NOT EXISTS idx_usage_counters_day ON usage_counters(day);
      CREATE INDEX IF NOT EXISTS idx_subscriptions_billing_customer
        ON subscriptions(billing_provider, billing_customer_id);
    `,
  },
];
