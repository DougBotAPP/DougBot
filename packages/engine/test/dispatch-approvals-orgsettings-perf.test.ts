import { afterEach, describe, expect, test } from "bun:test";
import { channelTopic, userTopic } from "@dougbot/adapters";
import { and, countQueries, eq, schema, sql } from "@dougbot/db";
import {
  AGENT_TASK_LIMIT_DEFAULT,
  channelLeadModeOf,
  clearCaches,
  commonInstructionsForOrg,
  createAgent,
  decideApprovals,
  dispatchMentions,
  enableCaches,
  expireApprovals,
  forgetHouseBalances,
  getGuardrailsConfig,
  getOrgSettingsCached,
  type HouseAi,
  houseAiState,
  INBOX_JOB,
  insertMessage,
  instinctModeOf,
  notificationCounts,
  notifyApproval,
  notifyMessage,
  notifyReaction,
  orgPersonLimits,
  orgUsageCaps,
  setChannelLeadMode,
  setCommonInstructions,
  setInstinctMode,
  setPersonLimits,
  setPurchaseLimit,
  setUsageCaps,
  setWorkspaceApprovalsLevel,
  updateGuardrailPolicies,
  updateOrgSettings,
  uuidV7TimestampMs,
  verifyAuditChain,
  workspaceApprovalsLevel,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  enableCaches(false);
  forgetHouseBalances();
  const current = f;
  f = undefined;
  await current?.close();
});

