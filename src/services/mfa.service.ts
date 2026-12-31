import { randomInt } from 'node:crypto';
import { systemClock, type Clock } from '../utils/clock';
import {
  AppError,
  AuthenticationError,
  ConflictError,
  InternalError,
  ServiceUnavailableError,
  ValidationError,
} from '../utils/errors';
import { generateOpaqueToken, type HashingService } from '../utils/hashing';
import type { Logger } from '../utils/logger';
import { verifyPassword, verifyDummyPassword } from '../utils/password';
import { decryptSecret, encryptSecret } from '../utils/secret-box';
import { buildOtpauthUri, generateTotpSecret, verifyTotp } from '../utils/totp';
import type { Storage } from '../database/storage.interface';
import type { AuditService } from './audit.service';

const SECRET_PURPOSE = 'mfa-totp-seed';
const RECOVERY_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const RECOVERY_CODE_LENGTH = 8;
const MFA_TOKEN_PATTERN = /^cmf_[A-Za-z0-9_-]{32,128}$/;
const TOTP_CODE_PATTERN = /^\d{6}$/;

export interface MfaServiceOptions {
  storage: Storage;
  hasher: HashingService;
  auditService: AuditService;
  clock?: Clock;
  /** Root secret (HASH_SECRET) used to derive the at-rest encryption key. */
  secretKey: string;
  issuer: string;
  challengeTtlMs: number;
  setupTtlMs: number;
  maxAttempts: number;
  recoveryCodeCount: number;
  logger?: Logger;
}

export interface MfaContext {
  requestId?: string | null;
}

export interface MfaStatus {
  enabled: boolean;
  available: boolean;
  pendingSetup: boolean;
  recoveryCodesRemaining: number;
}

export interface MfaSetupResult {
  secret: string;
  otpauthUri: string;
  issuer: string;
  accountName: string;
  expiresAt: string;
}

export interface MfaEnableResult {
  enabled: true;
  recoveryCodes: string[];
}

export interface MfaChallengeResult {
  challengeToken: string;
  expiresAt: string;
}

export interface MfaDisableResult {
  enabled: false;
  revokedOtherSessions: number;
}

export interface MfaVerifyResult {
  userId: number;
  method: 'totp' | 'recovery_code';
}

function invalidMfaCode(message = 'Invalid verification code.'): AuthenticationError {
  return new AuthenticationError(message, 'INVALID_MFA_CODE');
}

function invalidChallenge(): AuthenticationError {
  return new AuthenticationError(
    'The MFA challenge is invalid, already used, or has expired. Sign in again.',
    'MFA_CHALLENGE_INVALID',
  );
}

function normalizeRecoveryCode(raw: string): string | null {
  const compact = raw.toUpperCase().replace(/[\s-]/g, '');
  if (compact.length !== RECOVERY_CODE_LENGTH) {
    return null;
  }
  for (const char of compact) {
    if (!RECOVERY_CODE_ALPHABET.includes(char)) {
      return null;
    }
  }
  return compact;
}

/**
 * RFC 6238 TOTP multi-factor authentication with single-use, hashed recovery
 * codes. TOTP seeds are encrypted at rest (AES-256-GCM, key derived from
 * HASH_SECRET) because verifying future codes requires the original seed.
 *
 * - Enrollment requires an authenticated session and proof of possession of
 *   the new authenticator before MFA becomes active.
 * - Every TOTP time step can be used at most once (replay guard is persisted
 *   atomically in the database).
 * - Password login with MFA enabled issues a short-lived, single-use challenge
 *   token instead of a session; the challenge is consumed only after a valid
 *   TOTP or recovery code and locks after repeated failures.
 */
export class MfaService {
  private readonly storage: Storage;
  private readonly hasher: HashingService;
  private readonly auditService: AuditService;
  private readonly clock: Clock;
  private readonly secretKey: string;
  private readonly issuer: string;
  private readonly challengeTtlMs: number;
  private readonly setupTtlMs: number;
  private readonly maxAttempts: number;
  private readonly recoveryCodeCount: number;
  private readonly logger: Logger | undefined;

