import { afterEach, expect, test } from "bun:test";
import { orgTopic } from "@dougbot/adapters";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import { product } from "@dougbot/ui/testing/property";
import {
  addCardComment,
  createBoard,
  createCard,
  createKanbanToolSource,
  createList,
  createOrganization,
  deleteCard,
  deleteCardComment,
  deleteList,
  exportBoardCsv,
  ForbiddenError,
  getBoard,
  getCard,
  importBoardCsv,
  KANBAN_LIMITS,
  listCardActivity,
  NotFoundError,
  searchBoardCards,
  sweepKanbanRoutineEvents,
  type ToolContext,
  updateBoard,
  updateCard,
  updateList,
  ValidationError,
  validateCardValues,
} from "../src";
import { addUser, type Fixture, setup } from "./fixtures";
import { channelRoutine } from "./routine-fixtures";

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
  return { fixture: f, db, person, bot, orgId: org.id, board, card, read, history };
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

test("6d66e6ce9c: reordering either level preserves relative order, compacts gaps and has bounded query cost", async () => {
  const { db, person, orgId, board, card } = await workspace();
  const lists = [card.listId],
    cards = [card.id];
  const costs = new Map<string, number[]>();
  async function measure<T>(op: string, fn: () => Promise<T>) {
    const { result, queries } = await countQueries(fn);
    costs.set(op, [...(costs.get(op) ?? []), queries]);
    return result;
  }
  for (const [i, position] of [undefined, 0, 1.9, 100, -3, 1, undefined].entries()) {
    const name = String(i);
    const list = await measure("list", () => createList({ db }, person, orgId, board.id, { name, position }));
    const added = await measure("card", () =>
      createCard({ db }, person, orgId, board.id, { listId: card.listId, title: name, position }),
    );
    const at = Math.min(cards.length, Math.max(0, Math.floor(position ?? cards.length)));
    expect([list.position, added.position]).toEqual([at, at]);
    lists.splice(at, 0, list.id);
    cards.splice(at, 0, added.id);
    const view = await getBoard(db, person, orgId, board.id);
    expect(view.lists.map((l) => l.id)).toEqual(lists);
    expect(view.lists.find((l) => l.id === card.listId)?.cards.map((c) => c.id)).toEqual(cards);
  }
  const erased = lists.find((id) => id !== card.listId);
  if (!erased) throw new Error("missing list");
  await deleteList({ db }, person, orgId, erased);
  await deleteCard({ db }, person, orgId, cards[0] ?? "");
  lists.splice(lists.indexOf(erased), 1);
  cards.shift();
  for (const at of [0, 2, 1, 99]) {
    const list = lists.pop() ?? "",
      item = cards.pop() ?? "";
    await updateList({ db }, person, orgId, list, { position: at });
    await updateCard({ db }, person, orgId, item, { position: at });
    lists.splice(at, 0, list);
    cards.splice(at, 0, item);
    const view = await getBoard(db, person, orgId, board.id);
    expect(view.lists.map((l) => [l.id, l.position])).toEqual(lists.map((id, i) => [id, i]));
    expect(view.lists.find((l) => l.id === card.listId)?.cards.map((c) => [c.id, c.position])).toEqual(
      cards.map((id, i) => [id, i]),
    );
  }
  for (const [level, counts] of costs)
    expect({ level, spread: Math.max(...counts) - Math.min(...counts) }).toEqual({ level, spread: 0 });
});

test("6d66e6ce9c: concurrent insertions reserve distinct list and card positions", async () => {
  const { db, person, orgId, board, card } = await workspace();
  const names = Array.from({ length: 6 }, (_, i) => String(i));
  const results = await Promise.allSettled(
    names.flatMap((name) => [
      createList({ db }, person, orgId, board.id, { name, position: 0 }),
      createCard({ db }, person, orgId, board.id, { listId: card.listId, title: name, position: 0 }),
    ]),
  );
  expect(results.filter((x) => x.status === "rejected").length).toBe(0);
  const view = await getBoard(db, person, orgId, board.id);
  const expected = Array.from({ length: 7 }, (_, i) => i);
  expect(view.lists.map((l) => l.position)).toEqual(expected);
  expect(view.lists.find((l) => l.id === card.listId)?.cards.map((c) => c.position)).toEqual(expected);
}, 30000);

