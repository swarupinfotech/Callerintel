/**
 * Parses a Retry-After header value into milliseconds. Accepts delay-seconds
 * or an HTTP date. Exported for focused unit testing.
 */
export function parseRetryAfterMs(value: unknown, nowMs = Date.now()): number | undefined {
  if (Array.isArray(value)) {
    return parseRetryAfterMs(value[0], nowMs);
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.ceil(value * 1_000));
  }
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.ceil(Number(trimmed) * 1_000));
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isNaN(parsedDate)) {
    return undefined;
  }
  return Math.max(0, parsedDate - nowMs);
}
