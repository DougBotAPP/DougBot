import { and, eq, gte, lt, type SQL, schema, sql } from "@dougbot/db";

/**
 * A message read back through Date has lost the database's microseconds. Match its id in that millisecond
 * so Postgres can still prune partitions. The caller scopes the query to the organization.
 */
export function messageAt(id: string, createdAt: Date) {
  const { messages } = schema;
  return and(
    eq(messages.id, id),
    gte(messages.createdAt, createdAt),
    lt(messages.createdAt, new Date(createdAt.getTime() + 1)),
  );
}

/** Complete order of a conversation, including messages in the same microsecond. */
export const messagePosition = sql`(${schema.messages.createdAt}, ${schema.messages.id})`;

/** Preserve the channel's exact database timestamp when comparing neighbours or measuring their gap. */
export function messageTimeOf(orgId: string, channelId: string, id: string) {
  return sql`(select anchor.created_at from ${schema.messages} anchor
    where anchor.org_id = ${orgId}::uuid and anchor.channel_id = ${channelId}::uuid and anchor.id = ${id}::uuid)`;
}

/** Look up the anchor in its channel so Date's millisecond precision never determines a neighbour.
 * A purged review cursor starts a fresh review. Other missing anchors have no neighbours. */
export function messagePositionOf(orgId: string, channelId: string, id: string, missing?: "start") {
  const at = messageTimeOf(orgId, channelId, id);
  return sql`(${missing === "start" ? sql`coalesce(${at}, '-infinity'::timestamptz)` : at}, ${id}::uuid)`;
}

/**
 * How far before its post a message's `created_at` can be: the lead a brain wrote right before its question card, and
 * replies from when they kept the place where their streamed words first showed (ADR 0010). It bounds how far back
 * `landedAfterSql` and `postedBySql` look. Mirrored in packages/client (`PLACE_KEPT_MS`, lib/timeline.ts).
 */
export const PLACE_KEPT_MS = 10 * 60_000;

type Column = SQL | typeof schema.messages.createdAt | typeof schema.messages.id;

/**
 * SQL: message `m` landed after `at`, for whoever last looked then (a read, a pause): written after it, or posted since
 * in a place before it (`PLACE_KEPT_MS`). Message ids are UUIDv7 from the clock at their insert, so they sort by when
 * each was posted, whatever its place.
 */
export function landedAfterSql(m: { createdAt: Column; id: Column }, at: SQL | Date): SQL {
  const t = at instanceof Date ? sql`${at.toISOString()}::timestamptz` : at;
  // Never read (`-infinity`) has no epoch that fits a bigint: from 1970 every id is later anyway.
  const ms = sql`floor(extract(epoch from greatest(${t}, 'epoch'::timestamptz)) * 1000)::bigint`;
  const postedFrom = sql`(lpad(to_hex(${ms}), 12, '0') || '00000000000000000000')::uuid`;
  // The range first, so `(channel_id, created_at)` still finds the rows.
  return sql`(${m.createdAt} > ${t} - ${PLACE_KEPT_MS / 1000}::int * interval '1 second'
    and (${m.createdAt} > ${t} or ${m.id} > ${postedFrom}))`;
}

/**
 * SQL: message `m` was in the conversation when message `ref` was posted: placed before it, or posted before it in a
 * place after it (what people sent while `ref`'s reply was written, `PLACE_KEPT_MS`). What a run asked by `ref` reads.
 */
export function postedBySql(
  m: { createdAt: Column; id: Column },
  ref: { createdAt: SQL | Date; id: SQL | string },
): SQL {
  const t = ref.createdAt instanceof Date ? sql`${ref.createdAt.toISOString()}::timestamptz` : ref.createdAt;
  const id = typeof ref.id === "string" ? sql`${ref.id}::uuid` : ref.id;
  // Pass the upper bound as a timestamp when it is already known. PostgreSQL can then prune
  // monthly partitions before planning their scans, even with a session predicate.
  const ceiling =
    ref.createdAt instanceof Date
      ? sql`${new Date(ref.createdAt.getTime() + PLACE_KEPT_MS).toISOString()}::timestamptz`
      : sql`${t} + ${PLACE_KEPT_MS / 1000}::int * interval '1 second'`;
  return sql`(${m.createdAt} <= ${ceiling}
    and (${m.createdAt} <= ${t} or ${m.id} < ${id}))`;
}

/** The newest replies and surrounding messages, each already limited in SQL and merged newest first.
 * Keep the same total cutoff as a thread-first sort, including the extra row used to detect a history cut. */
export function prioritizeRootHistory<T extends { threadId: string | null }>(rows: T[], root: string, limit: number) {
  const thread = rows.filter((m) => m.threadId === root);
  const before = rows.filter((m) => m.threadId !== root);
  before.splice(Math.max(0, limit - thread.length));
  return [thread, before] as const;
}
