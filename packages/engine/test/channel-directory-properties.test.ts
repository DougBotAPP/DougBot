import { afterEach, expect, test } from "bun:test";
import { channelTopic } from "@dougbot/adapters";
import { countQueries, type Database, eq, schema } from "@dougbot/db";
import { enableCaches } from "../src/cache";
import {
  getChannelCached,
  getChannelMembersCached,
  getChannelOverridesCached,
  getOrgChannelOverridesCached,
} from "../src/channel-cache";
import { channelPoliciesOf } from "../src/channel-policies";
import { createChannel, joinChannel, listChannels, removeChannelMember, requireChannelAccess } from "../src/channels";
import { getOrgCached } from "../src/context";
import { markChannelRead, openDm } from "../src/dms";
import { ForbiddenError } from "../src/errors";
import { activityAudience, activityViewers } from "../src/follows";
import { createIssue, openTaskConversation } from "../src/issues";
import { postPersonMessage } from "../src/messages";
import { setThreadFollow } from "../src/threads";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  enableCaches(false);
  await f?.close();
});

for (const warm of [false, true]) {
  test(`uncommitted channel, member and permission rows stay in their transaction (warm=${warm})`, async () => {
    f = await setup();
    const { db, owner, org } = f;
    const person = await addMember(db, org.id, "member");
    const room = await createChannel(db, owner.id, org.id, { name: "before", visibility: "private" });
    const target = { orgId: org.id, channelId: room.id, userId: person.id };
    const seen = async (cx: Database) => {
      const roomRow = await getChannelCached(cx, org.id, room.id);
      const members = await getChannelMembersCached(cx, org.id, room.id);
      const local = await getChannelOverridesCached(cx, org.id, room.id);
      const all = await getOrgChannelOverridesCached(cx, org.id);
      return [
        roomRow?.name,
        members.some((m) => m.userId === person.id),
        local.length,
        all.get(room.id)?.length ?? 0,
        (await channelPoliciesOf(cx, org.id, room.id))?.isolated,
        (await getOrgCached(cx, org.id))?.name,
      ];
    };
    enableCaches();
    const original = ["before", false, 0, 0, false, org.name];
    if (warm) expect(await seen(db)).toEqual(original);
    const rollback = new Error("rollback");
    await expect(
      db.transaction(async (tx) => {
        await tx.update(schema.organizations).set({ name: "temporary" }).where(eq(schema.organizations.id, org.id));
        await tx.update(schema.channels).set({ name: "after", isolated: true }).where(eq(schema.channels.id, room.id));
        await tx.insert(schema.channelMembers).values(target);
        await tx.insert(schema.channelPermissionOverrides).values({ ...target, allow: ["manage_channels"] });
        expect(await seen(tx)).toEqual(["after", true, 1, 1, true, "temporary"]);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    await expect(requireChannelAccess(db, person.id, org.id, room.id)).rejects.toBeInstanceOf(ForbiddenError);
    expect(await seen(db)).toEqual(original);
    expect((await countQueries(() => seen(db))).queries).toBe(0);
  });
}

test("f6bdcbf3d9 joins and departures refresh the activity audience and access together", async () => {
  f = await setup();
  const { db, owner, org, pubsub } = f;
  const room = await createChannel(db, owner.id, org.id, { name: "joins" });
  const people = await Promise.all(["Ada", "Ben", "Cam"].map((name) => addMember(db, org.id, "member", name)));
  const events: string[] = [];
  const stop = pubsub.subscribe(channelTopic(room.id), (e) => events.push(e.type));
  const members = new Set([owner.id]);
  enableCaches();
  try {
    for (const i of [0, 2, 1, 2, 0, 2, 1, 2]) {
      const person = people[i];
      if (!person) throw new Error("Missing participant");
      const joined = !members.delete(person.id);
      if (joined) {
        await joinChannel(db, person.id, org.id, room.id, { pubsub });
        members.add(person.id);
      } else await removeChannelMember(db, person.id, org.id, room.id, { userId: person.id }, { pubsub });
      expect(events.pop()).toBe(joined ? "channel.member_added" : "channel.member_removed");
      for (const id of [room.id.toUpperCase(), room.id]) {
        const audience = await activityAudience(db, id, null, [], org.id);
        expect(audience.userIds).toEqual(members);
        const viewers = await activityViewers(db, id, null, [], org.id);
        audience.userIds.clear();
        audience.userIds.add(person.id);
        for (const p of people) {
          expect(viewers.includes(p.id)).toBe(members.has(p.id));
          const read = requireChannelAccess(db, p.id, org.id, id);
          if (members.has(p.id)) expect((await read).channel.id).toBe(room.id);
          else await expect(read).rejects.toBeInstanceOf(ForbiddenError);
        }
      }
    }
  } finally {
    stop();
  }
});

test("2a3d8cabd0 thread mentions reach even a muted member, never an outsider", async () => {
  f = await setup();
  const { db, owner, org, general, pubsub } = f;
  const peer = await addMember(db, org.id, "member", "peer");
  const other = await addMember(db, org.id, "member", "other");
  await joinChannel(db, peer.id, org.id, general.id);
  const root = await postPersonMessage({ db, pubsub }, owner.id, org.id, general.id, { body: "Root" });
  for (const cached of [false, true]) {
    enableCaches(cached);
    for (const follows of [true, false]) {
      await setThreadFollow({ db, pubsub }, peer.id, org.id, root.id, follows);
      for (const names of [[], [other.id], [peer.id, other.id, peer.id]]) {
        for (const thread of [null, root.id]) {
          const { userIds } = await activityAudience(db, general.id, thread, names, org.id);
          const viewers = await activityViewers(db, general.id, thread, names, org.id);
          for (const id of [owner.id, peer.id, other.id]) expect(viewers.includes(id)).toBe(userIds.has(id));
          expect(userIds.has(peer.id)).toBe(!thread || follows || names.includes(peer.id));
          expect(userIds.has(other.id)).toBe(false);
          expect(userIds.has(owner.id)).toBe(true);
        }
      }
    }
  }
});

test("9a7ddd9d17 joining as an administrator is confined to ordinary channels", async () => {
  f = await setup();
  const { db, org, owner, pubsub } = f;
  const author = { type: "person" as const, userId: owner.id };
  const peer = await addMember(db, org.id, "member", "peer");
  const task = await createIssue({ db, pubsub }, author, org.id, { title: "Readers" });
  const taskRoom = await openTaskConversation(db, author, org.id, task.id);
  const dm = await openDm(db, owner.id, org.id, { userId: peer.id });
  const room = await createChannel(db, owner.id, org.id, { name: "ordinary", visibility: "private" });
  for (const cached of [false, true]) {
    const admin = await addMember(db, org.id, "admin", cached ? "warm" : "cold");
    enableCaches(cached);
    for (const id of [room.id, taskRoom.channelId, dm.id]) {
      const hears = async () => (await activityViewers(db, id, null, [], org.id)).includes(admin.id);
      expect(await hears()).toBe(false);
      if (id === dm.id)
        await expect(requireChannelAccess(db, admin.id, org.id, id)).rejects.toBeInstanceOf(ForbiddenError);
      else expect((await requireChannelAccess(db, admin.id, org.id, id)).channel.id).toBe(id);
      const join = joinChannel(db, admin.id, org.id, id);
      if (id === room.id) await join;
      else await expect(join).rejects.toBeInstanceOf(ForbiddenError);
      expect(await hears()).toBe(id === room.id);
    }
  }
});

// 332ccaa197, d33dc09408. Exercise both clocks directly, including posts tied with the join.
test("unread counts follow the join until a read, with UUIDv7 breaking millisecond ties", async () => {
  f = await setup();
  const { db, org, owner, general } = f;
  const peer = await addMember(db, org.id, "member");
  const joined = 1762000000000;
  const target = { orgId: org.id, channelId: general.id };
  await db.insert(schema.channelMembers).values({ ...target, userId: peer.id, createdAt: new Date(joined) });
  const posts = [];
  for (const posted of [-2, -1, 0, 1, 2]) {
    for (const lead of [0, 1, 500]) {
      const row = {
        ...target,
        id: Bun.randomUUIDv7("hex", joined + posted),
        createdAt: new Date(joined + posted - lead),
        authorType: "person" as const,
        authorUserId: owner.id,
        body: "news",
        mentionedUserIds: [peer.id],
      };
      posts.push({ posted, row });
    }
  }
  await db.insert(schema.messages).values(posts.map((p) => p.row).reverse());
  for (const warm of [false, true]) {
    enableCaches(warm);
    await db.delete(schema.channelReads).where(eq(schema.channelReads.channelId, general.id));
    let cutoff = 0;
    for (const read of [null, 0, 1, 0, 2, 3]) {
      if (read !== null) {
        await markChannelRead(db, peer.id, org.id, general.id, new Date(joined + read));
        cutoff = Math.max(cutoff, read);
      }
      const expected = posts.filter((p) => p.posted >= cutoff).length;
      const room = (await listChannels(db, peer.id, org.id)).find((c) => c.id === general.id);
      expect(room).toMatchObject({ unreadCount: expected, mentionCount: expected });
    }
  }
});
