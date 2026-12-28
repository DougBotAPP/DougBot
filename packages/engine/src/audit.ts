import { type Executor, schema } from "@dougbot/db";
import {
  attributed,
  auditRowHash,
  countInOperation,
  currentAuditOperation,
  GENESIS_HASH,
  isTransaction,
  lockAndAuditChainHead,
  lockAuditChains,
  uuidCase,
} from "./audit-chain";

export interface AuditEntry {
  orgId: string;
  /**
   * Who acted. `person` only for what a person did by hand: work a job, a sync, a worker or a routine did for them is
   * `system`, `routine` or the `agent`, with `onBehalfOfUserId` (`actingFor`, docs/adr/doug-0152-auditable-ai-governance.md).
   */
  actor: { type: "person" | "agent" | "system" | "routine"; id: string | null };
  /** e.g. `storage.activated`, `artifact.version_created`. */
  action: string;
  target: { type: string; id: string | null };
  /** Never secrets: hints at most. */
  details?: Record<string, unknown>;
  /** An agent's: the run, its conversation and the person behind it (agent-audit.ts). */
  runId?: string | null;
  channelId?: string | null;
  onBehalfOfUserId?: string | null;
  outcome?: schema.AuditOutcome | null;
  /** What set it off; inside automatic work, that work's cause when not given (`runAutomatically`). */
  cause?: schema.AuditCause | null;
}

interface PreparedAuditItem {
  entry: AuditEntry;
  details: Record<string, unknown>;
  operationId: string | null;
}

interface QueuedAuditCaller {
  items: PreparedAuditItem[];
  resolve: () => void;
  reject: (error: unknown) => void;
}

interface OrgAuditQueue {
  pending: QueuedAuditCaller[];
  scheduled: boolean;
  inFlight: boolean;
}

/** Max rows combined into one coalesced multi-row INSERT transaction per org. */
const AUDIT_COALESCE_MAX_ROWS = 100;

/**
 * Per-database, per-org leader-follower micro-batchers for non-transactional audit writes:
 * - Zero timer delay on uncontended calls (flushes on microtask immediately).
 * - Coalesces concurrent arrivals (both same-tick fan-out and arrivals while a commit is in flight)
 *   into one advisory lock, one chain-head read and one multi-row INSERT transaction.
 * - WeakMap on `db` isolates parallel test databases and lets closed databases be collected.
 */
const orgQueuesByDb = new WeakMap<Executor, Map<string, OrgAuditQueue>>();

async function writePreparedAuditRows(tx: Executor, normalizedOrg: string, items: PreparedAuditItem[]) {
  const head = await lockAndAuditChainHead(tx, normalizedOrg);
  let seq = head?.seq ?? 0;
  let prevHash = head?.hash ?? GENESIS_HASH;
  const now = new Date();
  const values = items.map(({ entry, details, operationId }) => {
    seq++;
    const row = {
      id: Bun.randomUUIDv7(),
      orgId: normalizedOrg,
      seq,
      actorType: entry.actor.type,
      actorId: entry.actor.id,
      action: entry.action,
      targetType: entry.target.type,
      targetId: entry.target.id,
      details,
      runId: entry.runId || null,
      channelId: entry.channelId || null,
      onBehalfOfUserId: entry.onBehalfOfUserId ?? null,
      outcome: entry.outcome ?? null,
      operationId,
      cause: entry.cause ?? null,
      createdAt: now,
    };
    const hash = auditRowHash(row, prevHash);
    const out = { ...row, prevHash, hash };
    prevHash = hash;
    return out;
  });
  await tx.insert(schema.auditLog).values(values);
}

