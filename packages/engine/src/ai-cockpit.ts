import { type BrainEffort, type BrainSpeed, isBrainSpeed, type PubSub } from "@dougbot/adapters";
import { type AgentBrainChain, and, asc, type Database, eq, isNull, schema, sql } from "@dougbot/db";
import { type ContextLimit, isContextLimit } from "@dougbot/providers";
import { type RoutineBrainSetting, readAgentBrainChain, routineBrainOf } from "./account-policy";
import { updateAgent } from "./agents";
import { answersOthers, audienceOf, listsAgentTo, managesAgent } from "./audience";
import {
  type AiComputer,
  type BrainComputer,
  type BrainEffortSetting,
  type BrainMachineOptions,
  type BrainOption,
  brainOf,
  brainOptions,
  candidateMachines,
  defaultBrainModel,
  isBrainEffortSetting,
  listAiAccounts,
  setAgentBrain,
} from "./brain-settings";
import type { BrainKind } from "./brains/types";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishAgentsChanged } from "./events";
import type { MachineAccountView } from "./machine-accounts";
import { machineOnline, publishMachineAgentsChanged } from "./machines";
import { lackedModelsOf } from "./model-quota";
import { can, requirePermission } from "./organizations";
import { isRightHand } from "./right-hand";

export interface AiCockpitAgent {
  agentId: string;
  name: string;
  handle: string;
  role: string;
  rightHand: boolean;
  canEdit: boolean;
  canUsePlans: boolean;
  ownSignIn: boolean;
  onlyOwner: boolean;
  brain: BrainKind;
  model: string | null;
  effectiveModel: string | null;
  apiModel: string;
  credentialId: string | null;
  computer: BrainComputer | null;
  options: BrainOption[];
  account: string | null;
  accountPinned: boolean;
  effort: BrainEffortSetting | null;
  speed: BrainSpeed;
  contextTokens: ContextLimit | null;
  routineBrain: RoutineBrainSetting | null;
  handoffBrain: RoutineBrainSetting | null;
  brainChain: AgentBrainChain | null;
  routineCount: number;
  routineOverrideCount: number;
}

export interface AiCockpitView {
  accounts: (MachineAccountView & { machineId: string; computer: string })[];
  computers: AiComputer[];
  keys: { id: string; provider: string; label: string }[];
  lackedModels: string[];
  agents: AiCockpitAgent[];
  machines: BrainMachineOptions[];
}

export interface AiCockpitBatchInput {
  agentIds: unknown;
  patch: {
    chat?: {
      brain?: unknown;
      model?: unknown;
      apiModel?: unknown;
      credentialId?: unknown;
      account?: unknown;
      moveAccount?: unknown;
      effort?: unknown;
      speed?: unknown;
      onlyOwner?: unknown;
    };
    routineBrain?: unknown;
    handoffBrain?: unknown;
    brainChain?: unknown;
    contextTokens?: unknown;
    onlyOwner?: unknown;
  };
}

/**
 * `GET …/ai-cockpit` (`docs/adr/doug-0171-surgical-plan-control.md`): loads the viewer's accounts, slot roles,
 * guardrails, computers, keys, and the full Agent × Context matrix in one round-trip with no N+1 queries.
 */
