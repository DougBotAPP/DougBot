import { afterEach, expect, setSystemTime, test } from "bun:test";
import { createMemoryPubSub, type RealtimeEvent, userTopic } from "@dougbot/adapters";
import { and, countQueries, type Database, eq, rowsOf, schema, sql } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { CACHE_TOPIC, caches, enableCaches, shareCacheInvalidations } from "../src/cache";
import { deleteChannel } from "../src/channel-deletion";
import { createChannel } from "../src/channels";
import { dmReads, markChannelRead, openDm, setChannelMuted } from "../src/dms";
import { NotFoundError } from "../src/errors";
import { readConversationNotifications } from "../src/notifications";
import { markThreadRead } from "../src/threads";
import { explainQuery } from "./explain-query";
import { addMember, setupEach } from "./fixtures";

const setup = setupEach(afterEach);

afterEach(() => enableCaches(false));

async function setupDm() {
  const { db, org, owner, general, pubsub, listen } = await setup();
  const peer = await addMember(db, org.id, "member", "peer");
  const dm = await openDm(db, owner.id, org.id, { userId: peer.id });
  return { db, org, owner, general, pubsub, listen, peer, dm };
}

test("d01ded789d cold DM receipts take one statement across viewers including a rejected first reader", async () => {
  const { db, org, owner } = await setup();
  const peer = await addMember(db, org.id, "member", "peer");
  const outsider = await addMember(db, org.id, "member", "outsider");
  const dm = await openDm(db, owner.id, org.id, { userId: peer.id });
  const participants = [owner.id, peer.id];
  const read = async (id: string) =>
    dmReads(db, id, org.id, dm.id).catch((e) => {
      if (!(e instanceof NotFoundError)) throw e;
      return "denied";
    });
  const marks = new Map<string, string>();
  for (const id of [null, peer.id, owner.id]) {
    if (id) {
      const at = new Date(1762000000000 + marks.size);
      marks.set(id, at.toISOString());
      await markChannelRead(db, id, org.id, dm.id, at);
    }
    for (const order of [
      [outsider.id, ...participants],
      [...participants, outsider.id],
    ]) {
      enableCaches(false);
      enableCaches();
      const expected = order.map((actor) =>
        actor === outsider.id
          ? "denied"
          : [...marks].filter(([userId]) => userId !== actor).map(([userId, lastReadAt]) => ({ userId, lastReadAt })),
      );
      for (const cold of [true, false]) {
        const { result, queries } = await countQueries(() => Promise.all(order.map(read)));
        expect(result).toEqual(expected);
        expect(queries).toBe(cold ? 1 : 0);
      }
    }
  }
});

test("d2763a94a5 an existing empty snapshot observes the first open by the other person in both directions", async () => {
  const { db, org, owner } = await setup();
  for (const first of [true, false]) {
    const peer = await addMember(db, org.id, "member", first ? "first" : "second");
    const creator = first ? owner.id : peer.id;
    const other = first ? peer.id : owner.id;
    const dm = await openDm(db, creator, org.id, { userId: other });
    enableCaches();
    const read = () => dmReads(db, creator, org.id, dm.id);
    expect(await read()).toEqual([]);
    for (let n = 0; n < 3; n++) {
      await openDm(db, other, org.id, { userId: creator });
      expect(await read()).toEqual([{ userId: other, lastReadAt: dm.createdAt.toISOString() }]);
      expect(await dmReads(db, other, org.id, dm.id)).toEqual([]);
    }
  }
});

test("aba0091e63 membership and channel invalidations retire access for local and worker writes", async () => {
  const bus = createMemoryPubSub();
  const stop = shareCacheInvalidations(bus);
  try {
    const { db, org, owner, peer, dm } = await setupDm();
    const read = (userId: string) => dmReads(db, userId, org.id, dm.id);
    const m = schema.channelMembers;
    enableCaches();
    for (const cache of ["channelMembers", "channels"] as const) {
      for (const remote of [false, true]) {
        for (const op of ["delete", "deletePrefix", "clear"] as const) {
          expect(await read(peer.id)).toEqual([]);
          const [removed] = await db
            .delete(m)
            .where(and(eq(m.channelId, dm.id), eq(m.userId, peer.id)))
            .returning();
          if (!removed) throw Error("missing peer");
          const key = op === "clear" ? "" : op === "deletePrefix" ? `${org.id}:` : `${org.id}:${dm.id}`;
          const invalidate = async () => {
            if (remote) await bus.publish(CACHE_TOPIC, { type: "cache.invalidate", cache, op, key });
            else caches[cache].apply(op, key);
          };
          await invalidate();
          await expect(read(peer.id)).rejects.toBeInstanceOf(NotFoundError);
          expect(await read(owner.id)).toEqual([]);
          await db.insert(m).values(removed);
          await invalidate();
        }
      }
    }
  } finally {
    stop();
  }
});

