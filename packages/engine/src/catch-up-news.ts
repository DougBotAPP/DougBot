import { and, desc, type Executor, eq, inArray, isNull, rowsOf, type SQL, schema, sql } from "@dougbot/db";
import type { ReleasedAsks } from "./catch-up-triage";
import { inSessionSql, sessionWindowAt, sessionWindowsAt } from "./conversation-sessions";
import { landedAfterSql } from "./message-place";
import { mainTimelineSql } from "./run-scope";
import { type AgentRun, replyThreadOf } from "./runs";

const { agents, messages, users } = schema;

export type WaitingConversation = Pick<
  AgentRun,
  "orgId" | "agentId" | "channelId" | "threadRootId" | "triggerMessageId" | "replyInThread" | "pendingMessageIds"
> &
  Partial<Pick<AgentRun, "id" | "createdAt" | "transcript">>;

export const releasedOf = (run: Partial<Pick<AgentRun, "transcript">>) =>
  (run.transcript as { releasedAsks?: ReleasedAsks[] } | null | undefined)?.releasedAsks ?? [];

export const releasedAsksOf = (run: Partial<Pick<AgentRun, "transcript">>) =>
  releasedOf(run).flatMap((r) => r.messageIds);

const newsAfter = (at: Date | SQL) =>
  and(
    isNull(messages.deletedAt),
    sql`${messages.meta}->'usageWait' is null and ${messages.meta}->'notice' is null`,
    landedAfterSql(messages, at),
  );

export const postFields = {
  id: messages.id,
  body: messages.body,
  at: messages.createdAt,
  editedAt: messages.editedAt,
  userId: messages.authorUserId,
  agentId: messages.authorAgentId,
  via: sql<string | null>`${messages.meta}->'via'->>'kind'`,
  person: users.name,
  agent: agents.name,
};

/** The conversation and the threads under its asks have independent limits (ADR 0136).
 * When the run already answers under an ask, that thread must only use the first limit. */
export async function catchUpPosts(
  db: Executor,
  run: WaitingConversation,
  after: Date,
  askIds: string[],
  limit: number,
  excludeSelf: boolean,
) {
  const thread = replyThreadOf(run);
  const roots = askIds.filter((id) => id !== thread);
  const skip = [...askIds, ...releasedAsksOf(run)];
  const window = thread ? null : await sessionWindowAt(db, run.orgId, run.channelId, run.createdAt ?? after, run.id);
  const read = (where: SQL | undefined) =>
    db
      .select({ ...postFields, threadId: messages.threadId })
      .from(messages)
      .leftJoin(users, eq(users.id, messages.authorUserId))
      .leftJoin(agents, eq(agents.id, messages.authorAgentId))
      .where(
        and(
          eq(messages.orgId, run.orgId),
          eq(messages.channelId, run.channelId),
          where,
          newsAfter(after),
          sql`not (${messages.id} = any(${`{${skip.join(",")}}`}::uuid[]))`,
          excludeSelf ? sql`${messages.authorAgentId} is distinct from ${run.agentId}::uuid` : undefined,
        ),
      )
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(limit);
  const here = read(
    thread ? eq(messages.threadId, thread) : and(mainTimelineSql(), window ? inSessionSql(window, run.id) : undefined),
  );
  // Sort in the database, before Date drops the fractional millisecond.
  const posts = roots.length
    ? await here.unionAll(read(inArray(messages.threadId, roots))).orderBy(sql`created_at desc, id desc`)
    : await here;
  return posts.reverse();
}

type Activity = { count: number; names: string[] };
type Anchor = {
  channelId: string;
  threadId: string | null;
  after: Date;
  triggerId: string;
  exceptAgentId: string;
  runId?: string;
  createdAt?: Date;
};

/** Count only the first 200 eligible posts per visible conversation. Keep the trigger out by id:
 * its UUID may be later than its place, and the database keeps microseconds that Date does not. */
export async function writtenSinceEach(db: Executor, orgId: string, anchors: Anchor[]): Promise<Activity[]> {
  if (!anchors.length) return [];
  const input = anchors.map((a, i) => ({ ...a, i }));
  // Threads have their own history. Only a timeline with boundaries needs a session lookup.
  const unbounded = sql`q."threadId" is not null or not exists (
    select 1 from conversation_sessions s where s.org_id=${orgId}::uuid and s.channel_id=q."channelId"
  )`;
  const read = async (input: (Anchor & { i: number })[], scope: SQL, window: SQL) => {
    const result = await db.execute(sql`
    select q.i, case when ${scope} then to_json(array(
      select coalesce(u.name, a.name)
      from messages
      left join users u on u.id=messages.author_user_id
      left join agents a on a.id=messages.author_agent_id
      where messages.org_id=${orgId}::uuid and messages.channel_id=q."channelId"
        and (messages.thread_id=q."threadId" or (q."threadId" is null and ${mainTimelineSql()}))
        and ${newsAfter(sql`q.after`)} and messages.id <> q."triggerId"
        and messages.author_agent_id is distinct from q."exceptAgentId"
        and ${window}
      order by messages.created_at,messages.id limit 200
    ))::text end as authors
    from jsonb_to_recordset(${JSON.stringify(input)}::jsonb)
      as q(i int, "channelId" uuid, "threadId" uuid, after timestamptz, "triggerId" uuid, "exceptAgentId" uuid)
    order by q.i`);
    return rowsOf<{ i: number; authors: string | null }>(result);
  };
  const rows = await read(input, unbounded, sql`true`);
  const scoped = input.filter((a) => rows[a.i]?.authors === null);
  if (scoped.length) {
    // Deduplicate identical `(channelId, createdAt, runId)` session lookups and fetch boundaries in one batched query.
    const uniqueTargets: { channelId: string; at: Date; runId?: string }[] = [];
    const keyToIdx = new Map<string, number>();
    const scopedIdx = scoped.map((a) => {
      const at = a.createdAt ?? a.after;
      const key = `${a.channelId}:${at.getTime()}:${a.runId ?? ""}`;
      let idx = keyToIdx.get(key);
      if (idx === undefined) {
        idx = uniqueTargets.length;
        keyToIdx.set(key, idx);
        uniqueTargets.push({ channelId: a.channelId, at, runId: a.runId });
      }
      return idx;
    });
    const windows = await sessionWindowsAt(db, orgId, uniqueTargets);
    const filters = scoped.map((a, idx) => {
      const window = windows[scopedIdx[idx] as number] ?? null;
      return sql`(q.i <> ${a.i}::int or ${window ? inSessionSql(window, a.runId) : sql`false`})`;
    });
    for (const row of await read(scoped, sql`true`, and(...filters) ?? sql`false`)) rows[row.i] = row;
  }
  return rows.map(({ authors }) => {
    if (authors === null) throw new Error("Missing conversation activity");
    const names: (string | null)[] = JSON.parse(authors);
    return { count: names.length, names: [...new Set(names.filter((name) => name !== null))] };
  });
}

/** Who wrote in a waiting conversation after its trigger. */
export async function writtenSince(db: Executor, orgId: string, where: Anchor): Promise<Activity> {
  return (await writtenSinceEach(db, orgId, [where]))[0] ?? { count: 0, names: [] };
}
