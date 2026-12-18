import { and, desc, type Executor, eq, lt, ne, schema, sql } from "@dougbot/db";
import { inChannelRun } from "./run-scope";
import { replyThreadOf } from "./runs";

/**
 * The agent's run before this one where it answers (the same thread, or the channel's main timeline), as the prompt
 * cache sees it: what its last model call sent (`prefix`, `prompt-prefix.ts`) and when it last worked. Reads a few keys
 * of one row's transcript, never the whole of it. Null: no run before.
 */
export interface PreviousThreadRun {
  id: string;
  /** When it last worked: its end, else its last update. */
  at: Date;
  /** `Transcript.prefix` of that run, unchecked (older rows have none). */
  prefix: unknown;
}

export async function previousThreadRun(
  db: Executor,
  run: {
    id: string;
    orgId: string;
    agentId: string;
    channelId: string;
    threadRootId: string;
    triggerMessageId: string;
    replyInThread: boolean;
    createdAt: Date;
  },
): Promise<PreviousThreadRun | null> {
  const r = schema.agentRuns;
  const [row] = await db
    .select({
      id: r.id,
      finishedAt: r.finishedAt,
      updatedAt: r.updatedAt,
      prefix: sql<unknown>`${r.transcript}->'prefix'`,
    })
    .from(r)
    .where(
      and(
        eq(r.orgId, run.orgId),
        eq(r.agentId, run.agentId),
        eq(r.channelId, run.channelId),
        replyThreadOf(run) ? eq(r.threadRootId, run.threadRootId) : inChannelRun(sql`${r}`),
        ne(r.id, run.id),
        lt(r.createdAt, run.createdAt),
      ),
    )
    .orderBy(desc(r.createdAt))
    .limit(1);
  if (!row) return null;
  return { id: row.id, at: row.finishedAt ?? row.updatedAt, prefix: row.prefix ?? null };
}
