import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { createFakeApprovalPortal, createMemoryBlobStore } from "@dougbot/adapters";
import { countQueries, eq, rowsOf, schema, sql, tracingLogger } from "@dougbot/db";
import { createPacker, project, type RegisterRecord } from "../scripts/company-index";
import {
  agentManagerIds,
  agentManagerIdsByAgent,
  bindSession,
  CLI_UNLOAD_IDLE_MS,
  ConflictError,
  classifiedToolsByConnection,
  connectVaultSource,
  createAgent,
  createArtifact,
  createDashboard,
  createIssue,
  createOrganization,
  enqueueMany,
  ensureRightHand,
  expireAgentProposalAsks,
  FEEDBACK_UNSENT_MS,
  feedbackBlobKey,
  importMarketplaceSkill,
  importVaultCsv,
  importVaultKeys,
  linkAccountMachine,
  listAccountPersonalMachines,
  listDashboards,
  listLocalApps,
  listMachineLinks,
  orgToolCatalog,
  type PortalReadFile,
  recoverStaleRuns,
  releaseVaultKeys,
  saveDashboardLayout,
  saveLocalApp,
  sendForApproval,
  sendNewVersion,
  setOrgStanding,
  storeFeedbackFile,
  sweepFeedbackFiles,
  unloadIdleSessions,
  workspaceMachineRoster,
} from "../src";
import { askForAssessments } from "../src/ai-governance/assessments";
import { pMap } from "../src/concurrency";
import { rightHandWidgetsReady } from "../src/dashboards/refresh-fire";
import { createCompanyIndex } from "../src/people/index-reader";
import { openItemValue } from "../src/vault/seal";
import { addMember, addUser, type Fixture, setup } from "./fixtures";
import { pairMachine, RUNNER } from "./machine-fixtures";
import { runAskedBy, SOURCE_TOKEN, vaultSetup } from "./vault-fixtures";

let f: Fixture;
let closeExtra: (() => Promise<void>) | undefined;
afterEach(async () => {
  const cur = f;
  f = undefined as unknown as Fixture;
  const extra = closeExtra;
  closeExtra = undefined;
  await cur?.close();
  await extra?.();
});

const captureQueries = (out: string[]) =>
  spyOn(tracingLogger, "logQuery").mockImplementation(((...args: unknown[]) => {
    out.push(String(args[0] ?? ""));
  }) as typeof tracingLogger.logQuery);

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);

function cnpj(n: number): string {
  const base = `${String(n).padStart(8, "0")}0001`;
  const digit = (d: string) => {
    let sum = 0;
    let w = d.length - 7;
    for (const c of d) {
      sum += Number(c) * w;
      w = w === 2 ? 9 : w - 1;
    }
    const r = sum % 11;
    return r < 2 ? 0 : 11 - r;
  };
  const a = digit(base);
  return `${base}${a}${digit(base + a)}`;
}

describe("pMap bounded concurrency helper", () => {
  test("preserves exact input order, enforces concurrency cap, and throws earliest-index error cleanly", async () => {
    expect(await pMap([], 4, async (x: number) => x)).toEqual([]);

    let inFlight = 0;
    let peak = 0;
    const delays = [40, 5, 30, 10, 25, 15, 20, 1];
    const results = await pMap(delays, 3, async (ms, idx) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await Bun.sleep(ms);
      inFlight--;
      return `${idx}:${ms}`;
    });
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
    expect(results).toEqual(delays.map((ms, idx) => `${idx}:${ms}`));

    // Earliest-index error wins deterministically even if a later index rejects faster, and no trailing items start.
    const started: number[] = [];
    let running = 0;
    await expect(
      pMap([0, 1, 2, 3, 4, 5], 2, async (idx) => {
        started.push(idx);
        running++;
        try {
          if (idx === 0) {
            await Bun.sleep(25);
            throw new Error("err-0");
          }
          if (idx === 1) {
            await Bun.sleep(5);
            throw new Error("err-1");
          }
          return idx;
        } finally {
          running--;
        }
      }),
    ).rejects.toThrow("err-0");
    // Every in-flight call settled before pMap rejected, and later items never started.
    expect(running).toBe(0);
    expect(started).toEqual([0, 1]);
  });
});