test("ce3fd49c06 438db165c4: disjoint field patches and a move commute and record each transition once", async () => {
  const { db, person, orgId, board, card, read } = await workspace();
  const other = await createList({ db }, person, orgId, board.id, { name: "B" });
  await updateBoard({ db }, person, orgId, board.id, { fields });
  for (const [i, listId] of [other.id, card.listId].entries()) {
    const changes = ids.map((id) => ({ values: { [id]: i } }));
    const actions = [{ listId }, ...changes];
    await Promise.all(
      (i ? actions.reverse() : actions).map((patch) => updateCard({ db }, person, orgId, card.id, patch)),
    );
    const saved = await read();
    expect(saved.values).toEqual(record(i));
    expect(saved.listId).toBe(listId);
    const { items } = await listCardActivity(db, person, orgId, card.id);
    expect(items.filter((a) => a.kind === "moved")).toHaveLength(i + 1);
    expect(items.filter((a) => a.kind === "values_changed")).toHaveLength(ids.length * (i + 1));
  }
});

test("6d66e6ce9c: the last board slot is granted once for either cards or lists", async () => {
  const { db, person, orgId, board, card } = await workspace();
  const base = { orgId, boardId: board.id };
  await db
    .insert(schema.kanbanLists)
    .values(Array.from({ length: KANBAN_LIMITS.lists - 2 }, (_, i) => ({ ...base, position: i + 1, name: String(i) })));
  for (let i = 1; i < KANBAN_LIMITS.cards - 1; i += 250) {
    await db.insert(schema.kanbanCards).values(
      Array.from({ length: Math.min(250, KANBAN_LIMITS.cards - 1 - i) }, (_, j) => ({
        ...base,
        title: String(i + j),
        listId: card.listId,
        position: i + j,
        createdByType: "person" as const,
        createdById: person.userId,
      })),
    );
  }
  const addList = (name: string) => createList({ db }, person, orgId, board.id, { name });
  const addCard = (title: string) => createCard({ db }, person, orgId, board.id, { title, listId: card.listId });
  const admissions = [];
  for (const add of [addList, addCard]) {
    const settled = await Promise.allSettled([add("first"), add("second")]);
    admissions.push(settled.filter((r) => r.status === "fulfilled").length);
    for (const result of settled)
      if (result.status === "rejected") expect(result.reason).toBeInstanceOf(ValidationError);
  }
  expect(admissions).toEqual([1, 1]);
}, 30000);

test("6d66e6ce9c: a deleted item cannot be moved or removed a second time after waiting on its board", async () => {
  const { db, person, orgId, board, card } = await workspace();
  const list = await createList({ db }, person, orgId, board.id, { name: "B" });
  const removeCard = () => deleteCard({ db }, person, orgId, card.id);
  const removeList = () => deleteList({ db }, person, orgId, list.id);
  const editList = () => updateList({ db }, person, orgId, list.id, { position: 0 });
  const first = await Promise.allSettled([removeCard(), removeCard(), removeCard()]);
  const second = await Promise.allSettled([removeList(), removeList(), removeList(), editList()]);
  for (const [results, count] of [
    [first, 3],
    [second, 3],
  ] as const) {
    const removals = results.slice(0, count);
    expect(removals.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const result of results) if (result.status === "rejected") expect(result.reason).toBeInstanceOf(NotFoundError);
  }
  expect((await getBoard(db, person, orgId, board.id)).lists.map((l) => l.id)).toEqual([card.listId]);
});

test("96bcf9474d b34af7050e: CSV appends in input order behind archived cards, one history per accepted row, bounded SQL", async () => {
  const { db, person, orgId, board, card } = await workspace();
  const b = await createList({ db }, person, orgId, board.id, { name: "B", stageKind: "won" });
  await updateBoard({ db }, person, orgId, board.id, { fields });
  await updateCard({ db }, person, orgId, card.id, { archived: true });
  const costs: number[] = [];
  for (const size of [1, 5, 37]) {
    const rows = Array.from({ length: size }, (_, i) =>
      [`Deal ${size}.${i}`, i % 2 ? "B" : "Hoje", i, i % 4 === 3 ? "bad" : ""].join(","),
    );
    const csv = ["Nome,Lista,__proto__,Prazo", ...rows].join("\n");
    const { result, queries } = await countQueries(() => importBoardCsv({ db }, person, orgId, board.id, { csv }));
    costs.push(queries);
    expect(result.errors.map((e) => e.row)).toEqual(rows.flatMap((_, i) => (i % 4 === 3 ? [i + 1] : [])));
    expect(result.created).toBe(size - Math.floor(size / 4));
    const view = await getBoard(db, person, orgId, board.id, { includeArchived: true });
    const history = await db
      .select()
      .from(schema.kanbanCardActivity)
      .where(eq(schema.kanbanCardActivity.boardId, board.id));
    expect(view.lists[0]?.cards[0]?.id).toBe(card.id);
    for (const list of view.lists) {
      expect(list.cards.map((c) => c.position)).toEqual(list.cards.map((_, i) => i));
      const added = list.cards.filter((c) => c.title.startsWith(`Deal ${size}.`));
      const indices = rows.flatMap((_, i) => (i % 4 !== 3 && i % 2 === Number(list.id === b.id) ? [i] : []));
      expect(added.map((c) => [c.title, c.values[ids[0] ?? ""]])).toEqual(indices.map((i) => [`Deal ${size}.${i}`, i]));
      for (const c of added)
        expect(history.filter((h) => h.cardId === c.id)).toMatchObject([
          {
            kind: "created",
            actorId: person.userId,
            actorType: "person",
            diff: { listId: list.id, listName: list.name, stageKind: list.stageKind ?? null },
          },
        ]);
    }
  }
  expect(Math.max(...costs)).toBeLessThanOrEqual(14);
});

