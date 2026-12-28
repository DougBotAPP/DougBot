import { and, desc, type Executor, eq, schema, sql } from "@dougbot/db";
import { type ThreadAutoPick, threadAutoPick } from "./auto-model";
import { inChannelRun, inSessionOf, runInstant } from "./run-scope";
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
  /** `Transcript.toolGroups` of that run (the groups it listed up front), when recorded. */
  toolGroups?: string[] | null;
  /** `Transcript.toolGroupsSource` of that run, so warm turns only preserve full work prefixes. */
  toolGroupsSource?: string | null;
  /** When that run last finished or updated (ms since the epoch), for prompt-cache liveness (`cacheLifeMs`). */
  at?: number;
  /** Tool calls on that run alone. The caller still intersects these with the current grants. */
  tools: string[];
  /** Successful calls in completed turns, newest first. Empty turns count against recurrence. */
  successes?: string[][];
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
  { tools = true, model = true, history = false } = {},
): Promise<PreviousThreadRun | null> {
  const r = schema.agentRuns;
  const at = runInstant(run.createdAt, run.id, run.orgId, run.channelId);
  const order = [desc(r.createdAt), desc(r.id)];
  // Older calls inform prediction only when requested. Read steps once, in the same snapshot as the prefix.
  const first = model || history ? sql`row_number() over (order by ${sql.join(order, sql`, `)}) = 1` : sql`true`;
  const rows = await db
    .select({
      id: r.id,
      finishedAt: r.finishedAt,
      updatedAt: r.updatedAt,
      prefix: sql<unknown>`case when ${first} then ${r.transcript}->'prefix' end`,
      toolGroups: tools ? sql<unknown>`case when ${first} then ${r.transcript}->'toolGroups' end` : sql<null>`null`,
      toolGroupsSource: tools
        ? sql<string | null>`case when ${first} then ${r.transcript}->>'toolGroupsSource' end`
        : sql<null>`null`,
      autoModel: model ? sql<unknown>`${r.transcript}->'autoModel'` : sql`null`,
      successes: history
        ? sql<string[] | null>`case when ${r.status} = 'done' then (
          select json_agg(distinct s.data->>'name') from agent_run_steps s
          where s.org_id = ${r}.org_id and s.run_id = ${r}.id and s.kind = 'tool_result'
            and s.data->>'name' is not null and s.data->>'isError' = 'false'
        ) end`
        : sql<null>`null`,
      tools: tools
        ? sql<string[] | null>`case when ${first} then (
        select json_agg(distinct s.data->>'name') from agent_run_steps s
        where s.org_id = ${r}.org_id and s.run_id = ${r}.id and s.kind = 'tool_call'
          and s.data->>'name' is not null
      ) end`
        : sql<null>`null`,
    })
    .from(r)
    .where(
      and(
        eq(r.orgId, run.orgId),
        eq(r.agentId, run.agentId),
        eq(r.channelId, run.channelId),
        replyThreadOf(run) ? eq(r.threadRootId, run.threadRootId) : inChannelRun(sql`${r}`),
        // A new session starts another conversation: nothing of the one before is in its prompt, or worth keeping for it.
        inSessionOf(sql`${r}`, at, run.id),
        sql`(${r.createdAt}, ${r.id}) < (${at}, ${run.id}::uuid)`,
      ),
    )
    .orderBy(...order)
    .limit(model || history ? RUNS_READ : 1)
    // The driver keys prepared statements by SQL and parameter types. Each shape gets its own plan.
    .prepare("previous_thread_run")
    .execute();
  const latest = rows[0];
  if (!latest) return null;
  let pick: ThreadAutoPick | null = null;
  for (const row of rows) {
    pick = threadAutoPick(row.autoModel, row.finishedAt ?? row.updatedAt);
    if (pick) break;
  }
  const prevGroups = Array.isArray(latest.toolGroups)
    ? latest.toolGroups.filter((g): g is string => typeof g === "string")
    : null;
  return {
    id: latest.id,
    prefix: latest.prefix ?? null,
    ...(tools && prevGroups !== null
      ? { toolGroups: prevGroups, toolGroupsSource: latest.toolGroupsSource ?? null }
      : {}),
    at: (latest.finishedAt ?? latest.updatedAt).getTime(),
    tools: latest.tools ?? [],
    ...(history ? { successes: rows.map((row) => row.successes ?? []) } : {}),
    pick,
  };
}
