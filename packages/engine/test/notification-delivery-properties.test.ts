import { afterEach, expect, test } from "bun:test";
import { createFakePushSender, type RealtimeEvent, userTopic } from "@dougbot/adapters";
import { and, countQueries, eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  clearCompanyNotifications,
  clearIssueNotifications,
  createOrganization,
  deliverPush,
  dmReads,
  enableCaches,
  listNotifications,
  markChannelRead,
  markNotificationDone,
  markNotificationRead,
  NotFoundError,
  notificationCounts,
  notificationCountsByOrg,
  notify,
  openDm,
  remindNotifications,
  resolveNotifications,
  snoozeNotification,
  stalePushNotifications,
  waitingOnPerson,
  wakeSnoozedNotifications,
} from "../src";
import { addMember, type Fixture, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
afterEach(() => enableCaches(false));

const now = new Date("2026-01-02T03:04:05.000Z");
const watch = (f: Fixture, orgId: string, userId: string) => {
  const events: RealtimeEvent[] = [];
  f.pubsub.subscribe(userTopic(orgId, userId), (e) => events.push(e));
  return events;
};
const base = (orgId: string, userId: string, groupKey: string) => ({
  orgId,
  userId,
  groupKey,
  kind: "mention",
  updatedAt: now,
  createdAt: now,
});

// f3479fbe91, 13ebc04805. A stale reference must never grant access, even if the workspace has no approvals left.
test("empty approval tables, invalid references and foreign approvals never open an inbox row", async () => {
  const f = await setup();
  const { db, owner, org, general, agent } = f;
  const { organization: other } = await createOrganization(db, owner.id, { name: "Other" });
  const [approval] = await db
    .insert(schema.approvals)
    .values({
      orgId: org.id,
      agentId: agent.id,
      channelId: general.id,
      threadRootId: crypto.randomUUID(),
      toolUseId: "test",
      tool: "github_merge",
      scope: "github:pr.merge",
      params: {},
      actionHash: "hash",
      title: "Test",
      expiresAt: new Date(Date.now() + 3600000),
    })
    .returning();
  if (!approval) throw Error("missing approval");
  const events = watch(f, other.id, owner.id);
  const deps = { db, pubsub: f.pubsub, now: () => now };
  await db.insert(schema.notifications).values(
    [approval.id, crypto.randomUUID(), undefined].map((approvalId, i) => ({
      ...base(other.id, owner.id, `approval:${i}`),
      kind: "approval",
      source: { approvalId },
      waiting: true,
    })),
  );
  for (const on of [false, true]) {
    enableCaches(on);
    expect((await listNotifications(deps, owner.id, other.id)).items).toEqual([]);
    expect(await notificationCounts(deps, owner.id, other.id)).toEqual({ unread: 0, waiting: 0 });
  }
  await db.insert(schema.notifications).values(
    ["broken", "-".repeat(36), ""].map((approvalId, i) => ({
      ...base(other.id, owner.id, `broken:${i}`),
      kind: "approval",
      source: { approvalId },
      waiting: true,
      snoozedUntil: now,
    })),
  );
  const rows = await db.select().from(schema.notifications).where(eq(schema.notifications.orgId, other.id));
  for (const { id } of rows) {
    for (const mark of [markNotificationRead, markNotificationDone])
      await expect(mark(deps, owner.id, other.id, id, true)).rejects.toBeInstanceOf(NotFoundError);
    await expect(snoozeNotification(deps, owner.id, other.id, id, null)).rejects.toBeInstanceOf(NotFoundError);
  }
  expect(events).toEqual([]);
  enableCaches(false);
  expect(await wakeSnoozedNotifications(deps)).toBe(3);
  expect(events).toEqual([{ type: "notification.counts", unread: 0, waiting: 0 }]);
  expect((await listNotifications(deps, owner.id, other.id)).items).toEqual([]);
  expect((await notificationCountsByOrg(deps, owner.id)).find((o) => o.orgId === other.id)).toEqual({
    orgId: other.id,
    unread: 0,
    waiting: 0,
  });
});

// No version check based solely on a millisecond can protect two merges at that instant.
test("concurrent merges with identical timestamps preserve counts, distinct actors and per-kind totals", async () => {
  const f = await setup();
  const { db, org, owner } = f;
  const send = (i: number) =>
    notify(
      { db, now: () => now },
      {
        orgId: org.id,
        userIds: [owner.id],
        groupKey: "app",
        kind: "app_created",
        source: {},
        actor: { type: "agent", id: `a${i}` },
        latest: { created: { [`k${i}`]: 1 } },
      },
    );
  await send(0);
  for (let i = 1; i <= 5; i += 2) await Promise.all([send(i), send(i + 1)]);
  const [row] = await db.select().from(schema.notifications);
  expect(row?.count).toBe(7);
  expect(row?.actors.map((a) => a.id).sort()).toEqual(Array.from({ length: 7 }, (_, i) => `a${i}`));
  expect(row?.latest.created).toEqual(Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`k${i}`, 1])));
});

