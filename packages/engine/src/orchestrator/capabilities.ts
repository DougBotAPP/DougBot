import { isAccountKind, isBrainEffort } from "@dougbot/adapters/machine-protocol";
import { and, type Database, eq, isNull, schema, sql } from "@dougbot/db";
import { modelProvider } from "@dougbot/providers";
import { planModelValue, planOf, standInEfforts } from "@dougbot/providers/plans";
import type { Agent } from "../agents";
import { brainModelOptions, brainOf, isBrainKind, normalizeBrainModel } from "../brain-settings";
import { taskLaneCapacity } from "../cli-session/lanes";
import { NotFoundError, ValidationError } from "../errors";
import { accountServesSql } from "../plan-access";
import { personBehindCall } from "../requester";
import type { ToolContext } from "../tools/types";
import type { OrchestratorTarget } from "./types";

const { agents, agentRuns, machineAccounts, machines } = schema;
type Caller = Pick<ToolContext, "orgId" | "agentId" | "runId" | "triggerMessageId">;

export async function orchestrationParent(db: Database, ctx: Caller) {
  const [parent] = await db
    .select({ run: agentRuns, agent: agents })
    .from(agentRuns)
    .innerJoin(agents, and(eq(agents.orgId, agentRuns.orgId), eq(agents.id, agentRuns.agentId)))
    .where(
      and(
        eq(agentRuns.orgId, ctx.orgId),
        eq(agentRuns.id, ctx.runId),
        eq(agentRuns.agentId, ctx.agentId),
        eq(agentRuns.triggerMessageId, ctx.triggerMessageId),
        isNull(agents.archivedAt),
        isNull(agents.deletedAt),
      ),
    );
  if (!parent) throw new NotFoundError("Parent run not found");
  return parent;
}

// Both the requester and the selected agent must be allowed to use the account (ADR 0059 §3).
async function accountsFor(db: Database, agent: Agent, person: string | null) {
  if (!agent.machineId) return [];
  const [machine] = await db
    .select({ executors: machines.executors })
    .from(machines)
    .where(and(eq(machines.id, agent.machineId), eq(machines.orgId, agent.orgId)));
  if (!machine) return [];
  const rows = await db
    .select({ accountId: machineAccounts.id, kind: machineAccounts.kind, provider: machineAccounts.provider })
    .from(machineAccounts)
    .where(
      and(
        eq(machineAccounts.orgId, agent.orgId),
        eq(machineAccounts.machineId, agent.machineId),
        eq(machineAccounts.status, "active"),
        accountServesSql(person),
        accountServesSql(agent.ownerUserId),
      ),
    )
    .orderBy(sql`${machineAccounts.useOrder} asc nulls last`, machineAccounts.createdAt, machineAccounts.id);
  return rows.flatMap(({ accountId, kind, provider }) => {
    if (!isAccountKind(kind)) return [];
    const plan = kind === "claude_code" && planOf(provider);
    const models = plan
      ? plan.claudeCode.models.map(planModelValue)
      : brainModelOptions(kind, machine).map((m) => m.value);
    return [{ accountId, brain: kind, provider, models, efforts: standInEfforts(kind) }];
  });
}

export async function listOrchestratorCapabilities(db: Database, ctx: Caller) {
  const { agent } = await orchestrationParent(db, ctx);
  const person = await personBehindCall({ ...ctx, db });
  return {
    accounts: await accountsFor(db, agent, person),
    lanes: await taskLaneCapacity(db, ctx.orgId, ctx.agentId),
  };
}

/** Resolve again on execution, including after a pause. A revoked account must never fall through to another login. */
export async function resolveTarget(
  db: Database,
  agent: Agent,
  person: string | null,
  target: OrchestratorTarget,
): Promise<OrchestratorTarget> {
  const { accountId, model, effort } = target;
  if (!Object.keys(target).length) return {};
  if ((target.brain !== undefined && !isBrainKind(target.brain)) || (effort !== undefined && !isBrainEffort(effort)))
    throw new ValidationError("Invalid brain or effort");
  const brain = target.brain ?? (accountId ? undefined : brainOf(agent.brain));
  if (brain === "model") {
    if (
      accountId ||
      (model !== undefined && !modelProvider(model)) ||
      (effort && !["low", "medium", "high"].includes(effort))
    )
      throw new ValidationError("Invalid API model or effort");
    return { brain, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  }
  const accounts = await accountsFor(db, agent, person);
  const candidates = accounts.filter((a) => (!brain || brain === a.brain) && (!accountId || accountId === a.accountId));
  const account = candidates.find((a) => a.accountId === agent.brainAccountId) ?? candidates[0];
  if (!account) throw new ValidationError("No authorized account for this target");
  const value = normalizeBrainModel(account.brain, model);
  if (
    (model !== undefined && (!value || !account.models.includes(value))) ||
    (effort && !account.efforts.includes(effort))
  )
    throw new ValidationError("Unsupported account model or effort");
  return {
    brain: account.brain,
    accountId: account.accountId,
    ...(value ? { model: value } : {}),
    ...(effort ? { effort } : {}),
  };
}

export function withOrchestratorTarget(agent: Agent, target: OrchestratorTarget): Agent {
  if (!target.brain) return agent;
  const same = agent.brain === target.brain && (agent.brainAccountId ?? undefined) === target.accountId;
  return {
    ...agent,
    brain: target.brain,
    brainAccountId: target.accountId ?? null,
    model: target.brain === "model" ? (target.model ?? agent.model) : agent.model,
    brainModel: target.brain === "model" ? null : (target.model ?? (same ? agent.brainModel : null)),
    brainEffort: target.effort ?? (same ? agent.brainEffort : null),
    brainAccountPinned: true,
    fallbackMode: "pinned",
    brainChain: null,
    ...(same ? {} : { brainAccountLentBy: null, brainExtraUsage: false }),
  };
}