describe("Bulk approvals decisions & expiry parity and SQL budget", () => {
  test("decideApprovals (25 approvals, 3 admins) preserves exact audit chain, events, counts and cuts SQL >15x", async () => {
    f = await setup();
    const { db, pubsub, org, owner, general, agent } = f;
    const bruno = await addMember(db, org.id, "admin", "bruno");
    const carla = await addMember(db, org.id, "admin", "carla");
    await db.insert(schema.channelMembers).values([
      { orgId: org.id, channelId: general.id, userId: bruno.id },
      { orgId: org.id, channelId: general.id, userId: carla.id },
    ]);

    const agentList = [agent];
    for (let i = 0; i < 4; i++) {
      const a = await createAgent(
        db,
        owner.id,
        org.id,
        { name: `Bot${i}`, handle: `bot${i}` },
        { model: "claude-sonnet-5-5" },
      );
      await db.insert(schema.channelMembers).values({ orgId: org.id, channelId: general.id, agentId: a.id });
      agentList.push(a);
    }

    const future = new Date(Date.now() + 3_600_000);
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) {
      const ag = agentList[i % agentList.length];
      if (!ag) throw new Error("missing agent");
      const cardMsg = await insertMessage(db, {
        orgId: org.id,
        channelId: general.id,
        author: { type: "agent", agentId: ag.id, runId: crypto.randomUUID(), hop: 1 },
        body: `Card ${i}`,
      });
      const [run] = await db
        .insert(schema.agentRuns)
        .values({
          orgId: org.id,
          agentId: ag.id,
          channelId: general.id,
          threadRootId: cardMsg.id,
          triggerMessageId: cardMsg.id,
          trigger: "mention",
          hop: 1,
          status: "waiting_approval",
        })
        .returning();
      if (!run) throw new Error("missing run");
      const [row] = await db
        .insert(schema.approvals)
        .values({
          orgId: org.id,
          runId: run.id,
          agentId: ag.id,
          channelId: general.id,
          messageId: cardMsg.id,
          ownerUserId: null,
          toolUseId: crypto.randomUUID(),
          threadRootId: cardMsg.id,
          tool: "notes_create_page",
          scope: "notes:write",
          params: { title: `Page ${i}` },
          title: `Create page ${i}`,
          actionHash: crypto.randomUUID(),
          expiresAt: future,
        })
        .returning();
      if (!row) throw new Error("missing approval");
      await notifyApproval({ db, pubsub }, row, [owner.id, bruno.id, carla.id]);
      ids.push(row.id);
    }

    // Also create a right-hand action card message listing all 25 ids so `via` resolution is tested in bulk too.
    const viaCard = await insertMessage(db, {
      orgId: org.id,
      channelId: general.id,
      author: { type: "agent", agentId: agent.id, runId: crypto.randomUUID(), hop: 1 },
      body: "Pending approvals",
      meta: { actionCard: { kind: "approvals", params: { approvalIds: ids } } },
    });

    const channelEvents: unknown[] = [];
    const countsByUser = new Map<string, { unread: number; waiting: number }[]>();
    const unsubs = [
      pubsub.subscribe(channelTopic(general.id), (e) => {
        if ((e as { type?: string }).type === "approval.decided") channelEvents.push(e);
      }),
      ...[owner.id, bruno.id, carla.id].map((uid) =>
        pubsub.subscribe(userTopic(org.id, uid), (e) => {
          const ev = e as { type?: string; unread?: number; waiting?: number };
          if (ev.type === "notification.counts") {
            const list = countsByUser.get(uid) ?? [];
            list.push({ unread: ev.unread ?? -1, waiting: ev.waiting ?? -1 });
            countsByUser.set(uid, list);
          }
        }),
      ),
    ];

    try {
      const { result, queries } = await countQueries(() =>
        decideApprovals({ db, pubsub }, owner.id, org.id, { ids, decision: "approve", via: viaCard.id }),
      );

      expect(result.approvals).toHaveLength(25);
      expect(result.skipped).toEqual([]);
      expect(result.approvals.every((a) => a.status === "approved")).toBe(true);
      // Previously 330+ SQL statements; batched path must stay <= 25 SQL statements!
      expect(queries).toBeLessThanOrEqual(25);

      // Channel events published for all 25 approvals.
      expect(channelEvents).toHaveLength(25);

      // Every approval's resume job enqueued in outbox.
      const resumeJobs = await db
        .select()
        .from(schema.outbox)
        .where(and(eq(schema.outbox.orgId, org.id), eq(schema.outbox.kind, "agent_run.execute")));
      expect(resumeJobs).toHaveLength(25);

      // Audit chain is strictly valid and records `via` on all 25 rows.
      const integrity = await verifyAuditChain(db, org.id);
      expect(integrity.ok).toBe(true);
      const auditRows = await db
        .select()
        .from(schema.auditLog)
        .where(and(eq(schema.auditLog.orgId, org.id), eq(schema.auditLog.action, "approval.approved")));
      expect(auditRows).toHaveLength(25);
      expect(auditRows.every((r) => r.details.via === agent.id)).toBe(true);

      // All 75 notifications (25 approvals × 3 admins) are resolved, and grouped badge counts match fresh counts!
      const openNotifs = await db
        .select()
        .from(schema.notifications)
        .where(and(eq(schema.notifications.orgId, org.id), eq(schema.notifications.kind, "approval")));
      expect(openNotifs).toHaveLength(75);
      expect(openNotifs.every((n) => n.doneAt !== null)).toBe(true);

      for (const uid of [owner.id, bruno.id, carla.id]) {
        const fresh = await notificationCounts({ db, pubsub }, uid, org.id);
        expect(countsByUser.get(uid)?.at(-1)).toEqual(fresh);
      }
    } finally {
      for (const off of unsubs) off();
    }
  });

  test("expireApprovals (25 expired approvals, 3 admins) preserves exact audit/resumes/notifications within <= 20 SQL", async () => {
    f = await setup();
    const { db, pubsub, org, owner, general, agent } = f;
    const bruno = await addMember(db, org.id, "admin", "bruno");
    const carla = await addMember(db, org.id, "admin", "carla");
    const past = new Date(Date.now() - 60_000);

    for (let i = 0; i < 25; i++) {
      const cardMsg = await insertMessage(db, {
        orgId: org.id,
        channelId: general.id,
        author: { type: "agent", agentId: agent.id, runId: crypto.randomUUID(), hop: 1 },
        body: `Expired card ${i}`,
      });
      const [run] = await db
        .insert(schema.agentRuns)
        .values({
          orgId: org.id,
          agentId: agent.id,
          channelId: general.id,
          threadRootId: cardMsg.id,
          triggerMessageId: cardMsg.id,
          trigger: "mention",
          hop: 1,
          status: "waiting_approval",
        })
        .returning();
      if (!run) throw new Error("missing run");
      const [row] = await db
        .insert(schema.approvals)
        .values({
          orgId: org.id,
          runId: run.id,
          agentId: agent.id,
          channelId: general.id,
          messageId: cardMsg.id,
          ownerUserId: null,
          toolUseId: crypto.randomUUID(),
          threadRootId: cardMsg.id,
          tool: "notes_create_page",
          scope: "notes:write",
          params: {},
          title: `Expired ${i}`,
          actionHash: crypto.randomUUID(),
          expiresAt: past,
        })
        .returning();
      if (!row) throw new Error("missing approval");
      await notifyApproval({ db, pubsub }, row, [owner.id, bruno.id, carla.id]);
    }

    const { result, queries } = await countQueries(() => expireApprovals({ db, pubsub }));
    expect(result).toBe(25);
    expect(queries).toBeLessThanOrEqual(20);

    const integrity = await verifyAuditChain(db, org.id);
    expect(integrity.ok).toBe(true);
    const expiredAudit = await db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.orgId, org.id), eq(schema.auditLog.action, "approval.expired")));
    expect(expiredAudit).toHaveLength(25);
    const resumes = await db
      .select()
      .from(schema.outbox)
      .where(and(eq(schema.outbox.orgId, org.id), eq(schema.outbox.kind, "agent_run.execute")));
    expect(resumes).toHaveLength(25);
    const notifs = await db
      .select()
      .from(schema.notifications)
      .where(and(eq(schema.notifications.orgId, org.id), eq(schema.notifications.kind, "approval")));
    expect(notifs.every((n) => n.doneAt !== null)).toBe(true);
  });

  test("partial card decision retargets inbox notification to remaining pending approval", async () => {
    f = await setup();
    const { db, pubsub, org, owner, general, agent } = f;
    const cardMsg = await insertMessage(db, {
      orgId: org.id,
      channelId: general.id,
      author: { type: "agent", agentId: agent.id, runId: crypto.randomUUID(), hop: 1 },
      body: "Shared card",
    });
    const future = new Date(Date.now() + 3_600_000);
    const [a1, a2] = await db
      .insert(schema.approvals)
      .values([
        {
          orgId: org.id,
          agentId: agent.id,
          channelId: general.id,
          messageId: cardMsg.id,
          ownerUserId: owner.id,
          toolUseId: crypto.randomUUID(),
          threadRootId: cardMsg.id,
          tool: "notes_create_page",
          scope: "notes:write",
          params: { n: 1 },
          title: "First action",
          actionHash: crypto.randomUUID(),
          expiresAt: future,
          createdAt: new Date(Date.now() - 2000),
        },
        {
          orgId: org.id,
          agentId: agent.id,
          channelId: general.id,
          messageId: cardMsg.id,
          ownerUserId: owner.id,
          toolUseId: crypto.randomUUID(),
          threadRootId: cardMsg.id,
          tool: "notes_create_page",
          scope: "notes:write",
          params: { n: 2 },
          title: "Second action",
          actionHash: crypto.randomUUID(),
          expiresAt: future,
          createdAt: new Date(Date.now() - 1000),
        },
      ])
      .returning();
    if (!a1 || !a2) throw new Error("missing approvals");
    await notifyApproval({ db, pubsub }, a1, [owner.id]);

    await decideApprovals({ db, pubsub }, owner.id, org.id, { ids: [a1.id], decision: "approve" });
    const [notif] = await db
      .select()
      .from(schema.notifications)
      .where(and(eq(schema.notifications.orgId, org.id), eq(schema.notifications.kind, "approval")));
    expect(notif?.doneAt).toBeNull();
    expect((notif?.source as { approvalId?: string } | undefined)?.approvalId).toBe(a2.id);
  });
});

