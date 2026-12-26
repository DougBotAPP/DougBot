import { type SQL, sql } from "@dougbot/db";

/**
 * Partition pruning bounds for `messages` (ADR 0009, monthly range partitioning on `created_at`).
 *
 * Message and run ids are UUIDv7 (`Bun.randomUUIDv7()`), whose leading 48 bits encode Unix epoch milliseconds.
 * A row's `created_at` stays within `PLACE_KEPT_MS` (10 min) plus clock skew of its UUIDv7 timestamp, so a 1-hour
 * slack window lets PostgreSQL prune monthly partitions safely while non-UUIDv7 ids (UUIDv4, synthetic fixtures)
 * return `null` and fall back to an unpruned scan.
 */

const UUIDV7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MIN_UUIDV7_MS = Date.UTC(2020, 0, 1);
const MAX_UUIDV7_MS = Date.UTC(2100, 0, 1);

/** Default lower slack before a UUIDv7 timestamp (covers `PLACE_KEPT_MS` and host/DB clock skew). */
export const PARTITION_FLOOR_SLACK_MS = 60 * 60_000;
/** Default upper slack for single-message point lookups by UUIDv7 id. */
export const PARTITION_CEIL_SLACK_MS = 60 * 60_000;

/** Extracts the Unix timestamp from a UUIDv7 string, or `null` for non-UUIDv7 / out-of-range inputs. */
export function uuidv7Timestamp(id: string | null | undefined): Date | null {
  if (!id || !UUIDV7_RE.test(id)) return null;
  const ms = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
  if (!Number.isFinite(ms) || ms < MIN_UUIDV7_MS || ms > MAX_UUIDV7_MS) return null;
  return new Date(ms);
}

/** Lower `created_at` bound for scanning `messages` created at or after a UUIDv7 id, or `null` for non-UUIDv7. */
export function uuidv7PartitionFloor(id: string | null | undefined, slackMs = PARTITION_FLOOR_SLACK_MS): Date | null {
  const ts = uuidv7Timestamp(id);
  return ts ? new Date(ts.getTime() - slackMs) : null;
}

/** `[from, to]` `created_at` window for looking up one message by its UUIDv7 id, or `null` for non-UUIDv7. */
export function messageCreatedAtBounds(
  id: string | null | undefined,
  options: { beforeMs?: number; afterMs?: number } = {},
): { from: Date; to: Date } | null {
  const ts = uuidv7Timestamp(id);
  if (!ts) return null;
  const before = options.beforeMs ?? PARTITION_FLOOR_SLACK_MS;
  const after = options.afterMs ?? PARTITION_CEIL_SLACK_MS;
  return {
    from: new Date(ts.getTime() - before),
    to: new Date(ts.getTime() + after),
  };
}

/** Minimum UUIDv7 floor across a set of ids, or `null` if empty or any id is not UUIDv7. */
export function minUuidv7PartitionFloor(ids: readonly string[], slackMs = PARTITION_FLOOR_SLACK_MS): Date | null {
  if (ids.length === 0) return null;
  let minMs = Number.POSITIVE_INFINITY;
  for (const id of ids) {
    const ts = uuidv7Timestamp(id);
    if (!ts) return null;
    if (ts.getTime() < minMs) minMs = ts.getTime();
  }
  return Number.isFinite(minMs) ? new Date(minMs - slackMs) : null;
}

/** SQL `AND <col> >= <from> AND <col> <= <to>` fragment when bounds exist, else empty SQL (unpruned fallback). */
export function messageBoundsSql(col: SQL, bounds: { from: Date; to: Date } | null): SQL {
  return bounds ? sql`and ${col} >= ${bounds.from} and ${col} <= ${bounds.to}` : sql``;
}

/** SQL `AND <col> >= <floor>` fragment when floor exists, else empty SQL (unpruned fallback). */
export function messageFloorSql(col: SQL, floor: Date | null): SQL {
  return floor ? sql`and ${col} >= ${floor}` : sql``;
}