describe("dashboards TOAST projection, layout batching, and rightHandWidgetsReady", () => {
  test("listDashboards omits widget spec TOAST column and saveDashboardLayout batches 20 widgets into 1 UPDATE", async () => {
    f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub, context: f.context };
    const board = await createDashboard(deps, f.owner.id, f.org.id, {
      title: "Executive",
      audience: "workspace",
      editPolicy: "owner",
    });
    const bigSpec = { kind: "kpi", value: 42, payload: "x".repeat(4000) };
    const widgetIds: string[] = [];
    const baseTime = new Date("2026-10-01T12:00:00Z");
    await f.db.insert(schema.dashboardWidgets).values(
      Array.from({ length: 20 }, (_, i) => {
        const id = Bun.randomUUIDv7();
        widgetIds.push(id);
        return {
          id,
          orgId: f.org.id,
          dashboardId: board.id,
          agentId: f.agent.id,
          title: `Widget ${i}`,
          status: "ok",
          kind: "kpi",
          format: "kpi",
          spec: bigSpec,
          position: i,
          w: (i % 2 === 0 ? 1 : 2) as 1 | 2,
          h: 1,
          refreshedAt: new Date(baseTime.getTime() + i * 1000),
        };
      }),
    );

    const capturedSql: string[] = [];
    const spy = captureQueries(capturedSql);
    let listed: Awaited<ReturnType<typeof listDashboards>>;
    try {
      listed = await listDashboards(deps, f.owner.id, f.org.id);
    } finally {
      spy.mockRestore();
    }
    const summary = listed.dashboards.find((d) => d.id === board.id);
    expect(summary?.widgetCount).toBe(20);
    expect(summary?.thumbs).toHaveLength(6);
    expect(summary?.thumbs[0]).toEqual({ agentId: f.agent.id, w: 1 });
    expect(summary?.thumbs[1]).toEqual({ agentId: f.agent.id, w: 2 });
    const widgetSelect = capturedSql.find((q) => q.includes('"dashboard_widgets"'));
    expect(widgetSelect).toBeDefined();
    expect(widgetSelect).not.toContain('"spec"');

    // Reorder all 20 widgets with fractional positions in a single batched UPDATE.
    const layoutInput = widgetIds.map((id, i) => ({
      id,
      position: 19 - i + 0.5,
      w: (i % 2 === 0 ? 2 : 1) as 1 | 2,
      h: (i % 3 === 0 ? 2 : 1) as 1 | 2,
    }));
    const layoutSql: string[] = [];
    const spyLayout = captureQueries(layoutSql);
    let updatedView: Awaited<ReturnType<typeof saveDashboardLayout>>;
    try {
      updatedView = await saveDashboardLayout(deps, f.owner.id, f.org.id, board.id, { widgets: layoutInput });
    } finally {
      spyLayout.mockRestore();
    }
    const widgetUpdates = layoutSql.filter((q) => /update\s+"dashboard_widgets"/i.test(q));
    expect(widgetUpdates).toHaveLength(1);
    expect(widgetUpdates[0]).toContain("jsonb_to_recordset");
    expect(updatedView.widgets[0]?.id).toBe(widgetIds[19]);
    expect(updatedView.widgets[0]?.layout.position).toBe(0.5);
    expect(updatedView.widgets[19]?.id).toBe(widgetIds[0]);
    expect(updatedView.widgets[19]?.layout.position).toBe(19.5);
    expect(updatedView.widgets[19]?.layout.w).toBe(2);
    expect(updatedView.widgets[19]?.layout.h).toBe(2);
  });

  test("rightHandWidgetsReady batches routines & memberships and memoizes rightHandWorkAi", async () => {
    f = await setup();
    const rhId = await ensureRightHand(f.db, f.org.id);
    if (!rhId) throw new Error("missing right hand");
    const other = await addMember(f.db, f.org.id, "member", "Bia");
    const deps = { db: f.db, pubsub: f.pubsub, context: f.context };
    const sharedBoard = await createDashboard(deps, f.owner.id, f.org.id, {
      title: "Shared",
      audience: "workspace",
      editPolicy: "owner",
    });
    const privateOtherBoard = await createDashboard(deps, other.id, f.org.id, {
      title: "Bia Private",
      audience: "private",
      editPolicy: "owner",
    });

    const visibleIds: string[] = [];
    for (let i = 0; i < 15; i++) {
      const [routine] = await f.db
        .insert(schema.routines)
        .values({
          orgId: f.org.id,
          agentId: rhId,
          name: `W-${i}`,
          prompt: "update",
          target: { type: "widget", widgetId: Bun.randomUUIDv7(), dashboardId: sharedBoard.id },
          triggerType: "schedule",
          createdByUserId: f.owner.id,
        })
        .returning();
      const [w] = await f.db
        .insert(schema.dashboardWidgets)
        .values({
          orgId: f.org.id,
          dashboardId: sharedBoard.id,
          agentId: rhId,
          title: `Failed ${i}`,
          status: "failed",
          failureCode: i % 2 === 0 ? "missing_credential" : "failing",
          createdByUserId: f.owner.id,
          routineId: routine?.id ?? null,
          spec: { kind: "kpi", value: 1, big: "y".repeat(2000) },
        })
        .returning();
      if (w) visibleIds.push(w.id);
    }
    // Hidden private board widget must not appear for owner.
    await f.db.insert(schema.dashboardWidgets).values({
      orgId: f.org.id,
      dashboardId: privateOtherBoard.id,
      agentId: rhId,
      title: "Private Failed",
      status: "failed",
      failureCode: "missing_credential",
      createdByUserId: other.id,
    });

    let credChecks = 0;
    const aiDeps = {
      db: f.db,
      ai: {
        gateway: {
          hasModelCredential: async () => {
            credChecks++;
            return true;
          },
        },
      },
    };
    const { result, queries } = await countQueries(() => rightHandWidgetsReady(aiDeps, f.org.id, f.owner.id));
    expect(result.sort()).toEqual([...visibleIds].sort());
    // 15 failed widgets with routines: batched + memoized stays O(1), far below O(N) (>100 queries).
    expect(queries).toBeLessThanOrEqual(12);
    expect(credChecks).toBeLessThanOrEqual(2);
  });
});

