import { expect, test } from "bun:test";
import { compareKanbanValue } from "@dougbot/ui/kanban";
import { createRequester } from "../src/api/http";
import { createCrmApi } from "../src/crm/api";
import { createKanbanApi } from "../src/kanban/api";
import { cardOf, deleteCardIn, insertCardIn, moveCardIn, patchCardIn } from "../src/kanban/lib";
import type { KanbanBoard } from "../src/kanban/types";

const created = { createdAt: "2026-01-01", updatedAt: "2026-01-01", createdBy: { type: "person" as const, id: "p" } };
function boardWith(size: number): KanbanBoard {
  return {
    ...created,
    id: "board",
    name: "B",
    description: "",
    labels: [],
    lists: [0, 1, 2].map((position) => ({
      id: String(position),
      name: "List",
      position,
      cards: Array.from({ length: position === 2 ? 0 : size }, (_, i) => ({
        ...created,
        id: `${position}-${i}`,
        listId: String(position),
        position: i,
        boardId: "board",
        title: "Card",
        description: "",
        due: null,
        labels: [],
        members: [],
        checklist: [],
        comments: [],
        done: false,
        values: { keep: 1 },
        stageEnteredAt: created.createdAt,
      })),
    })),
  };
}

test("a move cannot lose a card to a missing list, duplicate it or rewrite a third list", () => {
  for (const size of [1, 2, 7]) {
    const board = boardWith(size);
    const original = structuredClone(board);
    for (const list of board.lists)
      for (const card of list.cards) {
        expect(moveCardIn(board, card.id, "gone", 0)).toBe(board);
        for (const to of board.lists)
          for (const gap of [undefined, -1, 0, 1, size - 1, size, size + 1]) {
            const next = moveCardIn(board, card.id, to.id, gap);
            for (const l of board.lists) {
              const result = next.lists[l.position];
              if (l !== list && l !== to) expect(result).toBe(l);
              const ids = l.cards.map((c) => c.id).filter((k) => k !== card.id);
              if (l === to) ids.splice(Math.max(gap ?? ids.length, 0), 0, card.id);
              expect(result?.cards.map((c) => c.id)).toEqual(ids);
              expect(result?.cards.every((c, i) => c.position === i && c.listId === l.id)).toBe(true);
            }
            expect(cardOf(next, card.id)?.stageEnteredAt === card.stageEnteredAt).toBe(list === to);
          }
      }
    expect(board).toEqual(original);
  }
});

test("editing, archiving and moving preserve untouched data and the cached board", () => {
  const board = boardWith(5);
  const original = structuredClone(board);
  expect(patchCardIn(board, "missing", { title: "ignored" })).toBe(board);
  for (const list of board.lists)
    for (const card of list.cards) {
      for (const archived of [false, true]) {
        const edited = patchCardIn(board, card.id, {
          title: "Changed",
          archived,
          values: { x: 2 },
          checklist: [{ text: "First" }],
        });
        if (archived) expect(cardOf(edited, card.id)).toBeUndefined();
        else
          expect(cardOf(edited, card.id)).toMatchObject({
            title: "Changed",
            values: { x: 2, keep: 1 },
            archivedAt: null,
            checklist: [{ text: "First", id: "new-0", done: false }],
          });
        for (const other of board.lists) if (other !== list) expect(edited.lists[other.position]).toBe(other);
      }
      const combined = patchCardIn(board, card.id, { listId: "2", done: true, values: { x: 2 } });
      expect(combined.lists[2]?.cards[0]).toMatchObject({
        id: card.id,
        listId: "2",
        done: true,
        values: { keep: 1, x: 2 },
      });
    }
  expect(board).toEqual(original);
});

