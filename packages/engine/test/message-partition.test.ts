import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, inArray, isNotNull, rowsOf, schema, sql } from "@dougbot/db";
import {
  createThreadFromRange,
  deleteThread,
  listNotifications,
  moveContextIntoThread,
  notifyApproval,
  notifyMessage,
  readConversationHistory,
  rerouteApprovals,
  resolveConversationScope,
  verifyEntriesUnchanged,
} from "../src";
import {
  DEFAULT_PARTITION_SKEW_MS,
  messageDatesPartitionBounds,
  messageIdPartitionBounds,
  messageTimeFloorBound,
  threadRootPartitionBound,
  uuidv7TimestampMs,
} from "../src/message-partition";
import { insertMessage } from "../src/messages";
import { addMember, type Fixture, setup } from "./fixtures";

const { approvalCovers, approvals, messages, notifications } = schema;

let f: Fixture | undefined;
afterEach(async () => {
  const open = f;
  f = undefined;
  await open?.close();
});

/** Builds a valid RFC 9562 UUIDv7 with an exact Unix epoch millisecond timestamp. */
function uuidv7At(ms: number, seq = 1): string {
  const hexTs = ms.toString(16).padStart(12, "0");
  const randA = (seq & 0x0fff).toString(16).padStart(3, "0");
  const randB = (seq & 0xffff).toString(16).padStart(12, "0");
  return `${hexTs.slice(0, 8)}-${hexTs.slice(8, 12)}-7${randA}-8000-${randB}`;
}

/** Creates monthly partitions `messages_YYYY_MM` starting at `(year, month)` for `count` consecutive months. */
async function createMonthlyPartitions(db: Fixture["db"], startYear: number, startMonth: number, count: number) {
  for (let i = 0; i < count; i++) {
    const start = new Date(Date.UTC(startYear, startMonth - 1 + i, 1));
    const end = new Date(Date.UTC(startYear, startMonth + i, 1));
    const y = start.getUTCFullYear();
    const m = String(start.getUTCMonth() + 1).padStart(2, "0");
    const name = `messages_${y}_${m}`;
    await db.execute(
      sql.raw(
        `create table if not exists "${name}" partition of messages for values from ('${start.toISOString()}') to ('${end.toISOString()}')`,
      ),
    );
  }
}

/** Extracts the sorted unique `messages_*` leaf partition names scanned by PostgreSQL for a SQL query. */
async function explainPartitionsScanned(db: Fixture["db"], query: ReturnType<typeof sql>): Promise<string[]> {
  const rows = rowsOf<{ "QUERY PLAN": string }>(await db.execute(sql`explain (costs off) ${query}`));
  const found = new Set<string>();
  for (const row of rows) {
    for (const match of row["QUERY PLAN"].matchAll(/\b(messages_(?:\d{4}_\d{2}|default))\b/g)) {
      if (match[1]) found.add(match[1]);
    }
  }
  return [...found].sort();
}

