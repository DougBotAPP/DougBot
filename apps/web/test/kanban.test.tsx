import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, fakeKanbanOf, ORG_ID, seedState } from "./fake-api";
import type { FakeKanban } from "./fakes/kanban";
import { renderApp, screen, settle } from "./render";

afterEach(() => cleanup());

const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(3);
};
const type = async (el: Element, value: string) => {
  await act(async () => fireEvent.change(el, { target: { value } }));
};
const nav = () => document.getElementById("app-nav") as HTMLElement;

/** The app at `path` (or where `prepare` says), over the fake boards a test fills first. */
async function open(path: string, prepare?: (fake: FakeKanban) => unknown) {
  const state = seedState();
  const api = createFakeApi(state);
  const fake = fakeKanbanOf.get(api) as FakeKanban;
  const said = prepare?.(fake);
  const at = typeof said === "string" ? said : path;
  const view = await renderApp(at, { api });
  await settle(8);
  return { api, fake, state, router: view.router };
}

describe("Quadros (docs/adr/doug-0050-boards.md)", () => {
  test("in the sidebar from the start, opening the list of boards", async () => {
    const { router } = await open(`/org/${ORG_ID}/home`);
    const row = within(nav()).getByRole("link", { name: /Quadros/ });
    expect(row.getAttribute("href")).toBe(`/org/${ORG_ID}/kanban`);
    await click(row);
    await settle(6);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/kanban`);
    expect(screen().getByRole("heading", { name: "Quadros", level: 1 })).toBeTruthy();
  });

  test("the list shows each board with its cards and how many are done", async () => {
    await open(`/org/${ORG_ID}/kanban`, (fake) => {
      fake.addBoard({
        name: "Lançamento",
        description: "O plano de março",
        lists: ["A fazer", "Feito"],
        cards: [
          [0, { title: "Roteiro" }],
          [0, { title: "Fotos" }],
          [1, { title: "Briefing", done: true }],
        ],
      });
    });
    const board = screen().getByRole("link", { name: "Lançamento" });
    expect(board.getAttribute("href")).toMatch(new RegExp(`^/org/${ORG_ID}/kanban/`));
    expect(board.textContent).toContain("O plano de março");
    expect(board.textContent).toContain("3 cartões · 1 feito");
  });

  test("a new board starts from a template, in the person's words, and opens", async () => {
    const { state, router } = await open(`/org/${ORG_ID}/kanban`);
    expect(screen().getByText("Nenhum quadro ainda")).toBeTruthy();
    await click(screen().getByRole("button", { name: "Novo quadro" }));
    const dialog = screen().getByRole("dialog", { name: "Novo quadro" });
    await type(within(dialog).getByRole("textbox", { name: "Nome" }), "Março");
    await click(within(dialog).getByRole("radio", { name: /Cronograma estratégico/ }));
    await click(within(dialog).getByRole("button", { name: "Criar quadro" }));
    await settle(8);
    const call = state.calls.find((c) => c.method === "kanban.create");
    expect(call?.args[1]).toEqual({
      name: "Março",
      lists: ["Semana 1", "Semana 2", "Semana 3", "Semana 4"],
      labels: [
        { name: "Prioridade", color: "red" },
        { name: "Reunião", color: "blue" },
        { name: "Entrega", color: "green" },
      ],
    });
    expect(router.state.location.pathname).toMatch(new RegExp(`^/org/${ORG_ID}/kanban/kboard_`));
    for (const week of ["Semana 1", "Semana 2", "Semana 3", "Semana 4"])
      expect(screen().getByRole("region", { name: week })).toBeTruthy();
  });

  test("a board: its lists, cards with labels, a late due day and the checklist; a card added in place", async () => {
    let boardId = "";
    const { state } = await open(`/org/${ORG_ID}/kanban`, (fake) => {
      const b = fake.addBoard({
        name: "Ações",
        lists: ["A fazer", "Fazendo"],
        labels: [{ id: "l-urgent", name: "Urgente", color: "red" }],
        cards: [
          [
            0,
            {
              title: "Ligar para o fornecedor",
              labels: ["l-urgent"],
              due: "2020-01-02",
              checklist: [
                { id: "c1", text: "Achar o número", done: true },
                { id: "c2", text: "Ligar", done: false },
              ],
            },
          ],
          [1, { title: "Revisar o site", done: true }],
        ],
      });
      boardId = b.id;
    });
    await click(screen().getByRole("link", { name: "Ações" }));
    await settle(8);
    expect(screen().getByRole("heading", { name: "Ações", level: 1 })).toBeTruthy();
    const todo = screen().getByRole("region", { name: "A fazer" });
    const card = within(todo).getByRole("article", { name: "Ligar para o fornecedor" });
    expect(card.textContent).toContain("Urgente");
    expect(card.textContent).toContain("1/2");
    expect(card.querySelector('.kb-due[data-due="late"]')).toBeTruthy();
    const doing = screen().getByRole("region", { name: "Fazendo" });
    expect(within(doing).getByRole("article", { name: "Revisar o site" }).hasAttribute("data-done")).toBe(true);

    await click(within(todo).getByRole("button", { name: "Adicionar cartão" }));
    await type(within(todo).getByRole("textbox", { name: "Título do cartão" }), "Mandar o orçamento");
    await act(async () => {
      fireEvent.submit(within(todo).getByRole("textbox", { name: "Título do cartão" }).closest("form") as HTMLElement);
    });
    await settle(8);
    const added = state.calls.find((c) => c.method === "kanban.createCard");
    expect(added?.args[1]).toBe(boardId);
    expect((added?.args[2] as { title: string } | undefined)?.title).toBe("Mandar o orçamento");
    expect(within(todo).getByRole("article", { name: "Mandar o orçamento" })).toBeTruthy();
    // The field stays open for the next card.
    expect(within(todo).getByRole("textbox", { name: "Título do cartão" })).toBeTruthy();
  });

  test("a card's link opens its dialog, where it is marked done and moved to another list", async () => {
    const { state, fake } = await open("", (f) => {
      const b = f.addBoard({ name: "Conteúdo", lists: ["Ideias", "Produzindo"], cards: [[0, { title: "Reels" }]] });
      return `/org/${ORG_ID}/kanban/${b.id}?card=${b.lists[0]?.cards[0]?.id}`;
    });
    const dialog = screen().getByRole("dialog", { name: "Reels" });
    await click(within(dialog).getByRole("button", { name: "Feito" }));
    await settle(6);
    const done = state.calls.find((c) => c.method === "kanban.updateCard");
    expect(done?.args[2]).toEqual({ done: true });
    expect(fake.boards[0]?.lists[0]?.cards[0]?.done).toBe(true);

    await click(within(dialog).getByRole("combobox", { name: "Lista" }));
    await click(screen().getByRole("option", { name: "Produzindo" }));
    await settle(6);
    const moved = state.calls.filter((c) => c.method === "kanban.updateCard").at(-1);
    expect((moved?.args[2] as { listId: string } | undefined)?.listId).toBe(fake.boards[0]?.lists[1]?.id as string);
    expect(fake.boards[0]?.lists[1]?.cards.map((c) => c.title)).toEqual(["Reels"]);

    await type(within(dialog).getByRole("textbox", { name: "Adicionar item" }), "Gravar");
    await act(async () => {
      fireEvent.keyDown(within(dialog).getByRole("textbox", { name: "Adicionar item" }), { key: "Enter" });
    });
    await settle(6);
    expect(fake.boards[0]?.lists[1]?.cards[0]?.checklist.map((c) => c.text)).toEqual(["Gravar"]);

    await type(within(dialog).getByRole("textbox", { name: "Escreva um comentário" }), "Ficou ótimo");
    await click(within(dialog).getByRole("button", { name: "Comentar" }));
    await settle(6);
    expect(within(dialog).getByText("Ficou ótimo")).toBeTruthy();
  });
});
