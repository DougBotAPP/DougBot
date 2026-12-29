import { afterEach, expect, test } from "bun:test";
import { createFakeApprovalPortal, createMemoryBlobStore, orgTopic } from "@dougbot/adapters";
import { and, asc, countQueries, eq, isNull, schema } from "@dougbot/db";
import {
  createAgentGroup,
  createChannel,
  createChannelCategory,
  createEmbeddedApprovalPortal,
  deleteChannelCategory,
  ForbiddenError,
  listIssueColumns,
  moveAgentToGroup,
  NotFoundError,
  placeChannel,
  placeChannelCategory,
  removeChannelMember,
  updateAgentGroup,
  updateIssueColumn,
  withoutFinance,
} from "../src";
import { addMember, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const { channelCategories, channels, agents, agentGroups, portalLists, issueColumns } = schema;
const make = <T>(n: number, fn: (i: number) => T) => Array.from({ length: n }, (_, i) => fn(i));
const must = <T>(v: T | undefined) => {
  if (v === undefined) throw Error("missing fixture");
  return v;
};
const seed = async (n: number) => {
  const f = await setup();
  const { db, org, owner } = f;
  const args = [db, owner.id, org.id] as const;
  const ids = (
    await db
      .insert(channels)
      .values(make(n, (i) => ({ orgId: org.id, name: `team-${i}` })))
      .returning()
  ).map((c) => c.id);
  const read = async (id: string | null) =>
    await db
      .select({ id: channels.id, n: channels.position })
      .from(channels)
      .where(and(eq(channels.orgId, org.id), id ? eq(channels.categoryId, id) : isNull(channels.categoryId)))
      .orderBy(asc(channels.position), asc(channels.name));
  return { ...f, args, ids, read };
};

test("d99a4a9356, 4ee39116b6: placement before any sibling preserves the rest, including uncategorized and mixed-case UUIDs", async () => {
  const { args, ids, read, general } = await seed(5);
  const order = [general.id, ...ids];
  for (let i = 0; i < order.length; i++)
    for (let j = 0; j <= order.length; j++) {
      const id = must(order[i]),
        before = order[j] ?? null;
      await placeChannel(...args, id.toUpperCase(), {
        categoryId: null,
        beforeChannelId: before?.toUpperCase() ?? null,
      });
      if (before !== id) {
        order.splice(i, 1);
        order.splice(before ? order.indexOf(before) : order.length, 0, id);
      }
      expect((await read(null)).map((r) => r.id)).toEqual(order);
    }
});

test("a category reorder treats case variants as the same UUID and never leaves position gaps", async () => {
  const { args, db, org } = await seed(1);
  const cats = await db
    .insert(channelCategories)
    .values(make(6, (position) => ({ name: `c-${position}`, orgId: org.id, position })))
    .returning();
  const ids = cats.map((c) => c.id);
  for (const id of [...ids]) {
    const anchor = must(ids[2]);
    await placeChannelCategory(...args, id.toUpperCase(), { beforeCategoryId: anchor.toUpperCase() });
    if (id !== anchor) {
      ids.splice(ids.indexOf(id), 1);
      ids.splice(ids.indexOf(anchor), 0, id);
    }
    const rows = await db
      .select()
      .from(channelCategories)
      .where(eq(channelCategories.orgId, org.id))
      .orderBy(asc(channelCategories.position));
    expect(rows.map((r) => [r.id, r.position])).toEqual(ids.map((x, i) => [x, i]));
  }
});

test("channel insertion, placement, category deletion and category order use a constant number of queries", async () => {
  const { args, read, ids, db, org } = await seed(200);
  const costs: number[][] = [];
  for (const n of [2, 17, 200]) {
    const wanted = ids.slice(0, n).reverse();
    const { result: cat, queries: create } = await countQueries(() =>
      createChannelCategory(...args, { name: "Team", channelIds: wanted }),
    );
    const last = must(wanted.pop());
    const { queries: place } = await countQueries(() =>
      placeChannel(...args, last, { categoryId: cat.id, beforeChannelId: must(wanted[0]) }),
    );
    wanted.unshift(last);
    expect(await read(cat.id)).toEqual(wanted.map((id, i) => ({ id, n: i })));
    const { queries: drop } = await countQueries(() => deleteChannelCategory(...args, cat.id));
    expect((await read(null)).slice(-n).map((r) => r.id)).toEqual(wanted);
    const added = await db
      .insert(channelCategories)
      .values(make(n, (i) => ({ orgId: org.id, name: `team-${n}-${i}` })))
      .returning();
    const { queries: sort } = await countQueries(() =>
      placeChannelCategory(...args, must(added.at(-1)).id, { beforeCategoryId: must(added[0]).id }),
    );
    costs.push([create, place, drop, sort]);
  }
  expect(costs).toEqual(make(3, () => must(costs[0])));
}, 30000);

test("f3cf653e8d: leaving revokes a creator's move and invalid category batches roll back every position", async () => {
  const { args, db, org, ids, read } = await seed(3);
  const member = await addMember(db, org.id, "member");
  const c = await createChannel(db, member.id, org.id, { name: "former" });
  await removeChannelMember(db, member.id, org.id, c.id, { userId: member.id });
  const before = await read(null);
  for (const anchor of [...ids, null])
    await expect(
      placeChannel(db, member.id, org.id, c.id, { categoryId: null, beforeChannelId: anchor }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  const foreign = must((await db.insert(schema.organizations).values({ name: "Foreign" }).returning())[0]);
  const invalid = await db
    .insert(channels)
    .values([
      { orgId: foreign.id, name: "away" },
      { orgId: org.id, name: "archived", archivedAt: new Date() },
      { orgId: org.id, name: "dm-other", kind: "dm" },
    ])
    .returning();
  for (const bad of invalid) {
    await expect(
      createChannelCategory(...args, { name: "invalid", channelIds: [...ids, bad.id] }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect((await read(null)).filter((r) => !invalid.some((c) => c.id === r.id))).toEqual(before);
  }
  expect(await db.select().from(channelCategories).where(eq(channelCategories.orgId, org.id))).toHaveLength(0);
});

test("bab23f4dbd: group writes scale independently of roster size and publish only a refresh", async () => {
  const { db, owner, org, pubsub } = await setup();
  const events: unknown[] = [];
  pubsub.subscribe(orgTopic(org.id), (e) => events.push(e));
  const args = [{ db, pubsub }, owner.id, org.id] as const;
  const costs: number[][] = [];
  for (const n of [2, 9, 24]) {
    const ids = (
      await db
        .insert(agents)
        .values(make(n, (i) => ({ orgId: org.id, handle: `a${n}x${i}`, name: "Agent", model: "test" })))
        .returning()
    ).map((a) => a.id);
    const name = `Team ${n}`;
    const { queries: create, result: groups } = await countQueries(() =>
      createAgentGroup(...args, { name, agentIds: ids }),
    );
    const id = must(groups.find((g) => g.name === name)).id;
    const { queries: move, result } = await countQueries(() =>
      moveAgentToGroup(...args, must(ids.at(-1)), { groupId: id, index: 0 }),
    );
    expect(result.find((g) => g.id === id)?.agentIds).toEqual([...ids.slice(-1), ...ids.slice(0, -1)]);
    await db
      .insert(agentGroups)
      .values(make(n, (i) => ({ orgId: org.id, name: `Group ${i} in ${n}`, position: i + 50 })));
    const { queries: shift, result: updated } = await countQueries(() => updateAgentGroup(...args, id, { index: 999 }));
    expect(updated.at(-1)?.id).toBe(id);
    costs.push([create, move, shift]);
  }
  expect(events).toEqual(make(9, () => ({ type: "org.broadcast", orgId: org.id, event: { type: "agent.groups" } })));
  expect(costs).toEqual(make(3, () => must(costs[0])));
}, 30000);

test("a portal permutation changes only one client's lists and takes one read and one write", async () => {
  const { db, org } = await setup();
  const portal = createEmbeddedApprovalPortal({
    db,
    orgId: org.id,
    blobs: createMemoryBlobStore(),
    publicUrl: "https://example.test",
    secret: "fixture".repeat(8),
  });
  for (const client of ["first", "second"]) {
    const rows = await db
      .insert(portalLists)
      .values(make(32, (position) => ({ client, orgId: org.id, name: `List ${position}`, position })))
      .returning();
    const ids = rows.map((r) => r.id).reverse();
    const { result, queries } = await countQueries(() => portal.orderLists(client, ids));
    expect(result.map((r) => r.id)).toEqual(ids);
    await expect(portal.orderLists(client, [...ids.slice(1), must(ids[1])])).rejects.toThrow("every list once");
    expect((await portal.lists(client)).map((r) => r.id)).toEqual(ids);
    expect(queries).toBe(2);
  }
});

test("a column move renumbers only its stage with the same cost for a short or long move", async () => {
  const { db, org, owner } = await setup();
  const start = await listIssueColumns(db, owner.id, org.id);
  await db.insert(issueColumns).values(make(8, (i) => ({ stage: "todo" as const, orgId: org.id, position: i + 1 })));
  const id = must(start[0]).id;
  const costs: number[] = [];
  for (const index of [1, 8, 2, 0]) {
    const { result, queries } = await countQueries(() => updateIssueColumn({ db }, owner.id, org.id, id, { index }));
    expect(result.filter((c) => c.stage === "todo")[index]?.id).toBe(id);
    expect(result.filter((c) => c.stage !== "todo")).toEqual(start.slice(1));
    costs.push(queries);
  }
  expect(new Set(costs).size).toBe(1);
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "simultaneous moves into one category preserve every channel at a distinct position",
  async () => {
    const { args, ids, read } = await seed(12);
    const category = await createChannelCategory(...args, { name: "Same place" });
    await Promise.all(ids.map((id) => placeChannel(...args, id, { categoryId: category.id })));
    const rows = await read(category.id);
    expect(rows.map((c) => c.id).sort()).toEqual([...ids].sort());
    expect(rows.map((c) => c.n)).toEqual(ids.map((_, i) => i));
  },
);

test("every subset of finance lists stays in its original slots across a visible permutation", async () => {
  for (let mask = 0; mask < 64; mask++) {
    const portal = createFakeApprovalPortal();
    const rows = [];
    for (let i = 0; i < 6; i++)
      rows.push(await portal.createList("team", `List ${i}`, mask & (1 << i) ? "finance" : "plan"));
    const view = withoutFinance(portal);
    const visible = rows.filter((l) => l.kind !== "finance").reverse();
    const ids = visible.map((l) => l.id);
    expect(await view.orderLists("team", ids)).toEqual(visible);
    const expected = rows.map((l) => (l.kind === "finance" ? l : must(visible.shift())));
    const bad = ids.length > 1 ? [must(ids[1]), ...ids.slice(1)] : ["missing"];
    await expect(view.orderLists("team", bad)).rejects.toThrow("every list once");
    expect(await portal.lists("team")).toEqual(expected);
  }
});
