import { type Database, type Executor, eq, inArray, schema } from "@dougbot/db";
import { isAutoModel } from "@dougbot/providers";
import { type Agent, getAgent } from "./agents";
import { ownsOrManagesAgent } from "./audience";
import {
  type AgentBrainView,
  brainOf,
  brainOptions,
  defaultBrainModel,
  getAgentBrain,
  isBrainEffortSetting,
  isBrainKind,
  normalizeBrainModel,
} from "./brain-settings";
import { brainAccountFor, planThinksFor } from "./brains/select";
import { type BrainKind, isComputerBrain } from "./brains/types";
import { hasOrgResource } from "./cache";
import { modelInfoFor } from "./credentials";
import { ForbiddenError, NotFoundError } from "./errors";
import type { ModelGateway } from "./gateway";
import { getMachine, type MachineRow, machineOnline } from "./machines";
import type { MissionDeps, MissionExecutor, MissionRow } from "./missions";
import { missionExecutors, missionOfThread, OPEN_MISSION_STATUSES, requireMission } from "./missions";
import { missionBrain } from "./missions-engine";
import { type Membership, requirePermission } from "./organizations";
import {
  type RoutineBrainInput,
  type RoutineBrainSetting,
  type RoutineThinkerFields,
  resolveRoutineBrainInput,
  restrictedBaseView,
  routineBrainOf,
  routineThinker,
} from "./routine-brain";

/**
 * "Quem programa" with any AI the lead can use (docs/adr/doug-0217-dev-area.md, addendum 2026-12-21 (3)): a plan on
 * its computer with the account, model and effort the person picked, or an API model. It is the mission's alone
 * (`missions.ai`): the agent's own AI stays as it is, as a routine's own does (docs/adr/doug-0085-routine-brain.md),
 * whose rules on who may pick what are these too.
 */

/** What a mission stores for who programs. */
export interface MissionProgrammer {
  executor: MissionExecutor;
  ai: RoutineBrainSetting | null;
  brain: BrainKind | null;
  brainModel: string | null;
}

/** An executor alone, as before any AI could be picked. */
export const executorAlone = (executor: MissionExecutor): MissionProgrammer => ({
  executor,
  ai: null,
  brain: null,
  brainModel: null,
});

const KIND_OF = { claude: "claude_code", codex: "codex" } as const;

/** Claude Code and Codex run a mission's items too; every other AI does the work itself. */
export const executorOfAi = (ai: Pick<RoutineBrainSetting, "brain">): MissionExecutor =>
  ai.brain === "claude_code" ? "claude" : ai.brain === "codex" ? "codex" : "agent";

/** Codex and Claude Code aside, the picked AI writes the code itself: no item is handed to another CLI. */
export const programsAlone = (mission: Pick<MissionRow, "ai">) => {
  const ai = routineBrainOf(mission.ai);
  return ai !== null && executorOfAi(ai) === "agent";
};

/** What such a mission's AI is told where it would hand the work over. */
export const PROGRAMS_ALONE =
  'the people chose you to write this mission\'s code: do the work yourself with your file tools and run_code. Use start_task only with executor "shell", for a long command (a build, a test suite).';

const programmerOf = (ai: RoutineBrainSetting): MissionProgrammer => ({
  executor: executorOfAi(ai),
  ai,
  brain: ai.brain,
  brainModel: ai.brain === "model" || isAutoModel(ai.model) ? null : ai.model,
});

/**
 * Whether Claude Code or Codex has something to think with for this agent on its computer, and with what: the agent's
 * own account, one that stands for the computer's sign-in, or that sign-in where it is its owner's.
 */
async function signInFor(db: Executor, agent: Agent, machine: MachineRow, kind: BrainKind) {
  const as = brainOf(agent.brain) === kind ? agent : { ...agent, brain: kind, brainModel: null, brainAccountId: null };
  const account = await brainAccountFor(db, as, kind, machine.id);
  if (account)
    return account.status === "active" && (await planThinksFor(db, as, machine.id, account)) ? account : null;
  if (kind === "claude_code" && machine.executors?.claude?.loggedIn === false) return null;
  return (await planThinksFor(db, as, machine.id, undefined)) ? ("own" as const) : null;
}

/** Claude Code or Codex on that sign-in; the mission keeps the account only where the agent's own AI is another. */
function onSignIn(
  agent: Agent,
  kind: "claude_code" | "codex",
  signIn: { id: string } | "own",
  model: string | null = null,
): MissionProgrammer {
  const executor = executorOfAi({ brain: kind });
  if (signIn === "own" || brainOf(agent.brain) === kind) return { ...executorAlone(executor), brainModel: model };
  return programmerOf({ brain: kind, model, account: signIn.id, effort: null });
}

type SignInResult = Awaited<ReturnType<typeof signInFor>>;

/**
 * Who programs when nobody picked: Claude Code where the computer has it (then Codex, then the agent), as always; but
 * where that CLI has nothing to sign in with for this agent, the agent's own AI, which does.
 */
