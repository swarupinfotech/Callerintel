import { ConfigurationError } from '../utils/errors';
import type { DataProviderConfig } from '../types/config';
import { HttpDataProvider } from './http.provider';
import { MockProvider } from './mock.provider';
import { TwilioLookupProvider } from './twilio.provider';
import type { DataProvider } from './provider.interface';

/** Creates the single authorized data provider described by validated configuration. */
export function createDataProviderFromConfig(config: DataProviderConfig): DataProvider {
  if (config.type === 'mock') {
    return new MockProvider({ name: config.name });
  }
  if (config.type === 'twilio') {
    if (!config.baseUrl || !config.apiKeySid || !config.apiKeySecret) {
      throw new ConfigurationError(
        'A Twilio data provider requires TWILIO_API_KEY_SID, TWILIO_API_KEY_SECRET, and a lookup base URL.',
      );
    }
    return new TwilioLookupProvider({
      name: config.name,
      baseUrl: config.baseUrl,
      apiKeySid: config.apiKeySid,
      apiKeySecret: config.apiKeySecret,
      timeoutMs: config.timeoutMs,
      maxRetries: config.maxRetries,
      retryBaseDelayMs: config.retryBaseDelayMs,
      retryMaxDelayMs: config.retryMaxDelayMs,
      rateLimitPerMinute: config.rateLimitPerMinute,
    });
  }
  if (!config.baseUrl || !config.apiKey) {
    throw new ConfigurationError(
      'An HTTP data provider requires both PROVIDER_BASE_URL and PROVIDER_API_KEY.',
    );
  }
  return new HttpDataProvider({
    name: config.name,
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    authHeader: config.authHeader,
    authScheme: config.authScheme,
    timeoutMs: config.timeoutMs,
    maxRetries: config.maxRetries,
    retryBaseDelayMs: config.retryBaseDelayMs,
    retryMaxDelayMs: config.retryMaxDelayMs,
    rateLimitPerMinute: config.rateLimitPerMinute,
  });
}