async function drainOrgAuditQueue(
  db: Executor,
  orgMap: Map<string, OrgAuditQueue>,
  normalizedOrg: string,
  queue: OrgAuditQueue,
) {
  queue.scheduled = false;
  if (queue.inFlight) return;
  queue.inFlight = true;
  try {
    while (queue.pending.length > 0) {
      const batch: QueuedAuditCaller[] = [];
      let rowCount = 0;
      while (queue.pending.length > 0) {
        const next = queue.pending[0];
        if (!next) break;
        if (batch.length > 0 && rowCount + next.items.length > AUDIT_COALESCE_MAX_ROWS) break;
        queue.pending.shift();
        batch.push(next);
        rowCount += next.items.length;
      }
      const allItems = batch.length === 1 ? (batch[0]?.items ?? []) : batch.flatMap((c) => c.items);
      try {
        await db.transaction((tx) => writePreparedAuditRows(tx, normalizedOrg, allItems));
        for (const caller of batch) caller.resolve();
      } catch (batchError) {
        if (batch.length === 1) {
          batch[0]?.reject(batchError);
        } else {
          // Retry each caller in its own transaction so one bad entry never fails concurrent siblings.
          for (const caller of batch) {
            try {
              await db.transaction((tx) => writePreparedAuditRows(tx, normalizedOrg, caller.items));
              caller.resolve();
            } catch (callerError) {
              caller.reject(callerError);
            }
          }
        }
      }
    }
  } finally {
    queue.inFlight = false;
    if (queue.pending.length > 0 && !queue.scheduled) {
      queue.scheduled = true;
      queueMicrotask(() => void drainOrgAuditQueue(db, orgMap, normalizedOrg, queue));
    } else if (queue.pending.length === 0 && !queue.scheduled) {
      orgMap.delete(normalizedOrg);
    }
  }
}

function enqueueCoalescedAudit(db: Executor, normalizedOrg: string, items: PreparedAuditItem[]): Promise<void> {
  let orgMap = orgQueuesByDb.get(db);
  if (!orgMap) {
    orgMap = new Map();
    orgQueuesByDb.set(db, orgMap);
  }
  let queue = orgMap.get(normalizedOrg);
  if (!queue) {
    queue = { pending: [], scheduled: false, inFlight: false };
    orgMap.set(normalizedOrg, queue);
  }
  const activeOrgMap = orgMap;
  const activeQueue = queue;
  return new Promise<void>((resolve, reject) => {
    activeQueue.pending.push({ items, resolve, reject });
    if (!activeQueue.inFlight && !activeQueue.scheduled) {
      activeQueue.scheduled = true;
      queueMicrotask(() => void drainOrgAuditQueue(db, activeOrgMap, normalizedOrg, activeQueue));
    }
  });
}

/**
 * Appends to the org's audit log (in the caller's transaction when given one, else in one of its own), chained: under
 * the workspace's advisory lock it reads the head and writes the next place with its hash (`audit-chain.ts`). The lock
 * is held until the caller's transaction ends, so write audit rows late in a long transaction.
 */
export function recordAudit(db: Executor, input: AuditEntry) {
  return recordAuditBatch(db, input.orgId, [input]);
}

/** A single multi-row insert keeps the workspace's audit entries consecutive and in input order. */
export async function recordAuditBatch(db: Executor, orgId: string, entries: Omit<AuditEntry, "orgId">[]) {
  if (entries.length === 0) return;
  // Normalize UUIDs and JSON as they will be read back from PostgreSQL before hashing.
  const normalizedOrg = uuidCase(orgId);
  const operationId = currentAuditOperation();
  const prepared: PreparedAuditItem[] = entries.map((input) => {
    const entry = attributed({
      ...input,
      orgId: normalizedOrg,
      runId: input.runId ? uuidCase(input.runId) : input.runId,
      channelId: input.channelId ? uuidCase(input.channelId) : input.channelId,
    });
    const details = JSON.parse(JSON.stringify(entry.details ?? {})) as Record<string, unknown>;
    return { entry, details, operationId };
  });
  if (isTransaction(db) || typeof (db as { transaction?: unknown }).transaction !== "function") {
    await writePreparedAuditRows(db, normalizedOrg, prepared);
  } else {
    await enqueueCoalescedAudit(db, normalizedOrg, prepared);
  }
  if (operationId) for (let i = 0; i < prepared.length; i++) countInOperation();
}

/**
 * A change to one of the installation's own secrets (`instance_secrets`): every workspace works with it, so each
 * workspace's log says who changed it.
 */
export async function auditEveryOrg(
  tx: Executor,
  secret: string,
  actor: AuditEntry["actor"],
  action: string,
  details: Record<string, unknown>,
) {
  const orgs = await tx.select({ id: schema.organizations.id }).from(schema.organizations);
  // Every workspace's lock, taken in a fixed order before the first row (doug-0152): never crosswise with another.
  await lockAuditChains(
    tx,
    orgs.map((o) => o.id),
  );
  for (const org of orgs) {
    await recordAudit(tx, { orgId: org.id, actor, action, target: { type: "instance_secret", id: secret }, details });
  }
}
