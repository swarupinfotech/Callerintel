import { Pool, type PoolClient, type PoolConfig } from 'pg';
import { ConfigurationError } from '../utils/errors';
import type { Logger } from '../utils/logger';
import { SCOPES, type Scope, type UserRole } from '../types/auth';
import type { PlanId, SubscriptionStatus } from '../types/billing';
import { MIGRATIONS } from './migrations';
import type {
  AccountDeletionCounts,
  AccountHistoryQuery,
  AccountTokenPurpose,
  AccountTokenRecord,
  ApiKeyRecord,
  ApplyBillingEventInput,
  AuditEventQuery,
  AuditEventRecord,
  CombinedQuotaConsumeInput,
  CombinedQuotaConsumeResult,
  CreateAccountTokenInput,
  CreateApiKeyInput,
  CreateMfaChallengeInput,
  CreateSessionInput,
  CreateUserInput,
  DailyUsagePoint,
  LoginLockoutRecord,
  LookupHistoryQuery,
  LookupHistoryRecord,
  LookupHistoryStatus,
  MfaChallengeRecord,
  MfaCredentialRecord,
  NewAuditEventRecord,
  NewLookupHistoryRecord,
  RateLimitConsumeInput,
  RateLimitConsumeResult,
  RegisterLoginFailureInput,
  SessionRecord,
  Storage,
  SubscriptionRecord,
  UsageConsumeInput,
  UsageConsumeResult,
  UsageCounterSnapshot,
  UserRecord,
  UpsertSubscriptionInput,
} from './storage.interface';

export interface PostgresStorageOptions {
  connectionString: string;
  ssl?: boolean;
  max?: number;
  logger?: Logger;
}

type UserRow = {
  id: string | number;
  identifier_hash: string;
  identifier_masked: string;
  role: string;
  created_at: Date | string;
  last_login_at: Date | string | null;
  password_hash: string | null;
  email_verified_at: Date | string | null;
};

type SessionRow = {
  token_hash: string;
  user_id: string | number;
  created_at: Date | string;
  expires_at: Date | string;
  revoked_at: Date | string | null;
  last_seen_at: Date | string | null;
  user_agent: string | null;
  ip_hash: string | null;
};

type MfaCredentialRow = {
  user_id: string | number;
  secret_ciphertext: string;
  enabled_at: Date | string | null;
  last_used_step: string | number | null;
  created_at: Date | string;
  updated_at: Date | string;
};

type MfaChallengeRow = {
  token_hash: string;
  user_id: string | number;
  created_at: Date | string;
  expires_at: Date | string;
  consumed_at: Date | string | null;
  attempts: number | string;
};

type LoginLockoutRow = {
  identifier_hash: string;
  failed_attempts: number | string;
  window_started_at: Date | string;
  locked_until: Date | string | null;
  updated_at: Date | string;
};

type ApiKeyRow = {
  id: string;
  name: string;
  secret_hash: string;
  scopes: string;
  created_at: Date | string;
  updated_at: Date | string;
  expires_at: Date | string | null;
  revoked_at: Date | string | null;
  last_used_at: Date | string | null;
  owner_user_id: string | number | null;
};

type SubscriptionRow = {
  user_id: string | number;
  plan_id: string;
  status: string;
  billing_provider: string;
  billing_customer_id: string | null;
  billing_subscription_id: string | null;
  current_period_start: Date | string | null;
  current_period_end: Date | string | null;
  cancel_at_period_end: boolean;
  created_at: Date | string;
  updated_at: Date | string;
};

type HistoryRow = {
  id: string | number;
  number_hash: string;
  number_masked: string;
  status: string;
  provider: string;
  confidence: number | string | null;
  principal_id: string;
  batch_id: string | null;
  request_id: string | null;
  created_at: Date | string;
  expires_at: Date | string;
};

type AccountTokenRow = {
  token_hash: string;
  user_id: string | number;
  purpose: string;
  created_at: Date | string;
  expires_at: Date | string;
  consumed_at: Date | string | null;
};

type AuditRow = {
  id: string | number;
  event_type: string;
  principal_id: string | null;
  request_id: string | null;
  detail_json: unknown;
  created_at: Date | string;
  expires_at: Date | string;
};