test("438db165c4: imported cards trigger routines in CSV order with their own ids, excluding rejected rows", async () => {
  const { fixture, db, person, orgId, board } = await workspace();
  const routine = await channelRoutine(fixture, { trigger: { type: "event", event: "kanban.card_created" } });
  for (const name of ["A", "B"]) {
    const csv = `Title,Due\n${name},\nBad,not-a-day\n${name} next,2028-02-29`;
    const result = await importBoardCsv({ db }, person, orgId, board.id, { csv });
    expect(result.created).toBe(2);
    const cards = (await getBoard(db, person, orgId, board.id)).lists[0]?.cards.slice(1) ?? [];
    expect(cards).toHaveLength(name === "A" ? 2 : 4);
    const runs = await db.select().from(schema.routineRuns).where(eq(schema.routineRuns.routineId, routine.id));
    expect(runs).toHaveLength(1);
    expect(runs[0]?.event).toMatchObject({
      type: "kanban.card_created",
      dedupeKeys: cards.map((c) => `kanban.card_created:${c.id}`),
      events: cards.map(({ title, id, listId, due }) => ({ title, cardId: id, listId, boardId: board.id, due })),
    });
  }
});
test("96bcf9474d: deleting any sibling closes the gap before the next drag", async () => {
  const { db, person, orgId, board, card } = await workspace();
  for (const name of ["B", "C", "D"]) {
    await createList({ db }, person, orgId, board.id, { name });
    await createCard({ db }, person, orgId, board.id, { title: name, listId: card.listId });
  }
  for (const index of [2, 1, 1]) {
    const before = await getBoard(db, person, orgId, board.id);
    await deleteList({ db }, person, orgId, before.lists[index]?.id ?? "");
    await deleteCard({ db }, person, orgId, before.lists[0]?.cards[index - 1]?.id ?? "");
    const after = await getBoard(db, person, orgId, board.id);
    for (const table of [schema.kanbanCards, schema.kanbanLists]) {
      const stored = await db
        .select({ p: table.position })
        .from(table)
        .where(eq(table.boardId, board.id))
        .orderBy(table.position);
      expect(stored.map((r) => r.p)).toEqual(stored.map((_, i) => i));
    }
    for (const siblings of [after.lists, after.lists[0]?.cards ?? []])
      expect(siblings.map((c) => c.position)).toEqual(siblings.map((_, i) => i));
  }
});

test("438db165c4 ce3fd49c06: only open, unfinished, unarchived cards notify once per due or stale window", async () => {
  const { fixture, db, person, orgId, board, card } = await workspace();
  for (const event of ["kanban.card_due_soon", "kanban.card_stale"] as const)
    await channelRoutine(fixture, { trigger: { type: "event", event } });
  for (const stageKind of ["won", "lost", "open", null] as const) {
    const { id: listId } = await createList({ db }, person, orgId, board.id, { name: stageKind ?? "Plain", stageKind });
    for (const done of [false, true])
      for (const archived of [false, true])
        await createCard({ db }, person, orgId, board.id, { listId, title: "Lead", done, archived, due: "2029-01-02" });
  }
  await deleteCard({ db }, person, orgId, card.id);
  await db
    .update(schema.kanbanCards)
    .set({ stageEnteredAt: new Date("2028-12-01") })
    .where(eq(schema.kanbanCards.boardId, board.id));
  const sweep = () => sweepKanbanRoutineEvents({ db }, { now: new Date("2029-01-01T23:59:59Z") });
  expect(await sweep()).toEqual({ dueSoon: 2, stale: 2 });
  expect(await sweep()).toEqual({ dueSoon: 0, stale: 0 });
});

