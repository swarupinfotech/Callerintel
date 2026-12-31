import {
  EmailProviderUnavailableError,
  ServiceUnavailableError,
} from '../utils/errors';
import type { EmailProvider, EmailSendRequest } from './email-provider.interface';

/**
 * Explicitly disabled transactional email. Account operations that must send
 * mail fail with a clear, non-leaking 503 so operators know what to configure.
 */
export class DisabledEmailProvider implements EmailProvider {
  readonly name = 'disabled-email';
  readonly kind = 'disabled' as const;

  async sendEmail(_input: EmailSendRequest): Promise<void> {
    throw new EmailProviderUnavailableError(
      'Transactional email is not configured for this deployment. Verify the address through the configured provider.',
      'EMAIL_PROVIDER_NOT_CONFIGURED',
    );
  }

  assertConfigured(): void {
    throw new ServiceUnavailableError(
      'Transactional email is not configured for this deployment.',
      'EMAIL_PROVIDER_NOT_CONFIGURED',
    );
  }
}
