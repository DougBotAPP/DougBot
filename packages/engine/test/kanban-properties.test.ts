import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import {
  addCardComment,
  createBoard,
  createCard,
  deleteCardComment,
  exportBoardCsv,
  ForbiddenError,
  getBoard,
  getCard,
  importBoardCsv,
  KANBAN_LIMITS,
  listCardActivity,
  NotFoundError,
  searchBoardCards,
  updateBoard,
  updateCard,
  ValidationError,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

async function workspace() {
  f = await setup({});
  const { db, org, owner, agent } = f;
  const person = { type: "person", userId: owner.id } as const;
  const bot = { type: "agent", agentId: agent.id } as const;
  const board = await createBoard({ db }, person, org.id, { name: "Revisão", lists: ["Hoje"] });
  const card = await createCard({ db }, person, org.id, board.id, {
    listId: board.lists[0]?.id ?? "",
    title: "Revisar",
  });
  const read = () => getCard(db, person, org.id, card.id);
  const history = async () =>
    (await listCardActivity(db, person, org.id, card.id)).items
      .filter((a) => a.kind === "commented")
      .map((a) => a.diff.commentId)
      .sort();
  return { db, person, bot, orgId: org.id, board, card, read, history };
}

test("6d66e6ce9c ce3fd49c06: every accepted concurrent comment has one live id and one event", async () => {
  const { db, person, bot, orgId, card, read, history } = await workspace();
  const texts: string[] = [];
  for (const width of [2, 3, 8]) {
    const group = Array.from({ length: width }, (_, i) => `${width}.${i}`);
    texts.push(...group);
    await Promise.all(group.map((text, i) => addCardComment({ db }, i % 2 ? bot : person, orgId, card.id, text)));
    const { comments } = await read();
    expect(comments.map((c) => c.text).sort()).toEqual([...texts].sort());
    expect(new Set(comments.map((c) => c.id)).size).toBe(texts.length);
    expect(await history()).toEqual(comments.map((c) => c.id).sort());
  }
});

test("6d66e6ce9c: simultaneous withdrawals remove exactly the requested authors' comments", async () => {
  const { db, person, bot, orgId, card, read } = await workspace();
  const writers = [person, bot, person, bot, person] as const;
  for (const [i, actor] of writers.entries()) await addCardComment({ db }, actor, orgId, card.id, String(i));
  const { comments } = await read();
  const remove = (i: 0 | 1 | 3 | 4) => deleteCardComment({ db }, writers[i], orgId, card.id, comments[i]?.id ?? "");
  await expect(deleteCardComment({ db }, person, orgId, card.id, comments[1]?.id ?? "")).rejects.toBeInstanceOf(
    ForbiddenError,
  );
  await Promise.all([remove(0), remove(1), remove(3)]);
  expect((await read()).comments).toEqual(comments.filter((_, i) => i === 2 || i === 4));
  const twice = await Promise.allSettled([remove(4), remove(4)]);
  expect(twice.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(twice.find((r) => r.status === "rejected")?.reason).toBeInstanceOf(NotFoundError);
});

test("6d66e6ce9c: a mixed batch cannot bring a withdrawn comment back or discard its replacement", async () => {
  const { db, person, bot, orgId, card, read } = await workspace();
  for (const addFirst of [true, false]) {
    const before = (await read()).comments;
    const added = await addCardComment({ db }, bot, orgId, card.id, "old");
    const add = () => addCardComment({ db }, person, orgId, card.id, "new");
    const remove = () => deleteCardComment({ db }, bot, orgId, card.id, added.comments.at(-1)?.id ?? "");
    await Promise.all(addFirst ? [add(), remove()] : [remove(), add()]);
    const { comments } = await read();
    expect(comments.slice(0, -1)).toEqual(before);
    expect(comments.at(-1)?.text).toBe("new");
    expect(comments).toHaveLength(before.length + 1);
  }
});

test("6d66e6ce9c: with one place left only one writer can succeed and record an event", async () => {
  const { db, person, bot, orgId, card, read, history } = await workspace();
  const comments = Array.from({ length: KANBAN_LIMITS.comments - 1 }, (_, i) => ({
    id: String(i),
    text: String(i),
    by: { type: "person" as const, id: person.userId },
    at: i,
  }));
  await db.update(schema.kanbanCards).set({ comments }).where(eq(schema.kanbanCards.id, card.id));
  const done = await Promise.allSettled(
    [person, bot, person].map((actor, i) => addCardComment({ db }, actor, orgId, card.id, `last ${i}`)),
  );
  expect(done.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  for (const r of done) if (r.status === "rejected") expect(r.reason).toBeInstanceOf(ValidationError);
  const current = (await read()).comments;
  expect(current.slice(0, -1)).toEqual(comments);
  expect(await history()).toEqual([current.at(-1)?.id]);
});

test("687497144c bfc2c4b195: text and nested jsonb keep the longest whole prefix around every board cut", async () => {
  const { db, person, orgId, board, card, read } = await workspace();
  for (const delta of [-2, -1, 0, 1, 2]) {
    const raw = (n: number) => `\0\udc00${"a".repeat(n + delta)}🦀\ud800`;
    const kept = (n: number) => "a".repeat(Math.min(n, n + delta)) + (delta === -2 ? "🦀" : "");
    const updated = await updateBoard({ db }, person, orgId, board.id, {
      name: raw(120),
      description: raw(20000),
      labels: [{ name: raw(60), color: "blue" }],
      fields: [
        { id: "d", type: "text", name: raw(80) },
        { id: "m", type: "currency", name: "R", currency: raw(8) },
        { id: "o", type: "select", name: "Tipo", options: [{ label: raw(80) }] },
      ],
      views: [{ id: "v", kind: "table", name: raw(80) }],
    });
    expect(updated.name).toBe(kept(120));
    expect(updated.description).toBe(kept(20000));
    expect(updated.labels[0]?.name).toBe(kept(60));
    expect(updated.fields[0]?.name).toBe(kept(80));
    expect(updated.fields[1]?.currency).toBe(kept(8).toUpperCase());
    expect(updated.fields[2]?.options?.[0]?.label).toBe(kept(80));
    expect(updated.views[0]?.name).toBe(kept(80));
    await updateCard({ db }, person, orgId, card.id, {
      title: raw(500),
      description: raw(20000),
      values: { d: raw(1000) },
      links: [{ kind: "mail", id: "msg", label: raw(120) }],
      checklist: [{ text: raw(300) }],
    });
    await addCardComment({ db }, person, orgId, card.id, raw(4000));
    const saved = await read();
    expect(saved.title).toBe(kept(500));
    expect(saved.description).toBe(kept(20000));
    expect(saved.values.d).toBe(kept(1000));
    expect(saved.checklist[0]?.text).toBe(kept(300));
    expect(saved.links[0]?.label).toBe(kept(120));
    expect(saved.comments.at(-1)?.text).toBe(kept(4000));
  }
});

test("687497144c: malformed identifiers must not silently resolve to a different target", async () => {
  const { db, person, orgId, board, card, read } = await workspace();
  for (const id of ["\0abc", "a\ud800", "\udfff", `${"x".repeat(199)}🦀`]) {
    await expect(updateCard({ db }, person, orgId, card.id, { links: [{ kind: "mail", id }] })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(
      updateBoard({ db }, person, orgId, board.id, {
        views: [{ id: "v", kind: "table", name: "V", filters: { nested: [`${id}\0`] } }],
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  }
  expect((await read()).links).toEqual([]);
});

const ids = ["__proto__", "constructor", "toString", "hasOwnProperty", "normal"];
const fields = ids.map((id) => ({ id, name: id, type: "number" as const }));
const record = <T>(value: T) => Object.fromEntries(ids.map((id) => [id, value]));

test("ce3fd49c06: every allowed field id survives values, activity, deletion, search and numeric totals", async () => {
  const { db, person, orgId, board, card, read } = await workspace();
  await updateBoard({ db }, person, orgId, board.id, { fields });
  for (const n of [0, 7, -4, null]) {
    await updateCard({ db }, person, orgId, card.id, { values: record(n) });
    const values = n === null ? {} : record(n);
    const saved = await read();
    expect(Object.keys(saved.values).sort()).toEqual(Object.keys(values).sort());
    expect(saved.values).toEqual(values);
    const { aggregations } = await getBoard(db, person, orgId, board.id);
    expect(aggregations.byStageKind.open.fields).toEqual(values);
    const list = aggregations.byList[card.listId];
    expect(list?.fields).toEqual(record({ sum: n ?? 0, avg: n, count: n === null ? 0 : 1 }));
    const matches = await searchBoardCards(db, person, orgId, board.id, { fieldFilters: record(String(n)) });
    expect(matches.total).toBe(n === null ? 0 : 1);
  }
  const events = (await listCardActivity(db, person, orgId, card.id)).items.filter((a) => a.kind === "values_changed");
  expect(events).toHaveLength(4);
  for (const [from, to] of [
    [null, 0],
    [0, 7],
    [7, -4],
    [-4, null],
  ])
    expect(events.map((a) => a.diff.fields)).toContainEqual(record({ from, to }));
  const missing = await searchBoardCards(db, person, orgId, board.id, {
    fieldFilters: { ["__proto__"]: "[object Object]" },
  });
  expect(missing.total).toBe(0);
});

test("ce3fd49c06: CSV headers that share names with object properties round trip as data", async () => {
  const { db, person, orgId, board } = await workspace();
  await updateBoard({ db }, person, orgId, board.id, { fields });
  const csv = `Title,${ids.join(",")}\nTeste,${ids.map(() => "5").join(",")}`;
  expect(await importBoardCsv({ db }, person, orgId, board.id, { csv, mapping: {} })).toEqual({
    created: 1,
    errors: [],
  });
  const current = await getBoard(db, person, orgId, board.id);
  expect(current.lists[0]?.cards.find((c) => c.title === "Teste")?.values).toEqual(record(5));
  const result = await exportBoardCsv(db, person, orgId, board.id);
  expect(result.csv).toContain(",5,5,5,5,5");
  expect(result.csv).not.toContain("[object Object]");
  expect(result.csv).not.toContain("function ");
});

test("ce3fd49c06: pruning is a projection of labels and fields, with constant queries for every batch size", async () => {
  const { db, person, orgId, board: other, card: untouched, read } = await workspace();
  const costs: number[] = [];
  const labels = ["a", "b", "c"].map((id) => ({ id, name: id, color: "red" }));
  const defs: schema.KanbanFieldDef[] = [
    { id: "__proto__", name: "Zero", type: "number" },
    { id: "ok", name: "Flag", type: "checkbox" },
    { id: "tags", name: "Tags", type: "multi_select", options: [{ id: "a", label: "A" }] },
    { id: "d", name: "D", type: "text" },
  ];
  await updateBoard({ db }, person, orgId, other.id, { labels, fields: defs });
  await updateCard({ db }, person, orgId, untouched.id, { labels: ["b"], values: { d: "other" } });
  const original = await read();
  for (const n of [1, 9, 65]) {
    const b = await createBoard({ db }, person, orgId, { name: String(n), lists: ["Lista"] });
    await updateBoard({ db }, person, orgId, b.id, { labels, fields: defs });
    const rows = await db
      .insert(schema.kanbanCards)
      .values(
        Array.from({ length: n }, (_, i) => ({
          orgId,
          boardId: b.id,
          listId: b.lists[0]?.id ?? "",
          title: String(i),
          position: i,
          createdByType: "person" as const,
          createdById: person.userId,
          archivedAt: i % 2 ? new Date() : null,
          labels: i % 3 === 1 ? ["a"] : ["c", "b", "a", "c"],
          values: { ["__proto__"]: 0, ok: false, tags: i % 2 ? [] : ["a"], ...(i % 4 === 2 ? {} : { d: "remove" }) },
        })),
      )
      .returning();
    const scoped = () => db.select().from(schema.kanbanCards).where(eq(schema.kanbanCards.boardId, b.id));
    const sorted = (items: typeof rows) => items.sort((a, b) => a.position - b.position);
    const { queries } = await countQueries(() =>
      updateBoard({ db }, person, orgId, b.id, {
        fields: defs.slice(0, 3),
        labels: labels.filter((l) => l.id !== "b"),
      }),
    );
    expect(queries).toBeGreaterThan(0);
    costs.push(queries);
    const projected = sorted(rows).map((row) => {
      const values = { ...row.values };
      delete values.d;
      return { ...row, labels: row.labels.filter((id) => id !== "b"), values };
    });
    expect(sorted(await scoped())).toEqual(projected);
    await updateBoard({ db }, person, orgId, b.id, { fields: [] });
    expect(sorted(await scoped())).toEqual(projected.map((row) => ({ ...row, values: {} })));
    await updateBoard({ db }, person, orgId, b.id, { labels: [] });
    expect(sorted(await scoped())).toEqual(projected.map((row) => ({ ...row, values: {}, labels: [] })));
    expect(await read()).toEqual(original);
  }
  expect(costs).toEqual(costs.map(() => costs[0] ?? 0));
});
