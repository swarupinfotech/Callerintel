import { Router, type Request, type Response } from 'express';
import {
  accountRegisterSchema,
  loginRequestSchema,
  parseInput,
  passwordForgotSchema,
  passwordLoginSchema,
  passwordMfaVerifySchema,
  passwordResetSchema,
  resendVerificationSchema,
  verifyEmailSchema,
  verifyOtpRequestSchema,
} from '../../validators/schemas';
import { formatFromQuery, type RouteDependencies } from '../route-dependencies';
import { sendFormattedSuccess } from '../respond';

export function createAuthRouter(deps: RouteDependencies): Router {
  const router = Router();
  const { runtime } = deps;

  const respond = <T>(
    res: Response,
    req: Parameters<Parameters<Router['post']>[1]>[0],
    status: number,
    data: T,
  ): void => {
    res.setHeader('Cache-Control', 'no-store');
    sendFormattedSuccess(res, {
      status,
      data,
      format: formatFromQuery(req),
      requestId: req.requestId,
      timestamp: runtime.clock().toISOString(),
    });
  };

  // ---- One-time-code login (email or phone) ----

  router.post('/login', deps.authRateLimit, async (req, res) => {
    const format = formatFromQuery(req);
    const body = parseInput(loginRequestSchema, req.body);
    const result = await runtime.authService.requestLogin(body.identifier, {
      requestId: req.requestId,
    });
    sendFormattedSuccess(res, {
      status: 200,
      data: result,
      format,
      requestId: req.requestId,
      timestamp: runtime.clock().toISOString(),
    });
  });

  router.post('/verify-otp', deps.authRateLimit, async (req, res) => {
    const format = formatFromQuery(req);
    const body = parseInput(verifyOtpRequestSchema, req.body);
    const result = await runtime.authService.verifyLogin(body, {
      requestId: req.requestId,
    });
    res.setHeader('Cache-Control', 'no-store');
    sendFormattedSuccess(res, {
      status: 200,
      data: result,
      format,
      requestId: req.requestId,
      timestamp: runtime.clock().toISOString(),
    });
  });

  router.post('/logout', deps.authenticate, deps.requireUserSession, async (req, res) => {
    const format = formatFromQuery(req);
    const auth = req.auth;
    if (!auth?.sessionHash) {
      // requireUserSession guarantees this, so this is only a type refinement.
      throw new Error('Authenticated session context is missing.');
    }
    await runtime.authService.logoutBySessionHash(auth.sessionHash, {
      requestId: req.requestId,
    });
    sendFormattedSuccess(res, {
      status: 200,
      data: { message: 'Logged out successfully.' },
      format,
      requestId: req.requestId,
      timestamp: runtime.clock().toISOString(),
    });
  });

  router.post('/logout-all', deps.authenticate, deps.requireUserSession, async (req, res) => {
    const format = formatFromQuery(req);
    const auth = req.auth;
    if (!auth?.userId) {
      // requireUserSession guarantees a user principal, so this is a type refinement.
      throw new Error('Authenticated session context is missing.');
    }
    const revokedSessions = await runtime.authService.logoutAllSessions(auth.userId, {
      requestId: req.requestId,
    });
    sendFormattedSuccess(res, {
      status: 200,
      data: { message: 'All sessions have been logged out.', revokedSessions },
      format,
      requestId: req.requestId,
      timestamp: runtime.clock().toISOString(),
    });
  });

  // ---- SaaS email + password accounts ----

  /** Creates an account and sends a verification link. Response is identical for existing addresses. */
  router.post('/register', deps.authRateLimit, async (req, res) => {
    const body = parseInput(accountRegisterSchema, req.body);
    const result = await runtime.accountService.register(body, { requestId: req.requestId });
    respond(res, req, 202, result);
  });

  /** Consumes a single-use email verification token. */
  router.post('/verify-email', deps.authRateLimit, async (req, res) => {
    const body = parseInput(verifyEmailSchema, req.body);
    const result = await runtime.accountService.verifyEmail(body.token, {
      requestId: req.requestId,
    });
    respond(res, req, 200, { message: result.message });
  });

  /** Re-sends a verification link. Generic response for unknown/unverified addresses. */
  router.post('/resend-verification', deps.authRateLimit, async (req, res) => {
    const body = parseInput(resendVerificationSchema, req.body);
    const result = await runtime.accountService.resendVerification(body.email, {
      requestId: req.requestId,
    });
    respond(res, req, 202, result);
  });

  /**
   * Session attribution context. The raw client IP is never stored; only a
   * keyed hash and a truncated User-Agent are attached to the session.
   */
  const deviceContext = (req: Request): {
    requestId: string;
    userAgent?: string;
    ipHash?: string;
  } => {
    const userAgent = req.header('user-agent');
    const ip = req.ip ?? req.socket.remoteAddress ?? '';
    const ipHash = ip.length > 0 ? runtime.hasher.shortHash(`client-ip:${ip}`, 32) : undefined;
    return {
      requestId: req.requestId,
      ...(userAgent ? { userAgent } : {}),
      ...(ipHash ? { ipHash } : {}),
    };
  };

  /**
   * Signs in a verified email account. Returns a bearer session token, or an
   * MFA challenge when the account has TOTP MFA enabled.
   */
  router.post('/password/login', deps.authRateLimit, async (req, res) => {
    const body = parseInput(passwordLoginSchema, req.body);
    const result = await runtime.accountService.loginWithPassword(body, deviceContext(req));
    respond(res, req, 200, result);
  });

  /** Completes an MFA-gated password login with a TOTP or recovery code. */
  router.post('/password/mfa/verify', deps.authRateLimit, async (req, res) => {
    const body = parseInput(passwordMfaVerifySchema, req.body);
    const result = await runtime.accountService.completeMfaLogin(body, deviceContext(req));
    respond(res, req, 200, result);
  });

  /** Starts a password reset. Generic response for unknown addresses. */
  router.post('/password/forgot', deps.authRateLimit, async (req, res) => {
    const body = parseInput(passwordForgotSchema, req.body);
    const result = await runtime.accountService.requestPasswordReset(body.email, {
      requestId: req.requestId,
    });
    respond(res, req, 202, result);
  });

  /** Consumes a reset token, changes the password, and revokes every session. */
  router.post('/password/reset', deps.authRateLimit, async (req, res) => {
    const body = parseInput(passwordResetSchema, req.body);
    const result = await runtime.accountService.resetPassword(body, {
      requestId: req.requestId,
    });
    respond(res, req, 200, result);
  });

  return router;
}
