import type { PlanUsage, PubSub } from "@dougbot/adapters";
import { and, type Database, eq, inArray, isNull, or, rowsOf, schema, sql } from "@dougbot/db";
import { OPENCODE_DEFAULT_MODEL } from "@dougbot/providers/plans";
import { ownPoolModel, planState } from "@dougbot/ui/plan-state";
import { accountRoleOf, policyViolation, usedPercentOf } from "./account-policy";
import { recordAudit } from "./audit";
import { actingFor } from "./audit-chain";
import {
  accountFailureKey,
  chainStandIn,
  forgetPlanLimit,
  handsOver,
  limitKey,
  notePlanLimit,
  planLimitOf,
  providerFailureHeld,
  STAND_IN_AT,
  STAND_IN_MODELS,
  standInAccount,
  storedPlanLimit,
  UNKNOWN_LIMIT_MS,
} from "./brains/select";
import type { BrainAccount, BrainKind } from "./brains/types";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishUserEvent } from "./events";
import { freeTierLimit } from "./free-model-rotation";
import { publishAccountsChanged } from "./machine-accounts";
import { notify, resolveNotifications } from "./notifications";
import { can, getMembership } from "./organizations";
import { membersWhoMaySql } from "./permissions";
import { usageWaitKey, wakePlanWaits } from "./usage-pause";

/*
 * "Sua IA chegou ao limite" (ADR doug-0003, addendum 2026-11-27): when an AI account reaches its plan's limit and
 * agents stop on it with nothing to stand in, its owner (and, for an account that serves everyone, the workspace's
 * administrators) sees an alert at the top of the work area until it resets, with the two ways out: another AI for
 * those agents, or a backup account (one click when they already have one that could be). One notice per episode.
 */

const { aiLimitAlerts, agents, machineAccounts, machines } = schema;

export interface AiLimitDeps {
  db: Database;
  pubsub?: PubSub | undefined;
}

/** The user event the apps refetch the alerts on. */
export const AI_LIMIT_EVENT = "ai.limit";

/** A new episode of the same account within this long after the last one's notice is heard again only on screen. */
export const AI_LIMIT_NOTICE_EVERY_MS = 60 * 60_000;

/** An account that could be the backup, in one click ("Usar … como backup"). */
export interface AiLimitBackup {
  accountId: string;
  label: string;
  plan: string | null;
  kind: string;
  provider: string | null;
}

/** One alert, as the apps show it. */
export interface AiLimitAlert {
  /** The episode: dismissing it hides this one only. */
  id: string;
  accountId: string;
  machineId: string;
  kind: string;
  provider: string | null;
  label: string;
  plan: string | null;
  /** Its email, to its owner only: the alert names which account (ADR doug-0003, addendum 2026-11-28). */
  email: string | null;
  /** When it resets; null: the plan didn't say. */
  until: string | null;
  since: string;
  /** The viewer's own account (only then the backup is theirs to set). */
  mine: boolean;
  agents: { id: string; name: string }[];
  /** With `mine`: another account of theirs on that computer with room, not in their order yet. */
  backup: AiLimitBackup | null;
}

type Episode = typeof aiLimitAlerts.$inferSelect;

/** Whether an open episode still holds now: before its reset, or seen lately when the reset isn't known. */
export function episodeHolds(e: Pick<Episode, "until" | "seenAt" | "endedAt">, now = Date.now()) {
  if (e.endedAt) return false;
  if (e.until) return e.until.getTime() > now;
  return now - e.seenAt.getTime() < UNKNOWN_LIMIT_MS;
}

async function accountRow(db: Database, orgId: string, accountId: string) {
  const [row] = await db
    .select({
      id: machineAccounts.id,
      machineId: machineAccounts.machineId,
      kind: machineAccounts.kind,
      label: machineAccounts.label,
      plan: machineAccounts.plan,
      email: machineAccounts.email,
      provider: machineAccounts.provider,
      status: machineAccounts.status,
      usage: machineAccounts.usage,
      createdBy: machineAccounts.createdBy,
      serves: machineAccounts.serves,
      useOrder: machineAccounts.useOrder,
    })
    .from(machineAccounts)
    .where(and(eq(machineAccounts.orgId, orgId), eq(machineAccounts.id, accountId)));
  return row;
}
type AccountRow = NonNullable<Awaited<ReturnType<typeof accountRow>>>;

