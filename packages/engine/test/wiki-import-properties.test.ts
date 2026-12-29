import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { ARTIFACT_TRASH_DAYS } from "../src/artifacts";
import {
  createWikiPage,
  diffWikiVersions,
  getWikiPage,
  getWikiVersion,
  importWikiPages,
  listWikiPages,
  listWikiVersions,
  plainExcerpt,
  updateWikiPage,
  WIKI_TRASH_DAYS,
  type WikiImportInput,
} from "../src/wiki";
import { type Fixture, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const person = (f: Fixture) => ({ type: "person" as const, userId: f.owner.id });
const send = (f: Fixture, notes: WikiImportInput["notes"], options: Partial<WikiImportInput> = {}) =>
  importWikiPages({ db: f.db }, f.owner.id, f.org.id, {
    source: { type: "files", name: "Team" },
    onConflict: "keep_both",
    ...options,
    notes,
  });

test("one import has bounded round trips even when all live addresses share a prefix", async () => {
  const f = await setup();
  const costs = [];
  for (const n of [1, 8, 64]) {
    const notes = Array.from({ length: n }, (_, i) => ({
      title: `Résumé ${n}`,
      folder: `F${i}`,
      body: `[[Résumé ${n}]] [[Missing]]`,
    }));
    const { result, queries } = await countQueries(() => send(f, notes, { onConflict: "skip" }));
    expect(result.created.map((p) => p.slug)).toEqual(notes.map((_, i) => `resume-${n}${i ? `-${i + 1}` : ""}`));
    costs.push(queries);
  }
  expect(Math.max(...costs)).toBeLessThanOrEqual(18);
  expect(Math.max(...costs) - Math.min(...costs)).toBeLessThanOrEqual(1);
});

test("c4b5d0eba8: resending every note after two file names normalize to one title recovers both pages", async () => {
  const f = await setup();
  for (const onConflict of ["keep_both", "skip"] as const) {
    const options = { onConflict, importId: crypto.randomUUID() };
    const notes = ["[X]", "#X"].map((mark, i) => ({ title: `${onConflict} ${mark}`, body: `part ${i}` }));
    const first = (await send(f, notes, options)).created;
    expect(first).toHaveLength(2);
    for (const [i, n] of notes.entries()) {
      const partial = await send(f, [n, n], options);
      expect(partial.created.map((p) => p.id)).toEqual(first.slice(i, i + 1).map((p) => p.id));
    }
    for (const order of [notes, [...notes].reverse(), notes.concat(notes)]) {
      const again = await send(f, order, options);
      expect(again.created.map((p) => p.id).sort()).toEqual(first.map((p) => p.id).sort());
      expect(again.skipped).toEqual([]);
    }
  }
  expect(await listWikiPages(f.db, person(f), f.org.id)).toHaveLength(4);
});

test("687497144c: title, folder, tag and source limits keep complete Unicode characters", async () => {
  const f = await setup();
  const edge = (n: number) => `${"a".repeat(n - 1)}🚀`;
  const [p] = (
    await send(f, [{ title: edge(200), folder: edge(80), body: "Note", tags: [edge(40)] }], {
      source: { type: "files", name: edge(80) },
    })
  ).created;
  expect(p).toMatchObject({
    title: "a".repeat(199),
    folder: "a".repeat(79),
    tags: ["a".repeat(39)],
    sourceName: "a".repeat(79),
  });
});

test("2f8aebcbe5: aliases resolve by current slug and backlinks keep their prose across all input orders", async () => {
  const f = await setup();
  for (const [i, order] of [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 1, 0],
    [2, 0, 1],
  ].entries()) {
    const body = `Read [[Path/Old ${i}#Intro|this note]] before [[Old ${i}#Next]].`;
    const notes = [
      { title: `Doc ${i}`, body: "Home", aliases: [`Old ${i}`] },
      { title: `Read ${i}`, body },
      { title: `Later ${i}`, body: `![[Old ${i}]]` },
    ];
    const result = await send(
      f,
      order.flatMap((k) => notes[k] ?? []),
    );
    expect(result.created.map((p) => p.title)).toEqual(order.map((k) => notes[k]?.title ?? ""));
    const reader = await getWikiPage(f.db, person(f), f.org.id, `read-${i}`);
    expect(reader.links.map((l) => l.slug)).toEqual([`doc-${i}`, `doc-${i}`]);
    const target = await getWikiPage(f.db, person(f), f.org.id, `old-${i}`);
    expect(target.backlinks).toEqual([
      { kind: "page", slug: `read-${i}`, title: `Read ${i}`, excerpt: `Read this note before Old ${i}#Next.` },
    ]);
  }
});

