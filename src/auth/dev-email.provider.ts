import type { EmailProvider, EmailSendRequest } from './email-provider.interface';

/**
 * Non-production email provider. It does not deliver mail; AccountService
 * returns the opaque token in the API response only when this provider is
 * active outside production so local flows and tests can complete.
 */
export class DevelopmentEmailProvider implements EmailProvider {
  readonly name = 'development-email';
  readonly kind = 'development' as const;
  readonly sent: EmailSendRequest[] = [];

  async sendEmail(input: EmailSendRequest): Promise<void> {
    this.sent.push({ ...input });
  }
}
