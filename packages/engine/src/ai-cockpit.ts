import { type BrainEffort, type BrainSpeed, isBrainSpeed, type PlanUsage, type PubSub } from "@dougbot/adapters";
import {
  type AccountRunOrigin,
  type AgentBrainChain,
  and,
  asc,
  type Database,
  eq,
  inArray,
  isNotNull,
  isNull,
  schema,
  sql,
} from "@dougbot/db";
import {
  AUTO_MODEL,
  type ContextLimit,
  customModelId,
  endpointModelId,
  isAutoModel,
  isContextLimit,
  isCustomModel,
  MODEL_CATALOG,
  type ModelInfo,
  modelProvider,
  PROVIDERS,
  parseCustomModel,
} from "@dougbot/providers";
import {
  autoPlanModel,
  claudeCodeModel,
  modelLimitOf,
  ownLimitsModel,
  planModelById,
  planOf,
} from "@dougbot/providers/plans";
import type * as AppApi from "@dougbot/ui/app-api";
import {
  accountRoleOf,
  normalizeAgentBrainChain,
  policyViolation,
  type RoutineBrainSetting,
  readAccountPolicy,
  readAgentBrainChain,
  routineBrainOf,
  usedPercentOf,
} from "./account-policy";
import { type Agent, sameAgentValue, updateAgent } from "./agents";
import { listsAgentTo, managesAgent } from "./audience";
import { type AuditEntry, recordAuditBatch } from "./audit";
import { actingFor } from "./audit-chain";
import {
  type AiComputer,
  AUTO_BRAINS,
  type BrainComputer,
  type BrainEffortSetting,
  type BrainMachineOptions,
  type BrainOption,
  brainOf,
  brainOptions,
  candidateMachines,
  defaultBrainModel,
  isBrainEffortSetting,
  isBrainKind,
  listAiAccounts,
  normalizeBrainModel,
  setAgentBrain,
} from "./brain-settings";
import { effectiveFallbackMode, loadAgentFallbacks, resolveApiSlotTarget } from "./brains/fallback-chain";
import {
  accountFailureKey,
  apiFailureKey,
  brainEffortFor,
  brainModelFor,
  handsOver,
  limitKey,
  locksForRightHand,
  ownSignInProven,
  pickOwnSignInStandIn,
  planLimitOf,
  planThinksFor,
  primaryQueueAccount,
  providerFailureHeld,
  STAND_IN_MODELS,
  standInEffortOf,
} from "./brains/select";
import { BRAIN_NAMES, type BrainKind, type ComputerBrainKind, isComputerBrain } from "./brains/types";
import { caches } from "./cache";
import { modelInfoFor } from "./credentials";
import { loadEndpointModels } from "./endpoints";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishAgentsChanged } from "./events";
import type { ModelGateway } from "./gateway";
import {
  aiSourceBlockedReason,
  DEFAULT_GUARDRAILS,
  getGuardrailsConfig,
  guardrailPauseOf,
  isFreeApiModel,
  isFreeComputerBrain,
} from "./guardrails";
import { HOUSE_AI_CREDENTIAL, HOUSE_AI_LABEL, HOUSE_AI_MODEL, onHouseAi } from "./house-ai";
import { LISTED_ACCOUNT_STATUSES, type MachineAccountView } from "./machine-accounts";
import type { MachineStatus } from "./machine-hub";
import { type MachineRow, machineOnline, machinePause, publishMachineAgentsChanged } from "./machines";
import { lackedModelsOf, modelSpent } from "./model-quota";
import { planModelDroppedGroup } from "./notification-producers";
import { resolveNotifications } from "./notifications";
import { can, requirePermission } from "./organizations";
import { wakeParkedOnAiChange } from "./outage-wake";
import { accountServes, ownSignInServes } from "./plan-access";
import { isRightHand, servingPlans, thinkingAgent } from "./right-hand";
import { routineThinkerResolved } from "./routine-brain";
import { wakeAgentsBrainWaits } from "./usage-pause";