describe("Notification producers UUIDv7 partition pruning and fallback parity", () => {
  test("prunes 28 partitions to 1 on point lookups, prunes thread participants, and falls back for non-UUIDv7/backdated rows", async () => {
    f = await setup();
    const { db, pubsub, org, owner, general } = f;
    const bruno = await addMember(db, org.id, "member", "bruno");
    const carla = await addMember(db, org.id, "member", "carla");
    await db.insert(schema.channelMembers).values([
      { orgId: org.id, channelId: general.id, userId: bruno.id },
      { orgId: org.id, channelId: general.id, userId: carla.id },
    ]);

    // Create 27 monthly partitions (24 past + current + 2 future) alongside default.
    const now = new Date();
    const baseYear = now.getUTCFullYear();
    const baseMonth = now.getUTCMonth();
    for (let offset = -24; offset <= 2; offset++) {
      const start = new Date(Date.UTC(baseYear, baseMonth + offset, 1));
      const end = new Date(Date.UTC(baseYear, baseMonth + offset + 1, 1));
      const ym = `${start.getUTCFullYear()}_${String(start.getUTCMonth() + 1).padStart(2, "0")}`;
      await db.execute(
        sql.raw(
          `CREATE TABLE IF NOT EXISTS messages_${ym} PARTITION OF messages FOR VALUES FROM ('${start.toISOString()}') TO ('${end.toISOString()}')`,
        ),
      );
    }

    const root = await insertMessage(db, {
      orgId: org.id,
      channelId: general.id,
      author: { type: "person", userId: owner.id },
      body: "Thread root",
    });
    const reply1 = await insertMessage(db, {
      orgId: org.id,
      channelId: general.id,
      threadId: root.id,
      author: { type: "person", userId: bruno.id },
      body: "Reply 1",
    });
    const reply2 = await insertMessage(db, {
      orgId: org.id,
      channelId: general.id,
      threadId: root.id,
      author: { type: "person", userId: carla.id },
      body: "Reply 2",
    });

    // Verify UUIDv7 extraction works for Bun.randomUUIDv7() and returns null for UUIDv4.
    expect(uuidV7TimestampMs(root.id)).not.toBeNull();
    expect(uuidV7TimestampMs(crypto.randomUUID())).toBeNull();

    // Capture all SQL queries against `messages` during notifyMessage + notifyReaction and EXPLAIN them.
    const client = (
      db as unknown as { $client: { query: (q: string, p?: unknown[], o?: unknown) => Promise<unknown> } }
    ).$client;
    const origQ = client.query.bind(client);
    const captured: { sql: string; params: unknown[] }[] = [];
    client.query = (q: string, p?: unknown[], o?: unknown) => {
      if (q.includes('from "messages"') && !q.startsWith("EXPLAIN")) {
        captured.push({ sql: q, params: p ?? [] });
      }
      return origQ(q, p, o);
    };
    try {
      await notifyMessage({ db, pubsub }, org.id, reply2.id);
      await notifyReaction({ db, pubsub }, { orgId: org.id, messageId: reply1.id, userId: carla.id });
    } finally {
      client.query = origQ;
    }

    const countMessageScans = (node: Record<string, unknown>): number => {
      let n = typeof node["Relation Name"] === "string" && String(node["Relation Name"]).startsWith("messages") ? 1 : 0;
      if (Array.isArray(node.Plans)) {
        for (const child of node.Plans as Record<string, unknown>[]) n += countMessageScans(child);
      }
      return n;
    };

    expect(captured.length).toBeGreaterThanOrEqual(4);
    for (const q of captured) {
      const res = (await origQ(`EXPLAIN (ANALYZE, FORMAT JSON) ${q.sql}`, q.params)) as {
        rows: { "QUERY PLAN": [{ Plan: Record<string, unknown> }] }[];
      };
      const plan = res.rows[0]?.["QUERY PLAN"]?.[0]?.Plan;
      if (!plan) throw new Error("missing EXPLAIN plan");
      const scans = countMessageScans(plan);
      if (q.sql.includes("distinct")) {
        // Thread participants query filters by channel_id + created_at >= rootFloor: skips all 24 past partitions.
        expect(q.sql).toContain('"channel_id"');
        expect(scans).toBeLessThanOrEqual(5);
      } else {
        // Point lookup pruned to 1 partition (2 near month boundary).
        expect(scans).toBeLessThanOrEqual(2);
      }
    }

    // Fallback parity #1: non-UUIDv7 (UUIDv4) historical message ID.
    const v4Id = crypto.randomUUID();
    const oldDate = new Date(Date.UTC(baseYear, baseMonth - 6, 15));
    await db.insert(schema.messages).values({
      id: v4Id,
      createdAt: oldDate,
      orgId: org.id,
      channelId: general.id,
      authorType: "person",
      authorUserId: owner.id,
      body: "Historical UUIDv4 message",
    });
    await notifyReaction({ db, pubsub }, { orgId: org.id, messageId: v4Id, userId: bruno.id });
    const v4Notif = await db
      .select()
      .from(schema.notifications)
      .where(and(eq(schema.notifications.orgId, org.id), eq(schema.notifications.groupKey, `reaction:${v4Id}`)));
    expect(v4Notif).toHaveLength(1);

    // Fallback parity #2: UUIDv7 ID generated today whose `created_at` was backdated 4 months ago.
    const backdatedId = Bun.randomUUIDv7();
    const backdatedAt = new Date(Date.UTC(baseYear, baseMonth - 4, 10));
    await db.insert(schema.messages).values({
      id: backdatedId,
      createdAt: backdatedAt,
      orgId: org.id,
      channelId: general.id,
      authorType: "person",
      authorUserId: owner.id,
      body: "Backdated UUIDv7 root",
    });
    const backdatedReply = Bun.randomUUIDv7();
    await db.insert(schema.messages).values({
      id: backdatedReply,
      createdAt: new Date(backdatedAt.getTime() + 5_000),
      orgId: org.id,
      channelId: general.id,
      threadId: backdatedId,
      authorType: "person",
      authorUserId: bruno.id,
      body: "Backdated reply",
    });
    await notifyMessage({ db, pubsub }, org.id, backdatedReply);
    const backdatedNotif = await db
      .select()
      .from(schema.notifications)
      .where(and(eq(schema.notifications.orgId, org.id), eq(schema.notifications.groupKey, `thread:${backdatedId}`)));
    expect(backdatedNotif).toHaveLength(1);
    expect(backdatedNotif[0]?.userId).toBe(owner.id);
  });
});

