import { systemClock, type Clock } from '../utils/clock';
import { AuthenticationError, ValidationError } from '../utils/errors';
import { generateOpaqueToken, type HashingService } from '../utils/hashing';
import type { Logger } from '../utils/logger';
import type { Storage, UserRecord } from '../database/storage.interface';
import type { PhoneValidator } from '../validators/phone.validator';
import type {
  AuthenticatedSession,
  LoginRequestResult,
  LoginVerifyResult,
  PublicUser,
} from '../types/auth';
import type { OtpAuthProvider } from './auth-provider.interface';
import { normalizeLoginIdentifier } from './identifier';
import type { AuditService } from '../services/audit.service';

const CHALLENGE_ID_PATTERN = /^[A-Za-z0-9._:~-]{1,256}$/;
const OTP_CODE_PATTERN = /^\d{4,10}$/;
const SESSION_TOKEN_PATTERN = /^cis_[A-Za-z0-9_-]{32,128}$/;

export interface AuthContext {
  requestId?: string;
  /** Truncated, control-character-stripped User-Agent header for session attribution. */
  userAgent?: string;
  /** Keyed hash of the client IP address; raw addresses are never stored. */
  ipHash?: string | null;
}

export interface AuthServiceOptions {
  storage: Storage;
  authProvider: OtpAuthProvider;
  hasher: HashingService;
  phoneValidator: PhoneValidator;
  auditService: AuditService;
  clock?: Clock;
  sessionTtlMs: number;
  /** Sessions expire after this much inactivity. Defaults to sessionTtlMs. */
  sessionIdleTimeoutMs?: number;
  otpTtlMs: number;
  logger?: Logger;
}

export function toPublicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    identifierMasked: user.identifierMasked,
    role: user.role,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
  };
}

/**
 * Secure login flow: normalized identifier -> authorized OTP provider ->
 * verified session. OTPs are never stored by AuthService, and only keyed
 * hashes of session tokens are persisted.
 */
export class AuthService {
  private readonly storage: Storage;
  private readonly authProvider: OtpAuthProvider;
  private readonly hasher: HashingService;
  private readonly phoneValidator: PhoneValidator;
  private readonly auditService: AuditService;
  private readonly clock: Clock;
  private readonly sessionTtlMs: number;
  private readonly sessionIdleTimeoutMs: number;
  private readonly otpTtlMs: number;
  private readonly logger: Logger | undefined;

  constructor(options: AuthServiceOptions) {
    if (!Number.isInteger(options.sessionTtlMs) || options.sessionTtlMs <= 0) {
      throw new Error('sessionTtlMs must be a positive integer.');
    }
    const idleTimeout = options.sessionIdleTimeoutMs ?? options.sessionTtlMs;
    if (!Number.isInteger(idleTimeout) || idleTimeout <= 0) {
      throw new Error('sessionIdleTimeoutMs must be a positive integer.');
    }
    if (!Number.isInteger(options.otpTtlMs) || options.otpTtlMs <= 0) {
      throw new Error('otpTtlMs must be a positive integer.');
    }
    this.storage = options.storage;
    this.authProvider = options.authProvider;
    this.hasher = options.hasher;
    this.phoneValidator = options.phoneValidator;
    this.auditService = options.auditService;
    this.clock = options.clock ?? systemClock;
    this.sessionTtlMs = options.sessionTtlMs;
    this.sessionIdleTimeoutMs = Math.min(idleTimeout, options.sessionTtlMs);
    this.otpTtlMs = options.otpTtlMs;
    this.logger = options.logger;
  }

