import type { Scope, UserRole } from '../types/auth';
import type { PlanId, SubscriptionRecord, SubscriptionStatus, UpsertSubscriptionInput, BillingEventRecordInput } from '../types/billing';

export interface UserRecord {
  id: number;
  identifierHash: string;
  identifierMasked: string;
  role: UserRole;
  createdAt: string;
  lastLoginAt: string | null;
  /** scrypt-derived password hash for SaaS accounts. Null for OTP-only users. */
  passwordHash?: string | null;
  /** Set only after an authorized email verification challenge succeeds. */
  emailVerifiedAt?: string | null;
}

export interface SessionRecord {
  tokenHash: string;
  userId: number;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  /**
   * Last successful authentication time. Omitted for freshly-created sessions
   * that have not been used yet (the createdAt value then acts as baseline).
   */
  lastSeenAt?: string | null;
  /** Truncated, control-character-stripped User-Agent captured at login. */
  userAgent?: string | null;
  /** Keyed hash of the client IP address at login (raw IPs are never stored). */
  ipHash?: string | null;
}

/** Stored MFA (TOTP) enrollment for a single user. Secret material is encrypted at rest. */
export interface MfaCredentialRecord {
  userId: number;
  secretCiphertext: string;
  enabledAt: string | null;
  lastUsedStep: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface MfaChallengeRecord {
  tokenHash: string;
  userId: number;
  createdAt: string;
  expiresAt: string;
  consumedAt: string | null;
  attempts: number;
}

export interface CreateMfaChallengeInput {
  tokenHash: string;
  userId: number;
  createdAt: string;
  expiresAt: string;
}

/** Failed-login counter and lockout window keyed by keyed-hashed identifier. */
export interface LoginLockoutRecord {
  identifierHash: string;
  failedAttempts: number;
  windowStartedAt: string;
  lockedUntil: string | null;
  updatedAt: string;
}

export interface RegisterLoginFailureInput {
  identifierHash: string;
  /** Current time ISO string. */
  now: string;
  /** Failed attempts older than this window are discarded. */
  windowMs: number;
  /** How long the identifier stays locked once the threshold is reached. */
  lockoutMs: number;
  maxFailedAttempts: number;
}

export interface DailyUsagePoint {
  /** UTC day in YYYY-MM-DD format. */
  day: string;
  used: number;
}

export interface AccountHistoryQuery {
  principalIds: readonly string[];
  limit: number;
  offset: number;
  now: string;
  status?: LookupHistoryStatus;
}

/** Durable API-key record. Only a keyed hash of the secret is ever stored. */
export interface ApiKeyRecord {
  id: string;
  name: string;
  secretHash: string;
  scopes: Scope[];
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  /** Null for legacy/admin-created keys; set for keys owned by a SaaS account. */
  ownerUserId: number | null;
}

export interface CreateApiKeyInput {
  id: string;
  name: string;
  secretHash: string;
  scopes: Scope[];
  now: string;
  expiresAt: string | null;
  ownerUserId?: number | null;
}

/** Input for an atomic shared fixed-window rate-limit increment. */
export interface RateLimitConsumeInput {
  bucketKey: string;
  windowMs: number;
  max: number;
  cost: number;
  /** Epoch milliseconds from the caller's clock. */
  nowMs: number;
}

export interface RateLimitConsumeResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Epoch milliseconds when the current window resets. */
  resetAt: number;
  used: number;
}

export type LookupHistoryStatus = 'found' | 'not_found' | 'error';

export interface LookupHistoryRecord {
  id: number;
  numberHash: string;
  numberMasked: string;
  status: LookupHistoryStatus;
  provider: string;
  confidence: number | null;
  principalId: string;
  batchId: string | null;
  requestId: string | null;
  createdAt: string;
  expiresAt: string;
}

export type NewLookupHistoryRecord = Omit<LookupHistoryRecord, 'id'>;

export interface LookupHistoryQuery {
  principalId: string;
  limit: number;
  offset: number;
  now: string;
}

export interface AuditEventRecord {
  id: number;
  eventType: string;
  principalId: string | null;
  requestId: string | null;
  detail: Record<string, unknown> | null;
  createdAt: string;
  expiresAt: string;
}

export type NewAuditEventRecord = Omit<AuditEventRecord, 'id'>;

export interface AuditEventQuery {
  limit: number;
  offset: number;
  now: string;
  eventType?: string;
  principalId?: string;
  since?: string;
}

export interface UsageConsumeInput {
  principalId: string;
  /** UTC day in YYYY-MM-DD format. */
  day: string;
  amount: number;
  limit: number;
}

export interface UsageConsumeResult {
  allowed: boolean;
  used: number;
  limit: number;
}

/** Atomic daily + monthly quota consumption. Either both buckets change or neither. */
export interface CombinedQuotaConsumeInput {
  principalId: string;
  day: string;
  dailyLimit: number;
  month?: string;
  accountId?: string;
  monthlyLimit?: number;
  amount: number;
}