test("96bcf9474d: concurrent CSV batches share remaining capacity and count archived cards", async () => {
  const { db, person, orgId, board, card } = await workspace();
  const remaining = 5;
  await db.execute(sql`insert into kanban_cards (id,org_id,board_id,list_id,position,title,created_by_type,created_by_id,archived_at)
    select gen_random_uuid(),${orgId},${board.id},${card.listId},n+3,'History','person',${person.userId},now()
    from generate_series(1,${KANBAN_LIMITS.cards - remaining - 1}::int) as n`);
  const batches = await Promise.all(
    ["A", "B"].map((name) =>
      importBoardCsv({ db }, person, orgId, board.id, { csv: `Title\n${name}1\n${name}2\n${name}3` }),
    ),
  );
  expect(batches.map((b) => b.created).sort()).toEqual([2, 3]);
  expect(batches.flatMap((b) => b.errors).map((e) => e.row)).toEqual([3]);
  const positions = await db
    .select({ p: schema.kanbanCards.position })
    .from(schema.kanbanCards)
    .where(eq(schema.kanbanCards.boardId, board.id))
    .orderBy(schema.kanbanCards.position);
  expect(positions.map((c) => c.p)).toEqual(Array.from({ length: KANBAN_LIMITS.cards }, (_, i) => i));
}, 30000);

test("ce3fd49c06: bad CRM references are local to the row and an empty import leaves the board untouched", async () => {
  const { db, person, orgId, board } = await workspace();
  const before = await updateBoard({ db }, person, orgId, board.id, {
    fields: [
      { type: "person", id: "u", name: "Person" },
      { type: "contact", id: "c", name: "Contact" },
    ],
  });
  const bad = ["Invalid,missing,", "Unknown,,bad", `Missing,,${Bun.randomUUIDv7()}`];
  const run = (rows: string[]) =>
    importBoardCsv({ db }, person, orgId, board.id, { csv: ["Title,Person,Contact", ...rows].join("\n") });
  expect((await run(bad)).errors.map((e) => e.row)).toEqual([1, 2, 3]);
  expect(await getBoard(db, person, orgId, board.id)).toEqual(before);
  for (const i of [0, 1, 2, 3]) {
    const rows = [...bad];
    rows.splice(i, 0, `Valid,${person.userId},`);
    const result = await run(rows);
    expect(result.created).toBe(1);
    expect(result.errors.map((e) => e.row)).toEqual([1, 2, 3, 4].filter((r) => r !== i + 1));
  }
});

test("96bcf9474d ce3fd49c06: a combined move records every transition in one insert regardless of the changed fields", async () => {
  const { db, person, orgId, board, card } = await workspace();
  const other = await createList({ db }, person, orgId, board.id, { name: "Other" });
  await updateBoard({ db }, person, orgId, board.id, { fields });
  for (const archived of [true, false]) {
    const plain = await countQueries(() => updateCard({ db }, person, orgId, card.id, { listId: other.id }));
    const combined = await countQueries(() =>
      updateCard({ db }, person, orgId, card.id, {
        listId: card.listId,
        archived,
        done: archived,
        title: String(archived),
        values: record(Number(archived)),
        links: archived ? [{ kind: "mail", id: "m1" }] : [],
      }),
    );
    const { items } = await listCardActivity(db, person, orgId, card.id);
    const kinds = items.map((a) => a.kind);
    const count = archived ? 1 : 2;
    expect(kinds.filter((k) => k === "moved")).toHaveLength(2 * count);
    expect(kinds.filter((k) => k === "updated")).toHaveLength(count);
    expect(kinds.filter((k) => k === "values_changed")).toHaveLength(count);
    expect(kinds).toContain(archived ? "archived" : "restored");
    expect(kinds).toContain(archived ? "linked" : "unlinked");
    // Changing the title also checks subscribers to card_updated.
    expect(combined.queries).toBe(plain.queries + 1);
  }
});

test("ce3fd49c06: a private board broadcasts one refresh per nonempty import, none for denied or invalid rows", async () => {
  const { fixture, db, person, bot, orgId, board } = await workspace();
  await updateBoard({ db }, person, orgId, board.id, { audience: { mode: "owner" } });
  const events: unknown[] = [];
  fixture.pubsub.subscribe(orgTopic(orgId), (e) => events.push(e));
  for (const n of [1, 3, 12]) {
    const csv = ["Nome,Due", ...Array.from({ length: n }, (_, i) => `T${i},`)].join("\n");
    const run = (actor: typeof person | typeof bot, csv: string) =>
      importBoardCsv(fixture, actor, orgId, board.id, { csv });
    await expect(run(bot, csv)).rejects.toBeInstanceOf(ForbiddenError);
    expect((await run(person, csv.replace(/,$/gm, ",invalid"))).created).toBe(0);
    expect(events).toHaveLength(0);
    expect((await run(person, csv)).created).toBe(n);
    expect(events.splice(0)).toEqual([{ type: "org.broadcast", orgId, event: { type: "kanban.changed" } }]);
  }
});

