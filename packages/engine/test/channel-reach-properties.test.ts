import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { enableCaches } from "../src/cache";
import { personReach, publicChannelIds, readableChannelIds, readsOrMayJoin, visiblePlaces } from "../src/channels";
import { isRoutineRoomKey, routineRoomKey } from "../src/routine-brief";
import { agentOwnChannels, agentVisibleChannels } from "../src/search";
import { addMember, setupEach } from "./fixtures";

const setup = setupEach(afterEach);

test("30096662e7 f3479fbe91 a person's reach is the union of readable and joinable channels, never a routine room", async () => {
  const { db, org, owner, agent } = await setup();
  const member = await addMember(db, org.id, "member", "bia");
  const rows = await db
    .insert(schema.channels)
    .values(
      Array.from({ length: 64 }, (_, i) => ({
        orgId: org.id,
        name: `test-${i}`,
        visibility: i & 1 ? ("public" as const) : ("private" as const),
        kind: i & 2 ? ("dm" as const) : ("channel" as const),
        archivedAt: i & 4 ? new Date() : null,
        deletedAt: i & 8 ? new Date() : null,
        dmKey: i & 16 ? routineRoomKey(agent.id, crypto.randomUUID()) : null,
      })),
    )
    .returning();
  await db
    .insert(schema.channelMembers)
    .values(rows.slice(32).map((r) => ({ orgId: org.id, userId: member.id, channelId: r.id })));
  const all = await db.select().from(schema.channels);
  const ids = all.map((c) => c.id);
  for (const user of [owner, member]) {
    const readable = await readableChannelIds(db, org.id, user.id, ids);
    const open = await publicChannelIds(db, org.id, ids);
    for (const [i, row] of rows.entries()) {
      const active = !row.archivedAt;
      const joined = user === member && i >= 32;
      expect(readable.has(row.id)).toBe(active && (joined || (user === owner && row.kind === "channel")));
      expect(open.has(row.id)).toBe(active && row.kind === "channel" && row.visibility === "public");
    }
    const union = new Set([...readable, ...open]);
    for (const here of [undefined, rows[0]?.id, rows[32]?.id]) {
      const { result, queries } = await countQueries(() => visiblePlaces(db, org.id, user.id, [...ids, ...ids], here));
      expect(queries).toBe(1);
      for (const row of all) {
        const shown = union.has(row.id) && (!here || row.id === here || open.has(row.id));
        expect(result.get(row.id)).toBe(shown ? (row.kind === "channel" ? row.name : "") : undefined);
      }
    }
    const live = all.filter((c) => union.has(c.id) && !c.deletedAt && !isRoutineRoomKey(c.dmKey)).map((c) => c.id);
    for (const n of [0, 1, 31, 32, ids.length]) {
      const subset = ids.slice(0, n).reverse();
      const repeated = [...subset, ...subset];
      const join = await countQueries(() => readsOrMayJoin(db, org.id, user.id, repeated));
      expect(join.result).toEqual(new Set(subset.filter((id) => union.has(id))));
      expect(join.queries).toBe(n ? 1 : 0);
      const reach = await countQueries(() => personReach(db, org.id, user.id, repeated));
      expect(reach.result.sort()).toEqual(live.filter((id) => subset.includes(id)).sort());
      expect(reach.queries).toBe(n ? 1 : 0);
    }
    const full = await countQueries(() => personReach(db, org.id, user.id));
    expect(full.result.sort()).toEqual(live.sort());
    expect(full.queries).toBe(1);
  }
});

test("379bcec793 agent membership is shared across searches but private, isolated and routine rooms stay local", async () => {
  const { db, org, agent, general } = await setup();
  const rooms = await db
    .insert(schema.channels)
    .values(
      Array.from({ length: 16 }, (_, i) => ({
        orgId: org.id,
        name: `room-${i}`,
        visibility: i & 1 ? ("public" as const) : ("private" as const),
        isolated: !!(i & 2),
        kind: i & 4 ? ("dm" as const) : ("channel" as const),
        dmKey: i & 8 ? routineRoomKey(agent.id, crypto.randomUUID()) : null,
      })),
    )
    .returning();
  await db
    .insert(schema.channelMembers)
    .values(rooms.map((c) => ({ orgId: org.id, channelId: c.id, agentId: agent.id })));
  enableCaches();
  try {
    const { queries, result } = await countQueries(async () => {
      const all = await agentVisibleChannels(db, org.id, agent.id);
      const ids = all.slice();
      all.length = 0;
      for (const current of ids) {
        const expected = ids.filter((id) => id === general.id || id === current || id === rooms[1]?.id);
        for (const files of [false, true]) {
          const channels = await agentOwnChannels(db, org.id, agent.id, current, { files });
          expect(channels).toEqual(expected);
          channels.length = 0;
        }
      }
      expect(await agentVisibleChannels(db, org.id, agent.id)).toEqual(ids);
      return ids;
    });
    expect(result).toHaveLength(17);
    expect(queries).toBe(9); // one directory and eight fresh checks of a routine's report destination
    const rollback = new Error("fixture rollback");
    await expect(
      db.transaction(async (tx) => {
        await tx.update(schema.channels).set({ archivedAt: new Date() }).where(eq(schema.channels.id, general.id));
        expect(await agentVisibleChannels(tx, org.id, agent.id)).not.toContain(general.id);
        expect(await agentOwnChannels(tx, org.id, agent.id, general.id)).not.toContain(general.id);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(await agentVisibleChannels(db, org.id, agent.id)).toContain(general.id);
  } finally {
    enableCaches(false);
  }
});
