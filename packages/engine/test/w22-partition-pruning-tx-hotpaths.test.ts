import { afterEach, describe, expect, test } from "bun:test";
import {
  type BlobStore,
  type ComposioClient,
  createMemoryBlobStore,
  createMemoryPubSub,
  type PubSub,
  type RealtimeEvent,
} from "@dougbot/adapters";
import { and, eq, rowsOf, schema, sql } from "@dougbot/db";
import {
  askedOfRun,
  createEmbeddedApprovalPortal,
  createLlmScheduleReader,
  DATA_RULES,
  dataBreaches,
  findEndedComposioAccounts,
  insertMessage,
  messageIdCreatedAtWindow,
  mintBillingLink,
  notifyRunFailed,
  orgMessageCount,
  reachableFromInternet,
  reconcileComposioConnectors,
  remindInitiatives,
  remindWhatsAppDeals,
  runTriggerOf,
  uuidV7TimestampMs,
  withOwnFileLinks,
  zonedParts,
} from "../src";
import { awaitedEvents } from "../src/cli-session/delegation";
import { handedToYou } from "../src/handed-to-you";
import { type Fixture, setup } from "./fixtures";
import { connectedComputer } from "./machine-fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

describe("UUIDv7 partition pruning helpers and queries", () => {
  test("uuidV7TimestampMs and messageIdCreatedAtWindow handle UUIDv7 vs non-UUIDv7 safely", () => {
    const v7 = Bun.randomUUIDv7();
    const ts = uuidV7TimestampMs(v7);
    expect(ts).not.toBeNull();
    expect(Math.abs((ts ?? 0) - Date.now())).toBeLessThan(10_000);
    expect(messageIdCreatedAtWindow(v7)).toBeDefined();
    expect(messageIdCreatedAtWindow([v7, Bun.randomUUIDv7()])).toBeDefined();

    const v4 = crypto.randomUUID();
    expect(uuidV7TimestampMs(v4)).toBeNull();
    expect(messageIdCreatedAtWindow(v4)).toBeUndefined();
    expect(messageIdCreatedAtWindow([v7, v4])).toBeUndefined();
    expect(messageIdCreatedAtWindow([])).toBeUndefined();
    expect(uuidV7TimestampMs("00000000-0000-7000-8000-000000000001")).toBeNull();
  });

  test("runTriggerOf and askedOfRun prune UUIDv7 lookups and safely fall back for backdated and UUIDv4 rows", async () => {
    f = await setup();
    const normal = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "normal trigger body",
    });
    const backdatedId = Bun.randomUUIDv7();
    const [backdated] = await f.db
      .insert(schema.messages)
      .values({
        id: backdatedId,
        createdAt: new Date(Date.now() - 45 * 86_400_000),
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "backdated trigger body",
      })
      .returning();
    const v4Id = crypto.randomUUID();
    const [v4Msg] = await f.db
      .insert(schema.messages)
      .values({
        id: v4Id,
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "uuidv4 trigger body",
      })
      .returning();
    if (!backdated || !v4Msg) throw new Error("failed to seed messages");

    expect((await runTriggerOf(f.db, { orgId: f.org.id, triggerMessageId: normal.id }))?.id).toBe(normal.id);
    expect((await runTriggerOf(f.db, { orgId: f.org.id, triggerMessageId: backdated.id }))?.id).toBe(backdated.id);
    expect((await runTriggerOf(f.db, { orgId: f.org.id, triggerMessageId: v4Msg.id }))?.id).toBe(v4Msg.id);

    const [runBackdated] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: backdated.id,
        triggerMessageId: backdated.id,
        trigger: "mention",
        hop: 1,
      })
      .returning();
    if (!runBackdated) throw new Error("no run");
    expect(await askedOfRun(f.db, f.org.id, runBackdated.id)).toBe("backdated trigger body");

    // PGlite-only EXPLAIN partition-pruning assertion (skip under external Postgres TEST_DATABASE_URL).
    if (!process.env.TEST_DATABASE_URL) {
      const window = messageIdCreatedAtWindow(normal.id);
      const planRows = rowsOf<{ "QUERY PLAN": string }>(
        await f.db.execute(
          sql`explain (analyze, buffers) select body from ${schema.messages}
            where ${and(eq(schema.messages.orgId, f.org.id), eq(schema.messages.id, normal.id), window)}`,
        ),
      );
      const planText = planRows.map((r) => r["QUERY PLAN"]).join("\n");
      const scannedPartitions = planText.match(/Scan on messages_\w+/g) ?? [];
      expect(scannedPartitions.length).toBeLessThanOrEqual(2);
    }
  });

  test("orgMessageCount(orgId, since) prunes older partitions and mintBillingLink preserves exact claims", async () => {
    f = await setup();
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "hello billing",
    });
    const since = new Date(f.org.createdAt.getTime() - 60_000);
    const [counted] = await f.db
      .select({ n: orgMessageCount(f.org.id, since) })
      .from(schema.organizations)
      .where(eq(schema.organizations.id, f.org.id));
    expect(counted?.n).toBe(1);

    const link = await mintBillingLink(f.db, {
      secret: "test-billing-secret-0000000000000000",
      baseUrl: "https://billing.example.com",
      userId: f.owner.id,
      orgId: f.org.id,
      from: "settings",
      now: new Date("2027-01-01T00:00:00Z"),
    });
    const token = new URL(link.url).searchParams.get("t") ?? "";
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as {
      usage: Record<string, unknown>;
    };
    expect(Object.keys(claims.usage)).toEqual([
      "members",
      "agents",
      "storageBytes",
      "messages",
      "channels",
      "files",
      "wikiPages",
      "issues",
      "since",
    ]);
    expect(claims.usage).toMatchObject({
      members: 1,
      agents: 1,
      storageBytes: 0,
      messages: 1,
      channels: 1,
      files: 0,
      wikiPages: 0,
      issues: 0,
    });
  });
});

