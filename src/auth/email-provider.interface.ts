export const EMAIL_TEMPLATES = ['email_verification', 'password_reset'] as const;
export type EmailTemplate = (typeof EMAIL_TEMPLATES)[number];

export interface EmailSendRequest {
  /** Recipient email address (already normalized to lowercase). */
  to: string;
  template: EmailTemplate;
  /** Single-use opaque token; the provider embeds it in the delivered link. */
  token: string;
  /** ISO-8601 expiry for the token. */
  expiresAt: string;
}

/**
 * Authorized transactional-email provider. The toolkit never ships its own
 * production SMTP transport; deployments configure an approved HTTP provider
 * that delivers verification and password-reset messages.
 */
export interface EmailProvider {
  readonly name: string;
  readonly kind: 'http' | 'development' | 'disabled';
  sendEmail(input: EmailSendRequest): Promise<void>;
}
