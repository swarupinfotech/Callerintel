import { systemClock, type Clock } from '../utils/clock';
import {
  AppError,
  AuthenticationError,
  EmailNotVerifiedError,
  EmailProviderUnavailableError,
  InvalidTokenError,
  NotFoundError,
  ValidationError,
} from '../utils/errors';
import { generateOpaqueToken, type HashingService } from '../utils/hashing';
import type { Logger } from '../utils/logger';
import {
  hashPassword,
  passwordPolicyIssues,
  verifyDummyPassword,
  verifyPassword,
} from '../utils/password';
import type { Storage, UserRecord } from '../database/storage.interface';
import type { LoginVerifyResult, PublicUser } from '../types/auth';
import type { AuditService } from '../services/audit.service';
import type { MfaService } from '../services/mfa.service';
import { toPublicUser, type AuthContext } from './auth.service';
import type { EmailProvider, EmailTemplate } from './email-provider.interface';
import { normalizeEmailAddress } from './identifier';

const SESSION_TOKEN_PREFIX = 'cis_';
const VERIFICATION_TOKEN_PREFIX = 'cev_';
const PASSWORD_RESET_TOKEN_PREFIX = 'cpr_';
const OPAQUE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,200}$/;

export interface AccountServiceOptions {
  storage: Storage;
  emailProvider: EmailProvider;
  hasher: HashingService;
  auditService: AuditService;
  clock?: Clock;
  sessionTtlMs: number;
  verificationTokenTtlMs: number;
  passwordResetTokenTtlMs: number;
  /**
   * When true (default outside production with the development email provider)
   * opaque verification/reset tokens are returned in API responses so local
   * flows and automated tests can complete without a mail server.
   */
  allowDevelopmentTokens?: boolean;
  /** Failed-login lockout policy. Applied identically to known and unknown identifiers. */
  lockout?: { maxFailedAttempts: number; durationMs: number; windowMs: number };
  /** TOTP MFA service; when omitted, password login never issues MFA challenges. */
  mfaService?: MfaService;
  logger?: Logger;
}

/** Returned by password login when the account has MFA enabled. No session exists yet. */
export interface MfaRequiredResult {
  mfaRequired: true;
  challengeToken: string;
  expiresAt: string;
}

export type PasswordLoginResult = LoginVerifyResult | MfaRequiredResult;

export interface RegisterResult {
  message: string;
  developmentToken?: string;
}

export interface SimpleMessageResult {
  message: string;
  developmentToken?: string;
}

export interface PublicSessionInfo {
  id: string;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string | null;
  userAgent: string | null;
  current: boolean;
}

export interface AccountDeletionSummary {
  deleted: boolean;
  removed: {
    sessions: number;
    apiKeys: number;
    subscriptions: number;
    lookupHistory: number;
    auditEvents: number;
    monthlyUsage: number;
    dailyUsage: number;
    billingEvents: number;
  };
}

function invalidCredentials(): AuthenticationError {
  return new AuthenticationError('Invalid email or password.', 'INVALID_CREDENTIALS');
}

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return code === 'SQLITE_CONSTRAINT_UNIQUE' || code === '23505' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY';
}

function validateNewPassword(password: unknown): string {
  const issues = passwordPolicyIssues(password);
  if (issues.length > 0) {
    throw new ValidationError(
      'Password does not meet the security policy.',
      issues.map((message) => ({ path: 'password', message })),
    );
  }
  return password as string;
}

/**
 * SaaS account lifecycle: email + password registration, email verification,
 * password login, password reset, session review, and account deletion.
 *
 * Security properties:
 * - Passwords and account/reset tokens are stored only as scrypt / keyed hashes.
 * - Registration, resend, and forgot-password return the same generic message
 *   whether or not the address exists, preventing account enumeration.
 * - Login spends comparable time for unknown accounts and wrong passwords.
 * - Tokens are single-use, expiring, and consumed atomically in the database.
 */
