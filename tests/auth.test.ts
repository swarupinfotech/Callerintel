import { AuthService } from '../src/auth/auth.service';
import { DevelopmentOtpProvider } from '../src/auth/dev-otp.provider';
import { normalizeLoginIdentifier } from '../src/auth/identifier';
import { SqliteStorage } from '../src/database/sqlite.storage';
import { AuditService } from '../src/services/audit.service';
import { scopesForRole, type LoginRequestResult } from '../src/types/auth';
import { createFakeClock } from '../src/utils/clock';
import {
  AuthenticationError,
  ConfigurationError,
  ValidationError,
} from '../src/utils/errors';
import { HashingService } from '../src/utils/hashing';
import { PhoneValidator } from '../src/validators/phone.validator';
import { TEST_SECRET } from './helpers';

interface AuthTestContext {
  fake: ReturnType<typeof createFakeClock>;
  storage: SqliteStorage;
  hasher: HashingService;
  auditService: AuditService;
  authService: AuthService;
  otpProvider: DevelopmentOtpProvider;
}

async function setup(
  overrides: { sessionTtlMs?: number; otpTtlMs?: number; maxAttempts?: number } = {},
): Promise<AuthTestContext> {
  const fake = createFakeClock('2026-03-01T10:00:00.000Z');
  const storage = new SqliteStorage({ path: ':memory:' });
  await storage.init();
  const hasher = new HashingService(TEST_SECRET);
  const auditService = new AuditService({ storage, retentionDays: 90, clock: fake.clock });
  let challengeCounter = 0;
  let codeCounter = 0;
  const otpProvider = new DevelopmentOtpProvider({
    clock: fake.clock,
    maxAttempts: overrides.maxAttempts ?? 3,
    ttlMs: overrides.otpTtlMs ?? 300_000,
    // Deterministic codes: 100001, 100002, ... (unique per challenge).
    generateCode: () => String(100_000 + (codeCounter += 1)),
    generateChallengeId: () => `challenge-${(challengeCounter += 1)}`,
  });
  const authService = new AuthService({
    storage,
    authProvider: otpProvider,
    hasher,
    phoneValidator: new PhoneValidator('IN'),
    auditService,
    clock: fake.clock,
    sessionTtlMs: overrides.sessionTtlMs ?? 3_600_000,
    otpTtlMs: overrides.otpTtlMs ?? 300_000,
  });
  return { fake, storage, hasher, auditService, authService, otpProvider };
}

async function allAuditText(storage: SqliteStorage, now: string): Promise<string> {
  const page = await storage.listAuditEvents({ limit: 100, offset: 0, now });
  return JSON.stringify(page.items);
}