describe("message-partition helpers", () => {
  test("uuidv7TimestampMs extracts exact timestamps and rejects non-v7 / malformed / out-of-range ids", () => {
    const t2025 = Date.UTC(2025, 5, 15, 12, 34, 56, 789);
    const t2020 = Date.UTC(2020, 0, 1, 0, 0, 0, 0);
    const t2099 = Date.UTC(2099, 11, 31, 23, 59, 59, 999);
    expect(uuidv7TimestampMs(uuidv7At(t2025))).toBe(t2025);
    expect(uuidv7TimestampMs(uuidv7At(t2020))).toBe(t2020);
    expect(uuidv7TimestampMs(uuidv7At(t2099))).toBe(t2099);

    const live = Bun.randomUUIDv7();
    const liveMs = uuidv7TimestampMs(live);
    expect(liveMs).not.toBeNull();
    expect(Math.abs((liveMs as number) - Date.now())).toBeLessThan(60_000);

    // Non-v7 versions (UUIDv4, nil UUID)
    expect(uuidv7TimestampMs("550e8400-e29b-41d4-a716-446655440000")).toBeNull();
    expect(uuidv7TimestampMs("00000000-0000-0000-0000-000000000000")).toBeNull();
    // Invalid variant bits (must be 8, 9, a, b)
    const badVariant = uuidv7At(t2025).replace("-8000-", "-0000-");
    expect(uuidv7TimestampMs(badVariant)).toBeNull();
    // Malformed strings
    expect(uuidv7TimestampMs("")).toBeNull();
    expect(uuidv7TimestampMs("not-a-uuid")).toBeNull();
    // Out of plausible range (< 2020-01-01 or >= 2100-01-01)
    expect(uuidv7TimestampMs(uuidv7At(Date.UTC(2019, 11, 31, 23, 59, 59)))).toBeNull();
    expect(uuidv7TimestampMs(uuidv7At(Date.UTC(2100, 0, 1, 0, 0, 0)))).toBeNull();
  });

  test("bounds return undefined for empty, invalid, or mixed non-v7 inputs", () => {
    const valid = uuidv7At(Date.UTC(2025, 5, 15, 12, 0, 0));
    const v4 = "550e8400-e29b-41d4-a716-446655440000";
    expect(messageIdPartitionBounds(valid)).toBeDefined();
    expect(messageIdPartitionBounds([valid])).toBeDefined();
    expect(messageIdPartitionBounds([])).toBeUndefined();
    expect(messageIdPartitionBounds(v4)).toBeUndefined();
    expect(messageIdPartitionBounds([valid, v4])).toBeUndefined();

    expect(threadRootPartitionBound(valid)).toBeDefined();
    expect(threadRootPartitionBound(v4)).toBeUndefined();

    expect(messageTimeFloorBound(new Date(Date.UTC(2025, 5, 15)))).toBeDefined();
    expect(messageTimeFloorBound(new Date(Number.NaN))).toBeUndefined();

    expect(messageDatesPartitionBounds([new Date(Date.UTC(2025, 5, 15))])).toBeDefined();
    expect(messageDatesPartitionBounds([])).toBeUndefined();
    expect(messageDatesPartitionBounds([new Date(Date.UTC(2025, 5, 15)), new Date(Number.NaN)])).toBeUndefined();
  });
});

