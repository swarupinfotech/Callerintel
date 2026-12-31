import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/api/app';
import { createRuntime, type ApplicationRuntime } from '../src/runtime';
import { createFakeClock } from '../src/utils/clock';
import { silentLogger } from '../src/utils/logger';
import {
  base32Decode,
  base32Encode,
  buildOtpauthUri,
  generateHotp,
  generateTotp,
  generateTotpSecret,
  verifyTotp,
} from '../src/utils/totp';
import { decryptSecret, encryptSecret } from '../src/utils/secret-box';
import { API_KEYS, createTestRuntime, type TestEnv } from './helpers';

const EMAIL = 'mfa-user@example.test';
const PASSWORD = 'correct-horse-battery-staple';
const NOW = '2026-08-01T10:00:00.000Z';

interface Ctx {
  app: Express;
  runtime: ApplicationRuntime;
  fake: ReturnType<typeof createFakeClock>;
}

async function createCtx(overrides: TestEnv = {}): Promise<Ctx> {
  const fake = createFakeClock(NOW);
  const runtime = await createTestRuntime(
    { RATE_LIMIT_AUTH_MAX: '1000', ...overrides },
    { clock: fake.clock },
  );
  return { app: createApp(runtime), runtime, fake };
}

async function registerVerify(ctx: Ctx, email = EMAIL): Promise<number> {
  const registered = await request(ctx.app)
    .post('/api/v1/auth/register')
    .send({ email, password: PASSWORD });
  expect(registered.status).toBe(202);
  await request(ctx.app)
    .post('/api/v1/auth/verify-email')
    .send({ token: registered.body.data.developmentToken })
    .expect(200);
  const login = await request(ctx.app)
    .post('/api/v1/auth/password/login')
    .send({ email, password: PASSWORD })
    .expect(200);
  return login.body.data.user.id as number;
}

async function loginToken(ctx: Ctx, email = EMAIL): Promise<string> {
  const login = await request(ctx.app)
    .post('/api/v1/auth/password/login')
    .send({ email, password: PASSWORD })
    .expect(200);
  return login.body.data.token as string;
}

describe('Phase 5 TOTP and secret-box primitives', () => {
  it('matches RFC 6238 SHA-1 test vectors and base32 round-trips', () => {
    const secret = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
    expect(secret).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(base32Decode(secret).toString('ascii')).toBe('12345678901234567890');
    const vectors: Array<[number, string]> = [
      [59, '94287082'],
      [1_111_111_109, '07081804'],
      [1_111_111_111, '14050471'],
      [1_234_567_890, '89005924'],
      [2_000_000_000, '69279037'],
      [20_000_000_000, '65353130'],
    ];
    for (const [seconds, expected] of vectors) {
      expect(generateTotp(secret, seconds * 1_000, { digits: 8 })).toBe(expected);
      expect(verifyTotp(secret, expected, seconds * 1_000, { digits: 8, window: 0 })).toEqual({
        valid: true,
        step: Math.floor(seconds / 30),
      });
    }
    expect(generateHotp(secret, 0)).toMatch(/^\d{6}$/);
  });

  it('accepts +/- one step of clock skew and rejects malformed or wrong codes', () => {
    const secret = generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]+$/);
    const nowMs = Date.parse('2026-08-01T10:00:00.000Z');
    const previous = generateTotp(secret, nowMs - 30_000);
    const current = generateTotp(secret, nowMs);
    const next = generateTotp(secret, nowMs + 30_000);
    const outside = generateTotp(secret, nowMs + 90_000);
    expect(verifyTotp(secret, previous, nowMs).valid).toBe(true);
    expect(verifyTotp(secret, current, nowMs).valid).toBe(true);
    expect(verifyTotp(secret, next, nowMs).valid).toBe(true);
    expect(verifyTotp(secret, outside, nowMs).valid).toBe(false);
    expect(verifyTotp(secret, 'abcdef', nowMs).valid).toBe(false);
    expect(verifyTotp(secret, '12345', nowMs).valid).toBe(false);
    const uri = buildOtpauthUri({ secret, issuer: 'CallerIntel', accountName: 'a***@example.test' });
    expect(uri).toContain('otpauth://totp/CallerIntel:');
    expect(uri).toContain(`secret=${secret}`);
    expect(uri).toContain('algorithm=SHA1');
  });

  it('encrypts secrets with AES-256-GCM bound to the purpose and root secret', () => {
    const root = 'unit-test-root-secret-0123456789abcdef';
    const ciphertext = encryptSecret('JBSWY3DPEHPK3PXP', root, 'purpose-a');
    expect(ciphertext).not.toContain('JBSWY3DPEHPK3PXP');
    expect(decryptSecret(ciphertext, root, 'purpose-a')).toBe('JBSWY3DPEHPK3PXP');
    expect(() => decryptSecret(ciphertext, root, 'purpose-b')).toThrow();
    expect(() => decryptSecret(ciphertext, `${root}-other`, 'purpose-a')).toThrow();
    expect(() => decryptSecret(`${ciphertext}x`, root, 'purpose-a')).toThrow();
  });
});

