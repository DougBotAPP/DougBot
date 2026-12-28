import type { PlanUsage } from "@dougbot/adapters";
import {
  type AccountRunOrigin,
  and,
  type Executor,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  schema,
  sql,
} from "@dougbot/db";
import { isAutoModel } from "@dougbot/providers";
import { autoPlanModel, claudeCodeModel, NEXT_ACCOUNT_KINDS, planOf } from "@dougbot/providers/plans";
import { ceilingWindow, policyViolation, usedPercentOf } from "./account-policy";
import type { Agent } from "./agents";
import { effectiveFallbackMode } from "./brains/fallback-chain";
import {
  accountFailureKey,
  accountWithNonePicked,
  type BrainPlan,
  computerBrainUnavailable,
  handsOver,
  limitKey,
  NO_AI_CODES,
  planLimitOf,
  planThinksFor,
  providerFailureHeld,
  standInEffortOf,
  storedPlanUsage,
} from "./brains/select";
import type { BrainAccount, BrainKind, BrainSession } from "./brains/types";
import { machineRule, mayUseDevice } from "./devices";
import type { MachineStatus } from "./machine-hub";
import { accountServesSql } from "./plan-access";
import { isRightHand } from "./right-hand";

const { agentRuns, machineAccounts, machines } = schema;

/** Where a spilled run thinks (`Transcript.spill`): `from` is the agent's own computer, which was full. */
export interface SpillRecord {
  from: string;
  to: string;
}

type SpillDeps = { db: Executor; machines?: { status(machineId: string): Promise<MachineStatus | null> } };

/**
 * The run's computer plan moved to `machineId`, on a sign-in there that serves the agent (`accountWithNonePicked`):
 * null when that plan can't think there now.
 */
export async function spillPlan(
  deps: SpillDeps,
  agent: Agent,
  plan: BrainPlan,
  machineId: string,
  session: { id: string; resume: boolean },
): Promise<BrainPlan | null> {
  if (plan.kind === "model" || !deps.machines) return null;
  const [status, account] = await Promise.all([
    deps.machines.status(machineId).catch(() => null),
    accountWithNonePicked(deps.db, agent, plan.kind, machineId),
  ]);
  const usage = await storedPlanUsage(deps.db, agent.orgId, machineId, plan.kind, account?.id).catch(() => null);
  const model =
    plan.kind === "claude_code" && plan.model && !isAutoModel(plan.model)
      ? claudeCodeModel(planOf(account?.provider), plan.model)
      : plan.model;
  const serves = await planThinksFor(
    deps.db,
    { orgId: agent.orgId, ownerUserId: agent.ownerUserId },
    machineId,
    account,
  );
  if (computerBrainUnavailable(plan.kind, machineId, status, Date.now(), account, serves, usage, model)) return null;
  const { account: _home, usage: _homeUsage, ...rest } = plan;
  return {
    ...rest,
    ...(model ? { model } : {}),
    session: { ...session, machineId, cwd: "" },
    ...(account ? { account } : {}),
    ...(usage ? { usage } : {}),
  };
}

/**
 * A run that went on with another account at its plan's limit (`Transcript.accountMove`, ADR 0041 §6). The agent's own
 * account never changes: the next run starts on it again.
 */
export interface AccountMove {
  /** The account the run started on: its agent's own. */
  from: string;
  to: string;
  /** Whose plan `to` is when that isn't the agent's owner: lent to the run, so it never spends paid extra usage. */
  lentBy?: string;
  /** Every account the run thought with or was refused on, `from` and `to` included: each at most once per run. */
  tried: string[];
}

/** Where `nextAccountPlan` landed: the plan on the next account, else how many accounts are all limited and the first reset. */
export type NextAccount =
  | { plan: BrainPlan; lentBy: string | null; lenderName?: string }
  | { plan: null; chain: number; resetsAt?: string };

type SeatRow = { id: string; email: string | null; providerOrgId: string | null };
/** Two logins of one seat share its limits (`sameAccountWhere`): one email, in the same Claude organization when both know it. */
const sameSeat = (a: SeatRow, b: SeatRow) =>
  a.id === b.id ||
  (!!a.email &&
    a.email.toLowerCase() === b.email?.toLowerCase() &&
    (!a.providerOrgId || !b.providerOrgId || a.providerOrgId === b.providerOrgId));

type ChainAgent = Pick<Agent, "id" | "orgId" | "ownerUserId" | "brainAccountPinned" | "builtin"> &
  Partial<Pick<Agent, "fallbackMode">>;

