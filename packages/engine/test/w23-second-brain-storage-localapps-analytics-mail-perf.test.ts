import { afterEach, describe, expect, test } from "bun:test";
import { createGoogleMailAdapter, MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters";
import { and, desc, eq, rowsOf, schema, sql } from "@dougbot/db";
import {
  addRunStep,
  autonomyReport,
  autonomySql,
  caches,
  createArtifact,
  createBlobStoreResolver,
  createFileArtifact,
  createIssue,
  enableCaches,
  insertContextItem,
  LOCAL_APP_STATE_BYTES,
  LOCAL_APP_STATE_KEYS_MAX,
  operatorWorkAnalytics,
  retrieveForRun,
  revisitOpenWork,
  runLocalAppRpc,
  saveLocalApp,
  saveStorage,
  testStorage,
  workResults,
} from "../src";
import { gmailTools } from "../src/connectors/native/google/gmail";
import { referenceFilter } from "../src/context/second-brain";
import { fitResult } from "../src/local-apps/rpc";
import { type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";
import { giveMail, imapAccount, type MailFixture, mailSetup, runContext } from "./mail-fixtures";
import { minutesFromNow } from "./routine-fixtures";

let f: Fixture | undefined;
let mf: MailFixture | undefined;

afterEach(async () => {
  enableCaches(false);
  const curF = f;
  f = undefined;
  await curF?.close();
  const curM = mf;
  mf = undefined;
  await curM?.f.close();
});

describe("Wave 23: second-brain two-leg reference retrieval", () => {
  test("recalls single-ref, multi-ref comparison, and accented/NFD refs with clean indexable recency leg", async () => {
    f = await setup();
    const common = { orgId: f.org.id, scopeType: "org" as const, kind: "note" as const };
    const gap = "Revisão operacional 2026 sem alterações. ".repeat(12);

    const rev2Item = await insertContextItem(f.db, {
      ...common,
      title: "Release rev2",
      content: `${gap}Decisão de lançamento da rev2 aprovada para sexta.`,
    });
    const prItem = await insertContextItem(f.db, {
      ...common,
      content: `${gap}PR-1234 depende da migração de fila.`,
    });
    const nf401 = await insertContextItem(f.db, {
      ...common,
      content: `${gap}Entrega da NF-401 mudou para Sorocaba.`,
    });
    const agencia1 = await insertContextItem(f.db, {
      ...common,
      content: `${gap}Agência1 atende somente pela manhã.`,
    });
    const galpao305 = await insertContextItem(f.db, {
      ...common,
      content: gap + "Galpão-305 transferido para Jaú.".normalize("NFD"),
    });

    // 140 newer distractors sharing digits/prefixes to exceed the 96-row recency window.
    await f.db.insert(schema.contextItems).values(
      Array.from({ length: 140 }, (_, i) => ({
        ...common,
        title: `Registro ${i}`,
        content:
          i < 110 ? `Atualização NF-402 etapa ${i} em Curitiba.` : `Nota operacional Agência10 lote ${i} ano 2026.`,
        updatedAt: minutesFromNow(1 + i),
      })),
    );

    const recall = (text: string, budgetChars?: number) =>
      retrieveForRun(f!.context, {
        orgId: f!.org.id,
        agentId: f!.agent.id,
        channelId: f!.general.id,
        text,
        budgetChars,
      });

    const rRev2 = await recall("Como está o lançamento da rev2?");
    expect(rRev2.matchedIds).toContain(rev2Item.id);
    expect(rRev2.text).toContain("rev2 aprovada para sexta");

    const rPr = await recall("Status do PR-1234?");
    expect(rPr.matchedIds).toContain(prItem.id);
    expect(rPr.text).toContain("PR-1234 depende");

    const rCmp = await recall("Compare a entrega da NF-402 e da NF-401.", 700);
    expect(rCmp.text).toContain("NF-402");
    expect(rCmp.text).toContain("NF-401 mudou para Sorocaba");
    expect(rCmp.matchedIds).toContain(nf401.id);

    const rAccents = await recall("Compare Agencia1 e Galpao-305.");
    expect(rAccents.matchedIds).toContain(agencia1.id);
    expect(rAccents.matchedIds).toContain(galpao305.id);
    expect(rAccents.text).toContain("Agência1 atende somente pela manhã.");
    expect(rAccents.text.normalize("NFC")).toContain("Galpão-305 transferido para Jaú.");

    if (!process.env.TEST_DATABASE_URL) {
      // Pure recency leg never runs regex or WindowAgg.
      const pureRecencyPlan = rowsOf<{ "QUERY PLAN": string }>(
        await f.db.execute(
          sql`explain ${f.db
            .select({ id: schema.contextItems.id })
            .from(schema.contextItems)
            .where(and(eq(schema.contextItems.orgId, f.org.id), eq(schema.contextItems.status, "active")))
            .orderBy(desc(schema.contextItems.updatedAt))
            .limit(96)
            .getSQL()}`,
        ),
      )
        .map((r) => r["QUERY PLAN"])
        .join("\n");
      expect(pureRecencyPlan).not.toContain("WindowAgg");
      expect(pureRecencyPlan).not.toContain("substring");

      // Single-ref targeted leg runs without WindowAgg.
      const singleRef = referenceFilter("Status do PR-1234?", { compare: true });
      expect(singleRef?.refs).toEqual(["pr-1234"]);
      const singleRefPlan = rowsOf<{ "QUERY PLAN": string }>(
        await f.db.execute(
          sql`explain ${f.db
            .select({ id: schema.contextItems.id })
            .from(schema.contextItems)
            .where(
              and(
                eq(schema.contextItems.orgId, f.org.id),
                singleRef!.anyCandidate,
                sql`${singleRef!.matchedRef} is not null`,
              ),
            )
            .orderBy(desc(schema.contextItems.updatedAt))
            .limit(96)
            .getSQL()}`,
        ),
      )
        .map((r) => r["QUERY PLAN"])
        .join("\n");
      expect(singleRefPlan).not.toContain("WindowAgg");
    }
  });
});

describe("Wave 23: storage.forConfig caching and invalidation", () => {
  test("caches DB row + resolved S3 store across repeated and concurrent forConfig reads without leaking secrets", async () => {
    f = await setup();
    const secret = "secret-test-key-123456";
    const s3 = {
      endpoint: "https://s3.example.com",
      region: "us-east-1",
      bucket: "acme-files",
      prefix: "agentes",
      pathStyle: true,
      accessKeyId: "AKIATEST",
      secretAccessKey: secret,
    };
    expect((await testStorage(f.storage, f.owner.id, f.org.id, s3)).ok).toBe(true);
    await saveStorage(f.storage, f.owner.id, f.org.id, { kind: "s3", s3 });
    const [cfg] = await f.db
      .select()
      .from(schema.storageConfigs)
      .where(and(eq(schema.storageConfigs.orgId, f.org.id), eq(schema.storageConfigs.status, "active")));
    expect(cfg).toBeDefined();

    enableCaches(true);
    let unwraps = 0;
    const origUnwrap = f.keyWrapper.unwrap.bind(f.keyWrapper);
    const countingWrapper = {
      ...f.keyWrapper,
      unwrap: async (...args: Parameters<typeof origUnwrap>) => {
        unwraps++;
        return origUnwrap(...args);
      },
    };
    const resolver = createBlobStoreResolver({ ...f.storage, keyWrappers: [countingWrapper] });

    // Cold concurrent fan-out: single DB load + single secret unwrap + single S3 store instance.
    const stores = await Promise.all(Array.from({ length: 12 }, () => resolver.forConfig(f!.org.id, cfg!.id)));
    expect(unwraps).toBe(1);
    const firstStore = stores[0];
    expect(firstStore).toBeDefined();
    if (!firstStore) throw new Error("missing resolved store");
    for (const s of stores) expect(s).toBe(firstStore);

    // Subsequent sequential reads hit cache with zero extra unwraps.
    for (let i = 0; i < 20; i++) {
      expect(await resolver.forConfig(f.org.id, cfg!.id)).toBe(firstStore);
    }
    expect(unwraps).toBe(1);

    // Decrypted secret is never placed in `caches.storageConfig`.
    const cachedRow = caches.storageConfig.get(`${f.org.id}:id:${cfg!.id}`);
    expect(cachedRow).toBeDefined();
    expect(JSON.stringify(cachedRow)).not.toContain(secret);

    // Reverting storage invalidates both `:active` and `:id:*` entries so subsequent calls reload fresh.
    await saveStorage(f.storage, f.owner.id, f.org.id, { kind: "agentes" });
    expect(caches.storageConfig.get(`${f.org.id}:active`) ?? null).toBeNull();
    expect(caches.storageConfig.get(`${f.org.id}:id:${cfg!.id}`)).toBeUndefined();

    // Historical bucket files still read cleanly after invalidation and repopulate cache once.
    const reloaded = await resolver.forConfig(f.org.id, cfg!.id);
    expect(unwraps).toBe(2);
    expect(await resolver.forConfig(f.org.id, cfg!.id)).toBe(reloaded);
    expect(unwraps).toBe(2);
  });
});

describe("Wave 23: local-apps RPC O(N) fitResult and SQL aggregate state/set", () => {
  test("fitResult matches exact UTF-8 JSON budget including multibyte strings and undefined entries", () => {
    const items = Array.from({ length: 2000 }, (_, i) =>
      i % 17 === 0 ? undefined : { id: i, label: `Relatório ação café 🚀 #${i}`, tags: ["ok", "v2"], score: i * 1.25 },
    );
    const maxBytes = 4096;
    const out = fitResult(items, [], maxBytes) as { items: unknown[]; truncated: boolean; total: number };
    expect(out.truncated).toBe(true);
    expect(out.total).toBe(2000);
    expect(out.items.length).toBeGreaterThan(0);

    const keptBytes = Buffer.byteLength(JSON.stringify({ items: out.items, truncated: true }), "utf8");
    expect(keptBytes).toBeLessThanOrEqual(maxBytes);

    const plusOneBytes = Buffer.byteLength(
      JSON.stringify({ items: [...out.items, items[out.items.length]], truncated: true }),
      "utf8",
    );
    expect(plusOneBytes).toBeGreaterThan(maxBytes);
  });

  test("state/set enforces key cap, byte cap, and in-place overwrites via SQL aggregate", async () => {
    f = await setup();
    const art = await createArtifact(
      f.artifactDeps,
      { type: "agent", agentId: f.agent.id, channelId: f.general.id },
      f.org.id,
      { title: "State App", channelId: f.general.id, content: { kind: "html", html: "<p>App</p>", uses: ["state"] } },
    );
    const { app } = await saveLocalApp(
      { db: f.db, pubsub: f.pubsub, artifacts: f.artifactDeps },
      f.owner.id,
      f.org.id,
      { artifactId: art.id },
    );
    const deps = {
      db: f.db,
      keyWrappers: [f.keyWrapper],
      publicUrl: "https://chat.example.com",
      artifacts: f.artifactDeps,
      rateLimiter: {
        consume: async () => ({ allowed: true, remaining: 999, resetAt: new Date(Date.now() + 60_000) }),
        release: async () => {},
      },
    };

    // Seed LOCAL_APP_STATE_KEYS_MAX rows directly so overwriting an existing key succeeds while a new key is refused.
    await f.db.insert(schema.localAppStates).values(
      Array.from({ length: LOCAL_APP_STATE_KEYS_MAX }, (_, i) => ({
        orgId: f!.org.id,
        appId: app.id,
        userId: f!.owner.id,
        key: `k_${i}`,
        value: i,
      })),
    );
    const overwrite = await runLocalAppRpc(deps, f.owner.id, f.org.id, app.id, {
      method: "dougbot/state/set",
      params: { key: "k_0", value: 999 },
    });
    expect(overwrite).toEqual({ ok: true, result: { key: "k_0", saved: true } });

    const tooMany = await runLocalAppRpc(deps, f.owner.id, f.org.id, app.id, {
      method: "dougbot/state/set",
      params: { key: "k_overflow", value: 1 },
    });
    expect(tooMany).toMatchObject({ ok: false, error: { code: "invalid_request" } });

    // Clean up and verify byte cap (overwriting an existing large key doesn't double-count its previous size).
    await f.db.delete(schema.localAppStates).where(eq(schema.localAppStates.appId, app.id));
    await f.db.insert(schema.localAppStates).values(
      Array.from({ length: 4 }, (_, i) => ({
        orgId: f!.org.id,
        appId: app.id,
        userId: f!.owner.id,
        key: `chunk_${i}`,
        value: "x".repeat(14_000),
      })),
    );
    expect(4 * 14_000).toBeLessThan(LOCAL_APP_STATE_BYTES);

    // Replacing chunk_0 with 10 KB fits (total ~52 KB <= 64 KB).
    const replaceBig = await runLocalAppRpc(deps, f.owner.id, f.org.id, app.id, {
      method: "dougbot/state/set",
      params: { key: "chunk_0", value: "y".repeat(10_000) },
    });
    expect(replaceBig).toEqual({ ok: true, result: { key: "chunk_0", saved: true } });

    // Adding a brand new 15 KB key exceeds 64 KB (~67 KB).
    const overBytes = await runLocalAppRpc(deps, f.owner.id, f.org.id, app.id, {
      method: "dougbot/state/set",
      params: { key: "chunk_overflow", value: "z".repeat(15_000) },
    });
    expect(overBytes).toMatchObject({ ok: false, error: { code: "invalid_request" } });
  });
});

describe("Wave 23: fleet analytics, autonomy report, work results, and work recovery", () => {
  test("work-analytics LEAD() wait durations and single-pass profiles match exact totals", async () => {
    f = await setup();
    const day = "2026-10-15";
    const baseMs = Date.parse(`${day}T12:00:00Z`);
    const at = (min: number) => new Date(baseMs + min * 60_000);

    const [msg] = await f.db
      .insert(schema.messages)
      .values({
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "check",
        createdAt: at(0),
      })
      .returning();
    const [r] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: msg!.id,
        triggerMessageId: msg!.id,
        trigger: "mention",
        hop: 1,
        status: "done",
        createdAt: at(0),
        finishedAt: at(8),
        transcript: {
          profiles: [
            {
              stages: [
                { stage: "claim", ms: 15, queries: 1 },
                { stage: "model#1", ms: 1200, queries: 0 },
              ],
              brain: [{ warm: true, initMs: 500, firstEventMs: 300 }],
            },
          ],
        },
      })
      .returning();

    // Two wait steps separated by a normal step: LEAD() resolves each wait to the next step cleanly.
    await f.db.insert(schema.agentRunSteps).values([
      {
        orgId: f.org.id,
        runId: r!.id,
        seq: 1,
        kind: "error",
        data: { reason: "brain_unavailable", code: "busy" },
        createdAt: at(1),
      },
      { orgId: f.org.id, runId: r!.id, seq: 2, kind: "model_call", data: {}, createdAt: at(3) },
      {
        orgId: f.org.id,
        runId: r!.id,
        seq: 3,
        kind: "error",
        data: { reason: "provider_outage" },
        createdAt: at(5),
      },
      { orgId: f.org.id, runId: r!.id, seq: 4, kind: "model_call", data: {}, createdAt: at(6) },
    ]);

    const res = await operatorWorkAnalytics(f.db, { from: day, to: day });
    expect(res.totals.waits.waited).toBe(1);
    expect(res.totals.waits.peakWaiting).toBe(1);
    expect(res.totals.waitsByCause).toEqual([
      { cause: "brain_unavailable:busy", waits: 1, medianSec: 120, p90Sec: 120 },
      { cause: "provider_outage", waits: 1, medianSec: 60, p90Sec: 60 },
    ]);
    expect(res.totals.computerStarts).toMatchObject({
      turns: 1,
      warm: 1,
      initMedianMs: 500,
      warmFirstEventMedianMs: 300,
    });
    expect(res.totals.stages).toEqual([
      { stage: "model", runs: 1, medianMs: 1200, p90Ms: 1200 },
      { stage: "claim", runs: 1, medianMs: 15, p90Ms: 15 },
    ]);
  });

  test("autonomy-report includes message partition bounds and collapses step scans cleanly", async () => {
    f = await setup();
    const day = "2026-10-30";
    const at = (hms: string) => new Date(`${day}T${hms}Z`);
    const [trigger] = await f.db
      .insert(schema.messages)
      .values({
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "ok",
        createdAt: at("10:00:00"),
      })
      .returning();
    const [reply] = await f.db
      .insert(schema.messages)
      .values({
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "agent",
        authorAgentId: f.agent.id,
        body: "Done.",
        createdAt: at("10:01:00"),
      })
      .returning();
    const [r] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: trigger!.id,
        triggerMessageId: trigger!.id,
        replyMessageId: reply!.id,
        trigger: "mention",
        hop: 1,
        status: "done",
        brain: "model",
        createdAt: at("10:00:05"),
      })
      .returning();
    await f.db.insert(schema.agentRunSteps).values([
      { orgId: f.org.id, runId: r!.id, seq: 1, kind: "context", data: { nudged: "promise" } },
      { orgId: f.org.id, runId: r!.id, seq: 2, kind: "context", data: { nudged: "untried" } },
      { orgId: f.org.id, runId: r!.id, seq: 3, kind: "tool_call", data: { name: "run_code" } },
      {
        orgId: f.org.id,
        runId: r!.id,
        seq: 4,
        kind: "context",
        data: { continuation: { outcome: "done", rule: "judge" } },
      },
      { orgId: f.org.id, runId: r!.id, seq: 5, kind: "message", data: { messageId: reply!.id } },
    ]);

    const rep = await autonomyReport(f.db, { day, orgId: f.org.id });
    expect(rep.total.promiseUnkept).toBe(1);
    expect(rep.total.promiseIgnored).toBe(0);
    expect(rep.total.untriedNudged).toBe(1);
    expect(rep.total.untriedResolved).toBe(1);
    expect(rep.total.endedRuns).toBe(1);
    expect(rep.total.resolvedRuns).toBe(1);
    expect(rep.resolution.byBrain).toEqual([{ brain: "model", ended: 1, resolved: 1, capped: 0 }]);

    if (!process.env.TEST_DATABASE_URL) {
      const plan = rowsOf<{ "QUERY PLAN": string }>(
        await f.db.execute(sql`explain ${autonomySql({ from: day, days: 1, orgId: f.org.id })}`),
      )
        .map((row) => row["QUERY PLAN"])
        .join("\n");
      // Ensure partition bounds appear on messages lookups and no separate LAST_ENDING lateral remains in runs.
      expect(plan).toContain("created_at >=");
      expect(plan).toContain("created_at <=");
    }
  });

  test("work-results set-based productivity and continuity queries match expected semantics", async () => {
    f = await setup();
    const person = { type: "person" as const, userId: f.owner.id };
    const task = await createIssue({ db: f.db, pubsub: f.pubsub }, person, f.org.id, { title: "Ship fix" });
    const start = new Date(Date.UTC(2026, 2, 10));
    const end = new Date(start.getTime() + 45_000);
    const now = new Date(Date.UTC(2026, 2, 12));
    const triggerId = crypto.randomUUID();

    const [r] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        issueId: task.id,
        status: "done",
        trigger: "mention",
        hop: 1,
        threadRootId: triggerId,
        triggerMessageId: triggerId,
        createdAt: start,
        updatedAt: end,
        finishedAt: end,
      })
      .returning();
    await addRunStep(f.db, r!, "context", { modelFailover: { from: "a", to: "b" } });
    await f.db
      .update(schema.agentRunSteps)
      .set({ createdAt: new Date(start.getTime() + 5_000) })
      .where(eq(schema.agentRunSteps.runId, r!.id));
    await f.db.update(schema.issues).set({ status: "done" }).where(eq(schema.issues.id, task.id));
    await f.db.insert(schema.issueActivity).values({
      orgId: f.org.id,
      issueId: task.id,
      authorType: "agent",
      authorId: f.agent.id,
      kind: "event",
      text: "",
      event: "status_changed",
      data: { to: "done" },
      createdAt: new Date(end.getTime() + 1000),
    });

    const out = await workResults(f.db, f.owner.id, f.org.id, now);
    expect(out.agents).toEqual([{ id: f.agent.id, name: f.agent.name, tasks: 1, autonomous: 1, usd: 0 }]);
    expect(out.continuity.resumed).toBe(1);
    expect(out.continuity.events[0]).toMatchObject({ state: "resumed", durationSeconds: 40 });
  });

  test("work-recovery resumes parked runs with large TOAST transcripts using targeted JSONB projections", async () => {
    f = await setup();
    const { machineId } = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
      name: "Workstation",
      os: "linux",
      arch: "x64",
      version: "0.9.0",
      protocol: MACHINE_PROTOCOL_VERSION,
      exec: true,
    });
    await f.db.update(schema.machines).set({ online: true }).where(eq(schema.machines.id, machineId));

    const now = new Date();
    const hugeBody = "A".repeat(120_000);
    const [trigger] = await f.db
      .insert(schema.messages)
      .values({
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "Continue big task",
        createdAt: new Date(now.getTime() - 120_000),
      })
      .returning();

    const [parked] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: trigger!.id,
        triggerMessageId: trigger!.id,
        trigger: "mention",
        hop: 1,
        status: "waiting_input",
        waitingMachineId: machineId,
        updatedAt: new Date(now.getTime() - 60_000),
        transcript: {
          system: [hugeBody],
          messages: [{ role: "user", content: [{ type: "text", text: hugeBody }] }],
          waitingForBrain: { waitId: "w-1", machineId, code: "machine_offline" },
          workRecovery: { attempts: 0, machineId },
        },
      })
      .returning();

    const sweep = await revisitOpenWork({ db: f.db, pubsub: f.pubsub }, { machineId, trigger: "reconnect", now });
    expect(sweep.resumedRuns).toEqual([parked!.id]);
    const jobs = await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, "agent_run.execute"));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.payload).toMatchObject({ runId: parked!.id, wait: "w-1" });
  });
});

