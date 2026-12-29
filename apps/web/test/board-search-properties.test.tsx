import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent } from "@testing-library/react";
import { KanbanBoardPage } from "@/pages/KanbanBoardPage";
import { createFakeApi, fakeKanbanOf, seedState } from "./fake-api";
import { renderPage, screen, settle } from "./render";

afterEach(cleanup);

test("21ef6a7f99 b34af7050e: field order is numeric with missing values last, even for an inherited property name", async () => {
  for (const id of ["constructor", "__proto__", "price"]) {
    const api = createFakeApi(seedState());
    const fake = fakeKanbanOf.get(api);
    if (!fake) throw Error("missing fake");
    const board = fake.addBoard({
      name: "Sales",
      lists: ["Today"],
      fields: [{ type: "number", name: "Revenue", id }],
      cards: [undefined, 10, 2, 0].map((n) => [0, { title: String(n), values: n === undefined ? {} : { [id]: n } }]),
    });
    for (const sortDir of ["asc", "desc"] as const) {
      const ids = sortDir === "asc" ? ["0", "2", "10", "undefined"] : ["10", "2", "0", "undefined"];
      const found = await fake.client.searchCards("org", board.id, { sortBy: `field:${id}`, sortDir });
      expect(found.cards.map((c) => c.title)).toEqual(ids);
    }
    await renderPage(<KanbanBoardPage boardId={board.id} />, { api, org: true });
    await settle();
    const click = async (el: Element) => {
      await act(async () => {
        fireEvent.click(el);
      });
      await settle();
    };
    await click(screen().getByRole("combobox", { name: "Ordem do quadro" }));
    await click(screen().getByRole("option", { name: /Revenue/ }));
    expect([...document.querySelectorAll(".kb-card .issue-card__title")].map((c) => c.textContent)).toEqual([
      "0",
      "2",
      "10",
      "undefined",
    ]);
    cleanup();
  }
});
