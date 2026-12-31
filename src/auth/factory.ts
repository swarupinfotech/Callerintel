import { ConfigurationError } from '../utils/errors';
import type { Clock } from '../utils/clock';
import type { AuthProviderConfig } from '../types/config';
import { DevelopmentOtpProvider } from './dev-otp.provider';
import { HttpOtpAuthProvider } from './http-otp.provider';
import type { OtpAuthProvider } from './auth-provider.interface';

export function createAuthProviderFromConfig(
  config: AuthProviderConfig,
  options: { clock?: Clock } = {},
): OtpAuthProvider {
  if (config.mode === 'development') {
    return new DevelopmentOtpProvider({
      ttlMs: config.otpTtlMs,
      ...(options.clock ? { clock: options.clock } : {}),
    });
  }
  if (!config.baseUrl || !config.apiKey) {
    throw new ConfigurationError(
      'An HTTP authentication provider requires both AUTH_PROVIDER_BASE_URL and AUTH_PROVIDER_API_KEY.',
    );
  }
  return new HttpOtpAuthProvider({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    authHeader: config.authHeader,
    authScheme: config.authScheme,
    timeoutMs: config.timeoutMs,
    sendPath: config.sendPath,
    verifyPath: config.verifyPath,
  });
}