// 81088be436, a5daa3ade5. Actor, outsiders and blockers never participate. Device choices remain per recipient.
test("one delivery per eligible member, with independent preferences, push keys and retries", async () => {
  const f = await setup();
  const { db, org, owner, pubsub } = f;
  const ids = Array.from({ length: 48 }, (_, i) => `reader/:${i}`);
  await db.insert(schema.users).values(ids.map((id, i) => ({ id, name: id, email: `reader${i}@example.org` })));
  await db.insert(schema.organizationMembers).values(
    ids.map((userId, i) => ({
      orgId: org.id,
      userId,
      role: "member" as const,
      noticePrefs: { mentions: i % 2 === 0, threads: i % 2 === 0 },
    })),
  );
  await db
    .insert(schema.pushDevices)
    .values(
      ids
        .filter((_, i) => i % 3 !== 0)
        .map((userId) => ({ userId, token: userId, locale: "en", platform: "ios" as const })),
    );
  await db
    .insert(schema.userBlocks)
    .values(
      ids
        .filter((_, i) => i % 7 === 0)
        .map((blockerUserId) => ({ orgId: org.id, blockerUserId, blockedUserId: owner.id })),
    );
  const deps = { db, pubsub, now: () => now };
  const events = ids.map((id) => watch(f, org.id, id));
  const asked = [null, undefined, ...ids, ...ids, owner.id, "", f.agent.id];
  const send = (kind: "mention" | "thread_reply", silent = false) =>
    countQueries(() =>
      notify(deps, {
        orgId: org.id,
        kind,
        userIds: asked,
        actor: { type: "user", id: owner.id },
        source: { channelId: f.general.id },
        groupKey: kind,
        silent,
      }),
    );
  const queryCounts = [];
  for (const [kind, attempt] of [
    ["mention", 1],
    ["mention", 2],
    ["thread_reply", 1],
    ["thread_reply", 2],
  ] as const) {
    for (const heard of events) heard.length = 0;
    const { queries, result } = await send(kind);
    queryCounts.push(queries);
    const skipped = kind === "mention" && attempt === 2;
    expect(result).toHaveLength(skipped ? 0 : 41);
    for (const [i, heard] of events.entries()) {
      if (i % 7 === 0 || skipped) {
        expect(heard).toEqual([]);
        continue;
      }
      expect(heard).toMatchObject([
        { type: "notification.upserted", alert: i % 2 === 0, notification: { kind, count: attempt } },
        { type: "notification.counts", unread: kind === "mention" ? 1 : 2, waiting: 0 },
      ]);
    }
  }
  const rows = await db.select().from(schema.notifications);
  const jobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, "push.send"));
  const expected = rows
    .filter((r) => {
      const i = ids.indexOf(r.userId);
      return i % 2 === 0 && i % 3 !== 0;
    })
    .map((r) => `push.send:${r.id}`);
  expect(jobs.map((j) => j.dedupeKey).sort()).toEqual(expected.sort());
  expect(rows).toHaveLength(82);
  for (const heard of events) heard.length = 0;
  const cleared = await countQueries(() =>
    resolveNotifications(deps, org.id, { groupKey: ["mention", "thread_reply"] }),
  );
  expect(cleared.result).toBe(82);
  for (const [i, heard] of events.entries()) {
    if (i % 7 === 0) expect(heard).toEqual([]);
    else
      expect(heard).toMatchObject([
        { type: "notification.removed" },
        { type: "notification.removed" },
        { type: "notification.counts", unread: 0, waiting: 0 },
      ]);
  }
  expect(cleared.queries).toBeLessThanOrEqual(3);
  expect(Math.max(...queryCounts)).toBeLessThanOrEqual(9);
});