test("an early alias claims waiting links once, even when a later page owns the name", async () => {
  const f = await setup();
  const before = await createWikiPage({ db: f.db }, person(f), f.org.id, { title: "Before", body: "[[X]]" });
  const { created } = await send(f, [
    { title: "Source", aliases: ["X"], body: "[[X]]" },
    { title: "Between", body: "[[X]]" },
    { title: "X", body: "[[X]]" },
    { title: "After", body: "[[X]]" },
  ]);
  const [source, middle, x, last] = created;
  const links = await f.db.select().from(schema.wikiLinks).where(eq(schema.wikiLinks.orgId, f.org.id));
  const dest = new Map(links.map((l) => [l.fromId, l.toPageId]));
  expect(created.map((p) => p.slug)).toEqual(["source", "between", "x", "after"]);
  expect(dest.size).toBe(5);
  for (const p of [before, source, middle, x, last])
    expect(dest.get(p?.id ?? "")).toBe(p === x || p === last ? x?.id : source?.id);
});

test("every page gets exactly one snapshot and indexing job even on a retry", async () => {
  const f = await setup();
  const notes = Array.from({ length: 40 }, (_, i) => ({
    title: `Doc ${i}`,
    body: `[[Missing]] [[Doc ${i}]]`,
    folder: "F",
    tags: ["a"],
  }));
  const options = { importId: crypto.randomUUID() };
  const { created } = await send(f, notes, options);
  await send(f, notes, options);
  const ids = created.map((p) => p.id).sort();
  expect((await f.db.select().from(schema.wikiPageVersions)).map((p) => p.pageId).sort()).toEqual(ids);
  const jobs = await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, "search.index"));
  expect(
    jobs
      .filter((j) => j.payload.kind === "wiki")
      .map((j) => j.payload.sourceId)
      .sort(),
  ).toEqual(ids);
  const links = await f.db.select().from(schema.wikiLinks);
  expect(links.filter((l) => l.toSlug === "missing" && l.toPageId === null)).toHaveLength(40);
  expect(links.filter((l) => l.fromId === l.toPageId)).toHaveLength(40);
});

test("98b56dd93f: the trash window follows the Drive retention after loading artifacts first", async () => {
  const f = await setup();
  expect(WIKI_TRASH_DAYS).toBe(ARTIFACT_TRASH_DAYS);
  expect(WIKI_TRASH_DAYS).toBeGreaterThan(0);
  const days = [-3, -1, 1, 3];
  const now = Date.now();
  await f.db.insert(schema.wikiPages).values(
    days.map((offset) => ({
      title: String(offset),
      slug: `p-${offset}`,
      orgId: f.org.id,
      createdByType: "person",
      createdById: f.owner.id,
      updatedByType: "person",
      updatedById: f.owner.id,
      deletedAt: new Date(now - (ARTIFACT_TRASH_DAYS + offset) * 86_400_000),
    })),
  );
  const visible = await listWikiPages(f.db, person(f), f.org.id, { deleted: true });
  expect(visible.map((p) => Number(p.title)).sort((a, b) => a - b)).toEqual(days.filter((n) => n < 0));
});

