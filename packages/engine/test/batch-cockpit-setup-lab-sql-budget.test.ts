import { afterEach, describe, expect, test } from "bun:test";
import { ACCOUNTS_PROTOCOL, OPENCODE_PROTOCOL } from "@dougbot/adapters";
import { type Database, eq, inArray, schema } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import {
  applyAgentSetup,
  applyLabPath,
  batchSetAiCockpit,
  clearCaches,
  createAgentGroup,
  createOrganization,
  createRole,
  enableCaches,
  listAgentGroups,
  listRoles,
  pickerModels,
  reorderRoles,
  setLabPath,
  setLabPathSetting,
  updateAgentGroup,
  verifyAuditChain,
} from "../src";
import { addMember, addUser } from "./fixtures";

interface SqlProbe {
  queries: number;
  writes: number;
  savepoints: number;
  reset(): void;
  restore(): void;
}

function instrumentPglite(db: Database): SqlProbe {
  const client = (
    db as unknown as {
      $client: {
        query: (...args: unknown[]) => Promise<unknown>;
        exec: (...args: unknown[]) => Promise<unknown>;
        transaction: <T>(
          cb: (tx: {
            query: (...args: unknown[]) => Promise<unknown>;
            exec: (...args: unknown[]) => Promise<unknown>;
          }) => Promise<T>,
        ) => Promise<T>;
      };
    }
  ).$client;
  let queries = 0;
  let writes = 0;
  let savepoints = 0;

  const inspectSql = (text: unknown) => {
    queries++;
    if (typeof text !== "string") return;
    if (/^\s*(insert|update|delete)\b/i.test(text)) writes++;
    if (/\bsavepoint\b/i.test(text)) savepoints++;
  };

  const origQuery = client.query.bind(client);
  const origExec = client.exec.bind(client);
  const origTx = client.transaction.bind(client);

  client.query = (...args: unknown[]) => {
    inspectSql(args[0]);
    return origQuery(...args);
  };
  client.exec = (...args: unknown[]) => {
    inspectSql(args[0]);
    return origExec(...args);
  };
  client.transaction = async <T>(cb: (tx: never) => Promise<T>) => {
    queries++; // BEGIN
    try {
      return await origTx(async (tx) => {
        const txQuery = tx.query.bind(tx);
        const txExec = tx.exec.bind(tx);
        const wrapped = Object.create(tx, {
          query: {
            value: (...args: unknown[]) => {
              inspectSql(args[0]);
              return txQuery(...args);
            },
          },
          exec: {
            value: (...args: unknown[]) => {
              inspectSql(args[0]);
              return txExec(...args);
            },
          },
        });
        return await cb(wrapped as never);
      });
    } finally {
      queries++; // COMMIT / ROLLBACK
    }
  };

  return {
    get queries() {
      return queries;
    },
    get writes() {
      return writes;
    },
    get savepoints() {
      return savepoints;
    },
    reset() {
      queries = 0;
      writes = 0;
      savepoints = 0;
    },
    restore() {
      client.query = origQuery;
      client.exec = origExec;
      client.transaction = origTx;
    },
  };
}

let closeDb: (() => Promise<void>) | undefined;
let probe: SqlProbe | undefined;

afterEach(async () => {
  enableCaches(false);
  clearCaches();
  probe?.restore();
  probe = undefined;
  await closeDb?.();
  closeDb = undefined;
});

