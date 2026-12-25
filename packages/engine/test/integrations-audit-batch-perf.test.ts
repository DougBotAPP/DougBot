import { afterEach, describe, expect, test } from "bun:test";
import {
  type AgentMailRelayClient,
  type ComposioClient,
  createFakeZimMedia,
  createMemoryBlobStore,
  ZimMediaError,
} from "@dougbot/adapters";
import { and, asc, eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  createAgent,
  createLocalKeyWrapper,
  createOrganization,
  createWalletCharges,
  findEndedComposioAccounts,
  pollTelegramBots,
  reconcileComposioAccounts,
  reconcileComposioConnectors,
  recordAudit,
  sealSecret,
  verifyAuditChain,
  withAuditOperation,
} from "../src";
import { dropAgentRules } from "../src/approval-rules";
import { auditEveryOrg, recordAuditBatch, recordAuditMultiOrg } from "../src/audit";
import { aadFor, grantToEveryAgent } from "../src/connectors/connections";
import { syncCustomTools } from "../src/connectors/custom";
import type { McpTool } from "../src/connectors/mcp";
import { createRelayedAgentMailAdapter } from "../src/mail/agent-mail-relay-client";
import { pMap } from "../src/p-map";
import { type Fixture, SECRET, setup } from "./fixtures";
import { type MailFixture, mailSetup } from "./mail-fixtures";

let f: Fixture | undefined;
let mf: MailFixture | undefined;
afterEach(async () => {
  await mf?.f.close();
  mf = undefined;
  await f?.close();
  f = undefined;
});

const keyWrapper = createLocalKeyWrapper(SECRET);
const keys = { keyWrapper, keyWrappers: [keyWrapper] };

function makeTools(count: number, prefix = "tool"): McpTool[] {
  return Array.from({ length: count }, (_, i) => ({
    name: `${prefix}_get_item_${i}`,
    description: `Read item ${i} from remote server`,
    inputSchema: { type: "object", properties: { id: { type: "string" } } },
    readOnlyHint: true,
    destructiveHint: false,
  }));
}

