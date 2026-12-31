import type { RequestHandler } from 'express';
import { AuthenticationError, AuthorizationError } from '../../utils/errors';
import type { AuthService } from '../../auth/auth.service';
import type { ApiKeyAuthenticator } from '../../auth/api-key.authenticator';
import { scopesForRole, type Principal, type Scope } from '../../types/auth';

export interface AuthMiddlewareDependencies {
  apiKeyAuthenticator: ApiKeyAuthenticator;
  authService: AuthService;
}

function invalidCredentials(): AuthenticationError {
  return new AuthenticationError(
    'The provided API key or session token is invalid or has expired.',
    'INVALID_CREDENTIALS',
  );
}

function authenticationRequired(): AuthenticationError {
  return new AuthenticationError(
    'Authentication is required. Provide an API key in the X-API-Key header or a session token as a Bearer token.',
    'AUTHENTICATION_REQUIRED',
  );
}

/**
 * Authenticates either an API key (X-API-Key, or Bearer with an API key value)
 * or a user session token (Authorization: Bearer cis_...). On success the
 * principal and scopes are attached to req.auth.
 */
export function createAuthenticateMiddleware(deps: AuthMiddlewareDependencies): RequestHandler {
  return async (req, res, next) => {
    try {
      const apiKeyHeader = req.header('x-api-key')?.trim();
      const authorization = req.header('authorization')?.trim();
      let principal: Principal | null = null;

      if (apiKeyHeader) {
        principal = await deps.apiKeyAuthenticator.authenticate(apiKeyHeader);
        if (!principal) {
          throw invalidCredentials();
        }
      } else if (authorization) {
        const match = /^Bearer\s+(\S+)$/i.exec(authorization);
        if (!match || !match[1]) {
          throw invalidCredentials();
        }
        const credential = match[1];
        const apiPrincipal = await deps.apiKeyAuthenticator.authenticate(credential);
        if (apiPrincipal) {
          principal = apiPrincipal;
        } else {
          try {
            const session = await deps.authService.authenticateSession(credential);
            principal = {
              type: 'user',
              id: `user:${session.user.id}`,
              userId: session.user.id,
              billingAccountId: `user:${session.user.id}`,
              identifierMasked: session.user.identifierMasked,
              scopes: scopesForRole(session.user.role),
              sessionHash: session.tokenHash,
            };
          } catch (error) {
            if (error instanceof AuthenticationError) {
              throw invalidCredentials();
            }
            throw error;
          }
        }
      } else {
        throw authenticationRequired();
      }

      req.auth = principal;
      next();
    } catch (error) {
      if (error instanceof AuthenticationError) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="callerintel"');
      }
      next(error);
    }
  };
}

/** Requires a specific scope on the authenticated principal. */
export function requireScope(scope: Scope): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth) {
      next(authenticationRequired());
      return;
    }
    if (!req.auth.scopes.includes(scope)) {
      next(
        new AuthorizationError(`This credential does not have the required "${scope}" scope.`, {
          requiredScope: scope,
        }),
      );
      return;
    }
    next();
  };
}

/** Some operations (logout) make sense only for a user session, not an API key. */
export const requireUserSession: RequestHandler = (req, _res, next) => {
  if (!req.auth || req.auth.type !== 'user' || !req.auth.sessionHash) {
    next(
      new AuthenticationError(
        'This endpoint requires a user session token. API keys cannot be used here.',
        'SESSION_REQUIRED',
      ),
    );
    return;
  }
  next();
};
