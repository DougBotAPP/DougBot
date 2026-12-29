import { afterEach, expect, test } from "bun:test";
import { createFakePushSender } from "@dougbot/adapters";
import { and, countQueries, eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { deliverPush, enableCaches, notify, notifyMessage, stalePushNotifications, taskReadersAmong } from "../src";
import { addMember, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
afterEach(() => enableCaches(false));

test("task readers must be named candidates and current members, even with punctuation in an id", async () => {
  const f = await setup();
  const { db, owner, org } = f;
  const orgId = org.id;
  const ids = ["aa", "bb", "aa,bb", "{a}", 'q"b', "NULL", " a ", "v\\n", "gone"];
  await db.insert(schema.users).values(ids.map((id, i) => ({ id, name: id, email: `r${i}@example.org` })));
  await db
    .insert(schema.organizationMembers)
    .values(ids.slice(0, -1).map((userId) => ({ orgId, userId, role: "member" as const })));
  for (const restricted of [false, true]) {
    const [issue] = await db
      .insert(schema.issues)
      .values({
        orgId,
        number: restricted ? 2 : 1,
        title: "T",
        createdByType: "person",
        createdById: owner.id,
        restricted,
        audienceUserIds: ids.slice(2),
      })
      .returning();
    if (!issue) throw Error("missing task");
    for (const id of ids) {
      const wanted = id !== "gone" && (!restricted || ids.slice(2).includes(id));
      expect(await taskReadersAmong(db, issue.id, [id, id, ""])).toEqual(wanted ? [id] : []);
    }
  }
});

test("a private mention checks live channel membership, even after warming the server cache", async () => {
  const f = await setup();
  const { db, org, owner } = f;
  const orgId = org.id;
  const person = await addMember(db, orgId, "member", "bia");
  const [ch] = await db
    .insert(schema.channels)
    .values({ orgId, name: "mine", kind: "channel", visibility: "private", createdByUserId: owner.id })
    .returning();
  if (!ch) throw Error("missing channel");
  const channelId = ch.id;
  const send = async (mentionedUserIds: string[]) => {
    const [msg] = await db
      .insert(schema.messages)
      .values({ orgId, channelId, authorType: "person", authorUserId: owner.id, body: "Test", mentionedUserIds })
      .returning();
    if (!msg) throw Error("missing message");
    const { queries } = await countQueries(() => notifyMessage(f, orgId, msg.id));
    const rows = await db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.groupKey, `mention:${msg.id}`));
    return { queries, ids: rows.map((r) => r.userId) };
  };
  const members = schema.channelMembers;
  for (const cached of [false, true]) {
    enableCaches(cached);
    for (const joined of [true, false, true, false]) {
      if (joined) await db.insert(members).values({ orgId, channelId, userId: person.id });
      else await db.delete(members).where(and(eq(members.channelId, channelId), eq(members.userId, person.id)));
      expect((await send([person.id])).ids).toEqual(joined ? [person.id] : []);
    }
  }
  const trial = await send(Array.from({ length: 64 }, (_, i) => `outsider-${i}`));
  expect(trial.ids).toEqual([]);
  expect(trial.queries).toBeLessThanOrEqual(4);
  await db.insert(members).values({ orgId, channelId, userId: person.id });
  await db
    .update(schema.channels)
    .set({ deletedAt: new Date(), archivedAt: new Date() })
    .where(eq(schema.channels.id, channelId));
  expect((await send([person.id])).ids).toEqual([]);
});

// 89d5351474. Between deletion and purge the channel and all its memberships still exist.
test.each(["mention", "dm", "thread_reply", "agent_reply"] as const)(
  "a queued %s still needs a reader when it leaves the queue",
  async (kind) => {
    const f = await setup();
    const { db, org, owner } = f;
    const orgId = org.id;
    const person = await addMember(db, orgId, "member", "bia");
    const userId = person.id;
    const orgMembers = schema.organizationMembers;
    await db
      .update(orgMembers)
      .set({ noticePrefs: { threads: true } })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)));
    const [ch] = await db
      .insert(schema.channels)
      .values({
        orgId,
        name: "mine",
        kind: kind === "dm" ? "dm" : "channel",
        visibility: "private",
        createdByUserId: owner.id,
      })
      .returning();
    if (!ch) throw Error("missing channel");
    const channelId = ch.id;
    await db.insert(schema.pushDevices).values({ userId, token: "device", platform: "ios", locale: "en" });
    const members = schema.channelMembers;
    await db.insert(members).values({ orgId, channelId, userId });
    const [notice] = await notify(f, {
      orgId,
      groupKey: `${kind}:queued`,
      kind,
      userIds: [userId],
      source: { channelId },
    });
    if (!notice) throw Error("missing mention");
    for (const phase of ["active", "removed", "rejoined", "blocked", "deleting", "restored", "deleted"]) {
      if (phase === "removed")
        await db.delete(members).where(and(eq(members.channelId, channelId), eq(members.userId, userId)));
      if (phase === "rejoined") await db.insert(members).values({ orgId, channelId, userId });
      await db
        .update(schema.users)
        .set({
          blockedAt: phase === "blocked" ? new Date() : null,
          deletionDueAt: phase === "deleting" ? new Date() : null,
        })
        .where(eq(schema.users.id, userId));
      if (phase === "deleted")
        await db
          .update(schema.channels)
          .set({ deletedAt: new Date(), archivedAt: new Date() })
          .where(eq(schema.channels.id, channelId));
      const allowed = ["active", "rejoined", "restored"].includes(phase);
      const push = createFakePushSender();
      for (const held of [false, true])
        expect((await deliverPush({ db, push }, notice.id, { held })).sent).toBe(Number(allowed));
      expect(await stalePushNotifications(db, userId, [notice.id])).toEqual(allowed ? [] : [notice.id]);
    }
  },
);