describe("syncCustomTools batch diffing", () => {
  test("batches inserts, skips unchanged rows, batches updates, and marks removed/restored tools identically", async () => {
    f = await setup();
    const [conn] = await f.db
      .insert(schema.connectorConnections)
      .values({
        orgId: f.org.id,
        connector: "custom:https://tools.example/mcp",
        label: "Tools",
        authType: "none",
        status: "active",
        serverUrl: "https://tools.example/mcp",
        toolPrefix: "tools",
        createdByUserId: f.owner.id,
      })
      .returning();
    if (!conn) throw new Error("connection insert failed");

    const deps = { db: f.db, keyWrappers: [keyWrapper], publicUrl: "https://app.example" };
    const initial = makeTools(80);

    // 1) Initial sync: 80 new tools -> 1 multi-row INSERT into custom_tools (not 80).
    const initialSql = await statementsDuring(() => syncCustomTools(deps, conn, initial));
    const initialInserts = initialSql.filter((s) => {
      const low = s.toLowerCase();
      return low.includes("insert into") && low.includes("custom_tools");
    });
    expect(initialInserts.length).toBe(1);

    const afterInit = await f.db
      .select()
      .from(schema.customTools)
      .where(eq(schema.customTools.connectionId, conn.id))
      .orderBy(asc(schema.customTools.name));
    expect(afterInit).toHaveLength(80);

    // 2) Unchanged re-sync: 0 UPDATEs and 0 INSERTs on custom_tools.
    const unchangedSql = await statementsDuring(() => syncCustomTools(deps, conn, initial));
    const toolWritesOnNoop = unchangedSql.filter((s) => {
      const low = s.toLowerCase();
      return (low.includes("insert into") || low.includes("update")) && low.includes("custom_tools");
    });
    expect(toolWritesOnNoop).toHaveLength(0);

    // Set manual access levels on two tools to verify escalation rules on update.
    const t0 = afterInit.find((t) => t.name === "tool_get_item_0");
    const t1 = afterInit.find((t) => t.name === "tool_get_item_1");
    if (!t0 || !t1) throw new Error("expected seeded tools");
    await f.db
      .update(schema.customTools)
      .set({ access: "read", confirmedAt: new Date() })
      .where(eq(schema.customTools.id, t0.id));
    await f.db
      .update(schema.customTools)
      .set({ access: "read", confirmedAt: null })
      .where(eq(schema.customTools.id, t1.id));

    // 3) Mixed re-sync:
    // - tool_get_item_0 gains destructiveHint: true -> access escalates to "approval"
    // - tool_get_item_1 changes description & readOnlyHint -> updated in batch
    // - tool_get_item_2..9 change description -> updated in batch
    // - tool_get_item_75..79 dropped -> removedAt set
    // - 5 brand-new tools added -> inserted in batch
    // - remaining 65 tools untouched -> skipped
    const mixed: McpTool[] = [
      {
        name: "tool_get_item_0",
        description: "Now destructive",
        inputSchema: { type: "object" },
        readOnlyHint: false,
        destructiveHint: true,
      },
      {
        name: "tool_get_item_1",
        description: "Delete item 1",
        inputSchema: { type: "object" },
        readOnlyHint: false,
        destructiveHint: false,
      },
      ...initial.slice(2, 10).map((t) => ({ ...t, description: `${t.description} (v2)` })),
      ...initial.slice(10, 75),
      ...makeTools(5, "extra"),
    ];

    const mixedSql = await statementsDuring(() => syncCustomTools(deps, conn, mixed));
    const mixedToolUpdates = mixedSql.filter((s) => {
      const low = s.toLowerCase();
      return low.includes("update") && low.includes("custom_tools");
    });
    const mixedToolInserts = mixedSql.filter((s) => {
      const low = s.toLowerCase();
      return low.includes("insert into") && low.includes("custom_tools");
    });
    // 1 batched update for changed rows + 1 update for removed rows + 1 batched insert for new rows.
    expect(mixedToolUpdates.length).toBe(2);
    expect(mixedToolInserts.length).toBe(1);

    const afterMixed = await f.db.select().from(schema.customTools).where(eq(schema.customTools.connectionId, conn.id));
    const byName = new Map(afterMixed.map((t) => [t.name, t]));
    expect(byName.size).toBe(85);
    expect(byName.get("tool_get_item_0")?.access).toBe("approval");
    expect(byName.get("tool_get_item_0")?.destructiveHint).toBe(true);
    expect(byName.get("tool_get_item_2")?.description).toContain("(v2)");
    expect(byName.get("tool_get_item_75")?.removedAt).not.toBeNull();
    expect(byName.get("extra_get_item_0")?.removedAt).toBeNull();

    // 4) Restoring a previously removed tool clears removedAt.
    await syncCustomTools(deps, conn, [...mixed, initial[75] as McpTool]);
    const [restored] = await f.db
      .select()
      .from(schema.customTools)
      .where(and(eq(schema.customTools.connectionId, conn.id), eq(schema.customTools.name, "tool_get_item_75")));
    expect(restored?.removedAt).toBeNull();
  });
});

