import { afterEach, beforeEach, expect, test } from "bun:test";
import { type RealtimeEvent, userTopic } from "@dougbot/adapters";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import {
  drainOutbox,
  insertMessage,
  listDms,
  listNotifications,
  markChannelRead,
  markChannelThreadsRead,
  markNotificationDone,
  markNotificationRead,
  markThreadRead,
  NotFoundError,
  type NotificationLatest,
  notify,
  notifyMissionEnded,
  notifyRunFailed,
  openDm,
  postPersonMessage,
  readConversationNotifications,
  requireChannelAccess,
  resolveRunFailed,
  snoozeNotification,
} from "../src";
import { enableCaches } from "../src/cache";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
beforeEach(async () => {
  f = await setup();
});
afterEach(async () => {
  await f.close();
});

test("b46d146983: every request counts, with the first two distinct names in arrival order", async () => {
  const { org, owner } = f;
  const choices = ["A", "B", "C"];
  for (let k = 0; k < 27; k++) {
    const names = Array.from({ length: 3 }, (_, i) => choices[Math.floor(k / 3 ** i) % 3] as string);
    for (const [i, title] of names.entries()) {
      const [r] = await notify(f, {
        orgId: org.id,
        kind: "join_request",
        groupKey: String(k),
        userIds: [owner.id],
        source: {},
        waiting: true,
        latest: { title, names: [title] },
      });
      expect(r?.count).toBe(i + 1);
      expect(r?.latest).toEqual({ title, names: [...new Set(names.slice(0, i + 1))].slice(0, 2) });
    }
  }
});

test("5566d98f5c: restoring any older group cannot displace its newer unread row or ring again", async () => {
  const { org, owner, pubsub } = f;
  const heard: RealtimeEvent[] = [];
  pubsub.subscribe(userTopic(org.id, owner.id), (e) => heard.push(e));
  for (const kind of ["thread_reply", "agent_reply", "reaction", "issue_comment", "join_request"] as const) {
    const send = () => notify(f, { orgId: org.id, kind, userIds: [owner.id], groupKey: kind, source: {} });
    const [first] = await send();
    if (!first) throw Error("missing original");
    await markNotificationDone(f, owner.id, org.id, first.id, true);
    const [next] = await send();
    heard.length = 0;
    const restored = await markNotificationDone(f, owner.id, org.id, first.id, false);
    expect(restored.doneAt).toBeNull();
    expect(restored.readAt).not.toBeNull();
    expect(heard[0]).toMatchObject({ type: "notification.upserted", alert: false, notification: { id: first.id } });
    expect((await send())[0]).toMatchObject({ id: next?.id, count: 2 });
  }
});

test("cdbcb2c20a: retrying any recovered agent leaves the remaining failures and count unchanged", async () => {
  const { owner, org, general } = f;
  const runs = Array.from({ length: 6 }, () => ({
    orgId: org.id,
    channelId: general.id,
    threadRootId: crypto.randomUUID(),
    triggerMessageId: crypto.randomUUID(),
    agentId: crypto.randomUUID(),
  }));
  const active = new Set(runs.map((r) => r.agentId));
  for (const r of runs) await notifyRunFailed(f, r, owner.id, "signed out", { code: "not_logged_in", plan: "test" });
  for (const i of [0, 5, 2, 1, 3, 4]) {
    const r = runs[i];
    if (!r) throw Error("missing run");
    active.delete(r.agentId);
    for (let retry = 0; retry < 3; retry++) {
      await resolveRunFailed(f, r);
      const { items } = await listNotifications(f, owner.id, org.id);
      expect(items).toHaveLength(Number(active.size > 0));
      if (active.size) {
        expect(items[0]?.count).toBe(active.size);
        expect(items[0]?.latest.failures?.map((x) => x.agentId)).toEqual([...active]);
      }
    }
  }
});

