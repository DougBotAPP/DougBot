import { isIPv6 } from "node:net";

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: Date;
}

/**
 * Throttling for our own endpoints (posting messages, WebSocket frames).
 * Sign-in has its own limiter inside Better Auth. Core: in-memory fixed
 * window, per process. Cloud: Redis.
 */
export interface RateLimiter {
  consume(key: string, rule: { limit: number; windowMs: number }): Promise<RateLimitResult>;
  /** Gives back one take of `key` in its current window, never below none (a reset that didn't start, ADR 0201). */
  release(key: string): Promise<void>;
  /** Drops an ephemeral bucket (e.g. a closed WebSocket connection's key) without waiting for expiry sweep. */
  forget?(key: string): void | Promise<void>;
}

const SWEEP_SOFT_THRESHOLD = 4_096;
const SWEEP_HARD_THRESHOLD = 50_000;
const SWEEP_SOFT_BUDGET = 16;
const SWEEP_HARD_BUDGET = 256;

export function createMemoryRateLimiter(now: () => number = Date.now): RateLimiter {
  const windows = new Map<string, { count: number; resetAt: number }>();
  let sweepIter: MapIterator<[string, { count: number; resetAt: number }]> | null = null;
  const sweepIncremental = (t: number, budget: number) => {
    if (!sweepIter) sweepIter = windows.entries();
    for (let i = 0; i < budget; i++) {
      const step = sweepIter.next();
      if (step.done) {
        sweepIter = null;
        break;
      }
      if (step.value[1].resetAt <= t) windows.delete(step.value[0]);
    }
  };
  return {
    async consume(key, rule) {
      const t = now();
      let w = windows.get(key);
      if (!w || w.resetAt <= t) {
        if (w) windows.delete(key);
        w = { count: 0, resetAt: t + rule.windowMs };
        windows.set(key, w);
      }
      w.count++;
      // Incremental amortized eviction prevents a single multi-millisecond synchronous sweep stall at 50k keys.
      if (windows.size > SWEEP_HARD_THRESHOLD) {
        sweepIncremental(t, SWEEP_HARD_BUDGET);
        if (windows.size > SWEEP_HARD_THRESHOLD) {
          const oldest = windows.keys().next().value;
          if (oldest !== undefined && oldest !== key) windows.delete(oldest);
        }
      } else if (windows.size > SWEEP_SOFT_THRESHOLD) {
        sweepIncremental(t, SWEEP_SOFT_BUDGET);
      }
      return {
        allowed: w.count <= rule.limit,
        remaining: Math.max(0, rule.limit - w.count),
        resetAt: new Date(w.resetAt),
      };
    },
    async release(key) {
      const w = windows.get(key);
      if (w && w.resetAt > now() && w.count > 0) w.count--;
    },
    forget(key) {
      windows.delete(key);
      if (windows.size === 0) sweepIter = null;
    },
  };
}

/** Whole seconds until a rate limit window resets (minimum 1s for `Retry-After`). */
export const retryInSeconds = (resetAt: Date, now = Date.now()): number =>
  Math.max(1, Math.ceil((resetAt.getTime() - now) / 1000));

/**
 * The part of an address a rate limit counts: an IPv4 address whole, an IPv6 one by its /64, which one customer
 * usually holds whole (each of its 2^64 addresses would get a fresh count otherwise), as Better Auth counts its own.
 */
export function limitIp(ip: string): string {
  const address = ip.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
  if (!isIPv6(address)) return address;
  const [head = "", tail] = (address.split("%")[0] ?? "").toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  // An IPv4 tail (`64:ff9b::192.0.2.1`) takes two groups' room.
  const room = 8 - left.length - right.reduce((n, group) => n + (group.includes(".") ? 2 : 1), 0);
  const groups = tail === undefined ? left : [...left, ...Array<string>(room).fill("0"), ...right];
  return `${groups
    .slice(0, 4)
    .map((group) => Number.parseInt(group, 16).toString(16))
    .join(":")}::/64`;
}