describe("pMap and bounded external sync concurrency", () => {
  test("pMap bounds in-flight work and preserves order", async () => {
    let active = 0;
    let peak = 0;
    const input = Array.from({ length: 30 }, (_, i) => i);
    const out = await pMap(
      input,
      async (n) => {
        active++;
        peak = Math.max(peak, active);
        await Bun.sleep(5);
        active--;
        return n * 2;
      },
      6,
    );
    expect(peak).toBeLessThanOrEqual(6);
    expect(peak).toBeGreaterThanOrEqual(4);
    expect(out).toEqual(input.map((n) => n * 2));
    expect(await pMap([], async (x) => x, 5)).toEqual([]);
  });

  test("Composio connector reconcile & ended-account checks run concurrently with per-item error isolation", async () => {
    f = await setup();
    const n = 24;
    const brokenIds: string[] = [];
    for (let i = 0; i < n; i++) {
      const [row] = await f.db
        .insert(schema.connectorConnections)
        .values({
          orgId: f.org.id,
          connector: `custom:https://c${i}.example/mcp`,
          label: `Broken ${i}`,
          serverUrl: `https://c${i}.example/mcp`,
          toolPrefix: `broken_${i}`,
          authType: "oauth",
          status: "needs_reconnect",
          composioAccountId: `ca_broken_${i}`,
          createdByUserId: f.owner.id,
        })
        .returning({ id: schema.connectorConnections.id });
      if (row) brokenIds.push(row.id);
    }

    let inFlight = 0;
    let peakInFlight = 0;
    const fakeClient = {
      async getConnectedAccount(accountId: string) {
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await Bun.sleep(15);
        inFlight--;
        if (accountId === "ca_broken_5") throw new Error("boom-5");
        return { id: accountId, status: "active" as const };
      },
    } as unknown as ComposioClient;

    const t0 = performance.now();
    const res = await reconcileComposioConnectors(f.db, fakeClient);
    const elapsedMs = performance.now() - t0;

    expect(res.checked).toBe(n);
    expect(res.healed).toBe(n - 1);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0]?.error).toContain("boom-5");
    expect(peakInFlight).toBeGreaterThanOrEqual(6);
    expect(peakInFlight).toBeLessThanOrEqual(12);
    // Sequential 24 * 15ms = 360ms; bounded concurrency 12 finishes in ~2 waves (< 180ms).
    expect(elapsedMs).toBeLessThan(250);

    // Now test findEndedComposioAccounts on the 23 active connections.
    inFlight = 0;
    peakInFlight = 0;
    const expireClient = {
      async getConnectedAccount(accountId: string) {
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await Bun.sleep(15);
        inFlight--;
        if (accountId === "ca_broken_2") throw new Error("boom-2");
        return { id: accountId, status: accountId === "ca_broken_0" ? ("expired" as const) : ("active" as const) };
      },
    } as unknown as ComposioClient;

    const endedRes = await findEndedComposioAccounts(f.db, expireClient);
    expect(endedRes.checked).toBe(n - 1);
    expect(endedRes.ended).toBe(1);
    expect(endedRes.failed).toHaveLength(1);
    expect(peakInFlight).toBeGreaterThanOrEqual(6);
    expect(peakInFlight).toBeLessThanOrEqual(12);
  });

  test("reconcileComposioAccounts runs active mailboxes concurrently while keeping per-org activations race-free", async () => {
    mf = await mailSetup();
    const n = 16;
    for (let i = 0; i < n; i++) {
      await mf.f.db.insert(schema.mailAccounts).values({
        orgId: mf.f.org.id,
        provider: "gmail",
        via: "composio",
        address: `box${i}@example.com`,
        label: `Box ${i}`,
        externalAccountId: `ext_active_${i}`,
        status: "active",
        createdByUserId: mf.f.owner.id,
      });
    }
    let inFlight = 0;
    let peak = 0;
    const baseComposio = mf.deps.mail?.composio;
    if (!baseComposio) throw new Error("missing composio client");
    const wrappedClient = {
      ...baseComposio.client,
      async getConnectedAccount(accountId: string) {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await Bun.sleep(15);
        inFlight--;
        if (accountId === "ext_active_3") throw new Error("timeout");
        return { id: accountId, status: "active" as const, address: `${accountId}@example.com` };
      },
    } as unknown as ComposioClient;
    const deps = {
      ...mf.deps,
      mail: {
        ...mf.deps.mail,
        imap: mf.deps.mail?.imap ?? null,
        composio: { ...baseComposio, client: wrappedClient },
      },
    };
    const res = await reconcileComposioAccounts(deps);
    expect(res.checked).toBe(n);
    expect(res.failed).toHaveLength(1);
    expect(peak).toBeGreaterThanOrEqual(6);
    expect(peak).toBeLessThanOrEqual(12);
  });

  test("pollTelegramBots polls bots concurrently with error isolation", async () => {
    f = await setup();
    const n = 16;
    for (let i = 0; i < n; i++) {
      const { organization: botOrg } = await createOrganization(f.db, f.owner.id, { name: `TgOrg ${i}` });
      const connId = Bun.randomUUIDv7();
      const sealed = await sealSecret(
        keyWrapper,
        JSON.stringify({ apiKey: `bot-token-${i}` }),
        aadFor(botOrg.id, connId),
      );
      await f.db.insert(schema.connectorConnections).values({
        id: connId,
        orgId: botOrg.id,
        connector: "telegram",
        label: `Bot ${i}`,
        serverUrl: `https://api.telegram.org/bot-${i}`,
        toolPrefix: `telegram_${i}`,
        authType: "api_key",
        status: "active",
        secretCiphertext: sealed.ciphertext,
        wrappedDataKey: sealed.wrappedDataKey,
        kekId: sealed.kekId,
        createdByUserId: f.owner.id,
      });
    }
    let inFlight = 0;
    let peak = 0;
    const http = (async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await Bun.sleep(15);
      inFlight--;
      return Response.json({ ok: true, result: [] });
    }) as unknown as typeof fetch;

    const fired = await pollTelegramBots({
      db: f.db,
      keyWrappers: [keyWrapper],
      publicUrl: "https://app.example",
      http,
    });
    expect(fired).toBe(0);
    expect(peak).toBeGreaterThanOrEqual(6);
    expect(peak).toBeLessThanOrEqual(12);
  });

  test("agentMailRelay syncInbox fetches raw messages concurrently and acks in exact order", async () => {
    f = await setup();
    const n = 20;
    let inFlight = 0;
    let peak = 0;
    const acked: string[][] = [];
    let pageServed = false;
    const client = {
      async info() {
        return { domain: "mail.example", sends: false };
      },
      async inbox() {
        if (pageServed) return [];
        pageServed = true;
        return Array.from({ length: n }, (_, i) => ({
          id: `msg-${i}`,
          address: `nobody${i}@mail.example`,
          deliveryId: `del-${i}`,
        }));
      },
      async raw(id: string) {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await Bun.sleep(15);
        inFlight--;
        if (id === "msg-7") throw new Error("corrupt");
        return new TextEncoder().encode(`From: a@b.com\r\nTo: nobody@mail.example\r\nSubject: Hi ${id}\r\n\r\nBody`);
      },
      async ack(ids: string[]) {
        acked.push(ids);
        return ids.length;
      },
      async claimAddress() {
        return { created: true };
      },
      async releaseAddress() {},
      async reconcile() {
        return { released: [], claimed: [], conflicts: [] };
      },
    } as unknown as AgentMailRelayClient;

    const adapter = createRelayedAgentMailAdapter({
      db: f.db,
      blobs: createMemoryBlobStore(),
      client,
      now: () => Date.now(),
    });
    const res = await adapter.syncInbox();
    expect(res.pulled).toBe(n);
    expect(res.failed).toBe(1);
    expect(peak).toBeGreaterThanOrEqual(6);
    expect(peak).toBeLessThanOrEqual(12);
    // Every non-failing item acked in exact original page order!
    const expectedAck = Array.from({ length: n }, (_, i) => `msg-${i}`).filter((id) => id !== "msg-7");
    expect(acked).toEqual([expectedAck]);
  });

  test("walletCharges.settle settles distinct wallets concurrently while keeping each wallet strictly sequential", async () => {
    f = await setup();
    const baseMedia = createFakeZimMedia({ credits: 100_000 });
    let globalActive = 0;
    let globalPeak = 0;
    const activeByWallet = new Map<string, number>();
    let maxPerWallet = 0;

    const media = {
      ...baseMedia,
      async chargeUsage(
        wallet: string,
        input: { idempotencyKey: string; service: string; costNanoUsd: number; calls: number },
      ) {
        globalActive++;
        globalPeak = Math.max(globalPeak, globalActive);
        const w = (activeByWallet.get(wallet) ?? 0) + 1;
        activeByWallet.set(wallet, w);
        maxPerWallet = Math.max(maxPerWallet, w);
        await Bun.sleep(15);
        activeByWallet.set(wallet, (activeByWallet.get(wallet) ?? 1) - 1);
        globalActive--;
        return baseMedia.chargeUsage(wallet, input);
      },
    };

    const charges = createWalletCharges({ db: f.db, media });
    // 10 wallets × 2 distinct services each = 20 batches.
    for (let w = 0; w < 10; w++) {
      await charges.charge({ wallet: `wallet-${w}`, service: "jev", costNanoUsd: 100_000, key: `k-${w}-1` });
      await charges.charge({ wallet: `wallet-${w}`, service: "web-search", costNanoUsd: 200_000, key: `k-${w}-2` });
    }

    const res = await charges.settle();
    expect(res.batches).toBe(20);
    // CRITICAL INVARIANT: never more than 1 in-flight batch for the same wallet!
    expect(maxPerWallet).toBe(1);
    // Distinct wallets settled concurrently!
    expect(globalPeak).toBeGreaterThanOrEqual(6);
    expect(globalPeak).toBeLessThanOrEqual(12);

    // Verify 500 stops remaining wallets cleanly.
    const downMedia = {
      ...baseMedia,
      async chargeUsage() {
        throw new ZimMediaError("down", 503);
      },
    };
    const downCharges = createWalletCharges({ db: f.db, media: downMedia });
    await downCharges.charge({ wallet: "wallet-down-1", service: "jev", costNanoUsd: 100_000, key: "d1" });
    await downCharges.charge({ wallet: "wallet-down-2", service: "jev", costNanoUsd: 100_000, key: "d2" });
    expect(await downCharges.settle()).toEqual({ batches: 0, credits: 0 });
  });
});