export async function defaultProgrammer(
  db: Executor,
  agent: Agent,
  machine: MachineRow | null,
  executor: MissionExecutor,
  prechecked?: Partial<Record<"claude_code" | "codex", SignInResult>>,
): Promise<MissionProgrammer> {
  if (executor === "agent" || !machine) return executorAlone(executor);
  const kind = KIND_OF[executor];
  const signIn =
    prechecked && kind in prechecked ? (prechecked[kind] ?? null) : await signInFor(db, agent, machine, kind);
  if (signIn) return onSignIn(agent, kind, signIn);
  const own = brainOf(agent.brain);
  if (own === kind) return executorAlone(executor);
  return { ...executorAlone(executorOfAi({ brain: own })), brain: own === "model" ? null : own };
}

const machineOfAgent = async (db: Database, orgId: string, machineId: string | null) => {
  const machine = machineId ? await getMachine(db, orgId, machineId) : null;
  return machine && !machine.deletedAt ? machine : null;
};

/**
 * The person's pick, checked by a routine's rules: who owns or manages the agent picks among every plan and account it
 * can use; anyone else, among the workspace's API keys, the agent's own plan, and Claude Code or Codex where they
 * already sign in for this agent.
 */
export async function resolveMissionAi(
  deps: { db: Database; gateway?: Pick<ModelGateway, "hasModelCredential"> },
  userId: string,
  orgId: string,
  agent: Agent,
  membership: Membership,
  input: RoutineBrainInput,
): Promise<MissionProgrammer> {
  const kind = input.brain?.brain;
  if (
    !ownsOrManagesAgent(agent, userId, membership) &&
    (kind === "claude_code" || kind === "codex") &&
    kind !== brainOf(agent.brain) &&
    !input.brain?.account
  ) {
    const machine = await machineOfAgent(deps.db, orgId, agent.machineId);
    const signIn = machine ? await signInFor(deps.db, agent, machine, kind) : null;
    if (!signIn) throw new ForbiddenError("Only an admin or the agent's owner can switch plans", "brain.not_allowed");
    const model = normalizeBrainModel(kind, input.brain?.model ?? null, null);
    return onSignIn(agent, kind, signIn, isAutoModel(model) ? null : model);
  }
  return programmerOf(await resolveRoutineBrainInput(deps, userId, orgId, agent, membership, null, input));
}

/** A mission's picked AI as anyone who reads the mission sees it. */
export interface MissionAiSummary {
  brain: BrainKind;
  /** The API model, or the plan's model; null: the plan's default. */
  model: string | null;
  /** Its maker (`anthropic`, `deepseek`) or the coding plan's provider; null: the plan's own CLI says it. */
  provider: string | null;
}

/** `MissionView.ai` of each mission, the accounts' providers read once. */
export async function missionAiSummaries(db: Database, rows: readonly Pick<MissionRow, "id" | "orgId" | "ai">[]) {
  const picked = new Map(
    rows.flatMap((r) => {
      const ai = routineBrainOf(r.ai);
      return ai ? [[r.id, { ai, orgId: r.orgId }] as const] : [];
    }),
  );
  const accounts = [...new Set([...picked.values()].flatMap(({ ai }) => (ai.account ? [ai.account] : [])))];
  const modelPairs = new Map<string, { orgId: string; model: string }>();
  for (const { ai, orgId } of picked.values()) {
    if (ai.brain !== "model" || !ai.model || isAutoModel(ai.model)) continue;
    const key = `${orgId}\0${ai.model}`;
    if (!modelPairs.has(key)) modelPairs.set(key, { orgId, model: ai.model });
  }
  const { machineAccounts } = schema;
  const [accountRows, modelEntries] = await Promise.all([
    accounts.length
      ? db
          .select({ id: machineAccounts.id, provider: machineAccounts.provider })
          .from(machineAccounts)
          .where(inArray(machineAccounts.id, accounts))
      : Promise.resolve([]),
    Promise.all(
      [...modelPairs.entries()].map(
        async ([key, { orgId, model }]) =>
          [key, (await modelInfoFor(db, model, orgId).catch(() => null))?.provider ?? null] as const,
      ),
    ),
  ]);
  const providers = new Map(accountRows.map((a) => [a.id, a.provider] as const));
  const makers = new Map<string, string | null>(modelEntries);
  return (row: Pick<MissionRow, "id">): MissionAiSummary | null => {
    const entry = picked.get(row.id);
    if (!entry) return null;
    const { ai, orgId } = entry;
    const provider =
      ai.brain === "model" ? makers.get(`${orgId}\0${ai.model ?? ""}`) : ai.account && providers.get(ai.account);
    return { brain: ai.brain, model: ai.model, provider: provider || null };
  };
}

/** What the picker reads: the lead's AIs, scoped to who asks, with who programs in the agent's place. */
export interface MissionAiView extends AgentBrainView {
  /** The API model the picker marks. */
  apiModel: string;
  /** The caller owns or manages the agent: every plan and account is theirs to pick. */
  fullAccess: boolean;
}