describe("multi-partition EXPLAIN pruning and graceful fallback", () => {
  test("prunes single-id, id-list, thread-reply, floor, and exact-date queries from 12+ partitions down to 1", async () => {
    f = await setup();
    await createMonthlyPartitions(f.db, 2025, 1, 12);
    const juneTs = Date.UTC(2025, 5, 15, 12, 0, 0);
    const augTs = Date.UTC(2025, 7, 15, 12, 0, 0);
    const decTs = Date.UTC(2025, 11, 15, 12, 0, 0);
    const idJune1 = uuidv7At(juneTs, 1);
    const idJune2 = uuidv7At(juneTs + 5_000, 2);
    const idAug = uuidv7At(augTs, 3);
    const idDec = uuidv7At(decTs, 4);

    await f.db.insert(messages).values([
      {
        id: idJune1,
        createdAt: new Date(juneTs),
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "june 1",
      },
      {
        id: idJune2,
        createdAt: new Date(juneTs + 5_000),
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "june 2",
      },
      {
        id: idAug,
        createdAt: new Date(augTs),
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "aug",
      },
      {
        id: idDec,
        createdAt: new Date(decTs),
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "dec",
      },
    ]);

    // 1. Single-id lookup: unpruned scans all >= 12 partitions, pruned scans ONLY messages_2025_06.
    const unprunedSingle = await explainPartitionsScanned(
      f.db,
      sql`select meta from ${messages} where ${and(eq(messages.orgId, f.org.id), eq(messages.id, idJune1))}`,
    );
    const prunedSingle = await explainPartitionsScanned(
      f.db,
      sql`select meta from ${messages} where ${and(eq(messages.orgId, f.org.id), eq(messages.id, idJune1), messageIdPartitionBounds(idJune1))}`,
    );
    expect(unprunedSingle.length).toBeGreaterThanOrEqual(12);
    expect(prunedSingle).toEqual(["messages_2025_06"]);

    // 2. Multi-id lookup within one month prunes to 1 partition; across June..Aug prunes to 3 partitions.
    const prunedSameMonth = await explainPartitionsScanned(
      f.db,
      sql`select id from ${messages} where ${and(eq(messages.orgId, f.org.id), inArray(messages.id, [idJune1, idJune2]), messageIdPartitionBounds([idJune1, idJune2]))}`,
    );
    const prunedSpan = await explainPartitionsScanned(
      f.db,
      sql`select id from ${messages} where ${and(eq(messages.orgId, f.org.id), inArray(messages.id, [idJune1, idAug]), messageIdPartitionBounds([idJune1, idAug]))}`,
    );
    expect(prunedSameMonth).toEqual(["messages_2025_06"]);
    expect(prunedSpan).toEqual(["messages_2025_06", "messages_2025_07", "messages_2025_08"]);

    // 3. Thread reply lower bound on a December root prunes all earlier 2025 partitions.
    const unprunedThread = await explainPartitionsScanned(
      f.db,
      sql`select distinct author_user_id from ${messages} where ${and(eq(messages.orgId, f.org.id), eq(messages.threadId, idDec), isNotNull(messages.authorUserId))}`,
    );
    const prunedThread = await explainPartitionsScanned(
      f.db,
      sql`select distinct author_user_id from ${messages} where ${and(eq(messages.orgId, f.org.id), eq(messages.threadId, idDec), threadRootPartitionBound(idDec), isNotNull(messages.authorUserId))}`,
    );
    expect(unprunedThread.length).toBeGreaterThanOrEqual(12);
    expect(prunedThread).not.toContain("messages_2025_01");
    expect(prunedThread).not.toContain("messages_2025_11");
    expect(prunedThread).toContain("messages_2025_12");
    expect(prunedThread.length).toBeLessThan(unprunedThread.length);

    // 4. Authoritative floor bound prunes all partitions before December.
    const prunedFloor = await explainPartitionsScanned(
      f.db,
      sql`select distinct author_user_id from ${messages} where ${and(eq(messages.orgId, f.org.id), eq(messages.channelId, f.general.id), messageTimeFloorBound(new Date(decTs)), isNotNull(messages.authorUserId))}`,
    );
    expect(prunedFloor).not.toContain("messages_2025_01");
    expect(prunedFloor).not.toContain("messages_2025_11");
    expect(prunedFloor).toContain("messages_2025_12");

    // 5. Exact dates bound prunes strictly to the partition of the stored createdAt.
    const prunedDates = await explainPartitionsScanned(
      f.db,
      sql`select id from ${messages} where ${and(eq(messages.orgId, f.org.id), inArray(messages.id, [idJune1, idJune2]), messageDatesPartitionBounds([new Date(juneTs), new Date(juneTs + 5_000)]))}`,
    );
    expect(prunedDates).toEqual(["messages_2025_06"]);
  });

  test("non-v7 UUIDs fall back gracefully and return rows without error", async () => {
    f = await setup();
    await createMonthlyPartitions(f.db, 2025, 1, 6);
    const v4Id = "550e8400-e29b-41d4-a716-446655440000";
    const v7Ts = Date.UTC(2025, 3, 10, 10, 0, 0);
    const v7Id = uuidv7At(v7Ts, 7);

    await f.db.insert(messages).values([
      {
        id: v4Id,
        createdAt: new Date(Date.UTC(2025, 1, 12, 8, 0, 0)),
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "legacy v4 row",
      },
      {
        id: v7Id,
        createdAt: new Date(v7Ts),
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "v7 row",
      },
    ]);

    const single = await f.db
      .select({ id: messages.id, body: messages.body })
      .from(messages)
      .where(and(eq(messages.orgId, f.org.id), eq(messages.id, v4Id), messageIdPartitionBounds(v4Id)));
    expect(single).toEqual([{ id: v4Id, body: "legacy v4 row" }]);

    const mixed = await f.db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(eq(messages.orgId, f.org.id), inArray(messages.id, [v7Id, v4Id]), messageIdPartitionBounds([v7Id, v4Id])),
      );
    expect(mixed.map((r) => r.id).sort()).toEqual([v4Id, v7Id].sort());
  });

  test("range thread with moved messages from an older partition keeps full notifyMessage and deleteThread parity", async () => {
    f = await setup();
    await createMonthlyPartitions(f.db, 2025, 1, 6);
    const bob = await addMember(f.db, f.org.id, "member", "Bob");
    const carol = await addMember(f.db, f.org.id, "member", "Carol");
    await f.db.insert(schema.channelMembers).values([
      { orgId: f.org.id, channelId: f.general.id, userId: bob.id },
      { orgId: f.org.id, channelId: f.general.id, userId: carol.id },
    ]);

    // Seed an older message by Bob in February 2025 (an older partition than today's range thread root).
    const oldTs = Date.UTC(2025, 1, 15, 12, 0, 0);
    const oldId = uuidv7At(oldTs, 1);
    const [oldMsg] = await f.db
      .insert(messages)
      .values({
        id: oldId,
        createdAt: new Date(oldTs),
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: bob.id,
        body: "Mensagem antiga de fevereiro",
      })
      .returning();
    if (!oldMsg) throw new Error("missing oldMsg");

    // Owner creates a range thread (root created in current partition) and moves Bob's Feb message into it.
    const thread = await createThreadFromRange({ db: f.db, pubsub: f.pubsub }, f.owner.id, {
      orgId: f.org.id,
      channelId: f.general.id,
      firstMessageId: oldMsg.id,
      lastMessageId: oldMsg.id,
      title: "Thread com contexto antigo",
    });
    await moveContextIntoThread({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, thread.id);

    // Carol replies in the thread: notifyMessage must still discover Bob from the moved Feb partition!
    const reply = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: thread.id,
      author: { type: "person", userId: carol.id },
      body: "Continuando a partir daqui",
    });
    await notifyMessage({ db: f.db, pubsub: f.pubsub }, f.org.id, reply.id);

    const bobNotifs = await listNotifications({ db: f.db }, bob.id, f.org.id);
    expect(bobNotifs.items.some((n) => n.kind === "thread_reply" && n.source.threadId === thread.id)).toBe(true);

    // deleteThread must reject because Carol's reply exists.
    await expect(deleteThread({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, thread.id)).rejects.toThrow(
      /replied/i,
    );

    // Soft-delete Carol's reply -> deleteThread must now succeed (ignoring Bob's moved older message).
    await f.db
      .update(messages)
      .set({ deletedAt: new Date() })
      .where(and(eq(messages.orgId, f.org.id), eq(messages.id, reply.id)));
    await deleteThread({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, thread.id);
  });

  test("history reads and verifyEntriesUnchanged find backdated rows across partitions without false negatives", async () => {
    f = await setup();
    await createMonthlyPartitions(f.db, 2025, 1, 6);

    // Insert messages with current-clock UUIDv7s but createdAt backdated into March 2025 (far outside skew).
    const marchBase = Date.UTC(2025, 2, 10, 9, 0, 0);
    const m1 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "histórico antigo 1",
      createdAt: new Date(marchBase),
    });
    const m2 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "histórico antigo 2",
      createdAt: new Date(marchBase + 60_000),
    });
    const runId = Bun.randomUUIDv7();
    await f.db.insert(schema.agentRuns).values({
      id: runId,
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: m2.id,
      triggerMessageId: m2.id,
      trigger: "mention",
      hop: 1,
      status: "running",
      transcript: { requesterUserId: f.owner.id },
    });
    const scope = await resolveConversationScope(f.db, {
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      runId,
    });

    const beforePage = await readConversationHistory(f.db, scope, { before: m2.id, limit: 5 });
    expect(beforePage.messages.map((m) => m.id)).toEqual([m1.id]);

    const direct = await readConversationHistory(f.db, scope, { messageId: m1.id, limit: 1 });
    expect(direct.messages.map((m) => m.id)).toEqual([m1.id]);

    // verifyEntriesUnchanged uses exact entry.createdAt bounds (no UUIDv7 mismatch on backdated rows).
    await verifyEntriesUnchanged(f.db, scope, direct.messages);
    expect(DEFAULT_PARTITION_SKEW_MS).toBeGreaterThanOrEqual(10 * 60_000);
  });
});

