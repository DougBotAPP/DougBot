import { and, type Executor, eq, inArray, isNull, ne, not, or, type SQL, schema, sql } from "@dougbot/db";
import type { Agent } from "./agents";
import { signInColumns } from "./own-sign-in";

/*
 * Which AI plan thinks for which agent (ADR 0059 §3, amended 2026-12-21). The one place this is decided: whoever
 * chooses a plan, runs a turn, moves a run to the next account or changes an agent's owner asks here.
 *
 *  - An account that serves the workspace (`machine_accounts.serves` = `everyone`) thinks for every agent in it. Who
 *    owns the agent, or whether anyone does, says nothing about it.
 *  - An account kept to its owner ("Só eu") thinks only for the agents that person owns.
 *  - A computer's own sign-in has no such switch: it thinks only for the agents of whoever connected the computer.
 *
 * An account nobody connected (its person's account was deleted) thinks for none.
 */

/** Drizzle needs the row's names; views call the same person `ownerId`. */
interface PlanAccount {
  createdBy: string | null;
  serves: string | null;
}

/** An account whose stored value is missing serves everyone, as the column's default does. */
export const servesWorkspace = (serves: string | null | undefined): boolean => serves !== "owner";

/** The account may think for an agent `ownerUserId` owns (null: nobody does). */
export const accountServes = (account: PlanAccount, ownerUserId: string | null | undefined): boolean =>
  account.createdBy !== null && (servesWorkspace(account.serves) || account.createdBy === ownerUserId);

/** The computer's own sign-in may think for an agent `ownerUserId` owns. */
export const ownSignInServes = (
  machine: { pairedByUserId: string | null },
  ownerUserId: string | null | undefined,
): boolean => machine.pairedByUserId !== null && machine.pairedByUserId === ownerUserId;

/** A status without pairing information leaves this decision to the machine check. */
export const pairingAllowsOwner = (pairedByUserId: string | null | undefined, ownerUserId: string | null) =>
  pairedByUserId === undefined || ownSignInServes({ pairedByUserId }, ownerUserId);

/** A plan lives on one computer. When the account goes, its lender and the previous release's paid switch go too. */
export const leaveMachineAccount = () => ({
  brainAccountId: null,
  brainAccountLentBy: null,
  brainExtraUsage: sql`case when ${schema.agents.brainAccountLentBy} is null then ${schema.agents.brainExtraUsage} else false end`,
});

/** `ownSignInServes` over `agents` rows, for the computer each works on. */
export const ownSignInServesSql = (): SQL =>
  sql`exists (select 1 from ${schema.machines} pc where pc.id = ${schema.agents.machineId}
    and pc.paired_by_user_id = ${schema.agents.ownerUserId})`;

/** `accountServes` over `machine_accounts` rows. */
export function accountServesSql(ownerUserId: string | null | undefined): SQL | undefined {
  const { createdBy, serves } = schema.machineAccounts;
  const workspace = sql`(${createdBy} is not null and ${serves} is distinct from 'owner')`;
  return ownerUserId != null ? or(eq(createdBy, ownerUserId), workspace) : workspace;
}

// Read ranks in PostgreSQL so two accounts created within a millisecond keep their exact order.
const queueOrder = () => {
  const { useOrder, createdAt, id } = schema.machineAccounts;
  return [sql`${useOrder} asc nulls last`, createdAt, id];
};

/** Keep all requested rows for history, but only a current member's active queue can stand in. */
export async function planAccounts(db: Executor, orgId: string, statuses?: string[]) {
  const { machineAccounts: a, organizationMembers: m, users } = schema;
  const accounts = await db
    .select({ row: signInColumns(), ownerName: users.name, member: m.userId })
    .from(a)
    .leftJoin(users, eq(users.id, a.createdBy))
    .leftJoin(m, and(eq(m.orgId, a.orgId), eq(m.userId, a.createdBy)))
    .where(and(eq(a.orgId, orgId), statuses ? inArray(a.status, statuses) : undefined))
    .orderBy(...queueOrder());
  // Per computer and CLI, keep the first eligible row for each owner and for the workspace (null).
  const queues = new Map<string, Map<string | null, typeof a.$inferSelect>>();
  for (const { row, member } of accounts) {
    if (member === null || row.status !== "active" || row.accountRole !== "queue") continue;
    const key = `${row.machineId}:${row.kind}`;
    let first = queues.get(key);
    if (!first) {
      first = new Map();
      queues.set(key, first);
    }
    if (!first.has(member)) first.set(member, row);
    if (servesWorkspace(row.serves) && !first.has(null)) first.set(null, row);
  }
  const standIn = (machineId: string, kind: string, owner: string | null) => {
    const first = queues.get(`${machineId}:${kind}`);
    return first?.get(owner) ?? first?.get(null);
  };
  return { accounts, standIn };
}

/** `accountServes` between a joined `machine_accounts` row and an `agents` one. */
export function accountServesAgentSql(): SQL {
  const { createdBy, serves } = schema.machineAccounts;
  return sql`(${createdBy} is not null and (${serves} is distinct from 'owner' or ${createdBy} = ${schema.agents.ownerUserId}))`;
}

/**
 * The agent's plan (its account, else its computer's own sign-in) goes on thinking for it once `owner` owns it (`null`
 * for nobody; left out: the owner its row has). Over `agents` rows, so one agent's save and a whole team changing hands
 * read the same rule. The computer must still be there and whoever connected the plan still a member.
 */
