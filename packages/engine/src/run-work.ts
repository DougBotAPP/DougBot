import { PERMISSION_TOOL } from "@dougbot/adapters";
import { and, type Executor, eq, inArray, rowsOf, schema, sql } from "@dougbot/db";
import type { ToolResult } from "./brains/types";
import { REACT_TOOL } from "./chat-tools";
import type { InterruptedStep, Transcript } from "./executor";
import { cutMarked, cutText } from "./format";
import { SET_GOAL_TOOL } from "./run-goal";
import { FINISH_STAGE_TOOL } from "./run-stages";
import { isSayNow, SAY_NOW_TOOL } from "./say-now";
import { maskCredentials } from "./tool-detail";
import { bareName, ON_DEMAND_FIND, ON_DEMAND_USE } from "./tools/directory";
import { neutralizeUntrusted } from "./untrusted";

const { agentRunSteps, teamActions } = schema;

type Run = { id: string; orgId: string };
const PREFIX = "(?:mcp__agentes__|default_api:)?";
const SCREEN = new RegExp(`^${PREFIX}(browser|desktop)_`);
const POLL = `^${PREFIX}${PERMISSION_TOOL}$`;
const HIDDEN = `^${PREFIX}(${REACT_TOOL}|${SAY_NOW_TOOL}|${SET_GOAL_TOOL}|${FINISH_STAGE_TOOL}|${ON_DEMAND_FIND}|${ON_DEMAND_USE})$|_${ON_DEMAND_FIND}$`;
type App = {
  name: string;
  connector: string | null;
  service: string | null;
  serviceIcon: string | null;
  n: number;
  seq: number;
};

/** One logo per app in first-use order. Only the lone call (or the one left after screen cards)
 * needs a time and outcome. Match its actual sequence, never a hidden poll of the same name. */
export async function replyWork(db: Executor, run: Run & { createdAt: Date }, hadTools = true) {
  const apps = hadTools
    ? rowsOf<App>(
        await db.execute(sql`
          select min(data->>'name') as name, min(data->>'connector') as connector,
            min(data->>'service') as service, min(data->>'serviceIcon') as "serviceIcon",
            count(*)::int as n, min(seq) as seq
          from ${agentRunSteps}
          where org_id=${run.orgId} and run_id=${run.id} and kind='tool_call'
            and coalesce(data->>'name','') !~ ${HIDDEN}
            and not (coalesce(data->>'name','') ~ ${POLL}
              and jsonb_typeof(data#>'{input,request_id}') is not distinct from 'string')
          group by coalesce(data->>'service',data->>'connector',
            substring(data->>'name' from ${SCREEN.source}), data->>'name')
          order by min(seq)`),
      )
    : [];
  const visible = apps.length === 1 ? apps : apps.filter((a) => !SCREEN.test(a.name));
  const single = visible.length === 1 && visible[0]?.n === 1 ? visible[0] : null;
  const [result] = single
    ? rowsOf<{ ms: number; failed: boolean }>(
        await db.execute(sql`
          select greatest(0, floor(extract(epoch from r.created_at)*1000)-floor(extract(epoch from c.created_at)*1000))::float8 as ms,
            r.data->'isError'='true'::jsonb as failed
          from ${agentRunSteps} c join ${agentRunSteps} r on r.org_id=c.org_id and r.run_id=c.run_id
          where c.org_id=${run.orgId} and c.run_id=${run.id} and c.seq=${single.seq}
            and jsonb_typeof(c.data->'toolUseId')='string' and c.data->>'toolUseId'<>''
            and r.kind='tool_result' and r.seq>c.seq and r.data->'toolUseId'=c.data->'toolUseId'
          order by r.seq limit 1`),
      )
    : [];
  const timing: { ms?: number; failed?: true } = result
    ? { ms: result.ms, ...(result.failed ? { failed: true as const } : {}) }
    : {};
  return {
    steps: apps.reduce((n, a) => n + a.n, 0),
    durationMs: Math.max(0, Date.now() - run.createdAt.getTime()),
    ...(apps.length === 1 ? timing : {}),
    calls: apps.slice(0, 12).map((a) => ({
      name: a.name,
      n: a.n,
      ...(a.connector ? { connector: a.connector } : {}),
      ...(a.service ? { service: a.service } : {}),
      ...(a.serviceIcon ? { serviceIcon: a.serviceIcon } : {}),
      ...(apps.length > 1 && a === single ? timing : {}),
    })),
  };
}

const MAX_INTERRUPTED_STEPS = 20;
const STEP_SUMMARY_MAX = 300;

function sanitizeStepSummary(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = neutralizeUntrusted(maskCredentials(raw)).replace(/\s+/g, " ").trim();
  if (!clean) return undefined;
  return cutMarked(clean, STEP_SUMMARY_MAX);
}

type Report = { id: string; name: string; input?: unknown; result?: ToolResult };
type Cut = NonNullable<Transcript["interruptedTurn"]>;

/** A server restart never spends a computer retry. Early and mid-turn drops have separate limits. */
export function continueWork(
  prev: Cut | undefined,
  prompt: string,
  labels: string[],
  cause?: Cut["cause"] | "early" | "drop",
  captured: InterruptedStep[] = [],
): Cut {
  const steps = [...(prev?.steps ?? []), ...captured].slice(-MAX_INTERRUPTED_STEPS);
  const early = (prev?.early ?? 0) + Number(cause === "early");
  return {
    prompt: prev?.prompt ?? prompt,
    executed: [...new Set([...(prev?.executed ?? []), ...labels])],
    drops: (prev?.drops ?? 0) + Number(cause === "drop"),
    ...(early ? { early } : {}),
    ...(cause && cause !== "drop" && cause !== "early" ? { cause } : {}),
    ...(steps.length ? { steps } : {}),
  };
}

