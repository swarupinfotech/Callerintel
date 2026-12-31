import type { Logger } from '../utils/logger';
import { silentLogger } from '../utils/logger';
import { ConfigurationError } from '../utils/errors';
import { systemClock, type Clock } from '../utils/clock';
import { PhoneValidator } from '../validators/phone.validator';
import type { DataProvider } from '../providers/provider.interface';
import { ProviderRegistry, type RegisteredProvider } from '../providers/provider.registry';
import { MockProvider, type MockProviderOptions } from '../providers/mock.provider';
import { HttpDataProvider } from '../providers/http.provider';
import type {
  LookupContext,
  LookupObserver,
  LookupResult,
  SearchInput,
} from '../types/caller';
import type {
  BulkSearchContext,
  BulkSearchInput,
  BulkSearchResult,
} from '../types/bulk';
import type { AuditService } from './audit.service';
import { LookupService } from './lookup.service';
import { BulkService } from './bulk.service';

export interface CallerIntelBulkOptions {
  batchSize?: number;
  concurrency?: number;
  maxNumbers?: number;
}

export interface CallerIntelOptions {
  /** Provider alias: a registered custom provider, "mock" in non-production, or an HTTP provider name. */
  provider?: string;
  /** API key for the authorized HTTP provider. Falls back to PROVIDER_API_KEY. */
  apiKey?: string;
  /** Base URL for the authorized HTTP provider. Falls back to PROVIDER_BASE_URL. */
  baseUrl?: string;
  authHeader?: string;
  authScheme?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  rateLimitPerMinute?: number;
  /** Custom providers registered by instance or name. Dependency injection seam. */
  providers?: DataProvider[] | Record<string, DataProvider>;
  defaultCountry?: string;
  /** Must be explicitly true to use the synthetic "mock" provider. Never allowed in production. */
  allowMockProvider?: boolean;
  mockProviderOptions?: MockProviderOptions;
  lookupObserver?: LookupObserver;
  auditService?: AuditService;
  logger?: Logger;
  clock?: Clock;
  bulk?: CallerIntelBulkOptions;
}

const PROVIDER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;

