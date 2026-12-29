import { afterEach, describe, expect, test } from "bun:test";
import { type RealtimeEvent, userTopic } from "@dougbot/adapters";
import { and, countQueries, eq, schema } from "@dougbot/db";
import {
  addChannelMember,
  markChannelRead,
  NotFoundError,
  notificationView,
  readConversationNotifications,
  resolveNotifications,
  unaskedGroup,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const deps = () => ({ db: f.db, pubsub: f.pubsub });
const OTHER = "00000000-0000-4000-8000-0000000000aa";
const THREAD = "00000000-0000-4000-8000-0000000000bb";
const TASK = "00000000-0000-4000-8000-0000000000cc";

/** Where each seeded row ends up when its person reads #general: done, read, or left as it was. */
type Fate = "done" | "read" | "kept";

/**
 * Every kind of row a read of a whole conversation can meet, the same for two people: one reads #general as the
 * three steps did, the other through `markChannelRead`.
 */
function rowsFor(channelId: string, at: Date) {
  const before = new Date(at.getTime() - 60_000);
  const after = new Date(at.getTime() + 60_000);
  const here = { channelId };
  return [
    { key: "answer", fate: "done", kind: "agent_reply", groupKey: `agent_reply:${channelId}`, source: here },
    {
      key: "answer-in-thread",
      fate: "done",
      kind: "agent_reply",
      groupKey: "r:1",
      source: { ...here, threadId: THREAD },
    },
    { key: "answer-work-end", fate: "done", kind: "agent_reply", groupKey: "work_end:1", source: here },
    { key: "answer-read", fate: "done", kind: "agent_reply", groupKey: "r:2", source: here, readAt: before },
    { key: "answer-after", fate: "done", kind: "agent_reply", groupKey: "r:3", source: here, updatedAt: after },
    { key: "answer-elsewhere", fate: "kept", kind: "agent_reply", groupKey: "r:4", source: { channelId: OTHER } },
    { key: "unasked-dm", fate: "done", kind: "dm", groupKey: `${unaskedGroup(channelId)}m1`, source: here },
    {
      key: "unasked-question",
      fate: "done",
      kind: "agent_question",
      groupKey: `${unaskedGroup(channelId)}m2`,
      source: {},
    },
    // Another conversation's group key, said here: read as said here, not closed.
    { key: "unasked-elsewhere", fate: "read", kind: "dm", groupKey: `${unaskedGroup(OTHER)}m3`, source: here },
    {
      key: "unasked-elsewhere-question",
      fate: "kept",
      kind: "agent_question",
      groupKey: `${unaskedGroup(OTHER)}m4`,
      source: {},
    },
    { key: "dm", fate: "read", kind: "dm", groupKey: "dm:1", source: here },
    { key: "mention", fate: "read", kind: "mention", groupKey: "mention:1", source: here },
    { key: "reaction", fate: "read", kind: "reaction", groupKey: "reaction:1", source: here },
    {
      key: "mention-in-thread",
      fate: "kept",
      kind: "mention",
      groupKey: "mention:2",
      source: { ...here, threadId: THREAD },
    },
    {
      key: "mention-in-task",
      fate: "kept",
      kind: "mention",
      groupKey: "mention:3",
      source: { ...here, issueId: TASK },
    },
    { key: "mention-read", fate: "kept", kind: "mention", groupKey: "mention:4", source: here, readAt: before },
    { key: "mention-after", fate: "kept", kind: "mention", groupKey: "mention:5", source: here, updatedAt: after },
    { key: "mention-done", fate: "kept", kind: "mention", groupKey: "mention:6", source: here, doneAt: before },
    { key: "mention-elsewhere", fate: "kept", kind: "mention", groupKey: "mention:7", source: { channelId: OTHER } },
    {
      key: "thread-reply",
      fate: "kept",
      kind: "thread_reply",
      groupKey: `thread:${THREAD}`,
      source: { ...here, threadId: THREAD },
    },
    { key: "waiting-approval", fate: "kept", kind: "approval", groupKey: "approval:1", source: here, waiting: true },
  ] satisfies {
    key: string;
    fate: Fate;
    kind: string;
    groupKey: string;
    source: Record<string, unknown>;
    readAt?: Date;
    updatedAt?: Date;
    doneAt?: Date;
    waiting?: boolean;
  }[];
}

async function seed(userId: string, channelId: string, at: Date) {
  const created = new Date(at.getTime() - 120_000);
  await f.db.insert(schema.notifications).values(
    rowsFor(channelId, at).map((r) => ({
      orgId: f.org.id,
      userId,
      kind: r.kind,
      groupKey: r.groupKey,
      source: r.source,
      latest: { text: r.key },
      snoozedUntil: r.key === "reaction" ? new Date(+at + 90_000) : null,
      actors: [{ type: "user" as const, id: f.owner.id }],
      readAt: "readAt" in r ? r.readAt : null,
      doneAt: "doneAt" in r ? r.doneAt : null,
      waiting: "waiting" in r ? r.waiting : false,
      createdAt: created,
      updatedAt: "updatedAt" in r ? r.updatedAt : created,
    })),
  );
}

const hear = (userId: string) => {
  const events: RealtimeEvent[] = [];
  f.pubsub.subscribe(userTopic(f.org.id, userId), (e) => events.push(e));
  return events;
};

async function inboxOf(userId: string) {
  const rows = await f.db
    .select()
    .from(schema.notifications)
    .where(and(eq(schema.notifications.orgId, f.org.id), eq(schema.notifications.userId, userId)));
  return new Map(rows.map((r) => [String((r.latest as { text?: string }).text), r]));
}

/** Two people of #general with the same inbox. */
async function twins() {
  f = await setup();
  const bia = await addMember(f.db, f.org.id, "member", "bia");
  const caio = await addMember(f.db, f.org.id, "member", "caio");
  for (const u of [bia, caio]) await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: u.id });
  const at = new Date(Date.now() + 5_000);
  await seed(bia.id, f.general.id, at);
  await seed(caio.id, f.general.id, at);
  return { bia, caio, at };
}