/** One snapshot for both the list of completed actions and the backup's handoff (ADR doug-0094).
 * Index small headers first. Read summaries only for the final twenty surviving entries. */
export async function turnWork(db: Executor, run: Run, fromSeq: number, reported: Report[]) {
  const { seq, kind } = agentRunSteps;
  const scope = and(eq(agentRunSteps.orgId, run.orgId), eq(agentRunSteps.runId, run.id));
  const steps = rowsOf<{
    seq: number;
    kind: string;
    toolUseId: unknown;
    name: unknown;
    input: unknown;
    isError: boolean;
  }>(
    await db.execute(sql`
      select seq, kind, data->'toolUseId' as "toolUseId", data->'name' as name,
        case when kind='tool_call' then data->'input' end as input, data->'isError'='true'::jsonb as "isError"
      from ${agentRunSteps}
      where ${scope} and kind in ('tool_call','tool_result') and seq>${fromSeq}
      order by seq`),
  );
  const done = new Map<string | number, { name: string; label: string }>();
  const byId = new Map<string | number, InterruptedStep & { resultSeq?: number; content?: string }>();
  const talk = new Set<string>();
  for (const row of steps) {
    // Anonymous steps must never pair, even with a real toolUseId such as "call:1".
    const key = typeof row.toolUseId === "string" && row.toolUseId ? row.toolUseId : row.seq;
    const call = row.kind === "tool_call";
    const prior = byId.get(key);
    const name = typeof row.name === "string" ? row.name : (prior?.name ?? "tool");
    if (isSayNow(bareName(name))) {
      if (call && typeof key === "string") talk.add(key);
      continue;
    }
    if (typeof key === "string" && talk.has(key)) continue;
    const id = typeof key === "string" ? key : `${call ? "call" : "res"}:${row.seq}`;
    const label = call ? executedLabel(name, row.input) : (prior?.label ?? name);
    if (call) byId.set(key, { id, name, label, status: "interrupted" });
    else {
      const status = row.isError === true ? "failed" : "completed";
      byId.set(key, { id, name, label, status, resultSeq: row.seq });
      if (status === "completed" && typeof row.name === "string") done.set(key, { name, label });
    }
  }
  for (const { id, name, input, result } of reported) {
    if (isSayNow(bareName(name)) || talk.has(id)) continue;
    const label = executedLabel(name, input);
    done.set(id, { name, label });
    byId.set(id, { id, name, label, status: result?.isError ? "failed" : "completed", content: result?.content });
  }
  const executed = [...new Map([...done.values()].map((c) => [c.label, c])).values()];
  async function capture(): Promise<InterruptedStep[]> {
    const kept = [...byId.values()].slice(-MAX_INTERRUPTED_STEPS);
    if (!kept.length) return [];
    const ids = kept.flatMap((s) => s.resultSeq ?? []);
    const [results, actions] = await Promise.all([
      ids.length
        ? db
            .select({
              seq,
              content: sql<string | null>`case when jsonb_typeof(data->'content')='string' then data->>'content' end`,
            })
            .from(agentRunSteps)
            .where(and(scope, eq(kind, "tool_result"), inArray(seq, ids)))
        : [],
      db
        .select({ tool: teamActions.tool, summary: teamActions.summary, ref: teamActions.ref })
        .from(teamActions)
        .where(
          and(
            eq(teamActions.orgId, run.orgId),
            eq(teamActions.runId, run.id),
            inArray(
              teamActions.tool,
              kept.map((s) => s.name),
            ),
          ),
        )
        .orderBy(teamActions.createdAt)
        .catch(() => []),
    ]);
    const refs = new Map<string, string>();
    for (const a of actions) {
      const desc = sanitizeStepSummary(a.ref ? `${a.summary} (${a.ref})` : a.summary);
      if (desc) refs.set(a.tool, desc);
    }
    const texts = new Map(results.map((r) => [r.seq, r.content]));
    return kept.map(({ resultSeq, content, ...step }) => {
      const summary = sanitizeStepSummary(resultSeq === undefined ? content : texts.get(resultSeq));
      const externalRef = step.status === "interrupted" ? undefined : refs.get(step.name);
      return { ...step, ...(summary ? { summary } : {}), ...(externalRef ? { externalRef } : {}) };
    });
  }
  return {
    executed,
    capture,
    async resume(prev: Cut | undefined, prompt: string, cause: NonNullable<Cut["cause"]>): Promise<Cut> {
      return continueWork(
        prev,
        prompt,
        executed.map((c) => c.label),
        cause,
        await capture(),
      );
    },
  };
}

/**
 * A call a cut-off turn already ran, as its resumed turn reads it: the command's first line or the
 * path it touched ("Bash (git push origin main)", "Edit (src/app.ts)"), so it can tell which ran.
 */
function executedLabel(name: string, input: unknown): string {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  const changes = Array.isArray(i.changes) ? i.changes.map((c) => text((c as { path?: unknown })?.path)) : [];
  const what =
    (text(i.command) || text(i.code)).trim().split("\n")[0] ||
    text(i.file_path) ||
    text(i.notebook_path) ||
    text(i.path) ||
    changes.filter(Boolean).join(", ");
  const head = maskCredentials(what.trim().replace(/\s+/g, " "));
  return head ? `${name} (${head.length > 120 ? `${cutText(head, 119)}…` : head})` : name;
}
