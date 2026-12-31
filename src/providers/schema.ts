import { z } from 'zod';
import { confidenceLevel, type CallerInfo, type LookupResult, type PhoneInfo } from '../types/caller';
import type { DataProvider, ProviderLookupResponse } from './provider.interface';

const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export function isIsoTimestamp(value: string): boolean {
  return ISO_TIMESTAMP_PATTERN.test(value) && !Number.isNaN(Date.parse(value));
}

const isoDateTime = z
  .string()
  .regex(ISO_TIMESTAMP_PATTERN, 'Must be an ISO-8601 timestamp with a timezone.')
  .refine(isIsoTimestamp, 'Must be a valid ISO-8601 timestamp.');

const httpUrl = z
  .string()
  .max(2_048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' || url.protocol === 'http:';
    } catch {
      return false;
    }
  }, 'Must be an http or https URL.');

export const providerBusinessSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    category: z.string().trim().min(1).max(120).nullable().optional(),
    website: httpUrl.nullable().optional(),
  })
  .strict();

export const providerCallerSchema = z
  .object({
    name: z.string().trim().min(1).max(200).nullable().optional(),
    business: providerBusinessSchema.nullable().optional(),
    country: z.string().trim().min(1).max(100).nullable().optional(),
    region: z.string().trim().min(1).max(120).nullable().optional(),
  })
  .strict()
  .refine(
    (caller) => Boolean(caller.name) || Boolean(caller.business?.name),
    'A found caller must include a personal name or a business name.',
  );

export const providerAttributionSchema = z
  .object({
    source: z.string().trim().min(1).max(200).optional(),
    attribution: z.string().trim().min(1).max(500).optional(),
    url: httpUrl.nullable().optional(),
  })
  .strict();

export const providerLookupResponseSchema = z.discriminatedUnion('found', [
  z
    .object({
      found: z.literal(false),
      attribution: providerAttributionSchema.nullable().optional(),
    })
    .strict(),
  z
    .object({
      found: z.literal(true),
      caller: providerCallerSchema,
      confidence: z.number().finite().min(0).max(1),
      dataTimestamp: isoDateTime.nullable().optional(),
      attribution: providerAttributionSchema.nullable().optional(),
    })
    .strict(),
]);

export const SIMULATED_DISCLAIMER =
  'Simulated development data. This is not a real caller identity and must not be used to identify anyone.';
export const AUTHORIZED_PROVIDER_DISCLAIMER =
  'Caller identity data is supplied by an authorized third-party source and may be incomplete or outdated. Use it only for lawful, authorized purposes.';

export interface ProviderDescriptor {
  name: string;
  simulated: boolean;
}

/**
 * Validates a provider response at runtime and maps it to the public,
 * provider-neutral result shape. Nothing from an invalid response is passed on.
 */
export function normalizeProviderResponse(
  phone: PhoneInfo,
  rawResponse: ProviderLookupResponse | unknown,
  provider: ProviderDescriptor,
  retrievedAt: string,
): LookupResult {
  const parsed = providerLookupResponseSchema.parse(rawResponse);
  const responseAttribution = parsed.attribution;
  const providerInfo: LookupResult['provider'] = {
    name: provider.name,
    source: responseAttribution?.source ?? provider.name,
    attribution:
      responseAttribution?.attribution ??
      (provider.simulated
        ? 'Synthetic development data from the mock provider. Not a real caller identity.'
        : `Caller information supplied by ${responseAttribution?.source ?? provider.name} through ${provider.name}.`),
    url: responseAttribution?.url ?? null,
    retrievedAt,
    simulated: provider.simulated,
  };
  const disclaimer = provider.simulated ? SIMULATED_DISCLAIMER : AUTHORIZED_PROVIDER_DISCLAIMER;

  if (!parsed.found) {
    return {
      status: 'not_found',
      phone,
      caller: null,
      confidence: null,
      dataTimestamp: null,
      provider: providerInfo,
      disclaimer,
    };
  }

  const business = parsed.caller.business;
  let caller: CallerInfo;
  if (business) {
    caller = {
      kind: 'business',
      displayName: business.name,
      name: null,
      business: {
        name: business.name,
        category: business.category ?? null,
        website: business.website ?? null,
      },
      location:
        parsed.caller.country || parsed.caller.region
          ? {
              country: parsed.caller.country ?? null,
              region: parsed.caller.region ?? null,
            }
          : null,
    };
  } else {
    caller = {
      kind: 'personal',
      displayName: parsed.caller.name as string,
      name: parsed.caller.name as string,
      business: null,
      location:
        parsed.caller.country || parsed.caller.region
          ? {
              country: parsed.caller.country ?? null,
              region: parsed.caller.region ?? null,
            }
          : null,
    };
  }

  return {
    status: 'found',
    phone,
    caller,
    confidence: { score: parsed.confidence, level: confidenceLevel(parsed.confidence) },
    dataTimestamp: parsed.dataTimestamp ? new Date(parsed.dataTimestamp).toISOString() : null,
    provider: providerInfo,
    disclaimer,
  };
}

export function describeProvider(provider: DataProvider, reportingName?: string): ProviderDescriptor {
  return { name: reportingName ?? provider.name, simulated: provider.simulated };
}