export async function getAiCockpit(deps: { db: Database }, userId: string, orgId: string): Promise<AiCockpitView> {
  const membership = await requirePermission(deps.db, userId, orgId, "read");
  const isAdmin = can(membership, "manage_agents") || can(membership, "configure");
  const [aiAccounts, agentRows, machineRows, keyRows, routineStats, machines] = await Promise.all([
    listAiAccounts(deps, userId, orgId),
    deps.db
      .select()
      .from(schema.agents)
      .where(and(eq(schema.agents.orgId, orgId), isNull(schema.agents.archivedAt)))
      .orderBy(asc(schema.agents.createdAt), asc(schema.agents.name)),
    deps.db
      .select()
      .from(schema.machines)
      .where(and(eq(schema.machines.orgId, orgId), isNull(schema.machines.deletedAt))),
    deps.db
      .select({
        id: schema.providerCredentials.id,
        provider: schema.providerCredentials.provider,
        label: schema.providerCredentials.label,
      })
      .from(schema.providerCredentials)
      .where(and(eq(schema.providerCredentials.orgId, orgId), isNull(schema.providerCredentials.revokedAt)))
      .orderBy(asc(schema.providerCredentials.createdAt)),
    deps.db
      .select({
        agentId: schema.routines.agentId,
        total: sql<number>`count(*)::int`,
        overrides: sql<number>`count(${schema.routines.brain})::int`,
      })
      .from(schema.routines)
      .where(and(eq(schema.routines.orgId, orgId), isNull(schema.routines.deletedAt)))
      .groupBy(schema.routines.agentId),
    candidateMachines(deps.db, userId, orgId, isAdmin, null),
  ]);

  const machineById = new Map(machineRows.map((m) => [m.id, m]));
  const accountMachineById = new Map(aiAccounts.accounts.map((a) => [a.id, a.machineId]));
  const statsByAgent = new Map(routineStats.map((r) => [r.agentId, r]));
  const visible = agentRows.filter((a) => listsAgentTo(a, userId, membership));
  const ordered = [...visible.filter(isRightHand), ...visible.filter((a) => !isRightHand(a))];

  const rightHandRow = ordered.find(isRightHand);
  if (rightHandRow?.brainAccountId && !accountMachineById.has(rightHandRow.brainAccountId)) {
    const [acc] = await deps.db
      .select({ id: schema.machineAccounts.id, machineId: schema.machineAccounts.machineId })
      .from(schema.machineAccounts)
      .where(and(eq(schema.machineAccounts.orgId, orgId), eq(schema.machineAccounts.id, rightHandRow.brainAccountId)));
    if (acc) accountMachineById.set(acc.id, acc.machineId);
  }

  const agents: AiCockpitAgent[] = ordered.map((a) => {
    const rightHand = isRightHand(a);
    const manages = managesAgent(a, userId, membership);
    const canEdit = rightHand ? manages : manages || a.ownerUserId === userId;
    const machineId =
      a.machineId ?? (rightHand && a.brainAccountId ? (accountMachineById.get(a.brainAccountId) ?? null) : null);
    const machine = machineId ? (machineById.get(machineId) ?? null) : null;
    const brain = brainOf(a.brain);
    const stats = statsByAgent.get(a.id);
    return {
      agentId: a.id,
      name: a.name,
      handle: a.handle,
      role: a.role,
      rightHand,
      canEdit,
      // Any manager of the workspace's right hand can assign their own plans to it (`scope: "workspace"`).
      canUsePlans: rightHand ? canEdit : a.ownerUserId === userId,
      ownSignIn: Boolean(machine?.pairedByUserId) && machine?.pairedByUserId === a.ownerUserId,
      onlyOwner: rightHand ? !a.planForOthers : !answersOthers(audienceOf(a), a.ownerUserId),
      brain,
      model: brain === "model" ? null : a.brainModel,
      effectiveModel: brain === "model" ? null : (a.brainModel ?? defaultBrainModel(brain)),
      apiModel: a.model,
      credentialId: a.credentialId,
      computer: machine ? { machineId: machine.id, name: machine.name, online: machineOnline(machine) } : null,
      options: brainOptions(machine),
      account: a.brainAccountId,
      accountPinned: a.brainAccountPinned,
      effort: isBrainEffortSetting(a.brainEffort) ? a.brainEffort : null,
      speed: isBrainSpeed(a.brainSpeed) ? a.brainSpeed : "standard",
      contextTokens: isContextLimit(a.contextTokens) ? a.contextTokens : null,
      routineBrain: routineBrainOf(a.routineBrain),
      handoffBrain: routineBrainOf(a.handoffBrain),
      brainChain: readAgentBrainChain(a.brainChain),
      routineCount: stats?.total ?? 0,
      routineOverrideCount: stats?.overrides ?? 0,
    };
  });

  return {
    accounts: aiAccounts.accounts,
    computers: aiAccounts.computers,
    keys: keyRows.map((k) => ({ id: k.id, provider: k.provider, label: isAdmin ? k.label : k.provider })),
    lackedModels: lackedModelsOf(orgId, keyRows),
    agents,
    machines,
  };
}

