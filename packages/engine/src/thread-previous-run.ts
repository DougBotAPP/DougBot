import { and, desc, type Executor, eq, lt, ne, schema, sql } from "@dougbot/db";
import { type ThreadAutoPick, threadAutoPick } from "./auto-model";
import { inChannelRun, inSessionOf } from "./run-scope";
import { replyThreadOf } from "./runs";

/**
 * The agent's run before this one where it answers (the same thread, or the session in front of the channel's main
 * timeline), as the prompt cache sees it: what its last model call sent (`prefix`, `prompt-prefix.ts`) and the model
 * "Automático" last picked for the thread's work (`pick`, `stickyChoice`). Reads a few keys of a few rows, never a
 * whole transcript. Null: no run before.
 */
export interface PreviousThreadRun {
  id: string;
  /** `Transcript.prefix` of that run, unchecked (older rows have none). */
  prefix: unknown;
  /**
   * The latest pick that was the thread's own, with when that run last worked: a quick answer or a greeting in between
   * thought with another model and left that cache as it was (`threadAutoPick`). Null: none among the last runs.
   */
  pick: ThreadAutoPick | null;
}

/** How many runs back the thread's own pick is looked for, past quick answers and greetings. */
const RUNS_READ = 5;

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
  const rows = await db
    .select({
      id: r.id,
      finishedAt: r.finishedAt,
      updatedAt: r.updatedAt,
      prefix: sql<unknown>`${r.transcript}->'prefix'`,
      autoModel: sql<unknown>`${r.transcript}->'autoModel'`,
    })
    .from(r)
    .where(
      and(
        eq(r.orgId, run.orgId),
        eq(r.agentId, run.agentId),
        eq(r.channelId, run.channelId),
        replyThreadOf(run) ? eq(r.threadRootId, run.threadRootId) : inChannelRun(sql`${r}`),
        // A new session starts another conversation: nothing of the one before is in its prompt, or worth keeping for it.
        inSessionOf(sql`${r}`, run.createdAt, run.id),
        ne(r.id, run.id),
        lt(r.createdAt, run.createdAt),
      ),
    )
    .orderBy(desc(r.createdAt))
    .limit(RUNS_READ);
  const latest = rows[0];
  if (!latest) return null;
  let pick: ThreadAutoPick | null = null;
  for (const row of rows) {
    pick = threadAutoPick(row.autoModel, row.finishedAt ?? row.updatedAt);
    if (pick) break;
  }
  return { id: latest.id, prefix: latest.prefix ?? null, pick };
}