export interface AiCockpitAgent {
  agentId: string;
  name: string;
  handle: string;
  role: string;
  rightHand: boolean;
  canEdit: boolean;
  canUsePlans: boolean;
  /** The caller may give it an account of theirs that serves the workspace (`plan-access.ts`). */
  canConnectPlans: boolean;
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
      canConnectPlans: canEdit,
      ownSignIn: machine !== null && ownSignInServes(machine, a.ownerUserId),
      onlyOwner: rightHand && !a.planForOthers,
      brain,
      model: brain === "model" ? null : a.brainModel,
      effectiveModel: brain === "model" ? null : (a.brainModel ?? defaultBrainModel(brain)),
      apiModel: a.model,
      credentialId: a.credentialId,
      computer: machine
        ? {
            machineId: machine.id,
            name: machine.name,
            online: machineOnline(machine),
            paused: machinePause(machine) !== null,
          }
        : null,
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

type CockpitCredRow = {
  id: string;
  provider: string;
  label: string;
  options: { organization?: string; project?: string; endpoint?: schema.StoredEndpoint };
};

type CockpitAccountRow = typeof schema.machineAccounts.$inferSelect;

function validateContextBrainInMemory(
  agent: Pick<Agent, "ownerUserId">,
  machine: MachineRow | null,
  raw: unknown,
  credById: Map<string, CockpitCredRow>,
  listedAccountById: Map<string, CockpitAccountRow>,
): RoutineBrainSetting | null {
  if (raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("Choose a valid brain for this context", "brain.invalid");
  }
  const r = raw as Record<string, unknown>;
  if (!isBrainKind(r.brain)) {
    throw new ValidationError("Choose model, claude_code, codex or cursor", "brain.invalid");
  }
  const kind = r.brain;
  if (r.effort !== undefined && r.effort !== null && !isBrainEffortSetting(r.effort)) {
    throw new ValidationError("Choose auto, low, medium, high, xhigh or max", "brain.invalid_effort");
  }
  const effort = (r.effort ?? null) as BrainEffortSetting | null;
  if (kind === "model") {
    const modelRaw = typeof r.model === "string" ? r.model.trim().slice(0, 80) : null;
    const model = modelRaw || null;
    let credentialId: string | null = null;
    if (r.credentialId !== undefined && r.credentialId !== null) {
      if (typeof r.credentialId !== "string") {
        throw new ValidationError("Credential id is invalid", "brain.invalid");
      }
      const cred = credById.get(r.credentialId);
      if (!cred) throw new ValidationError("API key not found", "brain.invalid");
      credentialId = cred.id;
    }
    return { brain: "model", model, account: null, effort, ...(credentialId ? { credentialId } : {}) };
  }
  const model = normalizeBrainModel(kind, r.model ?? null);
  const accId = typeof r.account === "string" && r.account ? r.account : null;
  if (!machine) throw new ConflictError("The agent needs a connected computer first", "brain.no_computer");
  if (!accId) {
    if (!ownSignInServes(machine, agent.ownerUserId)) {
      throw new ForbiddenError(
        "The computer's own sign-in thinks only for the agents of whoever connected that computer",
        "account.not_owner",
      );
    }
    return { brain: kind, model, account: null, effort };
  }
  const row = listedAccountById.get(accId);
  if (!row || row.machineId !== machine.id || row.kind !== kind) {
    throw new ValidationError("Choose an account of this brain on the agent's computer", "account.invalid", {
      brain: kind,
    });
  }
  if (!accountServes(row, agent.ownerUserId)) {
    throw new ForbiddenError("This plan thinks only for its owner's agents", "account.not_owner");
  }
  return { brain: kind, model, account: row.id, effort };
}

function validateBrainChainInMemory(
  agent: Pick<Agent, "ownerUserId">,
  machine: MachineRow | null,
  raw: unknown,
  credById: Map<string, CockpitCredRow>,
  listedAccountById: Map<string, CockpitAccountRow>,
): AgentBrainChain | null {
  const chain = normalizeAgentBrainChain(raw);
  if (!chain) return null;
  if (chain.mode === "custom" && chain.steps) {
    if (!machine) {
      throw new ConflictError("The agent needs a connected computer first", "brain.no_computer");
    }
    const validated = [];
    for (const step of chain.steps) {
      const row = listedAccountById.get(step.accountId);
      if (!row || row.machineId !== machine.id) {
        throw new ValidationError("Choose accounts on the agent's computer", "account.invalid");
      }
      if (!accountServes(row, agent.ownerUserId)) {
        throw new ForbiddenError("This plan thinks only for its owner's agents", "account.not_owner");
      }
      const stepModel = step.model ? normalizeBrainModel(row.kind as BrainKind, step.model) : undefined;
      validated.push({
        accountId: row.id,
        ...(stepModel ? { model: stepModel } : {}),
        ...(step.effort ? { effort: step.effort } : {}),
      });
    }
    chain.steps = validated;
  }
  if (chain.end === "api" && chain.apiFallback?.credentialId) {
    if (!credById.has(chain.apiFallback.credentialId)) {
      throw new ValidationError("API fallback key not found", "brain.invalid");
    }
  }
  return chain;
}

function resolveEndpointModelInMemory(
  model: string | undefined,
  credentialId: string | null | undefined,
  credById: Map<string, CockpitCredRow>,
): string | undefined {
  if (!model || !credentialId || parseCustomModel(model)) return model;
  const cred = credById.get(credentialId);
  if (cred?.provider !== "custom") return model;
  const models = cred.options?.endpoint?.models ?? [];
  if (!isAutoModel(model)) {
    return models.some((m) => m.id === model) ? customModelId(cred.id, model) : model;
  }
  const picked = endpointModelId(cred.id, models);
  if (!picked) throw new ValidationError("An endpoint needs at least one model");
  return picked;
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
  const membership = await requirePermission(deps.db, userId, orgId, "read");

  const { patch } = input;
  const chat = patch.chat;
  const onlyOwner = chat?.onlyOwner !== undefined ? chat.onlyOwner : patch.onlyOwner;
  const hasApiPatch = Boolean(chat && (chat.apiModel !== undefined || chat.credentialId !== undefined));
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
  if (!hasApiPatch && !hasBrainPatch) return { updatedIds: [...agentIds], skipped: [] };

  const requestedAccountId = typeof chat?.account === "string" && chat.account ? chat.account : null;

  // Pre-fetch all target agents, machines, accounts, credentials, and account holders in one parallel wave.
  const [agentRows, machineRows, accountRows, credRows, holderRows] = await Promise.all([
    deps.db
      .select()
      .from(schema.agents)
      .where(and(eq(schema.agents.orgId, orgId), inArray(schema.agents.id, agentIds), isNull(schema.agents.deletedAt))),
    hasBrainPatch
      ? deps.db
          .select()
          .from(schema.machines)
          .where(and(eq(schema.machines.orgId, orgId), isNull(schema.machines.deletedAt)))
      : Promise.resolve([]),
    hasBrainPatch
      ? deps.db.select().from(schema.machineAccounts).where(eq(schema.machineAccounts.orgId, orgId))
      : Promise.resolve([]),
    deps.db
      .select({
        id: schema.providerCredentials.id,
        provider: schema.providerCredentials.provider,
        label: schema.providerCredentials.label,
        options: schema.providerCredentials.options,
      })
      .from(schema.providerCredentials)
      .where(and(eq(schema.providerCredentials.orgId, orgId), isNull(schema.providerCredentials.revokedAt))),
    hasBrainPatch && requestedAccountId
      ? deps.db
          .select({ id: schema.agents.id, name: schema.agents.name })
          .from(schema.agents)
          .where(
            and(
              eq(schema.agents.orgId, orgId),
              eq(schema.agents.brainAccountId, requestedAccountId),
              isNull(schema.agents.archivedAt),
            ),
          )
      : Promise.resolve([]),
  ]);

  const agentById = new Map(agentRows.map((a) => [a.id, a]));
  const machineById = new Map(machineRows.map((m) => [m.id, m]));
  const accountById = new Map(accountRows.map((a) => [a.id, a]));
  const listedAccountById = new Map(
    accountRows.filter((a) => LISTED_ACCOUNT_STATUSES.includes(a.status)).map((a) => [a.id, a]),
  );
  const credById = new Map<string, CockpitCredRow>(credRows.map((c) => [c.id, c]));

  // Warm model catalog / custom endpoint registry once for API patches.
  const modelInfoCache = new Map<string, ModelInfo | undefined>();
  const getModelInfo = async (model: string): Promise<ModelInfo | undefined> => {
    if (modelInfoCache.has(model)) return modelInfoCache.get(model);
    const info = await modelInfoFor(deps.db, model, orgId);
    modelInfoCache.set(model, info);
    return info;
  };
  if (hasApiPatch && credRows.some((c) => c.provider === "custom")) {
    await loadEndpointModels(deps.db, orgId);
  }
  if (hasApiPatch && typeof chat?.apiModel === "string" && chat.apiModel && !isAutoModel(chat.apiModel)) {
    await getModelInfo(chat.apiModel);
  }

  type BulkAgentUpdate = {
    id: string;
    model: string;
    credential_id: string | null;
    brain: string;
    brain_model: string | null;
    brain_account_id: string | null;
    brain_account_lent_by: string | null;
    brain_account_pinned: boolean;
    fallback_mode: string;
    brain_effort: string | null;
    brain_speed: string;
    context_tokens: number | null;
    routine_brain: schema.StoredContextBrain | null;
    handoff_brain: schema.StoredContextBrain | null;
    brain_chain: AgentBrainChain | null;
    lab_from: schema.LabFrom | null;
    lab_optout: boolean;
    cli_session: boolean;
    brain_extra_usage: boolean;
  };

  const bulkRows: BulkAgentUpdate[] = [];
  const auditEntries: Omit<AuditEntry, "orgId">[] = [];
  const changedAgentIds: string[] = [];
  const apiChangedIds: string[] = [];
  const compactionResetIds: string[] = [];
  const droppedNotifyIds: string[] = [];
  const wakeBrainIds: string[] = [];
  const wakeParkedIds: string[] = [];
  const pickedModelAccountIds = new Set<string>();
  const delegateIds: string[] = [];
  const outcomes = new Map<string, { ok: true } | { ok: false; reason: string }>();

  let publishAgents = false;
  let publishMachines = false;
  const pickedPlanModel = typeof chat?.model === "string" ? planModelById(chat.model) : undefined;
  const requestedAccountRow = requestedAccountId ? (listedAccountById.get(requestedAccountId) ?? null) : null;
  // Track in-memory holder of a single-agent (`shared = false`) account so subsequent agents skip without DB calls.
  let singleAccountHolder: { id: string; name: string } | null =
    requestedAccountRow && !requestedAccountRow.shared ? (holderRows[0] ?? null) : null;

  const isDomainError = (err: unknown): err is ForbiddenError | ConflictError | NotFoundError | ValidationError =>
    err instanceof ForbiddenError ||
    err instanceof ConflictError ||
    err instanceof NotFoundError ||
    err instanceof ValidationError;

  for (const agentId of agentIds) {
    const current = agentById.get(agentId);
    if (!current) {
      outcomes.set(agentId, { ok: false, reason: "not_found" });
      continue;
    }

    // Rare cases (at most 1 right-hand per workspace, `moveAccount`, or the single claimant of an unshared account)
    // run through the exact single-agent path to preserve row-level locking, `planOpened`, and `releaseAgents`.
    const wantsUnshared =
      hasBrainPatch &&
      requestedAccountRow !== null &&
      !requestedAccountRow.shared &&
      current.brainAccountId !== requestedAccountRow.id;
    if (isRightHand(current) || (hasBrainPatch && chat?.moveAccount === true)) {
      delegateIds.push(agentId);
      continue;
    }
    if (wantsUnshared) {
      if (!singleAccountHolder || singleAccountHolder.id === current.id) {
        delegateIds.push(agentId);
        // Optimistically assume this agent may claim it; delegate path updates actual state.
        singleAccountHolder = { id: current.id, name: current.name };
        continue;
      }
      // Another agent already holds this single-agent account: let normal permission/validation checks below run,
      // and `account.in_use` will skip it in memory with 0 DB calls.
    }

    try {
      let working: Agent = current;
      let apiChanged = false;
      const agentAudits: Omit<AuditEntry, "orgId">[] = [];
      let agentUpdatedModel = working.model;
      let agentUpdatedCredId = working.credentialId;

      if (hasApiPatch) {
        const manages = managesAgent(current, userId, membership);
        if (!manages && current.ownerUserId !== userId) throw new ForbiddenError();

        let apiPatch: { model?: string; credentialId?: string | null } = {
          ...(chat?.apiModel !== undefined ? { model: chat.apiModel as string } : {}),
          ...(chat?.credentialId !== undefined ? { credentialId: (chat.credentialId as string | null) ?? null } : {}),
        };
        if (apiPatch.model && !isAutoModel(apiPatch.model) && !parseCustomModel(apiPatch.model)) {
          const sentKey = apiPatch.credentialId !== undefined;
          if (sentKey || !(await getModelInfo(apiPatch.model))) {
            const credId = sentKey ? apiPatch.credentialId : current.credentialId;
            const qualified = resolveEndpointModelInMemory(apiPatch.model, credId, credById);
            if (qualified && qualified !== apiPatch.model) apiPatch = { ...apiPatch, model: qualified };
          }
        }
        if (
          apiPatch.credentialId === undefined &&
          apiPatch.model &&
          !isAutoModel(apiPatch.model) &&
          !parseCustomModel(apiPatch.model) &&
          current.credentialId
        ) {
          const key = credById.get(current.credentialId);
          const mInfo = await getModelInfo(apiPatch.model);
          if (key && mInfo && key.provider !== mInfo.provider) {
            apiPatch = { ...apiPatch, credentialId: null };
          }
        }
        if (apiPatch.credentialId !== undefined || isAutoModel(apiPatch.model)) {
          const targetModel = apiPatch.model ?? current.model;
          const targetCred = apiPatch.credentialId === undefined ? current.credentialId : apiPatch.credentialId;
          const selected = resolveEndpointModelInMemory(targetModel, targetCred, credById);
          if (selected && selected !== targetModel) apiPatch = { ...apiPatch, model: selected };
        }

        // Validate model + credentialId (exact parity with `validateAgentFields`).
        const modelInfo =
          apiPatch.model && !isAutoModel(apiPatch.model) ? await getModelInfo(apiPatch.model) : undefined;
        if (apiPatch.model !== undefined && !isAutoModel(apiPatch.model) && !modelInfo) {
          const cred = apiPatch.credentialId ? credById.get(apiPatch.credentialId) : undefined;
          if (cred?.provider === "custom") {
            const listed = (cred.options?.endpoint?.models ?? []).map((m) => m.id);
            throw new ValidationError(
              listed.length > 0
                ? `The endpoint ${cred.label} has no model ${apiPatch.model}. Its models: ${listed.join(", ")} (or their full id, ${customModelId(cred.id, listed[0] ?? "")})`
                : `The endpoint ${cred.label} lists no models yet`,
            );
          }
          throw new ValidationError(
            `model must be ${AUTO_MODEL}, one of: ${Object.keys(MODEL_CATALOG).join(", ")}, or one OpenRouter lists`,
          );
        }
        if (apiPatch.credentialId) {
          const cred = credById.get(apiPatch.credentialId);
          if (!cred) throw new ValidationError("credentialId does not belong to this organization");
          const pinnedCred = apiPatch.model ? parseCustomModel(apiPatch.model)?.credentialId : undefined;
          if (pinnedCred && pinnedCred !== cred.id) {
            throw new ValidationError("An endpoint's model runs only on its own endpoint");
          }
          if (modelInfo && modelInfo.provider !== cred.provider) {
            throw new ValidationError(
              `The model ${apiPatch.model} is from ${modelInfo.provider}, but this key is from ${cred.provider}`,
            );
          }
        }

        const nextModel = apiPatch.model !== undefined ? apiPatch.model : current.model;
        const nextCredId = apiPatch.credentialId !== undefined ? apiPatch.credentialId : current.credentialId;
        if (!sameAgentValue(current.model, nextModel) || !sameAgentValue(current.credentialId, nextCredId)) {
          apiChanged = true;
          agentUpdatedModel = nextModel;
          agentUpdatedCredId = nextCredId;
          const changedKeys = Object.keys(apiPatch).filter((k) => apiPatch[k as keyof typeof apiPatch] !== undefined);
          if (changedKeys.length > 0) {
            agentAudits.push({
              ...actingFor(userId),
              action: "agent.updated",
              target: { type: "agent", id: current.id },
              details: { name: current.name, changed: changedKeys, ...apiPatch },
            });
          }
          working = { ...current, model: nextModel, credentialId: nextCredId };
        }
      }

      let brainThinks = false;
      let brainMachineRelevant = false;
      let nextBrain = working.brain;
      let nextBrainModel = working.brainModel;
      let nextAccount = working.brainAccountId;
      let nextLentBy = working.brainAccountLentBy ?? null;
      let nextPinned = working.brainAccountPinned;
      let nextFallbackMode = effectiveFallbackMode(working);
      let nextEffort = working.brainEffort;
      let nextSpeed = working.brainSpeed;
      let nextContextTokens = working.contextTokens;
      let nextRoutineBrain = routineBrainOf(working.routineBrain);
      let nextHandoffBrain = routineBrainOf(working.handoffBrain);
      let nextBrainChain = readAgentBrainChain(working.brainChain);
      let nextLabFrom = working.labFrom;
      let nextLabOptout = working.labOptout;
      let nextCliSession = working.cliSession;
      let nextBrainExtraUsage = working.brainExtraUsage;
      let needsCompactionReset = false;
      let needsDropNotify = false;
      let needsWakeBrain = false;

      if (hasBrainPatch) {
        if (working.archivedAt) throw new NotFoundError("Agent not found");
        const admin = managesAgent(working, userId, membership);
        if (!admin && working.ownerUserId !== userId) {
          throw new ForbiddenError("Only an admin or the agent's owner can see who thinks for it", "agent.not_owner");
        }
        const from = brainOf(working.brain);
        if (chat?.brain !== undefined && !isBrainKind(chat.brain)) {
          throw new ValidationError("Choose model, claude_code, codex or cursor", "brain.invalid");
        }
        if (onlyOwner !== undefined && typeof onlyOwner !== "boolean") {
          throw new ValidationError("onlyOwner is on or off", "brain.invalid");
        }
        const brain = (chat?.brain as BrainKind | undefined) ?? from;
        const changed = brain !== from;
        const machine = working.machineId ? (machineById.get(working.machineId) ?? null) : null;
        if (changed && isComputerBrain(brain)) {
          const option = brainOptions(machine).find((o) => o.kind === brain);
          if (!option?.available) {
            throw new ConflictError(
              machine
                ? `${BRAIN_NAMES[brain]} isn't available on ${machine.name}`
                : "The agent needs a connected computer first",
              machine ? "brain.unavailable" : "brain.no_computer",
              { brain, reason: option?.reason ?? "no_computer", computer: machine?.name ?? null },
            );
          }
        }
        const prevRoutineBrain = routineBrainOf(working.routineBrain);
        const prevHandoffBrain = routineBrainOf(working.handoffBrain);
        const prevChain = readAgentBrainChain(working.brainChain);
        nextRoutineBrain =
          patch.routineBrain !== undefined
            ? validateContextBrainInMemory(working, machine, patch.routineBrain, credById, listedAccountById)
            : prevRoutineBrain;
        nextHandoffBrain =
          patch.handoffBrain !== undefined
            ? validateContextBrainInMemory(working, machine, patch.handoffBrain, credById, listedAccountById)
            : prevHandoffBrain;
        nextBrainChain =
          patch.brainChain !== undefined
            ? validateBrainChainInMemory(working, machine, patch.brainChain, credById, listedAccountById)
            : prevChain;

        const currentFallbackMode = effectiveFallbackMode(working);
        nextFallbackMode = currentFallbackMode;
        nextPinned = working.brainAccountPinned;
        if (patch.brainChain !== undefined) {
          nextPinned = nextBrainChain?.mode === "pinned";
          nextFallbackMode = nextPinned ? "pinned" : currentFallbackMode === "pinned" ? "inherit" : currentFallbackMode;
        }

        if (nextBrainChain?.end === "api" && nextBrainChain.apiFallback?.model && isComputerBrain(brain)) {
          agentUpdatedModel = nextBrainChain.apiFallback.model;
          if (nextBrainChain.apiFallback.credentialId !== undefined) {
            agentUpdatedCredId = nextBrainChain.apiFallback.credentialId ?? null;
          }
        }

        const carried = isAutoModel(working.brainModel) || (changed && AUTO_BRAINS.has(brain)) ? AUTO_MODEL : null;
        nextBrainModel =
          chat?.model !== undefined
            ? normalizeBrainModel(brain, chat.model, changed ? null : working.brainModel)
            : brain === "model" || changed
              ? carried
              : working.brainModel;

        // Resolve account (`nextBrainAccount` logic in memory).
        const kept = changed ? null : working.brainAccountId;
        let lent = false;
        if (chat?.account === undefined) {
          nextAccount = kept;
        } else {
          if (chat.account !== null && typeof chat.account !== "string") {
            throw new ValidationError("Choose an account on the agent's computer", "account.invalid");
          }
          const wanted = chat.account || null;
          if (wanted === kept) {
            nextAccount = kept;
          } else {
            const owner = working.ownerUserId;
            const chooses = admin || owner === userId;
            if (wanted === null) {
              if (machine && !(chooses && ownSignInServes(machine, owner))) {
                throw new ForbiddenError(
                  "The computer's own sign-in thinks only for the agents of whoever connected that computer",
                  "account.not_owner",
                );
              }
              nextAccount = null;
            } else {
              const accRow = machine && isComputerBrain(brain) ? (listedAccountById.get(wanted) ?? null) : null;
              if (!accRow || accRow.machineId !== machine?.id || accRow.kind !== brain) {
                throw new ValidationError(
                  "Choose an account of this brain on the agent's computer",
                  "account.invalid",
                  {
                    brain,
                  },
                );
              }
              lent = accRow.createdBy !== owner;
              if (!chooses || !accountServes(accRow, owner)) {
                throw new ForbiddenError("This plan thinks only for its owner's agents", "account.not_owner");
              }
              if (!accRow.shared && singleAccountHolder && singleAccountHolder.id !== working.id) {
                throw new ConflictError(
                  `That account already thinks for ${singleAccountHolder.name}`,
                  "account.in_use",
                  {
                    agent: singleAccountHolder.name,
                    agentId: singleAccountHolder.id,
                  },
                );
              }
              nextAccount = accRow.id;
            }
          }
        }

        const accountChanged = nextAccount !== working.brainAccountId;
        nextLentBy = !accountChanged ? (working.brainAccountLentBy ?? null) : lent ? userId : null;
        const lentNow = accountChanged && nextLentBy !== null;
        const planOwner =
          nextLentBy && nextAccount ? (accountById.get(nextAccount)?.createdBy ?? null) : working.ownerUserId;
        const ownerSwitch = accountChanged && (nextLentBy !== null || working.brainAccountLentBy != null);

        if (chat?.effort !== undefined && chat.effort !== null && !isBrainEffortSetting(chat.effort)) {
          throw new ValidationError("Choose auto, low, medium, high, xhigh or max", "brain.invalid_effort");
        }
        nextEffort =
          chat?.effort !== undefined
            ? (chat.effort as BrainEffortSetting | null)
            : changed && chat?.model === undefined && isAutoModel(nextBrainModel)
              ? AUTO_MODEL
              : working.brainEffort;

        if (chat?.speed !== undefined && !isBrainSpeed(chat.speed)) {
          throw new ValidationError("Choose standard or fast", "brain.invalid_speed");
        }
        nextSpeed = chat?.speed === undefined ? working.brainSpeed : chat.speed;

        if (patch.contextTokens !== undefined && patch.contextTokens !== null && !isContextLimit(patch.contextTokens)) {
          throw new ValidationError("Choose 128000, 200000, 400000 or 1000000 tokens", "brain.invalid_context");
        }
        nextContextTokens =
          patch.contextTokens === undefined ? working.contextTokens : (patch.contextTokens as number | null);

        if (nextAccount && pickedPlanModel) pickedModelAccountIds.add(nextAccount);

        const fallbackModeChanged = nextFallbackMode !== currentFallbackMode;
        const routineChanged = JSON.stringify(nextRoutineBrain) !== JSON.stringify(prevRoutineBrain);
        const handoffChanged = JSON.stringify(nextHandoffBrain) !== JSON.stringify(prevHandoffBrain);
        const chainChanged = JSON.stringify(nextBrainChain) !== JSON.stringify(prevChain);

        brainThinks =
          changed ||
          nextBrainModel !== working.brainModel ||
          nextAccount !== working.brainAccountId ||
          nextEffort !== working.brainEffort ||
          nextSpeed !== working.brainSpeed ||
          nextContextTokens !== working.contextTokens ||
          nextPinned !== working.brainAccountPinned ||
          fallbackModeChanged ||
          routineChanged ||
          handoffChanged ||
          chainChanged;

        if (brainThinks) {
          nextBrain = brain;
          brainMachineRelevant =
            changed ||
            nextAccount !== working.brainAccountId ||
            nextContextTokens !== working.contextTokens ||
            nextPinned !== working.brainAccountPinned ||
            routineChanged ||
            handoffChanged ||
            chainChanged;
          if (
            working.labFrom &&
            (brain !== "opencode" || nextAccount !== working.brainAccountId || nextBrainModel !== working.brainModel)
          ) {
            nextLabFrom = null;
            nextLabOptout = true;
            nextCliSession = working.labFrom.cliSession;
          }
          if (ownerSwitch) nextBrainExtraUsage = false;
          if (nextContextTokens !== working.contextTokens) needsCompactionReset = true;
          if (changed || nextBrainModel !== working.brainModel || nextAccount !== working.brainAccountId) {
            needsDropNotify = true;
          }
          if (
            changed ||
            nextBrainModel !== working.brainModel ||
            nextAccount !== working.brainAccountId ||
            nextPinned !== working.brainAccountPinned ||
            fallbackModeChanged ||
            routineChanged ||
            handoffChanged ||
            chainChanged
          ) {
            needsWakeBrain = true;
          }
          agentAudits.push({
            ...actingFor(userId),
            action: "agent.brain",
            target: { type: "agent", id: working.id },
            details: {
              from: {
                brain: from,
                model: working.brainModel,
                account: working.brainAccountId,
                effort: working.brainEffort,
                speed: working.brainSpeed,
                contextTokens: working.contextTokens,
                autoCompact: working.autoCompact !== false,
                accountPinned: working.brainAccountPinned,
                ...(fallbackModeChanged ? { fallbackMode: currentFallbackMode, fallbacksCount: undefined } : {}),
              },
              to: {
                brain,
                model: nextBrainModel,
                account: nextAccount,
                effort: nextEffort,
                speed: nextSpeed,
                contextTokens: nextContextTokens,
                autoCompact: working.autoCompact !== false,
                accountPinned: nextPinned,
                ...(fallbackModeChanged ? { fallbackMode: nextFallbackMode, fallbacksCount: undefined } : {}),
              },
            },
          });
          if (lentNow && nextAccount) {
            agentAudits.push({
              ...actingFor(userId),
              action: "account.lent",
              target: { type: "machine_account", id: nextAccount },
              details: { agentId: working.id, owner: planOwner },
            });
          }
        }
      }

      if (apiChanged || brainThinks) {
        bulkRows.push({
          id: current.id,
          model: agentUpdatedModel,
          credential_id: agentUpdatedCredId,
          brain: nextBrain,
          brain_model: nextBrainModel,
          brain_account_id: nextAccount,
          brain_account_lent_by: nextLentBy,
          brain_account_pinned: nextPinned,
          fallback_mode: nextFallbackMode,
          brain_effort: nextEffort,
          brain_speed: nextSpeed,
          context_tokens: nextContextTokens,
          routine_brain: nextRoutineBrain,
          handoff_brain: nextHandoffBrain,
          brain_chain: nextBrainChain,
          lab_from: nextLabFrom,
          lab_optout: nextLabOptout,
          cli_session: nextCliSession,
          brain_extra_usage: nextBrainExtraUsage,
        });
        auditEntries.push(...agentAudits);
        changedAgentIds.push(current.id);
        if (apiChanged) apiChangedIds.push(current.id);
        if (needsCompactionReset) compactionResetIds.push(current.id);
        if (needsDropNotify) droppedNotifyIds.push(current.id);
        if (needsWakeBrain) wakeBrainIds.push(current.id);
        if (apiChanged || needsWakeBrain) wakeParkedIds.push(current.id);
        publishAgents = true;
        if (brainMachineRelevant) publishMachines = true;
      }
      outcomes.set(agentId, { ok: true });
    } catch (err) {
      if (isDomainError(err)) {
        outcomes.set(agentId, { ok: false, reason: err.code ?? err.message });
      } else {
        throw err;
      }
    }
  }

  // Persist all bulk-eligible agent updates, compaction resets, and audits in 1 transaction.
  if (bulkRows.length > 0 || (pickedPlanModel && pickedModelAccountIds.size > 0)) {
    const now = new Date();
    await deps.db.transaction(async (tx) => {
      if (pickedPlanModel && pickedModelAccountIds.size > 0) {
        const { machineAccounts } = schema;
        await tx
          .update(machineAccounts)
          .set({ usage: sql`${machineAccounts.usage} #- ${`{models,${pickedPlanModel.id}}`}::text[]` })
          .where(
            and(
              eq(machineAccounts.orgId, orgId),
              inArray(machineAccounts.id, [...pickedModelAccountIds]),
              sql`${machineAccounts.usage}->'models' ? ${pickedPlanModel.id}`,
            ),
          );
      }
      if (bulkRows.length > 0) {
        await tx.execute(sql`update ${schema.agents} as a
          set model = v.model,
            credential_id = v.credential_id,
            brain = v.brain,
            brain_model = v.brain_model,
            brain_account_id = v.brain_account_id,
            brain_account_lent_by = v.brain_account_lent_by,
            brain_account_pinned = v.brain_account_pinned,
            fallback_mode = v.fallback_mode,
            brain_effort = v.brain_effort,
            brain_speed = v.brain_speed,
            context_tokens = v.context_tokens,
            routine_brain = v.routine_brain,
            handoff_brain = v.handoff_brain,
            brain_chain = v.brain_chain,
            lab_from = v.lab_from,
            lab_optout = v.lab_optout,
            cli_session = v.cli_session,
            brain_extra_usage = v.brain_extra_usage,
            updated_at = ${now}
          from jsonb_to_recordset(${JSON.stringify(bulkRows)}::jsonb) as v(
            id uuid,
            model text,
            credential_id uuid,
            brain text,
            brain_model text,
            brain_account_id uuid,
            brain_account_lent_by text,
            brain_account_pinned boolean,
            fallback_mode text,
            brain_effort text,
            brain_speed text,
            context_tokens int,
            routine_brain jsonb,
            handoff_brain jsonb,
            brain_chain jsonb,
            lab_from jsonb,
            lab_optout boolean,
            cli_session boolean,
            brain_extra_usage boolean
          )
          where a.id = v.id and a.org_id = ${orgId}::uuid and a.deleted_at is null`);
      }
      if (compactionResetIds.length > 0) {
        await tx
          .update(schema.brainSessions)
          .set({
            compactionStoppedReason: null,
            ineffectiveCompactions: 0,
            failedCompactions: 0,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.brainSessions.orgId, orgId),
              inArray(schema.brainSessions.agentId, compactionResetIds),
              isNotNull(schema.brainSessions.compactionStoppedReason),
            ),
          );
      }
      if (auditEntries.length > 0) {
        await recordAuditBatch(tx, orgId, auditEntries);
      }
    });
  }