/** Who sees an account's alert: its owner, and the administrators when it serves everyone. */
async function viewersOf(db: Database, orgId: string, account: Pick<AccountRow, "createdBy" | "serves">) {
  const out = new Set<string>();
  if (account.createdBy) out.add(account.createdBy);
  if (account.serves === "everyone") {
    const rows = rowsOf<{ user_id: string }>(await db.execute(membersWhoMaySql(sql`${orgId}::uuid`, "administrator")));
    for (const r of rows) out.add(r.user_id);
  }
  return [...out];
}

async function tell(deps: AiLimitDeps, orgId: string, account: AccountRow) {
  if (!deps.pubsub) return;
  for (const userId of await viewersOf(deps.db, orgId, account))
    await publishUserEvent(deps.pubsub, orgId, userId, { type: AI_LIMIT_EVENT, accountId: account.id });
}

/**
 * The agents an account stops: the ones set on it (its brain, its computer), and those whose runs waited on it. One set
 * on a model of its own group's pool (Antigravity's Claude and GPT, `ownPoolModel`) isn't held by the account's
 * Gemini limit, unless its runs waited on it.
 */
async function stoppedAgents(db: Database, orgId: string, account: AccountRow, extra: readonly string[]) {
  const rows = await db
    .select({ id: agents.id, name: agents.name, model: agents.brainModel })
    .from(agents)
    .where(
      and(
        eq(agents.orgId, orgId),
        isNull(agents.deletedAt),
        or(
          and(
            eq(agents.brainAccountId, account.id),
            eq(agents.machineId, account.machineId),
            eq(agents.brain, account.kind),
          ),
          extra.length ? inArray(agents.id, [...extra]) : sql`false`,
        ),
      ),
    )
    .orderBy(agents.name);
  return rows
    .filter((r) => extra.includes(r.id) || !ownPoolModel(account.kind, r.model))
    .map(({ id, name }) => ({ id, name }));
}

/**
 * Whether another account already thinks in its place (the stand-in rules a run follows, `chainStandIn`). The episode
 * is the limit those rules read, on this process too (a refusal seen on another replica, a reading): it goes in their
 * cache as it was seen. Never an OpenCode key's: its free models' limit is theirs (`freeTierLimit`), and noting it as
 * the account's held "Automático" and the models with room for as long as the alert was on a screen.
 */
async function covered(db: Database, orgId: string, account: AccountRow, episode: Episode, now: number) {
  const zen = account.provider === "zen";
  if (!zen)
    notePlanLimit(
      account.machineId,
      account.kind as BrainKind,
      episode.until?.toISOString(),
      episode.seenAt.getTime(),
      account.id,
    );
  const free = zen && freeTierLimit(account.machineId, account.id, OPENCODE_DEFAULT_MODEL, now, account.usage);
  const model = free ? OPENCODE_DEFAULT_MODEL : undefined;
  const own: BrainAccount = {
    id: account.id,
    label: account.label,
    status: "active",
    ...(account.provider ? { provider: account.provider } : {}),
  };
  const kind = account.kind as BrainKind;
  const same = await standInAccount(db, orgId, kind, account.machineId, own, now, model).catch(() => undefined);
  if (same) return true;
  return Boolean(
    await chainStandIn(db, orgId, kind, account.machineId, own, now, undefined, undefined, model).catch(
      () => undefined,
    ),
  );
}

async function openEpisode(db: Database, orgId: string, accountId: string) {
  const [row] = await db
    .select()
    .from(aiLimitAlerts)
    .where(and(eq(aiLimitAlerts.orgId, orgId), eq(aiLimitAlerts.accountId, accountId), isNull(aiLimitAlerts.endedAt)))
    .limit(1);
  return row;
}

