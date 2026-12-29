import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import { noticeLendingComputers } from "../src/devices";
import { insertMessage, insertMessageWithRuns, listMessages } from "../src/messages";
import { EARLY_CHECK_JOB, scheduleParkedChecks } from "../src/parked-asks";
import { queueEmbeddingBackfill } from "../src/search";
import { createThreadFromRange, moveContextIntoThread } from "../src/threads";
import { closeDoneTurnThread } from "../src/turn-thread";

const UUIDV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("SQL UUIDv7 primary keys and LATERAL listWithRepliesBatched", () => {
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function seed() {
    const ctx = await createTestDatabase();
    close = ctx.close;
    const { db } = ctx;
    const [org] = await db.insert(schema.organizations).values({ name: "Acme" }).returning();
    const [user] = await db
      .insert(schema.users)
      .values({ id: "u-owner", email: "owner@example.com", name: "Owner" })
      .returning();
    if (!org || !user) throw new Error("seed failed");
    await db.insert(schema.organizationMembers).values({ orgId: org.id, userId: user.id, role: "owner" });
    const [channel] = await db.insert(schema.channels).values({ orgId: org.id, name: "general" }).returning();
    const [agent] = await db
      .insert(schema.agents)
      .values({ orgId: org.id, name: "Dev", handle: "dev", model: "claude-sonnet-5-5" })
      .returning();
    if (!channel || !agent) throw new Error("seed channel/agent failed");
    await db.insert(schema.channelMembers).values([
      { orgId: org.id, channelId: channel.id, userId: user.id },
      { orgId: org.id, channelId: channel.id, agentId: agent.id },
    ]);
    return { db, org, user, channel, agent };
  }

  test("insertMessageWithRuns, parked-asks, search backfill, turn-thread, and devices write UUIDv7 PKs", async () => {
    const { db, org, user, channel, agent } = await seed();

    // 1. insertMessageWithRuns: creates agent_runs + outbox rows + thread row (on reply_in_thread agent answer)
    const rootRes = await insertMessageWithRuns(
      db,
      {
        orgId: org.id,
        channelId: channel.id,
        author: { type: "person", userId: user.id },
        body: "@dev please check this",
      },
      { startRuns: true },
    );
    expect(rootRes.runs).toHaveLength(1);
    const runId = rootRes.runs[0]?.id ?? "";
    expect(runId).toMatch(UUIDV7);

    // Mark the run as reply_in_thread and post an agent reply in the thread to exercise threads + threads.assess inserts.
    await db.update(schema.agentRuns).set({ replyInThread: true }).where(eq(schema.agentRuns.id, runId));
    await insertMessageWithRuns(
      db,
      {
        orgId: org.id,
        channelId: channel.id,
        threadId: rootRes.message.id,
        author: { type: "agent", agentId: agent.id, runId, hop: 1 },
        body: "Working on it",
      },
      { startRuns: false },
    );

    const outboxRows = await db.select({ id: schema.outbox.id, kind: schema.outbox.kind }).from(schema.outbox);
    expect(outboxRows.length).toBeGreaterThanOrEqual(4);
    for (const row of outboxRows) expect(row.id).toMatch(UUIDV7);

    const threadRows = await db.select({ id: schema.threads.id }).from(schema.threads);
    expect(threadRows).toHaveLength(1);
    expect(threadRows[0]?.id).toMatch(UUIDV7);

    // 2. turn-thread.ts closeDoneTurnThread: inserts into threads when no row exists yet
    const root2 = await insertMessage(db, {
      orgId: org.id,
      channelId: channel.id,
      author: { type: "person", userId: user.id },
      body: "second root",
    });
    const [doneRun] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: channel.id,
        threadRootId: root2.id,
        triggerMessageId: root2.id,
        trigger: "mention",
        hop: 1,
        status: "done",
        replyInThread: true,
      })
      .returning();
    if (!doneRun) throw new Error("doneRun insert failed");
    await insertMessage(db, {
      orgId: org.id,
      channelId: channel.id,
      threadId: root2.id,
      author: { type: "agent", agentId: agent.id, runId: doneRun.id, hop: 1 },
      body: "Done!",
    });
    const closed = await closeDoneTurnThread(db, undefined, doneRun.id);
    expect(closed).toEqual({ channelId: channel.id, threadId: root2.id });
    const [closedThread] = await db.select().from(schema.threads).where(eq(schema.threads.rootMessageId, root2.id));
    expect(closedThread?.id).toMatch(UUIDV7);

    // 3. parked-asks.ts scheduleParkedChecks: inserts EARLY_CHECK_JOB into outbox
    const root3 = await insertMessage(db, {
      orgId: org.id,
      channelId: channel.id,
      author: { type: "person", userId: user.id },
      body: "third root",
    });
    const [waitingRun] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: channel.id,
        threadRootId: root3.id,
        triggerMessageId: root3.id,
        trigger: "mention",
        hop: 1,
        status: "waiting_input",
      })
      .returning();
    expect(waitingRun).toBeDefined();
    const followUp = await insertMessage(db, {
      orgId: org.id,
      channelId: channel.id,
      threadId: root3.id,
      author: { type: "person", userId: user.id },
      body: "actually never mind",
    });
    await scheduleParkedChecks(db, followUp);
    const parkedJobs = await db
      .select({ id: schema.outbox.id })
      .from(schema.outbox)
      .where(eq(schema.outbox.kind, EARLY_CHECK_JOB));
    expect(parkedJobs.length).toBeGreaterThanOrEqual(1);
    for (const j of parkedJobs) expect(j.id).toMatch(UUIDV7);

    // 4. search.ts queueEmbeddingBackfill: inserts search.reindex into outbox
    await db.insert(schema.searchDocuments).values({
      orgId: org.id,
      kind: "message",
      sourceId: root2.id,
      channelIds: [channel.id],
      title: "root2",
      body: "second root",
      sourceCreatedAt: new Date(),
    });
    const backfilled = await queueEmbeddingBackfill(db, { model: "text-embedding-3-small", kinds: ["message"] });
    expect(backfilled).toBe(1);
    const reindexJobs = await db
      .select({ id: schema.outbox.id })
      .from(schema.outbox)
      .where(eq(schema.outbox.kind, "search.reindex"));
    expect(reindexJobs).toHaveLength(1);
    expect(reindexJobs[0]?.id).toMatch(UUIDV7);

    // 5. devices.ts noticeLendingComputers: inserts notification with UUIDv7 PK
    await db.insert(schema.machines).values({
      orgId: org.id,
      name: "Laptop",
      kind: "connected",
      tokenHash: "hash-test-1",
      egressShare: true,
      egressNoticeDue: true,
      belongsToWorkspace: true,
      pairedByUserId: user.id,
    });
    const noticed = await noticeLendingComputers(db);
    expect(noticed).toBe(1);
    const notifs = await db
      .select({ id: schema.notifications.id })
      .from(schema.notifications)
      .where(eq(schema.notifications.kind, "device.internet_shared"));
    expect(notifs).toHaveLength(1);
    expect(notifs[0]?.id).toMatch(UUIDV7);
  });

  test("listWithRepliesBatched prevents a 700-reply hot thread from starving sibling threads and preserves order", async () => {
    const { db, org, user, channel } = await seed();
    const baseTime = Date.now() - 10 * 60_000;

    const roots: string[] = [];
    for (let i = 0; i < 11; i++) {
      const m = await insertMessage(db, {
        orgId: org.id,
        channelId: channel.id,
        author: { type: "person", userId: user.id },
        body: `Root ${i}`,
        createdAt: new Date(baseTime + i * 1_000),
      });
      roots.push(m.id);
    }

    const values: (typeof schema.messages.$inferInsert)[] = [];
    // 10 sibling threads with 5 older replies each
    for (let r = 1; r <= 10; r++) {
      for (let k = 0; k < 5; k++) {
        values.push({
          orgId: org.id,
          channelId: channel.id,
          threadId: roots[r],
          authorType: "person",
          authorUserId: user.id,
          body: `sibling-${r}-reply-${k}`,
          createdAt: new Date(baseTime + 20_000 + r * 100 + k * 10),
        });
      }
    }
    // 1 hot thread with 700 newer replies (exceeds the old flat LIMIT 600)
    for (let k = 0; k < 700; k++) {
      values.push({
        orgId: org.id,
        channelId: channel.id,
        threadId: roots[0],
        authorType: "person",
        authorUserId: user.id,
        body: `hot-reply-${k}`,
        createdAt: new Date(baseTime + 120_000 + k * 10),
      });
    }
    for (let i = 0; i < values.length; i += 100) {
      await db.insert(schema.messages).values(values.slice(i, i + 100));
    }

    const listed = await listMessages(db, user.id, org.id, channel.id, { includeReplies: true, limit: 20 });
    expect(listed).toHaveLength(11);

    const byId = new Map(listed.map((m) => [m.id, m]));
    const hot = byId.get(roots[0] ?? "");
    expect(hot?.replies?.count).toBe(700);
    expect(hot?.replies?.latest.map((m) => m.body)).toEqual(["hot-reply-697", "hot-reply-698", "hot-reply-699"]);

    // Every sibling thread gets its exact 3 latest replies in chronological order — zero starvation.
    for (let r = 1; r <= 10; r++) {
      const sibling = byId.get(roots[r] ?? "");
      expect(sibling?.replies?.count).toBe(5);
      expect(sibling?.replies?.latest.map((m) => m.body)).toEqual([
        `sibling-${r}-reply-2`,
        `sibling-${r}-reply-3`,
        `sibling-${r}-reply-4`,
      ]);
      expect(sibling?.replies?.lastAt).toBe(new Date(baseTime + 20_000 + r * 100 + 40).toISOString());
    }
  });

  test("listWithRepliesBatched still returns moved context messages older than a range thread root", async () => {
    const { db, org, user, channel } = await seed();
    const earlier = Date.now() - 60_000;
    const m1 = await insertMessage(db, {
      orgId: org.id,
      channelId: channel.id,
      author: { type: "person", userId: user.id },
      body: "older context 1",
      createdAt: new Date(earlier),
    });
    const m2 = await insertMessage(db, {
      orgId: org.id,
      channelId: channel.id,
      author: { type: "person", userId: user.id },
      body: "older context 2",
      createdAt: new Date(earlier + 1_000),
    });

    const thread = await createThreadFromRange({ db }, user.id, {
      orgId: org.id,
      channelId: channel.id,
      firstMessageId: m1.id,
      lastMessageId: m2.id,
      title: "Moved range",
    });
    await moveContextIntoThread({ db }, user.id, org.id, thread.id);

    const listed = await listMessages(db, user.id, org.id, channel.id, { includeReplies: true, limit: 20 });
    const rootView = listed.find((m) => m.id === thread.id);
    expect(rootView?.replies?.count).toBe(2);
    expect(rootView?.replies?.latest.map((m) => m.body)).toEqual(["older context 1", "older context 2"]);
  });
});