test("d2763a94a5: reopening a DM tells the opener once and the other person sees it on first contact", async () => {
  const { db, org, owner, pubsub } = f;
  for (const first of ["open", "message"]) {
    const person = await addMember(db, org.id, "member", first);
    const heard: string[] = [];
    for (const id of [owner.id, person.id])
      pubsub.subscribe(userTopic(org.id, id), (e) => {
        if (e.type === "channels.changed") heard.push(id);
      });
    const open = (a: string, b: string) => openDm(db, a, org.id, { userId: b }, { pubsub });
    const dm = await open(owner.id, person.id);
    await open(owner.id, person.id);
    expect(heard).toEqual([owner.id]);
    expect(await listDms(db, person.id, org.id)).toEqual([]);
    if (first === "open") {
      await open(person.id, owner.id);
      await open(person.id, owner.id);
      expect(heard).toEqual([owner.id, person.id]);
    } else await postPersonMessage(f, owner.id, org.id, dm.id, { body: "Hello" });
    expect(await listDms(db, person.id, org.id)).toMatchObject([
      { channelId: dm.id, unread: Number(first === "message") },
    ]);
  }
});

test("47b697685a, 8dfe03fc44: DM reminders and routine reports carry their own text until read", async () => {
  const { db, org, owner, agent, handlers } = f;
  const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
  const routine = { id: crypto.randomUUID(), name: "Check", runId: "r" };
  for (const text of ["Call Ana", "Revisar amanhã", "明日の予定"]) {
    for (const [body, meta] of [
      [`Reminder: ${text}`, { reminderText: text, reminder: true, routine }],
      [text, { routine }],
      ["Conversation", {}],
    ] as const) {
      await insertMessage(db, {
        orgId: org.id,
        channelId: dm.id,
        threadId: null,
        author: { type: "agent", agentId: agent.id, runId: null, hop: 0, stretchId: null },
        body,
        meta,
      });
      await drainOutbox(db, handlers);
    }
    const inbox = () => listNotifications(f, owner.id, org.id);
    expect((await inbox()).items.filter((n) => n.kind === "dm" && !n.readAt).map((n) => n.latest.text)).toEqual([
      text,
      text,
    ]);
    await markChannelRead(db, owner.id, org.id, dm.id);
    expect((await inbox()).counts.unread).toBe(0);
  }
});

test("every page boundary preserves notification order within one millisecond, including completed rows", async () => {
  const { db, org, owner } = f;
  const ids = Array.from({ length: 15 }, () => crypto.randomUUID()).sort();
  for (const done of [false, true]) {
    const rows = ids.map((id, i) => ({
      id,
      orgId: org.id,
      userId: owner.id,
      groupKey: id,
      kind: "mention",
      waiting: i % 3 === 0,
      doneByUser: done,
    }));
    await db.delete(schema.notifications);
    await db.insert(schema.notifications).values(rows);
    await db.execute(sql`with ticks as (
      select id, '2026-02-01T10:00:00.123Z'::timestamptz + (row_number() over(order by id) % 4) * interval '1 microsecond' as t
      from notifications)
      update notifications n set updated_at=t, done_at=case when n.done_by_user then t end from ticks where n.id=ticks.id`);
    for (const filter of done ? ["done" as const] : ["all" as const, "waiting" as const, "mentions" as const]) {
      const read = (limit: number, cursor?: string) =>
        listNotifications({ db, now: () => new Date("2026-02-02") }, owner.id, org.id, { filter, limit, cursor });
      const ordered = rows
        .map((row, i) => ({ ...row, tick: (i + 1) % 4 }))
        .filter((row) => filter !== "waiting" || row.waiting)
        .sort((a, b) => (!done && Number(b.waiting) - Number(a.waiting)) || b.tick - a.tick || (a.id < b.id ? 1 : -1));
      const all = ordered.map((r) => r.id);
      expect((await read(50)).items.map((r) => r.id)).toEqual(all);
      const boundary = ordered.find((r) => !r.tick);
      if (!boundary) throw new Error("Missing millisecond boundary");
      const encode = (at: string) =>
        Buffer.from(JSON.stringify([Number(!done && boundary.waiting), at, boundary.id])).toString("base64url");
      const rest = await read(50, encode("2026-02-01T10:00:00.123Z"));
      expect(rest.items.map((r) => r.id)).toEqual(all.slice(all.indexOf(boundary.id) + 1));
      for (const bad of ["2026-02-30T00:00:00.000123Z", "0000-01-01T00:00:00.000Z", "2026-01-01T10:00:00.1234567Z"])
        await expect(read(1, encode(bad))).rejects.toMatchObject({ code: "notifications.bad_cursor" });
      for (const size of [1, 2, 4, 7]) {
        let cursor: string | undefined;
        const seen: string[] = [];
        do {
          const page = await read(size, cursor);
          expect(page.items).toHaveLength(Math.min(size, all.length - seen.length));
          if (page.nextCursor) expect(page.items).toHaveLength(size);
          seen.push(...page.items.map((r) => r.id));
          cursor = page.nextCursor ?? undefined;
          expect(seen.length).toBeLessThanOrEqual(all.length);
        } while (cursor);
        expect(seen).toEqual(all);
      }
    }
  }
}, 30000);