export function planStaysSql(owner?: string | null): SQL {
  const { agents, machineAccounts, machines, organizationMembers } = schema;
  const theirs = owner === undefined ? sql`${agents.ownerUserId}` : sql`${owner}::text`;
  const member = (id: SQL) =>
    sql`exists (select 1 from ${organizationMembers} pm where pm.org_id = ${agents.orgId} and pm.user_id = ${id})`;
  return sql`exists (select 1 from ${machines} pc where pc.id = ${agents.machineId} and pc.deleted_at is null
    and case when ${agents.brainAccountId} is null
      then pc.paired_by_user_id = ${theirs} and ${member(sql`pc.paired_by_user_id`)}
      else exists (select 1 from ${machineAccounts} pa
        where pa.id = ${agents.brainAccountId} and pa.org_id = ${agents.orgId} and pa.status <> 'removing'
          and (pa.serves is distinct from 'owner' or pa.created_by = ${theirs}) and ${member(sql`pa.created_by`)})
      end)`;
}

/** The account an agent thinks with after its owner changed, and who gave it when it isn't that owner's. */
export interface KeptPlan {
  brainAccountId: string | null;
  brainAccountLentBy: string | null;
  /** Whose the account is; null for the computer's own sign-in. */
  planOwner: string | null;
}

/**
 * What a computer agent thinks with once `owner` owns it (null: nobody): what it had, while that still serves it; else
 * another account of the same AI on its computer that does (the new owner's first, then by order of use). Null: none,
 * and only then does it go to the API. Choosing who answers for an agent is no choice of its AI.
 */
export async function planAfterOwnerChange(
  db: Executor,
  agent: Pick<Agent, "id" | "orgId" | "brain" | "machineId" | "brainAccountId" | "brainAccountLentBy">,
  owner: string | null,
  actorId: string,
): Promise<KeptPlan | null> {
  const { agents, machineAccounts, machines, organizationMembers: members } = schema;
  const lent = (planOwner: string | null) => (planOwner === null || planOwner === owner ? null : actorId);
  const [same] = await db
    .select({ planOwner: machineAccounts.createdBy })
    .from(agents)
    .leftJoin(
      machineAccounts,
      and(eq(machineAccounts.orgId, agents.orgId), eq(machineAccounts.id, agents.brainAccountId)),
    )
    .where(and(eq(agents.orgId, agent.orgId), eq(agents.id, agent.id), planStaysSql(owner)));
  if (same) {
    const { planOwner } = same;
    return {
      brainAccountId: agent.brainAccountId,
      brainAccountLentBy: lent(planOwner) && (agent.brainAccountLentBy ?? actorId),
      planOwner,
    };
  }
  if (!agent.machineId) return null;
  const [other] = await db
    .select({ id: machineAccounts.id, planOwner: machineAccounts.createdBy })
    .from(machineAccounts)
    .innerJoin(machines, and(eq(machines.id, machineAccounts.machineId), isNull(machines.deletedAt)))
    .innerJoin(members, and(eq(members.orgId, machineAccounts.orgId), eq(members.userId, machineAccounts.createdBy)))
    .where(
      and(
        eq(machineAccounts.orgId, agent.orgId),
        eq(machineAccounts.machineId, agent.machineId),
        eq(machineAccounts.kind, agent.brain),
        eq(machineAccounts.status, "active"),
        eq(machineAccounts.accountRole, "queue"),
        // A login made for one agent stays with it, and a coding plan runs other models than the agent's.
        eq(machineAccounts.shared, true),
        isNull(machineAccounts.provider),
        accountServesSql(owner),
      ),
    )
    .orderBy(sql`${machineAccounts.createdBy} is not distinct from ${owner}::text desc`, ...queueOrder())
    .limit(1);
  return other
    ? { brainAccountId: other.id, brainAccountLentBy: lent(other.planOwner), planOwner: other.planOwner }
    : null;
}

/**
 * Of these agents, whose owner just changed or is about to go (`owner`; left out: the one each row has), the ones on a
 * plan that no longer serves them go to the API; returns them. The others keep it, as lent by `actorId` where it is now
 * someone else's.
 */
export async function settlePlansOfOwners(
  tx: Executor,
  orgId: string,
  ids: string[],
  actorId: string,
  owner?: string | null,
): Promise<string[]> {
  if (ids.length === 0) return [];
  const { agents, machineAccounts } = schema;
  const these = and(eq(agents.orgId, orgId), inArray(agents.id, ids), ne(agents.brain, "model"));
  const off = await tx
    .update(agents)
    .set({ brain: "model", brainAccountId: null, brainAccountLentBy: null, updatedAt: new Date() })
    .where(and(these, not(planStaysSql(owner))))
    .returning({ id: agents.id });
  const theirs = owner === undefined ? sql`${agents.ownerUserId}` : sql`${owner}::text`;
  // The heir may be the person who lent the account. Preserve the existing
  // lender on a third party's plan, just as on a single handover.
  const lender = sql`case when ${machineAccounts.createdBy} is distinct from ${theirs}
    then coalesce(${agents.brainAccountLentBy}, ${actorId}) end`;
  await tx
    .update(agents)
    .set({ brainAccountLentBy: lender, updatedAt: new Date() })
    .from(machineAccounts)
    .where(
      and(
        these,
        eq(machineAccounts.orgId, agents.orgId),
        eq(machineAccounts.id, agents.brainAccountId),
        sql`${agents.brainAccountLentBy} is distinct from ${lender}`,
      ),
    );
  return off.map((a) => a.id);
}