function toNumber(value: string | number): number {
  return typeof value === 'number' ? value : Number(value);
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toIsoOrNull(value: Date | string | null): string | null {
  return value === null ? null : toIso(value);
}

function mapUser(row: UserRow): UserRecord {
  return {
    id: toNumber(row.id),
    identifierHash: row.identifier_hash,
    identifierMasked: row.identifier_masked,
    role: (row.role === 'admin' ? 'admin' : 'user') as UserRole,
    createdAt: toIso(row.created_at),
    lastLoginAt: toIsoOrNull(row.last_login_at),
    ...(row.password_hash !== null && row.password_hash !== undefined
      ? { passwordHash: row.password_hash }
      : {}),
    ...(row.email_verified_at !== null && row.email_verified_at !== undefined
      ? { emailVerifiedAt: toIso(row.email_verified_at) }
      : {}),
  };
}

function mapSubscription(row: SubscriptionRow): SubscriptionRecord {
  return {
    userId: toNumber(row.user_id),
    planId: row.plan_id as PlanId,
    status: row.status as SubscriptionStatus,
    billingProvider: row.billing_provider,
    billingCustomerId: row.billing_customer_id,
    billingSubscriptionId: row.billing_subscription_id,
    currentPeriodStart: toIsoOrNull(row.current_period_start),
    currentPeriodEnd: toIsoOrNull(row.current_period_end),
    cancelAtPeriodEnd: row.cancel_at_period_end === true,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapAccountToken(row: AccountTokenRow): AccountTokenRecord {
  return {
    tokenHash: row.token_hash,
    userId: toNumber(row.user_id),
    purpose: row.purpose as AccountTokenPurpose,
    createdAt: toIso(row.created_at),
    expiresAt: toIso(row.expires_at),
    consumedAt: toIsoOrNull(row.consumed_at),
  };
}

function mapSession(row: SessionRow): SessionRecord {
  return {
    tokenHash: row.token_hash,
    userId: toNumber(row.user_id),
    createdAt: toIso(row.created_at),
    expiresAt: toIso(row.expires_at),
    revokedAt: toIsoOrNull(row.revoked_at),
    userAgent: row.user_agent ?? null,
    ipHash: row.ip_hash ?? null,
    ...(row.last_seen_at !== null && row.last_seen_at !== undefined
      ? { lastSeenAt: toIso(row.last_seen_at) }
      : {}),
  };
}

function mapMfaCredential(row: MfaCredentialRow): MfaCredentialRecord {
  return {
    userId: toNumber(row.user_id),
    secretCiphertext: row.secret_ciphertext,
    enabledAt: toIsoOrNull(row.enabled_at),
    lastUsedStep: row.last_used_step === null ? null : toNumber(row.last_used_step),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapMfaChallenge(row: MfaChallengeRow): MfaChallengeRecord {
  return {
    tokenHash: row.token_hash,
    userId: toNumber(row.user_id),
    createdAt: toIso(row.created_at),
    expiresAt: toIso(row.expires_at),
    consumedAt: toIsoOrNull(row.consumed_at),
    attempts: toNumber(row.attempts),
  };
}

function mapLoginLockout(row: LoginLockoutRow): LoginLockoutRecord {
  return {
    identifierHash: row.identifier_hash,
    failedAttempts: toNumber(row.failed_attempts),
    windowStartedAt: toIso(row.window_started_at),
    lockedUntil: toIsoOrNull(row.locked_until),
    updatedAt: toIso(row.updated_at),
  };
}

function parseScopes(raw: string): Scope[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((scope): scope is Scope => (SCOPES as readonly string[]).includes(scope as string));
  } catch {
    return [];
  }
}

function mapApiKey(row: ApiKeyRow): ApiKeyRecord {
  return {
    id: row.id,
    name: row.name,
    secretHash: row.secret_hash,
    scopes: parseScopes(row.scopes),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    expiresAt: toIsoOrNull(row.expires_at),
    revokedAt: toIsoOrNull(row.revoked_at),
    lastUsedAt: toIsoOrNull(row.last_used_at),
    ownerUserId: row.owner_user_id === null || row.owner_user_id === undefined
      ? null
      : toNumber(row.owner_user_id),
  };
}

function mapHistory(row: HistoryRow): LookupHistoryRecord {
  return {
    id: toNumber(row.id),
    numberHash: row.number_hash,
    numberMasked: row.number_masked,
    status: row.status as LookupHistoryStatus,
    provider: row.provider,
    confidence: row.confidence === null ? null : toNumber(row.confidence),
    principalId: row.principal_id,
    batchId: row.batch_id,
    requestId: row.request_id,
    createdAt: toIso(row.created_at),
    expiresAt: toIso(row.expires_at),
  };
}

function mapAuditDetail(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function mapAudit(row: AuditRow): AuditEventRecord {
  return {
    id: toNumber(row.id),
    eventType: row.event_type,
    principalId: row.principal_id,
    requestId: row.request_id,
    detail: mapAuditDetail(row.detail_json),
    createdAt: toIso(row.created_at),
    expiresAt: toIso(row.expires_at),
  };
}

/** Optional PostgreSQL production storage implementing the same Storage contract as SQLite. */
export class PostgresStorage implements Storage {
  private readonly options: PostgresStorageOptions;
  private pool: Pool | undefined;

  constructor(options: PostgresStorageOptions) {
    if (!options.connectionString || !/^postgres(ql)?:\/\//i.test(options.connectionString)) {
      throw new ConfigurationError('PostgreSQL connectionString must start with postgres:// or postgresql://.');
    }
    this.options = options;
  }

  async init(): Promise<void> {
    if (this.pool) {
      return;
    }
    const poolConfig: PoolConfig = {
      connectionString: this.options.connectionString,
      max: this.options.max ?? 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      application_name: 'caller-intel',
    };
    if (this.options.ssl) {
      poolConfig.ssl = { rejectUnauthorized: true };
    }
    const pool = new Pool(poolConfig);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Serialize migrations across concurrently starting API instances.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('caller-intel-migrations'))");
      await client.query(
        'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL)',
      );
      const appliedResult = await client.query<{ version: number }>(
        'SELECT version FROM schema_migrations',
      );
      const applied = new Set(appliedResult.rows.map((row) => toNumber(row.version)));
      for (const migration of MIGRATIONS) {
        if (applied.has(migration.version)) {
          continue;
        }
        await client.query(migration.postgres);
        await client.query('INSERT INTO schema_migrations (version, applied_at) VALUES ($1, NOW())', [
          migration.version,
        ]);
      }
      await client.query('COMMIT');
      this.pool = pool;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore rollback errors and preserve the original failure.
      }
      await pool.end().catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    this.options.logger?.debug({ driver: 'postgres' }, 'storage.initialized');
  }

  async close(): Promise<void> {
    if (!this.pool) {
      return;
    }
    const pool = this.pool;
    this.pool = undefined;
    await pool.end();
  }

  async healthCheck(): Promise<void> {
    await this.requirePool().query('SELECT 1');
  }

  async upsertUserByIdentifier(input: CreateUserInput): Promise<UserRecord> {
    const result = await this.requirePool().query<UserRow>(
      `INSERT INTO users (identifier_hash, identifier_masked, role, created_at, last_login_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (identifier_hash) DO UPDATE SET last_login_at = EXCLUDED.last_login_at
       RETURNING *`,
      [input.identifierHash, input.identifierMasked, input.role, input.now, input.now],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('Failed to persist user record.');
    }
    return mapUser(row);
  }

  async getUserById(id: number): Promise<UserRecord | null> {
    const result = await this.requirePool().query<UserRow>('SELECT * FROM users WHERE id = $1', [id]);
    const row = result.rows[0];
    return row ? mapUser(row) : null;
  }

  async findUserByIdentifierHash(identifierHash: string): Promise<UserRecord | null> {
    const result = await this.requirePool().query<UserRow>(
      'SELECT * FROM users WHERE identifier_hash = $1',
      [identifierHash],
    );
    const row = result.rows[0];
    return row ? mapUser(row) : null;
  }

  async createAccountUser(input: {
    identifierHash: string;
    identifierMasked: string;
    passwordHash: string;
    role: UserRole;
    now: string;
  }): Promise<UserRecord> {
    const result = await this.requirePool().query<UserRow>(
      `INSERT INTO users
        (identifier_hash, identifier_masked, role, created_at, last_login_at, password_hash, email_verified_at)
       VALUES ($1, $2, $3, $4, NULL, $5, NULL)
       RETURNING *`,
      [input.identifierHash, input.identifierMasked, input.role, input.now, input.passwordHash],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('Failed to persist account record.');
    }
    return mapUser(row);
  }

  async setUserPassword(userId: number, passwordHash: string, _now: string): Promise<boolean> {
    const result = await this.requirePool().query(
      'UPDATE users SET password_hash = $1 WHERE id = $2',
      [passwordHash, userId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async markEmailVerified(userId: number, verifiedAt: string): Promise<boolean> {
    const result = await this.requirePool().query(
      'UPDATE users SET email_verified_at = COALESCE(email_verified_at, $1) WHERE id = $2',
      [verifiedAt, userId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async recordUserLogin(userId: number, now: string): Promise<boolean> {
    const result = await this.requirePool().query('UPDATE users SET last_login_at = $1 WHERE id = $2', [
      now,
      userId,
    ]);
    return (result.rowCount ?? 0) > 0;
  }

  async listUserSessions(userId: number): Promise<SessionRecord[]> {
    const result = await this.requirePool().query<SessionRow>(
      'SELECT * FROM sessions WHERE user_id = $1 ORDER BY created_at DESC, token_hash ASC',
      [userId],
    );
    return result.rows.map(mapSession);
  }

  async createAccountToken(input: CreateAccountTokenInput): Promise<void> {
    await this.requirePool().query(
      `INSERT INTO account_tokens (token_hash, user_id, purpose, created_at, expires_at, consumed_at)
       VALUES ($1, $2, $3, $4, $5, NULL)`,
      [input.tokenHash, input.userId, input.purpose, input.createdAt, input.expiresAt],
    );
  }

  async findAccountToken(tokenHash: string): Promise<AccountTokenRecord | null> {
    const result = await this.requirePool().query<AccountTokenRow>(
      'SELECT * FROM account_tokens WHERE token_hash = $1',
      [tokenHash],
    );
    const row = result.rows[0];
    return row ? mapAccountToken(row) : null;
  }

  async consumeAccountToken(
    tokenHash: string,
    purpose: AccountTokenPurpose,
    now: string,
  ): Promise<AccountTokenRecord | null> {
    const result = await this.requirePool().query<AccountTokenRow>(
      `UPDATE account_tokens
       SET consumed_at = $3
       WHERE token_hash = $1 AND purpose = $2 AND consumed_at IS NULL AND expires_at > $3
       RETURNING *`,
      [tokenHash, purpose, now],
    );
    const row = result.rows[0];
    return row ? mapAccountToken(row) : null;
  }

  async invalidateAccountTokens(
    userId: number,
    purpose: AccountTokenPurpose,
    now: string,
  ): Promise<number> {
    const result = await this.requirePool().query(
      `UPDATE account_tokens SET consumed_at = $3
       WHERE user_id = $1 AND purpose = $2 AND consumed_at IS NULL`,
      [userId, purpose, now],
    );
    return result.rowCount ?? 0;
  }

  async purgeExpiredAccountTokens(now: string): Promise<number> {
    const result = await this.requirePool().query('DELETE FROM account_tokens WHERE expires_at <= $1', [
      now,
    ]);
    return result.rowCount ?? 0;
  }

  async createSession(input: CreateSessionInput): Promise<void> {
    await this.requirePool().query(
      `INSERT INTO sessions
        (token_hash, user_id, created_at, expires_at, revoked_at, user_agent, ip_hash)
       VALUES ($1, $2, $3, $4, NULL, $5, $6)`,
      [
        input.tokenHash,
        input.userId,
        input.createdAt,
        input.expiresAt,
        input.userAgent ?? null,
        input.ipHash ?? null,
      ],
    );
  }

  async findSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null> {
    const result = await this.requirePool().query<SessionRow>(
      'SELECT * FROM sessions WHERE token_hash = $1',
      [tokenHash],
    );
    const row = result.rows[0];
    return row ? mapSession(row) : null;
  }

  async revokeSession(tokenHash: string, revokedAt: string): Promise<boolean> {
    const result = await this.requirePool().query(
      'UPDATE sessions SET revoked_at = COALESCE(revoked_at, $1) WHERE token_hash = $2',
      [revokedAt, tokenHash],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async touchSession(tokenHash: string, lastSeenAt: string): Promise<boolean> {
    const result = await this.requirePool().query(
      `UPDATE sessions
       SET last_seen_at = $1
       WHERE token_hash = $2 AND revoked_at IS NULL AND expires_at > $1`,
      [lastSeenAt, tokenHash],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async revokeAllUserSessions(
    userId: number,
    revokedAt: string,
    exceptTokenHash?: string | null,
  ): Promise<number> {
    const pool = this.requirePool();
    if (exceptTokenHash) {
      const result = await pool.query(
        `UPDATE sessions
         SET revoked_at = COALESCE(revoked_at, $1)
         WHERE user_id = $2 AND revoked_at IS NULL AND expires_at > $1 AND token_hash <> $3`,
        [revokedAt, userId, exceptTokenHash],
      );
      return result.rowCount ?? 0;
    }
    const result = await pool.query(
      `UPDATE sessions
       SET revoked_at = COALESCE(revoked_at, $1)
       WHERE user_id = $2 AND revoked_at IS NULL AND expires_at > $1`,
      [revokedAt, userId],
    );
    return result.rowCount ?? 0;
  }

  async purgeExpiredSessions(now: string): Promise<number> {
    const result = await this.requirePool().query('DELETE FROM sessions WHERE expires_at <= $1', [now]);
    return result.rowCount ?? 0;
  }

  async getMfaCredential(userId: number): Promise<MfaCredentialRecord | null> {
    const result = await this.requirePool().query<MfaCredentialRow>(
      'SELECT * FROM mfa_credentials WHERE user_id = $1',
      [userId],
    );
    const row = result.rows[0];
    return row ? mapMfaCredential(row) : null;
  }

  async saveMfaSetup(userId: number, secretCiphertext: string, now: string): Promise<void> {
    await this.requirePool().query(
      `INSERT INTO mfa_credentials
        (user_id, secret_ciphertext, enabled_at, last_used_step, created_at, updated_at)
       VALUES ($1, $2, NULL, NULL, $3, $3)
       ON CONFLICT (user_id) DO UPDATE SET
         secret_ciphertext = EXCLUDED.secret_ciphertext,
         enabled_at = NULL,
         last_used_step = NULL,
         updated_at = EXCLUDED.updated_at`,
      [userId, secretCiphertext, now],
    );
  }

  async enableMfa(userId: number, step: number, now: string): Promise<boolean> {
    const result = await this.requirePool().query(
      `UPDATE mfa_credentials
       SET enabled_at = $1, last_used_step = $2, updated_at = $1
       WHERE user_id = $3 AND enabled_at IS NULL`,
      [now, step, userId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async advanceMfaLastUsedStep(userId: number, step: number, now: string): Promise<boolean> {
    const result = await this.requirePool().query(
      `UPDATE mfa_credentials
       SET last_used_step = $1, updated_at = $2
       WHERE user_id = $3 AND enabled_at IS NOT NULL
         AND (last_used_step IS NULL OR last_used_step < $1)`,
      [step, now, userId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async disableMfa(userId: number): Promise<boolean> {
    const client = await this.requirePool().connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM mfa_challenges WHERE user_id = $1', [userId]);
      const deleted = await client.query('DELETE FROM mfa_credentials WHERE user_id = $1', [userId]);
      await client.query('COMMIT');
      return (deleted.rowCount ?? 0) > 0;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve the original failure.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async replaceMfaRecoveryCodes(
    userId: number,
    codeHashes: readonly string[],
    now: string,
  ): Promise<void> {
    const client = await this.requirePool().connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [userId]);
      for (const codeHash of codeHashes) {
        await client.query(
          'INSERT INTO mfa_recovery_codes (user_id, code_hash, created_at, used_at) VALUES ($1, $2, $3, NULL)',
          [userId, codeHash, now],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve the original failure.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async consumeMfaRecoveryCode(userId: number, codeHash: string, now: string): Promise<boolean> {
    const result = await this.requirePool().query(
      `UPDATE mfa_recovery_codes
       SET used_at = $1
       WHERE user_id = $2 AND code_hash = $3 AND used_at IS NULL`,
      [now, userId, codeHash],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async countUnusedMfaRecoveryCodes(userId: number): Promise<number> {
    const result = await this.requirePool().query<{ total: number | string }>(
      'SELECT COUNT(*)::int AS total FROM mfa_recovery_codes WHERE user_id = $1 AND used_at IS NULL',
      [userId],
    );
    return toNumber(result.rows[0]?.total ?? 0);
  }

  async createMfaChallenge(input: CreateMfaChallengeInput): Promise<void> {
    await this.requirePool().query(
      `INSERT INTO mfa_challenges (token_hash, user_id, created_at, expires_at, consumed_at, attempts)
       VALUES ($1, $2, $3, $4, NULL, 0)`,
      [input.tokenHash, input.userId, input.createdAt, input.expiresAt],
    );
  }

  async findMfaChallenge(tokenHash: string): Promise<MfaChallengeRecord | null> {
    const result = await this.requirePool().query<MfaChallengeRow>(
      'SELECT * FROM mfa_challenges WHERE token_hash = $1',
      [tokenHash],
    );
    const row = result.rows[0];
    return row ? mapMfaChallenge(row) : null;
  }

  async recordMfaChallengeFailure(
    tokenHash: string,
    now: string,
    maxAttempts: number,
  ): Promise<MfaChallengeRecord | null> {
    const result = await this.requirePool().query<MfaChallengeRow>(
      `UPDATE mfa_challenges
       SET attempts = attempts + 1,
           consumed_at = CASE WHEN attempts + 1 >= $1 THEN COALESCE(consumed_at, $2) ELSE consumed_at END
       WHERE token_hash = $3
       RETURNING *`,
      [maxAttempts, now, tokenHash],
    );
    const row = result.rows[0];
    return row ? mapMfaChallenge(row) : null;
  }

  async consumeMfaChallenge(tokenHash: string, now: string): Promise<MfaChallengeRecord | null> {
    const result = await this.requirePool().query<MfaChallengeRow>(
      `UPDATE mfa_challenges
       SET consumed_at = $1
       WHERE token_hash = $2 AND consumed_at IS NULL AND expires_at > $1
       RETURNING *`,
      [now, tokenHash],
    );
    const row = result.rows[0];
    return row ? mapMfaChallenge(row) : null;
  }

  async purgeExpiredMfaChallenges(now: string): Promise<number> {
    const result = await this.requirePool().query('DELETE FROM mfa_challenges WHERE expires_at <= $1', [
      now,
    ]);
    return result.rowCount ?? 0;
  }

  async getLoginLockout(identifierHash: string): Promise<LoginLockoutRecord | null> {
    const result = await this.requirePool().query<LoginLockoutRow>(
      'SELECT * FROM login_lockouts WHERE identifier_hash = $1',
      [identifierHash],
    );
    const row = result.rows[0];
    return row ? mapLoginLockout(row) : null;
  }

  async registerLoginFailure(input: RegisterLoginFailureInput): Promise<LoginLockoutRecord> {
    const nowMs = Date.parse(input.now);
    if (Number.isNaN(nowMs)) {
      throw new Error('registerLoginFailure requires a valid ISO timestamp.');
    }
    const client = await this.requirePool().connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO login_lockouts (identifier_hash, failed_attempts, window_started_at, locked_until, updated_at)
         VALUES ($1, 0, $2, NULL, $2)
         ON CONFLICT (identifier_hash) DO NOTHING`,
        [input.identifierHash, input.now],
      );
      const selected = await client.query<LoginLockoutRow>(
        'SELECT * FROM login_lockouts WHERE identifier_hash = $1 FOR UPDATE',
        [input.identifierHash],
      );
      const existing = selected.rows[0];
      if (!existing) {
        throw new Error('Failed to lock login lockout row.');
      }
      let failedAttempts = 1;
      let windowStartedAt = input.now;
      let lockedUntil: string | null = null;
      if (toNumber(existing.failed_attempts) > 0) {
        const windowStartMs = Date.parse(toIso(existing.window_started_at));
        const existingLockMs = existing.locked_until === null ? null : Date.parse(toIso(existing.locked_until));
        const lockExpired = existingLockMs !== null && existingLockMs <= nowMs;
        const windowExpired = Number.isNaN(windowStartMs) || nowMs - windowStartMs > input.windowMs;
        if (!windowExpired && !lockExpired) {
          failedAttempts = toNumber(existing.failed_attempts) + 1;
          windowStartedAt = toIso(existing.window_started_at);
          lockedUntil = existing.locked_until === null ? null : toIso(existing.locked_until);
        }
      }
      if (failedAttempts >= input.maxFailedAttempts && lockedUntil === null) {
        lockedUntil = new Date(nowMs + input.lockoutMs).toISOString();
      }
      await client.query(
        `UPDATE login_lockouts
         SET failed_attempts = $2, window_started_at = $3, locked_until = $4, updated_at = $5
         WHERE identifier_hash = $1`,
        [input.identifierHash, failedAttempts, windowStartedAt, lockedUntil, input.now],
      );
      await client.query('COMMIT');
      return {
        identifierHash: input.identifierHash,
        failedAttempts,
        windowStartedAt,
        lockedUntil,
        updatedAt: input.now,
      };
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve the original failure.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async clearLoginFailures(identifierHash: string): Promise<void> {
    await this.requirePool().query('DELETE FROM login_lockouts WHERE identifier_hash = $1', [
      identifierHash,
    ]);
  }

  async purgeExpiredLoginLockouts(now: string, windowCutoff: string): Promise<number> {
    const result = await this.requirePool().query(
      `DELETE FROM login_lockouts
       WHERE (locked_until IS NOT NULL AND locked_until <= $1)
          OR (locked_until IS NULL AND updated_at <= $2)`,
      [now, windowCutoff],
    );
    return result.rowCount ?? 0;
  }

  async createApiKey(input: CreateApiKeyInput): Promise<ApiKeyRecord> {
    const result = await this.requirePool().query<ApiKeyRow>(
      `INSERT INTO api_keys
        (id, name, secret_hash, scopes, created_at, updated_at, expires_at, revoked_at, last_used_at, owner_user_id)
       VALUES ($1, $2, $3, $4, $5, $5, $6, NULL, NULL, $7)
       RETURNING *`,
      [
        input.id,
        input.name,
        input.secretHash,
        JSON.stringify(input.scopes),
        input.now,
        input.expiresAt,
        input.ownerUserId ?? null,
      ],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('Failed to persist API key.');
    }
    return mapApiKey(row);
  }

  async findApiKeyBySecretHash(secretHash: string): Promise<ApiKeyRecord | null> {
    const result = await this.requirePool().query<ApiKeyRow>(
      'SELECT * FROM api_keys WHERE secret_hash = $1',
      [secretHash],
    );
    const row = result.rows[0];
    return row ? mapApiKey(row) : null;
  }

  async findApiKeyById(id: string): Promise<ApiKeyRecord | null> {
    const result = await this.requirePool().query<ApiKeyRow>('SELECT * FROM api_keys WHERE id = $1', [id]);
    const row = result.rows[0];
    return row ? mapApiKey(row) : null;
  }

  async listApiKeys(): Promise<ApiKeyRecord[]> {
    const result = await this.requirePool().query<ApiKeyRow>(
      'SELECT * FROM api_keys ORDER BY created_at DESC, id ASC',
    );
    return result.rows.map(mapApiKey);
  }

  async listApiKeysByOwner(ownerUserId: number): Promise<ApiKeyRecord[]> {
    const result = await this.requirePool().query<ApiKeyRow>(
      'SELECT * FROM api_keys WHERE owner_user_id = $1 ORDER BY created_at DESC, id ASC',
      [ownerUserId],
    );
    return result.rows.map(mapApiKey);
  }

  async revokeApiKey(id: string, revokedAt: string): Promise<boolean> {
    const result = await this.requirePool().query(
      `UPDATE api_keys
       SET revoked_at = COALESCE(revoked_at, $1), updated_at = $1
       WHERE id = $2`,
      [revokedAt, id],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async rotateApiKeySecret(id: string, secretHash: string, updatedAt: string): Promise<boolean> {
    const result = await this.requirePool().query(
      `UPDATE api_keys
       SET secret_hash = $1, updated_at = $2, last_used_at = NULL
       WHERE id = $3 AND revoked_at IS NULL`,
      [secretHash, updatedAt, id],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async touchApiKeyLastUsed(id: string, lastUsedAt: string): Promise<boolean> {
    const result = await this.requirePool().query(
      'UPDATE api_keys SET last_used_at = $1 WHERE id = $2',
      [lastUsedAt, id],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async insertLookupHistory(record: NewLookupHistoryRecord): Promise<LookupHistoryRecord> {
    const result = await this.requirePool().query<HistoryRow>(
      `INSERT INTO lookup_history
        (number_hash, number_masked, status, provider, confidence, principal_id, batch_id, request_id, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        record.numberHash,
        record.numberMasked,
        record.status,
        record.provider,
        record.confidence,
        record.principalId,
        record.batchId,
        record.requestId,
        record.createdAt,
        record.expiresAt,
      ],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('Failed to persist lookup history.');
    }
    return mapHistory(row);
  }

  async listLookupHistory(
    query: LookupHistoryQuery,
  ): Promise<{ items: LookupHistoryRecord[]; total: number }> {
    const pool = this.requirePool();
    const countResult = await pool.query<{ total: number | string }>(
      'SELECT COUNT(*)::int AS total FROM lookup_history WHERE principal_id = $1 AND expires_at > $2',
      [query.principalId, query.now],
    );
    const itemsResult = await pool.query<HistoryRow>(
      `SELECT * FROM lookup_history
       WHERE principal_id = $1 AND expires_at > $2
       ORDER BY created_at DESC, id DESC
       LIMIT $3 OFFSET $4`,
      [query.principalId, query.now, query.limit, query.offset],
    );
    return {
      items: itemsResult.rows.map(mapHistory),
      total: toNumber(countResult.rows[0]?.total ?? 0),
    };
  }

  async listLookupHistoryForPrincipals(
    query: AccountHistoryQuery,
  ): Promise<{ items: LookupHistoryRecord[]; total: number }> {
    if (query.principalIds.length === 0) {
      return { items: [], total: 0 };
    }
    const pool = this.requirePool();
    const clauses = ['principal_id = ANY($1::text[])', 'expires_at > $2'];
    const params: Array<string | number | string[]> = [[...query.principalIds], query.now];
    if (query.status !== undefined) {
      params.push(query.status);
      clauses.push(`status = $${params.length}`);
    }
    const where = clauses.join(' AND ');
    const countResult = await pool.query<{ total: number | string }>(
      `SELECT COUNT(*)::int AS total FROM lookup_history WHERE ${where}`,
      params,
    );
    const limitIndex = params.length + 1;
    const offsetIndex = params.length + 2;
    const itemsResult = await pool.query<HistoryRow>(
      `SELECT * FROM lookup_history
       WHERE ${where}
       ORDER BY created_at DESC, id DESC
       LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
      [...params, query.limit, query.offset],
    );
    return {
      items: itemsResult.rows.map(mapHistory),
      total: toNumber(countResult.rows[0]?.total ?? 0),
    };
  }

  async purgeExpiredLookupHistory(now: string): Promise<number> {
    const result = await this.requirePool().query('DELETE FROM lookup_history WHERE expires_at <= $1', [
      now,
    ]);
    return result.rowCount ?? 0;
  }

  async insertAuditEvent(record: NewAuditEventRecord): Promise<AuditEventRecord> {
    const detailJson = record.detail ? JSON.stringify(record.detail) : null;
    const result = await this.requirePool().query<AuditRow>(
      `INSERT INTO audit_events (event_type, principal_id, request_id, detail_json, created_at, expires_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6)
       RETURNING *`,
      [
        record.eventType,
        record.principalId,
        record.requestId,
        detailJson,
        record.createdAt,
        record.expiresAt,
      ],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('Failed to persist audit event.');
    }
    return mapAudit(row);
  }

  async listAuditEvents(query: AuditEventQuery): Promise<{ items: AuditEventRecord[]; total: number }> {
    const pool = this.requirePool();
    const clauses: string[] = ['expires_at > $1'];
    const params: Array<string | number> = [query.now];
    const add = (clause: (index: number) => string, value: string): void => {
      params.push(value);
      clauses.push(clause(params.length));
    };
    if (query.eventType !== undefined) {
      add((index) => `event_type = $${index}`, query.eventType);
    }
    if (query.principalId !== undefined) {
      add((index) => `principal_id = $${index}`, query.principalId);
    }
    if (query.since !== undefined) {
      add((index) => `created_at >= $${index}`, query.since);
    }
    const where = clauses.join(' AND ');
    const countResult = await pool.query<{ total: number | string }>(
      `SELECT COUNT(*)::int AS total FROM audit_events WHERE ${where}`,
      params,
    );
    const limitIndex = params.length + 1;
    const offsetIndex = params.length + 2;
    const itemsResult = await pool.query<AuditRow>(
      `SELECT * FROM audit_events
       WHERE ${where}
       ORDER BY created_at DESC, id DESC
       LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
      [...params, query.limit, query.offset],
    );
    return {
      items: itemsResult.rows.map(mapAudit),
      total: toNumber(countResult.rows[0]?.total ?? 0),
    };
  }

  async purgeExpiredAuditEvents(now: string): Promise<number> {
    const result = await this.requirePool().query('DELETE FROM audit_events WHERE expires_at <= $1', [now]);
    return result.rowCount ?? 0;
  }

  async consumeUsage(input: UsageConsumeInput): Promise<UsageConsumeResult> {
    if (!Number.isInteger(input.amount) || input.amount <= 0 || !Number.isInteger(input.limit) || input.limit < 0) {
      throw new Error('Invalid usage consumption parameters.');
    }
    const pool = this.requirePool();
    const upsert = await pool.query<{ used: number | string }>(
      `INSERT INTO usage_counters (principal_id, day, used)
       VALUES ($1, $2, $3)
       ON CONFLICT (principal_id, day) DO UPDATE
         SET used = usage_counters.used + EXCLUDED.used
         WHERE usage_counters.used + EXCLUDED.used <= $4
       RETURNING used`,
      [input.principalId, input.day, input.amount, input.limit],
    );
    const inserted = upsert.rows[0];
    if (inserted) {
      return { allowed: true, used: toNumber(inserted.used), limit: input.limit };
    }
    const current = await pool.query<{ used: number | string }>(
      'SELECT used FROM usage_counters WHERE principal_id = $1 AND day = $2',
      [input.principalId, input.day],
    );
    return {
      allowed: false,
      used: current.rows[0] ? toNumber(current.rows[0].used) : 0,
      limit: input.limit,
    };
  }

  async consumeRateLimit(input: RateLimitConsumeInput): Promise<RateLimitConsumeResult> {
    if (
      !Number.isInteger(input.cost) ||
      input.cost <= 0 ||
      !Number.isInteger(input.max) ||
      input.max <= 0 ||
      !Number.isInteger(input.windowMs) ||
      input.windowMs <= 0 ||
      !Number.isFinite(input.nowMs) ||
      typeof input.bucketKey !== 'string' ||
      input.bucketKey.length === 0
    ) {
      throw new Error('Invalid rate limit consumption parameters.');
    }
    const windowReset = Math.floor(input.nowMs / input.windowMs) * input.windowMs + input.windowMs;
    const client = await this.requirePool().connect();
    try {
      await client.query('BEGIN');
      // Ensure the row exists, then lock it for the duration of the increment.
      // This serializes concurrent instances updating the same bucket.
      await client.query(
        `INSERT INTO rate_limit_buckets (bucket_key, count, reset_at)
         VALUES ($1, 0, $2)
         ON CONFLICT (bucket_key) DO NOTHING`,
        [input.bucketKey, windowReset],
      );
      const selected = await client.query<{ count: string | number; reset_at: string | number }>(
        'SELECT count, reset_at FROM rate_limit_buckets WHERE bucket_key = $1 FOR UPDATE',
        [input.bucketKey],
      );
      const row = selected.rows[0];
      if (!row) {
        throw new Error('Failed to lock rate limit bucket.');
      }
      let count = toNumber(row.count);
      let resetAt = toNumber(row.reset_at);
      if (resetAt <= input.nowMs || resetAt !== windowReset) {
        count = 0;
        resetAt = windowReset;
      }
      const allowed = count + input.cost <= input.max;
      if (allowed) {
        count += input.cost;
      }
      await client.query(
        'UPDATE rate_limit_buckets SET count = $2, reset_at = $3 WHERE bucket_key = $1',
        [input.bucketKey, count, resetAt],
      );
      await client.query('COMMIT');
      return {
        allowed,
        limit: input.max,
        remaining: Math.max(0, input.max - count),
        resetAt,
        used: count,
      };
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve the original failure.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async purgeExpiredRateLimitBuckets(nowMs: number): Promise<number> {
    const result = await this.requirePool().query(
      'DELETE FROM rate_limit_buckets WHERE reset_at <= $1',
      [nowMs],
    );
    return result.rowCount ?? 0;
  }

  async consumeQuota(input: CombinedQuotaConsumeInput): Promise<CombinedQuotaConsumeResult> {
    if (
      !Number.isInteger(input.amount) ||
      input.amount <= 0 ||
      !Number.isInteger(input.dailyLimit) ||
      input.dailyLimit < 1
    ) {
      throw new Error('Invalid quota consumption parameters.');
    }
    const monthlyRequested =
      input.month !== undefined || input.accountId !== undefined || input.monthlyLimit !== undefined;
    if (monthlyRequested) {
      if (
        typeof input.month !== 'string' ||
        typeof input.accountId !== 'string' ||
        !Number.isInteger(input.monthlyLimit) ||
        (input.monthlyLimit as number) < 1
      ) {
        throw new Error('Invalid monthly quota consumption parameters.');
      }
    }
    const client = await this.requirePool().connect();
    try {
      await client.query('BEGIN');
      // Lock rows in a deterministic order (daily then monthly) so concurrent
      // instances cannot over-grant and cannot deadlock each other.
      await client.query(
        `INSERT INTO usage_counters (principal_id, day, used)
         VALUES ($1, $2, 0)
         ON CONFLICT (principal_id, day) DO NOTHING`,
        [input.principalId, input.day],
      );
      const dailySelected = await client.query<{ used: string | number }>(
        'SELECT used FROM usage_counters WHERE principal_id = $1 AND day = $2 FOR UPDATE',
        [input.principalId, input.day],
      );
      let dailyUsed = toNumber(dailySelected.rows[0]?.used ?? 0);
      let monthlyUsed: number | null = null;
      if (monthlyRequested) {
        await client.query(
          `INSERT INTO monthly_usage (account_id, month, used)
           VALUES ($1, $2, 0)
           ON CONFLICT (account_id, month) DO NOTHING`,
          [input.accountId, input.month],
        );
        const monthlySelected = await client.query<{ used: string | number }>(
          'SELECT used FROM monthly_usage WHERE account_id = $1 AND month = $2 FOR UPDATE',
          [input.accountId, input.month],
        );
        monthlyUsed = toNumber(monthlySelected.rows[0]?.used ?? 0);
      }
      let deniedBy: CombinedQuotaConsumeResult['deniedBy'] = 'none';
      if (dailyUsed + input.amount > input.dailyLimit) {
        deniedBy = 'daily';
      } else if (monthlyUsed !== null && monthlyUsed + input.amount > (input.monthlyLimit as number)) {
        deniedBy = 'monthly';
      }
      if (deniedBy === 'none') {
        await client.query(
          'UPDATE usage_counters SET used = used + $3 WHERE principal_id = $1 AND day = $2',
          [input.principalId, input.day, input.amount],
        );
        dailyUsed += input.amount;
        if (monthlyUsed !== null) {
          await client.query(
            'UPDATE monthly_usage SET used = used + $3 WHERE account_id = $1 AND month = $2',
            [input.accountId, input.month, input.amount],
          );
          monthlyUsed += input.amount;
        }
      }
      await client.query('COMMIT');
      return {
        allowed: deniedBy === 'none',
        deniedBy,
        dailyUsed,
        dailyLimit: input.dailyLimit,
        monthlyUsed,
        monthlyLimit: monthlyRequested ? (input.monthlyLimit as number) : null,
      };
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve the original failure.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async getUsageSnapshot(input: {
    principalId: string;
    day: string;
    accountId?: string;
    month?: string;
  }): Promise<UsageCounterSnapshot> {
    const pool = this.requirePool();
    const daily = await pool.query<{ used: string | number }>(
      'SELECT used FROM usage_counters WHERE principal_id = $1 AND day = $2',
      [input.principalId, input.day],
    );
    let monthlyUsed: number | null = null;
    if (input.accountId && input.month) {
      const monthly = await pool.query<{ used: string | number }>(
        'SELECT used FROM monthly_usage WHERE account_id = $1 AND month = $2',
        [input.accountId, input.month],
      );
      monthlyUsed = monthly.rows[0] ? toNumber(monthly.rows[0].used) : 0;
    }
    return { dailyUsed: daily.rows[0] ? toNumber(daily.rows[0].used) : 0, monthlyUsed };
  }

  async sumDailyUsage(principalIds: readonly string[], day: string): Promise<number> {
    if (principalIds.length === 0) {
      return 0;
    }
    const placeholders = principalIds.map((_, index) => `$${index + 2}`).join(', ');
    const result = await this.requirePool().query<{ total: string | number }>(
      `SELECT COALESCE(SUM(used), 0) AS total FROM usage_counters WHERE day = $1 AND principal_id IN (${placeholders})`,
      [day, ...principalIds],
    );
    return result.rows[0] ? toNumber(result.rows[0].total) : 0;
  }

  async listDailyUsage(
    principalIds: readonly string[],
    fromDay: string,
    toDay: string,
  ): Promise<DailyUsagePoint[]> {
    if (principalIds.length === 0) {
      return [];
    }
    const result = await this.requirePool().query<{ day: string; total: number | string | null }>(
      `SELECT day, COALESCE(SUM(used), 0) AS total
       FROM usage_counters
       WHERE principal_id = ANY($1::text[]) AND day >= $2 AND day <= $3
       GROUP BY day
       ORDER BY day ASC`,
      [principalIds, fromDay, toDay],
    );
    return result.rows.map((row) => ({ day: row.day, used: toNumber(row.total ?? 0) }));
  }

  async getSubscription(userId: number): Promise<SubscriptionRecord | null> {
    const result = await this.requirePool().query<SubscriptionRow>(
      'SELECT * FROM subscriptions WHERE user_id = $1',
      [userId],
    );
    const row = result.rows[0];
    return row ? mapSubscription(row) : null;
  }

  async findSubscriptionByBillingId(
    provider: string,
    billingSubscriptionId: string,
  ): Promise<SubscriptionRecord | null> {
    const result = await this.requirePool().query<SubscriptionRow>(
      `SELECT * FROM subscriptions
       WHERE billing_provider = $1 AND billing_subscription_id = $2
       LIMIT 1`,
      [provider, billingSubscriptionId],
    );
    const row = result.rows[0];
    return row ? mapSubscription(row) : null;
  }

  async findSubscriptionByBillingCustomerId(
    provider: string,
    billingCustomerId: string,
  ): Promise<SubscriptionRecord | null> {
    const result = await this.requirePool().query<SubscriptionRow>(
      `SELECT * FROM subscriptions
       WHERE billing_provider = $1 AND billing_customer_id = $2
       ORDER BY updated_at DESC
       LIMIT 1`,
      [provider, billingCustomerId],
    );
    const row = result.rows[0];
    return row ? mapSubscription(row) : null;
  }

  async upsertSubscription(input: UpsertSubscriptionInput): Promise<SubscriptionRecord> {
    const client = await this.requirePool().connect();
    try {
      await client.query('BEGIN');
      const record = await this.writeSubscription(client, input);
      await client.query('COMMIT');
      return record;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve the original failure.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async applyBillingEvent(input: ApplyBillingEventInput): Promise<boolean> {
    const client = await this.requirePool().connect();
    try {
      await client.query('BEGIN');
      const inserted = await client.query(
        `INSERT INTO billing_events (event_id, provider, event_type, account_id, received_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [
          input.event.eventId,
          input.event.provider,
          input.event.eventType,
          input.event.accountId,
          input.event.receivedAt,
        ],
      );
      if (inserted.rowCount === 0) {
        await client.query('COMMIT');
        return false;
      }
      if (input.subscription) {
        await this.writeSubscription(client, input.subscription);
      }
      await client.query('COMMIT');
      return true;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve the original failure.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async deleteUserAccount(userId: number): Promise<AccountDeletionCounts> {
    const client = await this.requirePool().connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query<{ id: string | number; identifier_hash: string }>(
        'SELECT id, identifier_hash FROM users WHERE id = $1 FOR UPDATE',
        [userId],
      );
      if (existing.rowCount === 0 || !existing.rows[0]) {
        await client.query('COMMIT');
        return {
          users: 0,
          sessions: 0,
          apiKeys: 0,
          subscriptions: 0,
          monthlyUsage: 0,
          dailyUsage: 0,
          lookupHistory: 0,
          auditEvents: 0,
          billingEvents: 0,
          accountTokens: 0,
        };
      }
      const keyRows = await client.query<{ id: string }>(
        'SELECT id FROM api_keys WHERE owner_user_id = $1',
        [userId],
      );
      const principals = [`user:${userId}`, ...keyRows.rows.map((key) => `apiKey:${key.id}`)];
      const accountId = `user:${userId}`;
      await client.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM mfa_challenges WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM mfa_credentials WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM login_lockouts WHERE identifier_hash = $1', [
        existing.rows[0].identifier_hash,
      ]);
      const sessions = await client.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
      const apiKeys = await client.query('DELETE FROM api_keys WHERE owner_user_id = $1', [userId]);
      const subscriptions = await client.query('DELETE FROM subscriptions WHERE user_id = $1', [userId]);
      const monthlyUsage = await client.query('DELETE FROM monthly_usage WHERE account_id = $1', [
        accountId,
      ]);
      const dailyUsage = await client.query(
        'DELETE FROM usage_counters WHERE principal_id = ANY($1::text[])',
        [principals],
      );
      const lookupHistory = await client.query(
        'DELETE FROM lookup_history WHERE principal_id = ANY($1::text[])',
        [principals],
      );
      const auditEvents = await client.query(
        'DELETE FROM audit_events WHERE principal_id = ANY($1::text[])',
        [principals],
      );
      const billingEvents = await client.query('DELETE FROM billing_events WHERE account_id = $1', [
        accountId,
      ]);
      const accountTokens = await client.query('DELETE FROM account_tokens WHERE user_id = $1', [
        userId,
      ]);
      const users = await client.query('DELETE FROM users WHERE id = $1', [userId]);
      await client.query('COMMIT');
      return {
        users: users.rowCount ?? 0,
        sessions: sessions.rowCount ?? 0,
        apiKeys: apiKeys.rowCount ?? 0,
        subscriptions: subscriptions.rowCount ?? 0,
        monthlyUsage: monthlyUsage.rowCount ?? 0,
        dailyUsage: dailyUsage.rowCount ?? 0,
        lookupHistory: lookupHistory.rowCount ?? 0,
        auditEvents: auditEvents.rowCount ?? 0,
        billingEvents: billingEvents.rowCount ?? 0,
        accountTokens: accountTokens.rowCount ?? 0,
      };
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve the original failure.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  private async writeSubscription(
    client: PoolClient,
    input: UpsertSubscriptionInput,
  ): Promise<SubscriptionRecord> {
    const result = await client.query<SubscriptionRow>(
      `INSERT INTO subscriptions
        (user_id, plan_id, status, billing_provider, billing_customer_id, billing_subscription_id,
         current_period_start, current_period_end, cancel_at_period_end, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)
       ON CONFLICT (user_id) DO UPDATE SET
         plan_id = EXCLUDED.plan_id,
         status = EXCLUDED.status,
         billing_provider = EXCLUDED.billing_provider,
         billing_customer_id = EXCLUDED.billing_customer_id,
         billing_subscription_id = EXCLUDED.billing_subscription_id,
         current_period_start = EXCLUDED.current_period_start,
         current_period_end = EXCLUDED.current_period_end,
         cancel_at_period_end = EXCLUDED.cancel_at_period_end,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        input.userId,
        input.planId,
        input.status,
        input.billingProvider,
        input.billingCustomerId,
        input.billingSubscriptionId,
        input.currentPeriodStart,
        input.currentPeriodEnd,
        input.cancelAtPeriodEnd,
        input.now,
      ],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('Failed to persist subscription record.');
    }
    return mapSubscription(row);
  }

  private requirePool(): Pool {
    if (!this.pool) {
      throw new ConfigurationError('PostgreSQL storage has not been initialized. Call init() first.');
    }
    return this.pool;
  }
}