/** What `markChannelRead` did to the notifications before it was one statement. */
async function threeSteps(userId: string, channelId: string, at: Date) {
  await resolveNotifications(deps(), f.org.id, { place: { channelId }, userIds: [userId], kind: "agent_reply" });
  await resolveNotifications(deps(), f.org.id, { groupKeyPrefix: unaskedGroup(channelId), userIds: [userId] });
  await readConversationNotifications(deps(), f.org.id, userId, { channelId }, at);
}

describe("reading a whole conversation in one statement", () => {
  test("changes the same rows the same way as the three steps it replaces", async () => {
    const { bia, caio, at } = await twins();
    await threeSteps(bia.id, f.general.id, at);
    await markChannelRead(f.db, caio.id, f.org.id, f.general.id, at, f.pubsub);

    const [old, now] = [await inboxOf(bia.id), await inboxOf(caio.id)];
    const seeded = rowsFor(f.general.id, at);
    expect(old.size).toBe(seeded.length);
    expect(now.size).toBe(seeded.length);
    for (const r of seeded) {
      const [a, b] = [old.get(r.key), now.get(r.key)];
      if (!a || !b) throw new Error(`missing ${r.key}`);
      const fate = (x: typeof a): Fate =>
        x.doneAt && !("doneAt" in r) ? "done" : x.readAt?.getTime() === at.getTime() ? "read" : "kept";
      expect([r.key, fate(a)]).toEqual([r.key, r.fate]);
      expect([r.key, fate(b)]).toEqual([r.key, r.fate]);
      // Every column but the person's and the moment a row was closed matches.
      const same = (x: typeof a) => ({ ...x, id: null, userId: null, doneAt: x.doneAt === null });
      expect(same(b)).toEqual(same(a));
    }
  });

  test("sends the same events in the same order, the badge once at the end", async () => {
    const { bia, caio, at } = await twins();
    const [oldEvents, newEvents] = [hear(bia.id), hear(caio.id)];
    await threeSteps(bia.id, f.general.id, at);
    await markChannelRead(f.db, caio.id, f.org.id, f.general.id, at, f.pubsub);

    // Check both paths against stored cards, including their timestamps, actors and nullable fields.
    const expected = rowsFor(f.general.id, at);
    for (const [user, events] of [
      [bia, oldEvents],
      [caio, newEvents],
    ] as const) {
      const rows = await inboxOf(user.id);
      const byId = new Map<string, { phase: number; event: RealtimeEvent }>();
      for (const { key, fate } of expected) {
        const row = rows.get(key);
        if (!row) throw Error(`missing ${key}`);
        if (fate === "kept") continue;
        const phase = fate === "read" ? 2 : key.startsWith("answer") ? 0 : 1;
        byId.set(row.id, {
          phase,
          event:
            fate === "read"
              ? { type: "notification.upserted", notification: notificationView(row), alert: false }
              : { type: "notification.removed", id: row.id },
        });
      }
      const order: number[] = [];
      for (const event of events) {
        if (event.type === "notification.counts" || event.type === "channel.read") continue;
        const id = String(event.id ?? (event.notification as { id: string }).id);
        const item = byId.get(id);
        if (!item) throw Error(`unexpected notification ${id}`);
        byId.delete(id);
        expect(event).toEqual(item.event);
        order.push(item.phase);
      }
      expect(order).toEqual([...order].sort());
      expect(byId.size).toBe(0);
    }
    const counts = (events: RealtimeEvent[]) => events.filter((e) => e.type === "notification.counts");
    expect(counts(oldEvents)).toHaveLength(3);
    expect(counts(newEvents)).toEqual(counts(oldEvents).slice(-1));
    expect(newEvents.at(-1)?.type).toBe("notification.counts");
    expect(newEvents.filter((event) => event.type === "channel.read")).toEqual([
      {
        type: "channel.read",
        channelId: f.general.id,
        userId: caio.id,
        lastReadAt: at.toISOString(),
      },
    ]);
  });

  test("a read with nothing to change tells nothing but the read", async () => {
    const { caio, at } = await twins();
    await markChannelRead(f.db, caio.id, f.org.id, f.general.id, at, f.pubsub);
    const events = hear(caio.id);
    const later = new Date(at.getTime() + 1_000);
    await markChannelRead(f.db, caio.id, f.org.id, f.general.id, later, f.pubsub);
    expect(events).toEqual([
      { type: "channel.read", channelId: f.general.id, userId: caio.id, lastReadAt: later.toISOString() },
    ]);
  });

  test("two statements: membership, read and inbox together, then the badge", async () => {
    const { caio, at } = await twins();
    const { queries } = await countQueries(() => markChannelRead(f.db, caio.id, f.org.id, f.general.id, at, f.pubsub));
    expect(queries).toBe(2);
    const read = await f.db
      .select({ lastReadAt: schema.channelReads.lastReadAt })
      .from(schema.channelReads)
      .where(and(eq(schema.channelReads.channelId, f.general.id), eq(schema.channelReads.userId, caio.id)));
    expect(read).toEqual([{ lastReadAt: at }]);
    // Again later: the same row moves.
    const later = new Date(at.getTime() + 1_000);
    await markChannelRead(f.db, caio.id, f.org.id, f.general.id, later, f.pubsub);
    const again = await f.db
      .select({ lastReadAt: schema.channelReads.lastReadAt, muted: schema.channelReads.muted })
      .from(schema.channelReads)
      .where(and(eq(schema.channelReads.channelId, f.general.id), eq(schema.channelReads.userId, caio.id)));
    expect(again).toEqual([{ lastReadAt: later, muted: false }]);
  });

  test("someone outside the conversation reads nothing and writes nothing", async () => {
    f = await setup();
    const dora = await addMember(f.db, f.org.id, "member", "dora");
    const events = hear(dora.id);
    await seed(dora.id, f.general.id, new Date());
    const before = await inboxOf(dora.id);
    await expect(markChannelRead(f.db, dora.id, f.org.id, f.general.id, new Date(), f.pubsub)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    const reads = await f.db
      .select()
      .from(schema.channelReads)
      .where(and(eq(schema.channelReads.channelId, f.general.id), eq(schema.channelReads.userId, dora.id)));
    expect(reads).toEqual([]);
    expect(await inboxOf(dora.id)).toEqual(before);
    expect(events).toEqual([]);
  });
});
