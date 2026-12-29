import { afterEach, expect, test } from "bun:test";
import { createMemoryBlobStore } from "@dougbot/adapters";
import { countQueries, eq, schema } from "@dougbot/db";
import { backfillListWeeks, createEmbeddedApprovalPortal, weekOfDays } from "../src";
import { SECRET, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const { portalLists, portalCards, portalPosts } = schema;
const day = (offset: number) => new Date(Date.UTC(2028, 1, 25 + offset)).toISOString().slice(0, 10);

test("b3d02edcf0: the busiest week counts repeated posts, preferring the earliest tie, across leap day", () => {
  // All multisets of up to two posts at each boundary, in three input orders.
  for (let code = 0; code < 3 ** 6; code++) {
    const days = [0, 1, 4, 6, 7, 13].flatMap((d, i) => Array<number>(Math.floor(code / 3 ** i) % 3).fill(d));
    const best = days
      .map((start) => days.filter((d) => d >= start && d < start + 7))
      .sort((a, b) => b.length - a.length)[0];
    const expected = best ? { from: day(best[0] ?? 0), to: day(best[best.length - 1] ?? 0) } : null;
    for (const input of [days, [...days].reverse(), [...days.slice(2), ...days.slice(0, 2)]]) {
      const values = input.map(day);
      expect(weekOfDays(values)).toEqual(expected);
      expect(values).toEqual(input.map(day));
    }
  }
});

test("b3d02edcf0: users clearing or setting a pending week win even before the first worker pass", async () => {
  const { org, db } = await setup();
  const portal = createEmbeddedApprovalPortal({
    orgId: org.id,
    db,
    blobs: createMemoryBlobStore(),
    publicUrl: "https://example.com",
    secret: SECRET,
  });
  for (const week of [null, { from: day(4), to: day(7) }]) {
    const list = await portal.createList("acme", week ? "set" : "clear");
    await db
      .update(portalLists)
      .set({ weekBackfilled: null, startsOn: day(1), endsOn: day(3) })
      .where(eq(portalLists.id, list.id));
    await db.insert(portalCards).values({ orgId: org.id, client: "acme", list: list.id, date: day(2) });
    await portal.setListWeek(list.id, week);
    await backfillListWeeks(db);
    expect((await portal.lists("acme")).find((l) => l.id === list.id)?.week).toEqual(week);
    expect(await backfillListWeeks(db)).toBe(0);
  }
});

test("26d2e7b01d: sent dates only override cards of the same workspace and client, invalid dates count nowhere", async () => {
  const { org, db } = await setup();
  const [other] = await db.insert(schema.organizations).values({ name: "Other" }).returning();
  if (!other) throw Error("workspace");
  for (const [orgId, client] of [
    [org.id, "acme"],
    [other.id, "acme"],
    [org.id, "elsewhere"],
  ] as const) {
    const valid = orgId === org.id && client === "acme";
    const [list] = await db
      .insert(portalLists)
      .values({ orgId: org.id, client: "acme", name: "Plan", weekBackfilled: null })
      .returning();
    const [post] = await db
      .insert(portalPosts)
      .values({ orgId, client, scheduledFor: new Date(day(4)) })
      .returning();
    if (!list || !post) throw Error("list or post");
    await db.insert(portalCards).values([
      { orgId: org.id, client: "acme", list: list.id, date: day(1), item: post.id },
      { orgId: org.id, client: "acme", list: list.id, date: "2027-02-29" },
      { orgId: org.id, client: "acme", list: list.id, date: day(5), item: "old reference" },
      { orgId, client, list: list.id, date: day(valid ? 5 : 0) },
    ]);
    expect(await backfillListWeeks(db)).toBe(1);
    const [saved] = await db.select().from(portalLists).where(eq(portalLists.id, list.id));
    expect(saved).toMatchObject({ startsOn: day(valid ? 4 : 1), endsOn: day(5), weekBackfilled: true });
    expect(await backfillListWeeks(db)).toBe(0);
  }
});

test("backfill reads at most 200 pending lists at once with a constant statement count", async () => {
  const { org, db } = await setup();
  const lists = await db
    .insert(portalLists)
    .values(
      Array.from({ length: 211 }, (_, i) => ({
        orgId: org.id,
        client: "acme",
        name: String(i),
        weekBackfilled: null,
        kind: i % 2 ? ("plan" as const) : ("materials" as const),
        startsOn: i % 3 ? null : day(7),
        endsOn: i % 3 ? null : day(9),
      })),
    )
    .returning();
  await db.insert(portalCards).values(lists.map((l) => ({ orgId: org.id, client: "acme", list: l.id, date: day(2) })));
  for (const n of [200, 11, 0]) {
    const { queries, result } = await countQueries(() => backfillListWeeks(db));
    expect(result).toBe(n);
    expect(queries).toBeLessThanOrEqual(3);
  }
  for (const row of await db.select().from(portalLists)) {
    const original = lists.find((l) => l.id === row.id);
    const inferred = row.kind === "plan" ? day(2) : null;
    expect(row).toMatchObject({
      weekBackfilled: true,
      startsOn: original?.startsOn ?? inferred,
      endsOn: original?.endsOn ?? inferred,
    });
  }
});
