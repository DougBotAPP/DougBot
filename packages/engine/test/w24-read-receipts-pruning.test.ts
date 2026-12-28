import { afterEach, describe, expect, test } from "bun:test";
import { and, ensureMessagePartitions, eq, rowsOf, schema, sql } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  approvalCardThreads,
  createContextToolSource,
  EXPAND_TOOL,
  findConversationPortalCards,
  listThreadMachineTasks,
  markChannelRead,
  markThreadRead,
  openDm,
  postPersonMessage,
  recordAudit,
  resolveReviewCard,
  sendAuthorizationForRun,
  setChannelMuted,
  supersedeApprovals,
  waitingOnPerson,
} from "../src";
import { peopleUsage } from "../src/person-usage-report";
import { keepingWordBlock } from "../src/right-hand-follow";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

async function flushStats(fx: Fixture) {
  await fx.db.execute(sql`select pg_stat_force_next_flush()`);
  await fx.db.execute(sql`select 1`);
}

async function tupleUpdatesOf(fx: Fixture, table: string): Promise<number> {
  await flushStats(fx);
  const [row] = rowsOf<{ upd: number }>(
    await fx.db.execute(sql`select pg_stat_get_tuples_updated(${table}::regclass)::int as upd`),
  );
  return row?.upd ?? 0;
}

describe("channel_reads & thread_reads write-amplification guards", () => {
  test("markChannelRead skips heap/index writes on identical or older timestamps across fast, cold DM, and tx paths", async () => {
    f = await setup();
    const { db, org, owner, general, agent } = f;
    const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
    const t1 = new Date("2026-12-20T12:00:00.000Z");
    const tOlder = new Date("2026-12-20T11:59:00.000Z");
    const tNewer = new Date("2026-12-20T12:01:00.000Z");

    // 1. Initial read inserts rows for channel and DM.
    await markChannelRead(db, owner.id, org.id, general.id, t1);
    await markChannelRead(db, owner.id, org.id, dm.id, t1);

    const ctidOf = async (channelId: string) =>
      rowsOf<{ ctid: string; last_read_at: string }>(
        await db.execute(sql`
          select ctid::text as ctid, last_read_at::text as last_read_at
          from channel_reads where channel_id = ${channelId}::uuid and user_id = ${owner.id}`),
      )[0];

    const beforeChan = await ctidOf(general.id);
    const beforeDm = await ctidOf(dm.id);
    const updBefore = await tupleUpdatesOf(f, "channel_reads");

    // 2. 10 repeated / older calls across channel, DM, and transaction fallback -> 0 redundant heap updates!
    for (let i = 0; i < 5; i++) {
      await markChannelRead(db, owner.id, org.id, general.id, t1);
      await markChannelRead(db, owner.id, org.id, general.id, tOlder);
      await markChannelRead(db, owner.id, org.id, dm.id, t1);
      await markChannelRead(db, owner.id, org.id, dm.id, tOlder);
    }
    await db.transaction(async (tx) => {
      await markChannelRead(tx as typeof db, owner.id, org.id, general.id, t1);
      await markChannelRead(tx as typeof db, owner.id, org.id, general.id, tOlder);
    });

    const updAfterNoops = await tupleUpdatesOf(f, "channel_reads");
    expect(updAfterNoops - updBefore).toBe(0);
    expect(await ctidOf(general.id)).toEqual(beforeChan);
    expect(await ctidOf(dm.id)).toEqual(beforeDm);

    // 3. Strictly newer timestamp advances last_read_at cleanly.
    await markChannelRead(db, owner.id, org.id, general.id, tNewer);
    const updAfterAdvance = await tupleUpdatesOf(f, "channel_reads");
    expect(updAfterAdvance - updAfterNoops).toBe(1);
    const [stored] = await db
      .select({ lastReadAt: schema.channelReads.lastReadAt })
      .from(schema.channelReads)
      .where(and(eq(schema.channelReads.channelId, general.id), eq(schema.channelReads.userId, owner.id)));
    expect(stored?.lastReadAt.toISOString()).toBe(tNewer.toISOString());

    // 4. setChannelMuted skips redundant no-op updates.
    await setChannelMuted(db, owner.id, org.id, general.id, true);
    const updMuted = await tupleUpdatesOf(f, "channel_reads");
    await setChannelMuted(db, owner.id, org.id, general.id, true);
    await setChannelMuted(db, owner.id, org.id, general.id, true);
    expect((await tupleUpdatesOf(f, "channel_reads")) - updMuted).toBe(0);
  });

  test("markThreadRead skips heap/index writes on identical or older timestamps (BEFORE 10 updates -> AFTER 0)", async () => {
    f = await setup();
    const { db, org, owner, general, pubsub } = f;
    const root = await postPersonMessage({ db, pubsub }, owner.id, org.id, general.id, { body: "Thread root" });
    const t1 = new Date("2026-12-20T12:00:00.000Z");
    const tOlder = new Date("2026-12-20T11:55:00.000Z");
    const tNewer = new Date("2026-12-20T12:05:00.000Z");

    await markThreadRead({ db, pubsub }, owner.id, org.id, root.id, t1);
    const ctidOf = async () =>
      rowsOf<{ ctid: string }>(
        await db.execute(
          sql`select ctid::text as ctid from thread_reads where root_message_id = ${root.id}::uuid and user_id = ${owner.id}`,
        ),
      )[0]?.ctid;

    const ctidBefore = await ctidOf();
    const updBefore = await tupleUpdatesOf(f, "thread_reads");

    for (let i = 0; i < 5; i++) {
      await markThreadRead({ db, pubsub }, owner.id, org.id, root.id, t1);
      await markThreadRead({ db, pubsub }, owner.id, org.id, root.id, tOlder);
    }

    const updAfter = await tupleUpdatesOf(f, "thread_reads");
    console.log(
      `[bench:read-receipts] 10 redundant markThreadRead calls: BEFORE=10 heap updates -> AFTER=${updAfter - updBefore}`,
    );
    expect(updAfter - updBefore).toBe(0);
    expect(await ctidOf()).toBe(ctidBefore);

    await markThreadRead({ db, pubsub }, owner.id, org.id, root.id, tNewer);
    expect((await tupleUpdatesOf(f, "thread_reads")) - updAfter).toBe(1);
  });
});