test("ce3fd49c06: every page is a slice of the same stable order, including ties, missing values and past the end", async () => {
  const { db, person, orgId, board, card } = await workspace();
  const second = await createList({ db }, person, orgId, board.id, { name: "B", stageKind: "won" });
  await deleteCard({ db }, person, orgId, card.id);
  const items = Array.from({ length: 12 }, (_, i) => ({
    id: Bun.randomUUIDv7(),
    orgId,
    boardId: board.id,
    listId: i % 2 ? second.id : card.listId,
    position: Math.floor(i / 2),
    title: ["C", "Á", "D"][i % 3] ?? "",
    createdById: person.userId,
    createdByType: person.type,
    due: i % 4 === 0 ? null : `2029-01-0${(i % 3) + 1}`,
    values: Object.fromEntries<number>(i % 3 === 0 ? [] : [["__proto__", i % 4 === 1 ? 10 : 2]]),
    labels: i % 2 ? ["ok"] : [],
    members: i % 3 ? [{ type: person.type, id: person.userId }] : [],
    createdAt: new Date(1000 * i),
    updatedAt: new Date((12 - i) * 1000),
    stageEnteredAt: new Date((i % 5) * 1000),
  }));
  await db.insert(schema.kanbanCards).values([...items].reverse());
  for (const sortBy of [
    "position",
    "title",
    "due",
    "field:__proto__",
    "field:constructor",
    "updatedAt",
    "stageEnteredAt",
    "createdAt",
    "other",
  ]) {
    for (const sortDir of ["asc", "desc"] as const) {
      const dir = sortDir === "asc" ? 1 : -1;
      const key = (c: (typeof items)[number]) => {
        switch (sortBy) {
          case "title":
            return c.title;
          case "due":
            return c.due;
          case "field:__proto__":
            return Object.entries(c.values)[0]?.[1];
          case "field:constructor":
            return null;
          case "createdAt":
          case "updatedAt":
          case "stageEnteredAt":
            return c[sortBy].getTime();
          default:
            return (c.listId === second.id ? 6 : 0) + c.position;
        }
      };
      const expected = [...items]
        .sort((a, b) => {
          const x = key(a),
            y = key(b);
          if (x == null || y == null) return Number(x == null) - Number(y == null);
          return dir * (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y)));
        })
        .map((c) => c.id);
      for (const offset of [0, 5, 10, 12, 100]) {
        const got = await searchBoardCards(db, person, orgId, board.id, { sortBy, sortDir, limit: 5, offset });
        expect([got.cards.map((c) => c.id), got.total, got.hasMore]).toEqual([
          expected.slice(offset, offset + 5),
          12,
          offset + 5 < 12,
        ]);
      }
    }
  }
  for (const member of [true, false])
    for (const label of [true, false]) {
      const found = await searchBoardCards(db, person, orgId, board.id, {
        memberId: member ? person.userId : undefined,
        label: label ? "ok" : undefined,
        sortBy: "createdAt",
      });
      const wanted = items.filter((_, i) => (!member || i % 3 !== 0) && (!label || i % 2 === 1));
      expect(found.cards.map((c) => c.id)).toEqual(wanted.map((c) => c.id));
    }
  await updateList({ db }, person, orgId, card.listId, { staleAfterHours: 1 });
  await updateList({ db }, person, orgId, second.id, { staleAfterHours: 1 });
  for (const [i, row] of items.entries()) {
    await db
      .update(schema.kanbanCards)
      .set({
        archivedAt: i % 5 === 0 ? new Date() : null,
        done: i % 4 === 0,
        values: { ...row.values, note: "MiXeD", tags: i % 3 ? ["Blue", "Red"] : ["blue"] },
      })
      .where(eq(schema.kanbanCards.id, row.id));
  }
  for (const archived of [false, true])
    for (const staleOnly of [false, true]) {
      const available = items.filter(
        (_, i) => archived === (i % 5 === 0) && (!staleOnly || (!archived && i % 4 !== 0 && i % 2 === 0)),
      );
      const filters: (Record<string, string> | undefined)[] = [
        undefined,
        { note: "mixed", tags: "Blue" },
        { ["__proto__"]: "10" },
      ];
      for (const fieldFilters of filters) {
        const expected = available.filter(
          (c) =>
            !fieldFilters ||
            (Object.hasOwn(fieldFilters, "tags") ? c.members.length > 0 : Object.values(c.values).includes(10)),
        );
        const got = await searchBoardCards(db, person, orgId, board.id, {
          archived,
          staleOnly,
          fieldFilters,
          sortBy: "createdAt",
        });
        expect(got.cards.map((c) => c.id)).toEqual(expected.map((c) => c.id));
        expect(got.total).toBe(expected.length);
      }
    }
}, 30000);

