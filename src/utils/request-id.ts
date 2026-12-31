import { randomUUID } from 'node:crypto';

/** Request IDs are restricted to harmless opaque characters for logs and outbound headers. */
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

export function isValidRequestId(value: unknown): value is string {
  return typeof value === 'string' && REQUEST_ID_PATTERN.test(value);
}

export function resolveRequestId(candidate?: string): string {
  return isValidRequestId(candidate) ? candidate : randomUUID();
}