describe("additive partial indexes are usable by query plans", () => {
  test("dashboard_widgets_failed_idx, audit_log_annotated_org_idx, notifications_open_kind_idx are chosen by EXPLAIN", async () => {
    const fx = await setup();
    f = fx;
    const explain = async (stmt: ReturnType<typeof sql>) =>
      fx.db.transaction(async (tx) => {
        await tx.execute(sql`set local enable_seqscan = off`);
        const rows = rowsOf<{ "QUERY PLAN": unknown }>(await tx.execute(sql`explain (format json) ${stmt}`));
        return JSON.stringify(rows);
      });

    const planWidgets = await explain(
      sql`select id from dashboard_widgets where org_id = ${fx.org.id}::uuid and status = 'failed' and failure_code in ('missing_credential', 'failing')`,
    );
    expect(planWidgets).toContain("dashboard_widgets_failed_idx");

    const planAudit = await explain(sql`select distinct org_id from audit_log where action = 'audit.annotated'`);
    expect(planAudit).toContain("audit_log_annotated_org_idx");

    const planNotif = await explain(
      sql`select org_id, group_key from notifications where kind = 'agent_question' and done_at is null and org_id = ${fx.org.id}::uuid`,
    );
    expect(planNotif).toContain("notifications_open_kind_idx");
  });
});

describe("outbox enqueueMany and sweep batching", () => {
  test("enqueueMany deduplicates existing & in-batch keys, unloadIdleSessions & recoverStaleRuns batch inserts", async () => {
    f = await setup();
    const first = await enqueueMany(f.db, [
      { orgId: f.org.id, kind: "test.batch", payload: { n: 1 }, dedupeKey: "k1" },
      { orgId: f.org.id, kind: "test.batch", payload: { n: 2 }, dedupeKey: "k2" },
      { orgId: f.org.id, kind: "test.batch", payload: { n: 3 }, dedupeKey: "k1" },
    ]);
    expect(first).toBe(2);
    const second = await enqueueMany(f.db, [
      { orgId: f.org.id, kind: "test.batch", payload: { n: 1 }, dedupeKey: "k1" },
      { orgId: f.org.id, kind: "test.batch", payload: { n: 4 }, dedupeKey: "k3" },
    ]);
    expect(second).toBe(1);
    expect(await enqueueMany(f.db, [])).toBe(0);

    // 15 idle CLI sessions due for review -> 1 UPDATE + 1 bulk INSERT (2 SQL total).
    const oldAt = new Date(Date.now() - CLI_UNLOAD_IDLE_MS - 60_000);
    for (let i = 0; i < 15; i++) {
      const b = await bindSession(
        f.db,
        { orgId: f.org.id, agentId: f.agent.id, conversation: Bun.randomUUIDv7(), brain: "claude_code" },
        { sessionId: `sess-${i}`, machineId: Bun.randomUUIDv7(), accountId: null },
        oldAt,
      );
      await f.db
        .update(schema.agentCliSessions)
        .set({ turns: 5, reviewedTurns: 0, lastTurnAt: oldAt })
        .where(eq(schema.agentCliSessions.id, b.id));
    }
    const unloaded = await countQueries(() => unloadIdleSessions(f.db));
    expect(unloaded.result).toHaveLength(15);
    expect(unloaded.queries).toBe(2);

    // 12 lost queued runs + 8 overdue waiting_input runs -> all 20 enqueued in 1 bulk INSERT.
    const staleAt = new Date(Date.now() - 20 * 60_000);
    for (let i = 0; i < 12; i++) {
      const msgId = Bun.randomUUIDv7();
      await f.db.insert(schema.agentRuns).values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: msgId,
        triggerMessageId: msgId,
        trigger: "mention",
        hop: 0,
        status: "queued",
        createdAt: staleAt,
        updatedAt: staleAt,
      });
    }
    for (let i = 0; i < 8; i++) {
      const msgId = Bun.randomUUIDv7();
      await f.db.insert(schema.agentRuns).values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: msgId,
        triggerMessageId: msgId,
        trigger: "mention",
        hop: 0,
        status: "waiting_input",
        transcript: {
          waitingForBrain: {
            code: "plan_limit",
            waitId: `wait-${i}`,
            until: staleAt.toISOString(),
          },
        },
        createdAt: staleAt,
        updatedAt: staleAt,
      });
    }
    const recovered = await countQueries(() => recoverStaleRuns({ db: f.db }));
    expect(recovered.result.requeued).toHaveLength(20);
    // 3 SELECTs (stale, lost, overdue) + 1 bulk INSERT into outbox = 4 SQL!
    expect(recovered.queries).toBe(4);
  });
});