describe('AuthService OTP login', () => {
  let context: AuthTestContext;

  beforeEach(async () => {
    context = await setup();
  });

  afterEach(async () => {
    await context.storage.close();
  });

  it('completes the OTP flow and stores only keyed hashes of tokens', async () => {
    const { authService, storage, hasher, fake } = context;

    const login = await authService.requestLogin('+91 98765 43210', { requestId: 'req-login-1' });
    expect(login).toMatchObject({
      challengeId: 'challenge-1',
      channel: 'sms',
      destinationMasked: '+91******3210',
      expiresAt: '2026-03-01T10:05:00.000Z',
      developmentCode: '100001',
    });
    expect(login.message).toMatch(/verification code/i);

    await expect(
      authService.verifyLogin(
        { identifier: '+919876543210', challengeId: login.challengeId, code: '999999' },
        { requestId: 'req-login-1' },
      ),
    ).rejects.toMatchObject({ name: 'AuthenticationError', code: 'INVALID_OTP', statusCode: 401 });

    const verified = await authService.verifyLogin(
      { identifier: '+919876543210', challengeId: login.challengeId, code: login.developmentCode as string },
      { requestId: 'req-login-1' },
    );
    expect(verified.token).toMatch(/^cis_[A-Za-z0-9_-]{32,}$/);
    expect(verified.tokenType).toBe('Bearer');
    expect(verified.expiresAt).toBe('2026-03-01T11:00:00.000Z');
    expect(verified.user).toEqual({
      id: 1,
      identifierMasked: '+91******3210',
      role: 'user',
      createdAt: '2026-03-01T10:00:00.000Z',
      lastLoginAt: '2026-03-01T10:00:00.000Z',
    });

    // Session lookup uses a keyed token hash; the raw token is never stored.
    const session = await authService.authenticateSession(verified.token);
    expect(session.tokenHash).toBe(hasher.hash(verified.token));
    expect(session.user.id).toBe(1);
    expect(await storage.findSessionByTokenHash(verified.token)).toBeNull();
    expect(await storage.findSessionByTokenHash(hasher.hash(verified.token))).toMatchObject({
      tokenHash: hasher.hash(verified.token),
      userId: 1,
      expiresAt: '2026-03-01T11:00:00.000Z',
      revokedAt: null,
    });

    const auditText = await allAuditText(storage, fake.clock().toISOString());
    expect(auditText).toContain('auth.otp_requested');
    expect(auditText).toContain('auth.login_failed');
    expect(auditText).toContain('auth.login_succeeded');
    expect(auditText).toContain('INVALID_OTP');
    expect(auditText).not.toContain(verified.token);
    expect(auditText).not.toContain(hasher.hash(verified.token));
    expect(auditText).not.toContain(login.developmentCode as string);
    expect(auditText).not.toContain('+919876543210');
    expect(auditText).not.toContain('9876543210');
  });

  it('makes OTP codes single-use, attempt-limited, and destination-bound', async () => {
    const { authService } = context;

    // Single use
    const first = await authService.requestLogin('+919876543210');
    await authService.verifyLogin({
      identifier: '+919876543210',
      challengeId: first.challengeId,
      code: first.developmentCode as string,
    });
    await expect(
      authService.verifyLogin({
        identifier: '+919876543210',
        challengeId: first.challengeId,
        code: first.developmentCode as string,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_OTP' });

    // Destination-bound: the same code cannot be redeemed for another identifier
    const second = await authService.requestLogin('+919876543210');
    await expect(
      authService.verifyLogin({
        identifier: '+919876543211',
        challengeId: second.challengeId,
        code: second.developmentCode as string,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_OTP' });

    // Attempt limit (3): the challenge is destroyed after three failures
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(
        authService.verifyLogin({
          identifier: '+919876543210',
          challengeId: second.challengeId,
          code: '000000',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_OTP' });
    }
    await expect(
      authService.verifyLogin({
        identifier: '+919876543210',
        challengeId: second.challengeId,
        code: second.developmentCode as string,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_OTP' });

    // A fresh challenge still works.
    const third = await authService.requestLogin('+919876543210');
    await expect(
      authService.verifyLogin({
        identifier: ' +91 98765 43210 ',
        challengeId: third.challengeId,
        code: ` ${third.developmentCode as string} `,
      }),
    ).resolves.toMatchObject({ tokenType: 'Bearer' });
  });

  it('expires OTP challenges', async () => {
    const { authService, fake } = context;
    const login = await authService.requestLogin('+919876543210');
    fake.advance(300_000);
    await expect(
      authService.verifyLogin({
        identifier: '+919876543210',
        challengeId: login.challengeId,
        code: login.developmentCode as string,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_OTP' });

    const fresh = await authService.requestLogin('+919876543210');
    fake.advance(299_999);
    await expect(
      authService.verifyLogin({
        identifier: '+919876543210',
        challengeId: fresh.challengeId,
        code: fresh.developmentCode as string,
      }),
    ).resolves.toMatchObject({ tokenType: 'Bearer' });
  });

  it('normalizes email identifiers and reuses the same user across logins', async () => {
    const { authService, storage, fake } = context;

    const first = await authService.requestLogin('  User@Example.TEST  ');
    expect(first).toMatchObject({ channel: 'email', destinationMasked: 'u***@example.test' });
    const firstVerify = await authService.verifyLogin({
      identifier: 'USER@example.test',
      challengeId: first.challengeId,
      code: first.developmentCode as string,
    });
    expect(firstVerify.user.id).toBe(1);

    fake.advance(60_000);
    const second = await authService.requestLogin('user@example.test');
    expect(second.challengeId).not.toBe(first.challengeId);
    const secondVerify = await authService.verifyLogin({
      identifier: 'user@example.test',
      challengeId: second.challengeId,
      code: second.developmentCode as string,
    });
    expect(secondVerify.user).toMatchObject({
      id: 1,
      identifierMasked: 'u***@example.test',
      createdAt: '2026-03-01T10:00:00.000Z',
      lastLoginAt: '2026-03-01T10:01:00.000Z',
    });
    // Both sessions remain valid independently.
    await expect(authService.authenticateSession(firstVerify.token)).resolves.toMatchObject({ user: { id: 1 } });
    await expect(authService.authenticateSession(secondVerify.token)).resolves.toMatchObject({ user: { id: 1 } });
    expect(await storage.listAuditEvents({ limit: 100, offset: 0, now: fake.clock().toISOString() })).toMatchObject({
      total: 4,
    });
  });

  it('accepts national phone input relative to the configured default country', async () => {
    const { authService } = context;
    const login = await authService.requestLogin('9876543210');
    expect(login).toMatchObject({ channel: 'sms', destinationMasked: '+91******3210' });
    const verified = await authService.verifyLogin({
      identifier: '+919876543210',
      challengeId: login.challengeId,
      code: login.developmentCode as string,
    });
    expect(verified.user.identifierMasked).toBe('+91******3210');
  });

  it('maps the same phone number written in different formats to one account', async () => {
    const { authService } = context;
    const first = await authService.requestLogin('+91 (98765) 43210');
    const firstVerify = await authService.verifyLogin({
      identifier: '+91 (98765) 43210',
      challengeId: first.challengeId,
      code: first.developmentCode as string,
    });
    const second = await authService.requestLogin('0091 98765 43210');
    const secondVerify = await authService.verifyLogin({
      identifier: '+919876543210',
      challengeId: second.challengeId,
      code: second.developmentCode as string,
    });
    expect(secondVerify.user.id).toBe(firstVerify.user.id);
  });

  it('gives identical response shapes for known and unknown destinations', async () => {
    const { authService } = context;
    const known = await authService.requestLogin('known@example.test');
    await authService.verifyLogin({
      identifier: 'known@example.test',
      challengeId: known.challengeId,
      code: known.developmentCode as string,
    });
    const again = await authService.requestLogin('known@example.test');
    const unknown = await authService.requestLogin('unknown@example.test');

    expect(Object.keys(again).sort()).toEqual(Object.keys(unknown).sort());
    expect(again.message).toBe(unknown.message);
    expect(again.channel).toBe(unknown.channel);
    expect(again.expiresAt).toBe(unknown.expiresAt);
  });

  describe('input validation', () => {
    it.each([
      'not-an-email',
      'ab',
      'a@b',
      'user@example',
      '.user@example.test',
      'user..name@example.test',
      'user name@example.test',
      '+1 555',
      '12345',
      '+1234567890123456',
    ])('rejects invalid login identifier %p', async (identifier) => {
      await expect(context.authService.requestLogin(identifier)).rejects.toBeInstanceOf(ValidationError);
    });

    it('rejects oversized identifiers', async () => {
      await expect(context.authService.requestLogin(`${'a'.repeat(250)}@example.test`)).rejects.toBeInstanceOf(
        ValidationError,
      );
      await expect(context.authService.requestLogin('a'.repeat(300))).rejects.toBeInstanceOf(ValidationError);
    });

    it('validates challenge IDs and OTP codes before calling the provider', async () => {
      const verify = context.authService.verifyLogin.bind(context.authService);
      await expect(verify({ identifier: 'user@example.test', challengeId: 'bad id!', code: '123456' })).rejects.toBeInstanceOf(
        ValidationError,
      );
      await expect(verify({ identifier: 'user@example.test', challengeId: '', code: '123456' })).rejects.toBeInstanceOf(
        ValidationError,
      );
      await expect(verify({ identifier: 'user@example.test', challengeId: 'challenge-1', code: 'abcdef' })).rejects.toBeInstanceOf(
        ValidationError,
      );
      await expect(verify({ identifier: 'user@example.test', challengeId: 'challenge-1', code: '123' })).rejects.toBeInstanceOf(
        ValidationError,
      );
      await expect(verify({ identifier: 'user@example.test', challengeId: 'challenge-1', code: '12345678901' })).rejects.toBeInstanceOf(
        ValidationError,
      );
    });

    it('normalizes login identifiers directly', () => {
      const validator = new PhoneValidator('IN');
      expect(normalizeLoginIdentifier(' User@Example.Test ', validator)).toEqual({
        identifier: 'user@example.test',
        channel: 'email',
        masked: 'u***@example.test',
      });
      expect(normalizeLoginIdentifier('98765 43210', validator)).toEqual({
        identifier: '+919876543210',
        channel: 'sms',
        masked: '+91******3210',
      });
      expect(() => normalizeLoginIdentifier(42 as unknown as string, validator)).toThrow(ValidationError);
    });
  });

  it('hides development codes and refuses the dev provider in production', async () => {
    const { authService } = context;
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(() => new DevelopmentOtpProvider()).toThrow(ConfigurationError);
      const login: LoginRequestResult = await authService.requestLogin('user@example.test');
      expect(login.developmentCode).toBeUndefined();
      expect('developmentCode' in login).toBe(false);
    } finally {
      if (previous === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previous;
      }
    }
  });
});

describe('AuthService sessions and logout', () => {
  let context: AuthTestContext;

  beforeEach(async () => {
    context = await setup({ sessionTtlMs: 60_000 });
  });

  afterEach(async () => {
    await context.storage.close();
  });

  async function login(identifier = 'user@example.test'): Promise<{ token: string; userId: number }> {
    const request = await context.authService.requestLogin(identifier);
    const verified = await context.authService.verifyLogin({
      identifier,
      challengeId: request.challengeId,
      code: request.developmentCode as string,
    });
    return { token: verified.token, userId: verified.user.id };
  }

  it('rejects expired sessions', async () => {
    const { token } = await login();
    await expect(context.authService.authenticateSession(token)).resolves.toMatchObject({ user: { id: 1 } });

    context.fake.advance(59_999);
    await expect(context.authService.authenticateSession(token)).resolves.toMatchObject({ user: { id: 1 } });

    context.fake.advance(1);
    await expect(context.authService.authenticateSession(token)).rejects.toMatchObject({
      code: 'INVALID_SESSION',
      statusCode: 401,
    });
  });

  it('revokes sessions on logout and is idempotent for unknown tokens', async () => {
    const { authService, fake, storage } = context;
    const first = await login();
    const second = await login();

    await authService.authenticateSession(first.token);
    await authService.logout(first.token, { requestId: 'req-logout' });
    await expect(authService.authenticateSession(first.token)).rejects.toMatchObject({ code: 'INVALID_SESSION' });
    // Logging out one session leaves other sessions of the same user intact.
    await expect(authService.authenticateSession(second.token)).resolves.toMatchObject({ user: { id: 1 } });

    // Other token formats and unknown tokens are ignored safely.
    await expect(authService.logout('not-a-session-token')).resolves.toBeUndefined();
    await expect(authService.logout(`cis_${'A'.repeat(43)}`)).resolves.toBeUndefined();

    const audit = await storage.listAuditEvents({ limit: 100, offset: 0, now: fake.clock().toISOString() });
    const logoutEvents = audit.items.filter((event) => event.eventType === 'auth.logout');
    expect(logoutEvents).toHaveLength(1);
    expect(logoutEvents[0]).toMatchObject({ principalId: 'user:1', requestId: 'req-logout', detail: {} });
  });

  it('revokes by stored session hash and logs out by hash', async () => {
    const { authService } = context;
    const { token } = await login();
    const session = await authService.authenticateSession(token);
    await authService.logoutBySessionHash(session.tokenHash, { requestId: 'req-hash-logout' });
    await expect(authService.authenticateSession(token)).rejects.toMatchObject({ code: 'INVALID_SESSION' });
  });

  it.each([
    'garbage',
    'cis_short',
    `cis_${'!'.repeat(43)}`,
    'Bearer cis_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
  ])('rejects malformed session token %p', async (token) => {
    await expect(context.authService.authenticateSession(token)).rejects.toMatchObject({
      name: 'AuthenticationError',
      code: 'INVALID_SESSION',
    });
  });

  it('rejects a well-formed but unknown session token', async () => {
    await expect(
      context.authService.authenticateSession('cis_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'),
    ).rejects.toMatchObject({ code: 'INVALID_SESSION' });
  });

  it('returns role scopes', () => {
    expect(scopesForRole('user')).toEqual(['search', 'bulk', 'history']);
    expect(scopesForRole('admin')).toEqual(['search', 'bulk', 'history', 'admin']);
  });

  it('keeps sessions valid and independent across users', async () => {
    const { authService, hasher } = context;
    const first = await login('first@example.test');
    const second = await login('second@example.test');
    expect(first.userId).toBe(1);
    expect(second.userId).toBe(2);
    const firstSession = await authService.authenticateSession(first.token);
    expect(firstSession.tokenHash).toBe(hasher.hash(first.token));
    expect(firstSession.user.id).toBe(1);
    await expect(authService.authenticateSession(second.token)).resolves.toMatchObject({ user: { id: 2 } });
    // Authenticating one user's session does not affect another's.
    await expect(authService.authenticateSession(first.token)).resolves.toMatchObject({ user: { id: 1 } });
  });
});
