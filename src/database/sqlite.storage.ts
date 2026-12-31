import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import Database from 'better-sqlite3';
import type { Logger } from '../utils/logger';
import { SCOPES, type Scope, type UserRole } from '../types/auth';
import { ConfigurationError } from '../utils/errors';
import { MIGRATIONS } from './migrations';
import type { PlanId, SubscriptionStatus } from '../types/billing';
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

export interface SqliteStorageOptions {
  path: string;
  logger?: Logger;
}

interface UserRow {
  id: number;
  identifier_hash: string;
  identifier_masked: string;
  role: string;
  created_at: string;
  last_login_at: string | null;
  password_hash: string | null;
  email_verified_at: string | null;
}

interface SessionRow {
  token_hash: string;
  user_id: number;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  last_seen_at: string | null;
  user_agent: string | null;
  ip_hash: string | null;
}

interface MfaCredentialRow {
  user_id: number;
  secret_ciphertext: string;
  enabled_at: string | null;
  last_used_step: number | null;
  created_at: string;
  updated_at: string;
}

interface MfaChallengeRow {
  token_hash: string;
  user_id: number;
  created_at: string;
  expires_at: string;
  consumed_at: string | null;
  attempts: number;
}

interface LoginLockoutRow {
  identifier_hash: string;
  failed_attempts: number;
  window_started_at: string;
  locked_until: string | null;
  updated_at: string;
}

interface ApiKeyRow {
  id: string;
  name: string;
  secret_hash: string;
  scopes: string;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
  owner_user_id: number | null;
}

interface SubscriptionRow {
  user_id: number;
  plan_id: string;
  status: string;
  billing_provider: string;
  billing_customer_id: string | null;
  billing_subscription_id: string | null;
  current_period_start: string | null;
  current_period_end: string | null;
  cancel_at_period_end: number;
  created_at: string;
  updated_at: string;
}

interface AccountTokenRow {
  token_hash: string;
  user_id: number;
  purpose: string;
  created_at: string;
  expires_at: string;
  consumed_at: string | null;
}

interface HistoryRow {
  id: number;
  number_hash: string;
  number_masked: string;
  status: string;
  provider: string;
  confidence: number | null;
  principal_id: string;
  batch_id: string | null;
  request_id: string | null;
  created_at: string;
  expires_at: string;
}

interface AuditRow {
  id: number;
  event_type: string;
  principal_id: string | null;
  request_id: string | null;
  detail_json: string | null;
  created_at: string;
  expires_at: string;
}

function mapUser(row: UserRow): UserRecord {
  return {
    id: row.id,
    identifierHash: row.identifier_hash,
    identifierMasked: row.identifier_masked,
    role: row.role === 'admin' ? 'admin' : 'user',
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
    ...(row.password_hash !== null && row.password_hash !== undefined
      ? { passwordHash: row.password_hash }
      : {}),
    ...(row.email_verified_at !== null && row.email_verified_at !== undefined
      ? { emailVerifiedAt: row.email_verified_at }
      : {}),
  };
}