describe("batched hot & periodic engine paths", () => {
  test("expireAgentProposalAsks batches message loads and notification resolutions across expired & live asks", async () => {
    const fx = await setup();
    f = fx;
    const expiredAt = new Date(Date.now() - 60_000).toISOString();
    const futureAt = new Date(Date.now() + 86_400_000).toISOString();
    const mkAsk = async (state: "pending" | "approved", expiresAt: string, deleted = false) => {
      const [m] = await fx.db
        .insert(schema.messages)
        .values({
          orgId: fx.org.id,
          channelId: fx.general.id,
          authorType: "agent",
          authorAgentId: fx.agent.id,
          body: "proposal",
          deletedAt: deleted ? new Date() : null,
          meta: {
            actionCard: {
              kind: "agent_proposal",
              state,
              forUserId: fx.owner.id,
              expiresAt,
              params: { why: "need", draft: { name: "Bot", handle: "bot", role: "Helper", instructions: "Help" } },
            },
          },
        })
        .returning({ id: schema.messages.id });
      if (!m) throw new Error("no message");
      await fx.db.insert(schema.notifications).values({
        orgId: fx.org.id,
        userId: fx.owner.id,
        kind: "change_request",
        waiting: true,
        groupKey: `change_request:agent:${m.id}`,
        source: { messageId: m.id },
        latest: { text: "need" },
      });
      return m.id;
    };

    for (let i = 0; i < 10; i++) await mkAsk("pending", expiredAt);
    await mkAsk("approved", futureAt);
    await mkAsk("pending", futureAt, true);
    const keepId = await mkAsk("pending", futureAt);

    const { result: closed, queries } = await countQueries(() => expireAgentProposalAsks({ db: fx.db }));
    expect(closed).toBe(12);
    // 1 open SELECT + 1 batched messages SELECT + 1 batched notifications UPDATE (+ 0 pubsub queries) = 3 SQL!
    expect(queries).toBe(3);

    const remaining = await fx.db
      .select({ groupKey: schema.notifications.groupKey })
      .from(schema.notifications)
      .where(sql`${schema.notifications.doneAt} is null and ${schema.notifications.kind} = 'change_request'`);
    expect(remaining.map((r) => r.groupKey)).toEqual([`change_request:agent:${keepId}`]);
  });

  test("importVaultCsv and importVaultKeys batch replacements via jsonb_to_recordset and roll back on version conflict", async () => {
    const v = await vaultSetup();
    closeExtra = () => v.f.close();

    // Seed 20 logins via CSV, then replace all 20 in 1 batched UPDATE.
    const csvRows = (pwPrefix: string) =>
      [
        "name,url,username,password",
        ...Array.from({ length: 20 }, (_, i) => `Site${i},https://s${i}.example.com,u${i},${pwPrefix}${i}`),
      ].join("\n");
    expect(
      (await importVaultCsv(v.deps, v.ana.id, v.f.org.id, { scope: "personal", csv: csvRows("oldpw_"), dryRun: false }))
        .added,
    ).toBe(20);

    const csvSql: string[] = [];
    const spyCsv = captureQueries(csvSql);
    let csvRes: Awaited<ReturnType<typeof importVaultCsv>>;
    try {
      csvRes = await importVaultCsv(v.deps, v.ana.id, v.f.org.id, {
        scope: "personal",
        csv: csvRows("newpw_"),
        dryRun: false,
      });
    } finally {
      spyCsv.mockRestore();
    }
    expect(csvRes.updated).toBe(20);
    const csvUpdates = csvSql.filter((q) => /update\s+"vault_items"/i.test(q));
    expect(csvUpdates).toHaveLength(1);
    expect(csvUpdates[0]).toContain("jsonb_to_recordset");

    // Verify all 20 decrypted values match the replaced passwords.
    const logins = await v.f.db
      .select()
      .from(schema.vaultItems)
      .where(sql`${schema.vaultItems.orgId} = ${v.f.org.id}::uuid and ${schema.vaultItems.kind} = 'login'`);
    expect(logins).toHaveLength(20);
    for (const item of logins) {
      const idx = item.title.replace("Site", "");
      expect(item.secretVersion).toBe(2);
      expect(await openItemValue(v.deps, item)).toBe(`newpw_${idx}`);
    }

    // Seed 20 keys via importVaultKeys, replace all 20 in 1 batched UPDATE, then verify version conflict throws ConflictError.
    const mkKeys = (prefix: string, replace: boolean) =>
      Array.from({ length: 20 }, (_, i) => ({ keyName: `API_KEY_${i}`, secret: `${prefix}_secret_val_${i}`, replace }));
    expect(
      (await importVaultKeys(v.deps, v.ana.id, v.f.org.id, { scope: "personal", keys: mkKeys("v1", false) })).added,
    ).toBe(20);

    const keySql: string[] = [];
    const spyKey = captureQueries(keySql);
    let keyRes: Awaited<ReturnType<typeof importVaultKeys>>;
    try {
      keyRes = await importVaultKeys(v.deps, v.ana.id, v.f.org.id, { scope: "personal", keys: mkKeys("v2", true) });
    } finally {
      spyKey.mockRestore();
    }
    expect(keyRes.replaced).toBe(20);
    const keyUpdates = keySql.filter((q) => /update\s+"vault_items"/i.test(q));
    expect(keyUpdates).toHaveLength(1);
    expect(keyUpdates[0]).toContain("jsonb_to_recordset");

    // Simulate concurrent secretVersion bump mid-import (between select and tx) -> ConflictError & rollback!
    const origSeal = v.deps.keyWrapper.wrap.bind(v.deps.keyWrapper);
    let bumped = false;
    const racingDeps = {
      ...v.deps,
      keyWrapper: {
        ...v.deps.keyWrapper,
        wrap: async (plaintext: Buffer, aad: string) => {
          if (!bumped) {
            bumped = true;
            await v.f.db
              .update(schema.vaultItems)
              .set({ secretVersion: 99 })
              .where(
                sql`${schema.vaultItems.orgId} = ${v.f.org.id}::uuid and ${schema.vaultItems.keyName} = 'API_KEY_5'`,
              );
          }
          return origSeal(plaintext, aad);
        },
      },
    };
    await expect(
      importVaultKeys(racingDeps, v.ana.id, v.f.org.id, { scope: "personal", keys: mkKeys("v3", true) }),
    ).rejects.toBeInstanceOf(ConflictError);
    // Rollback ensured API_KEY_0 stayed at v2 (version 2), not v3!
    const [k0] = await v.f.db
      .select()
      .from(schema.vaultItems)
      .where(sql`${schema.vaultItems.orgId} = ${v.f.org.id}::uuid and ${schema.vaultItems.keyName} = 'API_KEY_0'`);
    if (!k0) throw new Error("missing key");
    expect(k0.secretVersion).toBe(2);
    expect(await openItemValue(v.deps, k0)).toBe("v2_secret_val_0");
  });

  test("machine-channels batches personal orgs, listMachineLinks, and workspaceMachineRoster in O(1) SQL", async () => {
    f = await setup();
    const mDeps = { db: f.db, pubsub: f.pubsub };
    const org2 = (await createOrganization(f.db, f.owner.id, { name: "Org2" })).organization;
    const orgSuspended = (await createOrganization(f.db, f.owner.id, { name: "OrgSuspended" })).organization;

    const linkedIds: string[] = [];
    for (let i = 0; i < 8; i++) {
      const m = await pairMachine(mDeps, f.owner.id, org2.id, { name: `Mac-${i}`, ...RUNNER, os: "darwin" });
      await linkAccountMachine(f.db, f.org.id, f.owner.id, m.machineId);
      linkedIds.push(m.machineId);
    }
    const suspMachine = await pairMachine(mDeps, f.owner.id, orgSuspended.id, { name: "Susp", ...RUNNER, os: "linux" });
    await linkAccountMachine(f.db, f.org.id, f.owner.id, suspMachine.machineId);
    await setOrgStanding(mDeps, orgSuspended.id, { state: "suspended", reason: "test", notice: "silent" });

    const personal = await countQueries(() => listAccountPersonalMachines(f.db, f.owner.id, f.org.id));
    expect(personal.result.map((m) => m.id).sort()).toEqual([...linkedIds].sort());
    expect(personal.queries).toBeLessThanOrEqual(4);

    const links = await countQueries(() => listMachineLinks(f.db, f.owner.id, f.org.id));
    expect(links.result.map((l) => l.machineId)).toEqual(linkedIds);
    expect(links.queries).toBe(4);

    const roster = await countQueries(() => workspaceMachineRoster(f.db, f.org.id));
    expect(roster.result.filter((m) => m.linked).map((m) => m.id)).toEqual(linkedIds);
    expect(roster.queries).toBeLessThanOrEqual(7);
  });

  test("importMarketplaceSkill batches agent checks, agent_skills upsert, and recordAuditBatch", async () => {
    f = await setup();
    const targetIds: string[] = [];
    for (let i = 0; i < 12; i++) {
      const a = await createAgent(
        f.db,
        f.owner.id,
        f.org.id,
        { name: `Bot ${i}`, handle: `bot${i}`, role: "Worker", credentialId: f.credential.id },
        { model: "claude-sonnet-5-5" },
      );
      targetIds.push(a.id);
    }
    const mpDeps = { db: f.db, blobs: f.artifactDeps.blobs, pubsub: f.pubsub };
    const { result, queries } = await countQueries(() =>
      importMarketplaceSkill(mpDeps, f.owner.id, f.org.id, "builtin-skill-resumo-executivo", {
        agentIds: targetIds,
      }),
    );
    expect(result.assignedAgentIds).toEqual(targetIds);
    expect(result.alreadyAssignedAgentIds).toEqual([]);
    // 12 agents batched: stays tiny (~15-25 SQL total vs 100+ with N×queries+N×audit).
    expect(queries).toBeLessThan(30);

    // Re-importing with half already enabled skips them in 1 batched SELECT.
    const second = await countQueries(() =>
      importMarketplaceSkill(mpDeps, f.owner.id, f.org.id, "builtin-skill-resumo-executivo", {
        agentIds: targetIds,
      }),
    );
    expect(second.result.assignedAgentIds).toEqual([]);
    expect(second.result.alreadyAssignedAgentIds).toEqual(targetIds);
    expect(second.queries).toBeLessThan(15);
  });

  test("orgToolCatalog preloads classified tools across custom connections in 1 query", async () => {
    f = await setup();
    const connIds: string[] = [];
    for (let i = 0; i < 8; i++) {
      const [c] = await f.db
        .insert(schema.connectorConnections)
        .values({
          orgId: f.org.id,
          connector: `custom:srv_${i}`,
          label: `Server ${i}`,
          serverUrl: `https://srv${i}.example/mcp`,
          authType: "none",
          toolPrefix: `srv_${i}`,
        })
        .returning();
      if (!c) throw new Error("no conn");
      connIds.push(c.id);
      await f.db.insert(schema.customTools).values([
        { orgId: f.org.id, connectionId: c.id, name: "get_item", description: "read", access: "read" },
        { orgId: f.org.id, connectionId: c.id, name: "create_item", description: "write", access: "write" },
        {
          orgId: f.org.id,
          connectionId: c.id,
          name: "old_tool",
          description: "gone",
          access: "read",
          removedAt: new Date(),
        },
      ]);
    }
    const byConn = await classifiedToolsByConnection(f.db, connIds);
    expect(byConn.size).toBe(8);
    for (const id of connIds) expect(byConn.get(id)?.map((t) => t.name)).toEqual(["create_item", "get_item"]);

    const { result, queries } = await countQueries(() => orgToolCatalog(f.db, f.org.id));
    expect(result).toHaveLength(8);
    expect(queries).toBe(2);
  });

  test("agentManagerIdsByAgent matches agentManagerIds and askForAssessments batches manager lookup", async () => {
    f = await setup();
    const admin = await addMember(f.db, f.org.id, "admin", "Carla");
    const member = await addMember(f.db, f.org.id, "member", "Dora");
    const agentIds = [f.agent.id];
    for (let i = 0; i < 8; i++) {
      const a = await createAgent(
        f.db,
        f.owner.id,
        f.org.id,
        { name: `Gov ${i}`, handle: `gov${i}`, role: "Gov", credentialId: f.credential.id },
        { model: "claude-sonnet-5-5" },
      );
      agentIds.push(a.id);
    }
    const batched = await agentManagerIdsByAgent(f.db, f.org.id, agentIds);
    for (const id of agentIds) {
      const single = await agentManagerIds(f.db, f.org.id, id);
      expect([...(batched.get(id) ?? [])].sort()).toEqual([...single].sort());
      expect(batched.get(id)).toContain(f.owner.id);
      expect(batched.get(id)).toContain(admin.id);
      expect(batched.get(id)).not.toContain(member.id);
    }

    const { result, queries } = await countQueries(() => askForAssessments({ db: f.db, pubsub: f.pubsub }, f.org.id));
    expect(result.asked).toBeGreaterThan(0);
    // 9 agents unassessed: manager lookup is 1 query instead of 9.
    expect(queries).toBeLessThan(25);
  });

  test("local-apps buildVisibilityContext evaluates special task & file channels in 1 SQL query", async () => {
    f = await setup();
    const member = await addMember(f.db, f.org.id, "member", "Bia");
    const appDeps = { db: f.db, pubsub: f.pubsub, artifacts: f.artifactDeps };

    // Create 5 task conversations (3 readable by Bia, 2 restricted to owner only).
    const readableNames: string[] = [];
    for (let i = 0; i < 5; i++) {
      const issue = await createIssue(
        { db: f.db, pubsub: f.pubsub },
        { type: "person", userId: f.owner.id },
        f.org.id,
        {
          title: `Task ${i}`,
          audience: i < 3 ? { mode: "everyone" } : { mode: "people", userIds: [f.owner.id] },
        },
      );
      const [taskChannel] = await f.db
        .insert(schema.channels)
        .values({ orgId: f.org.id, name: `task-${i}`, kind: "task", visibility: "private" })
        .returning();
      if (!taskChannel) throw new Error("missing channel");
      await f.db
        .update(schema.issues)
        .set({ conversationChannelId: taskChannel.id })
        .where(eq(schema.issues.id, issue.id));
      const art = await createArtifact(
        f.artifactDeps,
        { type: "agent", agentId: f.agent.id, channelId: taskChannel.id },
        f.org.id,
        { title: `App ${i}`, channelId: taskChannel.id, content: { kind: "html", html: `<h1>${i}</h1>` } },
      );
      await saveLocalApp(appDeps, f.owner.id, f.org.id, { artifactId: art.id, name: `TaskApp ${i}` });
      if (i < 3) readableNames.push(`TaskApp ${i}`);
    }

    const sqlLog: string[] = [];
    const spy = captureQueries(sqlLog);
    let apps: Awaited<ReturnType<typeof listLocalApps>>;
    try {
      apps = await listLocalApps(appDeps, member.id, f.org.id);
    } finally {
      spy.mockRestore();
    }
    const nonSample = apps
      .filter((a) => !a.sample)
      .map((a) => a.name)
      .sort();
    expect(nonSample).toEqual(readableNames.sort());
    // Exactly 1 channelReaderSql query for all 5 task channels!
    const readerQueries = sqlLog.filter((q) => q.includes("conversation_channel_id"));
    expect(readerQueries).toHaveLength(1);
  });
});

