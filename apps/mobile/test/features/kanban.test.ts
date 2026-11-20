import { describe, expect, test } from "bun:test";
import { KANBAN_COLORS, KANBAN_TEMPLATES, type KanbanBoard, type KanbanCard } from "@dougbot/client";
import {
  cardSteps,
  cleanName,
  columnAt,
  columnWidth,
  contrastOf,
  dayDate,
  dueText,
  faceOf,
  kanbanCardHref,
  kanbanHref,
  labelHex,
  labelInk,
  labelsOn,
  listSteps,
  newestFirst,
  placeOf,
  templateInput,
  toggled,
  toggledMember,
} from "../../src/features/kanban/logic";

const card = (id: string, listId: string, position: number): KanbanCard => ({
  id,
  boardId: "b",
  listId,
  title: id,
  description: "",
  position,
  due: null,
  labels: [],
  members: [],
  checklist: [],
  comments: [],
  done: false,
  createdBy: { type: "person", id: "u" },
  createdAt: "2026-11-20T00:00:00Z",
  updatedAt: "2026-11-20T00:00:00Z",
});

const board: KanbanBoard = {
  id: "b",
  name: "Plano",
  description: "",
  labels: [
    { id: "l1", name: "Urgente", color: "red" },
    { id: "l2", name: "Aguardando", color: "yellow" },
  ],
  lists: [
    { id: "a", name: "A fazer", position: 0, cards: [card("c1", "a", 0), card("c2", "a", 1), card("c3", "a", 2)] },
    { id: "b2", name: "Fazendo", position: 1, cards: [card("c4", "b2", 0)] },
    { id: "c", name: "Feito", position: 2, cards: [] },
  ],
  createdBy: { type: "person", id: "u" },
  createdAt: "2026-11-20T00:00:00Z",
  updatedAt: "2026-11-20T00:00:00Z",
};

describe("a card's place and its moves", () => {
  test("where a card is", () => {
    expect(placeOf(board, "c2")).toEqual({ listId: "a", listIndex: 0, index: 1, count: 3 });
    expect(placeOf(board, "c4")).toEqual({ listId: "b2", listIndex: 1, index: 0, count: 1 });
    expect(placeOf(board, "nope")).toBeNull();
    expect(placeOf(undefined, "c1")).toBeNull();
  });

  test("up, down, top and bottom, null where it already is", () => {
    expect(cardSteps(placeOf(board, "c1"))).toEqual({ up: null, down: 1, top: null, bottom: 2 });
    expect(cardSteps(placeOf(board, "c2"))).toEqual({ up: 0, down: 2, top: 0, bottom: 2 });
    expect(cardSteps(placeOf(board, "c3"))).toEqual({ up: 1, down: null, top: 0, bottom: null });
    expect(cardSteps(placeOf(board, "c4"))).toEqual({ up: null, down: null, top: null, bottom: null });
    expect(cardSteps(null)).toEqual({ up: null, down: null, top: null, bottom: null });
  });

  test("a list moves left and right, not past the ends", () => {
    expect(listSteps(board, "a")).toEqual({ left: null, right: 1 });
    expect(listSteps(board, "b2")).toEqual({ left: 0, right: 2 });
    expect(listSteps(board, "c")).toEqual({ left: 1, right: null });
    expect(listSteps(board, "gone")).toEqual({ left: null, right: null });
  });
});

describe("the board's columns", () => {
  test("a column is the screen less a peek of the next, held between 260 and 400", () => {
    expect(columnWidth(390)).toBe(334);
    expect(columnWidth(300)).toBe(260);
    expect(columnWidth(1024)).toBe(400);
  });

  test("the column in front follows the scroll, held to the columns", () => {
    expect(columnAt(0, 342, 4)).toBe(0);
    expect(columnAt(340, 342, 4)).toBe(1);
    expect(columnAt(5000, 342, 4)).toBe(3);
    expect(columnAt(-20, 342, 4)).toBe(0);
    expect(columnAt(100, 0, 4)).toBe(0);
    expect(columnAt(100, 342, 0)).toBe(0);
  });
});

describe("labels", () => {
  test("every color has a fill, an unknown one reads gray", () => {
    for (const color of KANBAN_COLORS) expect(labelHex(color)).toMatch(/^#[0-9a-f]{6}$/);
    expect(labelHex("chartreuse")).toBe(labelHex("gray"));
  });

  test("the words on a label read at 4.5:1 on its fill", () => {
    for (const color of KANBAN_COLORS) expect(contrastOf(labelHex(color), labelInk(color))).toBeGreaterThanOrEqual(4.5);
  });

  test("a card's labels in the board's order, a gone one left out", () => {
    expect(labelsOn(["l2", "gone", "l1"], board.labels).map((l) => l.id)).toEqual(["l1", "l2"]);
  });

  test("toggling a label or a member", () => {
    expect(toggled(["l1"], "l2")).toEqual(["l1", "l2"]);
    expect(toggled(["l1", "l2"], "l1")).toEqual(["l2"]);
    const ana = { type: "person" as const, id: "ana" };
    const bot = { type: "agent" as const, id: "ana" };
    expect(toggledMember([ana], bot)).toEqual([ana, bot]);
    expect(toggledMember([ana, bot], ana)).toEqual([bot]);
  });
});

describe("templates", () => {
  test("lists and labels in the person's words, colors kept", () => {
    const actions = KANBAN_TEMPLATES.find((t) => t.id === "actions");
    if (!actions) throw new Error("no actions template");
    const input = templateInput(actions, (group, key) => `${group}:${key}`);
    expect(input.lists).toEqual(["lists:todo", "lists:doing", "lists:done"]);
    expect(input.labels).toEqual([
      { name: "labels:urgent", color: "red" },
      { name: "labels:waiting", color: "yellow" },
    ]);
  });

  test("blank sends nothing", () => {
    const blank = KANBAN_TEMPLATES.find((t) => t.id === "blank");
    if (!blank) throw new Error("no blank template");
    expect(templateInput(blank, () => "x")).toEqual({ lists: [], labels: [] });
  });
});

describe("words and links", () => {
  test("a due day in the phone's own day, the year only when another", () => {
    expect(dayDate("2026-11-21")?.getDate()).toBe(21);
    expect(dayDate("21/11/2026")).toBeNull();
    expect(dayDate(null)).toBeNull();
    const now = new Date(2026, 10, 20);
    expect(dueText("2026-11-21", "en-US", now)).toBe("Nov 21");
    expect(dueText("2027-01-02", "en-US", now)).toBe("Jan 2, 2027");
    expect(dueText(null, "en-US", now)).toBeNull();
  });

  test("comments newest first, authors as the faces take them", () => {
    const at = (id: string, n: number) => ({ id, by: { type: "person" as const, id: "u" }, text: id, at: n });
    expect(newestFirst([at("a", 1), at("b", 3), at("c", 2)]).map((c) => c.id)).toEqual(["b", "c", "a"]);
    expect(faceOf({ type: "person", id: "u" })).toEqual({ type: "user", id: "u" });
    expect(faceOf({ type: "agent", id: "x" })).toEqual({ type: "agent", id: "x" });
  });

  test("names trimmed and held to 120", () => {
    expect(cleanName("  Semana 1  ")).toBe("Semana 1");
    expect(cleanName("x".repeat(200))).toHaveLength(120);
  });

  test("the routes are the boards' own, never the dashboards' board…", () => {
    expect(kanbanHref("b1")).toBe("/kanban/b1");
    expect(kanbanCardHref("b1", "c1")).toBe("/kanban/card/c1?board=b1");
  });
});
