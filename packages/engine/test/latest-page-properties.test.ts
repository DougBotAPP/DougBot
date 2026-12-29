import { afterEach, expect, test } from "bun:test";
import { createMemoryPubSub } from "@dougbot/adapters";
import { countQueries, schema, sql } from "@dougbot/db";
import { CACHE_TOPIC, caches, enableCaches, shareCacheInvalidations } from "../src/cache";
import { publishMessageCreated } from "../src/events";
import {
  appendChannelLatestView,
  listMessages,
  type MessageView,
  messageView,
  postPersonMessage,
} from "../src/messages";
import { setup } from "./fixtures";

afterEach(() => enableCaches(false));

const sample: MessageView = {
  id: "new",
  channelId: "channel",
  threadId: null,
  author: { type: "person", id: "a" },
  body: "new",
  meta: {},
  createdAt: new Date().toISOString(),
  mentionedAgentIds: [],
  mentionedUserIds: [],
  agentRunId: null,
  clientId: null,
};

// aba0091e63. A process without a complete page can still overtake local loads and remote readers.
test("a cold writer retires loads and tells other processes, independent of completion order", async () => {
  enableCaches();
  const pubsub = createMemoryPubSub();
  const seen: unknown[] = [];
  pubsub.subscribe(CACHE_TOPIC, (event) => void seen.push(event));
  const stop = shareCacheInvalidations(pubsub);
  try {
    for (const order of ["no load", "old first", "new first"]) {
      const key = `org:${order}`;
      const gate = Promise.withResolvers<MessageView[]>();
      const old = order === "no load" ? null : caches.channelLatest.getOrLoad(key, () => gate.promise);
      seen.length = 0;
      appendChannelLatestView("org", order, { ...sample, channelId: order });
      if (order === "old first") {
        gate.resolve([]);
        await old;
      }
      const next = caches.channelLatest.getOrLoad(key, async () => [sample]);
      gate.resolve([]);
      await old;
      expect(await next).toEqual([sample]);
      expect(caches.channelLatest.get(key)).toEqual([sample]);
      expect(seen).toEqual([{ type: "cache.invalidate", cache: "channelLatest", op: "delete", key }]);
    }
  } finally {
    stop();
  }
});

// f59db593f8. A visible millisecond does not establish insertion order.
test("out of order posts, sub-millisecond ties and duplicate deliveries agree with a fresh query at every limit", async () => {
  const f = await setup();
  try {
    const { db, org, owner, general } = f;
    const channelId = general.id;
    const author = { orgId: org.id, channelId, authorType: "person" as const, authorUserId: owner.id };
    const at = (us: number) => sql`'2026-01-01'::timestamptz + ${us}::int * interval '1 microsecond'`;
    await db
      .insert(schema.messages)
      .values(Array.from({ length: 105 }, (_, i) => ({ ...author, body: String(i), createdAt: at(i * 1000) })));
    const read = (limit: number) => listMessages(db, owner.id, org.id, channelId, { limit });
    enableCaches();
    await read(100);
    for (const us of [105900, 105100, 105900, 80000, 1, 106000, 107000]) {
      const [m] = await db
        .insert(schema.messages)
        .values({ ...author, createdAt: at(us), body: String(us) })
        .returning();
      if (!m) throw Error("missing post");
      for (let repeat = 0; repeat < 2; repeat++) {
        appendChannelLatestView(org.id, channelId, messageView(m));
        const fresh = (await read(200)).map((v) => v.id);
        for (const limit of [100, 1, 7, 50]) {
          const { result, queries } = await countQueries(() => read(limit));
          expect(result.map((v) => v.id)).toEqual(fresh.slice(-limit));
          if (limit !== 100 || (us === 105900 && repeat === 0 && fresh.length === 106)) expect(queries).toBe(0);
        }
      }
    }
  } finally {
    await f.close();
  }
});

test("a published message outside the normal send path refreshes a warm page, including in-place changes", async () => {
  const f = await setup();
  try {
    const { db, org, owner, general, pubsub } = f;
    const channelId = general.id;
    const read = () => listMessages(db, owner.id, org.id.toUpperCase(), channelId.toUpperCase());
    enableCaches();
    await read();
    for (const n of [1, 2, 3]) {
      const [row] = await db
        .insert(schema.messages)
        .values({ orgId: org.id, channelId, authorType: "person", authorUserId: owner.id, body: String(n) })
        .returning();
      if (!row) throw Error("missing post");
      await publishMessageCreated(pubsub, messageView(row));
      expect((await read()).find((m) => m.id === row.id)?.body).toBe(String(n));
      const body = `edited ${n}`;
      await db.execute(sql`update messages set body = ${body} where id = ${row.id}::uuid`);
      await publishMessageCreated(pubsub, { ...messageView(row), body }, { activity: false });
      expect((await read()).find((m) => m.id === row.id)?.body).toBe(body);
    }
  } finally {
    await f.close();
  }
});

