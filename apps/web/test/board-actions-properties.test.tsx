import { afterEach, expect, spyOn, test } from "bun:test";
import { box, place } from "@dougbot/ui/testing";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { orderAfterDrop } from "@/components/portal/board-parts";
import { useIssueDrag } from "@/pages/issue-drag";
import { KanbanBoardPage } from "@/pages/KanbanBoardPage";
import { createFakeApi, fakeKanbanOf, seedState } from "./fake-api";
import { renderPage, screen, settle } from "./render";

afterEach(cleanup);

async function boardOf(count: number, reverse = false) {
  const state = seedState();
  const api = createFakeApi(state);
  const board = fakeKanbanOf.get(api)?.addBoard({
    name: "Roteiros",
    lists: Array.from({ length: count }, (_, i) =>
      i === 4 ? "Aprovação internacional de materiais e pré-produção" : `Grupo ${i}`,
    ),
    cards: [
      [0, { title: "Zeta" }],
      [0, { title: "Alfa" }],
      [1, { title: reverse ? "Gama" : "Beta" }],
      [1, { title: reverse ? "Beta" : "Gama" }],
    ],
  });
  if (!board) throw Error("missing fake board");
  const { services } = await renderPage(<KanbanBoardPage boardId={board.id} />, { api, org: true });
  await settle();
  return { state, board, services };
}
const click = async (target: Element) => {
  await act(async () => {
    fireEvent.click(target);
  });
  await settle();
};

test("21ef6a7f99: position and title orders apply within each list and clearing restores manual order", async () => {
  await boardOf(3);
  const titles = () =>
    [...document.querySelectorAll(".plan-col")].map((el) =>
      [...el.querySelectorAll(".issue-card__title")].map((c) => c.textContent),
    );
  const original = [["Zeta", "Alfa"], ["Beta", "Gama"], []];
  expect(titles()).toEqual(original);
  await click(screen().getByRole("combobox", { name: "Ordem do quadro" }));
  await click(screen().getByRole("option", { name: "Ordem alfabética" }));
  expect(titles()).toEqual([["Alfa", "Zeta"], ["Beta", "Gama"], []]);
  expect(document.querySelectorAll(".kb-card.is-movable")).toHaveLength(4);
  await click(screen().getByRole("button", { name: "Limpar filtros" }));
  expect(titles()).toEqual(original);
  expect(document.querySelectorAll(".kb-card.is-movable")).toHaveLength(4);
});

test("hidden destinations cost no translations and a filtered move still appends after hidden cards", async () => {
  for (const n of [2, 6]) {
    const { services, state, board } = await boardOf(n);
    const movedId = board.lists[0]?.cards[0]?.id;
    const calls = spyOn(services.i18n, "t");
    try {
      await act(async () => {
        fireEvent.change(screen().getByRole("searchbox", { name: "Buscar cartões…" }), { target: { value: "Zeta" } });
      });
      await settle();
      const translations = () => calls.mock.calls.filter(([key]) => key === "kanban.card.moveTo").length;
      expect(translations()).toBe(0);
      const button = screen().getByRole("button", { name: "Opções de Zeta" });
      button.focus();
      await act(async () => {
        fireEvent.keyDown(button, { key: "Enter" });
        fireEvent.keyUp(button, { key: "Enter" });
      });
      await settle();
      const menu = within(screen().getByRole("menu"));
      expect(menu.getAllByRole("menuitem", { name: /^Mover para / }).map((e) => e.textContent)).toEqual(
        board.lists.slice(1).map((l) => `Mover para ${l.name}`),
      );
      await click(menu.getByRole("menuitem", { name: "Mover para Grupo 1" }));
      expect(state.calls.filter((c) => c.method === "kanban.updateCard").map((c) => c.args.slice(1))).toEqual([
        [movedId, { listId: board.lists[1]?.id, position: undefined }],
      ]);
      expect(board.lists[1]?.cards.map((c) => c.title)).toEqual(["Beta", "Gama", "Zeta"]);
    } finally {
      calls.mockRestore();
      cleanup();
    }
  }
});

