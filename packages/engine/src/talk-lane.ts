import { and, type Executor, eq, inArray, schema, sql } from "@dougbot/db";
import { ensureOpenRouterModels, isAutoModel, modelInfo, parseCustomModel } from "@dougbot/providers";
import type { Agent } from "./agents";
import { autoLine, autoModelFor, brainModelForTier, orgAutoModels } from "./auto-model";
import { brainOf } from "./brain-settings";
import { mayHaveRows } from "./org-rows";
import { isRightHand } from "./right-hand";
import { revokeRunToolTokens } from "./run-tool-tokens";
import { type AgentRun, addRunStep } from "./runs";
import { type PolicyTool, toolKind } from "./tools/run-policy";

/**
 * A question between agents, answered first by the cheapest model of the agent's own AI, which may only read
 * (docs/adr/doug-0258-talk-lane.md). The cheap model talks and never works: its first try at anything but a read is
 * stopped by the Tool Gateway before it runs, everything else it tries is stopped too, and the run starts again, whole,
 * on the agent's own AI. Nothing here trusts what a model says it will do, nor how the question was worded.
 *
 * The state is on the run's trail (`context` steps, `data.talk`), the last one counting: any process that runs one of
 * its tools reads the same, and people see which AI talked and which one worked.
 */
export type TalkState =
  /** The cheap model answers, reads only. */
  | "open"
  /** It tried to act: nothing of this pass runs any more. */
  | "stopped"
  /** The agent's own AI has the run: the agent's ordinary rules. */
  | "work";

/** Why the agent's own AI took the run over. */
export type TalkHandover =
  /** It called a tool that isn't a read. */
  | "acted"
  /** It answered that it couldn't finish, or answered nothing. */
  | "unfinished"
  /** Its model or its computer failed, or a limit held it. */
  | "failed"
  /** Something else was sent to the run meanwhile. */
  | "more_work";

/** Unwinds a pass: `executeRun` starts the run again on the agent's own AI. */
export class TalkNeedsWork extends Error {
  constructor(readonly why: TalkHandover) {
    super(`talk pass over: ${why}`);
  }
}

const { agentConsultations, agentRunSteps, agentRuns } = schema;

/** Runs this process knows have no pass open and never will again: their tool calls ask nothing more. */
const settled = new Set<string>();
const SETTLED_MAX = 5000;
function settle(runId: string) {
  if (settled.size >= SETTLED_MAX) settled.clear();
  settled.add(runId);
}

/** The run's pass, read fresh; null: it never had one. */
export async function talkStateOf(db: Executor, runId: string): Promise<TalkState | null> {
  if (!runId || settled.has(runId)) return null;
  const [row] = await db
    .select({ state: sql<TalkState | null>`${agentRunSteps.data}->'talk'->>'state'` })
    .from(agentRunSteps)
    .where(and(eq(agentRunSteps.runId, runId), eq(agentRunSteps.kind, "context"), sql`${agentRunSteps.data} ? 'talk'`))
    .orderBy(sql`${agentRunSteps.seq} desc`)
    .limit(1);
  // A pass opens before the run's first tool call, so a call that finds none settles it.
  if (!row?.state || row.state === "work") settle(runId);
  return row?.state ?? null;
}

/** Whether a pass still holds the run to reads: a computer turn then gets none of the CLI's own tools (`locksTurn`). */
export async function talkHolds(db: Executor, runId: string): Promise<boolean> {
  const state = await talkStateOf(db, runId);
  return state === "open" || state === "stopped";
}

/** The run's own bookkeeping: nothing changes outside it. */
const OWN = new Set(["set_goal", "set_status"]);

/**
 * What the cheap model may call: a tool the policy table knows as a read, the search for tools, and its own
 * bookkeeping. An allowlist: a tool the table doesn't know, a connected app's tool with no read scope, a command, a
 * browser, a message to anyone, all belong to the agent's own AI.
 */
export function talkAllows(tool: PolicyTool): boolean {
  if (tool.sensitive || tool.destructiveHint) return false;
  const { kind } = toolKind(tool);
  return kind === "read" || kind === "directory" || kind === "pass" || (kind === "self" && OWN.has(tool.name));
}

export const TALK_STOPPED =
  "Not run. This needs work, and only this agent's own AI works: it takes the request over from the start. Stop here: call nothing else and write nothing.";

/** In this process, the turn to cut when its pass stops. */
const cuts = new Map<string, () => void>();
export function onTalkStopped(runId: string, cut: () => void) {
  cuts.set(runId, cut);
  return () => {
    if (cuts.get(runId) === cut) cuts.delete(runId);
  };
}

/**
 * The gateway's check, before anything of a call runs or asks: true when the call may not run. The first refused call
 * closes the pass, and from then on every call is refused, a read too, until the agent's own AI has the run.
 */
export async function talkRefuses(
  db: Executor,
  run: { id: string; orgId: string },
  tool: PolicyTool,
): Promise<boolean> {
  const state = await talkStateOf(db, run.id);
  if (state === null || state === "work") return false;
  if (state === "open") {
    if (talkAllows(tool)) return false;
    await addRunStep(db, run, "context", { talk: { state: "stopped", tool: tool.name } });
  }
  cuts.get(run.id)?.();
  return true;
}

