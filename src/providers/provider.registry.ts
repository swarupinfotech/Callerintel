import { ConfigurationError } from '../utils/errors';
import type { DataProvider } from './provider.interface';

const PROVIDER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export interface RegisteredProvider {
  name: string;
  provider: DataProvider;
}

/** Holds the data providers available to a CallerIntel client instance. */
export class ProviderRegistry {
  private readonly entries = new Map<string, RegisteredProvider>();

  register(provider: DataProvider, name?: string): RegisteredProvider {
    const providerName = name ?? provider.name;
    if (typeof providerName !== 'string' || !PROVIDER_NAME_PATTERN.test(providerName)) {
      throw new ConfigurationError(
        'Provider names must be 1-40 characters using lowercase letters, digits, underscores, or hyphens.',
      );
    }
    if (
      !provider ||
      typeof provider.lookup !== 'function' ||
      typeof provider.simulated !== 'boolean'
    ) {
      throw new ConfigurationError(`Provider "${providerName}" does not implement the DataProvider interface.`);
    }
    if (this.entries.has(providerName)) {
      throw new ConfigurationError(`Provider "${providerName}" is already registered.`);
    }
    const entry: RegisteredProvider = { name: providerName, provider };
    this.entries.set(providerName, entry);
    return entry;
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  get(name: string): RegisteredProvider {
    const entry = this.entries.get(name);
    if (!entry) {
      throw new ConfigurationError(
        `Provider "${name}" is not configured. Register a custom provider, select "mock" for non-production development, or configure a baseUrl and apiKey for an authorized HTTP provider.`,
      );
    }
    return entry;
  }

  list(): string[] {
    return [...this.entries.keys()];
  }
}
