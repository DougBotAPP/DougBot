import { type BrainSpeed, isBrainSpeed } from "@dougbot/adapters";
import { and, type Database, eq, inArray, isNotNull, isNull, ne, schema, sql } from "@dougbot/db";
import {
  AUTO_MODEL,
  type ContextLimit,
  customModelId,
  endpointModelId,
  isAutoModel,
  isContextLimit,
  parseCustomModel,
} from "@dougbot/providers";
import { type CodingPlan, planModelById, planOf } from "@dougbot/providers/plans";
import type * as AppApi from "@dougbot/ui/app-api";
import {
  type Agent,
  type AgentInput,
  rememberAgentSetup,
  sameAgentValue,
  setupOfAgent,
  updateAgent,
  validateAgentFields,
} from "./agents";
import { managesAgent } from "./audience";
import { type AuditEntry, recordAuditBatch } from "./audit";
import { actingFor } from "./audit-chain";
import {
  type AgentBrainInput,
  type BrainEffortSetting,
  brainModelLabel,
  brainOf,
  brainOptions,
  claudeCodeModels,
  defaultBrainModel,
  isBrainEffortSetting,
  isBrainKind,
  normalizeBrainModel,
  setAgentBrain,
} from "./brain-settings";
import { planThinksFor } from "./brains/select";
import type { BrainKind } from "./brains/types";
import { caches } from "./cache";
import { modelInfoFor } from "./credentials";
import { ValidationError } from "./errors";
import { defaultAccountLabel, listMachineAccounts, type MachineAccountView } from "./machine-accounts";
import { getMachine } from "./machines";
import { setAgentMissionApproval } from "./mission-settings";
import {
  agentMissionApproval,
  type CommandApproval,
  DEFAULT_MISSION_COMMAND_APPROVAL,
  isCommandApproval,
} from "./missions";
import { planModelDroppedGroup } from "./notification-producers";
import { resolveNotifications } from "./notifications";
import { requirePermission } from "./organizations";
import { wakeParkedOnAiChange } from "./outage-wake";
import { accountServes, ownSignInServes } from "./plan-access";
import { isRightHand } from "./right-hand";
import { wakeAgentsBrainWaits } from "./usage-pause";

/*
 * One agent's "Quem pensa" and its Autonomia on others (ADR 0094): "Usar em outros agentes" applies them to each agent
 * picked, by that agent's own rules (who may change it, whose plan thinks for it), and says why the others can't take
 * them. The last one saved or used on others is what new agents start with (`rememberAgentSetup`).
 */

/** At most this many agents in one call. */
export const SETUP_AGENTS_MAX = 200;

/**
 * A setup as "Quem pensa" chose it; `onlyOwner`, from older apps, says nothing any more (doug-0201);
 * `autonomy`, the agent's Autonomia, goes with it (left out, each agent keeps its own).
 */
export interface AgentSetupInput {
  brain?: unknown;
  model?: unknown;
  key?: unknown;
  machineId?: unknown;
  account?: unknown;
  effort?: unknown;
  speed?: unknown;
  contextTokens?: unknown;
  onlyOwner?: unknown;
  autonomy?: unknown;
}

/** `speed` goes to the agents picked, never into what new agents start with: Fast is off until someone turns it on. */
type Setup = schema.AgentSetup & { onlyOwner?: boolean; autonomy?: CommandApproval; speed?: BrainSpeed };

/** Why an agent can't take the setup. */
export type SetupReason = AppApi.AgentSetupReason;

export interface SetupResult {
  agentId: string;
  /** Its AI: `applied` (in a preview, would be); `same`: it already thinks this way; `skipped`: it can't take it. */
  status: "applied" | "same" | "skipped";
  /** It takes the rest with the account it has (another person's plan): its name, null for its computer's own. */
  keeps?: { account: string | null };
  reason?: SetupReason;
  params?: Record<string, string>;
  /** Its Autonomia changes (in a preview, would), whatever its AI does. */
  autonomy?: { from: CommandApproval; to: CommandApproval };
  /**
   * It lets more people talk to it on its owner's plan, someone else's (in a preview, would): that owner gets an email
   * (ADR 0059 §5), so the apps ask first.
   */
  opensPlan?: true;
}

const nullableId = (v: unknown, what: string): string | null => {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v !== "string") throw new ValidationError(`${what} is an id`, "setup.invalid");
  return v;
};