test("2a3d8cabd0 normal channels never expose read marks, even across mute changes and mixed concurrent readers", async () => {
  const { db, org, owner, general } = await setup();
  const outsider = await addMember(db, org.id, "member", "outsider");
  enableCaches();
  for (const muted of [true, false, true]) {
    await setChannelMuted(db, owner.id, org.id, general.id, muted);
    const read = (id: string) => dmReads(db, id, org.id, general.id);
    for (const id of [owner.id, outsider.id]) {
      caches.channelReads.apply("clear", "");
      const check = async () => {
        const authorized = read(owner.id);
        const denied = read(outsider.id);
        await expect(denied).rejects.toBeInstanceOf(NotFoundError);
        expect(await authorized).toEqual([]);
      };
      if (id === outsider.id) await expect(read(id)).rejects.toBeInstanceOf(NotFoundError);
      await check();
      expect((await countQueries(check)).queries).toBe(0);
    }
  }
});

test("commits refresh a warm receipt and rollback never publishes the uncommitted timestamp to the cache", async () => {
  const { db, org, owner, peer, dm } = await setupDm();
  const read = (cx: typeof db) => dmReads(cx, owner.id, org.id, dm.id);
  enableCaches();
  let expected: { userId: string; lastReadAt: string }[] = [];
  for (const [i, commit] of [false, true, false, true].entries()) {
    expect(await read(db)).toEqual(expected);
    const at = new Date(1762000000000 + i);
    const next = [{ userId: peer.id, lastReadAt: at.toISOString() }];
    const rollback = new Error("rollback");
    const action = db.transaction(async (tx) => {
      await markChannelRead(tx, peer.id, org.id, dm.id, at);
      expect(await read(tx)).toEqual(next);
      if (!commit) throw rollback;
    });
    if (commit) {
      await action;
      expected = next;
    } else await expect(action).rejects.toBe(rollback);
    expect(await read(db)).toEqual(expected);
  }
});

test("read activity never extends a removed viewer's lifetime when membership notifications are lost", async () => {
  try {
    const { db, org, owner, peer, dm } = await setupDm();
    const read = () => dmReads(db, peer.id, org.id, dm.id);
    const start = Date.now();
    enableCaches();
    setSystemTime(new Date(start));
    expect(await read()).toEqual([]);
    const m = schema.channelMembers;
    await db.delete(m).where(and(eq(m.channelId, dm.id), eq(m.userId, peer.id)));
    for (const ms of [100, 15000, 29999]) {
      setSystemTime(new Date(start + ms));
      await markChannelRead(db, owner.id, org.id, dm.id);
    }
    setSystemTime(new Date(start + 30001));
    await expect(read()).rejects.toBeInstanceOf(NotFoundError);
  } finally {
    setSystemTime();
  }
});

test("invalidation separates a pending snapshot from requests after revocation, including uppercase UUIDs", async () => {
  const { db, org, peer, dm } = await setupDm();
  const key = `${org.id}:${dm.id}`;
  enableCaches();
  for (const cache of [caches.channels, caches.channelMembers]) {
    for (const first of [true, false]) {
      caches.channelReads.apply("clear", "");
      const gate = Promise.withResolvers<void>();
      const pending = caches.channelReads.getOrLoad(key, async () => {
        await gate.promise;
        return { viewers: new Set<string>(), byUser: new Map<string, string>() };
      });
      cache.apply("delete", key.toUpperCase());
      const read = () => dmReads(db, peer.id, org.id, dm.id);
      const fresh = read();
      if (first) gate.resolve();
      try {
        expect(await fresh).toEqual([]);
      } finally {
        gate.resolve();
        await pending;
      }
      expect(await read()).toEqual([]);
    }
  }
});