describe("Multi-agent dispatch batching parity and SQL budget", () => {
  test("dispatchMentions for 20 agents creates 20 runs + 20 outbox jobs in <= 15 SQL statements (down from 126)", async () => {
    f = await setup();
    const { db, org, owner, general } = f;
    const allAgents = [f.agent];
    for (let i = 0; i < 19; i++) {
      const a = await createAgent(
        db,
        owner.id,
        org.id,
        { name: `Agent${i}`, handle: `ag${i}` },
        { model: "claude-sonnet-5-5" },
      );
      await db.insert(schema.channelMembers).values({ orgId: org.id, channelId: general.id, agentId: a.id });
      allAgents.push(a);
    }

    const msg = await insertMessage(db, {
      orgId: org.id,
      channelId: general.id,
      author: { type: "person", userId: owner.id },
      body: `${allAgents.map((a) => `@${a.handle}`).join(" ")} please review`,
    });

    const { result, queries } = await countQueries(() =>
      dispatchMentions(db, { orgId: org.id, messageId: msg.id }, { maxHops: 4 }),
    );
    expect(result.runs).toHaveLength(20);
    expect(result.dropped).toBeUndefined();
    expect(queries).toBeLessThanOrEqual(15);

    const outboxRows = await db
      .select()
      .from(schema.outbox)
      .where(and(eq(schema.outbox.orgId, org.id), eq(schema.outbox.kind, "agent_run.execute")));
    expect(outboxRows).toHaveLength(20);

    // Replay is idempotent.
    const replay = await dispatchMentions(db, { orgId: org.id, messageId: msg.id }, { maxHops: 4 });
    expect(replay.runs).toHaveLength(0);
  });

  test("batched createAgentRuns handles mixed join, task_limit parking, fresh creation, and dropped mentions accurately", async () => {
    f = await setup();
    const { db, org, owner, general } = f;
    const aJoin = f.agent;
    const aLimited = await createAgent(
      db,
      owner.id,
      org.id,
      { name: "Limited", handle: "limited" },
      { model: "claude-sonnet-5-5" },
    );
    const aFresh = await createAgent(
      db,
      owner.id,
      org.id,
      { name: "Fresh", handle: "fresh" },
      { model: "claude-sonnet-5-5" },
    );
    const aOutside = await createAgent(
      db,
      owner.id,
      org.id,
      { name: "Outside", handle: "outside" },
      { model: "claude-sonnet-5-5" },
    );
    await db.insert(schema.channelMembers).values([
      { orgId: org.id, channelId: general.id, agentId: aLimited.id },
      { orgId: org.id, channelId: general.id, agentId: aFresh.id },
    ]);

    // Give aJoin an active run in the thread so it joins.
    const root = await insertMessage(db, {
      orgId: org.id,
      channelId: general.id,
      author: { type: "person", userId: owner.id },
      body: "Thread start",
    });
    const [existingRun] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: aJoin.id,
        channelId: general.id,
        threadRootId: root.id,
        triggerMessageId: root.id,
        trigger: "mention",
        hop: 1,
        status: "queued",
      })
      .returning();

    // Saturate aLimited's task limit (AGENT_TASK_LIMIT_DEFAULT = 4) with queued runs in separate threads.
    for (let i = 0; i < AGENT_TASK_LIMIT_DEFAULT; i++) {
      const m = await insertMessage(db, {
        orgId: org.id,
        channelId: general.id,
        author: { type: "person", userId: owner.id },
        body: `Busy ${i}`,
      });
      await db.insert(schema.agentRuns).values({
        orgId: org.id,
        agentId: aLimited.id,
        channelId: general.id,
        threadRootId: m.id,
        triggerMessageId: m.id,
        trigger: "mention",
        hop: 1,
        status: "queued",
      });
    }

    const triggerMsg = await insertMessage(db, {
      orgId: org.id,
      channelId: general.id,
      threadId: root.id,
      author: { type: "person", userId: owner.id },
      body: "@dev @limited @fresh @outside check this",
    });
    // Force `aOutside` into mentionedAgentIds to test dropped-mention classification.
    await db
      .update(schema.messages)
      .set({ mentionedAgentIds: [aJoin.id, aLimited.id, aFresh.id, aOutside.id] })
      .where(and(eq(schema.messages.orgId, org.id), eq(schema.messages.id, triggerMsg.id)));

    const res = await dispatchMentions(db, { orgId: org.id, messageId: triggerMsg.id }, { maxHops: 4 });
    // Only aFresh created a brand-new run.
    expect(res.runs.map((r) => r.agentId)).toEqual([aFresh.id]);
    expect(res.dropped).toEqual([{ agentId: aOutside.id, handle: "outside", reason: "not_in_channel" }]);

    // aJoin received triggerMsg in its pendingMessageIds.
    if (!existingRun) throw new Error("missing existing run");
    const [updatedJoinRun] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, existingRun.id));
    expect(updatedJoinRun?.pendingMessageIds).toContain(triggerMsg.id);

    // aLimited got parked with INBOX_JOB and parkReason = task_limit.
    const parked = await db
      .select()
      .from(schema.outbox)
      .where(and(eq(schema.outbox.orgId, org.id), eq(schema.outbox.kind, INBOX_JOB)));
    expect(parked).toHaveLength(1);
    expect(parked[0]?.payload).toMatchObject({
      agentId: aLimited.id,
      messageId: triggerMsg.id,
      parkReason: "task_limit",
    });
  });
});