test("96bcf9474d ce3fd49c06: moving before a visible card commutes with hiding archived siblings", () => {
  const full = boardWith(4);
  for (const list of full.lists) list.cardCount = list.cards.length;
  for (let mask = 0; mask < 256; mask++) {
    const visible = (id: string) => !(mask & (1 << (4 * Number(id[0]) + Number(id[2]))));
    const project = (b: KanbanBoard) =>
      b.lists.map((l) => l.cards.filter((c) => visible(c.id)).map((c) => [c.id, c.position]));
    const active = { ...full, lists: full.lists.map((l) => ({ ...l, cards: l.cards.filter((c) => visible(c.id)) })) };
    for (const card of active.lists[0]?.cards ?? [])
      for (const list of active.lists.slice(0, 2))
        for (const next of [...list.cards, undefined]) {
          if (next === card) continue;
          const gap = next
            ? next.position - Number(list.id === card.listId && card.position < next.position)
            : undefined;
          const expected = full.lists.map((l) => {
            const ids = l.cards.map((c) => c.id).filter((id) => id !== card.id);
            if (l.id === list.id) ids.splice(next ? ids.indexOf(next.id) : ids.length, 0, card.id);
            return ids.flatMap((id, position) => (visible(id) ? [[id, position]] : []));
          });
          expect(project(moveCardIn(active, card.id, list.id, gap))).toEqual(expected);
        }
  }
});

test("archiving retains a slot, deleting closes it, and new cards append beyond hidden siblings", () => {
  for (const n of [1, 3, 7]) {
    const board = boardWith(n);
    const list = board.lists[0];
    if (!list) throw Error("missing list");
    for (const card of list.cards) {
      expect(patchCardIn(board, card.id, { listId: list.id }).lists[0]?.cards).toEqual(list.cards);
      const archived = patchCardIn(board, card.id, { archived: true }).lists[0];
      const deleted = deleteCardIn(board, card.id).lists[0];
      if (!archived || !deleted) throw Error("missing list");
      expect(archived.cards.map((c) => c.id)).toEqual(deleted.cards.map((c) => c.id));
      for (const [target, expected] of [
        [archived, n],
        [deleted, n - 1],
      ] as const) {
        expect(target.cardCount).toBe(expected);
        const appended = insertCardIn(target, card);
        expect(appended.cards.at(-1)?.position).toBe(expected);
        expect(appended.cardCount).toBe(expected + 1);
      }
    }
  }
});

test("field comparisons remain transitive across changes of type, with missing values last", () => {
  const values = [2, 10, "11", -3, 0, "2", "10", "", true, false, ["B", "A"], ["A"], undefined, null];
  for (const dir of [1, -1]) {
    const cmp = (a: unknown, b: unknown) => compareKanbanValue(a, b, dir);
    for (const a of values) {
      if (a != null) expect(cmp(a, null)).toBeLessThan(0);
      for (const b of values) {
        expect(Math.sign(cmp(a, b)) === -Math.sign(cmp(b, a))).toBe(true);
        for (const c of values) {
          if (cmp(a, b) <= 0 && cmp(b, c) <= 0) expect(cmp(a, c)).toBeLessThanOrEqual(0);
        }
      }
    }
  }
});

test("board and CRM URLs keep false and zero, encode fields once and exclude unrelated state", async () => {
  let url = "";
  const request = createRequester({
    fetch: async (input) => {
      url = input;
      return Response.json({});
    },
  });
  const boards = createKanbanApi(request),
    crm = createCrmApi(request);
  const params = () => Object.fromEntries(new URL(url, "https://example.test").searchParams);
  for (const archived of [false, true, undefined]) {
    for (const q of ["", "A & B=1+2", "Á：%_"]) {
      const shared = { q, archived, offset: 0, limit: 10, extra: "unexpected" };
      const expected = {
        q,
        offset: "0",
        limit: "10",
        ...(archived === undefined ? {} : { archived: String(archived) }),
      };
      await crm.listCompanies("org", shared);
      expect(params()).toEqual(expected);
      await crm.listContacts("org", { ...shared, tag: q });
      expect(params()).toEqual({ ...expected, tag: q });
      await boards.cardActivity("org", "card", shared);
      expect(params()).toEqual({ offset: "0", limit: "10" });
      const filters: (Record<string, string> | undefined)[] = [undefined, {}, { ["__proto__"]: q }];
      for (const fieldFilters of filters) {
        await boards.searchCards("org", "board", { ...shared, done: false, staleOnly: true, fieldFilters });
        expect(params()).toEqual({
          ...expected,
          done: "false",
          staleOnly: "true",
          ...(fieldFilters && Object.keys(fieldFilters).length ? { fieldFilters: JSON.stringify(fieldFilters) } : {}),
        });
      }
    }
  }
});