/** Notice once per episode, and not again for an account heard within `AI_LIMIT_NOTICE_EVERY_MS`. */
async function noticeOnce(deps: AiLimitDeps, orgId: string, account: AccountRow, episode: Episode, now: number) {
  if (episode.notifiedAt) return;
  const stopped = await stoppedAgents(deps.db, orgId, account, episode.agentIds);
  if (stopped.length === 0 || (await covered(deps.db, orgId, account, episode, now))) return;
  const [recent] = await deps.db
    .select({ id: aiLimitAlerts.id })
    .from(aiLimitAlerts)
    .where(
      and(
        eq(aiLimitAlerts.orgId, orgId),
        eq(aiLimitAlerts.accountId, account.id),
        sql`${aiLimitAlerts.notifiedAt} > ${new Date(now - AI_LIMIT_NOTICE_EVERY_MS)}`,
      ),
    )
    .limit(1);
  // Marked first, only if nobody marked it meanwhile: one notice however many runs hit it at once.
  const [claimed] = await deps.db
    .update(aiLimitAlerts)
    .set({ notifiedAt: new Date(now) })
    .where(and(eq(aiLimitAlerts.id, episode.id), isNull(aiLimitAlerts.notifiedAt)))
    .returning({ id: aiLimitAlerts.id });
  if (!claimed || recent) return;
  await notify(deps, {
    orgId,
    userIds: await viewersOf(deps.db, orgId, account),
    kind: "ai_limit",
    groupKey: aiLimitGroup(episode.id),
    source: { accountId: account.id, machineId: account.machineId, label: account.label },
    latest: {
      title: account.label,
      ...(account.plan ? { plan: account.plan } : {}),
      names: stopped.slice(0, 10).map((a) => a.name),
      ...(episode.until ? { expiresAt: episode.until.toISOString() } : {}),
    },
  }).catch(() => []);
}

export const aiLimitGroup = (episodeId: string) => `ai_limit:${episodeId}`;

/**
 * An account reached its plan's limit (a turn refused with `plan_limit` and nothing stood in, or a reading at its
 * limit): its episode opens, or the open one is seen again (its reset, the agent that waited). Its people hear it
 * once. Never throws for the caller: the alert must not undo the run's wait.
 */
export async function noteAiLimit(
  deps: AiLimitDeps,
  input: {
    orgId: string;
    accountId: string;
    agentId?: string | null;
    resetsAt?: string | null;
    /**
     * When the plan refused (`planLimitSeenAt`); now when not given. A run that finds the limit already kept and waits
     * again saw nothing new: counting it as seen now held an account with no known reset for as long as anyone asked.
     */
    seenAt?: number;
    now?: number;
  },
) {
  const now = input.now ?? Date.now();
  const account = await accountRow(deps.db, input.orgId, input.accountId);
  if (!account || account.kind === "model" || !account.createdBy) return;
  const reset = input.resetsAt ? Date.parse(input.resetsAt) : Number.NaN;
  const until = Number.isFinite(reset) && reset > now ? new Date(reset) : null;
  const agentId = input.agentId ?? null;
  const seenAt = new Date(Math.min(input.seenAt ?? now, now));
  let episode = await openEpisode(deps.db, input.orgId, account.id);
  if (episode && !episodeHolds(episode, now)) {
    await deps.db
      .update(aiLimitAlerts)
      .set({ endedAt: new Date(now) })
      .where(eq(aiLimitAlerts.id, episode.id));
    episode = undefined;
  }
  if (episode) {
    const ids = agentId && !episode.agentIds.includes(agentId) ? [...episode.agentIds, agentId] : episode.agentIds;
    [episode] = await deps.db
      .update(aiLimitAlerts)
      .set({ seenAt, agentIds: ids, ...(until ? { until } : {}) })
      .where(eq(aiLimitAlerts.id, episode.id))
      .returning();
  } else {
    [episode] = await deps.db
      .insert(aiLimitAlerts)
      .values({
        orgId: input.orgId,
        accountId: account.id,
        machineId: account.machineId,
        kind: account.kind,
        agentIds: agentId ? [agentId] : [],
        startedAt: new Date(now),
        seenAt,
        until,
      })
      .returning();
  }
  if (!episode) return;
  await noticeOnce(deps, input.orgId, account, episode, now);
  await tell(deps, input.orgId, account);
}