/**
 * The accounts on `machineId` of `kind` a run of `agent` may go on with at its plan's limit (ADR 0041 §6): a CLI
 * sign-in (never a key, which is paid by the token) shared between agents, whose owner is still a member
 * (`planThinksFor`) and that serves this agent. Any agent but the right hand only ever goes on with an account the
 * person whose plan it thinks with (`own`'s) placed in their backup order (`use_order`): a plan nobody put there is never
 * spent in another's place (ADR doug-0003, addendum 2026-12-28). The right hand goes on only with the accounts of the person it answers (`forPerson`), so never on a plan someone else gave it. `keep`: the run's own
 * accounts, whatever their sharing. A one-agent login is never another's: the runner lends its folder to that agent only.
 */
function chainWhere(
  agent: ChainAgent,
  kind: string,
  machineId: string,
  forPerson: string | null,
  own: string,
  keep: string[],
) {
  const owner = agent.ownerUserId ?? "";
  const placed = and(
    accountServesSql(agent.ownerUserId),
    isNotNull(machineAccounts.useOrder),
    sql`${machineAccounts.createdBy} = (select mine.created_by from machine_accounts mine
      where mine.org_id = ${agent.orgId}::uuid and mine.id = ${own}::uuid)`,
  );
  return and(
    eq(machineAccounts.orgId, agent.orgId),
    eq(machineAccounts.machineId, machineId),
    eq(machineAccounts.kind, kind),
    isNull(machineAccounts.provider),
    sql`${machineAccounts.authMethod} is distinct from 'api_key'`,
    // Isolated and paused accounts never accept automatic queue failover (docs/adr/doug-0171-surgical-plan-control.md).
    keep.length > 0
      ? or(inArray(machineAccounts.id, keep), eq(machineAccounts.accountRole, "queue"))
      : eq(machineAccounts.accountRole, "queue"),
    isRightHand(agent)
      ? forPerson === owner
        ? eq(machineAccounts.createdBy, owner)
        : sql`false`
      : keep.length > 0
        ? or(inArray(machineAccounts.id, keep), placed)
        : placed,
    keep.length > 0
      ? or(inArray(machineAccounts.id, keep), eq(machineAccounts.shared, true))
      : eq(machineAccounts.shared, true),
  );
}

/** Its owner still in the workspace (`planThinksFor`). */
const ownerIsMember = and(
  eq(schema.organizationMembers.orgId, machineAccounts.orgId),
  eq(schema.organizationMembers.userId, machineAccounts.createdBy),
);

/**
 * The next account a run at its plan's limit goes on with (ADR 0041 §6), on the same computer and of the same kind
 * (`chainWhere`), by `use_order`. Never an account
 * `tried` or one of their seats, nor one limited by what is stored: unknown usage is worth a try (a setup token can't
 * read its usage without a turn). `own`: the agent's own account, which takes the run back when it has room. `room`:
 * what long work also needs of an account's stored usage. Null plan: no such account, with how many accounts are limited (the
 * tried ones counted) and the earliest reset.
 */