// 07f99668df, c61d03ad57. Counts are keyed by both the workspace and the person, even with no rows left.
test("bulk removals leave exactly the badge visible to each person, including named approvals and muted kinds", async () => {
  const f = await setup();
  const { db, owner, org, general, agent, pubsub } = f;
  const member = await addMember(db, org.id, "member", "bia");
  const { organization: other } = await createOrganization(db, owner.id, { name: "Other" });
  const [approval] = await db
    .insert(schema.approvals)
    .values({
      orgId: org.id,
      agentId: agent.id,
      channelId: general.id,
      threadRootId: crypto.randomUUID(),
      toolUseId: "test",
      tool: "github_merge",
      scope: "github:pr.merge",
      params: {},
      actionHash: "hash",
      title: "Test",
      expiresAt: new Date(Date.now() + 3600000),
      approvers: { userIds: [member.id], required: true, requesterDecides: false, requestedBy: null, label: "Bia" },
    })
    .returning();
  if (!approval) throw Error("missing approval");
  const deps = { db, pubsub, now: () => now };
  const cases = [
    [org.id, owner.id],
    [org.id, member.id],
    [other.id, owner.id],
  ] as const;
  const events = cases.map(([orgId, userId]) => watch(f, orgId, userId));
  for (const [orgId, userId] of cases) {
    const make = (key: string) => base(orgId, userId, key);
    await db.insert(schema.notifications).values([
      { ...make("approval"), kind: "approval", waiting: true, source: { approvalId: approval.id } },
      { ...make("waiting"), waiting: true, readAt: now },
      { ...make("wa"), kind: "whatsapp_message" },
      { ...make("hidden"), kind: "connector_tool_changed" },
      { ...make("done"), doneAt: now },
      { ...make("snooze"), snoozedUntil: new Date(+now + 1) },
      { ...make("company"), source: { companyRequestId: "request" } },
      { ...make("task"), source: { issueId: "task" } },
    ]);
  }
  for (const phase of ["company", "task"]) {
    for (const heard of events) heard.length = 0;
    const trial = await countQueries(() =>
      phase === "company"
        ? clearCompanyNotifications(deps, ["request"])
        : clearIssueNotifications(deps, org.id, ["task"]),
    );
    for (const [i, [orgId, userId]] of cases.entries()) {
      const actual = events[i];
      if (phase === "task" && orgId === other.id) {
        expect(actual).toEqual([]);
        continue;
      }
      const expected = {
        unread: Number(phase === "company") + Number(userId === member.id),
        waiting: 1 + Number(userId === member.id),
      };
      expect(actual).toMatchObject([{ type: "notification.removed" }, { type: "notification.counts", ...expected }]);
      expect(await notificationCounts(deps, userId, orgId)).toEqual(expected);
      expect((await notificationCountsByOrg(deps, userId)).find((o) => o.orgId === orgId)).toEqual({
        orgId,
        ...expected,
      });
    }
    expect(trial.queries).toBeLessThanOrEqual(2);
  }
  expect(
    await db
      .select()
      .from(schema.notifications)
      .where(and(eq(schema.notifications.orgId, other.id), eq(schema.notifications.groupKey, "task"))),
  ).toHaveLength(1);
});

// 692dd0b77d. Delayed reads never move a DM backwards or erase a different reader's receipt.
test("read receipts follow the maximum per person in either cache mode and under concurrent reads", async () => {
  const f = await setup();
  const { db, org, owner, pubsub } = f;
  const person = await addMember(db, org.id, "member", "bia");
  const dm = await openDm(db, owner.id, org.id, { userId: person.id });
  const read = (id: string, t: number) => markChannelRead(db, id, org.id, dm.id, new Date(+now + t), pubsub);
  const receipts = (id: string) => dmReads(db, id, org.id, dm.id);
  const heard = watch(f, org.id, person.id);
  for (const [offset, cached] of [
    [0, false],
    [10, true],
    [20, false],
  ] as const) {
    enableCaches(cached);
    await receipts(person.id);
    await Promise.all([read(person.id, offset + 4), read(owner.id, offset + 3)]);
    expect(await receipts(owner.id)).toEqual([
      { userId: person.id, lastReadAt: new Date(+now + offset + 4).toISOString() },
    ]);
    expect(await receipts(person.id)).toEqual([
      { userId: owner.id, lastReadAt: new Date(+now + offset + 3).toISOString() },
    ]);
    for (const delta of [2, 1, 4, 0, 5]) {
      const { queries } = await countQueries(() => read(person.id, offset + delta));
      expect(queries).toBe(1);
      const expected = new Date(+now + offset + Math.max(4, delta)).toISOString();
      expect(await receipts(owner.id)).toEqual([{ userId: person.id, lastReadAt: expected }]);
      expect(heard.at(-1)).toMatchObject({ type: "channel.read", lastReadAt: expected });
    }
  }
});

