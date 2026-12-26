import type { SQL } from "@dougbot/db";
import { type MessagePartitionBounds, messagePartitionBounds, messagesCreatedAtIn } from "./message-partition";

type UnionableSelect<T> = PromiseLike<T[]> & {
  // Drizzle's PgSelectBuilder.unionAll returns a select builder with `.limit(n)`.
  // biome-ignore lint/suspicious/noExplicitAny: Drizzle unionAll signature varies across select/join builders.
  unionAll(right: any): { limit(n: number): PromiseLike<T[]> };
};

/**
 * Bounds around a known JS `Date` from `messages.created_at` (±1 s) so PostgreSQL plan-time partition pruning hits
 * 1 partition while safely matching microsecond `timestamptz` values truncated by JS `Date` milliseconds.
 */
export function messageTimestampBounds(at: Date): MessagePartitionBounds | null {
  const ms = at.getTime();
  if (!Number.isFinite(ms)) return null;
  return { from: new Date(ms - 1_000), to: new Date(ms + 1_000) };
}

/**
 * Single-ID `messages` lookup in 1 SQL statement using UUIDv7 partition pruning + `UNION ALL ... LIMIT 1` fallback.
 * On normal UUIDv7 hits, PostgreSQL executes only 1–2 partitions and never executes the fallback branch; misses,
 * legacy UUIDv4 IDs, and backdated rows still complete in 1 statement with 0 missed rows.
 */
export async function selectOneMessagePruned<T>(
  messageId: string,
  selectWithBound: (createdAtBound: SQL | undefined) => UnionableSelect<T>,
  knownCreatedAt?: Date | null,
): Promise<T | undefined> {
  const bounds = knownCreatedAt ? messageTimestampBounds(knownCreatedAt) : messagePartitionBounds([messageId]);
  const rows = bounds
    ? await selectWithBound(messagesCreatedAtIn(bounds)).unionAll(selectWithBound(undefined)).limit(1)
    : await selectWithBound(undefined);
  return rows[0];
}

/**
 * Multi-ID `messages` lookup with UUIDv7 partition pruning and automatic unpruned fallback for any IDs not returned
 * by the bounded scan (e.g. legacy UUIDv4 or backdated rows). Callers that apply extra filters (such as `deletedAt`
 * or `authorType`) should filter in JS after this call when possible so non-matching rows do not trigger a fallback.
 */
export async function selectMessagesByIdsPruned<T extends { id: string }>(
  ids: readonly string[],
  selectWithBound: (batchIds: string[], createdAtBound: SQL | undefined) => Promise<T[]>,
): Promise<T[]> {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) return [];
  const bounds = messagePartitionBounds(uniqueIds);
  if (!bounds) return selectWithBound(uniqueIds, undefined);
  const rows = await selectWithBound(uniqueIds, messagesCreatedAtIn(bounds));
  const found = new Set(rows.map((r) => r.id.toLowerCase()));
  const missing = uniqueIds.filter((id) => !found.has(id.toLowerCase()));
  if (missing.length > 0) rows.push(...(await selectWithBound(missing, undefined)));
  return rows;
}

/**
 * Single-ID `UPDATE messages ... RETURNING` using a known `createdAt` or UUIDv7 bounds, falling back once unpruned
 * if 0 rows matched (covers backdated or UUIDv4 rows while keeping conditional predicates intact).
 */
export async function updateMessageByIdPruned<T>(
  messageId: string,
  updateWithBound: (createdAtBound: SQL | undefined) => Promise<T[]>,
  knownCreatedAt?: Date | null,
): Promise<T[]> {
  const bounds = knownCreatedAt ? messageTimestampBounds(knownCreatedAt) : messagePartitionBounds([messageId]);
  if (bounds) {
    const rows = await updateWithBound(messagesCreatedAtIn(bounds));
    if (rows.length > 0) return rows;
  }
  return updateWithBound(undefined);
}