test("ee4def9a29 89d5351474 an unattended pause follows the live channel, including after warming its public version", async () => {
  const f = await setup();
  const { db, org, agent, general } = f;
  const owner = await addMember(db, org.id, "member", "bia");
  await db.update(schema.agents).set({ ownerUserId: owner.id }).where(eq(schema.agents.id, agent.id));
  const actionCard = { kind: "stretch_paused", held: [], stretchId: crypto.randomUUID(), agentIds: [agent.id] };
  const send = async () => {
    const [m] = await db
      .insert(schema.messages)
      .values({
        orgId: org.id,
        channelId: general.id,
        authorType: "agent",
        authorAgentId: agent.id,
        body: "Paused",
        meta: { actionCard },
      })
      .returning();
    if (!m) throw Error("missing message");
    await notifyMessage(f, org.id, m.id);
    const rows = await db.delete(schema.notifications).returning({ user: schema.notifications.userId });
    return rows.map((r) => r.user);
  };
  for (const cached of [false, true]) {
    enableCaches(cached);
    for (const phase of ["public", "private", "joined", "deleted", "restored"]) {
      if (phase === "joined")
        await db.insert(schema.channelMembers).values({ orgId: org.id, channelId: general.id, userId: owner.id });
      if (phase === "restored")
        await db.delete(schema.channelMembers).where(eq(schema.channelMembers.userId, owner.id));
      await db
        .update(schema.channels)
        .set({
          visibility: phase === "public" || phase === "restored" ? "public" : "private",
          deletedAt: phase === "deleted" ? new Date() : null,
        })
        .where(eq(schema.channels.id, general.id));
      expect(await send(), phase).toEqual(["public", "joined", "restored"].includes(phase) ? [owner.id] : []);
    }
  }
});

test("a75eb41267 DM and mention recipients read preferences and access together, preserving actor and block exclusions", async () => {
  const f = await setup();
  const { db, org, owner, agent } = f;
  const reader = await addMember(db, org.id, "member", "reader");
  const admin = await addMember(db, org.id, "admin", "admin");
  for (const kind of ["dm", "channel"] as const) {
    const [ch] = await db
      .insert(schema.channels)
      .values({ orgId: org.id, name: kind, kind, visibility: "private" })
      .returning();
    if (!ch) throw Error("missing channel");
    const channelId = ch.id;
    await db
      .insert(schema.channelMembers)
      .values([owner.id, reader.id].map((userId) => ({ orgId: org.id, channelId, userId })));
    for (const blocked of [true, false]) {
      if (blocked)
        await db.insert(schema.userBlocks).values({ orgId: org.id, blockerUserId: reader.id, blockedUserId: owner.id });
      else await db.delete(schema.userBlocks);
      for (const unasked of [true, false]) {
        const [m] = await db
          .insert(schema.messages)
          .values({
            orgId: org.id,
            channelId,
            body: "Stored words",
            authorType: unasked ? "agent" : "person",
            authorUserId: unasked ? null : owner.id,
            authorAgentId: unasked ? agent.id : null,
            mentionedUserIds: kind === "channel" ? [reader.id, reader.id, admin.id, owner.id] : [],
            meta: unasked ? { forUserId: reader.id } : {},
          })
          .returning();
        if (!m) throw Error("missing message");
        const statements = await statementsDuring(() => notifyMessage(f, org.id, m.id));
        const rows = await db.delete(schema.notifications).returning();
        const expected = [
          ...(unasked ? [owner.id] : []),
          ...(kind === "channel" ? [admin.id] : []),
          ...(!blocked || unasked ? [reader.id] : []),
        ];
        expect(rows.map((r) => r.userId).sort()).toEqual(expected.sort());
        for (const row of rows) {
          expect(row.kind).toBe(kind === "dm" ? "dm" : "mention");
          expect(row.latest.text).toBe("Stored words");
          if (unasked && kind === "dm") expect(row.groupKey).toBe(`unasked:${channelId}:${m.id}`);
        }
        const readers = statements.filter((q) => q.includes('"channel_members"'));
        expect(readers).toHaveLength(1);
        expect(readers[0]).toContain("notice_prefs");
      }
    }
  }
});