export class AccountService {
  private readonly storage: Storage;
  private readonly emailProvider: EmailProvider;
  private readonly hasher: HashingService;
  private readonly auditService: AuditService;
  private readonly clock: Clock;
  private readonly sessionTtlMs: number;
  private readonly verificationTokenTtlMs: number;
  private readonly passwordResetTokenTtlMs: number;
  private readonly allowDevelopmentTokens: boolean;
  private readonly lockout: { maxFailedAttempts: number; durationMs: number; windowMs: number } | undefined;
  private readonly mfaService: MfaService | undefined;
  private readonly logger: Logger | undefined;

  constructor(options: AccountServiceOptions) {
    if (!Number.isInteger(options.sessionTtlMs) || options.sessionTtlMs <= 0) {
      throw new Error('sessionTtlMs must be a positive integer.');
    }
    if (!Number.isInteger(options.verificationTokenTtlMs) || options.verificationTokenTtlMs <= 0) {
      throw new Error('verificationTokenTtlMs must be a positive integer.');
    }
    if (!Number.isInteger(options.passwordResetTokenTtlMs) || options.passwordResetTokenTtlMs <= 0) {
      throw new Error('passwordResetTokenTtlMs must be a positive integer.');
    }
    this.storage = options.storage;
    this.emailProvider = options.emailProvider;
    this.hasher = options.hasher;
    this.auditService = options.auditService;
    this.clock = options.clock ?? systemClock;
    this.sessionTtlMs = options.sessionTtlMs;
    this.verificationTokenTtlMs = options.verificationTokenTtlMs;
    this.passwordResetTokenTtlMs = options.passwordResetTokenTtlMs;
    this.allowDevelopmentTokens = options.allowDevelopmentTokens ?? false;
    this.lockout = options.lockout;
    this.mfaService = options.mfaService;
    this.logger = options.logger;
  }

  private sanitizeUserAgent(context: AuthContext): string | null {
    if (typeof context.userAgent !== 'string') {
      return null;
    }
    const cleaned = context.userAgent.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    return cleaned.length > 0 ? cleaned.slice(0, 256) : null;
  }

  /**
   * Creates a session and records successful login. Shared by password-only
   * login and the MFA completion step so both paths attribute device metadata
   * identically.
   */
  private async issueSession(
    user: UserRecord,
    context: AuthContext,
    method: 'password' | 'mfa',
  ): Promise<LoginVerifyResult> {
    const requestId = context.requestId ?? null;
    const now = this.clock();
    const nowIso = now.toISOString();
    await this.storage.recordUserLogin(user.id, nowIso);
    const token = generateOpaqueToken(SESSION_TOKEN_PREFIX, 32);
    const expiresAt = new Date(now.getTime() + this.sessionTtlMs).toISOString();
    await this.storage.createSession({
      tokenHash: this.hasher.hash(token),
      userId: user.id,
      createdAt: nowIso,
      expiresAt,
      userAgent: this.sanitizeUserAgent(context),
      ipHash: context.ipHash ?? null,
    });
    await this.auditService.record('auth.login_succeeded', `user:${user.id}`, requestId, {
      channel: 'email',
      method,
    });
    this.logger?.info({ requestId, userId: user.id, method }, 'auth.login_succeeded');
    const publicUser: PublicUser = toPublicUser({ ...user, lastLoginAt: nowIso });
    return { token, tokenType: 'Bearer', expiresAt, user: publicUser };
  }

  /** Rejects a login while the identifier is locked out. */
  private async assertNotLocked(identifierHash: string, principalId: string, requestId: string | null): Promise<void> {
    if (!this.lockout) {
      return;
    }
    const record = await this.storage.getLoginLockout(identifierHash);
    if (!record?.lockedUntil) {
      return;
    }
    const remainingMs = Date.parse(record.lockedUntil) - this.clock().getTime();
    if (Number.isNaN(remainingMs) || remainingMs <= 0) {
      return;
    }
    const retryAfterSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
    await this.auditService.record('auth.login_blocked', principalId, requestId, {
      reasonCode: 'ACCOUNT_LOCKED',
      retryAfterSeconds,
    });
    throw new AppError('Too many failed sign-in attempts. Try again later.', {
      code: 'ACCOUNT_LOCKED',
      statusCode: 423,
      retryAfterSeconds,
    });
  }