/** The setup as stored and applied: each field checked like `PUT …/agents/{id}/brain` checks it. */
function readSetup(input: AgentSetupInput): Setup {
  if (!isBrainKind(input.brain)) throw new ValidationError("Choose model, claude_code or codex", "brain.invalid");
  const contextTokens = input.contextTokens ?? null;
  if (contextTokens !== null && !isContextLimit(contextTokens)) {
    throw new ValidationError("Choose 128000, 200000, 400000 or 1000000 tokens", "brain.invalid_context");
  }
  if (input.autonomy !== undefined && !isCommandApproval(input.autonomy)) {
    throw new ValidationError("Choose always, low_risk_auto or never", "mission.invalid_command_approval");
  }
  const autonomy = isCommandApproval(input.autonomy) ? { autonomy: input.autonomy } : {};
  if (input.brain === "model") {
    if (typeof input.model !== "string" || !input.model) {
      throw new ValidationError("The API brain needs a model", "brain.invalid_model");
    }
    return {
      brain: "model",
      model: input.model,
      ...(input.key !== undefined ? { key: nullableId(input.key, "key") } : {}),
      contextTokens,
      ...autonomy,
    };
  }
  const machineId = nullableId(input.machineId, "machineId");
  if (!machineId) throw new ValidationError("A computer brain thinks on a computer", "setup.invalid");
  const effort = input.effort ?? null;
  if (effort !== null && !isBrainEffortSetting(effort)) {
    throw new ValidationError("Choose auto, low, medium, high, xhigh or max", "brain.invalid_effort");
  }
  if (input.speed !== undefined && !isBrainSpeed(input.speed)) {
    throw new ValidationError("Choose standard or fast", "brain.invalid_speed");
  }
  if (input.onlyOwner !== undefined && typeof input.onlyOwner !== "boolean")
    throw new ValidationError("A switch is on or off", "setup.invalid");
  return {
    brain: input.brain,
    model: normalizeBrainModel(input.brain, input.model),
    machineId,
    account: nullableId(input.account, "account"),
    effort,
    ...(input.speed !== undefined ? { speed: input.speed } : {}),
    contextTokens,
    ...(input.onlyOwner !== undefined ? { onlyOwner: input.onlyOwner as boolean } : {}),
    ...autonomy,
  };
}

/** Whether a model runs on an account: a coding plan runs its own models (and its aliases), Claude's sign-in Claude's. */
function modelFits(kind: BrainKind, model: string | null, plan: CodingPlan | undefined) {
  if (kind !== "claude_code" || model === null || isAutoModel(model)) return true;
  if (plan) return plan.claudeCode.models.some((m) => m.id === model || m.alias === model);
  return claudeCodeModels().some((o) => o.value === model) || model.startsWith("claude-");
}

const sameModel = (kind: BrainKind, a: string | null, b: string | null) =>
  (a ?? defaultBrainModel(kind)) === (b ?? defaultBrainModel(kind));

type Plan =
  /** `ownAccount`: it thinks so with an account of its own, not the setup's. */
  | { status: "same"; ownAccount?: true }
  | { status: "skipped"; reason: SetupReason; params?: Record<string, string> }
  | { status: "applied"; brain: AgentBrainInput; patch?: Partial<AgentInput>; keeps?: { account: string | null } };

const skip = (reason: SetupReason, params?: Record<string, string>): Plan => ({
  status: "skipped",
  reason,
  ...(params ? { params } : {}),
});

/** A refusal of `setAgentBrain` or `updateAgent`, as the reason an agent can't take the setup. */
function refusal(error: unknown): Pick<SetupResult, "reason" | "params"> {
  const { code, params } = (error ?? {}) as { code?: unknown; params?: Record<string, unknown> };
  if (code === "agent.not_owner") return { reason: "not_allowed" };
  if (code === "account.not_owner") return { reason: "account_owner" };
  if (code === "account.in_use") {
    return {
      reason: "account_single",
      ...(typeof params?.agent === "string" ? { params: { agent: params.agent } } : {}),
    };
  }
  if (code === "account.invalid" || code === "brain.unavailable" || code === "brain.no_computer") {
    return { reason: "other_computer" };
  }
  if (code === "forbidden") return { reason: "admins_only" };
  return { reason: "failed" };
}

/**
 * `POST …/agent-setup`: the setup on each agent picked, in the order asked, each by its own rules, audited as its own
 * change (`agent.brain`, `agent.mission_command_approval`, with `via: "setup"`). Its Autonomia goes to every agent the
 * person may set it on by hand, through the editor that sets it on one agent ("Usar como padrão": an admin or the
 * agent's owner), even one that can't take the AI. With `preview`, computed purely in memory from pre-fetched state
 * with zero writes, row locks, or savepoints. Taken whole by one of them, it is what new agents start with.
 */