describe("Wave 23: email double-download elimination, single IMAP session, and Gmail metadata fetches", () => {
  test("mail send downloads each Drive attachment once (not twice) and preserves approval card names", async () => {
    mf = await mailSetup();
    const account = await imapAccount(mf);
    const ctx = await runContext(mf.f);
    await giveMail(mf, account.id, "read_write", { sendWithoutAsking: true, allowedRecipients: ["@acme.com"] });

    const actor = {
      type: "agent" as const,
      agentId: ctx.agentId,
      channelId: ctx.channelId,
      threadId: null,
      runId: ctx.runId,
    };
    const fileIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const a = await createFileArtifact(mf.f.artifactDeps, actor, mf.f.org.id, {
        title: `doc-${i}.pdf`,
        name: `doc-${i}.pdf`,
        bytes: new TextEncoder().encode(`%PDF-1.4 file-${i}`),
        contentType: "application/pdf",
      });
      fileIds.push(a.id);
    }

    // Wrap platform blob store `get` to count exact blob downloads.
    let blobGets = 0;
    const origGet = mf.f.platformBlobs.get.bind(mf.f.platformBlobs);
    mf.f.platformBlobs.get = async (key) => {
      blobGets++;
      return origGet(key);
    };

    const input = { to: ["bia@acme.com"], subject: "Arquivos", body: "Seguem.", attachments: fileIds };
    const sent = await mf.tools.invoke(ctx, { toolUseId: "tu_multi", name: "mail_support_send", input });
    expect(sent.type).toBe("result");
    expect(sent.type === "result" && sent.output.isError).toBeUndefined();
    expect(mf.box.state.sent).toHaveLength(1);
    expect(mf.box.state.sent[0]?.attachments).toHaveLength(4);
    // Exactly 1 download per file (4 total), NOT 2× (8) across checkSend + executeSend!
    expect(blobGets).toBe(4);
  });

  test("mail attachment opens mailbox once on both cold and post-read invocations", async () => {
    mf = await mailSetup();
    const account = await imapAccount(mf);
    await giveMail(mf, account.id, "read");
    mf.box.add({
      id: "m-cold",
      from: { address: "bob@acme.com" },
      subject: "Cold",
      attachments: [{ id: "att-1", filename: "cold.csv", contentType: "text/csv", size: 4 }],
    });
    mf.box.state.attachments.set("m-cold/att-1", {
      filename: "cold.csv",
      contentType: "text/csv",
      data: new TextEncoder().encode("x,y\n"),
    });

    let openCalls = 0;
    const origOpen = mf.box.connector.open;
    mf.box.connector.open = async (acc) => {
      openCalls++;
      return origOpen(acc);
    };

    const ctx = await runContext(mf.f);
    // Cold attachment (without prior read): single mailbox open performs read + attachment prefetch.
    const cold = await mf.tools.invoke(ctx, {
      toolUseId: "tu_att_cold",
      name: "mail_support_attachment",
      input: { message_id: "m-cold", attachment_id: "att-1" },
    });
    expect(cold.type === "result" && cold.output.isError).toBeUndefined();
    expect(openCalls).toBe(1);

    // Warm attachment (after read): checkCall reuses recalled message, so attachment itself opens mailbox only once.
    openCalls = 0;
    const warm = await mf.tools.invoke(ctx, {
      toolUseId: "tu_att_warm",
      name: "mail_support_attachment",
      input: { message_id: "m-cold", attachment_id: "att-1" },
    });
    expect(warm.type === "result" && warm.output.isError).toBeUndefined();
    expect(openCalls).toBe(1);
  });

  test("google-mail adapter search, poller, and reply use format=metadata with bounded concurrency", async () => {
    const requestedUrls: string[] = [];
    let inFlight = 0;
    let peakInFlight = 0;
    const ids = Array.from({ length: 20 }, (_, i) => `gm-${i}`);

    const fakeFetch = (async (inputUrl: string | URL) => {
      const url = String(inputUrl);
      requestedUrls.push(url);
      if (url.includes("/messages?")) {
        return Response.json({ messages: ids.map((id) => ({ id, threadId: `thr-${id}` })) });
      }
      if (url.includes("/history?")) {
        return Response.json({
          historyId: "200",
          history: [{ messagesAdded: ids.map((id) => ({ message: { id, labelIds: ["INBOX"] } })) }],
        });
      }
      if (url.includes("/messages/send")) {
        return Response.json({ id: "sent-1" });
      }
      const match = url.match(/\/messages\/([^/?]+)/);
      if (match) {
        inFlight++;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        await Bun.sleep(5);
        inFlight--;
        const id = decodeURIComponent(match[1]!);
        return Response.json({
          id,
          threadId: `thr-${id}`,
          labelIds: ["INBOX", "UNREAD"],
          snippet: `Snippet for ${id}`,
          payload: {
            headers: [
              { name: "From", value: "alice@example.com" },
              { name: "To", value: "me@example.com" },
              { name: "Subject", value: `Subject ${id}` },
              { name: "Date", value: new Date().toISOString() },
              { name: "Message-ID", value: `<${id}@example.com>` },
            ],
          },
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const adapter = createGoogleMailAdapter({ fetch: fakeFetch });
    const provider = await adapter.connector.open({
      id: "acc-1",
      orgId: "org-1",
      provider: "gmail",
      via: "google",
      address: "me@example.com",
      accessToken: "tok",
    });

    const searched = await provider.search({ limit: 20 });
    expect(searched).toHaveLength(20);
    expect(peakInFlight).toBeLessThanOrEqual(8);
    expect(requestedUrls.filter((u) => u.includes("format=full"))).toEqual([]);
    expect(requestedUrls.filter((u) => u.includes("format=metadata")).length).toBe(20);

    // Poller newMessages also uses format=metadata + bounded concurrency.
    requestedUrls.length = 0;
    peakInFlight = 0;
    const polled = await adapter.poller.newMessages(
      { id: "acc-1", orgId: "org-1", provider: "gmail", via: "google", address: "me@example.com", accessToken: "tok" },
      "INBOX",
      { lastUid: 0, uidValidity: 0, cursor: "100" },
      { limit: 20 },
    );
    expect(polled.messages).toHaveLength(20);
    expect(peakInFlight).toBeLessThanOrEqual(8);
    expect(requestedUrls.filter((u) => u.includes("format=full"))).toEqual([]);
    expect(requestedUrls.filter((u) => u.includes("format=metadata")).length).toBe(20);

    // Reply prepareOutgoing uses format=metadata (only headers + threadId needed).
    requestedUrls.length = 0;
    await provider.send({
      to: ["alice@example.com"],
      cc: [],
      bcc: [],
      subject: "Re: Subject gm-0",
      text: "Thanks!",
      inReplyTo: "gm-0",
    });
    expect(requestedUrls.filter((u) => u.includes("format=full"))).toEqual([]);
    expect(requestedUrls.some((u) => u.includes("/messages/gm-0?format=metadata"))).toBe(true);
  });

  test("native gmail_search bounds concurrency and gmail_reply uses format=metadata", async () => {
    f = await setup();
    const ids = Array.from({ length: 18 }, (_, i) => `nat-${i}`);
    const urls: string[] = [];
    let inFlight = 0;
    let peak = 0;
    const http = (async (inputUrl: string | URL) => {
      const url = String(inputUrl);
      urls.push(url);
      if (url.includes("/messages?")) {
        return Response.json({ messages: ids.map((id) => ({ id, threadId: `t-${id}` })) });
      }
      if (url.includes("/messages/send")) {
        return Response.json({ id: "s-1", threadId: "t-nat-0" });
      }
      inFlight++;
      if (inFlight > peak) peak = inFlight;
      await Bun.sleep(5);
      inFlight--;
      return Response.json({
        id: "nat-0",
        threadId: "t-nat-0",
        labelIds: ["INBOX"],
        snippet: "Hello",
        payload: {
          headers: [
            { name: "From", value: "sender@example.com" },
            { name: "To", value: "me@example.com" },
            { name: "Subject", value: "Hello" },
            { name: "Date", value: new Date().toISOString() },
            { name: "Message-ID", value: "<nat-0@example.com>" },
          ],
        },
      });
    }) as unknown as typeof fetch;

    const call = {
      secret: { accessToken: "ya29.test" },
      connection: {
        id: crypto.randomUUID(),
        orgId: f.org.id,
        label: "Google",
        accountLabel: "me@example.com",
        accountId: "sub-1",
        oauthScopes: "https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send",
      },
      http,
      db: f.db,
      ctx: {
        db: f.db,
        orgId: f.org.id,
        agentId: f.agent.id,
        runId: crypto.randomUUID(),
        channelId: f.general.id,
        threadRootId: crypto.randomUUID(),
        triggerMessageId: crypto.randomUUID(),
      },
      file: async () => {
        throw new Error("unused");
      },
    };

    const searched = await gmailTools.gmail_search!.run({ limit: 18 }, call);
    expect(searched.data).toMatchObject({ count: 18 });
    expect(peak).toBeLessThanOrEqual(8);

    urls.length = 0;
    await gmailTools.gmail_reply!.run({ message_id: "nat-0", body: "Got it." }, call);
    expect(urls.filter((u) => u.includes("format=full"))).toEqual([]);
    expect(urls.some((u) => u.includes("/messages/nat-0?format=metadata"))).toBe(true);
  });
});