  constructor(options: MfaServiceOptions) {
    if (!Number.isInteger(options.challengeTtlMs) || options.challengeTtlMs <= 0) {
      throw new Error('challengeTtlMs must be a positive integer.');
    }
    if (!Number.isInteger(options.setupTtlMs) || options.setupTtlMs <= 0) {
      throw new Error('setupTtlMs must be a positive integer.');
    }
    if (!Number.isInteger(options.maxAttempts) || options.maxAttempts < 1) {
      throw new Error('maxAttempts must be a positive integer.');
    }
    if (!Number.isInteger(options.recoveryCodeCount) || options.recoveryCodeCount < 1) {
      throw new Error('recoveryCodeCount must be a positive integer.');
    }
    this.storage = options.storage;
    this.hasher = options.hasher;
    this.auditService = options.auditService;
    this.clock = options.clock ?? systemClock;
    this.secretKey = options.secretKey;
    this.issuer = options.issuer;
    this.challengeTtlMs = options.challengeTtlMs;
    this.setupTtlMs = options.setupTtlMs;
    this.maxAttempts = options.maxAttempts;
    this.recoveryCodeCount = options.recoveryCodeCount;
    this.logger = options.logger;
  }

  private assertAvailable(): void {
    // The service is only constructed when MFA is enabled; this guard protects
    // direct/embedded construction from silently enrolling unusable factors.
    if (!this.issuer) {
      throw new ServiceUnavailableError('MFA is not available on this deployment.', 'MFA_NOT_CONFIGURED');
    }
  }

  private decryptSeed(ciphertext: string): string {
    try {
      return decryptSecret(ciphertext, this.secretKey, SECRET_PURPOSE);
    } catch (error) {
      this.logger?.error(
        { errorName: error instanceof Error ? error.name : typeof error },
        'mfa.secret_decrypt_failed',
      );
      throw new InternalError('MFA verification is temporarily unavailable.');
    }
  }

  private recoveryCodeHash(normalizedCode: string): string {
    return this.hasher.hash(`mfa-recovery:${normalizedCode}`);
  }

  private generateRecoveryCodes(): string[] {
    const codes: string[] = [];
    for (let index = 0; index < this.recoveryCodeCount; index += 1) {
      let raw = '';
      for (let char = 0; char < RECOVERY_CODE_LENGTH; char += 1) {
        raw += RECOVERY_CODE_ALPHABET[randomInt(RECOVERY_CODE_ALPHABET.length)];
      }
      codes.push(`${raw.slice(0, 4)}-${raw.slice(4)}`);
    }
    return codes;
  }

  async isEnabled(userId: number): Promise<boolean> {
    const credential = await this.storage.getMfaCredential(userId);
    return Boolean(credential?.enabledAt);
  }

  async getStatus(userId: number): Promise<MfaStatus> {
    const credential = await this.storage.getMfaCredential(userId);
    const nowMs = this.clock().getTime();
    const enabled = Boolean(credential?.enabledAt);
    const pendingSetup =
      !enabled &&
      credential !== null &&
      Date.parse(credential.updatedAt) + this.setupTtlMs > nowMs;
    const recoveryCodesRemaining = enabled
      ? await this.storage.countUnusedMfaRecoveryCodes(userId)
      : 0;
    return { enabled, available: true, pendingSetup, recoveryCodesRemaining };
  }

  /** Starts (or restarts) enrollment by generating a new TOTP seed. */
  async beginSetup(
    userId: number,
    accountName: string,
    context: MfaContext = {},
  ): Promise<MfaSetupResult> {
    this.assertAvailable();
    const existing = await this.storage.getMfaCredential(userId);
    if (existing?.enabledAt) {
      throw new ConflictError('MFA is already enabled for this account.', 'MFA_ALREADY_ENABLED');
    }
    const now = this.clock();
    const nowIso = now.toISOString();
    const secret = generateTotpSecret();
    await this.storage.saveMfaSetup(userId, encryptSecret(secret, this.secretKey, SECRET_PURPOSE), nowIso);
    await this.auditService.record('account.mfa_setup_started', `user:${userId}`, context.requestId ?? null, {});
    return {
      secret,
      otpauthUri: buildOtpauthUri({ secret, issuer: this.issuer, accountName }),
      issuer: this.issuer,
      accountName,
      expiresAt: new Date(now.getTime() + this.setupTtlMs).toISOString(),
    };
  }