/** The account has room again (a turn went through, a newer reading under its limit): its alert goes, its notice is done. */
export async function clearAiLimit(deps: AiLimitDeps, orgId: string, accountId: string, now = Date.now()) {
  const ended = await deps.db
    .update(aiLimitAlerts)
    .set({ endedAt: new Date(now) })
    .where(and(eq(aiLimitAlerts.orgId, orgId), eq(aiLimitAlerts.accountId, accountId), isNull(aiLimitAlerts.endedAt)))
    .returning({ id: aiLimitAlerts.id });
  if (ended.length === 0) return;
  for (const e of ended) await resolveNotifications(deps, orgId, { groupKey: aiLimitGroup(e.id) }).catch(() => 0);
  const account = await accountRow(deps.db, orgId, accountId);
  if (account) await tell(deps, orgId, account);
}

/**
 * A reading of an account's usage came (the runner's report): at its limit it opens an episode; with room, newer than
 * the episode's last sight, it ends it. A reading older than a refusal never ends what the refusal opened.
 */
export async function reviewAiLimitReading(
  deps: AiLimitDeps,
  orgId: string,
  accountId: string,
  usage: PlanUsage | null | undefined,
  now = Date.now(),
) {
  if (!usage) return;
  const limit = storedPlanLimit(usage, now);
  if (limit) {
    const account = await accountRow(deps.db, orgId, accountId);
    if (!account) return;
    // Opened from a reading only with agents set on it: an account nobody thinks with stops nobody.
    const open = await openEpisode(deps.db, orgId, accountId);
    if (!open && (await stoppedAgents(deps.db, orgId, account, [])).length === 0) return;
    await noteAiLimit(deps, {
      orgId,
      accountId,
      ...(limit.until ? { resetsAt: new Date(limit.until).toISOString() } : {}),
      now,
    });
    return;
  }
  const open = await openEpisode(deps.db, orgId, accountId);
  const at = Date.parse(usage.at);
  if (open && Number.isFinite(at) && at > open.seenAt.getTime()) await clearAiLimit(deps, orgId, accountId, now);
}

/** The stored readings of these accounts, each through `reviewAiLimitReading` (after the runner's report is kept). */
export async function reviewAiLimitReadings(deps: AiLimitDeps, orgId: string, accountIds: readonly string[]) {
  const rows = await deps.db
    .select({ id: machineAccounts.id, usage: machineAccounts.usage })
    .from(machineAccounts)
    .where(and(eq(machineAccounts.orgId, orgId), inArray(machineAccounts.id, [...accountIds])));
  for (const r of rows) await reviewAiLimitReading(deps, orgId, r.id, r.usage as PlanUsage | null);
}

interface FullAccountRow extends AccountRow {
  standInEffort: string | null;
  standInModel: string | null;
  shared: boolean;
  accountRole: string;
  policy: schema.MachineAccountPolicy | null;
  createdAt: Date;
}

interface OrgAgentRow {
  id: string;
  name: string;
  model: string | null;
  brainAccountId: string | null;
  machineId: string | null;
  brain: string;
}

/** Detects whether `enableAccountStandIns(true)` is active without executing any SQL query. */
async function isAccountStandInsEnabled(): Promise<boolean> {
  let touched = false;
  const probe = new Proxy(
    {},
    {
      get() {
        touched = true;
        throw new Error("probe");
      },
    },
  ) as unknown as Database;
  await standInAccount(
    probe,
    "00000000-0000-0000-0000-000000000000",
    "claude_code",
    "00000000-0000-0000-0000-000000000000",
    { id: "00000000-0000-0000-0000-000000000000", label: "", status: "active" },
  ).catch(() => undefined);
  return touched;
}

function stoppedAgentsInMemory(orgAgents: readonly OrgAgentRow[], account: AccountRow, extra: readonly string[]) {
  const extraSet = new Set(extra);
  return orgAgents
    .filter((r) => {
      const matched =
        extraSet.has(r.id) ||
        (r.brainAccountId === account.id && r.machineId === account.machineId && r.brain === account.kind);
      return matched && (extraSet.has(r.id) || !ownPoolModel(account.kind, r.model));
    })
    .map(({ id, name }) => ({ id, name }));
}