  for (const id of changedAgentIds) caches.agents.delete(`${orgId}:${id}`);
  if (apiChangedIds.length > 0) caches.agents.delete(`${orgId}:team`);

  if (droppedNotifyIds.length > 0) {
    await resolveNotifications(deps, orgId, {
      groupKeyPrefixes: droppedNotifyIds.map((id) => planModelDroppedGroup(id)),
      kind: "plan_model_dropped",
    });
  }
  if (wakeBrainIds.length > 0) await wakeAgentsBrainWaits(deps, orgId, wakeBrainIds);
  if (wakeParkedIds.length > 0) await wakeParkedOnAiChange(deps.db, orgId, wakeParkedIds);

  // Process any rare delegated agents (right-hand, `moveAccount`, single-agent account claimant).
  for (const agentId of delegateIds) {
    try {
      let changedThis = false;
      if (hasApiPatch) {
        await updateAgent(
          deps.db,
          userId,
          orgId,
          agentId,
          {
            ...(chat?.apiModel !== undefined ? { model: chat.apiModel as string } : {}),
            ...(chat?.credentialId !== undefined ? { credentialId: (chat.credentialId as string | null) ?? null } : {}),
          },
          {
            remember: false,
            onResult: (r) => {
              if (r.changed) changedThis = true;
            },
          },
        );
      }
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
      outcomes.set(agentId, { ok: true });
    } catch (err) {
      if (isDomainError(err)) {
        outcomes.set(agentId, { ok: false, reason: err.code ?? err.message });
      } else {
        throw err;
      }
    }
  }