function envInteger(value: string | undefined): number | undefined {
  if (value === undefined || !/^-?\d+$/.test(value.trim())) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function registerCustomProviders(
  registry: ProviderRegistry,
  input: DataProvider[] | Record<string, DataProvider> | undefined,
): RegisteredProvider[] {
  const registered: RegisteredProvider[] = [];
  if (!input) {
    return registered;
  }
  if (Array.isArray(input)) {
    for (const provider of input) {
      registered.push(registry.register(provider));
    }
    return registered;
  }
  for (const [alias, provider] of Object.entries(input)) {
    registered.push(registry.register(provider, alias));
  }
  return registered;
}

/**
 * Public SDK entry point. Wires validation, provider selection, lookup, and
 * bulk services. Custom providers can be injected; HTTP providers are built
 * only from caller-supplied or environment-supplied configuration and never
 * from hardcoded third-party endpoints.
 */
export class CallerIntel {
  private readonly registry: ProviderRegistry;
  private readonly selected: RegisteredProvider;
  private readonly lookupService: LookupService;
  private readonly bulkService: BulkService;
  private readonly clock: Clock;

  constructor(options: CallerIntelOptions = {}) {
    const env = process.env;
    const logger = options.logger ?? silentLogger();
    const clock = options.clock ?? systemClock;
    const registry = new ProviderRegistry();
    const customProviders = registerCustomProviders(registry, options.providers);

    const envProvider = env.CALLERINTEL_PROVIDER?.trim();
    const requested =
      options.provider?.trim() ||
      (envProvider && envProvider.length > 0 ? envProvider : undefined) ||
      (customProviders.length === 1 ? (customProviders[0] as RegisteredProvider).name : undefined) ||
      'http';

    if (!PROVIDER_NAME_PATTERN.test(requested)) {
      throw new ConfigurationError(
        'Provider name must be 1-40 characters using lowercase letters, digits, underscores, or hyphens.',
      );
    }

    let selected: RegisteredProvider;
    if (registry.has(requested)) {
      selected = registry.get(requested);
    } else if (requested === 'mock') {
      const allowedByEnv = env.ALLOW_MOCK_PROVIDER === 'true';
      const allowed = options.allowMockProvider ?? allowedByEnv;
      if (!allowed) {
        throw new ConfigurationError(
          'The synthetic mock provider is disabled. Set allowMockProvider: true for local development/testing only.',
        );
      }
      const mock = new MockProvider({
        ...(options.mockProviderOptions ?? {}),
        name: requested,
      });
      selected = registry.register(mock);
    } else {
      const baseUrl = options.baseUrl ?? env.PROVIDER_BASE_URL;
      const apiKey = options.apiKey ?? env.PROVIDER_API_KEY;
      if (!baseUrl || !apiKey) {
        throw new ConfigurationError(
          `Provider "${requested}" is not configured. Register a custom provider, enable "mock" for development, or supply baseUrl and apiKey (or PROVIDER_BASE_URL and PROVIDER_API_KEY).`,
        );
      }
      const authHeader = options.authHeader ?? env.PROVIDER_AUTH_HEADER ?? 'Authorization';
      const authSchemeEnv =
        env.PROVIDER_AUTH_SCHEME !== undefined && env.PROVIDER_AUTH_SCHEME !== ''
          ? env.PROVIDER_AUTH_SCHEME
          : undefined;
      const authScheme = options.authScheme ?? authSchemeEnv;
      const httpProvider = new HttpDataProvider({
        name: requested,
        baseUrl,
        apiKey,
        authHeader,
        ...(authScheme !== undefined || options.authScheme === '' ? { authScheme: authScheme ?? '' } : {}),
        timeoutMs: options.timeoutMs ?? envInteger(env.PROVIDER_TIMEOUT_MS) ?? 8_000,
        maxRetries: options.maxRetries ?? envInteger(env.PROVIDER_MAX_RETRIES) ?? 2,
        retryBaseDelayMs: options.retryBaseDelayMs ?? envInteger(env.PROVIDER_RETRY_BASE_DELAY_MS) ?? 250,
        retryMaxDelayMs: options.retryMaxDelayMs ?? envInteger(env.PROVIDER_RETRY_MAX_DELAY_MS) ?? 5_000,
        rateLimitPerMinute:
          options.rateLimitPerMinute ?? envInteger(env.PROVIDER_RATE_LIMIT_PER_MINUTE) ?? 60,
      });
      selected = registry.register(httpProvider, requested);
    }

    if (env.NODE_ENV === 'production' && selected.provider.simulated) {
      throw new ConfigurationError(
        'Simulated providers are disabled in production. Configure an authorized data provider.',
      );
    }

    const phoneValidator = new PhoneValidator(options.defaultCountry ?? 'IN');
    this.registry = registry;
    this.selected = selected;
    this.clock = clock;
    this.lookupService = new LookupService({
      provider: selected.provider,
      providerName: selected.name,
      phoneValidator,
      logger,
      clock,
      ...(options.lookupObserver ? { observer: options.lookupObserver } : {}),
      ...(options.auditService ? { auditService: options.auditService } : {}),
    });
    this.bulkService = new BulkService({
      lookup: this.lookupService,
      logger,
      defaultBatchSize: options.bulk?.batchSize ?? 10,
      defaultConcurrency: options.bulk?.concurrency ?? 5,
      maxNumbers: options.bulk?.maxNumbers ?? 1_000,
      clock,
      ...(options.auditService ? { auditService: options.auditService } : {}),
    });
  }

  get providerName(): string {
    return this.selected.name;
  }

  get providerSimulated(): boolean {
    return this.selected.provider.simulated;
  }

  /** Registered provider aliases available on this client. */
  get providers(): string[] {
    return this.registry.list();
  }

  async search(input: SearchInput, context: LookupContext = {}): Promise<LookupResult> {
    return this.lookupService.search(input, context);
  }

  async bulkSearch(
    input: BulkSearchInput,
    context: BulkSearchContext = {},
  ): Promise<BulkSearchResult> {
    return this.bulkService.bulkSearch(input, context);
  }
}