const SHORT = /^[\s*_#>-]*status[\s*_]*:[\s*_]*(partial|blocked|failed|parcial|bloquead[oa]|falhou)\b/im;

/** An answer the cheap model doesn't stand behind: empty, or its own status line says it isn't done. */
export const talkFellShort = (answer: string) => answer.trim() === "" || SHORT.test(answer);

/** The agent on the small tier of its own AI (never a model by name, ADR doug-0225); null: it has no cheaper one. */
export async function talkThinker(db: Executor, agent: Agent): Promise<Agent | null> {
  const brain = brainOf(agent.brain);
  if (brain !== "model") {
    const model = brainModelForTier(brain, "small");
    if (!model || model === agent.brainModel) return null;
    // Never the agent's CLI session: that one holds its work, on the model that works.
    return { ...agent, brainModel: model, brainEffort: null, cliSession: false };
  }
  let line: Awaited<ReturnType<typeof autoLine>>;
  if (isAutoModel(agent.model)) line = await autoLine(db, agent);
  else if (parseCustomModel(agent.model)) return null;
  else line = { provider: modelInfo(agent.model)?.provider ?? "" };
  if (!line.provider || line.provider === "custom") return null;
  if (line.provider === "openrouter") await ensureOpenRouterModels();
  const tiers = (await orgAutoModels(db, agent.orgId))[line.provider];
  const model = autoModelFor(line.provider, "small", tiers);
  // Another maker's model would need another key.
  if (!model || model === agent.model || modelInfo(model)?.provider !== line.provider) return null;
  return { ...agent, model, brainEffort: null };
}

/** What other agents sent that woke the run. */
async function askedOf(db: Executor, run: Pick<AgentRun, "id" | "orgId">) {
  if (!(await mayHaveRows(db, run.orgId, "consultations"))) return [];
  return db
    .select({ kind: agentConsultations.kind, text: agentConsultations.question })
    .from(agentConsultations)
    .where(and(eq(agentConsultations.orgId, run.orgId), eq(agentConsultations.targetRunId, run.id)));
}

/** Only questions woke the run, and at least one: a hand-off (`tell_agent`) is work from the start. */
async function onlyQuestions(db: Executor, run: Pick<AgentRun, "id" | "orgId">): Promise<boolean> {
  const rows = await askedOf(db, run);
  return rows.length > 0 && rows.every((r) => r.kind === "question");
}

/** What another agent asked or handed over, in its words, for a run that answers it; null: any other run. */
export async function handedRequest(
  db: Executor,
  run: Pick<AgentRun, "id" | "orgId" | "trigger" | "hop">,
): Promise<string | null> {
  if (run.trigger !== "dm" || run.hop === 0) return null;
  const rows = await askedOf(db, run);
  return rows.length > 0 ? rows.map((r) => r.text).join("\n") : null;
}

/**
 * The agent as the run's pass thinks with it, opening the pass on a run that hasn't started; null: the agent's own AI
 * answers. A pass that was stopped, or left open on a server that turned the lane off, ends here (`TalkNeedsWork`):
 * the cheap model never gets a run back.
 */
export async function talkPass(
  db: Executor,
  agent: Agent,
  run: AgentRun,
  options: { on: boolean; mayOpen: boolean },
): Promise<Agent | null> {
  // No agent asked for a run at hop 0: a person's own message costs no look at the trail.
  if (run.trigger !== "dm" || run.hop === 0 || run.background || run.workId || run.issueId) return null;
  // Read with the lane off too: a pass left open by a server that had it on would hold the agent's own AI to reads.
  const state = await talkStateOf(db, run.id);
  if (state === "work") return null;
  if (state === "stopped") throw new TalkNeedsWork("acted");
  if (state === null && (!options.on || !options.mayOpen || run.transcript || run.turns > 0)) return null;
  const thinker =
    options.on && !isRightHand(agent) && !agent.labFrom && (await onlyQuestions(db, run))
      ? await talkThinker(db, agent)
      : null;
  if (state === "open") {
    if (!thinker) throw new TalkNeedsWork("failed");
    return thinker;
  }
  if (!thinker) return null;
  settled.delete(run.id);
  const brain = brainOf(thinker.brain);
  await addRunStep(db, run, "context", {
    talk: { state: "open", brain, model: brain === "model" ? thinker.model : thinker.brainModel },
  });
  return thinker;
}

/**
 * Hands the run to the agent's own AI, from the question on. In this order: the cheap turn's tool tokens stop working,
 * so a process of it still alive can't act once the rules open, and only then does the run lose its transcript and
 * its session and the trail say `work`, in one transaction.
 */
export async function handToWork(db: Executor, runId: string, why: TalkHandover): Promise<boolean> {
  await revokeRunToolTokens(db, { runId });
  return db.transaction(async (tx) => {
    const [run] = await tx
      .update(agentRuns)
      .set({ transcript: null, brain: null, brainSessionId: null, turns: 0, updatedAt: new Date() })
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.status, "running")))
      .returning({ id: agentRuns.id, orgId: agentRuns.orgId });
    if (!run) return false;
    await addRunStep(tx, run, "context", { talk: { state: "work", why } });
    return true;
  });
}

/** After an answered pass: no later run picks its session up, which would think for work on the cheap model's words. */
export async function dropTalkSession(db: Executor, runId: string) {
  await db
    .update(agentRuns)
    .set({ brainSessionId: null })
    .where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, ["done", "failed", "canceled"])));
}