  const updatedIds: string[] = [];
  const skipped: { agentId: string; reason: string }[] = [];
  for (const agentId of agentIds) {
    const out = outcomes.get(agentId);
    if (!out || out.ok) updatedIds.push(agentId);
    else skipped.push({ agentId, reason: out.reason });
  }

  if (publishMachines) await publishMachineAgentsChanged(deps.pubsub, orgId);
  if (publishAgents) await publishAgentsChanged(deps.pubsub, orgId);
  return { updatedIds, skipped };
}

// ── Stand-in Queue Simulator (dry-run, 0 tokens) ─────────────────────────────

export type SimulationContext = AccountRunOrigin;
export type SimulationOutcome = "ready" | "stand_in" | "waiting" | "blocked";
export type SimulationSource = "subscription" | "free_model" | "paid_api" | "house_ai" | "none";
export type SimulationStepStatus = AppApi.SimulationStepStatus;

export interface SimulationChainStep {
  slotIndex: number;
  kind: "account" | "own_signin" | "api" | "house_ai";
  accountId: string | null;
  accountLabel: string;
  accountKind: BrainKind | "house_ai";
  machineName: string | null;
  provider: string | null;
  model: string | null;
  effort: string | null;
  usedPercent: number | null;
  ceilingPercent: number | null;
  status: SimulationStepStatus;
  reason?: string;
}

