import { ConfigurationError } from '../utils/errors';
import type { HashingService } from '../utils/hashing';
import type { ApiKeyDefinition, Principal } from '../types/auth';
import type { ApiKeyService } from './api-key.service';

export interface ApiKeyAuthenticatorOptions {
  /** Durable API key store. Environment-configured keys always take precedence. */
  service?: ApiKeyService;
}

/**
 * Authenticates API keys. Environment-configured keys are hashed in memory and
 * checked first for backward compatibility; durable keys are verified through
 * the keyed-hash lookup in ApiKeyService. Raw secrets are never retained by
 * this component or written to the database.
 */
export class ApiKeyAuthenticator {
  private readonly hasher: HashingService;
  private readonly service: ApiKeyService | undefined;
  private readonly keys = new Map<string, { id: string; scopes: ApiKeyDefinition['scopes'] }>();

  constructor(
    definitions: ApiKeyDefinition[],
    hasher: HashingService,
    options: ApiKeyAuthenticatorOptions = {},
  ) {
    this.hasher = hasher;
    this.service = options.service;
    for (const definition of definitions) {
      if (definition.secret.length < 8) {
        throw new ConfigurationError(`API key "${definition.id}" is too short.`);
      }
      const digest = hasher.hash(definition.secret);
      if (this.keys.has(digest)) {
        throw new ConfigurationError('Duplicate API key secret detected.');
      }
      if (definition.scopes.length === 0) {
        throw new ConfigurationError(`API key "${definition.id}" must have at least one scope.`);
      }
      this.keys.set(digest, { id: definition.id, scopes: [...definition.scopes] });
    }
  }

  get size(): number {
    return this.keys.size;
  }

  async authenticate(secret: unknown): Promise<Principal | null> {
    if (typeof secret !== 'string' || secret.length === 0 || secret.length > 512) {
      return null;
    }
    const entry = this.keys.get(this.hasher.hash(secret));
    if (entry) {
      return {
        type: 'apiKey',
        id: `apiKey:${entry.id}`,
        keyId: entry.id,
        scopes: [...entry.scopes],
      };
    }
    if (this.service) {
      return this.service.authenticate(secret);
    }
    return null;
  }
}