function backupForInMemory(
  allAccounts: readonly FullAccountRow[],
  machineModes: ReadonlyMap<string, string | null>,
  account: AccountRow,
  now: number,
): AiLimitBackup | null {
  if (!account.createdBy) return null;
  if (machineModes.get(account.machineId) === "system") return null;
  const room = (u: PlanUsage | null) =>
    !u || (planState(u, now).state !== "limited" && planState(u, now).used < STAND_IN_AT);
  const pick = allAccounts.find(
    (r) =>
      r.machineId === account.machineId &&
      r.createdBy === account.createdBy &&
      r.status === "active" &&
      r.id !== account.id &&
      r.useOrder === null &&
      room(r.usage as PlanUsage | null),
  );
  return pick
    ? { accountId: pick.id, label: pick.label, plan: pick.plan, kind: pick.kind, provider: pick.provider }
    : null;
}

async function coveredInMemory(
  allAccounts: readonly FullAccountRow[],
  machineModes: ReadonlyMap<string, string | null>,
  account: FullAccountRow,
  episode: Episode,
  now: number,
  getStandInsEnabled: () => Promise<boolean>,
): Promise<boolean> {
  const zen = account.provider === "zen";
  if (!zen)
    notePlanLimit(
      account.machineId,
      account.kind as BrainKind,
      episode.until?.toISOString(),
      episode.seenAt.getTime(),
      account.id,
    );
  const free = zen && freeTierLimit(account.machineId, account.id, OPENCODE_DEFAULT_MODEL, now, account.usage);
  const model = free ? OPENCODE_DEFAULT_MODEL : undefined;
  const kind = account.kind as BrainKind;
  if (kind === "model" || account.status !== "active" || !account.createdBy) return false;

  const machineId = account.machineId;
  const systemMode = machineModes.get(machineId) === "system";
  const failed = (k: BrainKind, id: string) => Boolean(providerFailureHeld(accountFailureKey(machineId, k, id), now));

  // Mirrors `standInAccount` (`brains/select.ts`).
  const activeSameKind = allAccounts.filter(
    (r) => r.machineId === machineId && r.kind === kind && r.status === "active",
  );
  const mineUsage = account.usage as PlanUsage | null;
  const mineKey = limitKey(machineId, kind, account.id);
  const mineViolates =
    policyViolation(account, { model: model ?? null }, usedPercentOf(mineUsage, now, kind, model)) !== null;
  if (handsOver(mineKey, mineUsage, now, kind, model) || failed(kind, account.id) || mineViolates) {
    const others = activeSameKind.filter(
      (r) =>
        r.id !== account.id &&
        r.createdBy === account.createdBy &&
        r.serves === account.serves &&
        (r.provider ?? null) === (account.provider ?? null) &&
        accountRoleOf(r.accountRole) === "queue" &&
        policyViolation(r, { model: model ?? null }, usedPercentOf(r.usage as PlanUsage | null, now, kind, model)) ===
          null &&
        !failed(kind, r.id),
    );
    const other =
      others.find((r) => !handsOver(limitKey(machineId, kind, r.id), r.usage as PlanUsage | null, now, kind, model)) ??
      (planLimitOf(machineId, kind, account.id, mineUsage, now, model) || failed(kind, account.id) || mineViolates
        ? others.find((r) => !planLimitOf(machineId, kind, r.id, r.usage as PlanUsage | null, now, model))
        : undefined);
    if (other && !(systemMode && !other.shared) && (await getStandInsEnabled())) return true;
  }

  // Mirrors `chainStandIn` (`brains/select.ts`) with no custom chain/exclude/answers.
  const activeOnMachine = allAccounts
    .filter((r) => r.machineId === machineId && r.status === "active")
    .sort(
      (a, b) =>
        (a.useOrder ?? Number.POSITIVE_INFINITY) - (b.useOrder ?? Number.POSITIVE_INFINITY) ||
        a.createdAt.getTime() - b.createdAt.getTime() ||
        a.id.localeCompare(b.id),
    );
  const order = activeOnMachine.filter(
    (r) =>
      accountRoleOf(r.accountRole) === "queue" &&
      r.useOrder !== null &&
      r.createdBy === account.createdBy &&
      (!systemMode || r.shared),
  );
  if (order.length === 0) return false;
  const past = (r: FullAccountRow, candKind: BrainKind, candModel?: string | null) => {
    const u = r.usage as PlanUsage | null;
    if (policyViolation(r, { model: candModel }, usedPercentOf(u, now, candKind, candModel)) !== null) return true;
    return handsOver(limitKey(machineId, candKind, r.id), u, now, candKind, candModel) || failed(candKind, r.id);
  };
  if (!past(account, kind, model)) return false;
  return order.some((r) => {
    if (r.id === account.id) return false;
    const candKind = r.kind as BrainKind;
    const candModel = r.standInModel ?? (candKind === kind ? model : STAND_IN_MODELS[candKind]);
    return !past(r, candKind, candModel);
  });
}