describe("bounded parallel external I/O", () => {
  test("sweepFeedbackFiles deletes blobs in bounded parallel (<=10), batches DB delete, and keeps failed row", async () => {
    f = await setup();
    const mem = createMemoryBlobStore();
    let inFlight = 0;
    let peak = 0;
    let failKey: string | null = null;
    const blobs = {
      ...mem,
      delete: async (key: string) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await Bun.sleep(8);
        inFlight--;
        if (key === failKey) throw new Error("transient blob error");
        return mem.delete(key);
      },
    };
    const deps = { db: f.db, blobs };
    const ana = await addUser(f.db, "ana");
    const t0 = new Date("2026-10-01T00:00:00Z");
    const expiresAt = new Date(t0.getTime() + FEEDBACK_UNSENT_MS);
    const ids: string[] = [];
    for (let i = 0; i < 16; i++) {
      const id = Bun.randomUUIDv7();
      ids.push(id);
      await mem.put(feedbackBlobKey(id), PNG, { contentType: "image/png" });
      await f.db.insert(schema.feedbackFiles).values({
        id,
        userId: ana.id,
        name: `f${i}.png`,
        contentType: "image/png",
        size: PNG.byteLength,
        tokenHash: `hash-${id}`,
        expiresAt,
        createdAt: t0,
      });
    }
    for (let i = 0; i < 6; i++) {
      await mem.put(feedbackBlobKey(Bun.randomUUIDv7()), PNG, { contentType: "image/png" });
    }

    const sweepAt = new Date(t0.getTime() + FEEDBACK_UNSENT_MS + 61 * 60_000);
    const { result: removed, queries } = await countQueries(() => sweepFeedbackFiles(deps, sweepAt));
    expect(removed).toBe(22);
    expect(peak).toBeLessThanOrEqual(10);
    expect(peak).toBeGreaterThan(1);
    // 1 SELECT late + 1 batched DELETE late + 1 SELECT kept = 3 SQL!
    expect(queries).toBe(3);

    // Partial failure: succeeded rows are deleted, failed row stays and error propagates.
    const a = await storeFeedbackFile(deps, ana.id, { name: "a.png", bytes: PNG }, t0);
    const b = await storeFeedbackFile(deps, ana.id, { name: "b.png", bytes: PNG }, t0);
    failKey = feedbackBlobKey(b.id);
    await expect(sweepFeedbackFiles(deps, sweepAt)).rejects.toThrow("transient blob error");
    const left = await f.db.select({ id: schema.feedbackFiles.id }).from(schema.feedbackFiles);
    expect(left.map((r) => r.id)).toEqual([b.id]);
    expect(mem.objects.has(feedbackBlobKey(a.id))).toBe(false);
    expect(mem.objects.has(feedbackBlobKey(b.id))).toBe(true);
  });

  test("releaseVaultKeys validates synchronously first, then reveals in bounded parallel (<=6) preserving order", async () => {
    const v = await vaultSetup();
    closeExtra = () => v.f.close();

    const names = Array.from({ length: 10 }, (_, i) => `EXT_KEY_${i}`);
    v.source.items = names.map((keyName, i) => ({
      ref: `ref-${i}`,
      kind: "key",
      title: keyName,
      keyName,
    }));
    for (let i = 0; i < names.length; i++) v.source.values.set(`ref-${i}`, `secret-${i}`);

    let inFlight = 0;
    let peak = 0;
    const origReveal = v.source.reveal.bind(v.source);
    v.source.reveal = async (conn, ref, field, signal) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      const idx = Number(ref.replace("ref-", ""));
      await Bun.sleep((10 - idx) * 4);
      inFlight--;
      return origReveal(conn, ref, field, signal);
    };

    await connectVaultSource(v.deps, v.carla.id, v.f.org.id, {
      kind: "fakepass",
      scope: "team",
      input: { token: SOURCE_TOKEN },
      access: { everyone: true, roleIds: [], userIds: [], allAgents: true, agentIds: [] },
    });
    const run = await runAskedBy(v, v.dev.id, v.dora.id);

    // Sync validation: requesting a missing key at the end fails BEFORE calling external reveal on any earlier key!
    v.source.calls.length = 0;
    await expect(releaseVaultKeys(v.deps, run, [...names.slice(0, 3), "DOES_NOT_EXIST"])).rejects.toMatchObject({
      code: "not_found",
    });
    expect(v.source.calls.filter((c) => c.op === "reveal")).toHaveLength(0);

    // Valid batch: bounded parallel <= 6 and exact order preserved despite reverse latencies.
    const released = await releaseVaultKeys(v.deps, run, names);
    expect(peak).toBeLessThanOrEqual(6);
    expect(peak).toBeGreaterThan(1);
    expect(released.map((r) => [r.name, r.value])).toEqual(names.map((n, i) => [n, `secret-${i}`]));
  });

  test("createCompanyIndex fetches Range slices in bounded parallel (<=6) and unzips blocks concurrently", async () => {
    const cnaes = [8630504, 7311400, 9602501, 9609208, 9313100, 4721102, 4763601, 5223100];
    const records: Record<string, unknown>[] = [];
    for (let g = 0; g < cnaes.length; g++) {
      for (let k = 0; k < 4; k++) {
        const n = g * 100 + k + 1;
        records.push({
          cnpj: cnpj(n),
          razao_social: `ALFA CLINICA ${g}_${k} LTDA`,
          nome_fantasia: `ALFA ${g}_${k}`,
          situacao_cadastral: "Ativa",
          matriz_filial: "Matriz",
          data_inicio_atividade: "2020-01-01",
          cnae_principal: String(cnaes[g]),
          cnaes: [{ codigo: String(cnaes[g]), descricao: "Test", is_principal: true }],
          codigo_natureza_juridica: "2062",
          natureza_juridica: "Ltda",
          tipo_logradouro: "RUA",
          logradouro: "TESTE",
          numero: String(n),
          bairro: "CENTRO",
          uf: "PR",
          municipio: "CURITIBA",
          email: `c${n}@example.com`,
          telefones: [],
          capital_social: "1000,00",
          porte_empresa: "ME",
          opcao_mei: "N",
          QSA: [],
        });
      }
    }
    const rows = records.flatMap((r) => project(r as unknown as RegisterRecord) ?? []);
    const packer = createPacker();
    packer.add(rows);
    const { state, bin } = packer.done();

    let inFlight = 0;
    let peak = 0;
    let rangeCount = 0;
    const index = createCompanyIndex({
      url: "https://index.example.net/companies",
      fetch: async (url, init) => {
        if (url.endsWith("/latest.json")) return Response.json({ format: 1, release: "2026-11-a", month: "2026-11" });
        if (url.endsWith("/2026-11-a/PR.json.gz")) return new Response(new Uint8Array(gzipSync(JSON.stringify(state))));
        if (url.endsWith("/2026-11-a/PR.bin")) {
          rangeCount++;
          inFlight++;
          peak = Math.max(peak, inFlight);
          await Bun.sleep(10);
          inFlight--;
          const m = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get("range") ?? "") as RegExpExecArray;
          return new Response(new Uint8Array(bin.subarray(Number(m[1]), Number(m[2]) + 1)), {
            status: 206,
            headers: { "content-range": `bytes ${m[1]}-${m[2]}/${bin.length}` },
          });
        }
        return new Response("", { status: 404 });
      },
    });

    const found = await index.search({ uf: "PR", city: "Curitiba", activities: cnaes });
    expect(found).not.toBeNull();
    expect(found?.total).toBe(32);
    expect(found?.companies).toHaveLength(32);
    expect(rangeCount).toBeGreaterThanOrEqual(6);
    expect(peak).toBeLessThanOrEqual(6);
    expect(peak).toBeGreaterThan(1);

    // Fresh index instance to test `named` parallel slices without warm block cache.
    inFlight = 0;
    peak = 0;
    const index2 = createCompanyIndex({
      url: "https://index.example.net/companies",
      fetch: async (url, init) => {
        if (url.endsWith("/latest.json")) return Response.json({ format: 1, release: "2026-11-a", month: "2026-11" });
        if (url.endsWith("/2026-11-a/PR.json.gz")) return new Response(new Uint8Array(gzipSync(JSON.stringify(state))));
        if (url.endsWith("/2026-11-a/PR.bin")) {
          inFlight++;
          peak = Math.max(peak, inFlight);
          await Bun.sleep(10);
          inFlight--;
          const m = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get("range") ?? "") as RegExpExecArray;
          return new Response(new Uint8Array(bin.subarray(Number(m[1]), Number(m[2]) + 1)), {
            status: 206,
            headers: { "content-range": `bytes ${m[1]}-${m[2]}/${bin.length}` },
          });
        }
        return new Response("", { status: 404 });
      },
    });
    const byName = await index2.named("ALFA", { uf: "PR", city: "Curitiba", activities: cnaes });
    expect(byName).toHaveLength(10);
    expect(peak).toBeLessThanOrEqual(6);
    expect(peak).toBeGreaterThan(1);
  });

  test("sendForApproval and sendNewVersion upload files + cover in bounded parallel (<=6) preserving order", async () => {
    const basePortal = createFakeApprovalPortal({
      items: [
        {
          client: "acme",
          id: "up-1",
          title: "Carousel",
          type: "carousel",
          status: "adjust_requested",
          scheduledFor: null,
          publishedAt: null,
          createdAt: null,
          updatedAt: null,
          editor: null,
          caption: "",
          files: 8,
          video: false,
          version: 1,
          missing: [],
          released: false,
          lastNote: null,
          postUrl: null,
          link: "https://portal.example.com/i/acme/up-1",
        },
      ],
    });
    let inFlight = 0;
    let peak = 0;
    const sentPayloads: { files: string[]; cover?: string }[] = [];
    const portal = {
      ...basePortal,
      upload: async (filename: string, _bytes: Uint8Array) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        const idx = Number(filename.replace(/\D/g, "")) || 0;
        await Bun.sleep((12 - idx) * 3);
        inFlight--;
        return `u-${filename}`;
      },
      send: async (input: Parameters<typeof basePortal.send>[0]) => {
        sentPayloads.push({ files: input.files, cover: input.cover });
        return basePortal.send(input);
      },
      newVersion: async (client: string, item: string, input: Parameters<typeof basePortal.newVersion>[2]) => {
        sentPayloads.push({ files: input.files });
        return basePortal.newVersion(client, item, input);
      },
    };
    const read = async (id: string): Promise<PortalReadFile> => ({
      name: `${id}.png`,
      bytes: PNG,
    });
    const slideIds = Array.from({ length: 8 }, (_, i) => `slide-${i + 1}`);
    await sendForApproval(portal, read, {
      client: "acme",
      type: "carousel",
      artifactIds: slideIds,
      coverArtifactId: "cover-9",
      title: "Launch",
    });
    expect(peak).toBeLessThanOrEqual(6);
    expect(peak).toBeGreaterThan(1);
    expect(sentPayloads[0]?.files).toEqual(slideIds.map((id) => `u-${id}.png`));
    expect(sentPayloads[0]?.cover).toBe("u-cover-9.png");

    inFlight = 0;
    peak = 0;
    await sendNewVersion(portal, read, { client: "acme", item: "up-1", artifactIds: slideIds, note: "v2" });
    expect(peak).toBeLessThanOrEqual(6);
    expect(peak).toBeGreaterThan(1);
    expect(sentPayloads[1]?.files).toEqual(slideIds.map((id) => `u-${id}.png`));
  });
});