test("8dfe03fc44 34be3f3de1: each thread read publishes its stored watermark and one final badge for that reader", async () => {
  const { db, org, owner, agent, general, pubsub } = f;
  const heard: RealtimeEvent[] = [];
  pubsub.subscribe(userTopic(org.id, owner.id), (e) => heard.push(e));
  const actor = owner.id;
  const channelId = general.id;
  const orgId = org.id;
  const when = Date.now() - 4000;
  await db
    .update(schema.channelMembers)
    .set({ createdAt: new Date(when - 1000) })
    .where(eq(schema.channelMembers.channelId, channelId));
  for (const batch of [false, true])
    for (const upper of [false, true]) {
      const rootId = Bun.randomUUIDv7("hex", when);
      const id = (s: string) => (upper ? s.toUpperCase() : s);
      const at = new Date(when + 1000);
      const place = { channelId, orgId };
      await db.insert(schema.messages).values([
        { ...place, authorType: "person", authorUserId: actor, id: rootId, body: "start", createdAt: new Date(when) },
        {
          ...place,
          authorType: "agent",
          authorAgentId: agent.id,
          id: Bun.randomUUIDv7("hex", when + 10),
          body: "reply",
          threadId: rootId,
          createdAt: new Date(when + 10),
        },
      ]);
      const rows = ["agent_reply", "mention", "thread_reply", "reaction"].map((kind) => ({
        orgId,
        userId: actor,
        kind,
        groupKey: kind === "thread_reply" ? `thread:${rootId}` : `${kind}:${rootId}`,
        source: { channelId, threadId: rootId },
        updatedAt: new Date(when + 10),
      }));
      await db.insert(schema.notifications).values(rows);
      heard.length = 0;
      const mark = (t: Date) =>
        batch
          ? markChannelThreadsRead(f, actor, id(orgId), id(channelId), {
              ids: [id(rootId), id(rootId)],
              through: t.toISOString(),
            })
          : markThreadRead(f, actor, id(orgId), id(rootId), t);
      await mark(at);
      expect(heard.filter((e) => e.type === "notification.counts")).toEqual([
        { type: "notification.counts", waiting: 0, unread: 0 },
      ]);
      expect(heard.filter((e) => e.type === "notification.removed")).toHaveLength(1);
      expect(heard.filter((e) => e.type === "notification.upserted")).toHaveLength(3);
      expect(heard.at(-1)).toMatchObject({
        type: "thread.read",
        channelId,
        threadId: rootId,
        lastReadAt: at.toISOString(),
      });
      heard.length = 0;
      await mark(new Date(when + 500));
      if (batch) expect(heard).toEqual([]);
      else expect(heard).toEqual([{ type: "thread.read", channelId, threadId: rootId, lastReadAt: at.toISOString() }]);
    }
});