test("ce3fd49c06: literal punctuation only matches cards containing it", async () => {
  const { db, person, orgId, board, card } = await workspace();
  for (const q of ["%", "_", "\\", "a_b", "c%d", "\\%"]) {
    const special = await createCard({ db }, person, orgId, board.id, {
      title: "Match",
      description: `Before ${q} after`,
      listId: card.listId,
    });
    const result = await searchBoardCards(db, person, orgId, board.id, { q });
    expect(result.cards.map((c) => c.id)).toEqual([special.id]);
    await deleteCard({ db }, person, orgId, special.id);
  }
});

test("ce3fd49c06: agent search and details read just the page, retain labels and deny private boards", async () => {
  const { fixture, db, person, orgId, board, card } = await workspace();
  const ctx = { db, orgId, agentId: fixture.agent.id, channelId: fixture.general.id, runId: "" } as ToolContext;
  const tools = await createKanbanToolSource({}).tools(ctx);
  await updateBoard({ db }, person, orgId, board.id, {
    labels: [{ id: "l", name: "Team", color: "red" }],
    fields: [{ id: "v", name: "Revenue", type: "number" }],
  });
  await updateCard({ db }, person, orgId, card.id, { labels: ["l"], values: { v: 42 } });
  await addCardComment({ db }, person, orgId, card.id, "A comment");
  await createCard({ db }, person, orgId, board.id, { listId: card.listId, title: "Other" });
  for (const mode of ["everyone", "owner"] as const) {
    await updateBoard({ db }, person, orgId, board.id, { audience: { mode } });
    for (const name of ["get_board_card", "search_board_cards"]) {
      const tool = tools.find((t) => t.name === name);
      if (!tool) throw Error(name);
      const detail = name === "get_board_card";
      const { result, queries } = await countQueries(() =>
        tool.execute(detail ? { card_id: card.id } : { board_id: board.id, limit: 1 }, ctx),
      );
      if (mode === "owner") {
        expect(result.isError).toBe(true);
        for (const word of ["Team", "Revenue", card.title, "A comment"]) expect(result.content).not.toContain(word);
      } else {
        for (const word of ["Team", "Revenue", card.title]) expect(result.content).toContain(word);
        expect(result.content).not.toContain("Other");
        if (detail) expect(result.content).toContain("A comment");
        else expect(result.data).toMatchObject({ total: 2, hasMore: true });
        expect(queries).toBeLessThanOrEqual(3);
      }
    }
  }
});

// ce3fd49c06 b34af7050e. Resolve custom fields inside this workspace, without sharing verdicts across imports.
test("board CSV references: unknown, malformed and foreign values fail only their own rows", async () => {
  const { db, person, orgId, board, card, read } = await workspace();
  const stranger = await addUser(db, "stranger");
  const { organization: other } = await createOrganization(db, stranger.id, { name: "Other" });
  const local = "abbacafe-1234-4321-9234-000000000001";
  const foreign = "abbacafe-1234-4321-9234-000000000002";
  await db.insert(schema.crmContacts).values([
    { orgId, id: local, name: "Local" },
    { orgId: other.id, id: foreign, name: "Foreign" },
  ]);
  await updateBoard({ db }, person, orgId, board.id, {
    fields: [
      { type: "contact", id: "__proto__", name: "Client" },
      { type: "person", id: "constructor", name: "Person" },
      { type: "date", id: "date", name: "Day" },
    ],
  });
  const mapping = { Buyer: "__proto__", Owner: "constructor" };
  const run = (rows: string[]) =>
    importBoardCsv({ db }, person, orgId, board.id, { csv: ["Title,Buyer,Owner,Day", ...rows].join("\n"), mapping });
  const cases = [
    ...product(
      [local, local.toUpperCase(), foreign, "broken", ""],
      [person.userId, person.userId.toUpperCase(), stranger.id, ""],
      ["", "bad"],
    ),
  ];
  const lines = cases.map(([contact, user, date], i) => [String(i), contact, user, date].join(","));
  const valid = cases.map(
    ([contact, user, date]) =>
      (!contact || contact.toLowerCase() === local) && (!user || user === person.userId) && !date,
  );
  for (const order of [lines.map((_, i) => i), lines.map((_, i) => i).reverse()]) {
    const result = await run(order.map((i) => lines[i] ?? ""));
    expect(result.errors.map((e) => e.row)).toEqual(order.flatMap((i, k) => (valid[i] ? [] : [k + 1])));
    expect(result.created).toBe(valid.filter(Boolean).length);
  }
  const saved = (await getBoard(db, person, orgId, board.id)).lists[0]?.cards.slice(1) ?? [];
  for (const row of saved) {
    const [contact, user] = cases[Number(row.title)] ?? [];
    expect(row.values).toEqual({ ...(contact && { ["__proto__"]: local }), ...(user && { constructor: user }) });
  }
  await updateCard({ db }, person, orgId, card.id, { values: { ["__proto__"]: local.toUpperCase() } });
  expect((await read()).values).toEqual({ ["__proto__"]: local });
  await db.delete(schema.crmContacts).where(eq(schema.crmContacts.id, local));
  expect((await run([lines[0] ?? ""])).created).toBe(0);
  await updateCard({ db }, person, orgId, card.id, { values: { constructor: person.userId } });
  expect((await read()).values).toEqual({ ["__proto__"]: local, constructor: person.userId });
});