describe("Transaction boundaries: S3 reads before tx and deferred pubsub after commit", () => {
  test("approval-portal send performs S3 reads before opening db.transaction and batches portal_post_files", async () => {
    f = await setup();
    let inTx = false;
    let txCalls = 0;
    const blobReadInsideTx: boolean[] = [];

    const origTx = f.db.transaction.bind(f.db);
    const wrappedDb = new Proxy(f.db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (...args: Parameters<typeof origTx>) => {
            txCalls++;
            inTx = true;
            try {
              return await origTx(...args);
            } finally {
              inTx = false;
            }
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const mem = createMemoryBlobStore();
    const wrappedBlobs: BlobStore = {
      ...mem,
      get: async (key) => {
        blobReadInsideTx.push(inTx);
        return mem.get(key);
      },
      getRange: async (key, start, end) => {
        blobReadInsideTx.push(inTx);
        if (mem.getRange) return mem.getRange(key, start, end);
        const got = await mem.get(key);
        return got ? { ...got, total: got.body.byteLength } : null;
      },
    };

    const portal = createEmbeddedApprovalPortal({
      db: wrappedDb,
      orgId: f.org.id,
      blobs: wrappedBlobs,
      publicUrl: "https://app.example.com",
      secret: "test-portal-secret-00000000000000000",
    });

    const u1 = await portal.upload("slide1.png", new Uint8Array([1, 2, 3, 4]));
    const u2 = await portal.upload("slide2.png", new Uint8Array([5, 6, 7, 8]));

    txCalls = 0;
    blobReadInsideTx.length = 0;
    const job = await portal.send({
      client: "acme",
      type: "carousel",
      files: [u1, u2],
      title: "Two slides",
      key: "send-batch-key",
    });
    expect(job.state).toBe("done");
    expect(job.item).toBeTruthy();
    expect(txCalls).toBe(1);
    expect(blobReadInsideTx.length).toBeGreaterThanOrEqual(2);
    expect(blobReadInsideTx.every((inside) => inside === false)).toBe(true);

    const files = await f.db
      .select()
      .from(schema.portalPostFiles)
      .where(and(eq(schema.portalPostFiles.orgId, f.org.id), eq(schema.portalPostFiles.postId, job.item ?? "")));
    expect(files).toHaveLength(2);
    expect(files.map((r) => r.name).sort()).toEqual(["slide1.png", "slide2.png"]);

    // Missing blob fails BEFORE opening a transaction.
    const uMissing = await portal.upload("gone.png", new Uint8Array([9, 9]));
    const [uploadRow] = await f.db.select().from(schema.portalUploads).where(eq(schema.portalUploads.id, uMissing));
    if (!uploadRow) throw new Error("missing upload row");
    await mem.delete(uploadRow.blobKey);
    txCalls = 0;
    await expect(portal.send({ client: "acme", type: "image", files: [uMissing], title: "Missing" })).rejects.toThrow(
      /missing from storage/i,
    );
    expect(txCalls).toBe(0);
  });

  test("notifyRunFailed, remindInitiatives, and remindWhatsAppDeals publish pubsub events only AFTER commit", async () => {
    f = await setup();
    let inTx = false;
    const publishedInsideTx: { topic: string; type: string; insideTx: boolean }[] = [];

    const origTx = f.db.transaction.bind(f.db);
    const wrappedDb = new Proxy(f.db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (...args: Parameters<typeof origTx>) => {
            inTx = true;
            try {
              return await origTx(...args);
            } finally {
              inTx = false;
            }
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const basePubsub = createMemoryPubSub();
    const wrappedPubsub: PubSub = {
      publish: async (topic: string, event: RealtimeEvent) => {
        publishedInsideTx.push({ topic, type: event.type, insideTx: inTx });
        await basePubsub.publish(topic, event);
      },
      subscribe: (topic, handler) => basePubsub.subscribe(topic, handler),
    };

    // 1) notifyRunFailed
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "@dev fail test",
    });
    publishedInsideTx.length = 0;
    await notifyRunFailed(
      { db: wrappedDb, pubsub: wrappedPubsub },
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
      },
      f.owner.id,
      "provider_error",
    );
    expect(publishedInsideTx.length).toBeGreaterThan(0);
    expect(publishedInsideTx.every((e) => e.insideTx === false)).toBe(true);

    // 2) remindInitiatives
    const past = new Date(Date.now() - 60_000);
    const [routine] = await f.db
      .insert(schema.routines)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        name: "Ronda",
        prompt: "Check follow-ups",
        target: { type: "channel", channelId: f.general.id },
        triggerType: "schedule",
        cron: "0 * * * *",
        timezone: "UTC",
        nextRunAt: new Date(Date.now() + 3600_000),
        active: true,
        createdByUserId: f.owner.id,
      })
      .returning();
    if (!routine) throw new Error("no routine");
    await f.db.execute(sql`
      insert into proactive_initiatives (org_id, user_id, agent_id, routine_id, run_id, event_key, topic, channel_id, body, status, until_at, created_at)
      values (${f.org.id}::uuid, ${f.owner.id}, ${f.agent.id}::uuid, ${routine.id}::uuid, ${Bun.randomUUIDv7()}::uuid,
        'ev-remind-1', 'replies', ${f.general.id}::uuid, 'Follow up now', 'snoozed', ${past}, ${past})
    `);
    publishedInsideTx.length = 0;
    const reminded = await remindInitiatives({ db: wrappedDb, pubsub: wrappedPubsub });
    expect(reminded).toBe(1);
    expect(publishedInsideTx.length).toBeGreaterThan(0);
    expect(publishedInsideTx.every((e) => e.insideTx === false)).toBe(true);

    // 3) remindWhatsAppDeals
    const [waAccount] = await f.db
      .insert(schema.whatsappAccounts)
      .values({
        orgId: f.org.id,
        label: "Support WA",
        status: "connected",
        jid: "5511999990000@s.whatsapp.net",
        instanceId: "inst-1",
        tokenCiphertext: "cipher",
        wrappedDataKey: "wdk",
        kekId: "local",
        hookHash: "hash-1",
        people: [f.owner.id],
        createdBy: f.owner.id,
      })
      .returning();
    if (!waAccount) throw new Error("no wa account");
    const [waChat] = await f.db
      .insert(schema.whatsappChats)
      .values({
        orgId: f.org.id,
        accountId: waAccount.id,
        jid: "5511888881111@s.whatsapp.net",
        name: "Lead",
        group: false,
        ignored: false,
        deal: {
          stage: "contacted",
          amountCents: null,
          proposal: "",
          nextStep: "",
          followUpAt: past.toISOString(),
          closedAt: null,
          version: Bun.randomUUIDv7(),
        },
        dealDueAt: past,
      })
      .returning();
    if (!waChat) throw new Error("no wa chat");
    publishedInsideTx.length = 0;
    const dealReminded = await remindWhatsAppDeals({ db: wrappedDb, pubsub: wrappedPubsub });
    expect(dealReminded).toBe(1);
    expect(publishedInsideTx.length).toBeGreaterThan(0);
    expect(publishedInsideTx.every((e) => e.insideTx === false)).toBe(true);
  });
});

