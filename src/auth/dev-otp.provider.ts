import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { ConfigurationError } from '../utils/errors';
import { systemClock, type Clock } from '../utils/clock';
import type {
  OtpAuthProvider,
  OtpSendRequest,
  OtpSendResult,
  OtpVerifyRequest,
  OtpVerifyResult,
} from './auth-provider.interface';

export interface DevelopmentOtpProviderOptions {
  name?: string;
  ttlMs?: number;
  maxAttempts?: number;
  clock?: Clock;
  /** Test seam only; production uses cryptographically random digits. */
  generateCode?: () => string;
  generateChallengeId?: () => string;
}

interface DevelopmentChallenge {
  destination: string;
  salt: string;
  codeHash: Buffer;
  expiresAt: number;
  attempts: number;
}

function hashCode(salt: string, code: string): Buffer {
  return createHash('sha256').update(`${salt}:${code}`, 'utf8').digest();
}

/**
 * Local-development OTP provider. It generates a random OTP, verifies it with
 * a one-time, attempt-limited, constant-time check, and returns the code to the
 * caller as "developmentCode" because no SMS/email transport is configured.
 *
 * This is a development stand-in, not a bypass: production configuration
 * rejects it, and it refuses to start when NODE_ENV=production.
 */
export class DevelopmentOtpProvider implements OtpAuthProvider {
  readonly name: string;
  readonly kind = 'development' as const;
  private readonly ttlMs: number;
  private readonly maxAttempts: number;
  private readonly clock: Clock;
  private readonly generateCode: () => string;
  private readonly generateChallengeId: () => string;
  private readonly challenges = new Map<string, DevelopmentChallenge>();

  constructor(options: DevelopmentOtpProviderOptions = {}) {
    if (process.env.NODE_ENV === 'production') {
      throw new ConfigurationError('The development OTP provider cannot be used when NODE_ENV=production.');
    }
    this.name = options.name ?? 'development-otp';
    this.ttlMs = options.ttlMs ?? 5 * 60_000;
    this.maxAttempts = options.maxAttempts ?? 5;
    if (!Number.isInteger(this.ttlMs) || this.ttlMs <= 0) {
      throw new ConfigurationError('Development OTP ttlMs must be a positive integer.');
    }
    if (!Number.isInteger(this.maxAttempts) || this.maxAttempts < 1) {
      throw new ConfigurationError('Development OTP maxAttempts must be a positive integer.');
    }
    this.clock = options.clock ?? systemClock;
    this.generateCode = options.generateCode ?? (() => String(randomInt(0, 1_000_000)).padStart(6, '0'));
    this.generateChallengeId = options.generateChallengeId ?? (() => randomUUID());
  }

  async sendOtp(input: OtpSendRequest): Promise<OtpSendResult> {
    this.purgeExpired();
    const code = this.generateCode();
    if (!/^\d{4,10}$/.test(code)) {
      throw new Error('Development OTP generator must produce 4 to 10 digits.');
    }
    const challengeId = this.generateChallengeId();
    const salt = randomBytes(16).toString('hex');
    const expiresAtMs = this.clock().getTime() + this.ttlMs;
    this.challenges.set(challengeId, {
      destination: input.destination,
      salt,
      codeHash: hashCode(salt, code),
      expiresAt: expiresAtMs,
      attempts: 0,
    });
    return {
      challengeId,
      expiresAt: new Date(expiresAtMs).toISOString(),
      developmentCode: code,
    };
  }

  async verifyOtp(input: OtpVerifyRequest): Promise<OtpVerifyResult> {
    const challenge = this.challenges.get(input.challengeId);
    if (!challenge) {
      return { verified: false };
    }
    if (challenge.expiresAt <= this.clock().getTime()) {
      this.challenges.delete(input.challengeId);
      return { verified: false };
    }

    const matchesDestination = challenge.destination === input.destination;
    const candidate = hashCode(challenge.salt, input.code);
    const codeMatches = candidate.length === challenge.codeHash.length && timingSafeEqual(candidate, challenge.codeHash);

    if (!matchesDestination || !codeMatches) {
      challenge.attempts += 1;
      if (challenge.attempts >= this.maxAttempts) {
        this.challenges.delete(input.challengeId);
      }
      return { verified: false };
    }

    // One-time use: remove before returning success.
    this.challenges.delete(input.challengeId);
    return { verified: true };
  }

  private purgeExpired(): void {
    const now = this.clock().getTime();
    for (const [challengeId, challenge] of this.challenges) {
      if (challenge.expiresAt <= now) {
        this.challenges.delete(challengeId);
      }
    }
  }
}
