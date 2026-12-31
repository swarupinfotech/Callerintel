import { randomBytes } from 'node:crypto';
import { systemClock, type Clock } from '../utils/clock';
import { ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { generateOpaqueToken, type HashingService } from '../utils/hashing';
import { SCOPES, type ApiKeyMetadata, type CreatedApiKey, type Principal, type Scope } from '../types/auth';
import type { ApiKeyRecord, Storage } from '../database/storage.interface';
import type { AuditService } from '../services/audit.service';

const API_KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_PRESENTED_SECRET_LENGTH = 512;

export interface ApiKeyServiceOptions {
  storage: Storage;
  hasher: HashingService;
  clock?: Clock;
  auditService?: AuditService;
  /** IDs configured through CALLERINTEL_API_KEYS; cannot be reused in the database. */
  reservedIds?: readonly string[];
  /** Active-key allowance for an account-owned key (derived from the plan). */
  maxActiveKeysForUser?: (userId: number) => Promise<number>;
}

export interface ApiKeyAuditContext {
  /** Authenticated principal performing the action, recorded in audit events. */
  actorId?: string | null;
  /** Request ID for correlating the audit event with access logs. */
  requestId?: string | null;
}

export interface CreateApiKeyOptions extends ApiKeyAuditContext {
  id?: string;
  name?: string;
  scopes?: readonly Scope[];
  /** ISO-8601 expiry timestamp. Must be in the future. */
  expiresAt?: string | null;
  /** Set for keys created by a SaaS account; null/undefined creates a legacy/admin key. */
  ownerUserId?: number | null;
}

function validateScopes(scopes: readonly Scope[] | undefined): Scope[] {
  if (scopes !== undefined && scopes.length === 0) {
    throw new ValidationError('At least one scope is required.', [
      { path: 'scopes', message: `Allowed scopes: ${SCOPES.join(', ')}.` },
    ]);
  }
  const requested = scopes ? [...new Set(scopes)] : ['search', 'bulk', 'history'];
  const invalid = requested.filter((scope) => !(SCOPES as readonly string[]).includes(scope));
  if (invalid.length > 0) {
    throw new ValidationError('One or more scopes are invalid.', [
      { path: 'scopes', message: `Allowed scopes: ${SCOPES.join(', ')}.` },
    ]);
  }
  return requested as Scope[];
}

function defaultKeyId(): string {
  return `key_${randomBytes(6).toString('hex')}`;
}

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return code === 'SQLITE_CONSTRAINT_UNIQUE' || code === '23505' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY';
}

function toMetadata(record: ApiKeyRecord): ApiKeyMetadata {
  return {
    id: record.id,
    name: record.name,
    scopes: [...record.scopes],
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    revokedAt: record.revokedAt,
    lastUsedAt: record.lastUsedAt,
  };
}

/**
 * Manages durable API keys. Secrets are generated with 256 bits of randomness
 * and only their keyed hashes are stored. A raw secret is returned exactly
 * once, at creation or rotation, and is never logged or persisted in plaintext.
 */
export class ApiKeyService {
  private readonly storage: Storage;
  private readonly hasher: HashingService;
  private readonly clock: Clock;
  private readonly auditService: AuditService | undefined;
  private readonly reservedIds: Set<string>;
  private readonly maxActiveKeysForUser: ((userId: number) => Promise<number>) | undefined;
  private readonly ownerLocks = new Map<number, Promise<void>>();

  constructor(options: ApiKeyServiceOptions) {
    this.storage = options.storage;
    this.hasher = options.hasher;
    this.clock = options.clock ?? systemClock;
    this.auditService = options.auditService;
    this.reservedIds = new Set(options.reservedIds ?? []);
    this.maxActiveKeysForUser = options.maxActiveKeysForUser;
  }

  /** Serializes owner-scoped mutations within this process so key-count checks are not racy. */
  private async withOwnerLock<T>(ownerUserId: number, fn: () => Promise<T>): Promise<T> {
    const previous = this.ownerLocks.get(ownerUserId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.ownerLocks.set(ownerUserId, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.ownerLocks.get(ownerUserId) === chained) {
        this.ownerLocks.delete(ownerUserId);
      }
    }
  }