test("board CSV references: SQL cost depends on reference kinds, not row or distinct id counts", async () => {
  const { db, person, orgId, board } = await workspace();
  const local = "abbacafe-1234-4321-9234-000000000003";
  await db.insert(schema.crmContacts).values({ orgId, id: local, name: "Customer" });
  await updateBoard({ db }, person, orgId, board.id, {
    fields: [
      { type: "person", id: "u", name: "User" },
      { type: "contact", id: "c", name: "Client" },
    ],
  });
  for (const n of [2, 33, KANBAN_LIMITS.csvRows]) {
    const rows = Array.from({ length: n }, (_, i) =>
      [`row ${i}`, person.userId, i % 2 ? Bun.randomUUIDv7() : local].join(","),
    );
    const csv = ["Title,User,Client", ...rows].join("\n");
    const { queries, result } = await countQueries(() => importBoardCsv({ db }, person, orgId, board.id, { csv }));
    expect(result.errors.map((e) => e.row)).toEqual(rows.flatMap((_, i) => (i % 2 ? [i + 1] : [])));
    expect(result.created).toBe(Math.ceil(n / 2));
    expect(queries).toBeGreaterThan(0);
    expect(queries).toBeLessThanOrEqual(16);
  }
});

test("board CSV references: field errors take precedence over directory checks, and people over contacts", async () => {
  const { db, person, orgId, board } = await workspace();
  await updateBoard({ db }, person, orgId, board.id, {
    fields: [
      { type: "contact", id: "c", name: "Client" },
      { type: "person", id: "u", name: "User" },
      { type: "date", id: "d", name: "Day" },
    ],
  });
  const unknown = Bun.randomUUIDv7();
  const rows = [
    "Title,Client,User,Day,Due",
    `ok,${unknown},missing,,bad`,
    `ok,${unknown},missing,bad,`,
    `ok,broken,missing,bad,`,
    `ok,,nul\0id,,`,
    ",broken,missing,bad,",
  ];
  const result = await importBoardCsv({ db }, person, orgId, board.id, { csv: rows.join("\n") });
  expect(result.errors.map((e) => e.message)).toEqual([
    "Person field references non-member user",
    "A due date is a day, YYYY-MM-DD",
    "Contact field references unknown CRM contact",
    'Field "User" requires a user id',
    "Missing card title",
  ]);
  expect(result.created).toBe(0);
});