describe("Unified getOrgSettingsCached + invalidation parity + bounded map caps", () => {
  test("cold 8-reader burst shares 1 organization_settings SQL, warm reads execute 0 SQL, and every writer invalidates immediately", async () => {
    f = await setup();
    const { db, pubsub, org, owner } = f;
    enableCaches(true);
    clearCaches();

    const readAll = () =>
      Promise.all([
        orgUsageCaps(db, org.id),
        getGuardrailsConfig(db, org.id),
        commonInstructionsForOrg(db, org.id),
        instinctModeOf(db, org.id),
        channelLeadModeOf(db, org.id),
        orgPersonLimits(db, org.id),
        workspaceApprovalsLevel(db, org.id),
        getOrgSettingsCached(db, org.id),
      ]);

    const cold = await countQueries(readAll);
    expect(cold.queries).toBe(1);

    const warm = await countQueries(readAll);
    expect(warm.queries).toBe(0);

    // Every writer must invalidate caches.orgSettings immediately.
    await setUsageCaps(db, owner.id, org.id, { stops: "everything", workspace: { dailyUsd: 25 } });
    expect((await orgUsageCaps(db, org.id)).workspace?.dailyUsd).toBe(25);

    await updateGuardrailPolicies(db, owner.id, org.id, { domains: { mode: "denylist", list: ["evil.example"] } });
    expect((await getGuardrailsConfig(db, org.id)).domains.list).toEqual(["evil.example"]);

    await setCommonInstructions(db, owner.id, org.id, "Always write tests.");
    expect(await commonInstructionsForOrg(db, org.id)).toBe("Always write tests.");

    await setInstinctMode(db, owner.id, org.id, false);
    expect(await instinctModeOf(db, org.id)).toBe(false);

    await setPurchaseLimit(db, owner.id, org.id, 5000);
    expect((await getOrgSettingsCached(db, org.id))?.purchaseLimitCents).toBe(5000);

    await setChannelLeadMode(db, owner.id, org.id, "explicit");
    expect(await channelLeadModeOf(db, org.id)).toBe("explicit");

    await setPersonLimits(db, owner.id, org.id, {
      default: 10_000_000_000,
      roles: {},
      people: {},
      onLimit: "notify",
      warn: true,
    });
    expect((await orgPersonLimits(db, org.id)).default).toBe(10_000_000_000);

    await setWorkspaceApprovalsLevel(db, owner.id, org.id, "always", { pubsub });
    expect(await workspaceApprovalsLevel(db, org.id)).toBe("always");

    await updateOrgSettings(db, owner.id, org.id, { timezone: "America/Sao_Paulo" });
    expect((await getOrgSettingsCached(db, org.id))?.timezone).toBe("America/Sao_Paulo");

    // Inside a transaction, getOrgSettingsCached bypasses cache and reads tx state.
    await db.transaction(async (tx) => {
      await tx
        .update(schema.organizationSettings)
        .set({ instinctMode: true })
        .where(eq(schema.organizationSettings.orgId, org.id));
      expect(await instinctModeOf(tx, org.id)).toBe(true);
      await tx
        .update(schema.organizationSettings)
        .set({ instinctMode: false })
        .where(eq(schema.organizationSettings.orgId, org.id));
    });
  });

  test("house-ai balances cache evicts oldest entries past 1,000-entry cap", async () => {
    f = await setup();
    const { db, org } = f;
    await db
      .insert(schema.organizationSettings)
      .values({ orgId: org.id, houseAi: true })
      .onConflictDoUpdate({ target: schema.organizationSettings.orgId, set: { houseAi: true } });

    const callsByOrg = new Map<string, number>();
    const house: HouseAi = {
      apiKey: "k",
      media: {
        balance: async (orgId: string) => {
          callsByOrg.set(orgId, (callsByOrg.get(orgId) ?? 0) + 1);
          return { balance: 100 };
        },
        chargeAi: async () => ({ credits: 1, unpaid: 0, balance: 99, repeated: false }),
      },
    };
    // Seed org #0 (our real org) first.
    expect(await houseAiState(db, house, org.id)).toBe("ready");
    expect(callsByOrg.get(org.id)).toBe(1);
    // Second read hits cache.
    expect(await houseAiState(db, house, org.id)).toBe("ready");
    expect(callsByOrg.get(org.id)).toBe(1);

    // Insert 1,005 synthetic orgs with houseAi = true to trigger bounded eviction past 1,000 entries.
    const fakeOrgs: { id: string; slug: string; name: string }[] = [];
    for (let i = 0; i < 1_005; i++) {
      fakeOrgs.push({ id: crypto.randomUUID(), slug: `cap-org-${i}`, name: `Cap Org ${i}` });
    }
    await db.insert(schema.organizations).values(fakeOrgs);
    await db.insert(schema.organizationSettings).values(fakeOrgs.map((o) => ({ orgId: o.id, houseAi: true })));
    for (const o of fakeOrgs) {
      expect(await houseAiState(db, house, o.id)).toBe("ready");
    }

    // org.id was the oldest entry and must have been evicted -> re-fetches balance!
    expect(await houseAiState(db, house, org.id)).toBe("ready");
    expect(callsByOrg.get(org.id)).toBe(2);
  });
});
