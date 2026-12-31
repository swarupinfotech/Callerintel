export type Clock = () => Date;

export const systemClock: Clock = () => new Date();

export const MS_PER_SECOND = 1_000;
export const MS_PER_MINUTE = 60 * MS_PER_SECOND;
export const MS_PER_HOUR = 60 * MS_PER_MINUTE;
export const MS_PER_DAY = 24 * MS_PER_HOUR;

export function isoAt(clock: Clock, offsetMs = 0): string {
  return new Date(clock().getTime() + offsetMs).toISOString();
}

export function addMs(date: Date, ms: number): Date {
  return new Date(date.getTime() + ms);
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * MS_PER_DAY);
}

export function isExpired(isoTimestamp: string, now: Date): boolean {
  const value = Date.parse(isoTimestamp);
  return Number.isNaN(value) || value <= now.getTime();
}

/** Creates a mutable clock for tests without depending on real wall time. */
export function createFakeClock(start: Date | string = '2026-01-01T00:00:00.000Z'): {
  clock: Clock;
  advance(ms: number): void;
  set(value: Date | string): void;
} {
  let current = new Date(start);
  return {
    clock: () => new Date(current.getTime()),
    advance: (ms: number) => {
      current = new Date(current.getTime() + ms);
    },
    set: (value: Date | string) => {
      current = new Date(value);
    },
  };
}