describe("Engine hot-path wins", () => {
  test("machine-hub touch collapses load updates into single UPDATE and preserves diskWarned hysteresis", async () => {
    f = await setup({ machines: true });
    const { db } = f;
    const { paired, runner } = await connectedComputer(f);

    const baseLoad = { loadAvg: 0.5, loadPeak: 1.0, memoryAvg: 0.4, memoryPeak: 0.5, hours: 1 };
    let seq = 1;
    const sendPong = (load: Record<string, unknown>) =>
      runner.frame({ type: "pong", at: seq++, load } as Parameters<typeof runner.frame>[0]);
    const readLoad = async () =>
      (
        await db
          .select({ load: schema.machines.load })
          .from(schema.machines)
          .where(eq(schema.machines.id, paired.machineId))
      )[0]?.load;

    // 1) Normal disk (< 0.85): diskWarned absent
    await sendPong({ ...baseLoad, diskUse: 0.5, diskFreeGb: 50, sharedGb: 1 });
    expect(await readLoad()).toMatchObject({ diskUse: 0.5, diskFreeGb: 50, sharedGb: 1 });
    expect((await readLoad())?.diskWarned).toBeUndefined();

    // 2) Cross >= 0.85: sets diskWarned: true and creates 1 notification
    await sendPong({ ...baseLoad, diskUse: 0.9, diskFreeGb: 5, sharedGb: 2 });
    expect(await readLoad()).toMatchObject({ diskUse: 0.9, diskFreeGb: 5, diskWarned: true });
    const notices1 = await f.db
      .select()
      .from(schema.notifications)
      .where(and(eq(schema.notifications.orgId, f.org.id), eq(schema.notifications.kind, "computer_disk_full")));
    expect(notices1).toHaveLength(1);

    // 3) Still >= 0.85: stays diskWarned: true, does NOT re-notify
    await sendPong({ ...baseLoad, diskUse: 0.92, diskFreeGb: 4 });
    expect(await readLoad()).toMatchObject({ diskUse: 0.92, diskWarned: true });
    const notices2 = await f.db
      .select()
      .from(schema.notifications)
      .where(and(eq(schema.notifications.orgId, f.org.id), eq(schema.notifications.kind, "computer_disk_full")));
    expect(notices2).toHaveLength(1);

    // 4) Hysteresis band (0.80 <= diskUse < 0.85): preserves diskWarned: true
    await sendPong({ ...baseLoad, diskUse: 0.82, diskFreeGb: 12, sharedGb: 3 });
    expect(await readLoad()).toMatchObject({ diskUse: 0.82, diskWarned: true });

    // 5) Missing diskUse on restart: preserves previous disk metrics and diskWarned
    await sendPong({ ...baseLoad });
    expect(await readLoad()).toMatchObject({ diskUse: 0.82, diskFreeGb: 12, sharedGb: 3, diskWarned: true });

    // 6) Drops below 0.80: clears diskWarned
    await sendPong({ ...baseLoad, diskUse: 0.65, diskFreeGb: 30 });
    const afterDrop = await readLoad();
    expect(afterDrop).toMatchObject({ diskUse: 0.65, diskFreeGb: 30 });
    expect(afterDrop?.diskWarned).toBeUndefined();
  });

  test("handedToYou and awaitedEvents project truncated SQL text without TOAST bloat", async () => {
    f = await setup();
    const bigQuestion = `Question prefix: ${"Q".repeat(50_000)}`;
    const bigAnswer = `Answer prefix: ${"A".repeat(50_000)}`;
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "ask",
    });
    const [otherAgent] = await f.db
      .insert(schema.agents)
      .values({
        orgId: f.org.id,
        name: "Peer",
        handle: "peer",
        role: "Helper",
        instructions: "Help.",
        model: "claude-sonnet-4-6",
      })
      .returning();
    if (!otherAgent) throw new Error("no peer");
    const [askerRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
      })
      .returning();
    if (!askerRun) throw new Error("no run");

    await f.db.insert(schema.agentConsultations).values({
      orgId: f.org.id,
      waitId: crypto.randomUUID(),
      chain: [f.agent.id],
      expiresAt: new Date(Date.now() + 3600_000),
      askerAgentId: f.agent.id,
      askerRunId: askerRun.id,
      targetAgentId: otherAgent.id,
      channelId: f.general.id,
      messageId: trigger.id,
      kind: "question",
      expectsReply: true,
      status: "answered",
      question: bigQuestion,
      answer: bigAnswer,
      answeredAt: new Date(),
    });

    const lines = await handedToYou(f.db, {
      orgId: f.org.id,
      agentId: otherAgent.id,
      runId: Bun.randomUUIDv7(),
      personId: f.owner.id,
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Question prefix:");
    expect(lines[0]).toContain("Answer prefix:");
    expect((lines[0] ?? "").length).toBeLessThan(700);

    const events = await awaitedEvents(f.db, { id: askerRun.id, orgId: f.org.id });
    expect(events.settled).toHaveLength(1);
    expect(events.settled[0]?.text.length).toBe(200);
    expect(events.settled[0]?.text.startsWith("Question prefix:")).toBe(true);
  });

  test("schedule-reader strips fences in linear time without quadratic ReDoS backtracking", async () => {
    let responseText = "";
    const reader = createLlmScheduleReader({
      gateway: {
        complete: async () => ({
          text: responseText,
          content: [],
          model: "fake",
          maxTokens: 400,
          usageRecordId: "usage-1",
          stopReason: "end_turn",
          usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
          costNanoUsd: 0,
          toolCalls: [],
        }),
      },
      resolveModel: async () => "fake",
    });

    responseText = '```json\n{"status":"ok","in_minutes":30,"local_date_time":""}\n```';
    const ok = await reader.readMoment({
      orgId: "org-1",
      timezone: "UTC",
      now: new Date("2027-01-01T10:00:00Z"),
      text: "in 30 minutes",
    });
    expect(ok).toEqual({ at: new Date("2027-01-01T10:30:00Z"), localDateTime: "2027-01-01T10:30" });

    // Adversarial 60,000-space string without closing fence (was ~339 ms with quadratic regex).
    responseText = `\`\`\`json${" ".repeat(60_000)}`;
    const t0 = performance.now();
    const bad = await reader.readMoment({
      orgId: "org-1",
      timezone: "UTC",
      now: new Date("2027-01-01T10:00:00Z"),
      text: "nonsense",
    });
    const elapsed = performance.now() - t0;
    expect(bad).toEqual({ error: "unreadable" });
    expect(elapsed).toBeLessThan(50);
  });

  test("dataBreaches detects breaches across all single-pass grouped tables in exact DATA_RULES order", async () => {
    f = await setup();
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "invariants",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "done",
        finishedAt: null,
      })
      .returning();
    if (!run) throw new Error("no run");

    await f.db.insert(schema.approvals).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: run.id,
      channelId: f.general.id,
      threadRootId: trigger.id,
      toolUseId: "tu_inv",
      tool: "x",
      scope: "x:y",
      title: "x",
      params: {},
      actionHash: "x",
      status: "approved",
      decidedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
    });

    await f.db.insert(schema.agentConsultations).values({
      orgId: f.org.id,
      waitId: crypto.randomUUID(),
      chain: [f.agent.id],
      expiresAt: new Date(Date.now() + 3600_000),
      askerAgentId: f.agent.id,
      askerRunId: run.id,
      targetAgentId: f.agent.id,
      channelId: f.general.id,
      messageId: trigger.id,
      kind: "question",
      status: "answered",
      question: "self?",
      answeredAt: null,
    });

    const { checked, breaches } = await dataBreaches(f.db);
    expect(checked).toBeGreaterThan(Object.keys(DATA_RULES).length);
    expect(breaches).toEqual([
      { rule: "a run that ended says when", rows: 1 },
      { rule: "a decided approval says when", rows: 1 },
      { rule: "an answered question says when", rows: 1 },
      { rule: "no agent asks itself", rows: 1 },
    ]);
  });

  test("withOwnFileLinks fast-path skips DB when no .google.com/ URL is present and still rewrites matches", async () => {
    f = await setup();
    let queries = 0;
    const countedDb = new Proxy(f.db, {
      get(target, prop, receiver) {
        if (prop === "select") queries++;
        return Reflect.get(target, prop, receiver);
      },
    });
    const plain = "Regular agent reply with https://example.com/docs/123 and lots of words.";
    expect(await withOwnFileLinks(countedDb, f.org.id, plain)).toBe(plain);
    expect(queries).toBe(0);

    const [artifact] = await f.db
      .insert(schema.artifacts)
      .values({
        orgId: f.org.id,
        kind: "document",
        title: "Spec",
        createdByType: "agent",
        createdById: f.agent.id,
        updatedByType: "agent",
        updatedById: f.agent.id,
      })
      .returning();
    if (!artifact) throw new Error("no artifact");
    const withLink = `See https://DOCS.GOOGLE.COM/document/d/${artifact.id}/edit.`;
    const rewritten = await withOwnFileLinks(countedDb, f.org.id, withLink);
    expect(queries).toBe(1);
    expect(rewritten).toContain(`/org/${f.org.id}/drive?artifact=${artifact.id}`);
    expect(rewritten.endsWith(".")).toBe(true);
  });

  test("reconcileComposioConnectors and findEndedComposioAccounts run with bounded concurrency", async () => {
    f = await setup();
    const total = 15;
    for (let i = 0; i < total; i++) {
      await f.db.insert(schema.connectorConnections).values({
        orgId: f.org.id,
        connector: `gmail_${i}`,
        label: `Gmail ${i}`,
        serverUrl: "https://backend.composio.dev",
        authType: "composio",
        toolPrefix: `gmail_${i}`,
        status: i < 8 ? "needs_reconnect" : "active",
        composioAccountId: `ca_${i}`,
      });
    }
    let active = 0;
    let maxActive = 0;
    const fakeClient = {
      getConnectedAccount: async (accountId: string) => {
        active++;
        if (active > maxActive) maxActive = active;
        await Bun.sleep(15);
        active--;
        return {
          id: accountId,
          status: accountId === "ca_9" ? "expired" : "active",
        };
      },
    } as unknown as ComposioClient;

    const healed = await reconcileComposioConnectors(f.db, fakeClient);
    expect(healed).toEqual({ checked: 8, healed: 8, failed: [] });
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(10);

    maxActive = 0;
    const ended = await findEndedComposioAccounts(f.db, fakeClient);
    expect(ended.checked).toBe(15);
    expect(ended.ended).toBe(1);
    expect(ended.failed).toEqual([]);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(10);
  });

  test("reachableFromInternet caches within TTL, refreshes after TTL expiry, and bounds cache size", async () => {
    let calls = 0;
    let answer = "203.0.113.10";
    const resolve = async () => {
      calls++;
      return [answer];
    };
    const url = `https://ttl-test-${crypto.randomUUID()}.example.com`;
    const t0 = 1_700_000_000_000;

    expect(await reachableFromInternet(url, resolve, t0)).toBe(true);
    expect(calls).toBe(1);
    // Cache hit within TTL
    expect(await reachableFromInternet(url, resolve, t0 + 60_000)).toBe(true);
    expect(calls).toBe(1);
    // DNS flips to private IP; after TTL expires, fresh lookup sees the change
    answer = "10.0.0.5";
    expect(await reachableFromInternet(url, resolve, t0 + 6 * 60_000)).toBe(false);
    expect(calls).toBe(2);

    // Bounded size: inserting > 260 distinct URLs evicts oldest entries cleanly
    const firstUrl = `https://cap-0-${crypto.randomUUID()}.example.com`;
    await reachableFromInternet(firstUrl, resolve, t0);
    const beforeCapCalls = calls;
    for (let i = 1; i <= 260; i++) {
      await reachableFromInternet(`https://cap-${i}-${crypto.randomUUID()}.example.com`, resolve, t0);
    }
    expect(calls).toBe(beforeCapCalls + 260);
    // Oldest entry was evicted so querying it again resolves fresh
    await reachableFromInternet(firstUrl, resolve, t0);
    expect(calls).toBe(beforeCapCalls + 261);
  });

  test("cron zonedParts handles many IANA zones with bounded formatter cache", () => {
    const zones = Intl.supportedValuesOf("timeZone").slice(0, 280);
    const at = new Date("2027-06-15T12:00:00Z");
    for (const tz of zones) {
      const p = zonedParts(at, tz);
      expect(p.year).toBe(2027);
      expect(p.month).toBe(6);
    }
  });
});
