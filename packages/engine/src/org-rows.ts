import { type Executor, rowsOf, type SQL, schema, sql } from "@dougbot/db";
import { caches, cachesEnabled, hasOrgResource } from "./cache";

export const INBOX_JOB = "agent_inbox.deliver";

type OrgTable = {
  [K in keyof typeof schema]: (typeof schema)[K] extends { orgId: unknown } ? K : never;
}[keyof typeof schema];

const any = (table: OrgTable, filter?: SQL) =>
  sql`exists(select 1 from ${schema[table]} where org_id = scope.id ${filter ? sql`and ${filter}` : sql``})`;

// One predicate per cache key. Cleanup also needs soft-deleted profiles and phones.
// A positive result is only a hint to run the caller's full, scoped query.
const present = {
  agentActions: any("agentActions"),
  agentQuestions: any("agentQuestions"),
  agentRepositories: any("agentRepositories"),
  agentWorks: any("agentWorks"),
  browserHandoffs: any("browserHandoffs"),
  browserProfiles: any("browserProfiles"),
  consultations: any("agentConsultations"),
  fileChannels: any("artifacts", sql`conversation_channel_id is not null`),
  followUps: any(
    "messages",
    sql`deleted_at is null and meta->'notice'->>'kind' = 'follow_up' and meta->'notice'->'refs'->>'state' = 'pending'`,
  ),
  issues: any("issues"),
  liveVoiceRooms: any("liveVoiceRooms"),
  liveVoiceSessions: any("liveVoiceSessions"),
  machineAccounts: any("machineAccounts"),
  machinePhones: any("machinePhones"),
  machines: any("machines", sql`deleted_at is null`),
  media_generations: any("mediaGenerations"),
  meetings: any("meetingSessions"),
  missions: any("missions"),
  onceRoutines: any("routines", sql`trigger_type = 'once' and deleted_at is null`),
  parkedWakes: any("outbox", sql`kind = ${INBOX_JOB} and status = 'pending'`),
  portalCardLinks: any("messages", sql`deleted_at is null and body like '%card=%'`),
  readOutsideMessages: any("messages", sql`deleted_at is null and meta->>'readOutside' = 'true'`),
  runFailed: any("notifications", sql`kind = 'run_failed' and done_at is null`),
  secretRequests: any("secretRequests"),
  skills: any("skills"),
  steeredMessages: any("messages", sql`meta ? 'steeredRunIds'`),
  steeredSteps: any("agentRunSteps", sql`kind = 'context' and data ? 'steeredMessageIds'`),
  teamActions: any("teamActions"),
  teamIncidents: any("teamIncidents", sql`status in ('reported','retried','muted')`),
  toolResultSteps: any("agentRunSteps", sql`kind = 'tool_result'`),
  vaultItems: any("vaultItems"),
  waitingInput: any("agentRuns", sql`status = 'waiting_input' and not background and work_id is null`),
  waitingNotifications: any("notifications", sql`waiting`),
  whatsappAccounts: any("whatsappAccounts"),
};
type Resource = keyof typeof present;
export const resourceNames = Object.keys(present) as Resource[];
type Flags = Record<Resource, boolean>;

async function check(db: Executor, orgId: string, keys: Iterable<Resource>) {
  const fields = Array.from(keys, (key) => sql`${present[key]} as ${sql.identifier(key)}`);
  const [row] = rowsOf<Flags>(
    await db.execute(sql`select ${sql.join(fields, sql`, `)} from (values (${orgId}::uuid)) as scope(id)`),
  );
  if (!row) throw new Error("Missing resource check result");
  return row;
}

const queues = new WeakMap<Executor, Map<string, { keys: Set<Resource>; result: Promise<Flags> }>>();

// Combine only simultaneous misses on the same pool and workspace. Detach before SQL
// starts so an invalidation can never attach a new reader to an older snapshot.
function enqueue(db: Executor, orgId: string, key: Resource) {
  let queue = queues.get(db);
  if (!queue) {
    queue = new Map();
    queues.set(db, queue);
  }
  let batch = queue.get(orgId);
  if (!batch) {
    const keys = new Set<Resource>();
    const result = Promise.resolve().then(() => {
      queue.delete(orgId);
      return check(db, orgId, keys);
    });
    batch = { keys, result };
    queue.set(orgId, batch);
  }
  batch.keys.add(key);
  return batch.result.then((row) => row[key]);
}

/** A real existence check, including inside a transaction. */
export function hasRows(db: Executor, orgId: string, key: Resource): Promise<boolean> {
  if (!cachesEnabled(db)) return check(db, orgId, [key]).then((row) => row[key]);
  return hasOrgResource(orgId, key, () => enqueue(db, orgId, key));
}

/** Skip an expensive read only on a cached path. Transactions always go straight to the full query. */
export function mayHaveRows(db: Executor, orgId: string, key: Resource) {
  if (!cachesEnabled(db)) return true;
  const hit = caches.orgResources.get(`${orgId}:${key}`);
  return typeof hit === "boolean" ? hit : hasOrgResource(orgId, key, () => enqueue(db, orgId, key));
}
