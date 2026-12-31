export const OUTPUT_FORMATS = ['json', 'xml', 'yaml', 'text', 'csv'] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

export const LOOKUP_SOURCES = ['api', 'cli', 'sdk'] as const;
export type LookupSource = (typeof LOOKUP_SOURCES)[number];

export interface PhoneInfo {
  /** E.164 representation, for example +919876543210. */
  e164: string;
  /** International display format as defined by libphonenumber metadata. */
  international: string;
  /** National significant number without formatting. */
  nationalNumber: string;
  /** Country calling code without the plus sign, for example "91". */
  countryCode: string;
  /** ISO 3166-1 alpha-2 region when it can be determined, otherwise null. */
  country: string | null;
  /** Human-readable region name when the country is known, otherwise null. */
  region: string | null;
}

export interface BusinessInfo {
  name: string;
  category: string | null;
  website: string | null;
}

export interface CallerLocation {
  country: string | null;
  region: string | null;
}

export interface CallerInfo {
  kind: 'personal' | 'business';
  /** Preferred name for display: business name for businesses, personal name otherwise. */
  displayName: string;
  /** Personal name for a personal caller; null for businesses. */
  name: string | null;
  business: BusinessInfo | null;
  location: CallerLocation | null;
}

export interface ConfidenceInfo {
  /** Normalized 0..1 score supplied by the data provider. */
  score: number;
  level: 'high' | 'medium' | 'low';
}

export interface ProviderAttributionInfo {
  /** Registered provider name used for this deployment. */
  name: string;
  /** Source reported by the provider, falling back to the provider name. */
  source: string;
  /** Human-readable attribution or terms notice. */
  attribution: string;
  url: string | null;
  /** Time at which this toolkit received the provider response. */
  retrievedAt: string;
  /** True only for the explicitly enabled development mock provider. */
  simulated: boolean;
}

export interface LookupResult {
  status: 'found' | 'not_found';
  phone: PhoneInfo;
  /** Null when the provider reports that no caller identity is available. */
  caller: CallerInfo | null;
  /** Null when not found; otherwise derived from the provider's confidence score. */
  confidence: ConfidenceInfo | null;
  /** Provider-supplied timestamp for the underlying data, if available. */
  dataTimestamp: string | null;
  provider: ProviderAttributionInfo;
  disclaimer: string;
}

export interface SearchInput {
  number: string;
  defaultCountry?: string;
}

export interface LookupContext {
  /** Credential principal recorded in history and audit records. Defaults to "sdk:anonymous". */
  principalId?: string;
  requestId?: string;
  batchId?: string;
  source?: LookupSource;
  signal?: AbortSignal;
}

export interface LookupObservation {
  phoneE164: string;
  status: 'found' | 'not_found' | 'error';
  provider: string;
  simulated: boolean;
  confidence: number | null;
  principalId: string;
  batchId: string | null;
  requestId: string;
  source: LookupSource;
}

/** Optional hook used by the REST API and CLI to persist minimal lookup metadata. */
export interface LookupObserver {
  onLookup(observation: LookupObservation): Promise<void>;
}

export function confidenceLevel(score: number): ConfidenceInfo['level'] {
  if (score >= 0.8) {
    return 'high';
  }
  if (score >= 0.5) {
    return 'medium';
  }
  return 'low';
}