/**
 * The alerts this person sees now (`GET …/ai-limits`): their own accounts', and as an administrator those of accounts
 * that serve everyone. An episode past its reset ends here; one an account already covers (a stand-in has room),
 * or with no agent stopped, shows nothing.
 */
export async function aiLimitAlertsFor(
  deps: AiLimitDeps,
  userId: string,
  orgId: string,
  now = Date.now(),
): Promise<AiLimitAlert[]> {
  const membership = await getMembership(deps.db, userId, orgId);
  if (!membership) throw new ForbiddenError("Not a member of this workspace");
  const admin = can(membership, "administrator");
  const open = await deps.db
    .select()
    .from(aiLimitAlerts)
    .where(and(eq(aiLimitAlerts.orgId, orgId), isNull(aiLimitAlerts.endedAt)));
  if (open.length === 0) return [];

  const expired: Episode[] = [];
  const live: Episode[] = [];
  for (const episode of open) {
    if (!episodeHolds(episode, now)) expired.push(episode);
    else live.push(episode);
  }

  const endedAt = new Date(now);
  if (live.length === 0) {
    await Promise.all([
      deps.db
        .update(aiLimitAlerts)
        .set({ endedAt })
        .where(
          and(
            eq(aiLimitAlerts.orgId, orgId),
            inArray(
              aiLimitAlerts.id,
              expired.map((e) => e.id),
            ),
          ),
        ),
      resolveNotifications(deps, orgId, { groupKey: expired.map((e) => aiLimitGroup(e.id)) }).catch(() => 0),
    ]);
    return [];
  }

  const [allAccounts, orgAgents, orgMachines] = await Promise.all([
    deps.db
      .select({
        id: machineAccounts.id,
        machineId: machineAccounts.machineId,
        kind: machineAccounts.kind,
        label: machineAccounts.label,
        plan: machineAccounts.plan,
        email: machineAccounts.email,
        provider: machineAccounts.provider,
        status: machineAccounts.status,
        usage: machineAccounts.usage,
        createdBy: machineAccounts.createdBy,
        serves: machineAccounts.serves,
        useOrder: machineAccounts.useOrder,
        standInEffort: machineAccounts.standInEffort,
        standInModel: machineAccounts.standInModel,
        shared: machineAccounts.shared,
        accountRole: machineAccounts.accountRole,
        policy: machineAccounts.policy,
        createdAt: machineAccounts.createdAt,
      })
      .from(machineAccounts)
      .where(eq(machineAccounts.orgId, orgId))
      .orderBy(machineAccounts.createdAt, machineAccounts.id),
    deps.db
      .select({
        id: agents.id,
        name: agents.name,
        model: agents.brainModel,
        brainAccountId: agents.brainAccountId,
        machineId: agents.machineId,
        brain: agents.brain,
      })
      .from(agents)
      .where(and(eq(agents.orgId, orgId), isNull(agents.deletedAt)))
      .orderBy(agents.name),
    deps.db
      .select({
        id: machines.id,
        mode: sql<string | null>`${machines.executors}->>'mode'`,
      })
      .from(machines)
      .where(eq(machines.orgId, orgId)),
    ...(expired.length > 0
      ? [resolveNotifications(deps, orgId, { groupKey: expired.map((e) => aiLimitGroup(e.id)) }).catch(() => 0)]
      : []),
  ]);

  const accountById = new Map(allAccounts.map((a) => [a.id, a]));
  const machineModes = new Map(orgMachines.map((m) => [m.id, m.mode]));
  const removingIds: string[] = [];
  const active: { episode: Episode; account: FullAccountRow }[] = [];

  for (const episode of live) {
    const account = accountById.get(episode.accountId);
    if (!account || account.status === "removing") {
      removingIds.push(episode.id);
      continue;
    }
    active.push({ episode, account });
  }

  const toEndIds = [...expired.map((e) => e.id), ...removingIds];
  if (toEndIds.length > 0) {
    await deps.db
      .update(aiLimitAlerts)
      .set({ endedAt })
      .where(and(eq(aiLimitAlerts.orgId, orgId), inArray(aiLimitAlerts.id, toEndIds)));
  }

  let standInsEnabledPromise: Promise<boolean> | undefined;
  const getStandInsEnabled = () => (standInsEnabledPromise ??= isAccountStandInsEnabled());

  const out: AiLimitAlert[] = [];
  for (const { episode, account } of active) {
    const mine = account.createdBy === userId;
    if (!mine && !(admin && account.serves === "everyone")) continue;
    const stopped = stoppedAgentsInMemory(orgAgents, account, episode.agentIds);
    if (stopped.length === 0) continue;
    if (await coveredInMemory(allAccounts, machineModes, account, episode, now, getStandInsEnabled)) continue;
    out.push({
      id: episode.id,
      accountId: account.id,
      machineId: account.machineId,
      kind: account.kind,
      provider: account.provider,
      label: account.label,
      plan: account.plan,
      email: mine ? account.email : null,
      until: episode.until?.toISOString() ?? null,
      since: episode.startedAt.toISOString(),
      mine,
      agents: stopped,
      backup: mine ? backupForInMemory(allAccounts, machineModes, account, now) : null,
    });
  }
  return out.sort((a, b) => a.since.localeCompare(b.since));
}