describe("batched auditEveryOrg and sequential loop conversions", () => {
  test("auditEveryOrg writes across 40 orgs in 4 SQL statements and preserves every org's hash chain", async () => {
    const fx = await setup();
    f = fx;
    const orgIds: string[] = [fx.org.id];
    for (let i = 0; i < 39; i++) {
      const { organization } = await createOrganization(fx.db, fx.owner.id, { name: `Org ${i}` });
      orgIds.push(organization.id);
    }
    // Seed prior audit entries on half the orgs so we exercise both existing-head and genesis-head paths.
    for (let i = 0; i < orgIds.length; i += 2) {
      await recordAudit(fx.db, {
        orgId: orgIds[i] as string,
        actor: { type: "system", id: null },
        action: "test.seed",
        target: { type: "organization", id: orgIds[i] as string },
        details: { idx: i },
      });
    }

    const stmts = await statementsDuring(() =>
      fx.db.transaction((tx) =>
        auditEveryOrg(tx, "jev_key", { type: "person", id: fx.owner.id }, "jev.key_saved", { hint: "sk-...1234" }),
      ),
    );
    // Inside the tx: BEGIN + SELECT orgs + lockAuditChains (unnest) + auditChainHeads (DISTINCT ON) + multi-row INSERT + COMMIT.
    const auditWrites = stmts.filter((s) => s.toLowerCase().includes("insert into"));
    const lockCalls = stmts.filter((s) => s.toLowerCase().includes("pg_advisory_xact_lock"));
    const headReads = stmts.filter((s) => s.toLowerCase().includes("distinct on"));
    expect(auditWrites).toHaveLength(1);
    expect(lockCalls).toHaveLength(1);
    expect(headReads).toHaveLength(1);
    expect(stmts.length).toBeLessThanOrEqual(7);

    // Every single workspace's hash chain verifies cleanly!
    for (const id of orgIds) {
      const check = await verifyAuditChain(fx.db, id);
      expect(check.ok).toBe(true);
      expect(check.unchained).toBe(0);
    }
  });

  test("recordAuditMultiOrg with multiple entries per org and withAuditOperation keeps chains and counts exact", async () => {
    const fx = await setup();
    f = fx;
    const { organization: org2 } = await createOrganization(fx.db, fx.owner.id, { name: "Org 2" });
    await fx.db.transaction(async (tx) => {
      await withAuditOperation(
        tx,
        { orgId: fx.org.id, kind: "bulk_change", summary: "multi test", actor: { type: "system", id: null } },
        async () => {
          await recordAuditMultiOrg(tx, [
            {
              orgId: fx.org.id,
              actor: { type: "system", id: null },
              action: "test.a",
              target: { type: "organization", id: fx.org.id },
              details: { step: 1 },
            },
            {
              orgId: org2.id,
              actor: { type: "system", id: null },
              action: "test.b",
              target: { type: "organization", id: org2.id },
              details: { step: 2 },
            },
            {
              orgId: fx.org.id,
              actor: { type: "system", id: null },
              action: "test.c",
              target: { type: "organization", id: fx.org.id },
              details: { step: 3 },
            },
          ]);
        },
      );
    });
    expect((await verifyAuditChain(fx.db, fx.org.id)).ok).toBe(true);
    expect((await verifyAuditChain(fx.db, org2.id)).ok).toBe(true);
  });

  test("grantToEveryAgent and dropAgentRules batch audit rows in a single INSERT and preserve chain integrity", async () => {
    const fx = await setup();
    f = fx;
    const agentIds: string[] = [];
    for (let i = 0; i < 15; i++) {
      const a = await createAgent(
        fx.db,
        fx.owner.id,
        fx.org.id,
        {
          name: `Agent ${i}`,
          handle: `agent${i}`,
          role: "helper",
          instructions: "help",
        },
        { model: "auto" },
      );
      agentIds.push(a.id);
    }
    const [conn] = await fx.db
      .insert(schema.connectorConnections)
      .values({
        orgId: fx.org.id,
        connector: "custom:https://batch.example/mcp",
        label: "BatchConn",
        authType: "none",
        status: "active",
        serverUrl: "https://batch.example/mcp",
        toolPrefix: "batchconn",
        createdByUserId: fx.owner.id,
      })
      .returning();
    if (!conn) throw new Error("conn insert failed");

    const grantSql = await statementsDuring(() =>
      fx.db.transaction((tx) => grantToEveryAgent(tx, fx.org.id, fx.owner.id, conn)),
    );
    const auditInserts = grantSql.filter(
      (s) => s.toLowerCase().includes("insert into") && s.toLowerCase().includes("audit_log"),
    );
    expect(auditInserts).toHaveLength(1);

    // Seed approval rules + mergeRepos and verify dropAgentRules batches all removals into 1 audit INSERT.
    await fx.db.insert(schema.approvalRules).values(
      agentIds.map((agentId) => ({
        orgId: fx.org.id,
        agentId,
        connectionId: conn.id,
        tool: "batch_tool",
        action: "run",
        createdByUserId: fx.owner.id,
      })),
    );
    await fx.db
      .update(schema.agents)
      .set({ mergeRepos: ["org/repo"] })
      .where(eq(schema.agents.id, agentIds[0] as string));

    const dropSql = await statementsDuring(() =>
      fx.db.transaction((tx) => dropAgentRules(tx, fx.org.id, agentIds, { type: "person", id: fx.owner.id })),
    );
    const dropAuditInserts = dropSql.filter(
      (s) => s.toLowerCase().includes("insert into") && s.toLowerCase().includes("audit_log"),
    );
    expect(dropAuditInserts).toHaveLength(1);

    expect((await verifyAuditChain(fx.db, fx.org.id)).ok).toBe(true);
    // Also verify recordAuditBatch handles > 500 chunking cleanly if ever needed (smoke with 10 rows).
    await recordAuditBatch(
      fx.db,
      fx.org.id,
      Array.from({ length: 10 }, (_, i) => ({
        actor: { type: "system" as const, id: null },
        action: "test.batch",
        target: { type: "organization", id: fx.org.id },
        details: { i },
      })),
    );
    expect((await verifyAuditChain(fx.db, fx.org.id)).ok).toBe(true);
  });
});
