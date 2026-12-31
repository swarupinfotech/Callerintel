import {
  AppError,
  ProviderResponseError,
  isAppError,
  toProviderAppError,
} from '../utils/errors';
import { systemClock, type Clock } from '../utils/clock';
import type { Logger } from '../utils/logger';
import { resolveRequestId } from '../utils/request-id';
import type { PhoneValidator } from '../validators/phone.validator';
import { parseInput, searchInputSchema } from '../validators/schemas';
import type {
  DataProvider,
  ProviderLookupResponse,
} from '../providers/provider.interface';
import {
  normalizeProviderResponse,
  providerLookupResponseSchema,
} from '../providers/schema';
import type {
  LookupContext,
  LookupObserver,
  LookupResult,
  PhoneInfo,
  SearchInput,
} from '../types/caller';
import type { AuditService } from './audit.service';

export interface LookupServiceOptions {
  provider: DataProvider;
  /** Registry alias used for attribution and history. Defaults to provider.name. */
  providerName?: string;
  phoneValidator: PhoneValidator;
  observer?: LookupObserver;
  auditService?: AuditService;
  logger: Logger;
  clock?: Clock;
}

/**
 * Core single-number lookup orchestration: validate, call the configured
 * authorized provider, validate its response, normalize, and record minimal
 * metadata. A "found" result is only ever produced from a provider response;
 * any failure is surfaced as a typed error.
 */
export class LookupService {
  readonly providerName: string;
  readonly providerSimulated: boolean;
  private readonly provider: DataProvider;
  private readonly phoneValidator: PhoneValidator;
  private readonly observer: LookupObserver | undefined;
  private readonly auditService: AuditService | undefined;
  private readonly logger: Logger;
  private readonly clock: Clock;

  constructor(options: LookupServiceOptions) {
    this.provider = options.provider;
    this.providerName = options.providerName ?? options.provider.name;
    this.providerSimulated = options.provider.simulated;
    this.phoneValidator = options.phoneValidator;
    this.observer = options.observer;
    this.auditService = options.auditService;
    this.logger = options.logger;
    this.clock = options.clock ?? systemClock;
  }

  get simulated(): boolean {
    return this.providerSimulated;
  }

  /** Validates and normalizes a phone number using this client's default country. */
  parsePhone(input: string, defaultCountryOverride?: string): PhoneInfo {
    return this.phoneValidator.parse(input, defaultCountryOverride);
  }

  async search(input: SearchInput, context: LookupContext = {}): Promise<LookupResult> {
    const parsedInput = parseInput(searchInputSchema, input);
    const phone = this.phoneValidator.parse(parsedInput.number, parsedInput.defaultCountry);
    const requestId = resolveRequestId(context.requestId);
    const principalId =
      typeof context.principalId === 'string' && context.principalId.length > 0
        ? context.principalId
        : 'sdk:anonymous';
    const source = context.source ?? 'sdk';
    const batchId = context.batchId ?? null;

    let rawResponse: ProviderLookupResponse;
    let servingProviderName = this.providerName;
    let servingProviderSimulated = this.providerSimulated;
    try {
      const lookupContext = {
        requestId,
        ...(context.signal ? { signal: context.signal } : {}),
      };
      if (typeof this.provider.lookupWithProvider === 'function') {
        const attributed = await this.provider.lookupWithProvider(phone.e164, lookupContext);
        rawResponse = attributed.response;
        servingProviderName = attributed.provider;
        servingProviderSimulated = attributed.simulated;
      } else {
        rawResponse = await this.provider.lookup(phone.e164, lookupContext);
      }
    } catch (error) {
      const appError = toProviderAppError(error, this.providerName);
      if (isAppError(error)) {
        this.logger.warn(
          {
            requestId,
            provider: this.providerName,
            code: appError.code,
            simulated: this.providerSimulated,
          },
          'provider.lookup_failed',
        );
      } else {
        this.logger.error(
          {
            requestId,
            provider: this.providerName,
            errorName: error instanceof Error ? error.name : typeof error,
          },
          'provider.lookup_exception',
        );
      }
      await this.recordObservation(
        {
          phoneE164: phone.e164,
          status: 'error',
          provider: this.providerName,
          simulated: this.providerSimulated,
          confidence: null,
          principalId,
          batchId,
          requestId,
          source,
        },
        requestId,
      );
      await this.auditService?.record('lookup.failed', principalId, requestId, {
        provider: this.providerName,
        simulated: this.providerSimulated,
        code: appError.code,
        source,
        ...(batchId ? { batchId } : {}),
      });
      throw appError;
    }

    const retrievedAt = this.clock().toISOString();
    const validated = providerLookupResponseSchema.safeParse(rawResponse);
    if (!validated.success) {
      const error = new ProviderResponseError(
        'Caller data provider returned an unexpected response format.',
        this.providerName,
      );
      this.logger.warn(
        { requestId, provider: this.providerName, code: error.code },
        'provider.invalid_response',
      );
      await this.recordObservation(
        {
          phoneE164: phone.e164,
          status: 'error',
          provider: this.providerName,
          simulated: this.providerSimulated,
          confidence: null,
          principalId,
          batchId,
          requestId,
          source,
        },
        requestId,
      );
      await this.auditService?.record('lookup.failed', principalId, requestId, {
        provider: this.providerName,
        simulated: this.providerSimulated,
        code: error.code,
        source,
        ...(batchId ? { batchId } : {}),
      });
      throw error;
    }

    const result = normalizeProviderResponse(
      phone,
      validated.data,
      { name: servingProviderName, simulated: servingProviderSimulated },
      retrievedAt,
    );
    const confidence = result.confidence?.score ?? null;

    await this.recordObservation(
      {
        phoneE164: phone.e164,
        status: result.status,
        provider: servingProviderName,
        simulated: servingProviderSimulated,
        confidence,
        principalId,
        batchId,
        requestId,
        source,
      },
      requestId,
    );
    await this.auditService?.record('search.single', principalId, requestId, {
      status: result.status,
      provider: servingProviderName,
      simulated: servingProviderSimulated,
      source,
      ...(batchId ? { batchId } : {}),
    });
    this.logger.debug(
      {
        requestId,
        provider: servingProviderName,
        status: result.status,
        simulated: servingProviderSimulated,
      },
      'lookup.completed',
    );
    return result;
  }

  private async recordObservation(
    observation: Parameters<LookupObserver['onLookup']>[0],
    requestId: string,
  ): Promise<void> {
    if (!this.observer) {
      return;
    }
    try {
      await this.observer.onLookup(observation);
    } catch (error) {
      this.logger.error(
        {
          requestId,
          errorName: error instanceof Error ? error.name : typeof error,
        },
        'lookup.observer_failed',
      );
    }
  }
}

export { AppError };