export async function nextAccountPlan(
  deps: SpillDeps,
  agent: ChainAgent,
  plan: BrainPlan,
  tried: readonly string[],
  options: {
    room?: (usage: PlanUsage | null, accountId: string) => boolean;
    origin?: AccountRunOrigin;
    forPerson?: string | null;
    own?: string;
  } = {},
): Promise<NextAccount> {
  const machineId = plan.session?.machineId;
  const owner = agent.ownerUserId ?? "";
  const none = { plan: null, chain: 0 } as const;
  if (!machineId || !plan.account || plan.missionId || !NEXT_ACCOUNT_KINDS.includes(plan.kind)) return none;
  if (effectiveFallbackMode(agent) !== "inherit" || plan.account.provider) return none;
  const keep = [plan.account.id, ...(options.own ? [options.own] : [])];
  const [status, rows] = await Promise.all([
    deps.machines ? deps.machines.status(machineId).catch(() => null) : null,
    deps.db
      .select({
        id: machineAccounts.id,
        label: machineAccounts.label,
        email: machineAccounts.email,
        providerOrgId: machineAccounts.providerOrgId,
        createdBy: machineAccounts.createdBy,
        ownerName: schema.users.name,
        usage: machineAccounts.usage,
        kind: machineAccounts.kind,
        useOrder: machineAccounts.useOrder,
        standInEffort: machineAccounts.standInEffort,
        accountRole: machineAccounts.accountRole,
        policy: machineAccounts.policy,
      })
      .from(machineAccounts)
      .innerJoin(schema.organizationMembers, ownerIsMember)
      .leftJoin(schema.users, eq(schema.users.id, machineAccounts.createdBy))
      .where(
        and(
          chainWhere(agent, plan.kind, machineId, options.forPerson ?? null, options.own ?? plan.account.id, keep),
          eq(machineAccounts.status, "active"),
        ),
      )
      .orderBy(
        sql`${machineAccounts.createdBy} = ${owner} desc`,
        sql`${machineAccounts.useOrder} asc nulls last`,
        machineAccounts.createdAt,
        machineAccounts.id,
      ),
  ]);
  const triedRows = rows.filter((r) => tried.includes(r.id));
  const now = Date.now();
  const chain: SeatRow[] = [];
  let earliest: number | null = null;
  for (const r of rows) {
    // Back on the agent's own account: its own level.
    const account: BrainAccount = {
      id: r.id,
      label: r.label,
      status: "active",
      ...(r.id === options.own ? {} : standInEffortOf(r)),
    };
    const usage = (r.usage as PlanUsage | null) ?? null;
    const model = isAutoModel(plan.model) ? autoPlanModel(undefined, plan.model, usage) : plan.model;
    const why = computerBrainUnavailable(plan.kind, machineId, status, now, account, true, usage, model);
    const violation = policyViolation(
      r,
      { agentId: agent.id, origin: options.origin, model },
      usedPercentOf(usage, now, plan.kind, model),
    );
    if (violation && violation !== "ceiling") continue;
    const ceiling = ceilingWindow(usage, r.policy?.maxWindowPercent, now, plan.kind, model);
    const limited = why?.code === "plan_limit";
    if (limited || ceiling || tried.includes(r.id)) {
      if (!chain.some((c) => sameSeat(c, r))) chain.push(r);
      const at = Math.max(Date.parse(why?.resetsAt ?? "") || 0, Date.parse(ceiling?.resetsAt ?? "") || 0);
      if ((!ceiling || ceiling.resetsAt) && at > now && (earliest === null || at < earliest)) earliest = at;
    }
    if (why || violation || tried.includes(r.id) || triedRows.some((t) => sameSeat(t, r))) continue;
    if (providerFailureHeld(accountFailureKey(machineId, plan.kind, r.id), now)) continue;
    if (options.room && !options.room(usage, r.id)) continue;
    const { unavailable: _, usage: _usage, ...rest } = plan;
    return {
      plan: {
        ...rest,
        account,
        ...(plan.model ? { model: plan.model } : {}),
        ...(usage ? { usage } : {}),
        session: { ...(plan.session as BrainSession), id: Bun.randomUUIDv7(), resume: false },
      },
      lentBy: r.createdBy === owner ? null : r.createdBy,
      ...(r.createdBy !== owner && r.ownerName ? { lenderName: r.ownerName } : {}),
    };
  }
  return {
    plan: null,
    chain: chain.length,
    ...(earliest !== null ? { resetsAt: new Date(earliest).toISOString() } : {}),
  };
}

/**
 * When one of a run's accounts has room again (`accountReturns`), each with its own label and time, so a wait never
 * says one account's reset under another's name.
 */
export interface AccountReturn {
  accountId: string;
  kind: BrainKind;
  label: string;
  /** A coding plan's provider (OpenCode Go, Z.ai…), when the account is one. */
  provider?: string;
  ceiling?: { percent: number; window: string };
  /** At its limit now (this process's cache or its stored reading, `planLimitOf`). */
  limited: boolean;
  /** When the limit resets, when known and ahead; null otherwise. */
  resetsAt: string | null;
}

/**
 * The plan limit of each of these accounts on `machineId` now: the agent's own account first, then those the run
 * went on with or was refused on (`AccountMove.tried`), across brains and coding plans. Accounts gone or signed
 * out are left out. `models`: the model a turn ran on an account, for a model on its own pool (`ownPoolModel`).
 */