test("a cached channel membership cannot authorize a read after its row is gone", async () => {
  const f = await setup();
  const { db, org, owner, pubsub } = f;
  const person = await addMember(db, org.id, "member", "bia");
  const dm = await openDm(db, owner.id, org.id, { userId: person.id });
  enableCaches();
  await dmReads(db, person.id, org.id, dm.id);
  const heard = watch(f, org.id, person.id);
  await db
    .delete(schema.channelMembers)
    .where(and(eq(schema.channelMembers.channelId, dm.id), eq(schema.channelMembers.userId, person.id)));
  await db.insert(schema.notifications).values({ ...base(org.id, person.id, "mention"), source: { channelId: dm.id } });
  await expect(markChannelRead(db, person.id, org.id, dm.id, now, pubsub)).rejects.toBeInstanceOf(NotFoundError);
  expect(heard).toEqual([]);
  expect((await db.select().from(schema.notifications))[0]?.readAt).toBeNull();
});

// 4a036b7680, 13ebc04805, 07f99668df. A reminder rechecks current recipients at delivery, including a manual wake.
test("scheduled and immediate reminders only ring current members still entitled to the request", async () => {
  const f = await setup();
  const { db, org, owner, pubsub } = f;
  const prior = await addMember(db, org.id, "member", "prior");
  const valid = await addMember(db, org.id, "member", "valid");
  const deps = { db, pubsub, now: () => now };
  const users = [owner.id, prior.id, valid.id];
  const events = users.map((id) => watch(f, org.id, id));
  await db
    .insert(schema.pushDevices)
    .values(users.map((userId) => ({ userId, token: userId, locale: "en", platform: "ios" as const })));
  await db
    .delete(schema.organizationMembers)
    .where(and(eq(schema.organizationMembers.userId, prior.id), eq(schema.organizationMembers.orgId, org.id)));
  for (const wake of [false, true]) {
    const groupKey = wake ? "wake" : "remind";
    for (const heard of events) heard.length = 0;
    const rows = await db
      .insert(schema.notifications)
      .values(
        users.map((id, i) => ({
          ...base(org.id, id, groupKey),
          kind: i === 0 ? "approval" : "agent_question",
          waiting: true,
          source: i === 0 ? { approvalId: crypto.randomUUID() } : {},
          snoozedUntil: wake ? now : null,
          latest: { still: 13 },
        })),
      )
      .returning();
    if (wake) expect(await wakeSnoozedNotifications(deps)).toBe(3);
    else await remindNotifications(deps, org.id, groupKey, { reminder: true }, "key", users);
    const id = rows.find((r) => r.userId === valid.id)?.id;
    if (!id) throw Error("missing reminder");
    expect(
      events.map((list) =>
        list.filter((e) => e.type === "notification.upserted").map((e) => (e.notification as { id: string }).id),
      ),
    ).toEqual([[], [], [id]]);
    const jobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, "push.send"));
    expect(jobs.filter((j) => rows.some((r) => r.id === j.payload.notificationId)).map((j) => j.dedupeKey)).toEqual([
      `push.send:${id}:${wake ? `woke:${now.getTime()}` : "key"}`,
    ]);
  }
});

test("inbox paging rejects malformed cursor ids before reaching a database cast", async () => {
  const f = await setup();
  const { db, org, owner } = f;
  for (const id of ["-".repeat(36), "b".repeat(36), crypto.randomUUID().replace("-", "f")]) {
    const cursor = Buffer.from(JSON.stringify([1, now.toISOString(), id])).toString("base64url");
    await expect(listNotifications({ db }, owner.id, org.id, { cursor })).rejects.toMatchObject({
      code: "notifications.bad_cursor",
    });
  }
});