/**
 * `POST …/ai-cockpit/batch` (`docs/adr/doug-0171-surgical-plan-control.md`): applies chat, context AI, reserve chain,
 * and context-limit updates across a selected set of agents cleanly, skipping non-editable/unsuitable agents with reasons.
 */
export async function batchSetAiCockpit(
  deps: { db: Database; pubsub?: PubSub },
  userId: string,
  orgId: string,
  input: AiCockpitBatchInput,
): Promise<{ updatedIds: string[]; skipped: { agentId: string; reason: string }[] }> {
  if (!Array.isArray(input.agentIds) || input.agentIds.length === 0 || input.agentIds.length > 100) {
    throw new ValidationError("Select between 1 and 100 agents", "agent.invalid");
  }
  const agentIds = [...new Set(input.agentIds.filter((id): id is string => typeof id === "string" && id.length > 0))];
  if (agentIds.length === 0) throw new ValidationError("Select between 1 and 100 agents", "agent.invalid");
  await requirePermission(deps.db, userId, orgId, "read");

  const updatedIds: string[] = [];
  const skipped: { agentId: string; reason: string }[] = [];
  let publishAgents = false;
  let publishMachines = false;
  const { patch } = input;
  const chat = patch.chat;

  for (const agentId of agentIds) {
    try {
      let changedThis = false;
      const onlyOwner = chat?.onlyOwner !== undefined ? chat.onlyOwner : patch.onlyOwner;
      if (chat && (chat.apiModel !== undefined || chat.credentialId !== undefined)) {
        const res = await updateAgent(
          deps.db,
          userId,
          orgId,
          agentId,
          {
            ...(chat.apiModel !== undefined ? { model: chat.apiModel as string } : {}),
            ...(chat.credentialId !== undefined ? { credentialId: (chat.credentialId as string | null) ?? null } : {}),
          },
          {
            remember: false,
            onResult: (r) => {
              if (r.changed) changedThis = true;
            },
          },
        );
        void res;
      }
      const hasBrainPatch =
        chat?.brain !== undefined ||
        chat?.model !== undefined ||
        chat?.account !== undefined ||
        chat?.effort !== undefined ||
        chat?.speed !== undefined ||
        onlyOwner !== undefined ||
        patch.routineBrain !== undefined ||
        patch.handoffBrain !== undefined ||
        patch.brainChain !== undefined ||
        patch.contextTokens !== undefined;
      if (hasBrainPatch) {
        await setAgentBrain(
          { db: deps.db },
          userId,
          orgId,
          agentId,
          {
            scope: "workspace",
            ...(chat?.brain !== undefined ? { brain: chat.brain } : {}),
            ...(chat?.model !== undefined ? { model: chat.model } : {}),
            ...(chat?.account !== undefined ? { account: chat.account } : {}),
            ...(chat?.moveAccount !== undefined ? { moveAccount: chat.moveAccount } : {}),
            ...(chat?.effort !== undefined ? { effort: chat.effort as BrainEffort | "auto" | null } : {}),
            ...(chat?.speed !== undefined ? { speed: chat.speed } : {}),
            ...(onlyOwner !== undefined ? { onlyOwner } : {}),
            ...(patch.routineBrain !== undefined ? { routineBrain: patch.routineBrain } : {}),
            ...(patch.handoffBrain !== undefined ? { handoffBrain: patch.handoffBrain } : {}),
            ...(patch.brainChain !== undefined ? { brainChain: patch.brainChain } : {}),
            ...(patch.contextTokens !== undefined ? { contextTokens: patch.contextTokens } : {}),
          },
          {
            remember: false,
            onResult: (r) => {
              if (r.changed) changedThis = true;
              if (r.machineRelevant) publishMachines = true;
            },
          },
        );
      }
      if (changedThis) publishAgents = true;
      updatedIds.push(agentId);
    } catch (err) {
      if (
        err instanceof ForbiddenError ||
        err instanceof ConflictError ||
        err instanceof NotFoundError ||
        err instanceof ValidationError
      ) {
        skipped.push({ agentId, reason: err.code ?? err.message });
      } else {
        throw err;
      }
    }
  }

  if (publishMachines) await publishMachineAgentsChanged(deps.pubsub, orgId);
  if (publishAgents) await publishAgentsChanged(deps.pubsub, orgId);
  return { updatedIds, skipped };
}