export async function accountReturns(
  db: Executor,
  orgId: string,
  machineId: string,
  accountIds: readonly string[],
  now = Date.now(),
  models: Readonly<Record<string, string | null | undefined>> = {},
): Promise<AccountReturn[]> {
  const ids = [...new Set(accountIds)];
  if (ids.length === 0) return [];
  const rows = await db
    .select({
      id: machineAccounts.id,
      kind: machineAccounts.kind,
      label: machineAccounts.label,
      provider: machineAccounts.provider,
      usage: machineAccounts.usage,
      policy: machineAccounts.policy,
      standInModel: machineAccounts.standInModel,
    })
    .from(machineAccounts)
    .where(
      and(
        eq(machineAccounts.orgId, orgId),
        eq(machineAccounts.machineId, machineId),
        eq(machineAccounts.status, "active"),
        inArray(machineAccounts.id, ids),
      ),
    );
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.flatMap((id): AccountReturn[] => {
    const r = byId.get(id);
    if (!r) return [];
    const kind = r.kind as BrainKind;
    const model = r.id in models ? models[r.id] : r.standInModel;
    const limit = planLimitOf(machineId, kind, r.id, r.usage, now, model);
    const ceiling = ceilingWindow(r.usage, r.policy?.maxWindowPercent, now, kind, model);
    const capReset = ceiling?.resetsAt ? Date.parse(ceiling.resetsAt) : null;
    const until = ceiling && capReset === null ? null : Math.max(limit?.until ?? 0, capReset ?? 0);
    return [
      {
        accountId: r.id,
        kind,
        label: r.label,
        ...(r.provider ? { provider: r.provider } : {}),
        limited: limit !== null || !!ceiling,
        ...(ceiling && r.policy?.maxWindowPercent && (!limit?.until || limit.until <= (capReset ?? 0))
          ? { ceiling: { percent: r.policy.maxWindowPercent, window: ceiling.kind } }
          : {}),
        resetsAt: until && until > now ? new Date(until).toISOString() : null,
      },
    ];
  });
}

/**
 * The accounts a run's failovers tried on `machineId` (`Transcript.failoverTried`, keys made by `accountFailureKey`):
 * the computer's own sign-in (`own`) is no account and is left out.
 */
export function failoverAccountIds(keys: readonly string[] | undefined, machineId: string): string[] {
  const prefix = "account:";
  return (keys ?? []).flatMap((key) => {
    if (!key.startsWith(prefix)) return [];
    const [machine, _kind, accountId, ...more] = key.slice(prefix.length).split(":");
    return machine === machineId && accountId && accountId !== "own" && more.length === 0 ? [accountId] : [];
  });
}

/** The limited account whose reset comes first (ahead of `now`), with its own label: null when none is known. */
export function firstReturn(returns: readonly AccountReturn[], now = Date.now()): AccountReturn | null {
  let first: AccountReturn | null = null;
  for (const r of returns) {
    const at = Date.parse(r.resetsAt ?? "");
    if (!r.limited || !(at > now)) continue;
    if (!first || at < Date.parse(first.resetsAt ?? "")) first = r;
  }
  return first;
}

/**
 * A resumed run's plan on the account it moved to (`AccountMove.to`), in the session it has there, with what keeps
 * that account from thinking now: null when it may no longer take the run (`chainWhere`: gone from the agent's
 * computer, no longer serving it or its person, out of the backup order, or no longer shared).
 */
export async function movedAccountPlan(
  deps: SpillDeps,
  agent: ChainAgent,
  plan: BrainPlan,
  accountId: string,
  forPerson: string | null = null,
): Promise<BrainPlan | null> {
  const machineId = plan.session?.machineId;
  if (!machineId || plan.kind === "model" || !plan.account) return null;
  const [row] = await deps.db
    .select({
      id: machineAccounts.id,
      label: machineAccounts.label,
      status: machineAccounts.status,
      kind: machineAccounts.kind,
      useOrder: machineAccounts.useOrder,
      standInEffort: machineAccounts.standInEffort,
    })
    .from(machineAccounts)
    .innerJoin(schema.organizationMembers, ownerIsMember)
    .where(
      and(eq(machineAccounts.id, accountId), chainWhere(agent, plan.kind, machineId, forPerson, plan.account.id, [])),
    );
  if (!row) return null;
  const account: BrainAccount = {
    id: row.id,
    label: row.label,
    status: row.status === "active" ? "active" : "signed_out",
    ...standInEffortOf(row),
  };
  const [status, usage] = await Promise.all([
    deps.machines ? deps.machines.status(machineId).catch(() => null) : null,
    storedPlanUsage(deps.db, agent.orgId, machineId, plan.kind, row.id).catch(() => null),
  ]);
  const model = isAutoModel(plan.model) ? autoPlanModel(undefined, plan.model, usage) : plan.model;
  // Of its own account's refusal only what holds for the run on any account (the right hand's, say): its limit,
  // its sign-in or its owner's sharing belong to that account.
  const own = plan.unavailable;
  const carried = own && own.code !== "plan_limit" && !NO_AI_CODES.has(own.code) ? own : null;
  const why =
    computerBrainUnavailable(plan.kind, machineId, status, Date.now(), account, true, usage, model) ?? carried;
  const { unavailable: _, usage: _usage, ...rest } = plan;
  return { ...rest, account, ...(usage ? { usage } : {}), ...(why ? { unavailable: why } : {}) };
}

