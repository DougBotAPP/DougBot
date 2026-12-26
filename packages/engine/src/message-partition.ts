import { and, gte, lte, type SQL, schema, sql } from "@dougbot/db";

const UUIDV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Plausible UUIDv7 epoch range (2000-01-01 to 2100-01-01 UTC). Synthetic 0000.../ffff... ids fall back unpruned. */
const MIN_UUIDV7_MS = Date.UTC(2000, 0, 1);
const MAX_UUIDV7_MS = Date.UTC(2100, 0, 1);

/**
 * Default safety margin around UUIDv7 timestamps when pruning monthly `messages` partitions:
 * tolerates NTP clock skew, transaction start-vs-commit drift, and `PLACE_KEPT_MS` (10 min),
 * while still pruning 27+ monthly partitions down to 1 (or 2 across a month boundary).
 */
export const DEFAULT_PARTITION_MARGIN_MS = 60 * 60_000;

export interface MessagePartitionBounds {
  from: Date;
  to: Date;
}

/**
 * Extracts the 48-bit Unix millisecond timestamp from an RFC 9562 UUIDv7, or `null` when `id` is not a valid UUIDv7
 * (e.g. UUIDv4) or encodes a timestamp outside `[2000-01-01, 2100-01-01]`.
 */
export function uuidv7TimestampMs(id: string): number | null {
  if (!UUIDV7.test(id)) return null;
  const ms = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
  if (!Number.isSafeInteger(ms) || ms < MIN_UUIDV7_MS || ms > MAX_UUIDV7_MS) return null;
  return ms;
}

/**
 * Mints a UUIDv7 stamped at `at.getTime()` so newly inserted backdated messages (e.g. lazy file/task conversation
 * roots) align their UUIDv7 timestamp with their `created_at` partition, while keeping Bun's monotonic counter.
 */
export function uuidv7At(at: Date): string {
  const raw = at.getTime();
  const ms = Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : Date.now();
  return Bun.randomUUIDv7("hex", ms);
}

/**
 * Computes a safe `[from, to]` `created_at` window for PostgreSQL plan-time partition pruning on `messages` from a
 * list of message IDs. Returns `null` when `ids` is empty or any ID is not a plausible UUIDv7; callers must then run
 * unpruned, and whenever a bounded lookup returns fewer rows than expected, fall back to the unpruned query.
 */
export function messagePartitionBounds(
  ids: readonly string[],
  marginMs = DEFAULT_PARTITION_MARGIN_MS,
): MessagePartitionBounds | null {
  if (ids.length === 0) return null;
  let minMs = Number.POSITIVE_INFINITY;
  let maxMs = Number.NEGATIVE_INFINITY;
  for (const id of ids) {
    const ms = uuidv7TimestampMs(id);
    if (ms === null) return null;
    if (ms < minMs) minMs = ms;
    if (ms > maxMs) maxMs = ms;
  }
  const margin = Math.max(0, marginMs);
  return { from: new Date(minMs - margin), to: new Date(maxMs + margin) };
}

/** Drizzle predicate constraining `messages.createdAt` to `bounds`, or `undefined` when unpruned. */
export function messagesCreatedAtIn(bounds: MessagePartitionBounds | null): SQL | undefined {
  if (!bounds) return undefined;
  return and(gte(schema.messages.createdAt, bounds.from), lte(schema.messages.createdAt, bounds.to));
}

/** Raw SQL fragment (`and <alias>.created_at >= ... and <alias>.created_at <= ...`) for plan-time partition pruning. */
export function messagesCreatedAtSql(alias: string, bounds: MessagePartitionBounds | null): SQL {
  if (!bounds) return sql``;
  const col = sql.raw(`${alias}.created_at`);
  return sql`and ${col} >= ${bounds.from.toISOString()}::timestamptz and ${col} <= ${bounds.to.toISOString()}::timestamptz`;
}
