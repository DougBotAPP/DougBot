import { type Executor, schema } from "@dougbot/db";
import {
  attributed,
  auditChainHeads,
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

/**
 * Appends to the org's audit log (in the caller's transaction when given one, else in one of its own), chained: under
 * the workspace's advisory lock it reads the head and writes the next place with its hash (`audit-chain.ts`). The lock
 * is held until the caller's transaction ends, so write audit rows late in a long transaction.
 */
export function recordAudit(db: Executor, input: AuditEntry) {
  return recordAuditBatch(db, input.orgId, [input]);
}

const AUDIT_INSERT_BATCH = 500;

/** A single multi-row insert keeps the workspace's audit entries consecutive and in input order. */
export async function recordAuditBatch(db: Executor, orgId: string, entries: Omit<AuditEntry, "orgId">[]) {
  if (entries.length === 0) return;
  // Normalize UUIDs and JSON as they will be read back from PostgreSQL before hashing.
  const normalizedOrg = uuidCase(orgId);
  const prepared = entries.map((input) => {
    const entry = attributed({
      ...input,
      orgId: normalizedOrg,
      runId: input.runId ? uuidCase(input.runId) : input.runId,
      channelId: input.channelId ? uuidCase(input.channelId) : input.channelId,
    });
    const details = JSON.parse(JSON.stringify(entry.details ?? {})) as Record<string, unknown>;
    return { entry, details };
  });
  const operationId = currentAuditOperation();
  const write = async (tx: Executor) => {
    const head = await lockAndAuditChainHead(tx, normalizedOrg);
    let seq = head?.seq ?? 0;
    let prevHash = head?.hash ?? GENESIS_HASH;
    const now = new Date();
    const values = prepared.map(({ entry, details }) => {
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
    for (let i = 0; i < values.length; i += AUDIT_INSERT_BATCH) {
      await tx.insert(schema.auditLog).values(values.slice(i, i + AUDIT_INSERT_BATCH));
    }
  };
  if (isTransaction(db)) await write(db);
  else await db.transaction(write);
  if (operationId) for (let i = 0; i < prepared.length; i++) countInOperation();
}

/**
 * Appends audit rows spanning one or more workspaces in a single lock acquisition (`lockAuditChains`), one head
 * lookup (`auditChainHeads`), and one multi-row insert, keeping each workspace's hash chain exact and in input order.
 */
export async function recordAuditMultiOrg(db: Executor, entries: AuditEntry[]) {
  if (entries.length === 0) return;
  const prepared = entries.map((input) => {
    const normalizedOrg = uuidCase(input.orgId);
    const entry = attributed({
      ...input,
      orgId: normalizedOrg,
      runId: input.runId ? uuidCase(input.runId) : input.runId,
      channelId: input.channelId ? uuidCase(input.channelId) : input.channelId,
    });
    const details = JSON.parse(JSON.stringify(entry.details ?? {})) as Record<string, unknown>;
    return { entry, details };
  });
  const orgIds = [...new Set(prepared.map((p) => p.entry.orgId))];
  const operationId = currentAuditOperation();
  const write = async (tx: Executor) => {
    // Every workspace's lock, taken in a fixed order before the first row (doug-0152): never crosswise with another.
    await lockAuditChains(tx, orgIds);
    const heads = await auditChainHeads(tx, orgIds);
    const state = new Map<string, { seq: number; prevHash: string }>();
    const now = new Date();
    const values = prepared.map(({ entry, details }) => {
      let cur = state.get(entry.orgId);
      if (!cur) {
        const head = heads.get(entry.orgId);
        cur = { seq: head?.seq ?? 0, prevHash: head?.hash ?? GENESIS_HASH };
        state.set(entry.orgId, cur);
      }
      cur.seq++;
      const row = {
        id: Bun.randomUUIDv7(),
        orgId: entry.orgId,
        seq: cur.seq,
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
      const hash = auditRowHash(row, cur.prevHash);
      const out = { ...row, prevHash: cur.prevHash, hash };
      cur.prevHash = hash;
      return out;
    });
    for (let i = 0; i < values.length; i += AUDIT_INSERT_BATCH) {
      await tx.insert(schema.auditLog).values(values.slice(i, i + AUDIT_INSERT_BATCH));
    }
  };
  if (isTransaction(db)) await write(db);
  else await db.transaction(write);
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
  if (orgs.length === 0) return;
  await recordAuditMultiOrg(
    tx,
    orgs.map((org) => ({
      orgId: org.id,
      actor,
      action,
      target: { type: "instance_secret", id: secret },
      details,
    })),
  );
}
