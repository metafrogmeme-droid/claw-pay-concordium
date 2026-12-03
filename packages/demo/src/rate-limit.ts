/**
 * A small in-memory rate limiter for the public judge endpoint: a per-key
 * count per minute and per day, an optional global per-day count, and a
 * bounded key table so a flood of new keys can't grow memory without limit.
 */

export interface RateLimiterOptions {
  perMinute: number;
  perDay: number;
  /** Total takes per day across all keys. Unlimited when unset. */
  globalPerDay?: number;
  /** Most keys tracked at once; the oldest are dropped first. Default 10 000. */
  maxKeys?: number;
  now?: () => number;
}

export type Take = { ok: true } | { ok: false; retryAfterSeconds: number };

export interface RateLimiter {
  take(key: string): Take;
  size(): number;
}

const MINUTE = 60_000;
const DAY = 24 * 3600_000;

function positiveInt(value: number, what: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${what} must be a positive integer`);
  }
  return value;
}

export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
  const perMinute = positiveInt(options.perMinute, "perMinute");
  const perDay = positiveInt(options.perDay, "perDay");
  const globalPerDay = options.globalPerDay === undefined ? undefined : positiveInt(options.globalPerDay, "globalPerDay");
  const maxKeys = positiveInt(options.maxKeys ?? 10_000, "maxKeys");
  const now = options.now ?? Date.now;
  const keys = new Map<string, number[]>();
  let globalStamps: number[] = [];

  const recent = (stamps: number[], from: number): number[] => stamps.filter((stamp) => stamp > from);

  return {
    take(key) {
      const t = now();
      if (globalPerDay !== undefined) {
        globalStamps = recent(globalStamps, t - DAY);
        const oldest = globalStamps[0];
        if (globalStamps.length >= globalPerDay && oldest !== undefined) {
          return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((oldest + DAY - t) / 1000)) };
        }
      }
      const stamps = recent(keys.get(key) ?? [], t - DAY);
      const lastMinute = recent(stamps, t - MINUTE);
      const oldestMinute = lastMinute[0];
      if (lastMinute.length >= perMinute && oldestMinute !== undefined) {
        keys.set(key, stamps);
        return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((oldestMinute + MINUTE - t) / 1000)) };
      }
      const oldestDay = stamps[0];
      if (stamps.length >= perDay && oldestDay !== undefined) {
        keys.set(key, stamps);
        return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((oldestDay + DAY - t) / 1000)) };
      }
      stamps.push(t);
      keys.delete(key);
      keys.set(key, stamps);
      globalStamps.push(t);
      while (keys.size > maxKeys) {
        const first = keys.keys().next().value;
        if (first === undefined) {
          break;
        }
        keys.delete(first);
      }
      return { ok: true };
    },
    size: () => keys.size,
  };
}
