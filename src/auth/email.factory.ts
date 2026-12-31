import { ConfigurationError } from '../utils/errors';
import type { EmailProviderConfig } from '../types/config';
import { DevelopmentEmailProvider } from './dev-email.provider';
import { DisabledEmailProvider } from './disabled-email.provider';
import { HttpEmailProvider } from './http-email.provider';
import type { EmailProvider } from './email-provider.interface';

export function createEmailProviderFromConfig(config: EmailProviderConfig): EmailProvider {
  if (config.mode === 'development') {
    return new DevelopmentEmailProvider();
  }
  if (config.mode === 'disabled') {
    return new DisabledEmailProvider();
  }
  if (!config.baseUrl || !config.apiKey) {
    throw new ConfigurationError(
      'An HTTP email provider requires both EMAIL_PROVIDER_BASE_URL and EMAIL_PROVIDER_API_KEY.',
    );
  }
  return new HttpEmailProvider({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    authHeader: config.authHeader,
    authScheme: config.authScheme,
    timeoutMs: config.timeoutMs,
    sendPath: config.sendPath,
  });
}
