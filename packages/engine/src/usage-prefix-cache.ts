import { cachesEnabled, registerCacheCleaner } from "./cache";

/**
 * Immutable historical prefix watermark cache for `usage_records` aggregations (ADR 0063, ADR doug-0134).
 *
 * Mathematical invariant:
 * - In production, every `usage_records` insert sets `created_at` to wall-clock `now()`, never backdating by more than
 *   a few milliseconds; updates (`credentials.ts`) touch only `credential_id`/`model`/`requested_model`; deletes happen
 *   only during full workspace purge (`workspace-deletion.ts`), which clears this cache.
 * - For any live wall-clock `now` (`|now - Date.now()| < 60s`), `watermark = floorTo5Min(now) - 5min` lies strictly 5–10
 *   minutes in the past—well past every in-flight DB transaction—so the half-open prefix `[monthStart, watermark)` is
 *   immutable and disjoint from the live tail `[watermark, periodEnd)`.
 * - Summing exact `bigint` integers over `[monthStart, watermark)` (cached, advanced incrementally in 5-minute deltas)
 *   plus `[watermark, periodEnd)` (tiny index range scan) produces bit-for-bit identical totals to scanning the whole
 *   month, with zero write-path, trigger, or rollup-table changes.
 * - Off whenever `cachesEnabled()` is false (standard unit tests that write/backdate `usage_records` directly) or when
 *   `now` is synthetic/backdated (`|now - Date.now()| >= 60s`) or within the first 10 minutes of a UTC month.
 */

/** Bucket width and safety lag behind wall-clock `now` (5 minutes). */
export const USAGE_PREFIX_BUCKET_MS = 5 * 60_000;
/** Max drift from `Date.now()` for a `now` argument to be treated as live wall-clock time. */
export const USAGE_PREFIX_LIVE_WINDOW_MS = 60_000;

const MAX_PREFIX_ENTRIES = 2_000;

/**
 * Computes the immutable historical watermark `floorTo5Min(now) - 5min` when eligible, or `null` to run a direct scan.
 */
export function usagePrefixWatermark(now: Date, monthStart: Date): Date | null {
  if (!cachesEnabled()) return null;
  const nowMs = now.getTime();
  if (Math.abs(nowMs - Date.now()) >= USAGE_PREFIX_LIVE_WINDOW_MS) return null;
  const wmMs = Math.floor(nowMs / USAGE_PREFIX_BUCKET_MS) * USAGE_PREFIX_BUCKET_MS - USAGE_PREFIX_BUCKET_MS;
  if (wmMs <= monthStart.getTime()) return null;
  return new Date(wmMs);
}

/** Parses Postgres `sum(bigint)` / `sum(integer)` results into exact `bigint`. */
export function parseBigIntSum(raw: string | number | bigint | null | undefined): bigint {
  if (raw === null || raw === undefined) return 0n;
  if (typeof raw === "bigint") return raw;
  if (typeof raw === "number") return BigInt(Math.round(raw));
  const trimmed = raw.trim();
  if (!trimmed) return 0n;
  const dot = trimmed.indexOf(".");
  return BigInt(dot === -1 ? trimmed : trimmed.slice(0, dot) || "0");
}

interface PrefixEntry<V> {
  periodKey: string;
  watermarkMs: number;
  value: V;
}

/**
 * Bounded LRU store with single-flight coalescing and incremental 5-minute watermark advancement.
 * Keys must start with `${orgId}:` so org-scoped invalidation works cleanly.
 */
export class UsagePrefixStore<V> {
  private readonly entries = new Map<string, PrefixEntry<V>>();
  private readonly loading = new Map<string, Promise<V>>();
  private generation = 0;

  constructor(private readonly max = MAX_PREFIX_ENTRIES) {}