export interface CombinedQuotaConsumeResult {
  allowed: boolean;
  deniedBy: 'none' | 'daily' | 'monthly';
  dailyUsed: number;
  dailyLimit: number;
  monthlyUsed: number | null;
  monthlyLimit: number | null;
}

export interface UsageCounterSnapshot {
  dailyUsed: number;
  monthlyUsed: number | null;
}

export interface CreateUserInput {
  identifierHash: string;
  identifierMasked: string;
  role: UserRole;
  now: string;
}

export interface CreateSessionInput {
  tokenHash: string;
  userId: number;
  createdAt: string;
  expiresAt: string;
  userAgent?: string | null;
  ipHash?: string | null;
}

export type AccountTokenPurpose = 'email_verification' | 'password_reset';

/** Hashed, single-use, expiring token for email verification or password reset. */
export interface AccountTokenRecord {
  tokenHash: string;
  userId: number;
  purpose: AccountTokenPurpose;
  createdAt: string;
  expiresAt: string;
  consumedAt: string | null;
}

export interface CreateAccountTokenInput {
  tokenHash: string;
  userId: number;
  purpose: AccountTokenPurpose;
  createdAt: string;
  expiresAt: string;
}

export interface AccountDeletionCounts {
  users: number;
  sessions: number;
  apiKeys: number;
  subscriptions: number;
  monthlyUsage: number;
  dailyUsage: number;
  lookupHistory: number;
  auditEvents: number;
  billingEvents: number;
  accountTokens: number;
}

export interface ApplyBillingEventInput {
  event: BillingEventRecordInput;
  /** Applied in the same transaction as the idempotency insert when supplied. */
  subscription?: UpsertSubscriptionInput;
}

export type { PlanId, SubscriptionRecord, SubscriptionStatus, UpsertSubscriptionInput };

/**
 * Storage abstraction with complete SQLite and PostgreSQL implementations.
 * Phone numbers and caller identities are never stored here; lookup history
 * contains only a keyed hash, a masked label, and minimal metadata.
 */
export interface Storage {
  init(): Promise<void>;
  close(): Promise<void>;
  healthCheck(): Promise<void>;

  upsertUserByIdentifier(input: CreateUserInput): Promise<UserRecord>;
  getUserById(id: number): Promise<UserRecord | null>;
  findUserByIdentifierHash(identifierHash: string): Promise<UserRecord | null>;
  /** Creates a SaaS account (email + password hash) if the identifier is unused. */
  createAccountUser(input: {
    identifierHash: string;
    identifierMasked: string;
    passwordHash: string;
    role: UserRole;
    now: string;
  }): Promise<UserRecord>;
  setUserPassword(userId: number, passwordHash: string, now: string): Promise<boolean>;
  markEmailVerified(userId: number, verifiedAt: string): Promise<boolean>;
  recordUserLogin(userId: number, now: string): Promise<boolean>;

  createAccountToken(input: CreateAccountTokenInput): Promise<void>;
  findAccountToken(tokenHash: string): Promise<AccountTokenRecord | null>;
  /** Atomically consumes a valid, unexpired token. Returns null if unusable. */
  consumeAccountToken(
    tokenHash: string,
    purpose: AccountTokenPurpose,
    now: string,
  ): Promise<AccountTokenRecord | null>;
  /** Invalidates every unconsumed token of a purpose for a user. */
  invalidateAccountTokens(userId: number, purpose: AccountTokenPurpose, now: string): Promise<number>;
  purgeExpiredAccountTokens(now: string): Promise<number>;

  createSession(input: CreateSessionInput): Promise<void>;
  findSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null>;
  listUserSessions(userId: number): Promise<SessionRecord[]>;
  revokeSession(tokenHash: string, revokedAt: string): Promise<boolean>;
  /** Updates last_seen_at for an active, unexpired session. */
  touchSession(tokenHash: string, lastSeenAt: string): Promise<boolean>;
  /** Revokes every active session for a user, optionally excluding one token hash. */
  revokeAllUserSessions(userId: number, revokedAt: string, exceptTokenHash?: string | null): Promise<number>;
  purgeExpiredSessions(now: string): Promise<number>;

  // ---- MFA (TOTP) credentials, recovery codes, and login challenges ----
  getMfaCredential(userId: number): Promise<MfaCredentialRecord | null>;
  /** Creates or replaces an unenabled MFA enrollment secret. */
  saveMfaSetup(userId: number, secretCiphertext: string, now: string): Promise<void>;
  /** Marks a pending enrollment as enabled. Returns false if none is pending. */
  enableMfa(userId: number, step: number, now: string): Promise<boolean>;
  /** Atomically records a used TOTP time step; false means the step was already used. */
  advanceMfaLastUsedStep(userId: number, step: number, now: string): Promise<boolean>;
  /** Removes the MFA credential and all recovery codes for a user. */
  disableMfa(userId: number): Promise<boolean>;
  replaceMfaRecoveryCodes(userId: number, codeHashes: readonly string[], now: string): Promise<void>;
  /** Atomically consumes an unused recovery code; false if unknown or already used. */
  consumeMfaRecoveryCode(userId: number, codeHash: string, now: string): Promise<boolean>;
  countUnusedMfaRecoveryCodes(userId: number): Promise<number>;