async function seedWorld(agentCount = 25) {
  const t = await createTestDatabase();
  closeDb = t.close;
  const db = t.db;
  const owner = await addUser(db, "owner");
  const { organization: org } = await createOrganization(db, owner.id, { name: "Budget Org" });
  const member = await addMember(db, org.id, "member", "member");
  const [mac] = await db
    .insert(schema.machines)
    .values({
      orgId: org.id,
      name: "Workstation",
      tokenHash: "tok-ws",
      online: true,
      lastSeenAt: new Date(),
      protocol: Math.max(ACCOUNTS_PROTOCOL, OPENCODE_PROTOCOL),
      execAllowed: true,
      pairedByUserId: owner.id,
      executors: {
        claude: { version: "2.1.304", loggedIn: true },
        opencode: { version: "1.19.5" },
        detectedAt: new Date().toISOString(),
      },
    })
    .returning();
  const [pc] = await db
    .insert(schema.machines)
    .values({
      orgId: org.id,
      name: "Other PC",
      tokenHash: "tok-pc",
      online: true,
      lastSeenAt: new Date(),
      protocol: ACCOUNTS_PROTOCOL,
      execAllowed: true,
      pairedByUserId: owner.id,
      executors: { claude: { version: "2.1.304", loggedIn: true }, detectedAt: new Date().toISOString() },
    })
    .returning();
  if (!mac || !pc) throw new Error("expected machines");
  const sharedAccountId = crypto.randomUUID();
  const singleAccountId = crypto.randomUUID();
  await db.insert(schema.machineAccounts).values([
    {
      id: sharedAccountId,
      orgId: org.id,
      machineId: mac.id,
      kind: "claude_code",
      label: "Claude Shared",
      status: "active",
      createdBy: owner.id,
      shared: true,
      serves: "everyone",
    },
    {
      id: singleAccountId,
      orgId: org.id,
      machineId: mac.id,
      kind: "claude_code",
      label: "Claude Single",
      status: "active",
      createdBy: owner.id,
      shared: false,
      serves: "owner",
    },
  ]);
  const [dsCred] = await db
    .insert(schema.providerCredentials)
    .values({
      orgId: org.id,
      provider: "deepseek",
      label: "DeepSeek",
      secretCiphertext: "enc",
      wrappedDataKey: "wdk",
      kekId: "local:v1",
      keyHint: "1234",
      createdByUserId: owner.id,
    })
    .returning();
  const [anthropicCred] = await db
    .insert(schema.providerCredentials)
    .values({
      orgId: org.id,
      provider: "anthropic",
      label: "Anthropic",
      secretCiphertext: "enc",
      wrappedDataKey: "wdk",
      kekId: "local:v1",
      keyHint: "5678",
      createdByUserId: owner.id,
    })
    .returning();
  if (!dsCred || !anthropicCred) throw new Error("expected credentials");

  const agentRows = await db
    .insert(schema.agents)
    .values(
      Array.from({ length: agentCount }, (_, i) => ({
        orgId: org.id,
        name: `Agent ${i}`,
        handle: `agent_${i}`,
        model: "deepseek-flash",
        credentialId: dsCred.id,
        ownerUserId: owner.id,
        machineId: mac.id,
      })),
    )
    .returning();

  probe = instrumentPglite(db);
  return {
    db,
    probe,
    owner,
    member,
    org,
    mac,
    pc,
    sharedAccountId,
    singleAccountId,
    dsCred,
    anthropicCred,
    agentIds: agentRows.map((a) => a.id),
  };
}