test("the receiving process can resolve channel-only events even when the sender has no page", async () => {
  const bus = createMemoryPubSub();
  enableCaches();
  const stop = shareCacheInvalidations(bus);
  try {
    const sent: { type: string; [key: string]: unknown }[] = [];
    bus.subscribe(CACHE_TOPIC, (event) => void sent.push(event));
    await publishMessageCreated(bus, sample);
    expect(sent.map((e) => e.cache)).toEqual(["channelLatest", "recentMessages"]);
    for (const pending of [true, false]) {
      const gate = Promise.withResolvers<MessageView[]>();
      if (!pending) caches.channelLatest.set("org:CHANNEL", [sample]);
      caches.channelLatest.set("other:unrelated", []);
      const first = caches.channelLatest.getOrLoad("org:CHANNEL", () => gate.promise);
      for (const event of [...sent]) await bus.publish(CACHE_TOPIC, event);
      gate.resolve([sample]);
      await first;
      expect(caches.channelLatest.get("org:CHANNEL")).toBeUndefined();
      expect(caches.channelLatest.get("other:unrelated")).toEqual([]);
    }
  } finally {
    stop();
  }
});

test("transactional sends are visible inside the transaction and absent after rollback for cold and warm pages", async () => {
  const f = await setup();
  try {
    const { db, org, owner, general, pubsub } = f;
    const read = (cx: typeof db) => listMessages(cx, owner.id, org.id, general.id);
    for (const warm of [false, true]) {
      enableCaches(false);
      enableCaches();
      if (warm) await read(db);
      const rollback = new Error("rollback post");
      await expect(
        db.transaction(async (tx) => {
          const m = await postPersonMessage({ db: tx, pubsub }, owner.id, org.id, general.id, { body: "transaction" });
          expect((await read(tx)).some((r) => r.id === m.id)).toBe(true);
          throw rollback;
        }),
      ).rejects.toBe(rollback);
      expect((await read(db)).some((r) => r.body === "transaction")).toBe(false);
    }
  } finally {
    await f.close();
  }
});

test("edits retire cached and loading rows without requiring a previous page read in either process", async () => {
  const bus = createMemoryPubSub();
  enableCaches();
  const stop = shareCacheInvalidations(bus);
  try {
    const sent: { type: string; [key: string]: unknown }[] = [];
    bus.subscribe(CACHE_TOPIC, (event) => void sent.push(event));
    const key = "workspace:new";
    const rows = caches.recentMessages;
    rows.set("other:different", sample);
    for (const local of [true, false]) {
      for (const pending of [false, true]) {
        const gate = Promise.withResolvers<MessageView>();
        if (!pending) rows.set(key, sample);
        const first = rows.getOrLoad(key, () => gate.promise);
        if (local) await publishMessageCreated(bus, { ...sample, body: "edited" });
        else for (const event of [...sent]) await bus.publish(CACHE_TOPIC, event);
        gate.resolve(sample);
        await first;
        expect(rows.get(key)).toBeUndefined();
        expect(rows.get("other:different")).toBe(sample);
      }
    }
  } finally {
    stop();
  }
});

// ddfcd8afaf. A routine can publish without going through the plain post's write-through.
test("external top-level posts retire even empty and loading pages, leaving other channels alone", async () => {
  enableCaches();
  const bus = createMemoryPubSub();
  const pages = caches.channelLatest;
  for (const orgId of [undefined, "ORG"])
    for (const activity of [false, true])
      for (const kind of ["empty", "partial", "pending"])
        for (const id of ["new", "old"]) {
          const key = "org:channel";
          const other = "org:neighbor";
          const previous = kind === "empty" ? [] : [{ ...sample, id: "old", body: "before" }];
          pages.set(other, previous);
          const gate = Promise.withResolvers<MessageView[]>();
          const loading = kind === "pending" ? pages.getOrLoad(key, () => gate.promise) : pages.set(key, previous);
          await publishMessageCreated(bus, { ...sample, channelId: "CHANNEL", id }, { activity, orgId });
          gate.resolve(previous);
          await loading;
          expect(pages.get(key)).toBeUndefined();
          expect(pages.get(other)).toBe(previous);
        }
});