  createMfaChallenge(input: CreateMfaChallengeInput): Promise<void>;
  findMfaChallenge(tokenHash: string): Promise<MfaChallengeRecord | null>;
  /** Increments the failed-attempt counter and consumes the challenge at the limit. */
  recordMfaChallengeFailure(tokenHash: string, now: string, maxAttempts: number): Promise<MfaChallengeRecord | null>;
  /** Atomically consumes an unexpired, unused challenge. */
  consumeMfaChallenge(tokenHash: string, now: string): Promise<MfaChallengeRecord | null>;
  purgeExpiredMfaChallenges(now: string): Promise<number>;

  // ---- Failed-login lockout tracking ----
  getLoginLockout(identifierHash: string): Promise<LoginLockoutRecord | null>;
  /** Atomically records a failed login and locks the identifier at the threshold. */
  registerLoginFailure(input: RegisterLoginFailureInput): Promise<LoginLockoutRecord>;
  clearLoginFailures(identifierHash: string): Promise<void>;
  /** Deletes lockout rows whose lock expired and whose counting window has elapsed. */
  purgeExpiredLoginLockouts(now: string, windowCutoff: string): Promise<number>;

  createApiKey(input: CreateApiKeyInput): Promise<ApiKeyRecord>;
  findApiKeyBySecretHash(secretHash: string): Promise<ApiKeyRecord | null>;
  findApiKeyById(id: string): Promise<ApiKeyRecord | null>;
  listApiKeys(): Promise<ApiKeyRecord[]>;
  listApiKeysByOwner(ownerUserId: number): Promise<ApiKeyRecord[]>;
  revokeApiKey(id: string, revokedAt: string): Promise<boolean>;
  rotateApiKeySecret(id: string, secretHash: string, updatedAt: string): Promise<boolean>;
  touchApiKeyLastUsed(id: string, lastUsedAt: string): Promise<boolean>;

  insertLookupHistory(record: NewLookupHistoryRecord): Promise<LookupHistoryRecord>;
  listLookupHistory(query: LookupHistoryQuery): Promise<{ items: LookupHistoryRecord[]; total: number }>;
  /** Owner-scoped request history across an account and every API key it owns. */
  listLookupHistoryForPrincipals(
    query: AccountHistoryQuery,
  ): Promise<{ items: LookupHistoryRecord[]; total: number }>;
  purgeExpiredLookupHistory(now: string): Promise<number>;

  insertAuditEvent(record: NewAuditEventRecord): Promise<AuditEventRecord>;
  listAuditEvents(query: AuditEventQuery): Promise<{ items: AuditEventRecord[]; total: number }>;
  purgeExpiredAuditEvents(now: string): Promise<number>;

  consumeUsage(input: UsageConsumeInput): Promise<UsageConsumeResult>;
  consumeQuota(input: CombinedQuotaConsumeInput): Promise<CombinedQuotaConsumeResult>;
  getUsageSnapshot(input: {
    principalId: string;
    day: string;
    accountId?: string;
    month?: string;
  }): Promise<UsageCounterSnapshot>;
  /**
   * Sums daily lookup usage across several credentials (for example an
   * account's session principal and every API key it owns). Used by the usage
   * dashboard; per-credential daily quotas remain independent.
   */
  sumDailyUsage(principalIds: readonly string[], day: string): Promise<number>;
  /** Aggregated daily usage points (ascending day) across several credentials. */
  listDailyUsage(
    principalIds: readonly string[],
    fromDay: string,
    toDay: string,
  ): Promise<DailyUsagePoint[]>;

  /** Atomically consumes from a fixed-window bucket shared by all instances. */
  consumeRateLimit(input: RateLimitConsumeInput): Promise<RateLimitConsumeResult>;
  purgeExpiredRateLimitBuckets(nowMs: number): Promise<number>;

  getSubscription(userId: number): Promise<SubscriptionRecord | null>;
  findSubscriptionByBillingId(provider: string, billingSubscriptionId: string): Promise<SubscriptionRecord | null>;
  findSubscriptionByBillingCustomerId(
    provider: string,
    billingCustomerId: string,
  ): Promise<SubscriptionRecord | null>;
  upsertSubscription(input: UpsertSubscriptionInput): Promise<SubscriptionRecord>;
  /**
   * Records a billing event and optionally applies its subscription change in
   * one transaction. Returns false when the event ID was already processed.
   */
  applyBillingEvent(input: ApplyBillingEventInput): Promise<boolean>;

  /** Deletes a SaaS account and all account-owned rows atomically. */
  deleteUserAccount(userId: number): Promise<AccountDeletionCounts>;
}