test("8dfe03fc44: thread reads match the two-step rule for each source, cutoff and previous state", async () => {
  const { db, general, org, owner } = f;
  const channelId = general.id;
  const at = new Date("2026-03-01T00:00:00Z");
  const earlier = new Date(+at - 1000);
  const later = new Date(+at + 1000);
  const root = crypto.randomUUID();
  const other = crypto.randomUUID();
  const rows = [];
  for (const kind of ["agent_reply", "thread_reply", "dm", "mention", "reaction", "issue_comment"])
    for (const source of [
      { channelId, threadId: root },
      { channelId, threadId: other },
      { channelId, threadId: root, issueId: other },
      { channelId: `${channelId}x`, threadId: root },
      { channelId },
      { threadId: root },
    ])
      for (const updatedAt of [earlier, at, later])
        for (const state of ["open", "seen", "closed"]) {
          const id = crypto.randomUUID();
          rows.push({
            id,
            orgId: org.id,
            userId: owner.id,
            kind,
            source,
            groupKey: `thread:${id}`,
            updatedAt,
            doneAt: state === "closed" ? earlier : null,
            readAt: state === "seen" ? earlier : null,
          });
        }
  for (const batch of [false, true]) {
    const threadIds = batch ? [root, ...rows.map((r) => r.id)] : [root];
    // Single marks also have a matching group. Its source alone would not select it.
    const group = rows.find((r) => r.kind === "thread_reply" && r.source.threadId === other && !r.doneAt && !r.readAt);
    if (!group) throw new Error("Missing group");
    group.groupKey = `thread:${root}`;
    await db.delete(schema.notifications);
    await db.insert(schema.notifications).values(rows);
    const place = { channelId, closeAnswers: true, ...(batch ? { threadIds } : { threadId: root }) };
    const mark = () => readConversationNotifications({ db }, org.id, owner.id, place, at);
    const changed = await mark();
    expect(await mark()).toBe(0);
    const byId = new Map((await db.select().from(schema.notifications)).map((r) => [r.id, r]));
    let count = 0;
    for (const row of rows) {
      const inChannel = !row.doneAt && row.source.channelId === channelId;
      const inThread = row.source.threadId === root;
      const closed = inChannel && inThread && row.kind === "agent_reply" && (!batch || row.updatedAt <= at);
      const matching =
        row.kind === "thread_reply"
          ? threadIds.some((id) => row.groupKey === `thread:${id}`)
          : inThread && ["dm", "mention", "reaction"].includes(row.kind);
      const read = inChannel && !row.readAt && row.updatedAt <= at && !row.source.issueId && matching;
      if (closed || read) count++;
      const got = byId.get(row.id);
      expect(got?.readAt).toEqual(read ? at : row.readAt);
      expect(got?.doneAt).toEqual(closed ? expect.any(Date) : row.doneAt);
    }
    expect(changed).toBe(count);
  }
}, 30000);

test("9b213c2f76: each recipient of a stalled mission gets the original translation key and arguments", async () => {
  const { org, owner, agent, general, db } = f;
  const peer = await addMember(db, org.id, "member", "bia");
  const expected = new Map<string, NotificationLatest["meta"]>();
  for (const title of ["Build", "Revisão 🚀", "テスト"])
    for (const reason of ["failure", "idle"]) {
      const [mission] = await db
        .insert(schema.missions)
        .values({
          orgId: org.id,
          threadRootId: crypto.randomUUID(),
          channelId: general.id,
          agentId: agent.id,
          ownerId: owner.id,
          title,
          goal: title,
          mainSessionId: crypto.randomUUID(),
        })
        .returning();
      if (!mission) throw Error("missing mission");
      await db
        .insert(schema.missionParticipants)
        .values({ orgId: org.id, missionId: mission.id, userId: peer.id, role: "comment" });
      const meta = {
        bodyCode: `mission_stuck_${reason}`,
        bodyParams: { title: reason === "idle" ? "" : title, count: String(expected.size + 1) },
      };
      expected.set(mission.id, meta);
      await notifyMissionEnded(f, mission, "mission_stopped", { type: "agent", id: agent.id }, "Paused", meta);
    }
  for (const user of [owner, peer]) {
    const page = await listNotifications(f, user.id, org.id);
    expect(new Map(page.items.map((row) => [row.source.missionId, row.latest.meta]))).toEqual(expected);
  }
});