export interface SimulateAgentBrainResult {
  agentId: string;
  agentName: string;
  context: SimulationContext;
  outcome: SimulationOutcome;
  source: SimulationSource;
  accountId: string | null;
  accountLabel: string | null;
  accountKind: BrainKind | "house_ai" | null;
  machineName: string | null;
  provider: string | null;
  model: string | null;
  effort: string | null;
  chainSteps: SimulationChainStep[];
  reason: string;
}

export interface SimulateAgentBrainDeps {
  db: Database;
  machines?: { status(machineId: string): Promise<MachineStatus | null> } | null;
  gateway?: Pick<ModelGateway, "hasModelCredential"> | null;
  now?: Date;
}

export interface SimulateAgentBrainInput {
  orgId: string;
  userId: string;
  agentId: string;
  context?: SimulationContext;
}

const VALID_SIM_CONTEXTS = new Set<SimulationContext>(["chat", "routine", "handoff"]);

function providerLabelFor(kind: BrainKind | "house_ai", provider: string | null | undefined): string {
  if (kind === "house_ai") return "deepseek";
  if (provider) return provider;
  if (kind === "claude_code") return "anthropic";
  if (kind === "codex") return "openai";
  if (kind === "antigravity") return "gemini";
  if (kind === "grok") return "xai";
  return kind;
}

/**
 * Pure/DB-read-only dry-run stand-in queue simulator (0 tokens, 0 model/runner calls, 0 DB writes).
 * Evaluates Doug's personal vs workspace brain, `routineBrain`/`handoffBrain`, computer online status,
 * `brainChain` / custom fallback slots, account ceilings/limits/paused state, and `aiSources` guardrails.
 */