// 2dbfcde61c. The same instant can hold several messages but only the first one rings.
test("a WhatsApp burst rings once per interval, even when two messages have the same timestamp", async () => {
  const f = await setup();
  const { db, pubsub, org, owner } = f;
  const heard = watch(f, org.id, owner.id);
  await db.insert(schema.pushDevices).values({ userId: owner.id, token: owner.id, locale: "en", platform: "ios" });
  const ticks = [0, 0, 1, 59999, 60000, 60000, 60001, 119999, 120000, 120000];
  let previous = -Infinity;
  for (const [i, t] of ticks.entries()) {
    heard.length = 0;
    const rings = t - previous >= 60000;
    if (rings) previous = t;
    await notify(
      { db, pubsub, now: () => new Date(+now + t) },
      {
        orgId: org.id,
        userIds: [owner.id],
        kind: "whatsapp_message",
        source: {},
        groupKey: "burst",
        latest: { text: String(i) },
      },
    );
    expect(heard).toMatchObject([
      {
        type: "notification.upserted",
        alert: rings,
        notification: { count: i + 1, latest: { rangAt: new Date(+now + previous).toISOString(), text: String(i) } },
      },
      { type: "notification.counts", unread: 0, waiting: 0 },
    ]);
  }
  expect(await db.select().from(schema.outbox).where(eq(schema.outbox.kind, "push.send"))).toHaveLength(3);
});

// A membership or preference may change on a different server between two deliveries.
test("warm single-recipient delivery follows membership and preferences through removal and rejoining", async () => {
  const f = await setup();
  const { db, org, pubsub } = f;
  const person = await addMember(db, org.id, "member", "reader");
  const userId = person.id;
  const orgId = org.id;
  const members = schema.organizationMembers;
  const target = and(eq(members.orgId, orgId), eq(members.userId, userId));
  const heard = watch(f, orgId, userId);
  enableCaches();
  for (const [i, on] of [true, false, null, true, null, false].entries()) {
    if (on === null) await db.delete(members).where(target);
    else
      await db
        .insert(members)
        .values({ orgId, userId, role: "member", noticePrefs: { mentions: on } })
        .onConflictDoUpdate({ target: [members.orgId, members.userId], set: { noticePrefs: { mentions: on } } });
    heard.length = 0;
    const views = await notify(
      { db, pubsub, now: () => now },
      {
        orgId,
        userIds: [userId],
        kind: "mention",
        groupKey: String(i),
        source: {},
      },
    );
    expect(views).toHaveLength(Number(on !== null));
    if (on === null) expect(heard).toEqual([]);
    else expect(heard[0]).toMatchObject({ type: "notification.upserted", alert: on });
  }
});

test("delivery and wake cross the insert batch boundary with exactly one row per member", async () => {
  const f = await setup();
  const { db, org } = f;
  const orgId = org.id;
  const ids = Array.from({ length: 1001 }, (_, i) => `reader,"{\\}":${i}`);
  await db.insert(schema.users).values(ids.map((id, i) => ({ id, name: id, email: `r${i}@example.org` })));
  await db.insert(schema.organizationMembers).values(ids.map((userId) => ({ userId, orgId, role: "member" as const })));
  const devices = ids.filter((_, i) => i % 100 === 0);
  await db
    .insert(schema.pushDevices)
    .values(devices.map((userId) => ({ userId, token: userId, locale: "en", platform: "ios" as const })));
  const deps = { db, now: () => now };
  const send = () =>
    notify(deps, { orgId, kind: "mention", userIds: [...ids, ...ids, "missing"], groupKey: "large", source: {} });
  const statements = await statementsDuring(async () => {
    expect(await send()).toHaveLength(ids.length);
  });
  // The full batch and its one-person tail bind the same shared payload.
  const writes = statements.filter((q) => q.startsWith('insert into "notifications"'));
  expect(writes).toHaveLength(2);
  expect(writes[0]).toBe(writes[1]);
  expect(await send()).toEqual([]);
  const rows = await db.update(schema.notifications).set({ snoozedUntil: now }).returning();
  expect(rows.map((r) => r.userId).sort()).toEqual([...ids].sort());
  expect(await wakeSnoozedNotifications(deps)).toBe(ids.length);
  const jobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, "push.send"));
  expect(jobs.map((j) => j.dedupeKey).sort()).toEqual(
    rows
      .filter((r) => devices.includes(r.userId))
      .flatMap((r) => [`push.send:${r.id}`, `push.send:${r.id}:woke:${now.getTime()}`])
      .sort(),
  );
}, 30000);

