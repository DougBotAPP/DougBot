import { and, asc, type Database, desc, eq, inArray, isNull, rowsOf, type SQL, schema, sql } from "@dougbot/db";
import { provisioningStatus } from "./machine-provisioning";
import { machineActivity } from "./machine-wake";
import { inStandby, machineOnline } from "./machines";
import { operatorAccountColumns } from "./operator-lookups";
import { codeOf } from "./operator-paging";

/**
 * Computers for the operator API (ADR 0056 §10): whether each is there, what runs on it and what waits for it.
 * Never its token, a connection code, its hostname, its folders or its address, and of a task or of something kept
 * running only how many. Every field is picked by name, and nothing here writes, because a caller holding only the
 * read token reaches all of it.
 */

const { organizations, machines, machineProvisioning, machineAccounts, machineTasks, machineHolds, agentRuns } = schema;

/** How many AI accounts one answer lists across its computers, most recently used first. */
export const OPERATOR_MACHINE_ACCOUNTS = 200;

const machineColumns = {
  id: machines.id,
  orgId: machines.orgId,
  kind: machines.kind,
  name: machines.name,
  online: machines.online,
  lastSeenAt: machines.lastSeenAt,
  runnerVersion: machines.runnerVersion,
  protocol: machines.protocol,
  standbyAt: machines.standbyAt,
  executors: machines.executors,
  deletedAt: machines.deletedAt,
};

// A version line is what a program printed about itself on someone's computer: returned only when it reads as one.
const VERSION = /^[\w.+() -]{1,80}$/;

/** What the runner found on the computer that says its version (its coding CLIs, its browser), in order of name. */
const executorsOf = (found: object) =>
  Object.entries(found)
    .flatMap(([name, entry]) => {
      const version = entry && typeof entry === "object" ? (entry as { version?: unknown }).version : undefined;
      if (!codeOf(name) || typeof version !== "string") return [];
      return [{ name, version: VERSION.test(version) ? version : null }];
    })
    .sort((a, b) => (a.name < b.name ? -1 : 1));

async function machinesWhere(db: Database, where: SQL | undefined) {
  const rows = await db.select(machineColumns).from(machines).where(where).orderBy(asc(machines.createdAt));
  const [first] = rows;
  if (!first) return [];
  const machineIds = rows.map((m) => m.id);
  const managed = rows.find((m) => m.kind === "managed" && !m.deletedAt);
  const [activity, accounts, countResult] = await Promise.all([
    managed ? machineActivity(db, managed) : null,
    db
      .select({ machineId: machineAccounts.machineId, ...operatorAccountColumns, shared: machineAccounts.shared })
      .from(machineAccounts)
      .where(and(eq(machineAccounts.orgId, first.orgId), inArray(machineAccounts.machineId, machineIds)))
      .orderBy(sql`${machineAccounts.lastUsedAt} desc nulls last`, desc(machineAccounts.createdAt))
      .limit(OPERATOR_MACHINE_ACCOUNTS),
    // Batch all four per-machine counts in one round-trip instead of four correlated subqueries per computer.
    db.execute(sql`
      select ${machineAccounts.machineId} as machine_id, 'accounts'::text as kind, count(*)::int as n
      from ${machineAccounts}
      where ${and(eq(machineAccounts.orgId, first.orgId), inArray(machineAccounts.machineId, machineIds))}
      group by ${machineAccounts.machineId}
      union all
      -- An interrupted task is open until its end is final: it may still come back or be resumed.
      select ${machineTasks.machineId} as machine_id, 'open_tasks'::text as kind, count(*)::int as n
      from ${machineTasks}
      where ${and(
        inArray(machineTasks.machineId, machineIds),
        isNull(machineTasks.endedAt),
        inArray(machineTasks.status, ["queued", "running", "interrupted"]),
      )}
      group by ${machineTasks.machineId}
      union all
      select ${machineHolds.machineId} as machine_id, 'holds'::text as kind, count(*)::int as n
      from ${machineHolds}
      where ${and(
        inArray(machineHolds.machineId, machineIds),
        isNull(machineHolds.endedAt),
        sql`(${machineHolds.until} is null or ${machineHolds.until} > now())`,
      )}
      group by ${machineHolds.machineId}
      union all
      select ${agentRuns.waitingMachineId} as machine_id, 'waiting_runs'::text as kind, count(*)::int as n
      from ${agentRuns}
      where ${and(inArray(agentRuns.waitingMachineId, machineIds), eq(agentRuns.status, "waiting_input"))}
      group by ${agentRuns.waitingMachineId}
    `),
  ]);

  const countsByMachine = new Map<
    string,
    { accountCount: number; openTasks: number; holds: number; waitingRuns: number }
  >();
  for (const row of rowsOf<{ machine_id: string; kind: string; n: number }>(countResult)) {
    let entry = countsByMachine.get(row.machine_id);
    if (!entry) {
      entry = { accountCount: 0, openTasks: 0, holds: 0, waitingRuns: 0 };
      countsByMachine.set(row.machine_id, entry);
    }
    const n = Number(row.n);
    if (row.kind === "accounts") entry.accountCount = n;
    else if (row.kind === "open_tasks") entry.openTasks = n;
    else if (row.kind === "holds") entry.holds = n;
    else if (row.kind === "waiting_runs") entry.waitingRuns = n;
  }

  type AccountView = Omit<(typeof accounts)[number], "machineId">;
  const accountsByMachine = new Map<string, AccountView[]>();
  for (const { machineId, ...account } of accounts) {
    let list = accountsByMachine.get(machineId);
    if (!list) {
      list = [];
      accountsByMachine.set(machineId, list);
    }
    list.push(account);
  }

  return rows.map(({ standbyAt, executors, ...m }) => {
    const counts = countsByMachine.get(m.id);
    return {
      ...m,
      accountCount: counts?.accountCount ?? 0,
      openTasks: counts?.openTasks ?? 0,
      holds: counts?.holds ?? 0,
      waitingRuns: counts?.waitingRuns ?? 0,
      managed: m.kind === "managed",
      online: machineOnline(m),
      standby: inStandby({ kind: m.kind, standbyAt }),
      ...(activity && m.id === managed?.id ? activity : { busy: false, lastUsedAt: null }),
      executors: executorsOf(executors),
      accounts: accountsByMachine.get(m.id) ?? [],
    };
  });
}

/**
 * The workspace's computers still in it, oldest first, and how far its own one is when a provisioner prepares it
 * (null: nothing said). Each: whether it is there, what its runner found on it, its AI accounts, and how many tasks
 * are open on it, how many things an agent keeps running there and how many runs wait for it; the workspace's own
 * one also with whether it sleeps, is in use and when it last was (ADR 0161). Null: no such workspace.
 */
export async function operatorMachines(db: Database, orgId: string) {
  const [[org], listed, said] = await Promise.all([
    db.select({ createdAt: organizations.createdAt }).from(organizations).where(eq(organizations.id, orgId)),
    machinesWhere(db, and(eq(machines.orgId, orgId), isNull(machines.deletedAt))),
    db.select().from(machineProvisioning).where(eq(machineProvisioning.orgId, orgId)),
  ]);
  if (!org) return null;
  return { machines: listed, provisioning: said[0] ? provisioningStatus(said[0], org.createdAt) : null };
}

/** One computer, as `operatorMachines` lists it; a removed one too, since runs outlive it. Null: none with that id. */
export const operatorMachine = async (db: Database, machineId: string) =>
  (await machinesWhere(db, eq(machines.id, machineId)))[0] ?? null;