test("95425ca805, 70aa075982: a list drag guards only the board click and always clears its own veil", async () => {
  const { state, board } = await boardOf(4);
  const wrap = document.querySelector(".kb-boardview .issues-boardwrap");
  if (!wrap) throw Error("missing board");
  place(wrap, box(0, 0, 500, 700));
  const columns = [...wrap.querySelectorAll("[data-list]")];
  columns.forEach((col, i) => {
    place(col, box(100 * i, 0, 100, 650));
  });
  const head = columns[1]?.querySelector(".issues-col__head");
  if (!head) throw Error("no list");
  const id = board.lists[1]?.id;
  for (const action of ["cancel", "escape", "drop"]) {
    const pointer = { pointerType: "mouse", pointerId: 5, clientX: 150, clientY: 20, button: 0 };
    fireEvent.pointerDown(head, pointer);
    fireEvent.pointerMove(document, { ...pointer, clientX: 10 });
    expect(document.body.classList.contains("issues-dragging")).toBe(false);
    expect(document.querySelectorAll(".portal-list-moving__veil")).toHaveLength(1);
    if (action === "escape") fireEvent.keyDown(document, { key: "Escape" });
    else if (action === "cancel") fireEvent.pointerCancel(document, pointer);
    else fireEvent.pointerUp(document, { ...pointer, clientX: 10 });
    expect(document.querySelector(".portal-list-moving__veil")).toBeNull();
    expect(document.body.classList.contains("portal-list-moving")).toBe(false);
    expect(fireEvent.click(document.body)).toBe(true);
    await settle();
    expect(state.calls.filter((c) => c.method === "kanban.updateList").map((c) => c.args.slice(1))).toEqual(
      action === "drop" ? [[id, { position: 0 }]] : [],
    );
  }
});

test("53110ae577: a list dropped in any gap keeps all other lists in their original order", () => {
  for (let n = 1; n <= 12; n++) {
    const ids = Array.from({ length: n }, (_, i) => `list,${i}`);
    for (const id of ids)
      for (let gap = -1; gap <= n; gap++) {
        const next = orderAfterDrop(ids, id, gap);
        expect(next.indexOf(id)).toBe(Math.max(0, Math.min(n - 1, gap)));
        expect(next.filter((v) => v !== id)).toEqual(ids.filter((v) => v !== id));
        expect(next.length).toBe(n);
      }
  }
});

test("06318749f5: only the task under the pointer reaches drag actions and every group keeps its count", () => {
  for (const n of [1, 4, 20]) {
    const groups = Array.from({ length: n }, (_, i) => ({ id: `g${i}`, items: [{ id: `a${i}` }, { id: `b${i}` }] }));
    const last = groups.at(-1);
    const target = last?.items[1];
    if (!last || !target) throw Error("missing target");
    const words = { picked: () => "", moved: () => "", dropped: () => "", canceled: () => "" };
    const Tasks = () => {
      const d = useIssueDrag({ groups, layout: "board", words, onDrop: () => ({ changed: false }) });
      for (const g of groups) expect(d.count(g.id)).toBe(d.entries(g.id).filter((e) => e.kind === "card").length);
      return (
        <div ref={d.root} data-dragging={d.dragging?.id}>
          <div data-slot={target.id}>
            <div data-card={target.id} {...d.card(target, last.id)}>
              open
            </div>
          </div>
        </div>
      );
    };
    const view = render(<Tasks />);
    const el = view.getByText("open");
    const dragging = () => view.container.firstElementChild?.getAttribute("data-dragging");
    fireEvent.keyDown(el, { key: " " });
    expect(dragging()).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.pointerDown(el, { button: 0, pointerType: "mouse", clientX: 0, clientY: 0 });
    fireEvent.pointerMove(document, { clientX: 12, clientY: 3 });
    expect(dragging()).toBe(target.id);
    fireEvent.pointerCancel(document);
    expect(dragging()).toBeNull();
    view.unmount();
  }
});

test("keyboard drops use the next visible card as anchor, even after the search changes", async () => {
  for (const [query, position] of [
    ["ta", 1],
    ["Z", undefined],
  ] as const) {
    const { board, state } = await boardOf(2, true);
    const id = board.lists[0]?.cards[0]?.id;
    const input = screen().getByRole("searchbox", { name: "Buscar cartões…" });
    for (const value of ["Zeta", query]) fireEvent.change(input, { target: { value } });
    const press = async (key: string) => {
      const card = screen().getByRole("article", { name: "Zeta" });
      card.focus();
      await act(async () => {
        fireEvent.keyDown(card, { key });
        fireEvent.keyUp(card, { key });
      });
    };
    await press(" ");
    await press("ArrowRight");
    await press(" ");
    await settle();
    expect(state.calls.filter((c) => c.method === "kanban.updateCard").map((c) => c.args.slice(1))).toEqual([
      [id, { listId: board.lists[1]?.id, position }],
    ]);
    expect(board.lists[1]?.cards.map((c) => c.title)).toEqual(
      position === 1 ? ["Gama", "Zeta", "Beta"] : ["Gama", "Beta", "Zeta"],
    );
    cleanup();
  }
});