test("692dd0b77d d01ded789d a cold write and both views of a DM need one statement, even for an older mark", async () => {
  const { db, org, owner, peer, dm } = await setupDm();
  const latest = new Map<string, number>();
  enableCaches();
  for (const [actor, other] of [
    [peer, owner],
    [owner, peer],
  ] as const) {
    for (const offset of [2, 1, 2, 3]) {
      const at = new Date(1762000000000 + offset);
      latest.set(actor.id, Math.max(latest.get(actor.id) ?? 0, +at));
      caches.channelReads.apply("clear", "");
      const { queries } = await countQueries(async () => {
        await markChannelRead(db, actor.id, org.id, dm.id.toUpperCase(), at);
        for (const user of [other, actor]) {
          const expected = [...latest]
            .filter(([id]) => id !== user.id)
            .map(([userId, t]) => ({ userId, lastReadAt: new Date(t).toISOString() }));
          expect(await dmReads(db, user.id, org.id, dm.id)).toEqual(expected);
        }
      });
      expect(queries).toBe(1);
    }
  }
});

test("f3cf653e8d a rejected mark retires stale DM access after a missed membership change", async () => {
  const { db, org, owner, peer, dm } = await setupDm();
  const m = schema.channelMembers;
  enableCaches();
  for (const removed of [owner, peer]) {
    const read = () => dmReads(db, removed.id, org.id, dm.id);
    expect(await read()).toEqual([]);
    const deleted = await db
      .delete(m)
      .where(and(eq(m.channelId, dm.id), eq(m.userId, removed.id)))
      .returning();
    await expect(markChannelRead(db, removed.id, org.id, dm.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(read()).rejects.toBeInstanceOf(NotFoundError);
    await db.insert(m).values(deleted);
    caches.channelMembers.delete(`${org.id}:${dm.id}`);
    expect(await read()).toEqual([]);
  }
});

// Interleave a second writer after the database has applied the first mark, before its
// caller sees RETURNING. Only delay the first handle, even when both use one connection.
function afterMark(db: Database, run: () => Promise<void>): Database {
  const session = db._.session;
  const delayed = Object.create(session);
  delayed.prepareQuery = (...args: Parameters<typeof session.prepareQuery>) => {
    const statement = session.prepareQuery(...args);
    if (args[2] === "mark_channel_read") {
      const execute = statement.execute.bind(statement);
      statement.execute = async (values) => {
        const result = await execute(values);
        await run();
        return result;
      };
    }
    return statement;
  };
  return Object.create(db, { _: { value: { ...db._, session: delayed } } });
}

test("a cold mark cannot restore a revoked viewer or overwrite a second writer while returning from SQL", async () => {
  const { db, org, owner, peer, dm } = await setupDm();
  const key = `${org.id}:${dm.id}`;
  const m = schema.channelMembers;
  enableCaches();
  for (const [i, op] of (["same", "other", "delete", "deletePrefix", "clear"] as const).entries()) {
    caches.channelReads.apply("clear", "");
    const at = new Date(1762000000000 + i * 10);
    const later = new Date(+at + 1);
    const delayed = afterMark(db, async () => {
      if (op === "same" || op === "other") {
        await markChannelRead(db, op === "same" ? owner.id : peer.id, org.id, dm.id, later);
      } else {
        await db.delete(m).where(and(eq(m.channelId, dm.id), eq(m.userId, peer.id)));
        caches.channelMembers.apply(op, op === "delete" ? key : op === "deletePrefix" ? `${org.id}:` : "");
      }
    });
    await markChannelRead(delayed, owner.id, org.id, dm.id, at);
    const read = (userId: string) => dmReads(db, userId, org.id, dm.id);
    if (op === "same" || op === "other") {
      expect(await read(op === "same" ? peer.id : owner.id)).toEqual([
        { userId: op === "same" ? owner.id : peer.id, lastReadAt: later.toISOString() },
      ]);
    } else {
      await expect(read(peer.id)).rejects.toBeInstanceOf(NotFoundError);
      await db.insert(m).values({ orgId: org.id, channelId: dm.id, userId: peer.id });
      caches.channelMembers.delete(key);
    }
  }
});

test("8dfe03fc44 every UUID spelling reaches the same DM listeners and clears the same notification", async () => {
  const { db, org, owner, pubsub, listen, dm } = await setupDm();
  const heard = listen(dm.id);
  const n = schema.notifications;
  for (const workspace of [org.id, org.id.toUpperCase()]) {
    for (const channel of [dm.id.toUpperCase(), dm.id]) {
      const [row] = await db
        .insert(n)
        .values({
          orgId: org.id,
          userId: owner.id,
          groupKey: crypto.randomUUID(),
          kind: "mention",
          source: { channelId: dm.id },
        })
        .returning();
      if (!row) throw Error("missing notice");
      const at = new Date(+row.updatedAt + 1000);
      const before = heard.length;
      await markChannelRead(db, owner.id, workspace, channel, at, pubsub);
      expect(heard.slice(before)).toEqual([
        { type: "channel.read", channelId: dm.id, userId: owner.id, lastReadAt: at.toISOString() },
      ]);
      expect((await db.select().from(n).where(eq(n.id, row.id)))[0]?.readAt).toEqual(at);
    }
  }
});

test.each(["mark", "read", "mute", "unmute"])(
  "89d5351474 a deleted channel cannot accept %s between deletion and purge",
  async (action) => {
    const { db, org, owner, pubsub } = await setup();
    for (const cached of [false, true]) {
      enableCaches(cached);
      const room = await createChannel(db, owner.id, org.id, { name: cached ? "warm" : "cold" });
      await dmReads(db, owner.id, org.id, room.id);
      await db.insert(schema.notifications).values({
        orgId: org.id,
        userId: owner.id,
        groupKey: room.id,
        kind: "mention",
        source: { channelId: room.id },
      });
      await deleteChannel({ db, pubsub }, owner.id, org.id, room.id, room.name);
      const events: RealtimeEvent[] = [];
      const stop = pubsub.subscribe(userTopic(org.id, owner.id), (e) => events.push(e));
      const args = [db, owner.id, org.id, room.id] as const;
      const attempt =
        action === "mark"
          ? markChannelRead(...args, new Date(Date.now() + 1000), pubsub)
          : action === "read"
            ? dmReads(...args)
            : setChannelMuted(...args, action === "mute", pubsub);
      await expect(attempt).rejects.toBeInstanceOf(NotFoundError);
      stop();
      expect(events).toEqual([]);
      expect(await db.select().from(schema.channelReads).where(eq(schema.channelReads.channelId, room.id))).toEqual([]);
      const [notice] = await db.select().from(schema.notifications).where(eq(schema.notifications.groupKey, room.id));
      expect(notice?.readAt).toBeNull();
    }
  },
);

test("2a3d8cabd0 mute changes use one membership snapshot and preserve the reader's timestamp", async () => {
  const { db, org, owner, general, pubsub, peer, dm } = await setupDm();
  const m = schema.channelMembers;
  const [joined] = await db
    .select()
    .from(m)
    .where(and(eq(m.channelId, general.id), eq(m.userId, owner.id)));
  if (!joined) throw Error("missing reader");
  const events: RealtimeEvent[] = [];
  pubsub.subscribe(userTopic(org.id, owner.id), (e) => events.push(e));
  const at = new Date(+joined.createdAt + 12000);
  for (const marked of [false, true]) {
    if (marked) await markChannelRead(db, owner.id, org.id, general.id, at);
    for (const muted of [true, false, false, true]) {
      const change = (userId: string, id: string) =>
        setChannelMuted(db, userId, org.id.toUpperCase(), id.toUpperCase(), muted, pubsub);
      await expect(change(peer.id, general.id)).rejects.toBeInstanceOf(NotFoundError);
      await expect(change(owner.id, dm.id)).rejects.toMatchObject({ code: "channel.mute_dm" });
      expect((await countQueries(() => change(owner.id, general.id))).queries).toBe(1);
      expect(events.splice(0)).toEqual([{ type: "channel.muted", channelId: general.id, muted }]);
      expect(await db.select().from(schema.channelReads)).toEqual([
        { orgId: org.id, channelId: general.id, userId: owner.id, muted, lastReadAt: marked ? at : joined.createdAt },
      ]);
    }
  }
});

test("a conversation mark skips unrelated history even when every notification is unread", async () => {
  const { db, org, owner, general } = await setup();
  await db.execute(sql`insert into notifications (id, org_id, user_id, kind, group_key, source, read_at)
      select gen_random_uuid(), ${org.id}, ${owner.id}, 'dm', i::text,
        jsonb_build_object('channelId',gen_random_uuid()), now() from generate_series(1,4096) i`);
  const check = async (run: () => Promise<unknown>) => {
    const plan = (await explainQuery(db, 'update "notifications"', run)).join("\n");
    expect(plan).toContain("notifications_pending_read");
    expect(plan).not.toContain("Seq Scan on notifications");
    expect(plan).not.toMatch(/Rows Removed by Filter: \d{3,}/);
  };
  for (const scope of ["read", "unread", "threads", "tasks", "replies"]) {
    if (scope === "unread") await db.update(schema.notifications).set({ readAt: null });
    if (scope === "threads" || scope === "tasks") {
      const field = scope === "threads" ? "threadId" : "issueId";
      await db.execute(
        sql`update notifications set source=jsonb_build_object('channelId',${general.id}::text,${field}::text,gen_random_uuid())`,
      );
    }
    if (scope === "replies")
      await db.execute(
        sql`update notifications set kind='thread_reply', group_key='thread:'||gen_random_uuid(),source=jsonb_build_object('channelId',${general.id}::text)`,
      );
    await db.execute(sql`analyze notifications`);
    for (const cached of [false, true]) {
      enableCaches(cached);
      await check(() => markChannelRead(db, owner.id, org.id, general.id));
    }
  }
  const ids = Array.from({ length: 8 }, () => crypto.randomUUID());
  for (const seen of [false, true]) {
    await db.execute(sql`update notifications set kind='agent_reply', group_key='work_end:'||id,
        read_at=case when ${seen} then now() end,
        source=jsonb_build_object('channelId',${general.id}::text,'threadId',gen_random_uuid())`);
    await db.execute(sql`analyze notifications`);
    for (const scope of [{ threadId: ids[0] }, { threadIds: ids }])
      await check(() =>
        readConversationNotifications(
          { db },
          org.id,
          owner.id,
          { channelId: general.id, closeAnswers: true, ...scope },
          new Date(),
        ),
      );
  }
});

test.each([[false], [true]])(
  "repairing a missed rejoin refreshes access without rolling back receipts (concurrent writer %j)",
  async (concurrent) => {
    const { db, owner, org, peer, dm } = await setupDm();
    const m = schema.channelMembers;
    enableCaches();
    for (const [returning, other] of [
      [owner, peer],
      [peer, owner],
    ] as const) {
      caches.channelReads.apply("clear", "");
      const [out] = await db
        .delete(m)
        .where(and(eq(m.channelId, dm.id), eq(m.userId, returning.id)))
        .returning();
      if (!out) throw Error("missing peer");
      const read = () => dmReads(db, returning.id, org.id, dm.id);
      await expect(read()).rejects.toBeInstanceOf(NotFoundError);
      await db.insert(m).values(out);
      const later = new Date(Date.now() + 10000);
      const delayed = afterMark(db, async () => {
        await markChannelRead(db, other.id, org.id, dm.id, later);
      });
      const { queries } = await countQueries(async () => {
        await markChannelRead(concurrent ? delayed : db, returning.id, org.id, dm.id);
        const receipts = await read();
        if (concurrent) expect(receipts).toEqual([{ userId: other.id, lastReadAt: later.toISOString() }]);
        else expect(receipts).toBeArray();
      });
      expect(queries).toBe(concurrent ? 2 : 1);
    }
  },
);

test("generic mark plans keep the read index, rebinding each viewer, conversation and timestamp", async () => {
  const { db, org, owner } = await setup();
  const peer = await addMember(db, org.id, "member", "peer");
  const other = await addMember(db, org.id, "member", "other");
  const conversations = await Promise.all(
    [peer, other].map(async ({ id: userId }) => {
      const dm = await openDm(db, owner.id, org.id, { userId });
      const id = crypto.randomUUID();
      await db
        .insert(schema.messages)
        .values({ id, orgId: org.id, channelId: dm.id, authorType: "person", authorUserId: owner.id, body: "test" });
      return { dm, id, userId };
    }),
  );
  await db.execute(sql`insert into notifications (id, org_id, user_id, kind, group_key, source)
      select gen_random_uuid(), ${org.id}, ${owner.id}, 'dm', i::text,
        jsonb_build_object('channelId',gen_random_uuid()) from generate_series(1,4096) i`);
  await db.execute(sql`analyze notifications`);
  await db.transaction(async (tx) => {
    await tx.execute(sql`set local plan_cache_mode = force_generic_plan`);
    const statements = await statementsDuring(async () => {
      let timestamp = 1770000000000;
      for (let i = 0; i < 4; i++)
        for (const { dm, id, userId } of conversations)
          for (const person of [owner, peer, other]) {
            const at = new Date(++timestamp);
            if (person !== owner && person.id !== userId) {
              await expect(markChannelRead(tx, person.id, org.id, dm.id, at)).rejects.toBeInstanceOf(NotFoundError);
              await expect(markThreadRead({ db: tx }, person.id, org.id, id, at)).rejects.toThrow();
              continue;
            }
            await markChannelRead(tx, person.id, org.id, dm.id, at);
            await markThreadRead({ db: tx }, person.id, org.id, id, at);
            const [row] = rowsOf<{ matches: boolean }>(
              await tx.execute(sql`select c.last_read_at=${at.toISOString()}::timestamptz and c.last_read_at=t.last_read_at as matches
        from channel_reads c join thread_reads t using(org_id,channel_id,user_id)
        where c.org_id=${org.id} and c.channel_id=${dm.id} and c.user_id=${person.id} and t.root_message_id=${id}`),
            );
            expect(row?.matches).toBe(true);
          }
    });
    const writes = new Set(statements.filter((s) => s.includes('update "notifications"')));
    expect(writes.size).toBe(2);
    const plans = rowsOf<{ name: string; uses: number; params: number }>(
      await tx.execute(sql`
      select name, generic_plans::int as uses, cardinality(parameter_types) as params
      from pg_prepared_statements where statement in (${sql.join(
        [...writes].map((text) => sql`${text}`),
        sql`,`,
      )})`),
    );
    expect(plans).toHaveLength(2);
    for (const { name, uses, params } of plans) {
      expect(uses).toBe(24);
      // A forced generic plan ignores values. Inspect the very statement that ran.
      const args = sql.join(
        Array.from({ length: params }, () => sql`null`),
        sql`,`,
      );
      const plan = rowsOf<{ "QUERY PLAN": string }>(
        await tx.execute(sql`explain (costs off) execute ${sql.identifier(name)}(${args})`),
      )
        .map((row) => row["QUERY PLAN"])
        .join("\n");
      expect(plan).toContain("notifications_pending_read_threads");
      expect(plan).not.toContain("Seq Scan on notifications");
    }
  });
});

test("d01ded789d overlapping cold marks keep both views of every independent DM", async () => {
  const { db, owner, org } = await setup();
  const conversations = [];
  for (let i = 0; i < 16; i++) {
    const peer = await addMember(db, org.id, "member", `peer${i}`);
    const dm = await openDm(db, owner.id, org.id, { userId: peer.id });
    conversations.push({ id: dm.id, userId: peer.id, at: new Date(1762000000000 + i) });
  }
  enableCaches();
  const misses = [];
  for (const size of [1, 2, 4, 8, 16]) {
    caches.channelReads.apply("clear", "");
    const batch = conversations.slice(0, size);
    await Promise.all(batch.map(({ id, userId, at }) => markChannelRead(db, userId, org.id, id, at)));
    const { queries } = await countQueries(async () => {
      for (const { id, userId, at } of batch.reverse()) {
        expect(await dmReads(db, owner.id, org.id, id.toUpperCase())).toEqual([
          { userId, lastReadAt: at.toISOString() },
        ]);
        expect(await dmReads(db, userId, org.id, id)).toEqual([]);
      }
    });
    misses.push(queries);
  }
  expect(misses).toEqual([0, 0, 0, 0, 0]);
});

test("only invalidations covering the pending DM retire its membership snapshot", async () => {
  const { db, owner, org, peer, dm } = await setupDm();
  enableCaches();
  for (const op of ["delete", "deletePrefix"] as const) {
    for (const same of [true, false]) {
      caches.channelReads.apply("clear", "");
      const key =
        op === "delete" ? `${org.id}:${same ? dm.id : crypto.randomUUID()}` : `${same ? org.id : crypto.randomUUID()}:`;
      const delayed = afterMark(db, async () => caches.channelMembers.apply(op, key.toUpperCase()));
      await markChannelRead(delayed, owner.id, org.id, dm.id);
      const { queries, result } = await countQueries(() => dmReads(db, peer.id, org.id, dm.id));
      expect(result.map((r) => r.userId)).toEqual([owner.id]);
      expect(queries).toBe(Number(same));
    }
  }
});