describe("rerouteApprovals parallelism and group ordering", () => {
  test("reroutes distinct approval cards concurrently while preserving exact parity on shared-card approvals", async () => {
    f = await setup();
    const cover = await addMember(f.db, f.org.id, "admin", "Cover");
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, userId: cover.id });

    // Create 4 distinct approval cards + 1 second approval sharing card 0's messageId.
    const cardMessages = [];
    for (let i = 0; i < 4; i++) {
      const m = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
        body: `Approval card ${i}`,
      });
      cardMessages.push(m);
    }

    const expiresAt = new Date(Date.now() + 3_600_000);
    const createdApprovals = [];
    for (let i = 0; i < 5; i++) {
      const cardMsg = cardMessages[i < 4 ? i : 0];
      if (!cardMsg) throw new Error("missing cardMsg");
      const [row] = await f.db
        .insert(approvals)
        .values({
          orgId: f.org.id,
          agentId: f.agent.id,
          channelId: f.general.id,
          threadRootId: cardMsg.id,
          messageId: cardMsg.id,
          toolUseId: `tu_${i}`,
          tool: `tool_${i}`,
          scope: "write",
          params: {},
          actionHash: `hash_${i}`,
          title: `Action ${i}`,
          detail: `detail ${i}`,
          why: `reason ${i}`,
          ownerUserId: f.owner.id,
          approvers: { userIds: [f.owner.id], label: f.owner.name, requestedBy: null, requesterDecides: true },
          status: "pending",
          expiresAt,
        })
        .returning();
      if (!row) throw new Error("missing approval row");
      createdApprovals.push(row);
      await notifyApproval({ db: f.db, pubsub: f.pubsub }, row, [f.owner.id]);
    }

    // Add cover for owner directly so we can observe rerouteApprovals concurrency deterministically.
    await f.db.insert(approvalCovers).values({
      orgId: f.org.id,
      fromUserId: f.owner.id,
      toUserId: cover.id,
      mode: "always",
      risky: true,
    });

    let activeSelects = 0;
    let maxConcurrentSelects = 0;
    const origSelect = f.db.select.bind(f.db);
    const instrumentedDb = new Proxy(f.db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return (...args: Parameters<typeof origSelect>) => {
            const builder = origSelect(...args);
            const origFrom = builder.from.bind(builder);
            builder.from = ((...fromArgs: Parameters<typeof origFrom>) => {
              const query = origFrom(...fromArgs);
              const origExecute = query.execute.bind(query);
              query.execute = (async (...execArgs: Parameters<typeof origExecute>) => {
                activeSelects++;
                if (activeSelects > maxConcurrentSelects) maxConcurrentSelects = activeSelects;
                try {
                  return await origExecute(...execArgs);
                } finally {
                  activeSelects--;
                }
              }) as typeof query.execute;
              return query;
            }) as typeof builder.from;
            return builder;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    await rerouteApprovals({ db: instrumentedDb, pubsub: f.pubsub }, f.org.id, f.owner.id);

    // Deterministic concurrency assertion: distinct groups overlap in flight (> 1 concurrent query).
    expect(maxConcurrentSelects).toBeGreaterThan(1);

    // Cover receives exactly 1 open notification per distinct card (4 cards total, shared card merged cleanly).
    const coverRows = await f.db
      .select({ groupKey: notifications.groupKey, doneAt: notifications.doneAt, kind: notifications.kind })
      .from(notifications)
      .where(and(eq(notifications.orgId, f.org.id), eq(notifications.userId, cover.id)));
    const openCardKeys = coverRows
      .filter((n) => n.kind === "approval" && n.doneAt === null)
      .map((n) => n.groupKey)
      .sort();
    expect(openCardKeys).toEqual(cardMessages.map((m) => `approval-card:${m.id}`).sort());
  });
});
