import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import {
  getWikiPage,
  importWikiPages,
  listWikiPages,
  moveWikiPage,
  setWikiFolderAudience,
  setWikiPageAudience,
  topWikiReads,
} from "../src";
import { addMember, type Fixture, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const page = (f: Fixture, slug: string, folder = "") => ({
  slug,
  folder,
  title: slug,
  orgId: f.org.id,
  createdByType: "person",
  createdById: f.owner.id,
  updatedByType: "person",
  updatedById: f.owner.id,
});
const owner = (f: Fixture) => ({ type: "person" as const, userId: f.owner.id });
const closed = { roleIds: [], userIds: [] };

test("a folder cycle preserves independent limits even if the two choices temporarily coincide", async () => {
  const f = await setup();
  const { db, org } = f;
  const paths = ["", "A", "A/B", "A/B/C"];
  const rows = paths.flatMap((folder, i) =>
    Array.from({ length: 16 }, (_, mask) => ({
      ...page(f, `p-${i}-${mask}`, folder),
      restricted: !!(mask & 1),
      agentsLimited: !!(mask & 2),
      editorsLimited: !!(mask & 4),
      agentEditorsLimited: !!(mask & 8),
      deletedAt: i % 2 ? new Date() : null,
    })),
  );
  await db.insert(schema.wikiPages).values(rows);
  for (const [path, mask] of [
    ["A/B", 1],
    ["A", 2],
    ["", 4],
    ["", 8],
  ] as const) {
    const before = await db.select().from(schema.wikiPages);
    const change = (limit: boolean) =>
      setWikiFolderAudience(
        { db },
        f.owner.id,
        org.id,
        path,
        limit && mask === 1 ? closed : null,
        limit && mask === 2 ? [] : null,
        { editors: limit && mask === 4 ? closed : null, agentEditorIds: limit && mask === 8 ? [] : null },
      );
    await change(true);
    await change(false);
    const after = new Map((await db.select().from(schema.wikiPages)).map((p) => [p.id, p]));
    for (const p of before) {
      const inFolder = !path || p.folder === path || p.folder.startsWith(`${path}/`);
      const own = p.restricted || p.agentsLimited || p.editorsLimited || p.agentEditorsLimited;
      const keeps = own && inFolder;
      expect(after.get(p.id)).toEqual({
        ...p,
        restricted: p.restricted || (keeps && mask === 1),
        agentsLimited: p.agentsLimited || (keeps && mask === 2),
        editorsLimited: p.editorsLimited || (keeps && mask === 4),
        agentEditorsLimited: p.agentEditorsLimited || (keeps && mask === 8),
      });
    }
  }
});

test("moving an independently limited page and saving unchanged levels keeps its own policy", async () => {
  const f = await setup();
  const { db, org } = f;
  const paths = ["", "Parent", "Parent/Child"];
  for (const [i, path] of paths.entries()) {
    const slug = `move-${i}`;
    await db.insert(schema.wikiPages).values({ ...page(f, slug, "Elsewhere"), restricted: true });
    await setWikiFolderAudience({ db }, f.owner.id, org.id, path, closed, null);
    const moved = await moveWikiPage({ db }, owner(f), org.id, slug, path);
    expect(moved.audienceFolder).toBeNull();
    const saved = await setWikiPageAudience({ db }, f.owner.id, org.id, slug, closed, null);
    expect(saved.audienceFolder).toBeNull();
    await setWikiFolderAudience({ db }, f.owner.id, org.id, path, null, null);
    expect((await getWikiPage(db, owner(f), org.id, slug)).audience).toEqual(closed);
  }
});

test("nested copies always follow the nearest remaining rule, including the root", async () => {
  const f = await setup();
  const { db, org } = f;
  const paths = ["", "A", "A/B", "A/B/C", "A/BC", "AB", "AB/C"];
  await db.insert(schema.wikiPages).values(paths.map((path, i) => page(f, `p-${i}`, path)));
  const rules = new Set<string>();
  for (const path of ["A", "A/B", "", "AB", "A", "A/B", "AB", ""]) {
    if (rules.has(path)) rules.delete(path);
    else rules.add(path);
    await setWikiFolderAudience({ db }, f.owner.id, org.id, path, rules.has(path) ? closed : null, null);
    for (const p of await db.select().from(schema.wikiPages)) {
      const expected = [...rules]
        .filter((r) => !r || r === p.folder || p.folder.startsWith(`${r}/`))
        .sort((a, b) => b.length - a.length)[0];
      expect(p.audienceFolder).toBe(expected ?? null);
      expect(p.restricted).toBe(expected !== undefined);
    }
  }
});

test("inheriting one rule has a constant query count, includes trash and respects folder boundaries", async () => {
  const f = await setup();
  const { db, org } = f;
  const root = "Q_%";
  const change = (limit: boolean) =>
    countQueries(() => setWikiFolderAudience({ db }, f.owner.id, org.id, root, limit ? closed : null, null));
  await db.insert(schema.wikiPages).values(page(f, "outside", `${root}X`));
  let size = 0;
  const costs: number[] = [];
  for (const n of [1, 31, 32, 128]) {
    await db.insert(schema.wikiPages).values(
      Array.from({ length: n - size }, (_, i) => ({
        ...page(f, `p${i + size}`, i % 2 ? root : `${root}/sub`),
        deletedAt: i % 3 === 0 ? new Date() : null,
      })),
    );
    size = n;
    const { result, queries } = await change(true);
    expect(result.pages).toBe(n);
    costs.push(queries);
    expect((await change(true)).result.pages).toBe(0);
    expect(
      (await db.select().from(schema.wikiPages).where(eq(schema.wikiPages.restricted, true))).map(
        (p) => p.audienceFolder,
      ),
    ).toEqual(Array(n).fill(root));
    expect((await change(false)).result.pages).toBe(n);
  }
  expect(new Set(costs).size).toBe(1);
});

// 2517f9a2a0 and 7eb40ab866. A run reads only for its agent, requester and the whole conversation.
test("every combination of page audiences agrees with the run's readers", async () => {
  const f = await setup();
  const { db, org, agent } = f;
  const a = await addMember(db, org.id, "member", "ana");
  const b = await addMember(db, org.id, "member", "bia");
  const readers = [null, [], [a.id], [b.id], [a.id, b.id]];
  const rows = readers.flatMap((userIds, i) =>
    [null, [], [agent.id]].map((ids, j) => ({
      ...page(f, `page-${i}-${j}`),
      restricted: userIds !== null,
      audienceUserIds: userIds ?? [],
      agentsLimited: ids !== null,
      audienceAgentIds: ids ?? [],
    })),
  );
  await db.insert(schema.wikiPages).values(rows);
  for (const channelId of [null, f.general.id])
    for (const requestedByUserId of [a.id, b.id, null]) {
      const pages = await listWikiPages(db, { type: "agent", agentId: agent.id, requestedByUserId, channelId }, org.id);
      const expected = rows.filter(
        (p) =>
          (!p.agentsLimited || p.audienceAgentIds.includes(agent.id)) &&
          (!p.restricted ||
            (requestedByUserId &&
              p.audienceUserIds.includes(requestedByUserId) &&
              (!channelId || [a.id, b.id].every((id) => p.audienceUserIds.includes(id))))),
      );
      expect(pages.map((p) => p.slug).sort()).toEqual(expected.map((p) => p.slug).sort());
    }
});

// 2806200e4a. Both reads use the same seven-day lower bound, but only openings rank.
test("the read window excludes older events for every mix of openings and context", async () => {
  const f = await setup();
  const { db, org, agent } = f;
  const [p] = await db.insert(schema.wikiPages).values(page(f, "doc")).returning();
  if (!p) throw Error("missing page");
  const now = Date.now();
  const week = 7 * 86400000;
  const events = [-60000, -10000, 10000, 60000, week].flatMap((delta) =>
    ["context", "opened"].map((kind) => ({
      orgId: org.id,
      agentId: agent.id,
      pageId: p.id,
      kind,
      createdAt: new Date(now - week + delta),
    })),
  );
  await db.insert(schema.wikiPageReads).values(events);
  const recent = events.filter((e) => e.createdAt.getTime() >= now - week);
  expect((await getWikiPage(db, owner(f), org.id, p.id)).reads.total).toBe(recent.length);
  expect((await topWikiReads(db, owner(f), org.id))[0]?.total).toBe(recent.filter((e) => e.kind === "opened").length);
});

// c4b5d0eba8. Retrying, even in a different order with a repeated note, returns existing ids once.
test("import retries keep one result per folder and title under either conflict policy", async () => {
  const f = await setup();
  for (const onConflict of ["skip", "keep_both"] as const) {
    const input = { source: { type: "files" as const, name: "Notes" }, importId: crypto.randomUUID(), onConflict };
    const notes = ["", "A", "A/B"].flatMap((folder) =>
      [1, 2].map((n) => ({ title: `${onConflict} ${n}`, body: "body", folder })),
    );
    const send = async (batch: typeof notes) =>
      (await importWikiPages({ db: f.db }, f.owner.id, f.org.id, { ...input, notes: batch })).created
        .map((p) => p.id)
        .sort();
    const ids = await send(notes);
    expect(ids.length).toBe(notes.length);
    for (const batch of [notes, [...notes].reverse(), notes.concat(notes)]) expect(await send(batch)).toEqual(ids);
  }
});