export async function applyAgentSetup(
  deps: { db: Database },
  userId: string,
  orgId: string,
  input: { setup: AgentSetupInput; agentIds: readonly string[]; preview?: boolean },
): Promise<SetupResult[]> {
  const membership = await requirePermission(deps.db, userId, orgId, "read");
  // An admin of each agent, not of the workspace: who manages it (`managesAgent`, ADR 0085 addendum of 2026-11-17).
  const admin = (t: Agent) => managesAgent(t, userId, membership);
  const setup = readSetup(input.setup);
  const ids = [...new Set(input.agentIds)];
  if (ids.length > SETUP_AGENTS_MAX) throw new ValidationError(`At most ${SETUP_AGENTS_MAX} agents`, "setup.invalid");
  if (setup.brain === "model") {
    await validateAgentFields(deps.db, orgId, { model: setup.model ?? undefined, credentialId: setup.key ?? null });
  }
  const rows = ids.length
    ? await deps.db
        .select()
        .from(schema.agents)
        .where(and(eq(schema.agents.orgId, orgId), inArray(schema.agents.id, ids), isNull(schema.agents.archivedAt)))
    : [];
  const rowById = new Map(rows.map((r) => [r.id, r]));
  // In the order asked: the first one asked takes a sign-in made for one agent.
  const targets = ids.flatMap((id) => rowById.get(id) ?? []);
  const machine = setup.machineId ? await getMachine(deps.db, orgId, setup.machineId) : null;
  const theirs = machine ? await listMachineAccounts(deps, orgId, machine.id, userId) : [];
  const account = setup.account ? theirs.find((a) => a.id === setup.account) : undefined;
  // The computer's own sign-in is its pairer's plan: who else may pick it says whose it is.
  const pairer = machine?.pairedByUserId && machine.pairedByUserId !== userId ? machine.pairedByUserId : null;
  // What the agents that keep their own accounts think with now, the computers the others work on, and org credentials
  // when applying an API model (needed for cross-provider credential clearing and custom endpoint qualification).
  const ownIds = targets.map((t) => t.brainAccountId).filter((id): id is string => id !== null);
  const needsCreds = setup.brain === "model" && !input.preview;
  const [pairedRows, owns, computers, credRows, setupModelInfo] = await Promise.all([
    pairer
      ? deps.db.select({ name: schema.users.name }).from(schema.users).where(eq(schema.users.id, pairer))
      : Promise.resolve([]),
    ownIds.length
      ? deps.db
          .select({
            id: schema.machineAccounts.id,
            label: schema.machineAccounts.label,
            provider: schema.machineAccounts.provider,
          })
          .from(schema.machineAccounts)
          .where(and(eq(schema.machineAccounts.orgId, orgId), inArray(schema.machineAccounts.id, ownIds)))
      : Promise.resolve([]),
    deps.db
      .select({ id: schema.machines.id, name: schema.machines.name })
      .from(schema.machines)
      .where(and(eq(schema.machines.orgId, orgId), isNull(schema.machines.deletedAt))),
    needsCreds
      ? deps.db
          .select({
            id: schema.providerCredentials.id,
            provider: schema.providerCredentials.provider,
            options: schema.providerCredentials.options,
          })
          .from(schema.providerCredentials)
          .where(and(eq(schema.providerCredentials.orgId, orgId), isNull(schema.providerCredentials.revokedAt)))
      : Promise.resolve([]),
    needsCreds && setup.model && !isAutoModel(setup.model)
      ? modelInfoFor(deps.db, setup.model, orgId)
      : Promise.resolve(undefined),
  ]);
  const [paired] = pairedRows;
  const ownById = new Map(owns.map((o) => [o.id, o]));
  const computerName = new Map(computers.map((c) => [c.id, c.name]));
  const credById = new Map(credRows.map((c) => [c.id, c]));

  type PlannedTarget = {
    t: Agent;
    p: Plan;
    ai: Omit<SetupResult, "agentId">;
    from: CommandApproval;
    autonomy: CommandApproval | null;
    takesSingleAccount: boolean;
  };

  // Track single-agent (`shared = false`) account claims in requested order (used for both preview and apply).
  let claimedSingle: { id: string; name: string } | null = null;
  const planned: PlannedTarget[] = [];

  for (const t of targets) {
    const effectiveAccount =
      account && !account.shared && claimedSingle && claimedSingle.id !== t.id
        ? { ...account, usedByIds: [claimedSingle.id], usedBy: [claimedSingle.name] }
        : account;
    const p = planFor(t, {
      setup,
      admin: admin(t),
      userId,
      machine,
      account: effectiveAccount,
      ownById,
      computerName,
      sourcePlan: account?.provider ?? null,
      pairerName: paired?.name ?? null,
    });
    const ai: Omit<SetupResult, "agentId"> =
      p.status === "skipped"
        ? p
        : { status: p.status, ...(p.status === "applied" && p.keeps ? { keeps: p.keeps } : {}) };
    const from = agentMissionApproval(t);
    const mayManage = admin(t) || t.ownerUserId === userId;
    const autonomy = mayManage && setup.autonomy && setup.autonomy !== from ? setup.autonomy : null;
    const takesSingleAccount =
      Boolean(account && !account.shared) &&
      ((p.status === "applied" && !p.keeps) ||
        (p.status === "same" && !p.ownAccount && t.brainAccountId === account?.id));
    if (takesSingleAccount && !claimedSingle) {
      claimedSingle = { id: t.id, name: t.name };
    }
    planned.push({ t, p, ai, from, autonomy, takesSingleAccount });
  }

  // Preview mode: purely in memory — zero writes, zero row locks, zero savepoints, zero rollbacks.
  if (input.preview) {
    const previewResults = new Map<string, SetupResult>();
    for (const { t, ai, from, autonomy } of planned) {
      previewResults.set(t.id, {
        agentId: t.id,
        ...ai,
        ...(autonomy ? { autonomy: { from, to: autonomy } } : {}),
      });
    }
    return ids.flatMap((id) => previewResults.get(id) ?? []);
  }

  // Nothing to write for any target: skip opening a transaction.
  if (!planned.some((item) => item.p.status === "applied" || item.autonomy)) {
    const noopResults = new Map<string, SetupResult>();
    for (const { t, ai } of planned) noopResults.set(t.id, { agentId: t.id, ...ai });
    return ids.flatMap((id) => noopResults.get(id) ?? []);
  }

  type BulkSetupRow = {
    id: string;
    model: string;
    credential_id: string | null;
    brain: string;
    brain_model: string | null;
    brain_account_id: string | null;
    brain_account_lent_by: string | null;
    brain_effort: string | null;
    brain_speed: string;
    context_tokens: number | null;
    lab_from: schema.LabFrom | null;
    lab_optout: boolean;
    cli_session: boolean;
    brain_extra_usage: boolean;
    mission_command_approval: string | null;
  };

  const results = new Map<string, SetupResult>();
  const applied: string[] = [];
  const droppedNotifyIds: string[] = [];
  const wakeBrainIds: string[] = [];
  const wakeParkedIds: string[] = [];
  const pickedPlanModel = typeof setup.model === "string" ? planModelById(setup.model) : undefined;

  await deps.db.transaction(async (tx) => {
    // Under row lock on an unshared account, verify no concurrent writer claimed it before this transaction.
    let singleAccountConflict: { agentId: string; agentName: string } | null = null;
    let shouldClearRightHandSingleAccount = false;
    if (claimedSingle && setup.account && account && !account.shared) {
      const [locked] = await tx
        .select({ shared: schema.machineAccounts.shared })
        .from(schema.machineAccounts)
        .where(and(eq(schema.machineAccounts.orgId, orgId), eq(schema.machineAccounts.id, setup.account)))
        .for("update");
      if (locked && !locked.shared) {
        const [other] = await tx
          .select({ id: schema.agents.id, name: schema.agents.name })
          .from(schema.agents)
          .where(
            and(
              eq(schema.agents.orgId, orgId),
              eq(schema.agents.brainAccountId, setup.account),
              ne(schema.agents.id, claimedSingle.id),
              isNull(schema.agents.archivedAt),
            ),
          );
        if (other) {
          singleAccountConflict = { agentId: other.id, agentName: other.name };
        } else {
          shouldClearRightHandSingleAccount = true;
        }
      }
    }

    const bulkRows: BulkSetupRow[] = [];
    const auditEntries: Omit<AuditEntry, "orgId">[] = [];
    const compactionResetIds: string[] = [];
    let clearPickedAccount = false;
    let wholeRow: Agent | undefined;

    for (const item of planned) {
      const { t, p, ai, from, autonomy } = item;
      if (p.status !== "applied" && !autonomy) {
        results.set(t.id, { agentId: t.id, ...ai });
        continue;
      }

      if (singleAccountConflict && item.takesSingleAccount && p.status === "applied" && !p.keeps) {
        results.set(t.id, {
          agentId: t.id,
          status: "skipped",
          reason: "account_single",
          params: { agent: singleAccountConflict.agentName },
        });
        continue;
      }

      // Rare right-hand agent (at most 1 per workspace): delegate to preserve `planOpened` and right-hand rules.
      if (isRightHand(t)) {
        let opensPlan = false;
        try {
          await tx.transaction(async (sp) => {
            if (p.status === "applied") {
              if (p.patch) await updateAgent(sp, userId, orgId, t.id, p.patch, { remember: false });
              let opened = false;
              await setAgentBrain({ db: sp }, userId, orgId, t.id, p.brain, {
                remember: false,
                audit: { via: "setup" },
                onPlanOpened: () => {
                  opened = true;
                },
              });
              if (opened) {
                const [after] = await sp
                  .select({ machineId: schema.agents.machineId, account: schema.agents.brainAccountId })
                  .from(schema.agents)
                  .where(and(eq(schema.agents.orgId, orgId), eq(schema.agents.id, t.id)));
                opensPlan =
                  !!after?.machineId &&
                  (await planThinksFor(sp, t, after.machineId, after.account ? { id: after.account } : undefined));
              }
            }
            if (autonomy) {
              await setAgentMissionApproval({ db: sp }, userId, orgId, t.id, autonomy, { audit: { via: "setup" } });
            }
          });
          applied.push(t.id);
          results.set(t.id, {
            agentId: t.id,
            ...ai,
            ...(autonomy ? { autonomy: { from, to: autonomy } } : {}),
            ...(opensPlan ? { opensPlan: true as const } : {}),
          });
        } catch (error) {
          results.set(t.id, { agentId: t.id, status: "skipped", ...refusal(error) });
        }
        continue;
      }

      // Normal agent: compute exact next row + audit rows in memory for single bulk UPDATE + recordAuditBatch.
      let nextModel = t.model;
      let nextCredId = t.credentialId;
      let nextBrain = t.brain;
      let nextBrainModel = t.brainModel;
      let nextAccount = t.brainAccountId;
      let nextLentBy = t.brainAccountLentBy ?? null;
      let nextEffort = t.brainEffort;
      let nextSpeed = t.brainSpeed;
      let nextContextTokens = t.contextTokens;
      let nextLabFrom = t.labFrom;
      let nextLabOptout = t.labOptout;
      let nextCliSession = t.cliSession;
      let nextBrainExtraUsage = t.brainExtraUsage;
      let nextAutonomy = t.missionCommandApproval;

      if (p.status === "applied") {
        if (setup.brain === "model") {
          // Apply API patch (`updateAgent` parity: endpoint model qualification & cross-provider credential clear).
          if (p.patch) {
            let patchModel = p.patch.model;
            let patchCredId = p.patch.credentialId;
            if (patchCredId === undefined && patchModel && !isAutoModel(patchModel) && !parseCustomModel(patchModel)) {
              if (t.credentialId) {
                const key = credById.get(t.credentialId);
                if (key && setupModelInfo && key.provider !== setupModelInfo.provider) {
                  patchCredId = null;
                }
              }
            }
            if (patchCredId !== undefined || isAutoModel(patchModel)) {
              const targetModel = patchModel ?? t.model;
              const targetCred = patchCredId === undefined ? t.credentialId : patchCredId;
              if (targetModel && targetCred && !parseCustomModel(targetModel)) {
                const cred = credById.get(targetCred);
                if (cred?.provider === "custom") {
                  const models = cred.options?.endpoint?.models ?? [];
                  if (isAutoModel(targetModel)) {
                    const picked = endpointModelId(cred.id, models);
                    if (picked) patchModel = picked;
                  } else if (models.some((m) => m.id === targetModel)) {
                    patchModel = customModelId(cred.id, targetModel);
                  }
                }
              }
            }
            const resolvedModel = patchModel !== undefined ? patchModel : t.model;
            const resolvedCred = patchCredId !== undefined ? patchCredId : t.credentialId;
            if (!sameAgentValue(t.model, resolvedModel) || !sameAgentValue(t.credentialId, resolvedCred)) {
              nextModel = resolvedModel;
              nextCredId = resolvedCred;
              const apiShown = {
                ...(patchModel !== undefined ? { model: patchModel } : {}),
                ...(patchCredId !== undefined ? { credentialId: patchCredId } : {}),
              };
              const changedKeys = Object.keys(apiShown);
              if (changedKeys.length > 0) {
                auditEntries.push({
                  ...actingFor(userId),
                  action: "agent.updated",
                  target: { type: "agent", id: t.id },
                  details: { name: t.name, changed: changedKeys, ...apiShown },
                });
              }
              wakeParkedIds.push(t.id);
            }
          }
          // Apply brain = "model" (`setAgentBrain` parity).
          const fromBrain = brainOf(t.brain);
          const brainChanged = fromBrain !== "model";
          const carried = isAutoModel(t.brainModel) ? AUTO_MODEL : null;
          const modelAfter = carried;
          const accountAfter = null;
          const accountChanged = accountAfter !== t.brainAccountId;
          const lentByAfter = !accountChanged ? (t.brainAccountLentBy ?? null) : null;
          const ownerSwitch = accountChanged && t.brainAccountLentBy != null;
          const contextAfter = setup.contextTokens ?? null;
          const thinks =
            brainChanged ||
            modelAfter !== t.brainModel ||
            accountAfter !== t.brainAccountId ||
            contextAfter !== t.contextTokens;
          if (thinks) {
            nextBrain = "model";
            nextBrainModel = modelAfter;
            nextAccount = accountAfter;
            nextLentBy = lentByAfter;
            nextContextTokens = contextAfter;
            if (t.labFrom) {
              nextLabFrom = null;
              nextLabOptout = true;
              nextCliSession = t.labFrom.cliSession;
            }
            if (ownerSwitch) nextBrainExtraUsage = false;
            if (contextAfter !== t.contextTokens) compactionResetIds.push(t.id);
            if (brainChanged || modelAfter !== t.brainModel || accountAfter !== t.brainAccountId) {
              droppedNotifyIds.push(t.id);
              wakeBrainIds.push(t.id);
              wakeParkedIds.push(t.id);
            }
            auditEntries.push({
              ...actingFor(userId),
              action: "agent.brain",
              target: { type: "agent", id: t.id },
              details: {
                from: {
                  brain: fromBrain,
                  model: t.brainModel,
                  account: t.brainAccountId,
                  effort: t.brainEffort,
                  speed: t.brainSpeed,
                  contextTokens: t.contextTokens,
                  autoCompact: t.autoCompact !== false,
                  accountPinned: t.brainAccountPinned,
                },
                to: {
                  brain: "model",
                  model: modelAfter,
                  account: accountAfter,
                  effort: t.brainEffort,
                  speed: t.brainSpeed,
                  contextTokens: contextAfter,
                  autoCompact: t.autoCompact !== false,
                  accountPinned: t.brainAccountPinned,
                },
                via: "setup",
              },
            });
          }
        } else {
          // Computer brain (`setAgentBrain` parity).
          const fromBrain = brainOf(t.brain);
          const keeps = Boolean(p.keeps);
          const targetBrain: BrainKind = keeps ? fromBrain : setup.brain;
          const brainChanged = targetBrain !== fromBrain;
          const modelAfter = (p.brain.model ?? null) as string | null;
          const accountAfter = keeps ? t.brainAccountId : (setup.account ?? null);
          const accountChanged = accountAfter !== t.brainAccountId;
          const lent = Boolean(!keeps && account && account.ownerId !== t.ownerUserId);
          const lentByAfter = !accountChanged ? (t.brainAccountLentBy ?? null) : lent ? userId : null;
          const lentNow = accountChanged && lentByAfter !== null;
          const ownerSwitch = accountChanged && (lentByAfter !== null || t.brainAccountLentBy != null);
          const effortAfter = (p.brain.effort ?? null) as BrainEffortSetting | null;
          const speedAfter = (p.brain.speed as BrainSpeed | undefined) ?? t.brainSpeed;
          const contextAfter = (p.brain.contextTokens ?? null) as number | null;
          if (accountAfter && pickedPlanModel && accountAfter === setup.account) clearPickedAccount = true;
          const thinks =
            brainChanged ||
            modelAfter !== t.brainModel ||
            accountAfter !== t.brainAccountId ||
            effortAfter !== t.brainEffort ||
            speedAfter !== t.brainSpeed ||
            contextAfter !== t.contextTokens;
          if (thinks) {
            nextBrain = targetBrain;
            nextBrainModel = modelAfter;
            nextAccount = accountAfter;
            nextLentBy = lentByAfter;
            nextEffort = effortAfter;
            nextSpeed = speedAfter;
            nextContextTokens = contextAfter;
            if (
              t.labFrom &&
              (targetBrain !== "opencode" || accountAfter !== t.brainAccountId || modelAfter !== t.brainModel)
            ) {
              nextLabFrom = null;
              nextLabOptout = true;
              nextCliSession = t.labFrom.cliSession;
            }
            if (ownerSwitch) nextBrainExtraUsage = false;
            if (contextAfter !== t.contextTokens) compactionResetIds.push(t.id);
            if (brainChanged || modelAfter !== t.brainModel || accountAfter !== t.brainAccountId) {
              droppedNotifyIds.push(t.id);
              wakeBrainIds.push(t.id);
              wakeParkedIds.push(t.id);
            }
            auditEntries.push({
              ...actingFor(userId),
              action: "agent.brain",
              target: { type: "agent", id: t.id },
              details: {
                from: {
                  brain: fromBrain,
                  model: t.brainModel,
                  account: t.brainAccountId,
                  effort: t.brainEffort,
                  speed: t.brainSpeed,
                  contextTokens: t.contextTokens,
                  autoCompact: t.autoCompact !== false,
                  accountPinned: t.brainAccountPinned,
                },
                to: {
                  brain: targetBrain,
                  model: modelAfter,
                  account: accountAfter,
                  effort: effortAfter,
                  speed: speedAfter,
                  contextTokens: contextAfter,
                  autoCompact: t.autoCompact !== false,
                  accountPinned: t.brainAccountPinned,
                },
                via: "setup",
              },
            });
            if (lentNow && accountAfter) {
              auditEntries.push({
                ...actingFor(userId),
                action: "account.lent",
                target: { type: "machine_account", id: accountAfter },
                details: { agentId: t.id, owner: account?.ownerId ?? null },
              });
            }
          }
        }
      }

      if (autonomy) {
        nextAutonomy = autonomy;
        auditEntries.push({
          ...actingFor(userId),
          action: "agent.mission_command_approval",
          target: { type: "agent", id: t.id },
          details: { from, to: autonomy, via: "setup" },
        });
      }

      bulkRows.push({
        id: t.id,
        model: nextModel,
        credential_id: nextCredId,
        brain: nextBrain,
        brain_model: nextBrainModel,
        brain_account_id: nextAccount,
        brain_account_lent_by: nextLentBy,
        brain_effort: nextEffort,
        brain_speed: nextSpeed,
        context_tokens: nextContextTokens,
        lab_from: nextLabFrom,
        lab_optout: nextLabOptout,
        cli_session: nextCliSession,
        brain_extra_usage: nextBrainExtraUsage,
        mission_command_approval: nextAutonomy,
      });
      applied.push(t.id);
      results.set(t.id, {
        agentId: t.id,
        ...ai,
        ...(autonomy ? { autonomy: { from, to: autonomy } } : {}),
      });
      // Not one that kept its own account (even one that already thought so), nor one that took only the Autonomia.
      if (p.status === "applied" ? !p.keeps : p.status === "same" && !p.ownAccount) {
        wholeRow ??= {
          ...t,
          model: nextModel,
          credentialId: nextCredId,
          brain: nextBrain,
          brainModel: nextBrainModel,
          brainAccountId: nextAccount,
          brainAccountLentBy: nextLentBy,
          brainEffort: nextEffort,
          brainSpeed: nextSpeed,
          contextTokens: nextContextTokens,
          labFrom: nextLabFrom,
          labOptout: nextLabOptout,
          cliSession: nextCliSession,
          brainExtraUsage: nextBrainExtraUsage,
          missionCommandApproval: nextAutonomy,
        };
      }
    }

    const now = new Date();
    if (shouldClearRightHandSingleAccount && setup.account) {
      await tx
        .delete(schema.rightHandBrains)
        .where(and(eq(schema.rightHandBrains.orgId, orgId), eq(schema.rightHandBrains.brainAccountId, setup.account)));
    }
    if (clearPickedAccount && setup.account && pickedPlanModel) {
      const { machineAccounts } = schema;
      await tx
        .update(machineAccounts)
        .set({ usage: sql`${machineAccounts.usage} #- ${`{models,${pickedPlanModel.id}}`}::text[]` })
        .where(
          and(
            eq(machineAccounts.orgId, orgId),
            eq(machineAccounts.id, setup.account),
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
          brain_effort = v.brain_effort,
          brain_speed = v.brain_speed,
          context_tokens = v.context_tokens,
          lab_from = v.lab_from,
          lab_optout = v.lab_optout,
          cli_session = v.cli_session,
          brain_extra_usage = v.brain_extra_usage,
          mission_command_approval = v.mission_command_approval,
          updated_at = ${now}
        from jsonb_to_recordset(${JSON.stringify(bulkRows)}::jsonb) as v(
          id uuid,
          model text,
          credential_id uuid,
          brain text,
          brain_model text,
          brain_account_id uuid,
          brain_account_lent_by text,
          brain_effort text,
          brain_speed text,
          context_tokens int,
          lab_from jsonb,
          lab_optout boolean,
          cli_session boolean,
          brain_extra_usage boolean,
          mission_command_approval text
        )
        where a.id = v.id and a.org_id = ${orgId}::uuid`);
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
    if (wholeRow) {
      await rememberAgentSetup(tx, membership, setupOfAgent(wholeRow));
    }
  });

  // The rows changed in the transaction: what was read meanwhile goes too.
  for (const id of applied) caches.agents.delete(`${orgId}:${id}`);
  if (applied.length) caches.agents.delete(`${orgId}:team`);
  if (droppedNotifyIds.length > 0) {
    await resolveNotifications(deps, orgId, {
      groupKeyPrefixes: droppedNotifyIds.map((id) => planModelDroppedGroup(id)),
      kind: "plan_model_dropped",
    });
  }
  if (wakeBrainIds.length > 0) await wakeAgentsBrainWaits(deps, orgId, wakeBrainIds);
  if (wakeParkedIds.length > 0) await wakeParkedOnAiChange(deps.db, orgId, wakeParkedIds);
  return ids.flatMap((id) => results.get(id) ?? []);
}

/** What the setup does to one agent, from what is known before any change; `setAgentBrain` decides again. */
function planFor(
  t: Agent,
  c: {
    setup: Setup;
    admin: boolean;
    userId: string;
    machine: Awaited<ReturnType<typeof getMachine>>;
    account: MachineAccountView | undefined;
    ownById: Map<string, { label: string; provider: string | null }>;
    computerName: Map<string, string>;
    sourcePlan: string | null;
    /** Whoever connected the setup's computer, when not the caller. */
    pairerName: string | null;
  },
): Plan {
  const { setup, admin, userId } = c;
  if (!admin && t.ownerUserId !== userId) return skip("not_allowed");
  if (setup.brain === "model") {
    const patch: Partial<AgentInput> = {
      ...(t.model !== setup.model && setup.model ? { model: setup.model } : {}),
      ...("key" in setup && (t.credentialId ?? null) !== (setup.key ?? null)
        ? { credentialId: setup.key ?? null }
        : {}),
    };
    const changes = Object.keys(patch).length > 0;
    if (brainOf(t.brain) === "model" && !changes && t.contextTokens === setup.contextTokens) return { status: "same" };
    if (changes && !admin) return skip("admins_only");
    return {
      status: "applied",
      brain: { brain: "model", contextTokens: setup.contextTokens ?? null },
      ...(changes ? { patch } : {}),
    };
  }
  const kind = setup.brain;
  const how = {
    model: setup.model,
    effort: setup.effort ?? null,
    ...(setup.speed ? { speed: setup.speed } : {}),
    contextTokens: setup.contextTokens ?? null,
  };
  const thinksSo = (account: string | null) =>
    brainOf(t.brain) === kind &&
    t.brainAccountId === account &&
    sameModel(kind, t.brainModel, how.model) &&
    t.brainEffort === how.effort &&
    (how.speed === undefined || t.brainSpeed === how.speed) &&
    t.contextTokens === how.contextTokens;
  const takes = takesAccount(t, c);
  if (takes === true) {
    if (thinksSo(setup.account ?? null)) return { status: "same" };
    return {
      status: "applied",
      brain: {
        brain: kind,
        account: setup.account ?? null,
        ...how,
        ...(setup.onlyOwner !== undefined ? { onlyOwner: setup.onlyOwner } : {}),
      },
    };
  }
  // Already on this brain here with an account of its own (another person's plan, its own one-agent sign-in): it keeps
  // that and takes the rest. On another computer, or with a setup that can't think there, it takes nothing.
  const accountOnly =
    takes.status === "skipped" && (takes.reason === "account_owner" || takes.reason === "account_single");
  if (accountOnly && brainOf(t.brain) === kind) {
    const own = t.brainAccountId ? c.ownById.get(t.brainAccountId) : undefined;
    const ownPlan = kind === "claude_code" ? planOf(own?.provider) : undefined;
    if (!modelFits(kind, how.model, ownPlan)) {
      return skip("model_missing", {
        plan: ownPlan?.label ?? defaultAccountLabel(kind),
        model: brainModelLabel(kind, how.model, c.sourcePlan) ?? "",
      });
    }
    if (thinksSo(t.brainAccountId)) return { status: "same", ownAccount: true };
    return { status: "applied", brain: how, keeps: { account: own?.label ?? null } };
  }
  return takes;
}

/** Whether the setup's account (or its computer's own sign-in) can think for the agent, else why not. */
function takesAccount(
  t: Agent,
  c: Pick<Parameters<typeof planFor>[1], "setup" | "machine" | "account" | "computerName" | "pairerName">,
): true | Plan {
  const { setup, machine } = c;
  if (!machine || !brainOptions(machine).some((o) => o.kind === setup.brain && o.available)) return skip("failed");
  if (t.machineId !== machine.id) {
    const where = t.machineId ? c.computerName.get(t.machineId) : undefined;
    return skip("other_computer", where ? { computer: where } : undefined);
  }
  if (setup.account) {
    const a = c.account;
    if (!a || a.kind !== setup.brain) return skip("failed");
    // A plan thinks for its owner's agents, and for anyone's while it serves the whole workspace (ADR 0059 §3, amended
    // 2026-11-12), as `setAgentBrain` decides: "Só eu" keeps it to its owner's.
    if (!accountServes({ createdBy: a.ownerId, serves: a.serves }, t.ownerUserId))
      return skip("account_owner", a.ownerName ? { owner: a.ownerName } : undefined);
    const other = a.shared ? -1 : a.usedByIds.findIndex((id) => id !== t.id);
    if (other >= 0) return skip("account_single", { agent: a.usedBy[other] ?? "" });
    return true;
  }
  // The computer's own sign-in thinks only for the agents of whoever connected it; on one nobody did, for none.
  if (!machine.pairedByUserId) return skip("failed");
  if (!ownSignInServes(machine, t.ownerUserId))
    return skip("account_owner", c.pairerName ? { owner: c.pairerName } : undefined);
  return true;
}

/** "Criar agente": the setup new agents start with, as it stands now; null when there is none to start with. */
export interface NewAgentSetup {
  brain: BrainKind;
  model: string | null;
  /** The API brain's key, still the workspace's; null: the workspace's default. */
  key: string | null;
  contextTokens: ContextLimit | null;
  /** A computer brain: where it thinks. */
  computer?: { machineId: string; name: string };
  /** Its account there; null: that computer's own sign-in. */
  account?: {
    id: string;
    label: string;
    provider: string | null;
    /** The caller's own. */
    mine: boolean;
    /** It serves the whole workspace ("Todos usam", ADR 0059 §3): it thinks for anyone's agent, not only its owner's. */
    servesEveryone: boolean;
    /** It can think for one more agent: made for all of its owner's agents there, or thinking for none. */
    free: boolean;
  } | null;
  /** The computer's own sign-in thinks for the caller's agents there (they connected it). */
  ownSignIn?: boolean;
  effort?: BrainEffortSetting | null;
  /** Its Autonomia; null: the default. Set at creation only by an admin or the new agent's owner (`createAgent`). */
  autonomy: CommandApproval | null;
}

/** `GET …/agent-setup` (whoever creates agents): what a new agent starts thinking with. */
export async function getNewAgentSetup(
  deps: { db: Database },
  userId: string,
  orgId: string,
): Promise<NewAgentSetup | null> {
  await requirePermission(deps.db, userId, orgId, "create_agents");
  const [row] = await deps.db
    .select({ setup: schema.organizationSettings.agentSetup })
    .from(schema.organizationSettings)
    .where(eq(schema.organizationSettings.orgId, orgId));
  const s = row?.setup;
  if (!s || !isBrainKind(s.brain)) return null;
  const contextTokens = isContextLimit(s.contextTokens) ? s.contextTokens : null;
  const autonomy = isCommandApproval(s.autonomy) && s.autonomy !== DEFAULT_MISSION_COMMAND_APPROVAL ? s.autonomy : null;
  if (s.brain === "model") {
    const [key] = s.key
      ? await deps.db
          .select({ id: schema.providerCredentials.id })
          .from(schema.providerCredentials)
          .where(
            and(
              eq(schema.providerCredentials.orgId, orgId),
              eq(schema.providerCredentials.id, s.key),
              isNull(schema.providerCredentials.revokedAt),
            ),
          )
      : [];
    return { brain: "model", model: s.model, key: key?.id ?? null, contextTokens, autonomy };
  }
  const machine = s.machineId ? await getMachine(deps.db, orgId, s.machineId) : null;
  if (!machine || !brainOptions(machine).some((o) => o.kind === s.brain && o.available)) return null;
  const listed = s.account
    ? (await listMachineAccounts(deps, orgId, machine.id, userId)).find((a) => a.id === s.account)
    : undefined;
  if (s.account && (!listed || listed.kind !== s.brain)) return null;
  return {
    brain: s.brain,
    model: s.model,
    key: null,
    contextTokens,
    computer: { machineId: machine.id, name: machine.name },
    account: listed
      ? {
          id: listed.id,
          label: listed.label,
          provider: listed.provider,
          mine: listed.mine,
          servesEveryone: listed.serves === "everyone",
          free: listed.shared || listed.usedByIds.length === 0,
        }
      : null,
    ownSignIn: machine.pairedByUserId === userId,
    effort: isBrainEffortSetting(s.effort) ? s.effort : null,
    autonomy,
  };
}
