export interface ProviderBusiness {
  name: string;
  category?: string | null;
  website?: string | null;
}

export interface ProviderCaller {
  name?: string | null;
  business?: ProviderBusiness | null;
  country?: string | null;
  region?: string | null;
}

export interface ProviderAttribution {
  source?: string;
  attribution?: string;
  url?: string | null;
}

export interface ProviderLookupFound {
  found: true;
  caller: ProviderCaller;
  /** 0..1 confidence score; required when found is true. */
  confidence: number;
  /** ISO-8601 timestamp describing how fresh the provider's data is. */
  dataTimestamp?: string | null;
  attribution?: ProviderAttribution | null;
}

export interface ProviderLookupNotFound {
  found: false;
  attribution?: ProviderAttribution | null;
}

export type ProviderLookupResponse = ProviderLookupFound | ProviderLookupNotFound;

export interface ProviderLookupContext {
  requestId: string;
  signal?: AbortSignal;
}

/** Successful lookup plus the identity of the provider that actually served it. */
export interface ProviderLookupAttribution {
  provider: string;
  simulated: boolean;
  response: ProviderLookupResponse;
}

/**
 * Contract for authorized caller-data sources. Implementations must only use
 * endpoints they are legally permitted to access and must never invent caller
 * identities. Return { found: false } when the provider has no record.
 */
export interface DataProvider {
  readonly name: string;
  /** Must be true only for synthetic development/test fixtures. */
  readonly simulated: boolean;
  lookup(e164: string, context: ProviderLookupContext): Promise<ProviderLookupResponse>;
  /**
   * Optional richer variant used by provider pools: reports which member
   * provider actually answered a successful lookup so attribution, storage,
   * and audit records reflect the serving provider rather than the pool alias.
   */
  lookupWithProvider?(
    e164: string,
    context: ProviderLookupContext,
  ): Promise<ProviderLookupAttribution>;
}