function mapSubscription(row: SubscriptionRow): SubscriptionRecord {
  return {
    userId: row.user_id,
    planId: row.plan_id as PlanId,
    status: row.status as SubscriptionStatus,
    billingProvider: row.billing_provider,
    billingCustomerId: row.billing_customer_id,
    billingSubscriptionId: row.billing_subscription_id,
    currentPeriodStart: row.current_period_start,
    currentPeriodEnd: row.current_period_end,
    cancelAtPeriodEnd: row.cancel_at_period_end === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapAccountToken(row: AccountTokenRow): AccountTokenRecord {
  return {
    tokenHash: row.token_hash,
    userId: row.user_id,
    purpose: row.purpose as AccountTokenPurpose,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
  };
}

function mapSession(row: SessionRow): SessionRecord {
  return {
    tokenHash: row.token_hash,
    userId: row.user_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    userAgent: row.user_agent ?? null,
    ipHash: row.ip_hash ?? null,
    ...(row.last_seen_at !== null && row.last_seen_at !== undefined
      ? { lastSeenAt: row.last_seen_at }
      : {}),
  };
}

function mapMfaCredential(row: MfaCredentialRow): MfaCredentialRecord {
  return {
    userId: row.user_id,
    secretCiphertext: row.secret_ciphertext,
    enabledAt: row.enabled_at,
    lastUsedStep: row.last_used_step === null ? null : Number(row.last_used_step),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMfaChallenge(row: MfaChallengeRow): MfaChallengeRecord {
  return {
    tokenHash: row.token_hash,
    userId: row.user_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
    attempts: row.attempts,
  };
}

function mapLoginLockout(row: LoginLockoutRow): LoginLockoutRecord {
  return {
    identifierHash: row.identifier_hash,
    failedAttempts: row.failed_attempts,
    windowStartedAt: row.window_started_at,
    lockedUntil: row.locked_until,
    updatedAt: row.updated_at,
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
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
    ownerUserId: row.owner_user_id ?? null,
  };
}

function mapHistory(row: HistoryRow): LookupHistoryRecord {
  return {
    id: row.id,
    numberHash: row.number_hash,
    numberMasked: row.number_masked,
    status: row.status as LookupHistoryStatus,
    provider: row.provider,
    confidence: row.confidence,
    principalId: row.principal_id,
    batchId: row.batch_id,
    requestId: row.request_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

function mapAudit(row: AuditRow): AuditEventRecord {
  let detail: Record<string, unknown> | null = null;
  if (row.detail_json) {
    try {
      const parsed: unknown = JSON.parse(row.detail_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        detail = parsed as Record<string, unknown>;
      }
    } catch {
      detail = null;
    }
  }
  return {
    id: row.id,
    eventType: row.event_type,
    principalId: row.principal_id,
    requestId: row.request_id,
    detail,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

/** Local SQLite storage using better-sqlite3 in WAL mode with versioned migrations. */
export class SqliteStorage implements Storage {
  private readonly path: string;
  private readonly logger: Logger | undefined;
  private database: Database.Database | undefined;

  constructor(options: SqliteStorageOptions) {
    this.path = options.path;
    this.logger = options.logger;
  }

  async init(): Promise<void> {
    if (this.database) {
      return;
    }
    if (this.path !== ':memory:' && !this.path.startsWith('file:')) {
      mkdirSync(dirname(resolve(this.path)), { recursive: true });
    }
    const database = new Database(this.path);
    try {
      database.pragma('foreign_keys = ON');
      database.pragma('busy_timeout = 5000');
      if (this.path !== ':memory:') {
        database.pragma('journal_mode = WAL');
        database.pragma('synchronous = NORMAL');
      }
      this.runMigrations(database);
    } catch (error) {
      database.close();
      throw error;
    }
    this.database = database;
    this.logger?.debug({ driver: 'sqlite' }, 'storage.initialized');
  }

  async close(): Promise<void> {
    if (!this.database) {
      return;
    }
    this.database.close();
    this.database = undefined;
  }

  async healthCheck(): Promise<void> {
    this.connection.prepare('SELECT 1 AS ok').get();
  }

  async upsertUserByIdentifier(input: CreateUserInput): Promise<UserRecord> {
    const db = this.connection;
    db.prepare(
      `INSERT INTO users (identifier_hash, identifier_masked, role, created_at, last_login_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(identifier_hash) DO UPDATE SET last_login_at = excluded.last_login_at`,
    ).run(input.identifierHash, input.identifierMasked, input.role, input.now, input.now);

    const row = db
      .prepare('SELECT * FROM users WHERE identifier_hash = ?')
      .get(input.identifierHash) as UserRow | undefined;
    if (!row) {
      throw new Error('Failed to persist user record.');
    }
    return mapUser(row);
  }

  async getUserById(id: number): Promise<UserRecord | null> {
    const row = this.connection.prepare('SELECT * FROM users WHERE id = ?').get(id) as
      | UserRow
      | undefined;
    return row ? mapUser(row) : null;
  }

  async findUserByIdentifierHash(identifierHash: string): Promise<UserRecord | null> {
    const row = this.connection
      .prepare('SELECT * FROM users WHERE identifier_hash = ?')
      .get(identifierHash) as UserRow | undefined;
    return row ? mapUser(row) : null;
  }

  async createAccountUser(input: {
    identifierHash: string;
    identifierMasked: string;
    passwordHash: string;
    role: UserRole;
    now: string;
  }): Promise<UserRecord> {
    const db = this.connection;
    db.prepare(
      `INSERT INTO users
        (identifier_hash, identifier_masked, role, created_at, last_login_at, password_hash, email_verified_at)
       VALUES (?, ?, ?, ?, NULL, ?, NULL)`,
    ).run(input.identifierHash, input.identifierMasked, input.role, input.now, input.passwordHash);
    const row = db
      .prepare('SELECT * FROM users WHERE identifier_hash = ?')
      .get(input.identifierHash) as UserRow | undefined;
    if (!row) {
      throw new Error('Failed to persist account record.');
    }
    return mapUser(row);
  }

  async setUserPassword(userId: number, passwordHash: string, _now: string): Promise<boolean> {
    const result = this.connection
      .prepare('UPDATE users SET password_hash = ? WHERE id = ?')
      .run(passwordHash, userId);
    return result.changes > 0;
  }

  async markEmailVerified(userId: number, verifiedAt: string): Promise<boolean> {
    const result = this.connection
      .prepare('UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?')
      .run(verifiedAt, userId);
    return result.changes > 0;
  }

  async recordUserLogin(userId: number, now: string): Promise<boolean> {
    const result = this.connection
      .prepare('UPDATE users SET last_login_at = ? WHERE id = ?')
      .run(now, userId);
    return result.changes > 0;
  }

  async listUserSessions(userId: number): Promise<SessionRecord[]> {
    const rows = this.connection
      .prepare('SELECT * FROM sessions WHERE user_id = ? ORDER BY created_at DESC, token_hash ASC')
      .all(userId) as SessionRow[];
    return rows.map(mapSession);
  }

  async createAccountToken(input: CreateAccountTokenInput): Promise<void> {
    this.connection
      .prepare(
        `INSERT INTO account_tokens (token_hash, user_id, purpose, created_at, expires_at, consumed_at)
         VALUES (?, ?, ?, ?, ?, NULL)`,
      )
      .run(input.tokenHash, input.userId, input.purpose, input.createdAt, input.expiresAt);
  }

  async findAccountToken(tokenHash: string): Promise<AccountTokenRecord | null> {
    const row = this.connection
      .prepare('SELECT * FROM account_tokens WHERE token_hash = ?')
      .get(tokenHash) as AccountTokenRow | undefined;
    return row ? mapAccountToken(row) : null;
  }

  async consumeAccountToken(
    tokenHash: string,
    purpose: AccountTokenPurpose,
    now: string,
  ): Promise<AccountTokenRecord | null> {
    const row = this.connection
      .prepare(
        `UPDATE account_tokens
         SET consumed_at = ?
         WHERE token_hash = ? AND purpose = ? AND consumed_at IS NULL AND expires_at > ?
         RETURNING *`,
      )
      .get(now, tokenHash, purpose, now) as AccountTokenRow | undefined;
    return row ? mapAccountToken(row) : null;
  }

  async invalidateAccountTokens(
    userId: number,
    purpose: AccountTokenPurpose,
    now: string,
  ): Promise<number> {
    const result = this.connection
      .prepare(
        `UPDATE account_tokens SET consumed_at = ?
         WHERE user_id = ? AND purpose = ? AND consumed_at IS NULL`,
      )
      .run(now, userId, purpose);
    return result.changes;
  }

  async purgeExpiredAccountTokens(now: string): Promise<number> {
    const result = this.connection
      .prepare('DELETE FROM account_tokens WHERE expires_at <= ?')
      .run(now);
    return result.changes;
  }

  async createSession(input: CreateSessionInput): Promise<void> {
    this.connection
      .prepare(
        `INSERT INTO sessions
          (token_hash, user_id, created_at, expires_at, revoked_at, user_agent, ip_hash)
         VALUES (?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        input.tokenHash,
        input.userId,
        input.createdAt,
        input.expiresAt,
        input.userAgent ?? null,
        input.ipHash ?? null,
      );
  }

  async findSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null> {
    const row = this.connection
      .prepare('SELECT * FROM sessions WHERE token_hash = ?')
      .get(tokenHash) as SessionRow | undefined;
    return row ? mapSession(row) : null;
  }

  async revokeSession(tokenHash: string, revokedAt: string): Promise<boolean> {
    const result = this.connection
      .prepare('UPDATE sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE token_hash = ?')
      .run(revokedAt, tokenHash);
    return result.changes > 0;
  }

  async touchSession(tokenHash: string, lastSeenAt: string): Promise<boolean> {
    const result = this.connection
      .prepare(
        `UPDATE sessions
         SET last_seen_at = ?
         WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`,
      )
      .run(lastSeenAt, tokenHash, lastSeenAt);
    return result.changes > 0;
  }

  async revokeAllUserSessions(
    userId: number,
    revokedAt: string,
    exceptTokenHash?: string | null,
  ): Promise<number> {
    const db = this.connection;
    if (exceptTokenHash) {
      return db
        .prepare(
          `UPDATE sessions
           SET revoked_at = COALESCE(revoked_at, ?)
           WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? AND token_hash <> ?`,
        )
        .run(revokedAt, userId, revokedAt, exceptTokenHash).changes;
    }
    return db
      .prepare(
        `UPDATE sessions
         SET revoked_at = COALESCE(revoked_at, ?)
         WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?`,
      )
      .run(revokedAt, userId, revokedAt).changes;
  }

  async purgeExpiredSessions(now: string): Promise<number> {
    const result = this.connection.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
    return result.changes;
  }

  async getMfaCredential(userId: number): Promise<MfaCredentialRecord | null> {
    const row = this.connection
      .prepare('SELECT * FROM mfa_credentials WHERE user_id = ?')
      .get(userId) as MfaCredentialRow | undefined;
    return row ? mapMfaCredential(row) : null;
  }

  async saveMfaSetup(userId: number, secretCiphertext: string, now: string): Promise<void> {
    this.connection
      .prepare(
        `INSERT INTO mfa_credentials
          (user_id, secret_ciphertext, enabled_at, last_used_step, created_at, updated_at)
         VALUES (?, ?, NULL, NULL, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           secret_ciphertext = excluded.secret_ciphertext,
           enabled_at = NULL,
           last_used_step = NULL,
           updated_at = excluded.updated_at`,
      )
      .run(userId, secretCiphertext, now, now);
  }

  async enableMfa(userId: number, step: number, now: string): Promise<boolean> {
    const result = this.connection
      .prepare(
        `UPDATE mfa_credentials
         SET enabled_at = ?, last_used_step = ?, updated_at = ?
         WHERE user_id = ? AND enabled_at IS NULL`,
      )
      .run(now, step, now, userId);
    return result.changes > 0;
  }

  async advanceMfaLastUsedStep(userId: number, step: number, now: string): Promise<boolean> {
    const result = this.connection
      .prepare(
        `UPDATE mfa_credentials
         SET last_used_step = ?, updated_at = ?
         WHERE user_id = ? AND enabled_at IS NOT NULL
           AND (last_used_step IS NULL OR last_used_step < ?)`,
      )
      .run(step, now, userId, step);
    return result.changes > 0;
  }

  async disableMfa(userId: number): Promise<boolean> {
    const db = this.connection;
    const transaction = db.transaction((id: number): boolean => {
      db.prepare('DELETE FROM mfa_recovery_codes WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM mfa_challenges WHERE user_id = ?').run(id);
      return db.prepare('DELETE FROM mfa_credentials WHERE user_id = ?').run(id).changes > 0;
    });
    return transaction.immediate(userId);
  }

  async replaceMfaRecoveryCodes(
    userId: number,
    codeHashes: readonly string[],
    now: string,
  ): Promise<void> {
    const db = this.connection;
    const transaction = db.transaction((): void => {
      db.prepare('DELETE FROM mfa_recovery_codes WHERE user_id = ?').run(userId);
      const insert = db.prepare(
        'INSERT INTO mfa_recovery_codes (user_id, code_hash, created_at, used_at) VALUES (?, ?, ?, NULL)',
      );
      for (const codeHash of codeHashes) {
        insert.run(userId, codeHash, now);
      }
    });
    transaction.immediate();
  }

  async consumeMfaRecoveryCode(userId: number, codeHash: string, now: string): Promise<boolean> {
    const result = this.connection
      .prepare(
        `UPDATE mfa_recovery_codes
         SET used_at = ?
         WHERE user_id = ? AND code_hash = ? AND used_at IS NULL`,
      )
      .run(now, userId, codeHash);
    return result.changes > 0;
  }

  async countUnusedMfaRecoveryCodes(userId: number): Promise<number> {
    const row = this.connection
      .prepare(
        'SELECT COUNT(*) AS total FROM mfa_recovery_codes WHERE user_id = ? AND used_at IS NULL',
      )
      .get(userId) as { total: number };
    return row.total;
  }

  async createMfaChallenge(input: CreateMfaChallengeInput): Promise<void> {
    this.connection
      .prepare(
        `INSERT INTO mfa_challenges (token_hash, user_id, created_at, expires_at, consumed_at, attempts)
         VALUES (?, ?, ?, ?, NULL, 0)`,
      )
      .run(input.tokenHash, input.userId, input.createdAt, input.expiresAt);
  }

  async findMfaChallenge(tokenHash: string): Promise<MfaChallengeRecord | null> {
    const row = this.connection
      .prepare('SELECT * FROM mfa_challenges WHERE token_hash = ?')
      .get(tokenHash) as MfaChallengeRow | undefined;
    return row ? mapMfaChallenge(row) : null;
  }

  async recordMfaChallengeFailure(
    tokenHash: string,
    now: string,
    maxAttempts: number,
  ): Promise<MfaChallengeRecord | null> {
    const row = this.connection
      .prepare(
        `UPDATE mfa_challenges
         SET attempts = attempts + 1,
             consumed_at = CASE WHEN attempts + 1 >= ? THEN COALESCE(consumed_at, ?) ELSE consumed_at END
         WHERE token_hash = ?
         RETURNING *`,
      )
      .get(maxAttempts, now, tokenHash) as MfaChallengeRow | undefined;
    return row ? mapMfaChallenge(row) : null;
  }

  async consumeMfaChallenge(tokenHash: string, now: string): Promise<MfaChallengeRecord | null> {
    const row = this.connection
      .prepare(
        `UPDATE mfa_challenges
         SET consumed_at = ?
         WHERE token_hash = ? AND consumed_at IS NULL AND expires_at > ?
         RETURNING *`,
      )
      .get(now, tokenHash, now) as MfaChallengeRow | undefined;
    return row ? mapMfaChallenge(row) : null;
  }

  async purgeExpiredMfaChallenges(now: string): Promise<number> {
    return this.connection.prepare('DELETE FROM mfa_challenges WHERE expires_at <= ?').run(now).changes;
  }

  async getLoginLockout(identifierHash: string): Promise<LoginLockoutRecord | null> {
    const row = this.connection
      .prepare('SELECT * FROM login_lockouts WHERE identifier_hash = ?')
      .get(identifierHash) as LoginLockoutRow | undefined;
    return row ? mapLoginLockout(row) : null;
  }

  async registerLoginFailure(input: RegisterLoginFailureInput): Promise<LoginLockoutRecord> {
    const db = this.connection;
    const nowMs = Date.parse(input.now);
    if (Number.isNaN(nowMs)) {
      throw new Error('registerLoginFailure requires a valid ISO timestamp.');
    }
    const transaction = db.transaction((): LoginLockoutRecord => {
      const existing = db
        .prepare('SELECT * FROM login_lockouts WHERE identifier_hash = ?')
        .get(input.identifierHash) as LoginLockoutRow | undefined;
      let failedAttempts = 1;
      let windowStartedAt = input.now;
      let lockedUntil: string | null = null;
      if (existing) {
        const windowStartMs = Date.parse(existing.window_started_at);
        const lockExpired =
          existing.locked_until !== null && (Date.parse(existing.locked_until) || 0) <= nowMs;
        const windowExpired = Number.isNaN(windowStartMs) || nowMs - windowStartMs > input.windowMs;
        if (!windowExpired && !lockExpired) {
          failedAttempts = existing.failed_attempts + 1;
          windowStartedAt = existing.window_started_at;
          lockedUntil = existing.locked_until;
        }
      }
      if (failedAttempts >= input.maxFailedAttempts && lockedUntil === null) {
        lockedUntil = new Date(nowMs + input.lockoutMs).toISOString();
      }
      db.prepare(
        `INSERT INTO login_lockouts
          (identifier_hash, failed_attempts, window_started_at, locked_until, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(identifier_hash) DO UPDATE SET
           failed_attempts = excluded.failed_attempts,
           window_started_at = excluded.window_started_at,
           locked_until = excluded.locked_until,
           updated_at = excluded.updated_at`,
      ).run(input.identifierHash, failedAttempts, windowStartedAt, lockedUntil, input.now);
      return {
        identifierHash: input.identifierHash,
        failedAttempts,
        windowStartedAt,
        lockedUntil,
        updatedAt: input.now,
      };
    });
    return transaction.immediate();
  }

  async clearLoginFailures(identifierHash: string): Promise<void> {
    this.connection
      .prepare('DELETE FROM login_lockouts WHERE identifier_hash = ?')
      .run(identifierHash);
  }

  async purgeExpiredLoginLockouts(now: string, windowCutoff: string): Promise<number> {
    return this.connection
      .prepare(
        `DELETE FROM login_lockouts
         WHERE (locked_until IS NOT NULL AND locked_until <= ?)
            OR (locked_until IS NULL AND updated_at <= ?)`,
      )
      .run(now, windowCutoff).changes;
  }

  async createApiKey(input: CreateApiKeyInput): Promise<ApiKeyRecord> {
    this.connection
      .prepare(
        `INSERT INTO api_keys
          (id, name, secret_hash, scopes, created_at, updated_at, expires_at, revoked_at, last_used_at, owner_user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      )
      .run(
        input.id,
        input.name,
        input.secretHash,
        JSON.stringify(input.scopes),
        input.now,
        input.now,
        input.expiresAt,
        input.ownerUserId ?? null,
      );
    return {
      id: input.id,
      name: input.name,
      secretHash: input.secretHash,
      scopes: [...input.scopes],
      createdAt: input.now,
      updatedAt: input.now,
      expiresAt: input.expiresAt,
      revokedAt: null,
      lastUsedAt: null,
      ownerUserId: input.ownerUserId ?? null,
    };
  }

  async findApiKeyBySecretHash(secretHash: string): Promise<ApiKeyRecord | null> {
    const row = this.connection
      .prepare('SELECT * FROM api_keys WHERE secret_hash = ?')
      .get(secretHash) as ApiKeyRow | undefined;
    return row ? mapApiKey(row) : null;
  }

  async findApiKeyById(id: string): Promise<ApiKeyRecord | null> {
    const row = this.connection.prepare('SELECT * FROM api_keys WHERE id = ?').get(id) as
      | ApiKeyRow
      | undefined;
    return row ? mapApiKey(row) : null;
  }

  async listApiKeys(): Promise<ApiKeyRecord[]> {
    const rows = this.connection
      .prepare('SELECT * FROM api_keys ORDER BY created_at DESC, id ASC')
      .all() as ApiKeyRow[];
    return rows.map(mapApiKey);
  }

  async listApiKeysByOwner(ownerUserId: number): Promise<ApiKeyRecord[]> {
    const rows = this.connection
      .prepare('SELECT * FROM api_keys WHERE owner_user_id = ? ORDER BY created_at DESC, id ASC')
      .all(ownerUserId) as ApiKeyRow[];
    return rows.map(mapApiKey);
  }

  async revokeApiKey(id: string, revokedAt: string): Promise<boolean> {
    const result = this.connection
      .prepare(
        `UPDATE api_keys
         SET revoked_at = COALESCE(revoked_at, ?), updated_at = ?
         WHERE id = ?`,
      )
      .run(revokedAt, revokedAt, id);
    return result.changes > 0;
  }

  async rotateApiKeySecret(id: string, secretHash: string, updatedAt: string): Promise<boolean> {
    const result = this.connection
      .prepare(
        `UPDATE api_keys
         SET secret_hash = ?, updated_at = ?, last_used_at = NULL
         WHERE id = ? AND revoked_at IS NULL`,
      )
      .run(secretHash, updatedAt, id);
    return result.changes > 0;
  }

  async touchApiKeyLastUsed(id: string, lastUsedAt: string): Promise<boolean> {
    const result = this.connection
      .prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?')
      .run(lastUsedAt, id);
    return result.changes > 0;
  }

  async insertLookupHistory(record: NewLookupHistoryRecord): Promise<LookupHistoryRecord> {
    const result = this.connection
      .prepare(
        `INSERT INTO lookup_history
          (number_hash, number_masked, status, provider, confidence, principal_id, batch_id, request_id, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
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
      );
    return { id: Number(result.lastInsertRowid), ...record };
  }

  async listLookupHistory(
    query: LookupHistoryQuery,
  ): Promise<{ items: LookupHistoryRecord[]; total: number }> {
    const db = this.connection;
    const totalRow = db
      .prepare(
        'SELECT COUNT(*) AS total FROM lookup_history WHERE principal_id = ? AND expires_at > ?',
      )
      .get(query.principalId, query.now) as { total: number };
    const rows = db
      .prepare(
        `SELECT * FROM lookup_history
         WHERE principal_id = ? AND expires_at > ?
         ORDER BY created_at DESC, id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(query.principalId, query.now, query.limit, query.offset) as HistoryRow[];
    return { items: rows.map(mapHistory), total: totalRow.total };
  }

  async listLookupHistoryForPrincipals(
    query: AccountHistoryQuery,
  ): Promise<{ items: LookupHistoryRecord[]; total: number }> {
    if (query.principalIds.length === 0) {
      return { items: [], total: 0 };
    }
    const db = this.connection;
    const placeholders = query.principalIds.map(() => '?').join(', ');
    const clauses = [`principal_id IN (${placeholders})`, 'expires_at > ?'];
    const params: Array<string | number> = [...query.principalIds, query.now];
    if (query.status !== undefined) {
      clauses.push('status = ?');
      params.push(query.status);
    }
    const where = clauses.join(' AND ');
    const totalRow = db
      .prepare(`SELECT COUNT(*) AS total FROM lookup_history WHERE ${where}`)
      .get(...params) as { total: number };
    const rows = db
      .prepare(
        `SELECT * FROM lookup_history
         WHERE ${where}
         ORDER BY created_at DESC, id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, query.limit, query.offset) as HistoryRow[];
    return { items: rows.map(mapHistory), total: totalRow.total };
  }

  async purgeExpiredLookupHistory(now: string): Promise<number> {
    return this.connection.prepare('DELETE FROM lookup_history WHERE expires_at <= ?').run(now).changes;
  }

  async insertAuditEvent(record: NewAuditEventRecord): Promise<AuditEventRecord> {
    const detailJson = record.detail ? JSON.stringify(record.detail) : null;
    const result = this.connection
      .prepare(
        `INSERT INTO audit_events (event_type, principal_id, request_id, detail_json, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.eventType,
        record.principalId,
        record.requestId,
        detailJson,
        record.createdAt,
        record.expiresAt,
      );
    return { id: Number(result.lastInsertRowid), ...record };
  }

  async listAuditEvents(query: AuditEventQuery): Promise<{ items: AuditEventRecord[]; total: number }> {
    const db = this.connection;
    const clauses: string[] = ['expires_at > ?'];
    const params: Array<string | number> = [query.now];
    if (query.eventType !== undefined) {
      clauses.push('event_type = ?');
      params.push(query.eventType);
    }
    if (query.principalId !== undefined) {
      clauses.push('principal_id = ?');
      params.push(query.principalId);
    }
    if (query.since !== undefined) {
      clauses.push('created_at >= ?');
      params.push(query.since);
    }
    const where = clauses.join(' AND ');
    const totalRow = db
      .prepare(`SELECT COUNT(*) AS total FROM audit_events WHERE ${where}`)
      .get(...params) as { total: number };
    const rows = db
      .prepare(
        `SELECT * FROM audit_events
         WHERE ${where}
         ORDER BY created_at DESC, id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, query.limit, query.offset) as AuditRow[];
    return { items: rows.map(mapAudit), total: totalRow.total };
  }

  async purgeExpiredAuditEvents(now: string): Promise<number> {
    return this.connection.prepare('DELETE FROM audit_events WHERE expires_at <= ?').run(now).changes;
  }

  async consumeUsage(input: UsageConsumeInput): Promise<UsageConsumeResult> {
    if (!Number.isInteger(input.amount) || input.amount <= 0 || !Number.isInteger(input.limit) || input.limit < 0) {
      throw new Error('Invalid usage consumption parameters.');
    }
    const db = this.connection;
    const transaction = db.transaction((params: UsageConsumeInput): UsageConsumeResult => {
      const existing = db
        .prepare('SELECT used FROM usage_counters WHERE principal_id = ? AND day = ?')
        .get(params.principalId, params.day) as { used: number } | undefined;
      const used = existing?.used ?? 0;
      if (used + params.amount > params.limit) {
        return { allowed: false, used, limit: params.limit };
      }
      db.prepare(
        `INSERT INTO usage_counters (principal_id, day, used)
         VALUES (?, ?, ?)
         ON CONFLICT(principal_id, day) DO UPDATE SET used = usage_counters.used + excluded.used`,
      ).run(params.principalId, params.day, params.amount);
      return { allowed: true, used: used + params.amount, limit: params.limit };
    });
    return transaction(input);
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
    const db = this.connection;
    const windowReset = Math.floor(input.nowMs / input.windowMs) * input.windowMs + input.windowMs;
    const transaction = db.transaction((params: RateLimitConsumeInput): RateLimitConsumeResult => {
      const existing = db
        .prepare('SELECT count, reset_at FROM rate_limit_buckets WHERE bucket_key = ?')
        .get(params.bucketKey) as { count: number; reset_at: number } | undefined;
      let count = 0;
      let resetAt = windowReset;
      if (existing && existing.reset_at > params.nowMs && existing.reset_at === windowReset) {
        count = existing.count;
        resetAt = existing.reset_at;
      }
      const allowed = count + params.cost <= params.max;
      if (allowed) {
        count += params.cost;
      }
      db.prepare(
        `INSERT INTO rate_limit_buckets (bucket_key, count, reset_at)
         VALUES (?, ?, ?)
         ON CONFLICT(bucket_key) DO UPDATE SET
           count = excluded.count,
           reset_at = excluded.reset_at`,
      ).run(params.bucketKey, count, resetAt);
      return {
        allowed,
        limit: params.max,
        remaining: Math.max(0, params.max - count),
        resetAt,
        used: count,
      };
    });
    // IMMEDIATE acquires the SQLite write lock up front, so concurrent
    // connections/processes sharing one database serialize their increments
    // (waiting up to busy_timeout) instead of failing with SQLITE_BUSY during
    // a read-to-write transaction upgrade.
    return transaction.immediate(input);
  }

  async purgeExpiredRateLimitBuckets(nowMs: number): Promise<number> {
    return this.connection.prepare('DELETE FROM rate_limit_buckets WHERE reset_at <= ?').run(nowMs).changes;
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
    const db = this.connection;
    const month = input.month;
    const accountId = input.accountId;
    const monthlyLimit = input.monthlyLimit;
    const transaction = db.transaction((params: CombinedQuotaConsumeInput): CombinedQuotaConsumeResult => {
      const dailyRow = db
        .prepare('SELECT used FROM usage_counters WHERE principal_id = ? AND day = ?')
        .get(params.principalId, params.day) as { used: number } | undefined;
      let dailyUsed = dailyRow?.used ?? 0;
      let monthlyUsed: number | null = null;
      if (monthlyRequested) {
        const monthlyRow = db
          .prepare('SELECT used FROM monthly_usage WHERE account_id = ? AND month = ?')
          .get(accountId as string, month as string) as { used: number } | undefined;
        monthlyUsed = monthlyRow?.used ?? 0;
      }
      let deniedBy: CombinedQuotaConsumeResult['deniedBy'] = 'none';
      if (dailyUsed + params.amount > params.dailyLimit) {
        deniedBy = 'daily';
      } else if (monthlyUsed !== null && monthlyUsed + params.amount > (monthlyLimit as number)) {
        deniedBy = 'monthly';
      }
      if (deniedBy === 'none') {
        db.prepare(
          `INSERT INTO usage_counters (principal_id, day, used)
           VALUES (?, ?, ?)
           ON CONFLICT(principal_id, day) DO UPDATE SET used = usage_counters.used + excluded.used`,
        ).run(params.principalId, params.day, params.amount);
        dailyUsed += params.amount;
        if (monthlyUsed !== null) {
          db.prepare(
            `INSERT INTO monthly_usage (account_id, month, used)
             VALUES (?, ?, ?)
             ON CONFLICT(account_id, month) DO UPDATE SET used = monthly_usage.used + excluded.used`,
          ).run(accountId as string, month as string, params.amount);
          monthlyUsed += params.amount;
        }
      }
      return {
        allowed: deniedBy === 'none',
        deniedBy,
        dailyUsed,
        dailyLimit: params.dailyLimit,
        monthlyUsed,
        monthlyLimit: monthlyRequested ? (monthlyLimit as number) : null,
      };
    });
    return transaction.immediate(input);
  }

  async getUsageSnapshot(input: {
    principalId: string;
    day: string;
    accountId?: string;
    month?: string;
  }): Promise<UsageCounterSnapshot> {
    const db = this.connection;
    const dailyRow = db
      .prepare('SELECT used FROM usage_counters WHERE principal_id = ? AND day = ?')
      .get(input.principalId, input.day) as { used: number } | undefined;
    let monthlyUsed: number | null = null;
    if (input.accountId && input.month) {
      const monthlyRow = db
        .prepare('SELECT used FROM monthly_usage WHERE account_id = ? AND month = ?')
        .get(input.accountId, input.month) as { used: number } | undefined;
      monthlyUsed = monthlyRow?.used ?? 0;
    }
    return { dailyUsed: dailyRow?.used ?? 0, monthlyUsed };
  }

  async sumDailyUsage(principalIds: readonly string[], day: string): Promise<number> {
    if (principalIds.length === 0) {
      return 0;
    }
    const placeholders = principalIds.map(() => '?').join(', ');
    const row = this.connection
      .prepare(
        `SELECT COALESCE(SUM(used), 0) AS total FROM usage_counters WHERE day = ? AND principal_id IN (${placeholders})`,
      )
      .get(day, ...principalIds) as { total: number | null } | undefined;
    return Number(row?.total ?? 0);
  }

  async listDailyUsage(
    principalIds: readonly string[],
    fromDay: string,
    toDay: string,
  ): Promise<DailyUsagePoint[]> {
    if (principalIds.length === 0) {
      return [];
    }
    const placeholders = principalIds.map(() => '?').join(', ');
    const rows = this.connection
      .prepare(
        `SELECT day, COALESCE(SUM(used), 0) AS total
         FROM usage_counters
         WHERE principal_id IN (${placeholders}) AND day >= ? AND day <= ?
         GROUP BY day
         ORDER BY day ASC`,
      )
      .all(...principalIds, fromDay, toDay) as Array<{ day: string; total: number | null }>;
    return rows.map((row) => ({ day: row.day, used: Number(row.total ?? 0) }));
  }

  async getSubscription(userId: number): Promise<SubscriptionRecord | null> {
    const row = this.connection
      .prepare('SELECT * FROM subscriptions WHERE user_id = ?')
      .get(userId) as SubscriptionRow | undefined;
    return row ? mapSubscription(row) : null;
  }

  async findSubscriptionByBillingId(
    provider: string,
    billingSubscriptionId: string,
  ): Promise<SubscriptionRecord | null> {
    const row = this.connection
      .prepare(
        `SELECT * FROM subscriptions
         WHERE billing_provider = ? AND billing_subscription_id = ?
         LIMIT 1`,
      )
      .get(provider, billingSubscriptionId) as SubscriptionRow | undefined;
    return row ? mapSubscription(row) : null;
  }

  async findSubscriptionByBillingCustomerId(
    provider: string,
    billingCustomerId: string,
  ): Promise<SubscriptionRecord | null> {
    const row = this.connection
      .prepare(
        `SELECT * FROM subscriptions
         WHERE billing_provider = ? AND billing_customer_id = ?
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(provider, billingCustomerId) as SubscriptionRow | undefined;
    return row ? mapSubscription(row) : null;
  }

  async upsertSubscription(input: UpsertSubscriptionInput): Promise<SubscriptionRecord> {
    return this.writeSubscription(this.connection, input);
  }

  async applyBillingEvent(input: ApplyBillingEventInput): Promise<boolean> {
    const db = this.connection;
    const transaction = db.transaction((params: ApplyBillingEventInput): boolean => {
      const inserted = db
        .prepare(
          `INSERT INTO billing_events (event_id, provider, event_type, account_id, received_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(event_id) DO NOTHING`,
        )
        .run(
          params.event.eventId,
          params.event.provider,
          params.event.eventType,
          params.event.accountId,
          params.event.receivedAt,
        );
      if (inserted.changes === 0) {
        return false;
      }
      if (params.subscription) {
        this.writeSubscription(db, params.subscription);
      }
      return true;
    });
    return transaction.immediate(input);
  }

  async deleteUserAccount(userId: number): Promise<AccountDeletionCounts> {
    const db = this.connection;
    const transaction = db.transaction((id: number): AccountDeletionCounts => {
      const user = db.prepare('SELECT id, identifier_hash FROM users WHERE id = ?').get(id) as
        | { id: number; identifier_hash: string }
        | undefined;
      if (!user) {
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
      const keyRows = db
        .prepare('SELECT id FROM api_keys WHERE owner_user_id = ?')
        .all(id) as Array<{ id: string }>;
      const principals = [`user:${id}`, ...keyRows.map((key) => `apiKey:${key.id}`)];
      const placeholders = principals.map(() => '?').join(', ');
      const accountId = `user:${id}`;
      db.prepare('DELETE FROM mfa_recovery_codes WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM mfa_challenges WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM mfa_credentials WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM login_lockouts WHERE identifier_hash = ?').run(user.identifier_hash);
      const sessions = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id).changes;
      const apiKeys = db.prepare('DELETE FROM api_keys WHERE owner_user_id = ?').run(id).changes;
      const subscriptions = db.prepare('DELETE FROM subscriptions WHERE user_id = ?').run(id).changes;
      const monthlyUsage = db
        .prepare('DELETE FROM monthly_usage WHERE account_id = ?')
        .run(accountId).changes;
      const dailyUsage = db
        .prepare(`DELETE FROM usage_counters WHERE principal_id IN (${placeholders})`)
        .run(...principals).changes;
      const lookupHistory = db
        .prepare(`DELETE FROM lookup_history WHERE principal_id IN (${placeholders})`)
        .run(...principals).changes;
      const auditEvents = db
        .prepare(`DELETE FROM audit_events WHERE principal_id IN (${placeholders})`)
        .run(...principals).changes;
      const billingEvents = db
        .prepare('DELETE FROM billing_events WHERE account_id = ?')
        .run(accountId).changes;
      const accountTokens = db
        .prepare('DELETE FROM account_tokens WHERE user_id = ?')
        .run(id).changes;
      const users = db.prepare('DELETE FROM users WHERE id = ?').run(id).changes;
      return {
        users,
        sessions,
        apiKeys,
        subscriptions,
        monthlyUsage,
        dailyUsage,
        lookupHistory,
        auditEvents,
        billingEvents,
        accountTokens,
      };
    });
    return transaction.immediate(userId);
  }

  private writeSubscription(db: Database.Database, input: UpsertSubscriptionInput): SubscriptionRecord {
    db.prepare(
      `INSERT INTO subscriptions
        (user_id, plan_id, status, billing_provider, billing_customer_id, billing_subscription_id,
         current_period_start, current_period_end, cancel_at_period_end, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         plan_id = excluded.plan_id,
         status = excluded.status,
         billing_provider = excluded.billing_provider,
         billing_customer_id = excluded.billing_customer_id,
         billing_subscription_id = excluded.billing_subscription_id,
         current_period_start = excluded.current_period_start,
         current_period_end = excluded.current_period_end,
         cancel_at_period_end = excluded.cancel_at_period_end,
         updated_at = excluded.updated_at`,
    ).run(
      input.userId,
      input.planId,
      input.status,
      input.billingProvider,
      input.billingCustomerId,
      input.billingSubscriptionId,
      input.currentPeriodStart,
      input.currentPeriodEnd,
      input.cancelAtPeriodEnd ? 1 : 0,
      input.now,
      input.now,
    );
    const row = db
      .prepare('SELECT * FROM subscriptions WHERE user_id = ?')
      .get(input.userId) as SubscriptionRow | undefined;
    if (!row) {
      throw new Error('Failed to persist subscription record.');
    }
    return mapSubscription(row);
  }

  private get connection(): Database.Database {
    if (!this.database) {
      throw new ConfigurationError('SQLite storage has not been initialized. Call init() first.');
    }
    return this.database;
  }

  private runMigrations(database: Database.Database): void {
    database.exec(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)',
    );
    const appliedRows = database.prepare('SELECT version FROM schema_migrations').all() as Array<{
      version: number;
    }>;
    const applied = new Set(appliedRows.map((row) => row.version));
    const migrate = database.transaction(() => {
      for (const migration of MIGRATIONS) {
        if (applied.has(migration.version)) {
          continue;
        }
        database.exec(migration.sqlite);
        database
          .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
          .run(migration.version, new Date().toISOString());
      }
    });
    migrate();
  }
}
