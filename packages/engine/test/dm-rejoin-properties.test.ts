import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, inArray, schema } from "@dougbot/db";
import { createOrganization, enableCaches, openDm, peopleDmKey, restoreDms } from "../src";
import { getChannelDirectory } from "../src/channel-cache";
import { addMember, addUser, type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  enableCaches(false);
  await f?.close();
  f = undefined;
});

test("c10f2412b3 89d5351474: rejoin restores exactly the eligible pairs, once, in the joining workspace", async () => {
  f = await setup();
  const { db, owner, org, agent } = f;
  const other = (await createOrganization(db, owner.id, { name: "Elsewhere" })).organization;
  const peer = await addMember(db, org.id, "member", "friend");
  const away = await addUser(db, "away");
  const blocked = await addMember(db, org.id, "member", "blocked");
  const closing = await addMember(db, org.id, "member", "closing");
  await db.update(schema.users).set({ blockedAt: new Date() }).where(eq(schema.users.id, blocked.id));
  await db.update(schema.users).set({ deletionDueAt: new Date() }).where(eq(schema.users.id, closing.id));
  const prefix = `${owner.id}2`;
  await db.insert(schema.users).values({ id: prefix, email: "longer@example.com", name: "longer" });
  await db.insert(schema.organizationMembers).values({ orgId: org.id, userId: prefix, role: "member" });
  const named = (id: string) => peopleDmKey(owner.id, id);
  const base = `a:${agent.id}|u:${owner.id}`;
  const cases: [string, string[]][] = [
    [named(peer.id), [owner.id, peer.id]],
    [named(blocked.id), []],
    [named(away.id), []],
    [named(closing.id), []],
    [peopleDmKey(prefix, peer.id), []],
    [`u:${owner.id}|u:${owner.id}`, []],
    ...["", "|x:chrome", `|x:tab:${crypto.randomUUID()}`].map((s): [string, string[]] => [base + s, [owner.id]]),
  ];
  const expected = new Map<string, string[]>();
  for (const [dmKey, people] of cases)
    for (const state of ["live", "archived", "deleted", "other"]) {
      const archivedAt = state === "archived" || state === "deleted" ? new Date() : null;
      const orgId = state === "other" ? other.id : org.id;
      const [row] = await db
        .insert(schema.channels)
        .values({
          orgId,
          kind: "dm",
          visibility: "private",
          name: crypto.randomUUID(),
          archivedAt,
          deletedAt: state === "deleted" ? archivedAt : null,
          dmKey: state === "archived" || state === "deleted" ? `${dmKey}|x:tab:${crypto.randomUUID()}` : dmKey,
        })
        .returning();
      if (!row) throw Error("missing conversation");
      expected.set(row.id, state === "deleted" || state === "other" ? [] : people);
    }
  const ids = [...expected.keys()];
  const members = async () =>
    (await db.select().from(schema.channelMembers).where(inArray(schema.channelMembers.channelId, ids)))
      .map((r) => [r.channelId, r.userId])
      .sort();
  const wanted = [...expected].flatMap(([id, people]) => people.map((p) => [id, p])).sort();
  enableCaches();
  const [id] = ids;
  if (!id) throw Error("missing fixture");
  expect((await getChannelDirectory(db, org.id, id)).users.size).toBe(0);
  await expect(
    db.transaction(async (tx) => {
      await restoreDms(tx, org.id, owner.id);
      throw Error("cancel rejoin");
    }),
  ).rejects.toThrow("cancel rejoin");
  expect(await members()).toEqual([]);
  await getChannelDirectory(db, org.id, id);
  for (const key of [org.id.toUpperCase(), org.id]) {
    const { queries } = await countQueries(() => restoreDms(db, key, owner.id));
    expect(await members()).toEqual(wanted);
    expect((await getChannelDirectory(db, org.id, id)).users).toEqual(new Set([owner.id, peer.id]));
    expect(queries).toBe(1);
  }
});

test("a growing collection of tabs takes one statement on rejoin", async () => {
  f = await setup();
  const { db, owner, org, agent } = f;
  let total = 0;
  for (const n of [0, 1, 7, 23]) {
    total += n;
    for (let i = 0; i < n; i++)
      await openDm(db, owner.id, org.id, { agentId: agent.id }, { tabId: crypto.randomUUID() });
    await db.delete(schema.channelMembers).where(eq(schema.channelMembers.userId, owner.id));
    const { queries } = await countQueries(() => restoreDms(db, org.id, owner.id));
    const rows = await db.select().from(schema.channelMembers).where(eq(schema.channelMembers.userId, owner.id));
    expect(rows).toHaveLength(total);
    expect(queries).toBe(1);
  }
});