test("version headers omit stored bodies and match each snapshot, even on reversed and identical comparisons", async () => {
  const f = await setup();
  const [page] = (await send(f, [{ title: "Version", body: "v1", tags: ["a"] }])).created;
  if (!page) throw Error("missing page");
  const actor = person(f);
  const versions = [1, 2, 3, 4];
  const body = (n: number) => `v${n}`;
  for (const n of versions.slice(1))
    await updateWikiPage({ db: f.db }, actor, f.org.id, page.id, {
      baseVersion: n - 1,
      body: body(n),
      note: n === 3 ? "Author's note" : undefined,
    });
  const list = () => listWikiVersions(f.db, actor, f.org.id, page.slug);
  const statements = await statementsDuring(list);
  const header = statements.find((q) => q.includes('from "wiki_page_versions"'));
  expect(header).toBeDefined();
  expect(header).not.toContain('"body"');
  const info = await list();
  expect(info.map((p) => p.version)).toEqual([...versions].reverse());
  const read = (n: number) => getWikiVersion(f.db, actor, f.org.id, page.slug, n);
  const compare = (x: number, y: number) => diffWikiVersions(f.db, actor, f.org.id, page.slug, x, y);
  const { queries } = await countQueries(() => read(1));
  for (const n of versions) {
    const header = info.find((p) => p.version === n);
    if (!header) throw Error("missing version");
    expect(await read(n)).toEqual({ ...header, body: body(n), folder: "", tags: ["a"] });
    for (const to of versions) {
      const d = await countQueries(() => compare(n, to));
      expect(d.queries).toBe(queries);
      expect(d.result.added).toBe(Number(n !== to));
      expect(d.result.removed).toBe(Number(n !== to));
      expect(d.result.lines.filter((l) => l.type !== "add").map((l) => l.text)).toEqual([body(n)]);
      expect(d.result.lines.filter((l) => l.type !== "del").map((l) => l.text)).toEqual([body(to)]);
    }
  }
  for (const [a, b] of [
    [1, 5],
    [5, 1],
    [6, 6],
  ] as const)
    await expect(compare(a, b)).rejects.toMatchObject({ code: "wiki.version_not_found" });
});

test("numbered addresses skip live holes but do not reserve aliases, including 76-character collisions", async () => {
  const f = await setup();
  for (const length of [5, 76, 77, 80]) {
    const base = String(length).padEnd(length, "x");
    const prefix = base.slice(0, 76);
    const taken = [2, 4, 5, 8, 11];
    const basePage = {
      orgId: f.org.id,
      createdByType: "person",
      createdById: f.owner.id,
      updatedByType: "person",
      updatedById: f.owner.id,
    };
    await f.db.insert(schema.wikiPages).values(
      taken.map((n) => ({
        ...basePage,
        slug: `${prefix}-${n}`,
        title: `Old ${length} ${n}`,
        aliases: n === 2 ? [`${prefix}-3`] : [],
      })),
    );
    const notes = Array.from({ length: 10 }, (_, i) => ({ title: base, folder: String(i), body: "." }));
    const order = [1, 3, 6, 7, 9, 10, 12, 13, 14, 15];
    const res = await send(f, notes, { onConflict: "skip" });
    expect(res.created.map((p) => p.slug)).toEqual(order.map((n) => (n === 1 ? base : `${prefix}-${n}`)));
  }
});

test("different full addresses with the same prefix share the first free suffix", async () => {
  const f = await setup();
  const prefix = "t".repeat(76);
  const a = `${prefix}aaaa`;
  const b = `${prefix}bbbb`;
  const notes = [a, b, b, a, b, a].map((title) => ({ title, body: "." }));
  const { created } = await send(f, notes);
  expect(created.map((p) => p.slug)).toEqual([a, b, ...[2, 3, 4, 5].map((i) => `${prefix}-${i}`)]);
});