  /**
   * Counts a failed login for the identifier and audits it. Unknown and known
   * identifiers follow the same counter and lockout so lockout never reveals
   * whether an account exists.
   */
  private async recordLoginFailure(
    identifierHash: string,
    principalId: string,
    requestId: string | null,
    reasonCode: string,
  ): Promise<void> {
    if (!this.lockout) {
      await this.auditService.record('auth.login_failed', principalId, requestId, {
        reasonCode,
        channel: 'email',
      });
      return;
    }
    const now = this.clock();
    const record = await this.storage.registerLoginFailure({
      identifierHash,
      now: now.toISOString(),
      windowMs: this.lockout.windowMs,
      lockoutMs: this.lockout.durationMs,
      maxFailedAttempts: this.lockout.maxFailedAttempts,
    });
    const lockedUntilMs = record.lockedUntil ? Date.parse(record.lockedUntil) : NaN;
    const locked = !Number.isNaN(lockedUntilMs) && lockedUntilMs > now.getTime();
    await this.auditService.record('auth.login_failed', principalId, requestId, {
      reasonCode,
      channel: 'email',
      failedAttempts: record.failedAttempts,
      locked,
    });
    if (locked) {
      const retryAfterSeconds = Math.max(1, Math.ceil((lockedUntilMs - now.getTime()) / 1000));
      await this.auditService.record('auth.account_locked', principalId, requestId, {
        retryAfterSeconds,
      });
    }
  }

  private assertEmailAvailable(): void {
    if (this.emailProvider.kind === 'disabled') {
      throw new EmailProviderUnavailableError(
        'Transactional email is not configured for this deployment.',
        'EMAIL_PROVIDER_NOT_CONFIGURED',
      );
    }
  }

  private canExposeDevelopmentToken(): boolean {
    return this.allowDevelopmentTokens && this.emailProvider.kind === 'development';
  }

  /**
   * Creates a single-use token and asks the email provider to deliver it.
   * Delivery failures are logged and reported as `null` so callers can keep
   * returning the same generic response for every address; otherwise an email
   * provider outage would reveal which addresses are registered.
   */
  private async issueToken(
    user: UserRecord,
    email: string,
    purpose: 'email_verification' | 'password_reset',
    template: EmailTemplate,
    prefix: string,
    ttlMs: number,
    now: Date,
    requestId: string | null,
  ): Promise<string | null> {
    const nowIso = now.toISOString();
    await this.storage.invalidateAccountTokens(user.id, purpose, nowIso);
    const token = generateOpaqueToken(prefix, 32);
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
    await this.storage.createAccountToken({
      tokenHash: this.hasher.hash(token),
      userId: user.id,
      purpose,
      createdAt: nowIso,
      expiresAt,
    });
    try {
      await this.emailProvider.sendEmail({ to: email, template, token, expiresAt });
      return token;
    } catch (error) {
      if (error instanceof EmailProviderUnavailableError) {
        this.logger?.warn(
          {
            requestId,
            userId: user.id,
            template,
            code: error.code,
            retryAfterSeconds: error.retryAfterSeconds ?? null,
          },
          'account.email_delivery_failed',
        );
        return null;
      }
      throw error;
    }
  }