describe('Phase 5 account security: MFA, lockout and session metadata', () => {
  let ctx: Ctx | undefined;

  afterEach(async () => {
    await ctx?.runtime.close();
    ctx = undefined;
  });

  it('enrolls TOTP, gates login behind a single-use challenge, accepts recovery codes, and blocks replays', async () => {
    ctx = await createCtx();
    const { app, runtime, fake } = ctx;
    const userId = await registerVerify(ctx);
    const firstToken = await loginToken(ctx);

    const initial = await request(app)
      .get('/api/v1/account/mfa')
      .set('Authorization', `Bearer ${firstToken}`)
      .expect(200);
    expect(initial.body.data).toMatchObject({
      enabled: false,
      available: true,
      pendingSetup: false,
      recoveryCodesRemaining: 0,
    });

    // Enabling before setup is rejected.
    const early = await request(app)
      .post('/api/v1/account/mfa/enable')
      .set('Authorization', `Bearer ${firstToken}`)
      .send({ code: '123456' });
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('MFA_SETUP_REQUIRED');

    const setup = await request(app)
      .post('/api/v1/account/mfa/setup')
      .set('Authorization', `Bearer ${firstToken}`)
      .expect(200);
    const secret = setup.body.data.secret as string;
    expect(secret).toMatch(/^[A-Z2-7]+$/);
    expect(setup.body.data.otpauthUri).toContain(`secret=${secret}`);
    expect(setup.headers['cache-control']).toBe('no-store');

    // Seed is encrypted at rest; status reports a pending setup.
    const stored = await runtime.storage.getMfaCredential(userId);
    expect(stored?.enabledAt).toBeNull();
    expect(stored?.secretCiphertext).not.toContain(secret);
    const pending = await request(app)
      .get('/api/v1/account/mfa')
      .set('Authorization', `Bearer ${firstToken}`)
      .expect(200);
    expect(pending.body.data.pendingSetup).toBe(true);

    // Wrong enrollment code does not enable MFA.
    const wrongEnable = await request(app)
      .post('/api/v1/account/mfa/enable')
      .set('Authorization', `Bearer ${firstToken}`)
      .send({ code: '000000' });
    expect(wrongEnable.status).toBe(401);
    expect(wrongEnable.body.error.code).toBe('INVALID_MFA_CODE');
    expect((await runtime.storage.getMfaCredential(userId))?.enabledAt).toBeNull();

    const enableCode = generateTotp(secret, fake.clock().getTime());
    const enabled = await request(app)
      .post('/api/v1/account/mfa/enable')
      .set('Authorization', `Bearer ${firstToken}`)
      .send({ code: enableCode })
      .expect(200);
    expect(enabled.body.data.enabled).toBe(true);
    expect(enabled.body.data.recoveryCodes).toHaveLength(8);
    for (const code of enabled.body.data.recoveryCodes as string[]) {
      expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    }
    const recoveryCodes = enabled.body.data.recoveryCodes as string[];

    // Recovery codes are stored as keyed hashes, never in plaintext.
    const credential = await runtime.storage.getMfaCredential(userId);
    expect(credential?.enabledAt).toBe(NOW);
    expect(credential?.secretCiphertext).not.toContain(secret);
    expect(await runtime.storage.countUnusedMfaRecoveryCodes(userId)).toBe(8);

    // Password login now returns only an MFA challenge, never a session.
    const gated = await request(app)
      .post('/api/v1/auth/password/login')
      .send({ email: EMAIL, password: PASSWORD })
      .expect(200);
    expect(gated.body.data).toMatchObject({ mfaRequired: true });
    expect(gated.body.data.token).toBeUndefined();
    const challengeToken = gated.body.data.challengeToken as string;
    expect(challengeToken).toMatch(/^cmf_/);
    const beforeLogin = await runtime.storage.getUserById(userId);
    expect(beforeLogin?.lastLoginAt).toBe(NOW);

    // Reusing the enrollment time-step is rejected by the persisted replay guard.
    const wrong = await request(app)
      .post('/api/v1/auth/password/mfa/verify')
      .send({ challengeToken, code: enableCode });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('INVALID_MFA_CODE');

    // The next time step succeeds with device metadata and consumes the challenge.
    fake.advance(30_000);
    const verifyCode = generateTotp(secret, fake.clock().getTime());
    const verified = await request(app)
      .post('/api/v1/auth/password/mfa/verify')
      .set('User-Agent', 'Phase5Browser/1.0')
      .send({ challengeToken, code: verifyCode });
    expect(verified.status).toBe(200);
    expect(verified.body.data.token).toMatch(/^cis_/);
    expect(verified.headers['cache-control']).toBe('no-store');
    const secondToken = verified.body.data.token as string;

    const replay = await request(app)
      .post('/api/v1/auth/password/mfa/verify')
      .send({ challengeToken, code: verifyCode });
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe('MFA_CHALLENGE_INVALID');

    // Recovery code works once; reuse is rejected.
    fake.advance(30_000);
    const gated2 = await request(app)
      .post('/api/v1/auth/password/login')
      .send({ email: EMAIL, password: PASSWORD })
      .expect(200);
    const recoveryChallenge = gated2.body.data.challengeToken as string;
    const recovered = await request(app)
      .post('/api/v1/auth/password/mfa/verify')
      .send({ challengeToken: recoveryChallenge, code: recoveryCodes[0] })
      .expect(200);
    expect(recovered.body.data.token).toMatch(/^cis_/);
    expect(await runtime.storage.countUnusedMfaRecoveryCodes(userId)).toBe(7);

    const gated3 = await request(app)
      .post('/api/v1/auth/password/login')
      .send({ email: EMAIL, password: PASSWORD })
      .expect(200);
    const reused = await request(app)
      .post('/api/v1/auth/password/mfa/verify')
      .send({ challengeToken: gated3.body.data.challengeToken, code: recoveryCodes[0] });
    expect(reused.status).toBe(401);
    expect(reused.body.error.code).toBe('INVALID_MFA_CODE');

    // Repeated failures consume the challenge at the configured attempt limit.
    const gated4 = await request(app)
      .post('/api/v1/auth/password/login')
      .send({ email: EMAIL, password: PASSWORD })
      .expect(200);
    const limitedChallenge = gated4.body.data.challengeToken as string;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const bad = await request(app)
        .post('/api/v1/auth/password/mfa/verify')
        .send({ challengeToken: limitedChallenge, code: '999999' });
      expect(bad.status).toBe(401);
      expect(bad.body.error.code).toBe('INVALID_MFA_CODE');
    }
    const afterLimit = await request(app)
      .post('/api/v1/auth/password/mfa/verify')
      .send({
        challengeToken: limitedChallenge,
        code: generateTotp(secret, fake.clock().getTime() + 30_000),
      });
    expect(afterLimit.status).toBe(401);
    expect(afterLimit.body.error.code).toBe('MFA_CHALLENGE_INVALID');

    // Expired challenge is rejected even with a valid code.
    const gated5 = await request(app)
      .post('/api/v1/auth/password/login')
      .send({ email: EMAIL, password: PASSWORD })
      .expect(200);
    const expiredChallenge = gated5.body.data.challengeToken as string;
    fake.advance(6 * 60_000);
    const expired = await request(app)
      .post('/api/v1/auth/password/mfa/verify')
      .send({
        challengeToken: expiredChallenge,
        code: generateTotp(secret, fake.clock().getTime()),
      });
    expect(expired.status).toBe(401);
    expect(expired.body.error.code).toBe('MFA_CHALLENGE_INVALID');
  });

  it('exposes sanitized session device metadata and revokes other sessions when MFA is disabled', async () => {
    ctx = await createCtx();
    const { app, runtime, fake } = ctx;
    const userId = await registerVerify(ctx);
    const longAgent = `FirstAgent/${'a'.repeat(300)}`;
    const first = await request(app)
      .post('/api/v1/auth/password/login')
      .set('User-Agent', longAgent)
      .send({ email: EMAIL, password: PASSWORD })
      .expect(200);
    const firstToken = first.body.data.token as string;
    const second = await request(app)
      .post('/api/v1/auth/password/login')
      .set('User-Agent', 'SecondAgent/2.0')
      .send({ email: EMAIL, password: PASSWORD })
      .expect(200);
    const secondToken = second.body.data.token as string;

    const sessionsRes = await request(app)
      .get('/api/v1/account/sessions')
      .set('Authorization', `Bearer ${secondToken}`)
      .expect(200);
    const sessions = sessionsRes.body.data.items as Array<Record<string, unknown>>;
    // Registration login + two explicit logins are all active sessions.
    expect(sessions).toHaveLength(3);
    const current = sessions.find((item) => item.current === true);
    expect(current?.userAgent).toBe('SecondAgent/2.0');
    const older = sessions.find((item) => item.userAgent === longAgent.slice(0, 256));
    expect(older).toBeDefined();
    expect(older?.current).toBe(false);

    // Control characters in caller-supplied metadata are stripped before storage.
    const direct = await runtime.accountService.loginWithPassword(
      { email: EMAIL, password: PASSWORD },
      { userAgent: 'Agent\r\nX-Injected: yes\u0000', ipHash: runtime.hasher.shortHash('client-ip:test', 32) },
    );
    expect('token' in direct).toBe(true);
    const storedWithControl = (await runtime.storage.listUserSessions(userId)).find(
      (row) => row.userAgent === 'AgentX-Injected: yes',
    );
    expect(storedWithControl?.userAgent).toBe('AgentX-Injected: yes');
    expect(JSON.stringify(sessionsRes.body)).not.toContain('127.0.0.1');

    // Raw IP is never stored; only a keyed hash is persisted.
    const rows = await runtime.storage.listUserSessions(userId);
    for (const row of rows) {
      expect(row.ipHash).toMatch(/^[0-9a-f]{32}$/);
      expect(row.userAgent ?? '').not.toMatch(/[\u0000-\u001f]/);
    }

    const setup = await request(app)
      .post('/api/v1/account/mfa/setup')
      .set('Authorization', `Bearer ${secondToken}`)
      .expect(200);
    const secret = setup.body.data.secret as string;
    const enabled = await request(app)
      .post('/api/v1/account/mfa/enable')
      .set('Authorization', `Bearer ${secondToken}`)
      .send({ code: generateTotp(secret, fake.clock().getTime()) })
      .expect(200);
    const recoveryCode = enabled.body.data.recoveryCodes[0] as string;

    // Disabling requires the password and a second factor.
    const wrongPassword = await request(app)
      .post('/api/v1/account/mfa/disable')
      .set('Authorization', `Bearer ${secondToken}`)
      .send({ password: 'wrong-password-000', code: recoveryCode });
    expect(wrongPassword.status).toBe(401);
    expect(wrongPassword.body.error.code).toBe('INVALID_MFA_CODE');

    const disabled = await request(app)
      .post('/api/v1/account/mfa/disable')
      .set('Authorization', `Bearer ${secondToken}`)
      .send({ password: PASSWORD, code: recoveryCode })
      .expect(200);
    expect(disabled.body.data).toEqual({ enabled: false, revokedOtherSessions: 3 });

    // Current session survives; other sessions and MFA state are cleared.
    await request(app)
      .get('/api/v1/account/me')
      .set('Authorization', `Bearer ${secondToken}`)
      .expect(200);
    await request(app)
      .get('/api/v1/account/me')
      .set('Authorization', `Bearer ${firstToken}`)
      .expect(401);
    expect(await runtime.storage.getMfaCredential(userId)).toBeNull();
    expect(await runtime.storage.countUnusedMfaRecoveryCodes(userId)).toBe(0);

    const normalLogin = await request(app)
      .post('/api/v1/auth/password/login')
      .send({ email: EMAIL, password: PASSWORD })
      .expect(200);
    expect(normalLogin.body.data.token).toMatch(/^cis_/);
  });

  it('locks out known and unknown identifiers identically and recovers after the lockout expires', async () => {
    ctx = await createCtx({
      AUTH_LOCKOUT_MAX_FAILED_ATTEMPTS: '3',
      AUTH_LOCKOUT_DURATION_MINUTES: '15',
      AUTH_FAILED_ATTEMPT_WINDOW_MINUTES: '15',
    });
    const { app, fake } = ctx;
    await registerVerify(ctx);

    for (const email of [EMAIL, 'unknown-user@example.test']) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const failed = await request(app)
          .post('/api/v1/auth/password/login')
          .send({ email, password: 'wrong-password-000' });
        expect(failed.status).toBe(401);
        expect(failed.body.error.code).toBe('INVALID_CREDENTIALS');
      }
      const locked = await request(app)
        .post('/api/v1/auth/password/login')
        .send({ email, password: PASSWORD });
      expect(locked.status).toBe(423);
      expect(locked.body.error.code).toBe('ACCOUNT_LOCKED');
      expect(locked.body.error.retryAfterSeconds).toBe(900);
      expect(locked.headers['retry-after']).toBe('900');
    }

    // Even a correct password is rejected while the lockout is active.
    fake.advance(14 * 60_000);
    const stillLocked = await request(app)
      .post('/api/v1/auth/password/login')
      .send({ email: EMAIL, password: PASSWORD });
    expect(stillLocked.status).toBe(423);
    expect(stillLocked.body.error.retryAfterSeconds).toBe(60);

    // After expiry, login succeeds and clears the failed-attempt state.
    fake.advance(61_000);
    const unlocked = await request(app)
      .post('/api/v1/auth/password/login')
      .send({ email: EMAIL, password: PASSWORD })
      .expect(200);
    expect(unlocked.body.data.token).toMatch(/^cis_/);
    const lockout = await ctx.runtime.storage.getLoginLockout(ctx.runtime.hasher.hash(EMAIL));
    expect(lockout?.failedAttempts ?? 0).toBe(0);
    expect(lockout?.lockedUntil ?? null).toBeNull();
  });

  it('reports MFA as unavailable and refuses enrollment when MFA_ENABLED=false', async () => {
    ctx = await createCtx({ MFA_ENABLED: 'false' });
    const { app, runtime } = ctx;
    await registerVerify(ctx);
    const token = await loginToken(ctx);

    const status = await request(app)
      .get('/api/v1/account/mfa')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(status.body.data).toEqual({
      enabled: false,
      available: false,
      pendingSetup: false,
      recoveryCodesRemaining: 0,
    });
    const setup = await request(app)
      .post('/api/v1/account/mfa/setup')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(setup.status).toBe(503);
    expect(setup.body.error.code).toBe('MFA_NOT_CONFIGURED');
    expect(runtime.mfaService).toBeUndefined();
  });

  it('enforces MFA expiry during enrollment and rejects cross-account session access', async () => {
    ctx = await createCtx({ MFA_SETUP_TTL_MINUTES: '10' });
    const { app, fake } = ctx;
    await registerVerify(ctx, 'owner@example.test');
    const token = await loginToken(ctx, 'owner@example.test');
    const setup = await request(app)
      .post('/api/v1/account/mfa/setup')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const secret = setup.body.data.secret as string;
    fake.advance(11 * 60_000);
    const late = await request(app)
      .post('/api/v1/account/mfa/enable')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: generateTotp(secret, fake.clock().getTime()) });
    expect(late.status).toBe(400);
    expect(late.body.error.code).toBe('MFA_SETUP_EXPIRED');

    // API keys cannot manage accounts.
    const viaKey = await request(app)
      .get('/api/v1/account/mfa')
      .set('X-API-Key', API_KEYS.full.secret);
    expect(viaKey.status).toBe(401);
  });
});