test("board CSV references: protected text survives export and reimport in all board text columns", async () => {
  const { db, person, orgId } = await workspace();
  const signs = ["=", "+", "-", "@"];
  const lists = ["Inbox", ...signs.map((s) => `${s}List`)];
  const defs = signs.map((s, i) => ({ name: `${s}Field`, id: `f${i}`, type: "text" as const }));
  const board = await createBoard({ db }, person, orgId, { name: "Round trip", lists, fields: defs });
  for (const [i, s] of signs.entries()) {
    await createCard({ db }, person, orgId, board.id, {
      listId: board.lists[i + 1]?.id ?? "",
      title: `${s}Title`,
      description: `${s}Line, 1\nLine 2`,
      values: Object.fromEntries(defs.map((f) => [f.id, `${s}Text`])),
    });
  }
  const { csv } = await exportBoardCsv(db, person, orgId, board.id);
  for (const s of signs)
    for (const suffix of ["Title", "Line", "List", "Field", "Text"]) expect(csv).toContain(`'${s}${suffix}`);
  expect(await importBoardCsv({ db }, person, orgId, board.id, { csv })).toEqual({ created: 4, errors: [] });
  const copy = await getBoard(db, person, orgId, board.id);
  expect(copy.lists.map((l) => l.cards.length)).toEqual([0, 2, 2, 2, 2]);
  for (const list of copy.lists.slice(1)) {
    const [first, second] = list.cards.map(({ title, description, values }) => ({ title, description, values }));
    expect(first).toEqual(second);
  }
});

test("board CSV references: card links and members preserve first occurrences within their distinct limits", async () => {
  const { db, person, orgId, board, card, bot, read } = await workspace();
  const issues = await db
    .insert(schema.issues)
    .values(
      Array.from({ length: KANBAN_LIMITS.links }, (_, i) => ({
        orgId,
        title: String(i),
        number: 1000 + i,
        createdByType: "person",
        createdById: person.userId,
      })),
    )
    .returning({ id: schema.issues.id });
  const links = issues.map(({ id }, i) => ({
    kind: "issue" as const,
    id: i % 2 ? id : id.toUpperCase(),
    label: String(i),
  }));
  const self = { type: "person" as const, id: person.userId },
    agent = { type: "agent" as const, id: bot.agentId };
  const missing = Array.from({ length: KANBAN_LIMITS.members - 1 }, (_, i) => ({
    type: "person" as const,
    id: String(i),
  }));
  for (const prefix of [[], missing]) {
    const members = [self, self, ...prefix, agent, self, agent];
    const updated = await updateCard({ db }, person, orgId, card.id, { members });
    expect(updated.members).toEqual(prefix.length ? [self] : [self, agent]);
  }
  const costs = [];
  for (const n of [1, 8, 20]) {
    const requested = links.slice(0, n);
    const { result, queries } = await countQueries(() =>
      updateCard({ db }, person, orgId, card.id, { links: requested }),
    );
    expect(result.links).toEqual(requested);
    costs.push(queries);
  }
  const first = links[0];
  if (!first) throw new Error("Missing issue fixture");
  const compact = { ...first, id: first.id.replaceAll("-", "") };
  expect((await updateCard({ db }, person, orgId, card.id, { links: [compact] })).links).toEqual([compact]);
  const dupes = Array.from({ length: KANBAN_LIMITS.links }, (_, i) => ({ ...first, label: String(i) }));
  const bad = { kind: "issue" as const, id: Bun.randomUUIDv7() };
  await updateCard({ db }, person, orgId, card.id, { links: [...dupes, bad] });
  expect((await read()).links).toEqual([first]);
  await expect(updateCard({ db }, person, orgId, card.id, { links: [first, bad] })).rejects.toBeInstanceOf(
    ValidationError,
  );
  await expect(
    updateCard({ db }, person, orgId, card.id, { links: [{ ...first, kind: "whatsapp" }] }),
  ).rejects.toBeInstanceOf(ValidationError);
  expect((await read()).boardId).toBe(board.id);
  expect(Math.max(...costs) - Math.min(...costs)).toBeLessThanOrEqual(1);
});

test("board CSV references: option ids precede folded labels and multiple choices keep first occurrence order", async () => {
  const { db, orgId } = await workspace();
  const options = [
    { id: "a", label: "blue" },
    { id: "blue", label: "green" },
    { id: "c", label: "GREEN" },
  ];
  const defs: schema.KanbanFieldDef[] = [
    { type: "select", name: "One", id: "one", options },
    { type: "multi_select", name: "Many", id: "many", options },
  ];
  const names = new Map([
    ["blue", "blue"],
    [" BLUE ", "a"],
    ["a", "a"],
    ["green", "blue"],
    ["c", "c"],
  ]);
  const entries = [...names.entries()];
  for (const [[a, x], [b, y]] of product(entries, entries)) {
    const patch = { one: a, many: [b, a, b, a] };
    const { queries, result } = await countQueries(() => validateCardValues(db, orgId, defs, patch));
    expect(result).toEqual({ one: x, many: x === y ? [x] : [y, x] });
    expect(queries).toBe(0);
  }
  for (const many of [[null], [1], ["a", "missing"], "a"]) {
    await expect(validateCardValues(db, orgId, defs, { many })).rejects.toBeInstanceOf(ValidationError);
  }
});