test("ee1ee875ba: revoked readers cannot advance a warm DM or thread, clear a notice or publish a receipt", async () => {
  const { db, org, owner, pubsub } = f;
  const orgId = org.id;
  const { id: userId } = await addMember(db, orgId, "member");
  const { id: channelId } = await openDm(db, owner.id, orgId, { userId });
  const threadId = Bun.randomUUIDv7();
  await db
    .insert(schema.messages)
    .values({ id: threadId, orgId, channelId, authorType: "person", authorUserId: userId, body: "test" });
  const heard: RealtimeEvent[] = [];
  pubsub.subscribe(userTopic(orgId, userId), (e) => heard.push(e));
  const first = new Date(Date.now() + 1000),
    later = new Date(+first + 1000);
  const channel = (at: Date) => markChannelRead(db, userId, orgId, channelId, at, pubsub);
  const thread = (at: Date) => markThreadRead(f, userId, orgId, threadId, at);
  enableCaches();
  try {
    await requireChannelAccess(db, userId, orgId, channelId);
    await channel(first);
    expect((await countQueries(() => thread(first))).queries).toBe(1);
    const notes = await db
      .insert(schema.notifications)
      .values(
        [{ channelId }, { channelId, threadId }].map((source, i) => ({
          orgId,
          userId,
          kind: "mention",
          groupKey: String(i),
          source,
          updatedAt: first,
        })),
      )
      .returning();
    heard.length = 0;
    for (const [deny, restore] of [
      [
        sql`delete from channel_members where user_id=${userId} and channel_id=${channelId}`,
        sql`insert into channel_members (org_id,channel_id,user_id) values (${orgId},${channelId},${userId})`,
      ],
      [
        sql`update channels set archived_at=now() where id=${channelId}`,
        sql`update channels set archived_at=null where id=${channelId}`,
      ],
      [
        sql`update users set blocked_at=now() where id=${userId}`,
        sql`update users set blocked_at=null where id=${userId}`,
      ],
      [
        sql`update users set deletion_due_at=now() where id=${userId}`,
        sql`update users set deletion_due_at=null where id=${userId}`,
      ],
      [
        sql`update organizations set standing='suspended' where id=${orgId}`,
        sql`update organizations set standing='active' where id=${orgId}`,
      ],
      [sql`delete from organization_members where org_id=${orgId} and user_id=${userId}`, null],
    ] as const) {
      await db.execute(deny);
      await expect(thread(later)).rejects.toMatchObject({ name: expect.stringMatching(/Forbidden|NotFound|Paused/) });
      await expect(channel(later)).rejects.toBeInstanceOf(NotFoundError);
      expect(heard).toEqual([]);
      for (const table of [schema.channelReads, schema.threadReads])
        expect(await db.select({ at: table.lastReadAt }).from(table).where(eq(table.userId, userId))).toEqual([
          { at: first },
        ]);
      expect(await db.select().from(schema.notifications).where(eq(schema.notifications.userId, userId))).toEqual(
        expect.arrayContaining(notes),
      );
      if (restore) await db.execute(restore);
    }
  } finally {
    enableCaches(false);
  }
});

test("5566d98f5c: each device sees the original read and done times, and cannot displace another unread card", async () => {
  const { db, org, owner, pubsub } = f;
  const orgId = org.id,
    userId = owner.id;
  const heard: RealtimeEvent[] = [];
  pubsub.subscribe(userTopic(orgId, userId), (e) => heard.push(e));
  const n = schema.notifications;
  for (const first of [1, 2]) {
    const groupKey = `item:${first}`;
    const insert = async () => {
      const [row] = await db
        .insert(n)
        .values({
          orgId,
          userId,
          kind: "mention",
          groupKey,
          source: { channelId: f.general.id },
          latest: { text: "test" },
        })
        .returning();
      if (!row) throw Error("missing notice");
      return row.id;
    };
    const id = await insert();
    const clock = (device: number) => new Date(1790000000000 + device * 1000);
    for (const device of [first, 3 - first]) {
      const deps = { db, now: () => clock(device) };
      for (const action of [markNotificationRead, markNotificationDone]) {
        const { result, queries } = await countQueries(() => action(deps, userId, orgId.toUpperCase(), id, true));
        expect(queries).toBe(1);
        expect(result.readAt).toBe(clock(first).toISOString());
        if (action === markNotificationDone) expect(result.doneAt).toBe(clock(first).toISOString());
      }
    }
    const next = await insert();
    heard.length = 0;
    await markNotificationDone(f, userId, orgId, id, false);
    expect((await markNotificationRead(f, userId, orgId, id, false)).readAt).toBe(clock(first).toISOString());
    await snoozeNotification(f, userId, orgId, id, new Date(Date.now() + 60000));
    await snoozeNotification(f, userId, orgId, id, null);
    expect(heard.filter((e) => e.type !== "notification.counts").map((e) => e.type)).toEqual([
      "notification.upserted",
      "notification.upserted",
      "notification.removed",
      "notification.upserted",
    ]);
    const rows = await db.select().from(n).where(eq(n.groupKey, groupKey));
    expect(rows.filter((r) => !r.doneAt && !r.readAt).map((r) => r.id)).toEqual([next]);
  }
});