// A queued job may outlive either the recipient's membership or a personal approval assignment.
test("an outstanding push follows current membership and authorization, even after a hold", async () => {
  const f = await setup();
  const { db, org, owner, agent, general } = f;
  const person = await addMember(db, org.id, "member", "bia");
  const userId = person.id;
  const orgId = org.id;
  await db.insert(schema.pushDevices).values({ userId, token: "device", platform: "ios", locale: "en" });
  const named = (id: string) => ({
    userIds: [id],
    required: true,
    requesterDecides: false,
    requestedBy: null,
    label: "Approver",
  });
  const [approval] = await db
    .insert(schema.approvals)
    .values({
      orgId,
      agentId: agent.id,
      channelId: general.id,
      threadRootId: crypto.randomUUID(),
      toolUseId: "test",
      tool: "github_merge",
      scope: "github:pr.merge",
      params: {},
      actionHash: "hash",
      title: "Test",
      expiresAt: new Date(Date.now() + 3600000),
      approvers: named(userId),
    })
    .returning();
  if (!approval) throw Error("missing approval");
  const rows = await db
    .insert(schema.notifications)
    .values([
      base(orgId, userId, "mention"),
      { ...base(orgId, userId, "approval"), kind: "approval", waiting: true, source: { approvalId: approval.id } },
    ])
    .returning();
  const ids = rows.map((r) => r.id);
  for (const phase of ["active", "reassigned", "departed"]) {
    if (phase === "reassigned")
      await db
        .update(schema.approvals)
        .set({ approvers: named(owner.id) })
        .where(eq(schema.approvals.id, approval.id));
    if (phase === "departed")
      await db
        .delete(schema.organizationMembers)
        .where(and(eq(schema.organizationMembers.orgId, orgId), eq(schema.organizationMembers.userId, userId)));
    const stale = rows
      .filter((r) => phase === "departed" || (phase === "reassigned" && r.kind === "approval"))
      .map((r) => r.id);
    for (const held of [true, false]) {
      const push = createFakePushSender();
      for (const id of ids)
        expect((await deliverPush({ db, push }, id, { held })).sent).toBe(Number(!stale.includes(id)));
      expect(push.sent).toHaveLength(ids.length - stale.length);
    }
    expect(await stalePushNotifications(db, userId, ids)).toEqual(stale);
  }
});

test("all concurrent writers contribute once even when more than four read the same version", async () => {
  const f = await setup();
  const { db, org, owner } = f;
  for (const n of [6, 12, 24]) {
    const groupKey = `burst:${n}`;
    const send = (i: number) =>
      notify(
        { db, now: () => now },
        {
          orgId: org.id,
          kind: "app_created",
          groupKey,
          userIds: [owner.id],
          source: {},
          actor: { type: "agent", id: `agent-${i}` },
          latest: { created: { [`kind-${i % 3}`]: 1 } },
        },
      );
    const results = await Promise.all(Array.from({ length: n }, (_, i) => send(i)));
    expect(
      results
        .flat()
        .map((r) => r.count)
        .sort((a, b) => a - b),
    ).toEqual(Array.from({ length: n }, (_, i) => i + 1));
    const rows = await db.select().from(schema.notifications).where(eq(schema.notifications.groupKey, groupKey));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.count).toBe(n);
    expect(rows[0]?.latest.created).toEqual({ "kind-0": n / 3, "kind-1": n / 3, "kind-2": n / 3 });
    expect(new Set(rows[0]?.actors.map((a) => a.id)).size).toBe(Math.min(n, 10));
  }
}, 30000);

// 2100f1ebf1. An empty prompt query can be cached before the first group arrives.
test("batched questions invalidate a cached empty waiting list for every recipient", async () => {
  const f = await setup();
  const { db, org, owner, agent, general } = f;
  const second = await addMember(db, org.id, "member", "waiting");
  const readers = [owner.id, second.id];
  const pending = (id: string) => waitingOnPerson(db, org.id, id, "other", general.id);
  enableCaches();
  for (const id of readers) expect(await pending(id)).toEqual([]);
  for (const [i, ids] of [[owner.id, owner.id], readers, [second.id], [...readers].reverse()].entries()) {
    const input = {
      orgId: org.id,
      kind: "agent_question" as const,
      actor: { type: "agent" as const, id: agent.id },
      userIds: ids,
      source: {},
      groupKey: `ask-${i}`,
      latest: { text: `question-${i}` },
      waiting: true,
    };
    const count = async (id: string) => (await pending(id)).length;
    const before = await Promise.all(readers.map(count));
    await notify({ db }, input);
    await notify({ db }, input);
    expect(await Promise.all(readers.map(count))).toEqual(
      readers.map((id, k) => (before[k] ?? 0) + Number(ids.includes(id))),
    );
  }
});