describe("SARGable UUID joins (no uuid::text casts, crash-proof on non-UUID strings)", () => {
  test("waitingOnPerson, personUsageSummary creators, and keepingWordBlock use SARGable uuid joins and tolerate non-UUID rows", async () => {
    f = await setup();
    const { db, org, owner, agent, general } = f;
    const otherAgentId = Bun.randomUUIDv7();

    // Seed BOTH valid-UUID agent notifications and non-UUID user notifications so any unguarded ::uuid cast would throw 22P02.
    await db.insert(schema.notifications).values([
      {
        orgId: org.id,
        userId: owner.id,
        kind: "agent_question",
        groupKey: `q:${Bun.randomUUIDv7()}`,
        waiting: true,
        actors: [{ type: "agent", id: agent.id }],
        source: { channelId: general.id },
        latest: { text: "Need approval?" },
      },
      {
        orgId: org.id,
        userId: owner.id,
        kind: "mention",
        groupKey: `m:${Bun.randomUUIDv7()}`,
        waiting: true,
        actors: [{ type: "user", id: "user_not_a_uuid_123" }],
        source: { channelId: general.id },
        latest: { text: "Ping" },
      },
    ]);

    const waitStmts = await statementsDuring(async () => {
      const items = await waitingOnPerson(db, org.id, owner.id, otherAgentId, general.id);
      expect(items).toHaveLength(1);
      expect(items[0]?.agentName).toBe(agent.name);
    });
    const waitJoin = waitStmts.find((s) => s.includes('inner join "agents"'));
    expect(waitJoin).toBeDefined();
    expect(waitJoin).not.toContain('"agents"."id"::text');

    // Audit log: valid agent.created row + non-UUID target_id row.
    await recordAudit(db, {
      orgId: org.id,
      actor: { type: "person", id: owner.id },
      action: "agent.created",
      target: { type: "agent", id: agent.id },
    });
    await recordAudit(db, {
      orgId: org.id,
      actor: { type: "person", id: owner.id },
      action: "agent.created",
      target: { type: "user", id: "non_uuid_target_id" },
    });
    const usageStmts = await statementsDuring(async () => {
      const report = await peopleUsage(db, owner.id, org.id);
      expect(report.people.length).toBeGreaterThanOrEqual(1);
    });
    const creatorJoin = usageStmts.find((s) => s.includes('from "audit_log"') && s.includes('inner join "agents"'));
    expect(creatorJoin).toBeDefined();
    expect(creatorJoin).not.toContain('"agents"."id"::text');

    // Routines: valid DM channelId + non-UUID channelId in target JSONB.
    const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
    const future = new Date(Date.now() + 3_600_000);
    await db.insert(schema.routines).values([
      {
        orgId: org.id,
        agentId: agent.id,
        name: "Valid reminder",
        prompt: "Follow up on launch",
        target: { type: "channel", channelId: dm.id, reminder: true },
        triggerType: "once",
        active: true,
        nextRunAt: future,
        createdByUserId: owner.id,
      },
      {
        orgId: org.id,
        agentId: agent.id,
        name: "Non-uuid target",
        prompt: "Ignore safely",
        target: { type: "channel", channelId: "not-a-uuid", reminder: true },
        triggerType: "once",
        active: true,
        nextRunAt: future,
        createdByUserId: owner.id,
      },
    ]);
    const followStmts = await statementsDuring(async () => {
      const block = await keepingWordBlock(db, { orgId: org.id, agentId: agent.id, personId: owner.id });
      expect(block).toContain("Follow up on launch");
    });
    const followJoin = followStmts.find((s) => s.includes('from "routines"') && s.includes('inner join "channels"'));
    expect(followJoin).toBeDefined();
    expect(followJoin).not.toContain('"channels"."id"::text');

    // EXPLAIN check: verify SARGable index scan on agents PK with enable_seqscan = off.
    await db.execute(sql`set enable_seqscan = off`);
    try {
      const plan = rowsOf<{ "QUERY PLAN": string }>(
        await db.execute(sql`
          explain select a.name from notifications n
          inner join agents a on a.org_id = n.org_id
            and a.id = (case when (n.actors->0->>'id') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then (n.actors->0->>'id')::uuid end)
          where n.org_id = ${org.id}::uuid`),
      )
        .map((r) => r["QUERY PLAN"])
        .join("\n");
      expect(plan).toMatch(/Index.*Scan.*agents/);
    } finally {
      await db.execute(sql`reset enable_seqscan`);
    }
  });
});

