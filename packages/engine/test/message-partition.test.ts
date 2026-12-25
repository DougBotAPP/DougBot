import { afterEach, describe, expect, test } from "bun:test";
import { countQueries, type Database, eq, rowsOf, schema, sql } from "@dougbot/db";
import {
  announceMessageMemories,
  consolidateItem,
  createIssue,
  createLiveFile,
  createThreadFromRange,
  DEFAULT_PARTITION_MARGIN_MS,
  getMessage,
  insertMessageWithRuns,
  linkTaskThread,
  listMessages,
  messagePartitionBounds,
  moveContextIntoThread,
  openFileConversation,
  openTaskConversation,
  postPersonMessage,
  taskManager,
  uuidv7At,
  uuidv7TimestampMs,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

/** Adds 23 past monthly partitions (combined with default + current + 2 ahead = 27 total partitions). */
async function ensure27Partitions(db: Database): Promise<number> {
  const now = new Date();
  const baseYear = now.getUTCFullYear();
  const baseMonth = now.getUTCMonth();
  for (let offset = -23; offset < 0; offset++) {
    const start = new Date(Date.UTC(baseYear, baseMonth + offset, 1));
    const end = new Date(Date.UTC(baseYear, baseMonth + offset + 1, 1));
    const name = `messages_${start.getUTCFullYear()}_${String(start.getUTCMonth() + 1).padStart(2, "0")}`;
    await db.execute(
      sql.raw(
        `CREATE TABLE IF NOT EXISTS "${name}" PARTITION OF "messages" FOR VALUES FROM ('${start.toISOString()}') TO ('${end.toISOString()}')`,
      ),
    );
  }
  const parts = rowsOf<{ name: string }>(
    await db.execute(sql`
      select c.relname as name from pg_inherits i
      join pg_class c on c.oid = i.inhrelid
      join pg_class p on p.oid = i.inhparent
      where p.relname = 'messages' order by 1`),
  );
  return parts.length;
}

function uniquePartitionsInPlan(planLines: string[]): string[] {
  const seen = new Set<string>();
  for (const line of planLines) {
    for (const match of line.matchAll(/\bmessages_(?:\d{4}_\d{2}|default)\b/g)) {
      seen.add(match[0]);
    }
  }
  return [...seen].sort();
}

describe("UUIDv7 partition bounds helpers", () => {
  test("extracts timestamps from UUIDv7, enforces plausible range, and skips non-UUIDv7", () => {
    const t = Date.UTC(2025, 4, 15, 10, 30, 0);
    const id = uuidv7At(new Date(t));
    expect(uuidv7TimestampMs(id)).toBe(t);
    expect(uuidv7TimestampMs(id.toUpperCase())).toBe(t);

    // Non-UUIDv7 (UUIDv4), malformed, and implausible timestamps return null so callers skip bounds.
    expect(uuidv7TimestampMs(crypto.randomUUID())).toBeNull();
    expect(uuidv7TimestampMs("not-a-uuid")).toBeNull();
    expect(uuidv7TimestampMs("00000000-0000-7000-8000-000000000000")).toBeNull();
    expect(uuidv7TimestampMs("ffffffff-ffff-7fff-8fff-ffffffffffff")).toBeNull();

    // Monotonicity when minting multiple UUIDv7s at the same historical timestamp, without disturbing now().
    const nowBefore = Bun.randomUUIDv7();
    const a = uuidv7At(new Date(t));
    const b = uuidv7At(new Date(t));
    const nowAfter = Bun.randomUUIDv7();
    expect(a < b).toBe(true);
    expect(nowBefore < nowAfter).toBe(true);
    expect(uuidv7TimestampMs(a)).toBe(t);
    expect(uuidv7TimestampMs(b)).toBe(t);
  });

  test("computes bounded window with clock-skew margin and returns null for empty or mixed non-UUIDv7 batches", () => {
    const t1 = Date.UTC(2025, 2, 10, 12, 0, 0);
    const t2 = Date.UTC(2025, 2, 12, 15, 0, 0);
    const id1 = uuidv7At(new Date(t1));
    const id2 = uuidv7At(new Date(t2));

    expect(messagePartitionBounds([])).toBeNull();
    expect(messagePartitionBounds([id1, crypto.randomUUID()])).toBeNull();

    const single = messagePartitionBounds([id1]);
    expect(single).toEqual({
      from: new Date(t1 - DEFAULT_PARTITION_MARGIN_MS),
      to: new Date(t1 + DEFAULT_PARTITION_MARGIN_MS),
    });

    const batch = messagePartitionBounds([id2, id1], 120_000);
    expect(batch).toEqual({
      from: new Date(t1 - 120_000),
      to: new Date(t2 + 120_000),
    });
  });
});

describe("backdated conversation root UUIDv7 minting", () => {
  test("task and live file conversation roots mint UUIDv7 at their entity createdAt", async () => {
    f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    const person = { type: "person" as const, userId: f.owner.id };
    const sixMonthsAgo = new Date(Date.now() - 180 * 24 * 3600_000);

    const issue = await createIssue(deps, person, f.org.id, { title: "Backdated task" });
    await f.db.update(schema.issues).set({ createdAt: sixMonthsAgo }).where(eq(schema.issues.id, issue.id));
    const taskRef = await openTaskConversation(f.db, person, f.org.id, issue.id);
    expect(uuidv7TimestampMs(taskRef.rootId)).toBe(sixMonthsAgo.getTime());

    const byDev = { type: "agent" as const, agentId: f.agent.id, channelId: f.general.id, threadId: null };
    const canvas = await createLiveFile(f.artifactDeps, byDev, f.org.id, { kind: "canvas", title: "Backdated file" });
    await f.db.update(schema.artifacts).set({ createdAt: sixMonthsAgo }).where(eq(schema.artifacts.id, canvas.id));
    const fileRef = await openFileConversation(f.artifactDeps, f.owner.id, f.org.id, canvas.id);
    expect(uuidv7TimestampMs(fileRef.rootId)).toBe(sixMonthsAgo.getTime());
  });
});

describe("27-partition pruning and zero-missed-rows fallbacks", () => {
  test("EXPLAIN verifies 27 -> 1..4 partition pruning and narrowed person GIN index selection", async () => {
    f = await setup();
    const totalPartitions = await ensure27Partitions(f.db);
    expect(totalPartitions).toBe(27);

    const root = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "Partition pruning root",
    });

    // 1. getMessage single-statement UNION ALL hits execute only 1..2 partitions (fallback branch never executed),
    //    and both hits and misses execute in exactly 1 SQL statement.
    const bounds = messagePartitionBounds([root.id]);
    expect(bounds).not.toBeNull();
    const getPlan = rowsOf<{ "QUERY PLAN": string }>(
      await f.db.execute(
        sql`EXPLAIN (ANALYZE, BUFFERS)
          (select * from messages
            where id = ${root.id}::uuid and org_id = ${f.org.id}::uuid
              and created_at >= ${bounds?.from.toISOString()}::timestamptz
              and created_at <= ${bounds?.to.toISOString()}::timestamptz
            limit 1)
          union all
          (select * from messages where id = ${root.id}::uuid and org_id = ${f.org.id}::uuid limit 1)
          limit 1`,
      ),
    ).map((r) => r["QUERY PLAN"]);
    const executedGetParts = uniquePartitionsInPlan(getPlan.filter((line) => !line.includes("(never executed)")));
    expect(executedGetParts.length).toBeLessThanOrEqual(2);
    expect(await countQueries(() => getMessage(f.db, f.org.id, root.id))).toMatchObject({ queries: 1 });
    expect(await countQueries(() => getMessage(f.db, Bun.randomUUIDv7(), root.id))).toEqual({
      queries: 1,
      result: null,
    });

    // 2. insertMessageWithRuns (agent thread reply) prunes 27 -> 1..2 partitions via thread_root CTE.
    let capturedSql: ReturnType<typeof sql> | null = null;
    await f.db
      .transaction(async (tx) => {
        const orig = tx.execute.bind(tx);
        (tx as unknown as { execute: (q: unknown) => Promise<unknown> }).execute = async (q) => {
          const res = await orig(q as Parameters<typeof orig>[0]);
          if (!capturedSql && rowsOf<{ body?: string }>(res)[0]?.body === "agent reply in thread") {
            capturedSql = q as ReturnType<typeof sql>;
          }
          return res;
        };
        await insertMessageWithRuns(
          tx,
          {
            orgId: f.org.id,
            channelId: f.general.id,
            threadId: root.id,
            author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
            body: "agent reply in thread",
          },
          { startRuns: false, kind: "channel" },
        );
        throw new Error("ROLLBACK_CAPTURE");
      })
      .catch((e) => {
        if ((e as Error).message !== "ROLLBACK_CAPTURE") throw e;
      });
    expect(capturedSql).not.toBeNull();
    await f.db
      .transaction(async (tx) => {
        const plan = rowsOf<{ "QUERY PLAN": string }>(
          await tx.execute(sql`EXPLAIN (ANALYZE, BUFFERS) ${capturedSql as ReturnType<typeof sql>}`),
        ).map((r) => r["QUERY PLAN"]);
        expect(uniquePartitionsInPlan(plan).length).toBeLessThanOrEqual(2);
        throw new Error("ROLLBACK_EXPLAIN");
      })
      .catch((e) => {
        if ((e as Error).message !== "ROLLBACK_EXPLAIN") throw e;
      });

    // 3. listWithRepliesBatched lower bound prunes all 23 historical partitions (27 -> <= 5 partitions).
    const minReplyAt = new Date(Date.parse(root.createdAt) - DEFAULT_PARTITION_MARGIN_MS);
    const repliesPlan = rowsOf<{ "QUERY PLAN": string }>(
      await f.db.execute(
        sql`EXPLAIN (ANALYZE, BUFFERS) select thread_id, count(*)::int, max(created_at) from messages
          where org_id = ${f.org.id}::uuid and thread_id = any(${`{${root.id}}`}::uuid[])
            and created_at >= ${minReplyAt.toISOString()}::timestamptz and deleted_at is null
          group by thread_id`,
      ),
    ).map((r) => r["QUERY PLAN"]);
    expect(uniquePartitionsInPlan(repliesPlan).length).toBeLessThanOrEqual(5);

    // 4. loadMessageExtras.memories uses context_items_person_source_ids_gin_idx over bloated agent rows.
    const msgIds = [root.id];
    for (let i = 0; i < 49; i++) msgIds.push(Bun.randomUUIDv7());
    await f.db.execute(sql`
      insert into context_items (id, org_id, kind, scope_type, scope_id, agent_id, content, source_ids, channel_ids, status, created_by_kind)
      select gen_random_uuid(), ${f.org.id}::uuid, 'fact'::context_kind, 'agent', ${f.agent.id}, ${f.agent.id}::uuid,
        'agent item ' || g, array[gen_random_uuid()], array[${f.general.id}::uuid], 'active'::context_status, 'agent'
      from generate_series(1, 10000) g
    `);
    await f.db.insert(schema.contextItems).values({
      orgId: f.org.id,
      kind: "fact",
      scopeType: "agent",
      scopeId: f.agent.id,
      agentId: f.agent.id,
      content: "person memory",
      sourceIds: [root.id],
      channelIds: [f.general.id],
      status: "active",
      createdByKind: "person",
    });
    await f.db.execute(sql`ANALYZE context_items`);
    const memPlan = rowsOf<{ "QUERY PLAN": string }>(
      await f.db.execute(sql`
        EXPLAIN (ANALYZE, BUFFERS)
        select ci.id from context_items ci
        where ci.org_id = ${f.org.id}::uuid
          and ci.status = 'active'
          and ci.agent_id is not null
          and ci.superseded_by is null
          and ci.created_by_kind <> 'agent'
          and ci.kind in ('fact', 'preference', 'decision', 'note', 'lesson')
          and cardinality(ci.source_ids) > 0
          and ci.source_ids && ${`{${msgIds.join(",")}}`}::uuid[]
      `),
    ).map((r) => r["QUERY PLAN"]);
    expect(memPlan.join("\n")).toContain("context_items_person_source_ids_gin_idx");
  });

  test("historical backdated UUIDv7 rows and legacy UUIDv4 rows never miss across every pruned lookup", async () => {
    f = await setup();
    await ensure27Partitions(f.db);
    const deps = { db: f.db, pubsub: f.pubsub };
    const sixMonthsAgo = new Date(Date.now() - 180 * 24 * 3600_000);

    // Pre-existing historical backdated row: UUIDv7 minted at `now` while `created_at` lives in a 6-month-old partition!
    const backdatedId = Bun.randomUUIDv7();
    // Legacy UUIDv4 row in a 6-month-old partition.
    const legacyV4Id = crypto.randomUUID();
    // Soft-deleted normal message to confirm withGoneQuotes still detects deletions accurately.
    const deletedId = Bun.randomUUIDv7();

    await f.db.insert(schema.messages).values([
      {
        id: backdatedId,
        createdAt: sixMonthsAgo,
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "Backdated historical root",
      },
      {
        id: legacyV4Id,
        createdAt: sixMonthsAgo,
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "Legacy UUIDv4 root",
      },
      {
        id: deletedId,
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "Will be deleted",
      },
    ]);

    // 1. getMessage finds both backdated UUIDv7 and legacy UUIDv4 rows in 1 SQL statement each.
    const backdatedHit = await countQueries(() => getMessage(f.db, f.org.id, backdatedId));
    expect(backdatedHit.queries).toBe(1);
    expect(backdatedHit.result?.body).toBe("Backdated historical root");
    const v4Hit = await countQueries(() => getMessage(f.db, f.org.id, legacyV4Id));
    expect(v4Hit.queries).toBe(1);
    expect(v4Hit.result?.body).toBe("Legacy UUIDv4 root");

    // 2. insertMessageWithRuns / postPersonMessage replies to backdated & UUIDv4 thread roots + clientId idempotency.
    const replyBackdated = await postPersonMessage(deps, f.owner.id, f.org.id, f.general.id, {
      body: "Reply to backdated root",
      threadId: backdatedId,
      clientId: "backdated-cli-1",
    });
    expect(replyBackdated.threadId).toBe(backdatedId);
    const resendBackdated = await postPersonMessage(deps, f.owner.id, f.org.id, f.general.id, {
      body: "Reply to backdated root",
      threadId: backdatedId,
      clientId: "backdated-cli-1",
    });
    expect(resendBackdated.id).toBe(replyBackdated.id);

    const replyV4 = await postPersonMessage(deps, f.owner.id, f.org.id, f.general.id, {
      body: "Reply to v4 root",
      threadId: legacyV4Id,
    });
    expect(replyV4.threadId).toBe(legacyV4Id);

    // Invalid threadId still refuses without claiming clientId.
    await expect(
      postPersonMessage(deps, f.owner.id, f.org.id, f.general.id, {
        body: "Bad thread",
        threadId: Bun.randomUUIDv7(),
        clientId: "retry-after-fail",
      }),
    ).rejects.toThrow("threadId");
    const retried = await postPersonMessage(deps, f.owner.id, f.org.id, f.general.id, {
      body: "Valid after failed threadId",
      clientId: "retry-after-fail",
    });
    expect(retried.clientId).toBe("retry-after-fail");

    // 3. Quote replies (`replyRefFor` + `withGoneQuotes`) find backdated & UUIDv4 originals and keep them alive.
    const quoteBackdated = await postPersonMessage(deps, f.owner.id, f.org.id, f.general.id, {
      body: "Quoting backdated",
      replyTo: backdatedId,
    });
    const quoteV4 = await postPersonMessage(deps, f.owner.id, f.org.id, f.general.id, {
      body: "Quoting v4",
      replyTo: legacyV4Id,
    });
    const quoteDeleted = await postPersonMessage(deps, f.owner.id, f.org.id, f.general.id, {
      body: "Quoting deleted",
      replyTo: deletedId,
    });
    await f.db.update(schema.messages).set({ deletedAt: new Date() }).where(eq(schema.messages.id, deletedId));

    const listed = await listMessages(f.db, f.owner.id, f.org.id, f.general.id, { limit: 50 });
    const q1 = listed.find((m) => m.id === quoteBackdated.id)?.meta.replyTo as { deleted?: boolean; excerpt?: string };
    const q2 = listed.find((m) => m.id === quoteV4.id)?.meta.replyTo as { deleted?: boolean; excerpt?: string };
    const q3 = listed.find((m) => m.id === quoteDeleted.id)?.meta.replyTo as { deleted?: boolean; excerpt?: string };
    expect(q1?.deleted).toBeUndefined();
    expect(q1?.excerpt).toBe("Backdated historical root");
    expect(q2?.deleted).toBeUndefined();
    expect(q2?.excerpt).toBe("Legacy UUIDv4 root");
    expect(q3?.deleted).toBe(true);
    expect(q3?.excerpt).toBe("");

    // 4. taskManager populates requester for active runs triggered by backdated UUIDv7 & legacy UUIDv4 messages.
    const [runBackdated, runV4] = await f.db
      .insert(schema.agentRuns)
      .values([
        {
          orgId: f.org.id,
          agentId: f.agent.id,
          channelId: f.general.id,
          threadRootId: backdatedId,
          triggerMessageId: backdatedId,
          trigger: "mention",
          hop: 1,
          status: "running",
        },
        {
          orgId: f.org.id,
          agentId: f.agent.id,
          channelId: f.general.id,
          threadRootId: legacyV4Id,
          triggerMessageId: legacyV4Id,
          trigger: "mention",
          hop: 1,
          status: "running",
        },
      ])
      .returning();
    const tm = await taskManager(f.db, f.owner.id, f.org.id);
    expect(tm.tasks.find((t) => t.runId === runBackdated?.id)?.requester).toEqual({
      userId: f.owner.id,
      name: f.owner.name,
    });
    expect(tm.tasks.find((t) => t.runId === runV4?.id)?.requester).toEqual({
      userId: f.owner.id,
      name: f.owner.name,
    });

    // 5. linkTaskThread finds both backdated UUIDv7 & UUIDv4 roots.
    const issue1 = await createIssue(deps, { type: "person", userId: f.owner.id }, f.org.id, { title: "Link 1" });
    const issue2 = await createIssue(deps, { type: "person", userId: f.owner.id }, f.org.id, { title: "Link 2" });
    expect(await linkTaskThread(f.db, issue1.id, { channelId: f.general.id, rootId: backdatedId })).toEqual({
      channelId: f.general.id,
      rootId: backdatedId,
    });
    expect(await linkTaskThread(f.db, issue2.id, { channelId: f.general.id, rootId: legacyV4Id })).toEqual({
      channelId: f.general.id,
      rootId: legacyV4Id,
    });

    // 6. announceMessageMemories finds a backdated person message in sourceIds and publishes its marks.
    const events = f.listen(f.general.id);
    const saved = await consolidateItem(f.db, {
      orgId: f.org.id,
      kind: "fact",
      scopeType: "agent",
      scopeId: f.agent.id,
      agentId: f.agent.id,
      content: "Remembered from backdated message",
      sourceIds: [backdatedId],
      channelIds: [f.general.id],
    });
    await announceMessageMemories(deps, f.org.id, saved.item);
    await Bun.sleep(5);
    expect(events.find((e) => e.type === "message.memories" && e.messageId === backdatedId)).toMatchObject({
      type: "message.memories",
      messageId: backdatedId,
      memories: [{ id: saved.item.id }],
    });
  });

  test("range-moved threads (meta.threadStart) keep all moved older messages in listMessages", async () => {
    f = await setup();
    await ensure27Partitions(f.db);
    const deps = { db: f.db, pubsub: f.pubsub };
    const twoMonthsAgo = new Date(Date.now() - 60 * 24 * 3600_000);
    const older1 = uuidv7At(twoMonthsAgo);
    const older2 = uuidv7At(new Date(twoMonthsAgo.getTime() + 1_000));
    await f.db.insert(schema.messages).values([
      {
        id: older1,
        createdAt: twoMonthsAgo,
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "Old message 1",
      },
      {
        id: older2,
        createdAt: new Date(twoMonthsAgo.getTime() + 1_000),
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "Old message 2",
      },
    ]);
    const thread = await createThreadFromRange(deps, f.owner.id, {
      orgId: f.org.id,
      channelId: f.general.id,
      firstMessageId: older1,
      lastMessageId: older2,
      title: "Moved range thread",
    });
    await moveContextIntoThread(deps, f.owner.id, f.org.id, thread.id);

    const threadMsgs = await listMessages(f.db, f.owner.id, f.org.id, f.general.id, {
      threadId: thread.id,
    });
    expect(threadMsgs.map((m) => m.body)).toContain("Old message 1");
    expect(threadMsgs.map((m) => m.body)).toContain("Old message 2");

    const withReplies = await listMessages(f.db, f.owner.id, f.org.id, f.general.id, {
      includeReplies: true,
    });
    const rootView = withReplies.find((m) => m.id === thread.id);
    expect(rootView?.replies?.count).toBe(2);
    expect(rootView?.replies?.latest.map((m) => m.body)).toEqual(["Old message 1", "Old message 2"]);
  });
});