test("a75eb41267 8dfe03fc44 only the exact unsolicited message prefix resolves a DM regardless of its source", async () => {
  const f = await setup();
  const { db, org, owner, general, pubsub } = f;
  const prefix = `unasked:${general.id}`;
  const keys = [prefix, prefix + ":", prefix + ":one", prefix + "::%_", "x" + prefix + ":one", prefix + "0:one"];
  const rows = keys.flatMap((key) =>
    [false, true].map((read) => ({
      ...base(org.id, owner.id, key),
      id: crypto.randomUUID(),
      kind: "dm",
      source: { channelId: crypto.randomUUID() },
      readAt: read ? now : null,
    })),
  );
  await db.insert(schema.notifications).values(rows);
  const heard = watch(f, org.id, owner.id);
  const expected = rows
    .filter((r) => r.groupKey.startsWith(prefix + ":"))
    .map((r) => r.id)
    .sort();
  for (const id of [general.id.toUpperCase(), general.id]) {
    await markChannelRead(db, owner.id, org.id, id, now, pubsub);
    const actual = await db.select().from(schema.notifications);
    expect(
      actual
        .filter((r) => r.doneAt)
        .map((r) => r.id)
        .sort(),
    ).toEqual(expected);
    expect(
      heard
        .filter((e) => e.type === "notification.removed")
        .map((e) => e.id)
        .sort(),
    ).toEqual(expected);
  }
});

test("8dfe03fc44 07f99668df badge totals and read effects match the full inbox across read history", async () => {
  const f = await setup();
  const { db, org, owner, general, pubsub } = f;
  const at = new Date();
  const deps = { db, pubsub };
  const heard = watch(f, org.id, owner.id);
  const n = schema.notifications;
  const past = new Date(+at - 1);
  const rows = ["mention", "dm", "agent_reply", "approval", "whatsapp_message", "agent_question"].flatMap((kind) =>
    Array.from({ length: 32 }, (_, i) => ({
      orgId: org.id,
      userId: owner.id,
      updatedAt: at,
      id: crypto.randomUUID(),
      kind,
      groupKey: kind === "agent_question" ? `unasked:${general.id}:${i}` : kind + i,
      source: i & 16 ? {} : { channelId: general.id },
      waiting: !!(i & 1),
      readAt: i & 2 ? past : null,
      doneAt: i & 4 ? past : null,
      snoozedUntil: i & 8 ? new Date(+at + 60000) : null,
    })),
  );
  for (const cached of [false, true]) {
    enableCaches(cached);
    await db.delete(n);
    await db.insert(n).values(rows);
    const checkBadge = async () => {
      const {
        counts: { unread, waiting },
      } = await listNotifications(deps, owner.id, org.id);
      for (const workspace of [org.id, org.id.toUpperCase()]) {
        expect(await notificationCounts(deps, owner.id, workspace)).toEqual({ unread, waiting });
      }
      expect(await notificationCountsByOrg(deps, owner.id)).toEqual([{ orgId: org.id, unread, waiting }]);
      return { unread, waiting };
    };
    await checkBadge();
    heard.length = 0;
    await markChannelRead(db, owner.id, org.id, general.id, at, pubsub);
    expect(heard.at(-1)).toEqual({ type: "notification.counts", ...(await checkBadge()) });
    const actual = new Map((await db.select().from(n)).map((r) => [r.id, r]));
    for (const row of rows) {
      const here = "channelId" in row.source;
      const closed = row.kind === "agent_question" || (here && row.kind === "agent_reply");
      const read = here && (row.kind === "mention" || row.kind === "dm") && !row.doneAt;
      const stored = actual.get(row.id);
      expect(stored?.readAt).toEqual(row.readAt ?? (read ? at : null));
      expect(!!stored?.doneAt).toBe(!!row.doneAt || closed);
    }
  }
});