  /**
   * Starts an OTP login. The response is intentionally identical for known and
   * unknown destinations so the endpoint cannot be used to enumerate accounts.
   */
  async requestLogin(identifier: string, context: AuthContext = {}): Promise<LoginRequestResult> {
    const normalized = normalizeLoginIdentifier(identifier, this.phoneValidator);
    const identifierHash = this.hasher.hash(normalized.identifier);
    const requestId = context.requestId ?? null;

    const sendResult = await this.authProvider.sendOtp({
      destination: normalized.identifier,
      channel: normalized.channel,
    });

    const now = this.clock();
    const fallbackExpiry = new Date(now.getTime() + this.otpTtlMs).toISOString();
    const expiresAt =
      sendResult.expiresAt && !Number.isNaN(Date.parse(sendResult.expiresAt))
        ? new Date(sendResult.expiresAt).toISOString()
        : fallbackExpiry;

    await this.auditService.record(
      'auth.otp_requested',
      `identifier:${identifierHash.slice(0, 16)}`,
      requestId,
      { channel: normalized.channel, otpProvider: this.authProvider.kind },
    );

    const result: LoginRequestResult = {
      challengeId: sendResult.challengeId,
      expiresAt,
      channel: normalized.channel,
      destinationMasked: normalized.masked,
      message:
        'If this destination can receive messages, a single-use verification code has been sent. It expires shortly.',
    };

    // Only the explicitly non-production development provider exposes the code.
    // It is delivered here because no real SMS/email transport exists locally.
    if (
      this.authProvider.kind === 'development' &&
      sendResult.developmentCode &&
      process.env.NODE_ENV !== 'production'
    ) {
      result.developmentCode = sendResult.developmentCode;
    }
    return result;
  }

  async verifyLogin(
    input: { identifier: string; challengeId: string; code: string },
    context: AuthContext = {},
  ): Promise<LoginVerifyResult> {
    const normalized = normalizeLoginIdentifier(input.identifier, this.phoneValidator);
    const challengeId = typeof input.challengeId === 'string' ? input.challengeId.trim() : '';
    if (!CHALLENGE_ID_PATTERN.test(challengeId)) {
      throw new ValidationError('challengeId is invalid.', [
        { path: 'challengeId', message: 'challengeId is invalid.' },
      ]);
    }
    const code = typeof input.code === 'string' ? input.code.trim() : '';
    if (!OTP_CODE_PATTERN.test(code)) {
      throw new ValidationError('Verification code must contain 4 to 10 digits.', [
        { path: 'code', message: 'Enter the numeric verification code.' },
      ]);
    }

    const identifierHash = this.hasher.hash(normalized.identifier);
    const requestId = context.requestId ?? null;
    const pseudonymousPrincipal = `identifier:${identifierHash.slice(0, 16)}`;

    const verification = await this.authProvider.verifyOtp({
      destination: normalized.identifier,
      challengeId,
      code,
    });
    if (!verification.verified) {
      await this.auditService.record('auth.login_failed', pseudonymousPrincipal, requestId, {
        reasonCode: 'INVALID_OTP',
        channel: normalized.channel,
      });
      throw new AuthenticationError('Invalid or expired verification code.', 'INVALID_OTP');
    }

    const now = this.clock();
    const nowIso = now.toISOString();
    const user = await this.storage.upsertUserByIdentifier({
      identifierHash,
      identifierMasked: normalized.masked,
      role: 'user',
      now: nowIso,
    });

    const token = generateOpaqueToken('cis_');
    const tokenHash = this.hasher.hash(token);
    const expiresAt = new Date(now.getTime() + this.sessionTtlMs).toISOString();
    await this.storage.createSession({
      tokenHash,
      userId: user.id,
      createdAt: nowIso,
      expiresAt,
    });

    await this.auditService.record('auth.login_succeeded', `user:${user.id}`, requestId, {
      channel: normalized.channel,
      otpProvider: this.authProvider.kind,
    });
    this.logger?.info(
      { requestId, userId: user.id, authProvider: this.authProvider.kind },
      'auth.login_succeeded',
    );

    return {
      token,
      tokenType: 'Bearer',
      expiresAt,
      user: toPublicUser(user),
    };
  }