describe("deterministic SQL budgets and parity for batched operations", () => {
  test("batchSetAiCockpit updates 25 agents in constant SQL, skips invalid/unauthorized cleanly, and keeps audit chain valid", async () => {
    const w = await seedWorld(25);
    const missingId = crypto.randomUUID();

    w.probe.reset();
    const res = await batchSetAiCockpit({ db: w.db }, w.owner.id, w.org.id, {
      agentIds: [...w.agentIds, missingId],
      patch: {
        chat: {
          apiModel: "claude-sonnet-5-5",
          credentialId: w.anthropicCred.id,
          brain: "claude_code",
          account: w.sharedAccountId,
          model: "sonnet",
          effort: "high",
          speed: "fast",
        },
        contextTokens: 400_000,
        routineBrain: { brain: "model", model: "claude-haiku-5-5", account: null, effort: "low" },
        brainChain: { mode: "queue", followPrimary: true, end: "stop" },
      },
    });
    expect(res.updatedIds).toEqual(w.agentIds);
    expect(res.skipped).toEqual([{ agentId: missingId, reason: "not_found" }]);
    expect(w.probe.queries).toBeLessThanOrEqual(25);

    const rows = await w.db.select().from(schema.agents).where(inArray(schema.agents.id, w.agentIds));
    expect(rows).toHaveLength(25);
    for (const r of rows) {
      expect(r).toMatchObject({
        model: "claude-sonnet-5-5",
        credentialId: w.anthropicCred.id,
        brain: "claude_code",
        brainAccountId: w.sharedAccountId,
        brainModel: "sonnet",
        brainEffort: "high",
        brainSpeed: "fast",
        contextTokens: 400_000,
        routineBrain: { brain: "model", model: "claude-haiku-5-5", account: null, effort: "low" },
        brainChain: { mode: "queue", followPrimary: true, end: "stop" },
      });
    }

    // Audit log has 25 agent.updated + 25 agent.brain rows and an intact hash chain.
    const audits = await w.db.select().from(schema.auditLog).where(eq(schema.auditLog.orgId, w.org.id));
    expect(audits.filter((a) => a.action === "agent.updated")).toHaveLength(25);
    expect(audits.filter((a) => a.action === "agent.brain")).toHaveLength(25);
    expect((await verifyAuditChain(w.db, w.org.id)).ok).toBe(true);

    // Non-owner member skips all 25 agents in O(1) SQL with `agent.not_owner` (or `forbidden`).
    w.probe.reset();
    const denied = await batchSetAiCockpit({ db: w.db }, w.member.id, w.org.id, {
      agentIds: w.agentIds,
      patch: { contextTokens: 200_000 },
    });
    expect(denied.updatedIds).toEqual([]);
    expect(denied.skipped).toHaveLength(25);
    expect(denied.skipped.every((s) => s.reason === "agent.not_owner")).toBe(true);
    expect(w.probe.queries).toBeLessThanOrEqual(10);

    // Unshared single-agent account: first agent claims it, remaining 24 skip in memory as `account.in_use`.
    w.probe.reset();
    const singleRes = await batchSetAiCockpit({ db: w.db }, w.owner.id, w.org.id, {
      agentIds: w.agentIds,
      patch: { chat: { brain: "claude_code", account: w.singleAccountId } },
    });
    const firstAgentId = w.agentIds[0];
    if (!firstAgentId) throw new Error("expected agent");
    expect(singleRes.updatedIds).toEqual([firstAgentId]);
    expect(singleRes.skipped).toHaveLength(24);
    expect(singleRes.skipped.every((s) => s.reason === "account.in_use")).toBe(true);
    expect(w.probe.queries).toBeLessThanOrEqual(35);
  });

  test("applyAgentSetup preview runs purely in memory (0 writes, 0 savepoints) and apply batches in constant SQL", async () => {
    const w = await seedWorld(25);
    // Move one agent to another computer to test mixed skipped + autonomy results.
    const otherComputerAgentId = w.agentIds[24];
    if (!otherComputerAgentId) throw new Error("expected agent");
    await w.db.update(schema.agents).set({ machineId: w.pc.id }).where(eq(schema.agents.id, otherComputerAgentId));

    const setup = {
      brain: "claude_code",
      machineId: w.mac.id,
      account: w.sharedAccountId,
      model: "opus",
      effort: "high",
      contextTokens: 200_000,
      autonomy: "never",
    };

    // Preview: 0 writes, 0 savepoints, <= 12 SQL queries.
    w.probe.reset();
    const preview = await applyAgentSetup({ db: w.db }, w.owner.id, w.org.id, {
      setup,
      agentIds: w.agentIds,
      preview: true,
    });
    expect(w.probe.writes).toBe(0);
    expect(w.probe.savepoints).toBe(0);
    expect(w.probe.queries).toBeLessThanOrEqual(12);
    expect(preview.slice(0, 24).every((r) => r.status === "applied" && r.autonomy?.to === "never")).toBe(true);
    expect(preview[24]).toEqual({
      agentId: otherComputerAgentId,
      status: "skipped",
      reason: "other_computer",
      params: { computer: "Other PC" },
      autonomy: { from: "low_risk_auto", to: "never" },
    });
    // Nothing persisted during preview.
    const auditsAfterPreview = await w.db.select().from(schema.auditLog).where(eq(schema.auditLog.orgId, w.org.id));
    expect(auditsAfterPreview).toHaveLength(0);

    // Apply: 0 savepoints, <= 25 SQL queries, exact parity with preview.
    w.probe.reset();
    const applied = await applyAgentSetup({ db: w.db }, w.owner.id, w.org.id, {
      setup,
      agentIds: w.agentIds,
      preview: false,
    });
    expect(applied).toEqual(preview);
    expect(w.probe.savepoints).toBe(0);
    expect(w.probe.queries).toBeLessThanOrEqual(25);

    const auditsAfterApply = await w.db.select().from(schema.auditLog).where(eq(schema.auditLog.orgId, w.org.id));
    expect(auditsAfterApply.filter((a) => a.action === "agent.brain")).toHaveLength(24);
    expect(auditsAfterApply.filter((a) => a.action === "agent.mission_command_approval")).toHaveLength(25);
    expect((await verifyAuditChain(w.db, w.org.id)).ok).toBe(true);

    // Re-applying same setup writes 0 rows and opens 0 transactions.
    w.probe.reset();
    const same = await applyAgentSetup({ db: w.db }, w.owner.id, w.org.id, {
      setup,
      agentIds: w.agentIds.slice(0, 24),
    });
    expect(same.every((r) => r.status === "same")).toBe(true);
    expect(w.probe.writes).toBe(0);
    expect(w.probe.queries).toBeLessThanOrEqual(12);
  });

  test("applyLabPath and releaseDefaultMoves batch 25 agents in constant SQL while preserving per-agent opt-outs and manual switches", async () => {
    const w = await seedWorld(25);
    const [manualId, optedOutId, noComputerId] = w.agentIds;
    if (!manualId || !optedOutId || !noComputerId) throw new Error("expected agents");

    await setLabPath({ db: w.db }, w.owner.id, w.org.id, manualId, { on: true, acknowledge: true });
    await setLabPath({ db: w.db }, w.owner.id, w.org.id, optedOutId, { on: false });
    await w.db.update(schema.agents).set({ machineId: null }).where(eq(schema.agents.id, noComputerId));
    await setLabPathSetting({ db: w.db }, w.owner.id, w.org.id, "free", { acknowledge: true });

    w.probe.reset();
    const applied = await applyLabPath({ db: w.db }, w.owner.id, w.org.id);
    expect(applied.moved).toHaveLength(22);
    expect(applied.skipped.map((s) => [s.agentId, s.reason]).sort()).toEqual(
      [
        [optedOutId, "opted_out"],
        [noComputerId, "no_computer"],
      ].sort(),
    );
    expect(w.probe.queries).toBeLessThanOrEqual(16);

    // Turning workspace lab path off restores the 22 default-moved agents in 1 bulk UPDATE and keeps manualId on lab path.
    w.probe.reset();
    const setting = await setLabPathSetting({ db: w.db }, w.owner.id, w.org.id, "off");
    expect(setting.mode).toBe("off");
    expect(w.probe.queries).toBeLessThanOrEqual(20);

    const rows = await w.db.select().from(schema.agents).where(eq(schema.agents.orgId, w.org.id));
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(manualId)).toMatchObject({ brain: "opencode", labFrom: { via: "agent" } });
    expect(byId.get(optedOutId)).toMatchObject({ brain: "model", labOptout: true });
    for (const id of w.agentIds.slice(3)) {
      expect(byId.get(id)).toMatchObject({ brain: "model", labFrom: null, labOptout: false, cliSession: false });
    }
    expect((await verifyAuditChain(w.db, w.org.id)).ok).toBe(true);
  });

  test("reorderRoles, agent-groups (placeAgents & updateAgentGroup), and pickerModels batch in constant SQL", async () => {
    const w = await seedWorld(25);

    // 1. reorderRoles across 20 custom roles
    for (let i = 0; i < 19; i++) {
      await createRole(w.db, w.owner.id, w.org.id, { name: `Role ${i}` });
    }
    const { roles: beforeRoles } = await listRoles(w.db, w.owner.id, w.org.id);
    const customIds = beforeRoles.filter((r) => r.kind === "custom").map((r) => r.id);
    expect(customIds).toHaveLength(20);
    const reversed = [...customIds].reverse();

    w.probe.reset();
    await reorderRoles(w.db, w.owner.id, w.org.id, reversed);
    expect(w.probe.queries).toBeLessThanOrEqual(12);
    const { roles: afterRoles } = await listRoles(w.db, w.owner.id, w.org.id);
    expect(afterRoles.filter((r) => r.kind === "custom").map((r) => r.id)).toEqual(reversed);

    // 2. agent-groups: place 25 agents in 1 bulk UPDATE
    w.probe.reset();
    const createdGroups = await createAgentGroup({ db: w.db }, w.owner.id, w.org.id, {
      name: "Core",
      agentIds: w.agentIds,
    });
    expect(w.probe.queries).toBeLessThanOrEqual(16);
    expect(createdGroups[0]?.agentIds).toEqual(w.agentIds);

    // Reorder 15 groups in 1 bulk UPDATE
    for (let i = 0; i < 14; i++) {
      await createAgentGroup({ db: w.db }, w.owner.id, w.org.id, { name: `Dept ${i}` });
    }
    const allGroups = await listAgentGroups(w.db, w.owner.id, w.org.id);
    expect(allGroups).toHaveLength(15);
    const lastGroupId = allGroups.at(-1)?.id;
    if (!lastGroupId) throw new Error("expected group");
    w.probe.reset();
    const reorderedGroups = await updateAgentGroup({ db: w.db }, w.owner.id, w.org.id, lastGroupId, { index: 0 });
    expect(w.probe.queries).toBeLessThanOrEqual(14);
    expect(reorderedGroups[0]?.id).toBe(lastGroupId);

    // 3. pickerModels across 10 orgs with custom endpoints: 1 batched inArray query!
    const endpointOrgIds: string[] = [];
    for (let i = 0; i < 10; i++) {
      const { organization: epOrg } = await createOrganization(w.db, w.owner.id, { name: `EP Org ${i}` });
      endpointOrgIds.push(epOrg.id);
      await w.db.insert(schema.providerCredentials).values({
        orgId: epOrg.id,
        provider: "custom",
        label: `Ollama ${i}`,
        secretCiphertext: "enc",
        wrappedDataKey: "wdk",
        kekId: "local:v1",
        keyHint: "none",
        options: {
          endpoint: { style: "openai", baseURL: `https://ep${i}.example.test`, models: [{ id: `model-${i}` }] },
        },
        createdByUserId: w.owner.id,
      });
    }

    w.probe.reset();
    const models = await pickerModels(w.db, endpointOrgIds);
    expect(w.probe.queries).toBeLessThanOrEqual(3);
    const customIdsReturned = models.filter(([id]) => id.startsWith("custom:")).map(([id]) => id);
    expect(customIdsReturned).toHaveLength(10);
    for (let i = 0; i < 10; i++) {
      expect(customIdsReturned.some((id) => id.endsWith(`:model-${i}`))).toBe(true);
    }

    // With caches enabled, repeat pickerModels hits cache with 0 SQL!
    enableCaches(true);
    await pickerModels(w.db, endpointOrgIds);
    w.probe.reset();
    const cachedModels = await pickerModels(w.db, endpointOrgIds);
    expect(w.probe.queries).toBe(0);
    expect(cachedModels).toEqual(models);

    // Ensure audit rows from all operations in main org keep a valid hash chain.
    expect((await verifyAuditChain(w.db, w.org.id)).ok).toBe(true);
  });
});