export async function getMissionAi(
  deps: MissionDeps,
  userId: string,
  orgId: string,
  agentId: string,
  missionId?: string | null,
): Promise<MissionAiView> {
  const { db } = deps;
  let membership: Membership;
  let mission: MissionRow | null;
  let agent: Agent | null;
  if (missionId) {
    const [permRes, missionRes] = await Promise.allSettled([
      requirePermission(db, userId, orgId, "assign_work"),
      requireMission(deps, userId, orgId, missionId),
    ]);
    if (permRes.status === "rejected") throw permRes.reason;
    if (missionRes.status === "rejected") throw missionRes.reason;
    membership = permRes.value;
    mission = missionRes.value.mission;
    agent = await getAgent(db, orgId, mission.agentId);
  } else {
    [membership, agent] = await Promise.all([
      requirePermission(db, userId, orgId, "assign_work"),
      getAgent(db, orgId, agentId),
    ]);
    mission = null;
  }
  if (!agent || agent.archivedAt) throw new NotFoundError("Agent not found");
  const fullAccess = ownsOrManagesAgent(agent, userId, membership);
  const machine = await machineOfAgent(db, orgId, agent.machineId);
  const available = machine ? missionExecutors(machine).available : [];
  const start: MissionExecutor = available.includes("claude")
    ? "claude"
    : available.includes("codex")
      ? "codex"
      : "agent";
  const [full, signInPairs, fullDefaultNow] = await Promise.all([
    fullAccess ? getAgentBrain({ db }, userId, orgId, agent.id) : restrictedBaseView(db, userId, orgId, agent),
    // Someone else's agent: Claude Code and Codex by name alone, where they sign in for it.
    fullAccess || !machine
      ? ([] as (readonly ["claude_code" | "codex", SignInResult])[])
      : Promise.all(
          (["claude", "codex"] as const).map(
            async (e) =>
              [KIND_OF[e], available.includes(e) ? await signInFor(db, agent, machine, KIND_OF[e]) : null] as const,
          ),
        ),
    fullAccess && !mission ? defaultProgrammer(db, agent, machine, start) : Promise.resolve(null),
  ]);
  const prechecked: Partial<Record<"claude_code" | "codex", SignInResult>> = {};
  const offered = new Set<string>();
  for (const [kind, signIn] of signInPairs) {
    prechecked[kind] = signIn;
    if (signIn) offered.add(kind);
  }
  const base: AgentBrainView = fullAccess
    ? full
    : {
        ...full,
        ownSignIn: full.ownSignIn || offered.has("claude_code") || offered.has("codex"),
        options: brainOptions(machine).map((o) =>
          offered.has(o.kind) ? o : (full.options.find((x) => x.kind === o.kind) ?? o),
        ),
      };
  const now: MissionProgrammer = mission
    ? {
        executor: mission.executor as MissionExecutor,
        ai: routineBrainOf(mission.ai),
        brain: isBrainKind(mission.brain) ? mission.brain : null,
        brainModel: mission.brainModel,
      }
    : (fullDefaultNow ?? (await defaultProgrammer(db, agent, machine, start, prechecked)));
  const thinker = routineThinker(agent, now.ai);
  const brain = now.ai?.brain ?? missionBrain(now).brain;
  const own = brainOf(thinker.brain) === brain;
  const model = brain === "model" ? null : (now.ai?.model ?? now.brainModel ?? (own ? thinker.brainModel : null));
  const account = brain === "model" || !own ? null : thinker.brainAccountId;
  return {
    ...base,
    computer: machine
      ? { ...(base.computer ?? { machineId: machine.id, name: machine.name }), online: machineOnline(machine) }
      : null,
    brain,
    model,
    effectiveModel: brain === "model" ? null : (model ?? defaultBrainModel(brain)),
    // Only an account the caller's list names: another's stays unsaid.
    account: account && base.accounts.some((a) => a.id === account) ? account : null,
    effort: own && isBrainEffortSetting(thinker.brainEffort) ? thinker.brainEffort : null,
    apiModel: thinker.model,
    fullAccess,
  };
}

/** The agent as it thinks in its open mission's thread, with the mission's AI in place of its own; null: none picked. */
export async function missionThinker<T extends { orgId: string }>(
  db: Executor,
  agent: T,
  run: { orgId: string; agentId?: string; threadRootId?: string | null; triggerMessageId?: string | null },
): Promise<T | null> {
  if (!run.threadRootId || !run.agentId || run.threadRootId === run.triggerMessageId) return null;
  const any = await hasOrgResource(run.orgId, "missions", async () => {
    const { missions } = schema;
    const [row] = await db.select({ id: missions.id }).from(missions).where(eq(missions.orgId, run.orgId)).limit(1);
    return Boolean(row);
  });
  if (!any) return null;
  const mission = await missionOfThread(db, run.orgId, run.threadRootId);
  if (!mission || mission.agentId !== run.agentId || !OPEN_MISSION_STATUSES.includes(mission.status)) return null;
  const ai = routineBrainOf(mission.ai);
  // A plan's account lives on the computer it was picked on.
  if (!ai || (isComputerBrain(ai.brain) && !mission.machineId)) return null;
  return routineThinker(agent as unknown as RoutineThinkerFields, ai) as unknown as T;
}