test("forward references and snapshots survive both page and link batch boundaries", async () => {
  const f = await setup();
  const targets = Array.from({ length: 100 }, (_, i) => `[[Doc ${i}]]`).join(" ");
  const notes = Array.from({ length: 22 }, (_, i) => ({
    title: `Doc ${i}`,
    body: `${i} ${targets}`.padEnd(100_000, "."),
  }));
  const { created } = await send(f, notes);
  expect(created.map((p) => p.title)).toEqual(notes.map((n) => n.title));
  const pages = new Map(created.map((p) => [p.slug, p.id]));
  const links = await f.db.select().from(schema.wikiLinks);
  expect(links).toHaveLength(notes.length * 100);
  expect(links.every((l) => l.toPageId === (pages.get(l.toSlug) ?? null))).toBe(true);
  const versions = await f.db.select().from(schema.wikiPageVersions);
  const bodies = new Map(versions.map((v) => [v.pageId, v.body]));
  expect(versions).toHaveLength(notes.length);
  expect(created.every((p, i) => bodies.get(p.id) === notes[i]?.body)).toBe(true);
});

test("687497144c: backlinks do not split surrogate pairs at either end of the preview", async () => {
  const f = await setup();
  const text = `🚀${"x".repeat(59)}[[Here]]${"z".repeat(91)}🚀`;
  await send(f, [
    { title: "Here", body: "." },
    { title: "Read", body: text },
  ]);
  const page = await getWikiPage(f.db, person(f), f.org.id, "here");
  const ref = page.backlinks[0];
  if (ref?.kind !== "page") throw Error("missing backlink");
  expect(ref.excerpt).toEqual(`…${"x".repeat(59)}Here${"z".repeat(91)}…`);
});

test("a full address family rejects the batch without saving earlier pages, versions or jobs", async () => {
  const f = await setup();
  const writer = {
    orgId: f.org.id,
    createdByType: "person",
    createdById: f.owner.id,
    updatedByType: "person",
    updatedById: f.owner.id,
  };
  await f.db.insert(schema.wikiPages).values(
    Array.from({ length: 199 }, (_, i) => ({
      ...writer,
      slug: i ? `taken-team-${i + 1}` : "taken-team",
      title: "Old",
    })).concat([{ ...writer, slug: "taken", title: "Taken" }]),
  );
  await expect(
    send(f, [
      ...Array.from({ length: 11 }, (_, i) => ({ title: `Before ${i}`, body: "[[Taken]]".padEnd(190_000, "x") })),
      { title: "Taken", body: "." },
    ]),
  ).rejects.toMatchObject({ code: "wiki.no_free_slug" });
  expect(await f.db.select({ id: schema.wikiPages.id }).from(schema.wikiPages)).toHaveLength(200);
  expect(await f.db.select().from(schema.wikiPageVersions)).toHaveLength(0);
  expect(await f.db.select().from(schema.wikiLinks)).toHaveLength(0);
  expect((await f.db.select().from(schema.outbox)).filter((j) => j.payload.kind === "wiki")).toHaveLength(0);
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "c4b5d0eba8: simultaneous retries of one batch agree on every id",
  async () => {
    const f = await setup();
    const notes = Array.from({ length: 24 }, (_, i) => ({ title: `Doc ${i}`, body: `[[Doc ${i}]]` }));
    const options = { importId: crypto.randomUUID() };
    const copies = await Promise.all([notes, [...notes].reverse(), notes].map((batch) => send(f, batch, options)));
    const ids = (r: (typeof copies)[number]) => r.created.map((p) => p.id).sort();
    expect(copies.map(ids)).toEqual(copies.map(() => ids(copies[0] as (typeof copies)[number])));
    expect(await listWikiPages(f.db, person(f), f.org.id)).toHaveLength(notes.length);
  },
);

test("partial links preserve their text while complete wiki and Markdown links use the label", () => {
  for (const n of [1, 2, 31, 4096, 32768]) {
    const prefix = "[".repeat(n);
    for (const tail of ["", "end]", "|label", "](", "](#unfinished"]) {
      const body = prefix + tail;
      const plain = body.replaceAll("|", "");
      const expected = plain.length > 220 ? `${plain.slice(0, 220)}…` : plain;
      expect(plainExcerpt(body)).toBe(expected);
    }
  }
  for (const label of ["plain", "🚀", "L'été", "abc 123"]) {
    expect(plainExcerpt(`# Page\n[[A|${label}]] [${label}](file)`, "Page")).toBe(`${label} ${label}`);
  }
});