  private async createInternal(options: CreateApiKeyOptions): Promise<CreatedApiKey> {
    const id = (options.id ?? '').trim() || defaultKeyId();
    if (!API_KEY_ID_PATTERN.test(id)) {
      throw new ValidationError('API key id must match [A-Za-z0-9_-]{1,64}.', [
        { path: 'id', message: 'Use 1-64 characters from letters, digits, underscore, or hyphen.' },
      ]);
    }
    if (this.reservedIds.has(id)) {
      throw new ConflictError(`API key id "${id}" is already configured in CALLERINTEL_API_KEYS.`, 'API_KEY_EXISTS');
    }
    const name = (options.name ?? id).trim();
    if (name.length === 0 || name.length > 100) {
      throw new ValidationError('API key name must contain 1-100 characters.', [
        { path: 'name', message: 'Provide a short human-readable name.' },
      ]);
    }
    const scopes = validateScopes(options.scopes);
    const now = this.clock();
    const ownerUserId = options.ownerUserId ?? null;
    const owningUserId = typeof ownerUserId === 'number' && Number.isSafeInteger(ownerUserId) && ownerUserId > 0
      ? ownerUserId
      : null;
    if (owningUserId !== null) {
      if (scopes.includes('admin')) {
        throw new ValidationError('Account-owned API keys cannot be granted the admin scope.', [
          { path: 'scopes', message: 'The admin scope is reserved for deployment administrators.' },
        ]);
      }
      // Count active (unrevoked, unexpired) keys against the account's plan.
      const existingKeys = await this.storage.listApiKeysByOwner(owningUserId);
      const nowMs = now.getTime();
      const activeCount = existingKeys.filter((key) => {
        if (key.revokedAt !== null) {
          return false;
        }
        if (key.expiresAt !== null) {
          const expiresAtMs = Date.parse(key.expiresAt);
          if (Number.isNaN(expiresAtMs) || expiresAtMs <= nowMs) {
            return false;
          }
        }
        return true;
      }).length;
      const limit = this.maxActiveKeysForUser ? await this.maxActiveKeysForUser(owningUserId) : Number.MAX_SAFE_INTEGER;
      if (activeCount >= limit) {
        throw new ConflictError(
          `Active API key limit (${limit}) reached for your plan. Revoke an existing key or upgrade your plan.`,
          'API_KEY_LIMIT_REACHED',
        );
      }
    }
    let expiresAt: string | null = null;
    if (options.expiresAt !== undefined && options.expiresAt !== null && options.expiresAt !== '') {
      const parsed = Date.parse(options.expiresAt);
      if (Number.isNaN(parsed)) {
        throw new ValidationError('expiresAt must be a valid ISO-8601 timestamp.', [
          { path: 'expiresAt', message: 'Use an ISO-8601 timestamp with a timezone.' },
        ]);
      }
      if (parsed <= now.getTime()) {
        throw new ValidationError('expiresAt must be in the future.', [
          { path: 'expiresAt', message: 'The expiry must be later than the current time.' },
        ]);
      }
      expiresAt = new Date(parsed).toISOString();
    }

    const existing = await this.storage.findApiKeyById(id);
    if (existing) {
      throw new ConflictError(`API key "${id}" already exists.`, 'API_KEY_EXISTS');
    }

    const secret = generateOpaqueToken('cik_', 32);
    let record: ApiKeyRecord;
    try {
      record = await this.storage.createApiKey({
        id,
        name,
        secretHash: this.hasher.hash(secret),
        scopes,
        now: now.toISOString(),
        expiresAt,
        ownerUserId: owningUserId,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError(`API key "${id}" already exists.`, 'API_KEY_EXISTS');
      }
      throw error;
    }
    await this.auditService?.record(
      'apikey.created',
      options.actorId ?? null,
      options.requestId ?? null,
      {
        keyId: record.id,
        scopes: record.scopes,
        expiresAt: record.expiresAt,
        ...(owningUserId !== null ? { ownerUserId: owningUserId } : {}),
      },
    );
    return { ...toMetadata(record), secret };
  }

  async create(options: CreateApiKeyOptions = {}): Promise<CreatedApiKey> {
    const ownerUserId = options.ownerUserId;
    if (typeof ownerUserId === 'number' && Number.isSafeInteger(ownerUserId) && ownerUserId > 0) {
      return this.withOwnerLock(ownerUserId, () => this.createInternal(options));
    }
    return this.createInternal(options);
  }

  async list(): Promise<ApiKeyMetadata[]> {
    const records = await this.storage.listApiKeys();
    return records.map(toMetadata);
  }

  async listForUser(userId: number): Promise<ApiKeyMetadata[]> {
    const records = await this.storage.listApiKeysByOwner(userId);
    return records.map(toMetadata);
  }

  private async ownedRecord(userId: number, id: string): Promise<ApiKeyRecord> {
    const existing = await this.storage.findApiKeyById(id);
    if (!existing || existing.ownerUserId !== userId) {
      throw new NotFoundError(`API key "${id}" was not found.`);
    }
    return existing;
  }

  async getForUser(userId: number, id: string): Promise<ApiKeyMetadata> {
    return toMetadata(await this.ownedRecord(userId, id));
  }

  async revokeForUser(userId: number, id: string, context: ApiKeyAuditContext = {}): Promise<ApiKeyMetadata> {
    await this.ownedRecord(userId, id);
    return this.revoke(id, { ...context, actorId: context.actorId ?? `user:${userId}` });
  }

  async rotateForUser(userId: number, id: string, context: ApiKeyAuditContext = {}): Promise<CreatedApiKey> {
    await this.ownedRecord(userId, id);
    return this.rotate(id, { ...context, actorId: context.actorId ?? `user:${userId}` });
  }

  async get(id: string): Promise<ApiKeyMetadata | null> {
    const record = await this.storage.findApiKeyById(id);
    return record ? toMetadata(record) : null;
  }

  async revoke(id: string, context: ApiKeyAuditContext = {}): Promise<ApiKeyMetadata> {
    const existing = await this.storage.findApiKeyById(id);
    if (!existing) {
      throw new NotFoundError(`API key "${id}" was not found.`);
    }
    if (existing.revokedAt !== null) {
      return toMetadata(existing);
    }
    const revokedAt = this.clock().toISOString();
    await this.storage.revokeApiKey(id, revokedAt);
    const updated = await this.storage.findApiKeyById(id);
    const metadata = toMetadata(updated ?? { ...existing, revokedAt, updatedAt: revokedAt });
    await this.auditService?.record(
      'apikey.revoked',
      context.actorId ?? null,
      context.requestId ?? null,
      { keyId: id },
    );
    return metadata;
  }

  async rotate(id: string, context: ApiKeyAuditContext = {}): Promise<CreatedApiKey> {
    const existing = await this.storage.findApiKeyById(id);
    if (!existing) {
      throw new NotFoundError(`API key "${id}" was not found.`);
    }
    if (existing.revokedAt !== null) {
      throw new ConflictError('Revoked API keys cannot be rotated. Create a new key instead.', 'API_KEY_REVOKED');
    }
    const now = this.clock();
    if (existing.expiresAt !== null) {
      const expiresAtMs = Date.parse(existing.expiresAt);
      if (Number.isNaN(expiresAtMs) || expiresAtMs <= now.getTime()) {
        throw new ConflictError(
          'Expired API keys cannot be rotated. Create a new key instead.',
          'API_KEY_EXPIRED',
        );
      }
    }
    const secret = generateOpaqueToken('cik_', 32);
    const nowIso = now.toISOString();
    let rotated: boolean;
    try {
      rotated = await this.storage.rotateApiKeySecret(id, this.hasher.hash(secret), nowIso);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError('API key secret collision detected. Retry the rotation.', 'API_KEY_CONFLICT');
      }
      throw error;
    }
    if (!rotated) {
      throw new ConflictError('API key was revoked before it could be rotated.', 'API_KEY_REVOKED');
    }
    await this.auditService?.record(
      'apikey.rotated',
      context.actorId ?? null,
      context.requestId ?? null,
      { keyId: id },
    );
    return {
      ...toMetadata({ ...existing, updatedAt: nowIso, lastUsedAt: null }),
      secret,
    };
  }