  /** Activates MFA after the user proves possession of the pending seed. */
  async enable(userId: number, rawCode: unknown, context: MfaContext = {}): Promise<MfaEnableResult> {
    this.assertAvailable();
    const code = typeof rawCode === 'string' ? rawCode.trim() : '';
    if (!TOTP_CODE_PATTERN.test(code)) {
      throw new ValidationError('Enter the 6-digit code from your authenticator app.', [
        { path: 'code', message: 'code must contain exactly 6 digits.' },
      ]);
    }
    const credential = await this.storage.getMfaCredential(userId);
    if (!credential) {
      throw new AppError('Start MFA setup before enabling it.', {
        code: 'MFA_SETUP_REQUIRED',
        statusCode: 409,
      });
    }
    if (credential.enabledAt) {
      throw new ConflictError('MFA is already enabled for this account.', 'MFA_ALREADY_ENABLED');
    }
    const now = this.clock();
    const nowIso = now.toISOString();
    if (Date.parse(credential.updatedAt) + this.setupTtlMs <= now.getTime()) {
      throw new AppError('MFA setup has expired. Start setup again.', {
        code: 'MFA_SETUP_EXPIRED',
        statusCode: 400,
      });
    }
    const secret = this.decryptSeed(credential.secretCiphertext);
    const verification = verifyTotp(secret, code, now.getTime());
    if (!verification.valid || verification.step === null) {
      await this.auditService.record(
        'account.mfa_enable_failed',
        `user:${userId}`,
        context.requestId ?? null,
        { reasonCode: 'INVALID_MFA_CODE' },
      );
      throw invalidMfaCode('The verification code is invalid or has expired.');
    }
    const enabled = await this.storage.enableMfa(userId, verification.step, nowIso);
    if (!enabled) {
      throw new ConflictError('MFA enrollment changed concurrently. Start setup again.', 'MFA_ALREADY_ENABLED');
    }
    const recoveryCodes = this.generateRecoveryCodes();
    await this.storage.replaceMfaRecoveryCodes(
      userId,
      recoveryCodes.map((recoveryCode) =>
        this.recoveryCodeHash(normalizeRecoveryCode(recoveryCode) as string),
      ),
      nowIso,
    );
    await this.auditService.record('account.mfa_enabled', `user:${userId}`, context.requestId ?? null, {
      recoveryCodesIssued: recoveryCodes.length,
    });
    this.logger?.info({ requestId: context.requestId ?? null, userId }, 'account.mfa_enabled');
    return { enabled: true, recoveryCodes };
  }

  private async verifySecondFactor(
    userId: number,
    secret: string,
    rawCode: string,
    now: Date,
  ): Promise<'totp' | 'recovery_code' | null> {
    const nowIso = now.toISOString();
    const trimmed = rawCode.trim();
    if (TOTP_CODE_PATTERN.test(trimmed)) {
      const verification = verifyTotp(secret, trimmed, now.getTime());
      if (!verification.valid || verification.step === null) {
        return null;
      }
      const advanced = await this.storage.advanceMfaLastUsedStep(userId, verification.step, nowIso);
      return advanced ? 'totp' : null;
    }
    const normalized = normalizeRecoveryCode(trimmed);
    if (!normalized) {
      return null;
    }
    const consumed = await this.storage.consumeMfaRecoveryCode(
      userId,
      this.recoveryCodeHash(normalized),
      nowIso,
    );
    return consumed ? 'recovery_code' : null;
  }