  private touch(key: string, entry: PrefixEntry<V>): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  private put(key: string, entry: PrefixEntry<V>): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.max) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, entry);
  }

  /**
   * Returns the immutable prefix value for `[monthStart, watermark)`, or `null` if a cached entry already advanced past
   * `watermark` (clock stepped backward: caller falls back to a direct query).
   */
  async getOrAdvance(
    key: string,
    periodKey: string,
    monthStart: Date,
    watermark: Date,
    loadRange: (from: Date, to: Date) => Promise<V>,
    merge: (base: V, delta: V) => V,
  ): Promise<V | null> {
    const wmMs = watermark.getTime();
    const cached = this.entries.get(key);
    if (cached && cached.periodKey === periodKey) {
      if (cached.watermarkMs === wmMs) {
        this.touch(key, cached);
        return cached.value;
      }
      if (cached.watermarkMs > wmMs) {
        return null;
      }
    }

    const flightKey = `${key}\0${periodKey}\0${wmMs}`;
    const inFlight = this.loading.get(flightKey);
    if (inFlight) return inFlight;

    const gen = this.generation;
    const base = cached && cached.periodKey === periodKey && cached.watermarkMs < wmMs ? cached : null;
    const from = base ? new Date(base.watermarkMs) : monthStart;

    const { promise, resolve, reject } = Promise.withResolvers<V>();
    this.loading.set(flightKey, promise);
    try {
      const work = loadRange(from, watermark).then((loaded) => (base ? merge(base.value, loaded) : loaded));
      resolve(work);
    } catch (error) {
      reject(error);
    }

    try {
      const value = await promise;
      if (this.generation === gen && this.loading.get(flightKey) === promise) {
        // Keep only forward progress so a slower concurrent load never rewinds a newer watermark.
        const current = this.entries.get(key);
        if (!current || current.periodKey !== periodKey || current.watermarkMs < wmMs) {
          this.put(key, { periodKey, watermarkMs: wmMs, value });
        }
      }
      return value;
    } finally {
      if (this.loading.get(flightKey) === promise) this.loading.delete(flightKey);
    }
  }

  deleteOrg(orgId: string): void {
    const prefix = `${orgId}:`;
    let removed = false;
    for (const k of this.entries.keys()) {
      if (k.startsWith(prefix)) {
        this.entries.delete(k);
        removed = true;
      }
    }
    for (const k of this.loading.keys()) {
      if (k.startsWith(prefix)) {
        this.loading.delete(k);
        removed = true;
      }
    }
    if (removed) this.generation++;
  }

  clear(): void {
    this.generation++;
    this.entries.clear();
    this.loading.clear();
  }
}

export interface RawCapBucket {
  dayNano: bigint;
  monthNano: bigint;
  dayTokens: bigint;
  monthTokens: bigint;
}

/** Cached `[monthStart, watermark)` cap totals per org (keyed `${orgId}:caps`). */
export const capTotalsPrefixCache = new UsagePrefixStore<ReadonlyMap<string, RawCapBucket>>();

/** Cached `[monthStart, watermark)` per-agent model spend per org (keyed `${orgId}:budgets`). */
export const agentBudgetsPrefixCache = new UsagePrefixStore<ReadonlyMap<string, bigint>>();

/** Cached `[monthStart, watermark)` single-agent model spend (keyed `${orgId}:agent:${agentId}`). */
export const agentSpendPrefixCache = new UsagePrefixStore<bigint>();

/** Clears the immutable usage prefix cache globally or for one organization. */
export function clearUsagePrefixCache(orgId?: string): void {
  if (orgId) {
    capTotalsPrefixCache.deleteOrg(orgId);
    agentBudgetsPrefixCache.deleteOrg(orgId);
    agentSpendPrefixCache.deleteOrg(orgId);
    return;
  }
  capTotalsPrefixCache.clear();
  agentBudgetsPrefixCache.clear();
  agentSpendPrefixCache.clear();
}

registerCacheCleaner({
  clear: () => clearUsagePrefixCache(),
  deleteOrg: (orgId) => clearUsagePrefixCache(orgId),
});