  /**
   * Resolves a raw API key secret to a principal. Revoked, expired, unknown,
   * and malformed keys all return null and are indistinguishable to callers.
   */
  async authenticate(secret: unknown): Promise<Principal | null> {
    if (
      typeof secret !== 'string' ||
      secret.length === 0 ||
      secret.length > MAX_PRESENTED_SECRET_LENGTH
    ) {
      return null;
    }
    const record = await this.storage.findApiKeyBySecretHash(this.hasher.hash(secret));
    if (!record) {
      return null;
    }
    const nowMs = this.clock().getTime();
    if (record.revokedAt !== null) {
      return null;
    }
    if (record.expiresAt !== null) {
      const expiresAtMs = Date.parse(record.expiresAt);
      if (Number.isNaN(expiresAtMs) || expiresAtMs <= nowMs) {
        return null;
      }
    }
    if (record.scopes.length === 0) {
      return null;
    }
    await this.storage
      .touchApiKeyLastUsed(record.id, new Date(nowMs).toISOString())
      .catch(() => undefined);
    const ownerUserId =
      typeof record.ownerUserId === 'number' && Number.isSafeInteger(record.ownerUserId) && record.ownerUserId > 0
        ? record.ownerUserId
        : undefined;
    return {
      type: 'apiKey',
      id: `apiKey:${record.id}`,
      keyId: record.id,
      scopes: [...record.scopes],
      ...(ownerUserId !== undefined
        ? { userId: ownerUserId, billingAccountId: `user:${ownerUserId}` }
        : {}),
    };
  }
}
