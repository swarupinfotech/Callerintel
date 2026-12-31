import { createHmac, timingSafeEqual } from 'node:crypto';
import axios, { type AxiosInstance, type Method } from 'axios';
import { z } from 'zod';
import { AppError, ConfigurationError, ServiceUnavailableError } from '../utils/errors';
import { getVersion } from '../utils/version';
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

export interface StripeBillingProviderOptions {
  apiKey: string;
  webhookSecret: string;
  apiBaseUrl?: string;
  webhookToleranceSeconds?: number;
  timeoutMs?: number;
}

const httpUrl = z
  .string()
  .trim()
  .max(2_048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' || url.protocol === 'http:';
    } catch {
      return false;
    }
  }, 'URL must be an absolute http(s) URL.');

const checkoutResponseSchema = z.object({
  id: z.string().trim().min(1).max(255),
  url: httpUrl,
  expires_at: z.number().int().nullable().optional(),
});

const subscriptionResponseSchema = z.object({
  id: z.string().trim().min(1).max(255),
  status: z.string().trim().max(64).optional(),
  cancel_at_period_end: z.boolean().optional(),
  items: z
    .object({
      data: z
        .array(
          z.object({
            id: z.string().trim().min(1).max(255),
            price: z.object({ id: z.string().trim().min(1).max(255) }).optional(),
          }),
        )
        .optional(),
    })
    .optional(),
});

const portalResponseSchema = z.object({
  url: httpUrl,
});

const invoiceSchema = z.object({
  id: z.string().trim().min(1).max(255),
  number: z.string().trim().max(255).nullable().optional(),
  status: z.string().trim().max(64).nullable().optional(),
  currency: z.string().trim().max(16).nullable().optional(),
  amount_due: z.number().int().min(0).nullable().optional(),
  amount_paid: z.number().int().min(0).nullable().optional(),
  created: z.number().int().nullable().optional(),
  period_start: z.number().int().nullable().optional(),
  period_end: z.number().int().nullable().optional(),
  hosted_invoice_url: z.string().trim().max(2_048).nullable().optional(),
});

const invoiceListSchema = z.object({
  data: z.array(invoiceSchema),
  has_more: z.boolean().optional(),
});

const webhookEventSchema = z
  .object({
    id: z.string().trim().min(1).max(255),
    type: z.string().trim().min(1).max(255),
    data: z
      .object({
        object: z.record(z.string(), z.unknown()),
      })
      .loose(),
  })
  .loose();

/** Stripe object IDs are opaque alphanumeric/underscore tokens. */
const STRIPE_ID_PATTERN = /^[A-Za-z0-9_]{1,255}$/;

function assertStripeId(value: string, label: string): string {
  if (!STRIPE_ID_PATTERN.test(value)) {
    throw new ConfigurationError(`Stored Stripe ${label} is invalid.`);
  }
  return value;
}

function invalidSignature(): AppError {
  return new AppError('The webhook signature could not be verified.', {
    code: 'INVALID_WEBHOOK_SIGNATURE',
    statusCode: 400,
  });
}