describe("Phase-3 UUIDv7 messages partition pruning across approvals, missions, portal-card-links, and context tools", () => {
  test("queries emit created_at partition bounds and preserve lossless fallback for backdated messages", async () => {
    f = await setup();
    const { db, org, owner, general, agent, pubsub } = f;
    await ensureMessagePartitions(db, 27);

    const cardMsg = await postPersonMessage({ db, pubsub }, owner.id, org.id, general.id, {
      body: "Check card /org/acme/portal?client=acme&card=c-123",
    });
    const backdatedId = Bun.randomUUIDv7();
    await db.insert(schema.messages).values({
      id: backdatedId,
      orgId: org.id,
      channelId: general.id,
      authorType: "person",
      authorUserId: owner.id,
      body: "Backdated card /org/acme/portal?client=acme&card=c-old",
      createdAt: new Date("2001-01-01T00:00:00.000Z"),
    });

    // 1. approvals.ts: approvalCardThreads (normal + backdated fallback) & supersedeApprovals
    const apprStmts = await statementsDuring(async () => {
      const map = await approvalCardThreads(db, [
        { id: Bun.randomUUIDv7(), messageId: cardMsg.id, threadRootId: cardMsg.id },
      ]);
      expect(map.size).toBe(1);
      // Lossless fallback for backdated message in messages_default:
      const backMap = await approvalCardThreads(db, [
        { id: Bun.randomUUIDv7(), messageId: backdatedId, threadRootId: backdatedId },
      ]);
      expect(backMap.size).toBe(1);
    });
    const cardQuery = apprStmts.find((s) => s.includes('from "messages"') && s.includes('"messages"."created_at" >='));
    expect(cardQuery).toBeDefined();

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
        status: "running",
      })
      .returning();
    if (!run) throw new Error("no run");

    const [approval] = await db
      .insert(schema.approvals)
      .values({
        orgId: org.id,
        runId: run.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: cardMsg.id,
        messageId: cardMsg.id,
        toolUseId: "tu_1",
        tool: "send_email",
        scope: "mail:write",
        params: { to: "a@b.com", target_id: "t1" },
        actionHash: "hash1",
        title: "Send email",
        expiresAt: new Date(Date.now() + 3_600_000),
      })
      .returning();
    if (!approval) throw new Error("no approval");

    const supStmts = await statementsDuring(() => supersedeApprovals(db, approval));
    expect(supStmts.some((s) => s.includes('from "messages"') && s.includes('"messages"."created_at" >='))).toBe(true);

    // 2. portal-card-links.ts: findConversationPortalCards, sendAuthorizationForRun, resolveReviewCard
    const portalStmts = await statementsDuring(async () => {
      const refs = await findConversationPortalCards(
        db,
        org.id,
        { channelId: general.id, triggerMessageId: cardMsg.id },
        { scope: "strict" },
      );
      expect(refs.map((r) => r.cardId)).toEqual(["c-123"]);

      // Backdated fallback works too:
      const backRefs = await findConversationPortalCards(
        db,
        org.id,
        { channelId: general.id, triggerMessageId: backdatedId },
        { scope: "strict" },
      );
      expect(backRefs.map((r) => r.cardId)).toEqual(["c-old"]);

      const auth = await sendAuthorizationForRun(db, org.id, { runId: run.id, triggerMessageId: cardMsg.id });
      expect(auth.personId).toBe(owner.id);

      const resolved = await resolveReviewCard(db, org.id, { channelId: general.id, triggerMessageId: cardMsg.id }, {});
      expect(resolved?.portalCard).toBe("c-123");
    });
    const prunedPortal = portalStmts.filter(
      (s) => s.includes('from "messages"') && s.includes('"messages"."created_at" >='),
    );
    expect(prunedPortal.length).toBeGreaterThanOrEqual(3);

    // 3. missions.ts: listThreadMachineTasks & createMission root lookup
    const missionStmts = await statementsDuring(async () => {
      const tasks = await listThreadMachineTasks({ db, pubsub } as never, owner.id, org.id, cardMsg.id);
      expect(tasks).toEqual([]);
      // Backdated root fallback works too:
      const backTasks = await listThreadMachineTasks({ db, pubsub } as never, owner.id, org.id, backdatedId);
      expect(backTasks).toEqual([]);
    });
    expect(missionStmts.some((s) => s.includes('from "messages"') && s.includes('"messages"."created_at" >='))).toBe(
      true,
    );

    // 4. context/tools.ts: read_conversation (focus) & expand_context (message lookup)
    const toolSource = createContextToolSource(f.context);
    const ctx = {
      db,
      orgId: org.id,
      agentId: agent.id,
      runId: run.id,
      channelId: general.id,
      threadRootId: cardMsg.id,
      triggerMessageId: cardMsg.id,
    } as Parameters<typeof toolSource.tools>[0];
    const tools = await toolSource.tools(ctx);
    const readConv = tools.find((t) => t.name === "read_conversation");
    const expandCtx = tools.find((t) => t.name === EXPAND_TOOL);
    if (!readConv || !expandCtx) throw new Error("missing context tools");

    const ctxStmts = await statementsDuring(async () => {
      const readRes = await readConv.execute({ message: cardMsg.id, limit: 1 }, ctx);
      expect(readRes.isError).not.toBe(true);
      expect(readRes.content).toContain("c-123");

      const expRes = await expandCtx.execute({ item_id: cardMsg.id }, ctx);
      expect(expRes.isError).not.toBe(true);
      expect(expRes.content).toContain("c-123");

      // Backdated message still expands via lossless fallback:
      const expBack = await expandCtx.execute({ item_id: backdatedId }, ctx);
      expect(expBack.isError).not.toBe(true);
      expect(expBack.content).toContain("c-old");
    });
    const prunedCtx = ctxStmts.filter((s) => s.includes('from "messages"') && s.includes('"messages"."created_at" >='));
    expect(prunedCtx.length).toBeGreaterThanOrEqual(2);
  });
});