test("8dfe03fc44: only the listed threads actually advanced may consume notices, by reply group or source", async () => {
  const { db, org, owner, general, agent } = f;
  const orgId = org.id,
    channelId = general.id,
    userId = owner.id;
  const when = Date.now() - 4000;
  const at = new Date(when + 500);
  await db
    .update(schema.channelMembers)
    .set({ createdAt: new Date(when - 500) })
    .where(eq(schema.channelMembers.channelId, channelId));
  const roots = Array.from({ length: 6 }, () => Bun.randomUUIDv7("hex", when));
  const place = { channelId, orgId, body: "test" };
  for (const [i, id] of roots.entries()) {
    await db.insert(schema.messages).values([
      { ...place, id, createdAt: new Date(when), authorType: "person", authorUserId: userId },
      {
        ...place,
        id: Bun.randomUUIDv7("hex", when + 10),
        createdAt: new Date(when + 10),
        authorType: "agent",
        authorAgentId: agent.id,
        threadId: id,
      },
    ]);
    if (i % 3 === 1)
      await db.insert(schema.threadFollows).values({ channelId, orgId, rootMessageId: id, userId, following: false });
    if (i % 3 === 2)
      await db.insert(schema.threadReads).values({ channelId, orgId, rootMessageId: id, userId, lastReadAt: at });
  }
  const expected = new Map<string, string>();
  const notes = roots.flatMap((id, i) =>
    ["thread_reply", "agent_reply", "mention"].map((kind) => {
      const groupKey = kind === "thread_reply" ? `thread:${id}` : `${kind}:${id}`;
      const threadId = kind === "thread_reply" ? roots[(i + 1) % roots.length] : id;
      expected.set(groupKey, i % 3 ? "kept" : kind === "agent_reply" ? "removed" : "read");
      return { orgId, userId, kind, groupKey, source: { channelId, threadId }, updatedAt: at };
    }),
  );
  await db.insert(schema.notifications).values(notes);
  await markChannelThreadsRead(f, userId, orgId, channelId, {
    ids: [...roots, ...roots.map((id) => id.toUpperCase())],
    through: at.toISOString(),
  });
  const rows = await db.select().from(schema.notifications).where(eq(schema.notifications.userId, userId));
  expect(new Map(rows.map((r) => [r.groupKey, r.doneAt ? "removed" : r.readAt ? "read" : "kept"]))).toEqual(expected);
});

test("concurrent read or done requests agree on one stored timestamp across device clocks", async () => {
  const { db, org, owner } = f;
  for (const action of [markNotificationRead, markNotificationDone]) {
    const field = action === markNotificationRead ? "readAt" : "doneAt";
    for (const n of [2, 3, 4]) {
      const [row] = await db
        .insert(schema.notifications)
        .values({
          orgId: org.id,
          userId: owner.id,
          kind: "mention",
          groupKey: `${field}:${n}`,
        })
        .returning();
      if (!row) throw Error("missing notice");
      const times = Array.from({ length: n }, (_, i) => new Date(1790000000000 - i * 1000));
      const views = await Promise.all(
        times.map((now) => action({ db, now: () => now }, owner.id, org.id, row.id, true)),
      );
      const [saved] = await db.select().from(schema.notifications).where(eq(schema.notifications.id, row.id));
      const stamp = saved?.[field]?.toISOString();
      if (!stamp) throw Error("missing timestamp");
      expect(times.map((t) => t.toISOString())).toContain(stamp);
      expect(views.map((view) => view[field])).toEqual(times.map(() => stamp));
    }
  }
});