function unixToIso(value: number | null | undefined): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  const date = new Date(value * 1_000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Documented Stripe integration (https://docs.stripe.com/api):
 * - Checkout: `POST /v1/checkout/sessions` (form-encoded)
 * - Subscriptions: `GET|POST|DELETE /v1/subscriptions/:id`
 * - Customer Portal: `POST /v1/billing_portal/sessions`
 * - Invoices: `GET /v1/invoices?customer=...`
 * - Webhooks: `Stripe-Signature: t=<unix>,v1=<hex hmac-sha256>` over
 *   `${t}.${rawBody}` https://docs.stripe.com/webhooks#verify-manually
 *
 * Mutating calls send a per-request `Idempotency-Key` header. The secret key
 * and webhook secret are never logged or returned to clients. Outbound calls
 * never grant or remove entitlements; only verified webhooks do.
 */
export class StripeBillingProvider implements BillingProvider {
  readonly name = 'stripe' as const;
  private readonly http: AxiosInstance;
  private readonly apiKey: string;
  private readonly webhookSecret: string;
  private readonly apiBaseUrl: string;
  private readonly toleranceSeconds: number;

  constructor(options: StripeBillingProviderOptions) {
    if (typeof options.apiKey !== 'string' || options.apiKey.trim().length === 0) {
      throw new ConfigurationError('STRIPE_SECRET_KEY is required for the Stripe billing provider.');
    }
    if (typeof options.webhookSecret !== 'string' || options.webhookSecret.trim().length === 0) {
      throw new ConfigurationError('STRIPE_WEBHOOK_SECRET is required for the Stripe billing provider.');
    }
    const baseUrl = (options.apiBaseUrl ?? 'https://api.stripe.com').replace(/\/+$/, '');
    let parsedBase: URL;
    try {
      parsedBase = new URL(baseUrl);
    } catch {
      throw new ConfigurationError('STRIPE_API_BASE_URL must be a valid absolute URL.');
    }
    if (parsedBase.protocol !== 'https:' && parsedBase.protocol !== 'http:') {
      throw new ConfigurationError('STRIPE_API_BASE_URL must use http or https.');
    }
    if (parsedBase.username || parsedBase.password || parsedBase.search || parsedBase.hash) {
      throw new ConfigurationError(
        'STRIPE_API_BASE_URL must not contain credentials, a query string, or a fragment.',
      );
    }
    const tolerance = options.webhookToleranceSeconds ?? 300;
    if (!Number.isInteger(tolerance) || tolerance < 30 || tolerance > 3_600) {
      throw new ConfigurationError('Stripe webhook tolerance must be between 30 and 3600 seconds.');
    }
    this.apiKey = options.apiKey;
    this.webhookSecret = options.webhookSecret;
    this.apiBaseUrl = baseUrl;
    this.toleranceSeconds = tolerance;
    this.http = axios.create({
      timeout: options.timeoutMs ?? 10_000,
      maxRedirects: 0,
      maxContentLength: 256 * 1024,
      maxBodyLength: 64 * 1024,
      validateStatus: () => true,
      responseType: 'json',
    });
  }

  private async call<T>(input: {
    method: Method;
    path: string;
    form?: URLSearchParams;
    params?: Record<string, string | number>;
    idempotencyKey?: string;
    schema: z.ZodType<T>;
    action: string;
  }): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: 'application/json',
      'User-Agent': `caller-intel/${getVersion()}`,
    };
    if (input.form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    if (input.idempotencyKey) {
      headers['Idempotency-Key'] = input.idempotencyKey;
    }
    let response;
    try {
      response = await this.http.request({
        method: input.method,
        url: `${this.apiBaseUrl}${input.path}`,
        ...(input.form ? { data: input.form.toString() } : {}),
        ...(input.params ? { params: input.params } : {}),
        headers,
      });
    } catch (error) {
      if (axios.isAxiosError(error)) {
        throw new ServiceUnavailableError(
          'The billing provider could not be reached. Try again shortly.',
          'BILLING_PROVIDER_UNAVAILABLE',
        );
      }
      throw error;
    }
    if (response.status < 200 || response.status >= 300) {
      throw new AppError(`The billing provider rejected the ${input.action} request.`, {
        code: 'BILLING_PROVIDER_REJECTED',
        statusCode: 502,
      });
    }
    const parsed = input.schema.safeParse(response.data);
    if (!parsed.success) {
      throw new AppError(`The billing provider returned an unexpected ${input.action} response.`, {
        code: 'BILLING_PROVIDER_BAD_RESPONSE',
        statusCode: 502,
      });
    }
    return parsed.data;
  }

  async createCheckoutSession(input: CreateCheckoutSessionInput): Promise<ProviderCheckoutSession> {
    if (input.priceId.length === 0 || input.priceId.length > 255) {
      throw new ConfigurationError('Configured Stripe price ID is invalid.');
    }
    const form = new URLSearchParams();
    form.set('mode', 'subscription');
    form.set('line_items[0][price]', input.priceId);
    form.set('line_items[0][quantity]', '1');
    form.set('success_url', input.successUrl);
    form.set('cancel_url', input.cancelUrl);
    form.set('client_reference_id', `user:${input.userId}`);
    form.set('metadata[user_id]', String(input.userId));
    form.set('metadata[plan_id]', input.planId);
    form.set('subscription_data[metadata][user_id]', String(input.userId));
    form.set('subscription_data[metadata][plan_id]', input.planId);
    const parsed = await this.call({
      method: 'POST',
      path: '/v1/checkout/sessions',
      form,
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      schema: checkoutResponseSchema,
      action: 'checkout',
    });
    return {
      sessionId: parsed.id,
      checkoutUrl: parsed.url,
      expiresAt:
        parsed.expires_at !== null && parsed.expires_at !== undefined
          ? new Date(parsed.expires_at * 1_000).toISOString()
          : null,
    };
  }

  async updateSubscriptionCancelState(
    input: UpdateSubscriptionInput,
  ): Promise<ProviderSubscriptionUpdate> {
    const id = assertStripeId(input.billingSubscriptionId, 'subscription ID');
    const form = new URLSearchParams();
    form.set('cancel_at_period_end', input.cancelAtPeriodEnd ? 'true' : 'false');
    const parsed = await this.call({
      method: 'POST',
      path: `/v1/subscriptions/${id}`,
      form,
      idempotencyKey: input.idempotencyKey,
      schema: subscriptionResponseSchema,
      action: 'subscription update',
    });
    return {
      subscriptionId: parsed.id,
      cancelAtPeriodEnd: parsed.cancel_at_period_end ?? input.cancelAtPeriodEnd,
      status: parsed.status ?? null,
    };
  }

  async cancelSubscriptionImmediately(
    input: CancelSubscriptionInput,
  ): Promise<ProviderSubscriptionUpdate> {
    const id = assertStripeId(input.billingSubscriptionId, 'subscription ID');
    const parsed = await this.call({
      method: 'DELETE',
      path: `/v1/subscriptions/${id}`,
      idempotencyKey: input.idempotencyKey,
      schema: subscriptionResponseSchema,
      action: 'subscription cancel',
    });
    return {
      subscriptionId: parsed.id,
      cancelAtPeriodEnd: parsed.cancel_at_period_end ?? false,
      status: parsed.status ?? null,
    };
  }

  async changeSubscriptionPlan(
    input: ChangeSubscriptionPlanInput,
  ): Promise<ProviderSubscriptionPlanUpdate> {
    const id = assertStripeId(input.billingSubscriptionId, 'subscription ID');
    if (input.priceId.length === 0 || input.priceId.length > 255) {
      throw new ConfigurationError('Configured Stripe price ID is invalid.');
    }
    const current = await this.call({
      method: 'GET',
      path: `/v1/subscriptions/${id}`,
      schema: subscriptionResponseSchema,
      action: 'subscription retrieve',
    });
    const item = current.items?.data?.[0];
    if (!item) {
      throw new AppError('The billing provider returned a subscription without line items.', {
        code: 'BILLING_PROVIDER_BAD_RESPONSE',
        statusCode: 502,
      });
    }
    if (item.price?.id === input.priceId) {
      return { subscriptionId: current.id, priceId: input.priceId, changed: false };
    }
    const form = new URLSearchParams();
    form.set('items[0][id]', item.id);
    form.set('items[0][price]', input.priceId);
    form.set('proration_behavior', 'create_prorations');
    const parsed = await this.call({
      method: 'POST',
      path: `/v1/subscriptions/${id}`,
      form,
      idempotencyKey: input.idempotencyKey,
      schema: subscriptionResponseSchema,
      action: 'plan change',
    });
    return {
      subscriptionId: parsed.id,
      priceId: parsed.items?.data?.[0]?.price?.id ?? input.priceId,
      changed: true,
    };
  }

  async createPortalSession(input: CreatePortalSessionInput): Promise<ProviderPortalSession> {
    const customer = assertStripeId(input.billingCustomerId, 'customer ID');
    const form = new URLSearchParams();
    form.set('customer', customer);
    form.set('return_url', input.returnUrl);
    const parsed = await this.call({
      method: 'POST',
      path: '/v1/billing_portal/sessions',
      form,
      idempotencyKey: input.idempotencyKey,
      schema: portalResponseSchema,
      action: 'portal session',
    });
    return { url: parsed.url };
  }

  async listInvoices(input: ListInvoicesInput): Promise<ProviderInvoice[]> {
    const customer = assertStripeId(input.billingCustomerId, 'customer ID');
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100) {
      throw new ConfigurationError('Stripe invoice limit must be between 1 and 100.');
    }
    const parsed = await this.call({
      method: 'GET',
      path: '/v1/invoices',
      params: { customer, limit: input.limit },
      schema: invoiceListSchema,
      action: 'invoice list',
    });
    return parsed.data.map((invoice) => ({
      id: invoice.id,
      number: invoice.number ?? null,
      status: invoice.status ?? 'unknown',
      currency: (invoice.currency ?? 'usd').toUpperCase(),
      amountDue: invoice.amount_due ?? 0,
      amountPaid: invoice.amount_paid ?? 0,
      createdAt: unixToIso(invoice.created),
      periodStart: unixToIso(invoice.period_start),
      periodEnd: unixToIso(invoice.period_end),
      hostedInvoiceUrl:
        typeof invoice.hosted_invoice_url === 'string' && httpUrl.safeParse(invoice.hosted_invoice_url).success
          ? invoice.hosted_invoice_url
          : null,
    }));
  }

  /**
   * Verifies the `Stripe-Signature` header against the raw request body. The
   * timestamp must be within the configured tolerance to limit replay of old
   * captures; event-level replay is additionally blocked by the idempotent
   * billing_events insert.
   */
  verifyWebhook(input: VerifyWebhookInput): VerifiedBillingEvent {
    const header = input.signatureHeader;
    if (typeof header !== 'string' || header.length === 0 || header.length > 4_096) {
      throw invalidSignature();
    }
    let timestamp: number | null = null;
    const signatures: string[] = [];
    for (const part of header.split(',')) {
      const trimmed = part.trim();
      const separator = trimmed.indexOf('=');
      if (separator <= 0) {
        continue;
      }
      const key = trimmed.slice(0, separator).trim();
      const value = trimmed.slice(separator + 1).trim();
      if (key === 't' && /^\d{1,12}$/.test(value)) {
        timestamp = Number(value);
      } else if (key === 'v1' && /^[0-9a-fA-F]{64}$/.test(value)) {
        signatures.push(value);
      }
    }
    if (timestamp === null || signatures.length === 0) {
      throw invalidSignature();
    }
    const nowSeconds = Math.floor(input.nowMs / 1_000);
    if (Math.abs(nowSeconds - timestamp) > this.toleranceSeconds) {
      throw new AppError('The webhook timestamp is outside the allowed tolerance.', {
        code: 'WEBHOOK_TIMESTAMP_INVALID',
        statusCode: 400,
      });
    }
    const expected = createHmac('sha256', this.webhookSecret)
      .update(`${timestamp}.`, 'utf8')
      .update(input.rawBody)
      .digest();
    let matched = false;
    for (const candidate of signatures) {
      const provided = Buffer.from(candidate, 'hex');
      if (provided.length === expected.length && timingSafeEqual(provided, expected)) {
        matched = true;
      }
    }
    if (!matched) {
      throw invalidSignature();
    }

    let payload: unknown;
    try {
      payload = JSON.parse(input.rawBody.toString('utf8'));
    } catch {
      throw new AppError('The webhook payload is not valid JSON.', {
        code: 'INVALID_WEBHOOK_PAYLOAD',
        statusCode: 400,
      });
    }
    const parsed = webhookEventSchema.safeParse(payload);
    if (!parsed.success) {
      throw new AppError('The webhook payload does not match the expected event shape.', {
        code: 'INVALID_WEBHOOK_PAYLOAD',
        statusCode: 400,
      });
    }
    return {
      eventId: parsed.data.id,
      eventType: parsed.data.type,
      data: parsed.data.data.object,
    };
  }
}