export async function simulateAgentBrain(
  deps: SimulateAgentBrainDeps,
  input: SimulateAgentBrainInput,
): Promise<SimulateAgentBrainResult> {
  const context: SimulationContext = input.context ?? "chat";
  if (!VALID_SIM_CONTEXTS.has(context)) {
    throw new ValidationError("Context must be chat, routine, or handoff", "simulation.invalid_context");
  }
  const { db } = deps;
  const now = deps.now ?? new Date();
  const nowMs = now.getTime();
  const membership = await requirePermission(db, input.userId, input.orgId, "read");

  const [agentRow] = await db
    .select()
    .from(schema.agents)
    .where(
      and(
        eq(schema.agents.orgId, input.orgId),
        eq(schema.agents.id, input.agentId),
        isNull(schema.agents.archivedAt),
        isNull(schema.agents.deletedAt),
      ),
    );
  if (!agentRow || !listsAgentTo(agentRow, input.userId, membership)) {
    throw new NotFoundError("Agent not found");
  }

  const guardrails = await getGuardrailsConfig(db, input.orgId).catch(() => DEFAULT_GUARDRAILS);
  const aiSources = guardrails.aiSources;

  // Check kill switch pause first: a paused workspace/agent/autonomy stops work before brain resolution.
  const pause = guardrailPauseOf(guardrails, { agentId: agentRow.id, personWaiting: context === "chat" });
  if (pause) {
    return {
      agentId: agentRow.id,
      agentName: agentRow.name,
      context,
      outcome: "blocked",
      source: "none",
      accountId: null,
      accountLabel: null,
      accountKind: null,
      machineName: null,
      provider: null,
      model: null,
      effort: null,
      chainSteps: [],
      reason: pause.scope === "autonomy" ? "guardrail_autonomy_paused" : "guardrail_paused",
    };
  }

  // Resolve Doug's personal brain vs workspace brain and context override (`routineBrain` / `handoffBrain`).
  const person = isRightHand(agentRow) ? (context === "chat" ? input.userId : null) : null;
  const thinker = await thinkingAgent(db, agentRow, person);
  const contextSetting =
    context === "routine"
      ? routineBrainOf(thinker.routineBrain)
      : context === "handoff"
        ? routineBrainOf(thinker.handoffBrain)
        : null;
  const effectiveAgent = contextSetting ? await routineThinkerResolved(db, thinker, contextSetting) : thinker;
  const contextOverridden = effectiveAgent !== thinker;

  const chain = readAgentBrainChain(effectiveAgent.brainChain);
  const fallbackMode = effectiveFallbackMode(effectiveAgent);
  const pinned = Boolean(effectiveAgent.brainAccountPinned || chain?.mode === "pinned" || fallbackMode === "pinned");
  const primaryKind = brainOf(effectiveAgent.brain);

  // Pre-load machines, credentials, org settings, and accounts for zero-N+1 read-only evaluation.
  const [machineRows, keyRows, [orgSettingsRow], allAccountRows] = await Promise.all([
    db
      .select()
      .from(schema.machines)
      .where(and(eq(schema.machines.orgId, input.orgId), isNull(schema.machines.deletedAt))),
    db
      .select({
        id: schema.providerCredentials.id,
        provider: schema.providerCredentials.provider,
        label: schema.providerCredentials.label,
        refusedAt: schema.providerCredentials.refusedAt,
      })
      .from(schema.providerCredentials)
      .where(and(eq(schema.providerCredentials.orgId, input.orgId), isNull(schema.providerCredentials.revokedAt))),
    db
      .select({ houseAi: schema.organizationSettings.houseAi })
      .from(schema.organizationSettings)
      .where(eq(schema.organizationSettings.orgId, input.orgId)),
    db
      .select()
      .from(schema.machineAccounts)
      .where(eq(schema.machineAccounts.orgId, input.orgId))
      .orderBy(
        sql`${schema.machineAccounts.useOrder} asc nulls last`,
        schema.machineAccounts.createdAt,
        schema.machineAccounts.id,
      ),
  ]);

  const machineById = new Map(machineRows.map((m) => [m.id, m]));
  const accountById = new Map(allAccountRows.map((a) => [a.id, a]));
  const usableKeys = keyRows.filter((k) => !k.refusedAt);
  const statusCache = new Map<string, MachineStatus | null>();

  const getMachineStatus = async (machineId: string): Promise<MachineStatus | null> => {
    if (statusCache.has(machineId)) return statusCache.get(machineId) ?? null;
    const live = deps.machines ? await deps.machines.status(machineId).catch(() => null) : null;
    statusCache.set(machineId, live);
    return live;
  };

  const machineHealth = async (machineId: string | null) => {
    if (!machineId) return { name: null, online: false, paused: false, systemMode: false, row: null, status: null };
    const row = machineById.get(machineId) ?? null;
    const status = await getMachineStatus(machineId);
    const name = status?.name ?? row?.name ?? null;
    const online = status ? status.online : row ? machineOnline(row, now) : false;
    const paused = Boolean(status?.paused);
    const systemMode = (status?.mode ?? status?.executors?.mode ?? row?.executors?.mode) === "system";
    return { name, online, paused, systemMode, row, status };
  };

  const hasApiCredential = async (model: string, credentialId: string | null): Promise<boolean> => {
    if (isCustomModel(model)) await loadEndpointModels(db, input.orgId).catch(() => {});
    if (deps.gateway) {
      if (isAutoModel(model)) {
        if (credentialId) {
          const cred = usableKeys.find((k) => k.id === credentialId);
          return Boolean(cred);
        }
        return usableKeys.length > 0;
      }
      return deps.gateway.hasModelCredential({ orgId: input.orgId, model, credentialId }).catch(() => false);
    }
    if (credentialId) {
      const cred = usableKeys.find((k) => k.id === credentialId);
      if (!cred) return false;
      const prov = isAutoModel(model) ? cred.provider : modelProvider(model);
      return !prov || cred.provider === prov || cred.provider === "openrouter";
    }
    if (isAutoModel(model)) return usableKeys.length > 0;
    const prov = modelProvider(model);
    return usableKeys.some((k) => k.provider === prov || (prov && k.provider === "openrouter"));
  };

  const apiKeyLabel = (model: string, credentialId: string | null): string => {
    if (credentialId) {
      const cred = usableKeys.find((k) => k.id === credentialId);
      if (cred) return cred.label;
    }
    const prov = isAutoModel(model) ? usableKeys[0]?.provider : modelProvider(model);
    const matched = prov ? usableKeys.find((k) => k.provider === prov) : usableKeys[0];
    if (matched) return matched.label;
    if (prov && Object.hasOwn(PROVIDERS, prov)) return PROVIDERS[prov as keyof typeof PROVIDERS].label;
    return "API";
  };

  interface EvalCandidate {
    kind: "account" | "own_signin" | "api" | "house_ai";
    accountId: string | null;
    accountLabel: string;
    accountKind: BrainKind | "house_ai";
    machineName: string | null;
    provider: string | null;
    model: string | null;
    effort: string | null;
    usedPercent: number | null;
    ceilingPercent: number | null;
    source: Exclude<SimulationSource, "none">;
    hardSkip?: { status: Exclude<SimulationStepStatus, "selected" | "available_backup">; reason: string };
    nearLimit?: boolean;
  }

  const candidates: EvalCandidate[] = [];
  const seenKeys = new Set<string>();

  const evaluateApiCandidate = async (opts: {
    model: string;
    credentialId: string | null;
    effort?: string | null;
    label?: string;
    house?: boolean;
  }): Promise<EvalCandidate> => {
    if (opts.house || onHouseAi({ credentialId: opts.credentialId })) {
      const houseReady = deps.gateway
        ? await deps.gateway
            .hasModelCredential({ orgId: input.orgId, model: HOUSE_AI_MODEL, credentialId: HOUSE_AI_CREDENTIAL })
            .catch(() => false)
        : Boolean(orgSettingsRow?.houseAi);
      const hardSkip: EvalCandidate["hardSkip"] = aiSources.blockPaidApis
        ? { status: "skipped_blocked_paid_api", reason: "paid_api_blocked" }
        : !houseReady
          ? { status: "skipped_offline", reason: "house_ai_unavailable" }
          : undefined;
      return {
        kind: "house_ai",
        accountId: null,
        accountLabel: opts.label ?? HOUSE_AI_LABEL,
        accountKind: "house_ai",
        machineName: null,
        provider: "deepseek",
        model: HOUSE_AI_MODEL,
        effort: null,
        usedPercent: null,
        ceilingPercent: null,
        source: "house_ai",
        ...(hardSkip ? { hardSkip } : {}),
      };
    }

    if (isCustomModel(opts.model)) await loadEndpointModels(db, input.orgId).catch(() => {});
    const free = isFreeApiModel(input.orgId, opts.model);
    const source: Exclude<SimulationSource, "none"> = free ? "free_model" : "paid_api";
    const blocked = aiSourceBlockedReason(aiSources, source);
    const failKey = apiFailureKey(input.orgId, opts.credentialId, opts.model);
    const held =
      !isAutoModel(opts.model) && (providerFailureHeld(failKey, nowMs) !== null || modelSpent(failKey, nowMs));
    const credOk = blocked ? false : await hasApiCredential(opts.model, opts.credentialId);
    const prov = isAutoModel(opts.model) ? (usableKeys[0]?.provider ?? null) : (modelProvider(opts.model) ?? null);
    let hardSkip: EvalCandidate["hardSkip"];
    if (blocked === "paid_api_blocked") hardSkip = { status: "skipped_blocked_paid_api", reason: "paid_api_blocked" };
    else if (blocked) hardSkip = { status: "skipped_policy", reason: blocked };
    else if (held) hardSkip = { status: "skipped_limited", reason: "provider_cooldown" };
    else if (!credOk) hardSkip = { status: "skipped_offline", reason: "no_api_key" };

    return {
      kind: "api",
      accountId: null,
      accountLabel: opts.label ?? apiKeyLabel(opts.model, opts.credentialId),
      accountKind: "model",
      machineName: null,
      provider: prov,
      model: opts.model,
      effort: opts.effort ?? null,
      usedPercent: null,
      ceilingPercent: null,
      source,
      ...(hardSkip ? { hardSkip } : {}),
    };
  };

  const evaluateAccountCandidate = async (opts: {
    accountRow: typeof schema.machineAccounts.$inferSelect;
    model?: string | null;
    effort?: string | null;
    isStandIn?: boolean;
  }): Promise<EvalCandidate> => {
    const acc = opts.accountRow;
    const accKind = brainOf(acc.kind);
    const mh = await machineHealth(acc.machineId);
    const usage = (acc.usage as PlanUsage | null | undefined) ?? null;
    const policy = readAccountPolicy(acc.policy);
    const rawModel =
      opts.model ??
      (opts.isStandIn
        ? (acc.standInModel ??
          (accKind === primaryKind ? brainModelFor(accKind, effectiveAgent, null) : STAND_IN_MODELS[accKind]))
        : brainModelFor(accKind, effectiveAgent, null)) ??
      defaultBrainModel(accKind);
    const runs =
      accKind === "claude_code" && rawModel && !isAutoModel(rawModel)
        ? claudeCodeModel(planOf(acc.provider), rawModel)
        : rawModel;
    const checkedModel = isAutoModel(runs) ? autoPlanModel(acc.provider, runs, usage) : runs;
    const used = usedPercentOf(usage, nowMs, accKind, checkedModel);
    const ceiling = policy?.maxWindowPercent ?? null;
    const free = isFreeComputerBrain(accKind, {
      account: { provider: acc.provider },
      model: checkedModel,
    });
    const source: Exclude<SimulationSource, "none"> = free ? "free_model" : "subscription";
    const sourceBlocked = aiSourceBlockedReason(aiSources, source);
    const standInEff = opts.isStandIn
      ? standInEffortOf({ ...acc, useOrder: acc.useOrder ?? 1 }).standInEffort
      : undefined;
    const effort = opts.effort ?? standInEff ?? brainEffortFor(effectiveAgent, accKind) ?? null;

    let hardSkip: EvalCandidate["hardSkip"];
    let nearLimit = false;

    if (sourceBlocked) {
      hardSkip = { status: "skipped_policy", reason: sourceBlocked };
    } else if (acc.status !== "active") {
      hardSkip = { status: "skipped_offline", reason: "not_logged_in" };
    } else if (!mh.row || !mh.online) {
      hardSkip = { status: "skipped_offline", reason: "machine_offline" };
    } else if (mh.paused) {
      hardSkip = { status: "skipped_paused", reason: "machine_paused" };
    } else {
      const violation = policyViolation(
        { accountRole: acc.accountRole, policy },
        { origin: context, agentId: effectiveAgent.id, model: checkedModel },
        used,
      );
      if (violation === "paused") {
        hardSkip = { status: "skipped_paused", reason: "account_paused" };
      } else if (violation === "ceiling") {
        hardSkip = { status: "skipped_ceiling", reason: "ceiling_reached" };
      } else if (violation) {
        hardSkip = { status: "skipped_policy", reason: `${violation}_restricted` };
      } else if (
        planLimitOf(acc.machineId, accKind, acc.id, usage, nowMs, checkedModel) ||
        providerFailureHeld(accountFailureKey(acc.machineId, accKind, acc.id), nowMs) ||
        (() => {
          const own = ownLimitsModel(acc.provider, checkedModel);
          return own ? modelLimitOf(usage?.models, own.id, nowMs) : null;
        })()
      ) {
        hardSkip = { status: "skipped_limited", reason: "plan_limit" };
      } else if (
        !isRightHand(effectiveAgent) &&
        !(await planThinksFor(db, effectiveAgent, acc.machineId, { id: acc.id }))
      ) {
        hardSkip = { status: "skipped_policy", reason: "plan_not_owner" };
      } else if (isRightHand(effectiveAgent) && acc.serves !== "everyone" && acc.createdBy !== person) {
        hardSkip = { status: "skipped_policy", reason: "plan_not_shared" };
      } else if (isRightHand(effectiveAgent) && !locksForRightHand(acc.machineId, accKind, nowMs)) {
        hardSkip = { status: "skipped_policy", reason: "tools_not_locked" };
      } else if (handsOver(limitKey(acc.machineId, accKind, acc.id), usage, nowMs, accKind, checkedModel)) {
        nearLimit = true;
      }
    }

    return {
      kind: "account",
      accountId: acc.id,
      accountLabel: acc.label,
      accountKind: accKind,
      machineName: mh.name,
      provider: providerLabelFor(accKind, acc.provider),
      model: checkedModel ?? null,
      effort,
      usedPercent: used,
      ceilingPercent: ceiling,
      source,
      ...(hardSkip ? { hardSkip } : {}),
      ...(nearLimit ? { nearLimit } : {}),
    };
  };

  const evaluateOwnSignInCandidate = async (
    kind: ComputerBrainKind,
    machineId: string | null,
  ): Promise<EvalCandidate> => {
    const mh = await machineHealth(machineId);
    const usage = (mh.row?.executors?.ownUsage?.[kind] as PlanUsage | undefined) ?? null;
    const rawModel = brainModelFor(kind, effectiveAgent, null) ?? defaultBrainModel(kind);
    const labFree = Boolean(effectiveAgent.labFrom) && kind === "opencode";
    const free = isFreeComputerBrain(kind, { account: null, model: rawModel, labFree });
    const source: Exclude<SimulationSource, "none"> = free ? "free_model" : "subscription";
    const sourceBlocked = aiSourceBlockedReason(aiSources, source);
    const used = usedPercentOf(usage, nowMs, kind, rawModel);
    const effort = brainEffortFor(effectiveAgent, kind) ?? null;

    let hardSkip: EvalCandidate["hardSkip"];
    let nearLimit = false;
    if (sourceBlocked) {
      hardSkip = { status: "skipped_policy", reason: sourceBlocked };
    } else if (!machineId || !mh.row) {
      hardSkip = { status: "skipped_offline", reason: "no_computer" };
    } else if (!mh.online) {
      hardSkip = { status: "skipped_offline", reason: "machine_offline" };
    } else if (mh.paused) {
      hardSkip = { status: "skipped_paused", reason: "machine_paused" };
    } else if (!free && mh.row.pairedByUserId === null) {
      hardSkip = { status: "skipped_offline", reason: "not_logged_in" };
    } else if (!free && !(await planThinksFor(db, effectiveAgent, machineId, undefined))) {
      hardSkip = { status: "skipped_policy", reason: "plan_not_owner" };
    } else if (
      planLimitOf(machineId, kind, undefined, usage, nowMs, rawModel) ||
      providerFailureHeld(accountFailureKey(machineId, kind, undefined), nowMs)
    ) {
      hardSkip = { status: "skipped_limited", reason: "plan_limit" };
    } else if (handsOver(limitKey(machineId, kind, undefined), usage, nowMs, kind, rawModel)) {
      nearLimit = true;
    }

    return {
      kind: "own_signin",
      accountId: null,
      accountLabel: free ? `${BRAIN_NAMES[kind]} (Free)` : BRAIN_NAMES[kind],
      accountKind: kind,
      machineName: mh.name,
      provider: providerLabelFor(kind, null),
      model: rawModel ?? null,
      effort,
      usedPercent: used,
      ceilingPercent: null,
      source,
      ...(hardSkip ? { hardSkip } : {}),
      ...(nearLimit ? { nearLimit } : {}),
    };
  };

  const pushCandidate = (key: string, cand: EvalCandidate) => {
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    candidates.push(cand);
  };

  const addAccount = async (id: string, model?: string | null, effort?: string | null) => {
    const accountRow = accountById.get(id);
    const key = `acc:${id}`;
    if (accountRow && !seenKeys.has(key))
      pushCandidate(key, await evaluateAccountCandidate({ accountRow, model, effort, isStandIn: true }));
  };

  // Build ordered candidate list.
  if (primaryKind === "model") {
    pushCandidate(
      `api:${effectiveAgent.credentialId ?? "default"}:${effectiveAgent.model}`,
      await evaluateApiCandidate({
        model: effectiveAgent.model,
        credentialId: effectiveAgent.credentialId,
        effort: brainEffortFor(effectiveAgent, "model") ?? null,
      }),
    );
  } else {
    const targetMachineId = effectiveAgent.machineId ?? null;
    let primaryAccountRow: typeof schema.machineAccounts.$inferSelect | undefined;

    if (
      !contextOverridden &&
      targetMachineId &&
      !pinned &&
      chain?.mode === "queue" &&
      chain.followPrimary &&
      effectiveAgent.ownerUserId
    ) {
      const primary = await primaryQueueAccount(db, input.orgId, effectiveAgent.ownerUserId, targetMachineId).catch(
        () => undefined,
      );
      if (primary) primaryAccountRow = accountById.get(primary.account.id);
    }

    if (!primaryAccountRow && effectiveAgent.brainAccountId) {
      primaryAccountRow = accountById.get(effectiveAgent.brainAccountId);
    }

    // Check own-sign-in stand-in when no explicit account is set and computer hasn't proven its own sign-in.
    if (!primaryAccountRow && targetMachineId) {
      const m = machineById.get(targetMachineId);
      if (m && m.executors?.mode !== "system" && !ownSignInProven(m.executors, primaryKind)) {
        const owner = effectiveAgent.ownerUserId ?? null;
        const ownStandInRows = allAccountRows
          .filter(
            (r) =>
              r.machineId === targetMachineId &&
              r.kind === primaryKind &&
              r.status === "active" &&
              accountServes(r, owner),
          )
          .map((r) => ({ ...r, rank: r.useOrder }));
        const picked = pickOwnSignInStandIn(ownStandInRows, owner);
        if (picked) primaryAccountRow = accountById.get(picked.id);
      }
    }

    if (primaryAccountRow) {
      const isSwitchedPrimary = primaryAccountRow.id !== effectiveAgent.brainAccountId;
      pushCandidate(
        `acc:${primaryAccountRow.id}`,
        await evaluateAccountCandidate({
          accountRow: primaryAccountRow,
          isStandIn: isSwitchedPrimary && brainOf(primaryAccountRow.kind) !== primaryKind,
        }),
      );
    } else {
      pushCandidate(
        `own:${targetMachineId ?? "none"}:${primaryKind}`,
        await evaluateOwnSignInCandidate(primaryKind, targetMachineId),
      );
    }

    // Add ordered reserve / fallback slots.
    if (fallbackMode !== "custom" && !pinned) {
      const ownerId = primaryAccountRow?.createdBy ?? effectiveAgent.ownerUserId ?? null;
      if (chain?.mode === "custom" && chain.steps?.length) {
        for (const step of chain.steps) await addAccount(step.accountId, step.model, step.effort);
      } else if (targetMachineId && ownerId) {
        const mh = await machineHealth(targetMachineId);
        const queueRows = allAccountRows.filter(
          (r) =>
            r.machineId === targetMachineId &&
            r.createdBy === ownerId &&
            accountRoleOf(r.accountRole) === "queue" &&
            r.useOrder !== null &&
            (!mh.systemMode || r.shared),
        );
        for (const acc of queueRows) await addAccount(acc.id);
      }

      // For the right hand, also include other serving plans across computers.
      if (isRightHand(effectiveAgent) && !(chain?.mode === "custom" && chain.end === "stop")) {
        const plans = await servingPlans(db, input.orgId, person, {
          exclude: primaryAccountRow?.id ?? effectiveAgent.brainAccountId,
          queueOnly: true,
        }).catch(() => []);
        for (const plan of plans) await addAccount(plan.id);
      }

      // End-of-chain API fallback (`brainChain.end === "api"`).
      if (chain?.end === "api" && chain.apiFallback?.model) {
        const fb = chain.apiFallback;
        pushCandidate(
          `api:${fb.credentialId ?? effectiveAgent.credentialId ?? "default"}:${fb.model}`,
          await evaluateApiCandidate({
            model: fb.model,
            credentialId: fb.credentialId ?? effectiveAgent.credentialId ?? null,
          }),
        );
      } else if (isRightHand(effectiveAgent) && chain?.end !== "stop") {
        // Right hand workspace API key + house AI stand-ins.
        const hasOrgApi =
          usableKeys.length > 0 ||
          Boolean(effectiveAgent.credentialId) ||
          (await hasApiCredential(effectiveAgent.model, effectiveAgent.credentialId));
        if (hasOrgApi) {
          pushCandidate(
            `api:${effectiveAgent.credentialId ?? "default"}:${effectiveAgent.model}`,
            await evaluateApiCandidate({
              model: effectiveAgent.model,
              credentialId: effectiveAgent.credentialId,
            }),
          );
        }
        const houseConfigured =
          Boolean(orgSettingsRow?.houseAi) ||
          (deps.gateway
            ? await deps.gateway
                .hasModelCredential({ orgId: input.orgId, model: HOUSE_AI_MODEL, credentialId: HOUSE_AI_CREDENTIAL })
                .catch(() => false)
            : false);
        if (houseConfigured) {
          pushCandidate(
            "house_ai",
            await evaluateApiCandidate({
              model: HOUSE_AI_MODEL,
              credentialId: HOUSE_AI_CREDENTIAL,
              house: true,
            }),
          );
        }
      }
    }
  }

  if (fallbackMode === "custom") {
    const slots = await loadAgentFallbacks(db, input.orgId, effectiveAgent.id);
    for (const slot of slots) {
      if (slot.kind === "api") {
        const resolved = await resolveApiSlotTarget(db, input.orgId, slot).catch(() => null);
        const model = resolved?.model ?? slot.model ?? "auto";
        const credId = resolved?.credentialId ?? slot.credentialId ?? null;
        pushCandidate(
          `api:${credId ?? "default"}:${model}`,
          await evaluateApiCandidate({ model, credentialId: credId, effort: slot.effort ?? null }),
        );
      } else if (slot.machineAccountId) {
        await addAccount(slot.machineAccountId, slot.model, slot.effort);
      } else if (slot.machineId) {
        pushCandidate(
          `own:${slot.machineId}:${slot.kind}`,
          await evaluateOwnSignInCandidate(slot.kind, slot.machineId),
        );
      }
    }
  }

  // Two-pass winner selection: prefer first healthy candidate under the 90% handover mark,
  // else first non-hard-skipped candidate (e.g. primary at 92% when no backup is under 90%).
  let winnerIdx = candidates.findIndex((c) => !c.hardSkip && !c.nearLimit);
  if (winnerIdx === -1) {
    winnerIdx = candidates.findIndex((c) => !c.hardSkip);
  }

  const chainSteps: SimulationChainStep[] = candidates.map((c, idx) => {
    let status: SimulationStepStatus;
    let reason: string | undefined;
    if (c.hardSkip) {
      status = c.hardSkip.status;
      reason = c.hardSkip.reason;
    } else if (idx === winnerIdx) {
      status = "selected";
      reason = idx === 0 ? "primary_ready" : "stand_in_ready";
    } else if (c.nearLimit) {
      status = "skipped_ceiling";
      reason = "near_limit_handover";
    } else {
      status = "available_backup";
    }
    return {
      slotIndex: idx + 1,
      kind: c.kind,
      accountId: c.accountId,
      accountLabel: c.accountLabel,
      accountKind: c.accountKind,
      machineName: c.machineName,
      provider: c.provider,
      model: c.model,
      effort: c.effort,
      usedPercent: c.usedPercent,
      ceilingPercent: c.ceilingPercent,
      status,
      ...(reason ? { reason } : {}),
    };
  });

  const chosen = winnerIdx !== -1 ? candidates[winnerIdx] : undefined;
  if (chosen) {
    const isPrimary = winnerIdx === 0;
    const outcome: SimulationOutcome = isPrimary ? "ready" : "stand_in";
    const reason = isPrimary
      ? chosen.source === "free_model"
        ? "primary_free_model"
        : chosen.source === "paid_api"
          ? "primary_paid_api"
          : "primary_ready"
      : chosen.kind === "house_ai"
        ? "stand_in_house_ai"
        : chosen.kind === "api"
          ? "stand_in_api"
          : "stand_in_account";
    return {
      agentId: agentRow.id,
      agentName: agentRow.name,
      context,
      outcome,
      source: chosen.source,
      accountId: chosen.accountId,
      accountLabel: chosen.accountLabel,
      accountKind: chosen.accountKind,
      machineName: chosen.machineName,
      provider: chosen.provider,
      model: chosen.model,
      effort: chosen.effort,
      chainSteps,
      reason,
    };
  }

  // No candidate could run: determine whether the agent is blocked by policy/config or waiting for reset/online.
  const paidBlocked = chainSteps.some((s) => s.status === "skipped_blocked_paid_api");
  const sourceBlocked = chainSteps.find(
    (s) => s.reason === "subscriptions_disabled" || s.reason === "free_models_disabled",
  );
  const firstStep = chainSteps[0];
  let outcome: SimulationOutcome = "blocked";
  let reason = firstStep?.reason ?? "no_ai_available";

  if (paidBlocked) {
    outcome = "blocked";
    reason = "paid_api_blocked";
  } else if (sourceBlocked) {
    outcome = "blocked";
    reason = sourceBlocked.reason ?? "ai_source_blocked";
  } else if (
    firstStep &&
    (firstStep.status === "skipped_limited" ||
      firstStep.status === "skipped_ceiling" ||
      firstStep.reason === "machine_offline" ||
      firstStep.reason === "machine_paused")
  ) {
    outcome = "waiting";
  }

  return {
    agentId: agentRow.id,
    agentName: agentRow.name,
    context,
    outcome,
    source: "none",
    accountId: null,
    accountLabel: null,
    accountKind: null,
    machineName: null,
    provider: null,
    model: null,
    effort: null,
    chainSteps,
    reason,
  };
}