/**
 * "Usar … como backup" (`POST …/ai-limits/{accountId}/backup`): the caller's `backupId` goes at the end of their
 * stand-in order, so the agents of the account at its limit go on there at once (`chainStandIn`). Both accounts must be
 * the caller's own, on the same computer. Audited as `account.stand_in_order`.
 */
export async function chooseBackup(
  deps: AiLimitDeps,
  userId: string,
  orgId: string,
  accountId: string,
  backupId: string,
): Promise<{ accountIds: string[] }> {
  if (accountId === backupId) throw new ValidationError("Choose another account as the backup", "account.invalid");
  const membership = await getMembership(deps.db, userId, orgId);
  if (!membership) throw new ForbiddenError("Not a member of this workspace");
  const [limited, backup] = await Promise.all([
    accountRow(deps.db, orgId, accountId),
    accountRow(deps.db, orgId, backupId),
  ]);
  if (!limited || !backup) throw new NotFoundError("Account not found", "account.not_found");
  if (limited.createdBy !== userId || backup.createdBy !== userId)
    throw new ForbiddenError("Only the accounts you connected go in your order", "account.not_owner");
  if (limited.machineId !== backup.machineId || backup.status !== "active")
    throw new ValidationError("That account can't stand in here", "account.invalid");
  const mine = await deps.db
    .select({ id: machineAccounts.id, useOrder: machineAccounts.useOrder })
    .from(machineAccounts)
    .where(and(eq(machineAccounts.orgId, orgId), eq(machineAccounts.createdBy, userId)));
  const order = mine
    .filter((r) => r.useOrder !== null && r.id !== backupId)
    .sort((a, b) => (a.useOrder ?? 0) - (b.useOrder ?? 0))
    .map((r) => r.id);
  const next = [...order, backupId];
  await deps.db.transaction(async (tx) => {
    for (const [i, id] of next.entries()) {
      await tx
        .update(machineAccounts)
        .set({ useOrder: i + 1, updatedAt: new Date() })
        .where(and(eq(machineAccounts.orgId, orgId), eq(machineAccounts.id, id)));
    }
  });
  await recordAudit(deps.db, {
    orgId,
    ...actingFor(userId),
    action: "account.stand_in_order",
    target: { type: "machine_account", id: backupId },
    details: { accounts: next },
  });
  // The runs parked on the account's limit go on now, on the backup (`chainStandIn` before each turn), not at its reset.
  forgetPlanLimit(backup.machineId, backup.kind as BrainKind, backup.id);
  const key = usageWaitKey({
    code: "plan_limit",
    machineId: limited.machineId,
    kind: limited.kind as BrainKind,
    accountId: limited.id,
  });
  await wakePlanWaits(deps.db, orgId, key, null, Date.now(), { at: Date.now() }).catch(() => []);
  await publishAccountsChanged(deps.pubsub, orgId, limited.machineId);
  await tell(deps, orgId, limited);
  return { accountIds: next };
}