  /**
   * Creates an email/password account and sends a verification message. The
   * response is identical for new and existing addresses.
   */
  async register(input: { email: unknown; password: unknown }, context: AuthContext = {}): Promise<RegisterResult> {
    this.assertEmailAvailable();
    const { email, masked } = normalizeEmailAddress(input.email);
    const password = validateNewPassword(input.password);
    const requestId = context.requestId ?? null;
    const identifierHash = this.hasher.hash(email);
    const now = this.clock();
    const message =
      'If this address can receive email, a verification link has been sent. Verify your email before signing in.';

    const existing = await this.storage.findUserByIdentifierHash(identifierHash);
    if (existing) {
      await this.auditService.record(
        'account.registration_skipped',
        `identifier:${identifierHash.slice(0, 16)}`,
        requestId,
        { reasonCode: 'ACCOUNT_EXISTS' },
      );
      return { message };
    }

    const passwordHash = await hashPassword(password);
    let user: UserRecord;
    try {
      user = await this.storage.createAccountUser({
        identifierHash,
        identifierMasked: masked,
        passwordHash,
        role: 'user',
        now: now.toISOString(),
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        return { message };
      }
      throw error;
    }

    const token = await this.issueToken(
      user,
      email,
      'email_verification',
      'email_verification',
      VERIFICATION_TOKEN_PREFIX,
      this.verificationTokenTtlMs,
      now,
      requestId,
    );
    await this.auditService.record('account.registered', `user:${user.id}`, requestId, {
      channel: 'email',
      verificationSent: token !== null,
    });
    this.logger?.info({ requestId, userId: user.id }, 'account.registered');
    return this.canExposeDevelopmentToken() && token !== null
      ? { message, developmentToken: token }
      : { message };
  }

  /** Verifies an email address from a single-use token link. */
  async verifyEmail(rawToken: unknown, context: AuthContext = {}): Promise<{ message: string; userId: number }> {
    const token = this.parseToken(rawToken);
    const nowIso = this.clock().toISOString();
    const consumed = await this.storage.consumeAccountToken(
      this.hasher.hash(token),
      'email_verification',
      nowIso,
    );
    if (!consumed) {
      throw new InvalidTokenError('This verification link is invalid, already used, or has expired.');
    }
    await this.storage.markEmailVerified(consumed.userId, nowIso);
    await this.storage.invalidateAccountTokens(consumed.userId, 'email_verification', nowIso);
    await this.auditService.record(
      'account.email_verified',
      `user:${consumed.userId}`,
      context.requestId ?? null,
      {},
    );
    return { message: 'Email address verified. You can now sign in.', userId: consumed.userId };
  }

  /** Re-sends a verification message. Generic response for all addresses. */
  async resendVerification(rawEmail: unknown, context: AuthContext = {}): Promise<SimpleMessageResult> {
    this.assertEmailAvailable();
    const { email } = normalizeEmailAddress(rawEmail);
    const message = 'If this address is registered and unverified, a new verification link has been sent.';
    const user = await this.storage.findUserByIdentifierHash(this.hasher.hash(email));
    if (!user || user.emailVerifiedAt || !user.passwordHash) {
      return { message };
    }
    const now = this.clock();
    const token = await this.issueToken(
      user,
      email,
      'email_verification',
      'email_verification',
      VERIFICATION_TOKEN_PREFIX,
      this.verificationTokenTtlMs,
      now,
      context.requestId ?? null,
    );
    await this.auditService.record(
      'account.verification_requested',
      `user:${user.id}`,
      context.requestId ?? null,
      { verificationSent: token !== null },
    );
    return this.canExposeDevelopmentToken() && token !== null
      ? { message, developmentToken: token }
      : { message };
  }

  /**
   * Password login for verified email accounts. When MFA is enabled the
   * response is a short-lived MFA challenge instead of a session; the caller
   * must complete `completeMfaLogin`. Repeated failures lock the identifier.
   */
  async loginWithPassword(
    input: { email: unknown; password: unknown },
    context: AuthContext = {},
  ): Promise<PasswordLoginResult> {
    const { email } = normalizeEmailAddress(input.email);
    const requestId = context.requestId ?? null;
    const identifierHash = this.hasher.hash(email);
    const pseudonymous = `identifier:${identifierHash.slice(0, 16)}`;
    await this.assertNotLocked(identifierHash, pseudonymous, requestId);
    const password =
      typeof input.password === 'string' && input.password.length > 0 && input.password.length <= 256
        ? input.password
        : null;
    if (password === null) {
      await verifyDummyPassword(typeof input.password === 'string' ? input.password.slice(0, 256) : '');
      await this.recordLoginFailure(identifierHash, pseudonymous, requestId, 'INVALID_CREDENTIALS');
      throw invalidCredentials();
    }

    const user = await this.storage.findUserByIdentifierHash(identifierHash);
    if (!user || !user.passwordHash) {
      await verifyDummyPassword(password);
      await this.recordLoginFailure(identifierHash, pseudonymous, requestId, 'INVALID_CREDENTIALS');
      throw invalidCredentials();
    }
    const verified = await verifyPassword(password, user.passwordHash);
    if (!verified) {
      await this.recordLoginFailure(identifierHash, `user:${user.id}`, requestId, 'INVALID_CREDENTIALS');
      throw invalidCredentials();
    }
    if (!user.emailVerifiedAt) {
      await this.auditService.record('auth.login_failed', `user:${user.id}`, requestId, {
        reasonCode: 'EMAIL_NOT_VERIFIED',
        channel: 'email',
      });
      throw new EmailNotVerifiedError();
    }

    if (this.mfaService && (await this.mfaService.isEnabled(user.id))) {
      const challenge = await this.mfaService.createChallenge(user.id, { requestId });
      await this.auditService.record('auth.login_mfa_required', `user:${user.id}`, requestId, {
        channel: 'email',
        method: 'password',
      });
      return {
        mfaRequired: true,
        challengeToken: challenge.challengeToken,
        expiresAt: challenge.expiresAt,
      };
    }

    await this.storage.clearLoginFailures(identifierHash);
    return this.issueSession(user, context, 'password');
  }

  /**
   * Completes an MFA-gated password login: verifies the single-use challenge
   * token and TOTP/recovery code, then issues a regular session.
   */
  async completeMfaLogin(
    input: { challengeToken: unknown; code: unknown },
    context: AuthContext = {},
  ): Promise<LoginVerifyResult> {
    const requestId = context.requestId ?? null;
    if (!this.mfaService) {
      throw new AuthenticationError(
        'MFA is not enabled on this deployment.',
        'MFA_CHALLENGE_INVALID',
      );
    }
    const verified = await this.mfaService.verifyChallenge(input.challengeToken, input.code, {
      requestId,
    });
    const user = await this.storage.getUserById(verified.userId);
    if (!user || !user.emailVerifiedAt) {
      await this.auditService.record('auth.login_failed', `user:${verified.userId}`, requestId, {
        reasonCode: 'INVALID_CREDENTIALS',
        channel: 'email',
        method: 'mfa',
      });
      throw invalidCredentials();
    }
    await this.storage.clearLoginFailures(user.identifierHash);
    return this.issueSession(user, context, 'mfa');
  }

  /** Starts a password reset. Generic response for all addresses. */
  async requestPasswordReset(rawEmail: unknown, context: AuthContext = {}): Promise<SimpleMessageResult> {
    this.assertEmailAvailable();
    const { email } = normalizeEmailAddress(rawEmail);
    const message = 'If an account exists for this address, a password reset link has been sent.';
    const user = await this.storage.findUserByIdentifierHash(this.hasher.hash(email));
    if (!user || !user.passwordHash) {
      return { message };
    }
    const now = this.clock();
    const token = await this.issueToken(
      user,
      email,
      'password_reset',
      'password_reset',
      PASSWORD_RESET_TOKEN_PREFIX,
      this.passwordResetTokenTtlMs,
      now,
      context.requestId ?? null,
    );
    await this.auditService.record(
      'account.password_reset_requested',
      `user:${user.id}`,
      context.requestId ?? null,
      { resetSent: token !== null },
    );
    return this.canExposeDevelopmentToken() && token !== null
      ? { message, developmentToken: token }
      : { message };
  }

  /**
   * Completes a password reset: consumes the token, replaces the password
   * hash, and revokes every active session for the account.
   */
  async resetPassword(
    input: { token: unknown; password: unknown },
    context: AuthContext = {},
  ): Promise<{ message: string; revokedSessions: number }> {
    const password = validateNewPassword(input.password);
    const token = this.parseToken(input.token);
    const nowIso = this.clock().toISOString();
    const consumed = await this.storage.consumeAccountToken(
      this.hasher.hash(token),
      'password_reset',
      nowIso,
    );
    if (!consumed) {
      throw new InvalidTokenError('This password reset link is invalid, already used, or has expired.');
    }
    const passwordHash = await hashPassword(password);
    await this.storage.setUserPassword(consumed.userId, passwordHash, nowIso);
    await this.storage.invalidateAccountTokens(consumed.userId, 'password_reset', nowIso);
    const revokedSessions = await this.storage.revokeAllUserSessions(consumed.userId, nowIso);
    await this.auditService.record(
      'account.password_reset_completed',
      `user:${consumed.userId}`,
      context.requestId ?? null,
      { revokedSessions },
    );
    this.logger?.info(
      { requestId: context.requestId ?? null, userId: consumed.userId, revokedSessions },
      'account.password_reset_completed',
    );
    return { message: 'Password has been reset. Sign in with your new password.', revokedSessions };
  }

  private parseToken(rawToken: unknown): string {
    if (typeof rawToken !== 'string') {
      throw new InvalidTokenError();
    }
    const token = rawToken.trim();
    if (token.length < 20 || token.length > 200 || !OPAQUE_TOKEN_PATTERN.test(token)) {
      throw new InvalidTokenError();
    }
    return token;
  }

  /** Lists active sessions for an account without exposing token hashes. */
  async listSessions(userId: number, currentTokenHash?: string): Promise<PublicSessionInfo[]> {
    const nowMs = this.clock().getTime();
    const sessions = await this.storage.listUserSessions(userId);
    return sessions
      .filter((session) => {
        if (session.revokedAt !== null) {
          return false;
        }
        const expiresAtMs = Date.parse(session.expiresAt);
        return !Number.isNaN(expiresAtMs) && expiresAtMs > nowMs;
      })
      .map((session) => ({
        id: this.sessionPublicId(session.tokenHash),
        createdAt: session.createdAt,
        expiresAt: session.expiresAt,
        lastSeenAt: session.lastSeenAt ?? null,
        userAgent: session.userAgent ?? null,
        current: currentTokenHash !== undefined && session.tokenHash === currentTokenHash,
      }));
  }

  /** Revokes one of the user's own sessions identified by its public id. */
  async revokeSession(
    userId: number,
    publicSessionId: string,
    options: { currentTokenHash?: string; requestId?: string } = {},
  ): Promise<{ id: string; revoked: true; current: boolean }> {
    const nowMs = this.clock().getTime();
    const sessions = await this.storage.listUserSessions(userId);
    const target = sessions.find((session) => {
      if (this.sessionPublicId(session.tokenHash) !== publicSessionId) {
        return false;
      }
      if (session.revokedAt !== null) {
        return false;
      }
      const expiresAtMs = Date.parse(session.expiresAt);
      return !Number.isNaN(expiresAtMs) && expiresAtMs > nowMs;
    });
    if (!target) {
      throw new NotFoundError('Session was not found.');
    }
    const current =
      options.currentTokenHash !== undefined && target.tokenHash === options.currentTokenHash;
    await this.storage.revokeSession(target.tokenHash, this.clock().toISOString());
    await this.auditService.record(
      'auth.session_revoked',
      `user:${userId}`,
      options.requestId ?? null,
      { current },
    );
    return { id: publicSessionId, revoked: true, current };
  }

  /**
   * Deletes the account and every account-owned row atomically. */
  async deleteAccount(userId: number, context: AuthContext = {}): Promise<AccountDeletionSummary> {
    const counts = await this.storage.deleteUserAccount(userId);
    const summary: AccountDeletionSummary = {
      deleted: counts.users > 0,
      removed: {
        sessions: counts.sessions,
        apiKeys: counts.apiKeys,
        subscriptions: counts.subscriptions,
        lookupHistory: counts.lookupHistory,
        auditEvents: counts.auditEvents,
        monthlyUsage: counts.monthlyUsage,
        dailyUsage: counts.dailyUsage,
        billingEvents: counts.billingEvents,
      },
    };
    // Recorded with a null principal so no identifier for the deleted account
    // is re-introduced after erasure.
    await this.auditService.record('account.deleted', null, context.requestId ?? null, {
      ...summary.removed,
    });
    this.logger?.info({ requestId: context.requestId ?? null, deleted: summary.deleted }, 'account.deleted');
    return summary;
  }

  private sessionPublicId(tokenHash: string): string {
    return this.hasher.shortHash(`session:${tokenHash}`, 16);
  }
}
