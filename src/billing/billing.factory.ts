import { ServiceUnavailableError } from '../utils/errors';
import type { BillingConfig } from '../types/config';
import type {
  BillingProvider,
  CancelSubscriptionInput,
  ChangeSubscriptionPlanInput,
  CreateCheckoutSessionInput,
  CreatePortalSessionInput,
  ListInvoicesInput,
  ProviderCheckoutSession,
  ProviderInvoice,
  ProviderPortalSession,
  ProviderSubscriptionPlanUpdate,
  ProviderSubscriptionUpdate,
  UpdateSubscriptionInput,
  VerifiedBillingEvent,
  VerifyWebhookInput,
} from './billing-provider.interface';
import { StripeBillingProvider } from './stripe.provider';

/** Placeholder provider used when BILLING_PROVIDER=disabled (the default). */
export class DisabledBillingProvider implements BillingProvider {
  readonly name = 'stripe' as const;

  private unavailable(): ServiceUnavailableError {
    return new ServiceUnavailableError(
      'Billing is not configured for this deployment.',
      'BILLING_NOT_CONFIGURED',
    );
  }

  async createCheckoutSession(_input: CreateCheckoutSessionInput): Promise<ProviderCheckoutSession> {
    throw this.unavailable();
  }

  async updateSubscriptionCancelState(
    _input: UpdateSubscriptionInput,
  ): Promise<ProviderSubscriptionUpdate> {
    throw this.unavailable();
  }

  async cancelSubscriptionImmediately(
    _input: CancelSubscriptionInput,
  ): Promise<ProviderSubscriptionUpdate> {
    throw this.unavailable();
  }

  async changeSubscriptionPlan(
    _input: ChangeSubscriptionPlanInput,
  ): Promise<ProviderSubscriptionPlanUpdate> {
    throw this.unavailable();
  }

  async createPortalSession(_input: CreatePortalSessionInput): Promise<ProviderPortalSession> {
    throw this.unavailable();
  }

  async listInvoices(_input: ListInvoicesInput): Promise<ProviderInvoice[]> {
    throw this.unavailable();
  }

  verifyWebhook(_input: VerifyWebhookInput): VerifiedBillingEvent {
    throw this.unavailable();
  }
}

/** Builds the billing provider from validated configuration. Never returns null. */
export function createBillingProvider(config: BillingConfig): BillingProvider {
  if (config.provider === 'stripe') {
    if (!config.apiKey || !config.webhookSecret) {
      throw new ServiceUnavailableError(
        'Stripe billing is enabled but credentials are missing.',
        'BILLING_NOT_CONFIGURED',
      );
    }
    return new StripeBillingProvider({
      apiKey: config.apiKey,
      webhookSecret: config.webhookSecret,
      ...(config.apiBaseUrl !== undefined ? { apiBaseUrl: config.apiBaseUrl } : {}),
      webhookToleranceSeconds: config.webhookToleranceSeconds,
    });
  }
  return new DisabledBillingProvider();
}