  /** Disables MFA after re-verifying the password and a valid second factor. */
  async disable(
    userId: number,
    input: { password: unknown; code: unknown },
    options: { exceptTokenHash?: string | null; requestId?: string } = {},
  ): Promise<MfaDisableResult> {
    this.assertAvailable();
    const credential = await this.storage.getMfaCredential(userId);
    if (!credential?.enabledAt) {
      throw new ConflictError('MFA is not enabled for this account.', 'MFA_NOT_ENABLED');
    }
    const password = typeof input.password === 'string' ? input.password : '';
    const code = typeof input.code === 'string' ? input.code.trim() : '';
    const user = await this.storage.getUserById(userId);
    const passwordOk =
      user?.passwordHash && password.length > 0 && password.length <= 256
        ? await verifyPassword(password, user.passwordHash)
        : (await verifyDummyPassword(password.slice(0, 256)), false);
    if (!passwordOk) {
      await this.auditService.record(
        'account.mfa_disable_failed',
        `user:${userId}`,
        options.requestId ?? null,
        { reasonCode: 'INVALID_PASSWORD' },
      );
      throw invalidMfaCode('Invalid password or verification code.');
    }
    if (code.length === 0 || code.length > 32) {
      throw invalidMfaCode('Invalid password or verification code.');
    }
    const now = this.clock();
    const secret = this.decryptSeed(credential.secretCiphertext);
    const method = await this.verifySecondFactor(userId, secret, code, now);
    if (!method) {
      await this.auditService.record(
        'account.mfa_disable_failed',
        `user:${userId}`,
        options.requestId ?? null,
        { reasonCode: 'INVALID_MFA_CODE' },
      );
      throw invalidMfaCode('Invalid password or verification code.');
    }
    await this.storage.disableMfa(userId);
    const revokedOtherSessions = await this.storage.revokeAllUserSessions(
      userId,
      now.toISOString(),
      options.exceptTokenHash ?? null,
    );
    await this.auditService.record(
      'account.mfa_disabled',
      `user:${userId}`,
      options.requestId ?? null,
      { method, revokedOtherSessions },
    );
    this.logger?.info(
      { requestId: options.requestId ?? null, userId, method, revokedOtherSessions },
      'account.mfa_disabled',
    );
    return { enabled: false, revokedOtherSessions };
  }

  /** Issues a short-lived, single-use login challenge after password verification. */
  async createChallenge(userId: number, context: MfaContext = {}): Promise<MfaChallengeResult> {
    const now = this.clock();
    const challengeToken = generateOpaqueToken('cmf_', 32);
    const expiresAt = new Date(now.getTime() + this.challengeTtlMs).toISOString();
    await this.storage.createMfaChallenge({
      tokenHash: this.hasher.hash(challengeToken),
      userId,
      createdAt: now.toISOString(),
      expiresAt,
    });
    await this.auditService.record(
      'auth.mfa_challenge_issued',
      `user:${userId}`,
      context.requestId ?? null,
      {},
    );
    return { challengeToken, expiresAt };
  }

  /**
   * Validates a challenge token and a TOTP or recovery code. The challenge is
   * consumed atomically only on success; failures are counted and permanently
   * consume the challenge at `maxAttempts`.
   */
  async verifyChallenge(
    rawToken: unknown,
    rawCode: unknown,
    context: MfaContext = {},
  ): Promise<MfaVerifyResult> {
    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!MFA_TOKEN_PATTERN.test(token)) {
      throw invalidChallenge();
    }
    const tokenHash = this.hasher.hash(token);
    const now = this.clock();
    const nowIso = now.toISOString();
    const challenge = await this.storage.findMfaChallenge(tokenHash);
    if (
      !challenge ||
      challenge.consumedAt !== null ||
      challenge.attempts >= this.maxAttempts ||
      Date.parse(challenge.expiresAt) <= now.getTime()
    ) {
      throw invalidChallenge();
    }
    const principal = `user:${challenge.userId}`;
    const credential = await this.storage.getMfaCredential(challenge.userId);
    if (!credential?.enabledAt) {
      throw invalidChallenge();
    }
    const code = typeof rawCode === 'string' ? rawCode.trim() : '';
    const secret = this.decryptSeed(credential.secretCiphertext);
    const method = code.length > 0 && code.length <= 32
      ? await this.verifySecondFactor(challenge.userId, secret, code, now)
      : null;
    if (!method) {
      const updated = await this.storage.recordMfaChallengeFailure(
        tokenHash,
        nowIso,
        this.maxAttempts,
      );
      await this.auditService.record('auth.mfa_failed', principal, context.requestId ?? null, {
        reasonCode: code.length === 0 ? 'MISSING_CODE' : 'INVALID_MFA_CODE',
        attempts: updated?.attempts ?? challenge.attempts + 1,
        challengeConsumed: updated?.consumedAt !== null && updated?.consumedAt !== undefined,
      });
      throw invalidMfaCode();
    }
    const consumed = await this.storage.consumeMfaChallenge(tokenHash, nowIso);
    if (!consumed) {
      throw invalidChallenge();
    }
    await this.auditService.record('auth.mfa_verified', principal, context.requestId ?? null, { method });
    return { userId: challenge.userId, method };
  }
}