/** `bodyCode` and English words of the line that says why a run left its agent's own account. */
export const RESERVE_WORDS = {
  plan_account_moved: "hit its limit",
  plan_account_moved_ceiling: "reached the cap set in DougBot",
  plan_account_moved_line: "is near its limit",
  plan_account_moved_extra: "would go into paid extra usage",
  provider_failover_moved: "ran into a provider error",
} as const;
export type ReserveCode = keyof typeof RESERVE_WORDS;

/**
 * Why a backup account was picked before a turn in place of `accountId` (`resolveBrain`), as the line people read
 * (`postReserveLine`). Null: that account's owner paused it or kept it from this work, their own setting.
 */
export async function reserveReason(
  db: Executor,
  orgId: string,
  machineId: string,
  accountId: string,
  model: string | null | undefined,
  now = Date.now(),
): Promise<ReserveCode | null> {
  const [row] = await db
    .select({ kind: machineAccounts.kind, usage: machineAccounts.usage, policy: machineAccounts.policy })
    .from(machineAccounts)
    .where(and(eq(machineAccounts.orgId, orgId), eq(machineAccounts.id, accountId)));
  if (!row) return null;
  const kind = row.kind as BrainKind;
  if (planLimitOf(machineId, kind, accountId, row.usage, now, model)) return "plan_account_moved";
  if (providerFailureHeld(accountFailureKey(machineId, kind, accountId), now)) return "provider_failover_moved";
  if (ceilingWindow(row.usage, row.policy?.maxWindowPercent, now, kind, model)) return "plan_account_moved_ceiling";
  return handsOver(limitKey(machineId, kind, accountId), row.usage, now, kind, model)
    ? "plan_account_moved_line"
    : null;
}

/** Online computers of the workspace other than `home` that take spill-over for someone, with nothing in their line. */
const spillable = (orgId: string, home: string) =>
  and(
    eq(machines.orgId, orgId),
    ne(machines.id, home),
    isNull(machines.deletedAt),
    eq(machines.online, true),
    eq(machines.paused, false),
    eq(machines.execAllowed, true),
    sql`(${machines.spillOwn} or ${machines.spillOthers})`,
    sql`${machines.executors}->>'mode' is distinct from 'system'`,
    sql`not exists (select 1 from ${agentRuns} w where w.org_id = ${machines.orgId}
      and w.waiting_machine_id = ${machines.id} and w.status = 'waiting_input'
      and w.transcript->'waitingForBrain'->>'code' = 'busy')`,
  );

/** Whether a turn waiting behind others on `home` may find another computer (`spillTarget`): worth a look now. */
export async function spillMayHelp(db: Executor, orgId: string, home: string): Promise<boolean> {
  const [row] = await db.select({ id: machines.id }).from(machines).where(spillable(orgId, home)).limit(1);
  return row !== undefined;
}

/**
 * Spill-over: another online computer of the workspace that may think `personId`'s waited-on turn now, while the
 * agent's own (`plan.session.machineId`) is full. Its owner allowed it (`spill_own` for the owner's own turns,
 * `spill_others` for anyone's whose agents may use it), nothing waits in its line, and a sign-in
 * there serves the agent. A server install (an OS user per agent) is never one: the agent has no user of its own there.
 */
export async function spillTarget(
  deps: SpillDeps,
  agent: Agent,
  plan: BrainPlan,
  personId: string,
  session: { id: string },
): Promise<{ machineId: string; plan: BrainPlan } | null> {
  const home = plan.session?.machineId;
  if (!home) return null;
  const candidates = await deps.db
    .select()
    .from(machines)
    .where(
      and(
        spillable(agent.orgId, home),
        sql`(${machines.spillOthers} or (${machines.spillOwn} and ${machines.pairedByUserId} = ${personId}))`,
      ),
    )
    .orderBy(
      sql`${machines.pairedByUserId} = ${personId} desc nulls last`,
      sql`${machines.size}->>'memoryGb' desc nulls last`,
    );
  for (const m of candidates) {
    if (m.pairedByUserId !== personId && !(await mayUseDevice(deps.db, agent.orgId, personId, machineRule(m))))
      continue;
    const moved = await spillPlan(deps, agent, plan, m.id, { id: session.id, resume: false });
    if (moved) return { machineId: m.id, plan: moved };
  }
  return null;
}