  async authenticateSession(rawToken: string): Promise<AuthenticatedSession> {
    const invalidSession = (): AuthenticationError =>
      new AuthenticationError(
        'The session token is invalid or has expired. Please log in again.',
        'INVALID_SESSION',
      );
    if (typeof rawToken !== 'string' || !SESSION_TOKEN_PATTERN.test(rawToken)) {
      throw invalidSession();
    }
    const tokenHash = this.hasher.hash(rawToken);
    const session = await this.storage.findSessionByTokenHash(tokenHash);
    if (!session) {
      throw invalidSession();
    }
    const now = this.clock();
    const nowMs = now.getTime();
    const expiresAtMs = Date.parse(session.expiresAt);
    const lastActivityMs = Date.parse(session.lastSeenAt ?? session.createdAt);
    if (
      session.revokedAt !== null ||
      Number.isNaN(expiresAtMs) ||
      expiresAtMs <= nowMs ||
      Number.isNaN(lastActivityMs) ||
      nowMs - lastActivityMs >= this.sessionIdleTimeoutMs
    ) {
      // Persist the revocation for idle sessions so a stolen token cannot be
      // used later even if the clock or configuration changes.
      if (session.revokedAt === null) {
        await this.storage.revokeSession(tokenHash, now.toISOString()).catch(() => undefined);
      }
      throw invalidSession();
    }
    const user = await this.storage.getUserById(session.userId);
    if (!user) {
      throw invalidSession();
    }
    const touched = await this.storage.touchSession(tokenHash, now.toISOString());
    if (!touched) {
      // The session was revoked or expired concurrently.
      throw invalidSession();
    }
    return {
      user: toPublicUser(user),
      expiresAt: session.expiresAt,
      tokenHash,
    };
  }

  /** Revokes a raw session token. Idempotent for malformed or unknown tokens. */
  async logout(rawToken: string, context: AuthContext = {}): Promise<void> {
    if (typeof rawToken !== 'string' || !SESSION_TOKEN_PATTERN.test(rawToken)) {
      return;
    }
    await this.logoutBySessionHash(this.hasher.hash(rawToken), context);
  }

  /** Revokes a session by its stored keyed hash (used by the authenticated API route). */
  async logoutBySessionHash(tokenHash: string, context: AuthContext = {}): Promise<void> {
    const session = await this.storage.findSessionByTokenHash(tokenHash);
    await this.storage.revokeSession(tokenHash, this.clock().toISOString());
    if (session) {
      await this.auditService.record('auth.logout', `user:${session.userId}`, context.requestId ?? null, {});
      this.logger?.info({ requestId: context.requestId ?? null, userId: session.userId }, 'auth.logout');
    }
  }

  /** Revokes every active session for a user (optionally keeping the current one). */
  async logoutAllSessions(
    userId: number,
    options: { exceptTokenHash?: string | null; requestId?: string } = {},
  ): Promise<number> {
    const revoked = await this.storage.revokeAllUserSessions(
      userId,
      this.clock().toISOString(),
      options.exceptTokenHash ?? null,
    );
    await this.auditService.record(
      'auth.logout_all',
      `user:${userId}`,
      options.requestId ?? null,
      { revokedSessions: revoked },
    );
    this.logger?.info(
      { requestId: options.requestId ?? null, userId, revokedSessions: revoked },
      'auth.logout_all',
    );
    return revoked;
  }

  /**
   * Revokes all sessions for the user that owns a raw session token. Used by
   * the CLI "logout --all" flow. The presented token must still be a valid,
   * active session: malformed, unknown, expired, idle-expired, and already
   * revoked tokens return 0 without revoking any other session. This prevents
   * a stale local token from being used to disrupt a user's active sessions.
   */
  async logoutAllByToken(rawToken: string, context: AuthContext = {}): Promise<number> {
    if (typeof rawToken !== 'string' || !SESSION_TOKEN_PATTERN.test(rawToken)) {
      return 0;
    }
    let session: AuthenticatedSession;
    try {
      session = await this.authenticateSession(rawToken);
    } catch (error) {
      if (error instanceof AuthenticationError) {
        return 0;
      }
      throw error;
    }
    return this.logoutAllSessions(session.user.id, {
      ...(context.requestId ? { requestId: context.requestId } : {}),
    });
  }
}
