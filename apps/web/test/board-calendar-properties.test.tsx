import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { kanbanCalendar } from "@dougbot/client";
import { ymd } from "@dougbot/ui";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { KanbanCalendar } from "@/components/kanban/KanbanCalendar";
import { createFakeApi, fakeKanbanOf, seedState } from "./fake-api";
import { renderPage } from "./render";

afterEach(cleanup);

test("ce9c652738: the compact and spoken overflow counts agree, and only one day expands", async () => {
  const api = createFakeApi(seedState());
  const now = new Date();
  const sizes = [0, 1, 3, 4, 5, 12];
  const days = sizes.map((_, i) => ymd(new Date(now.getFullYear(), now.getMonth(), i + 1)));
  const board = fakeKanbanOf.get(api)?.addBoard({
    name: "Board",
    lists: ["A", "B"],
    cards: [
      ...sizes.flatMap((size, i) =>
        Array.from(
          { length: size },
          (_, j) =>
            [j % 2, { title: `${i}-${j}`, due: days[i] ?? null }] as [number, { title: string; due: string | null }],
        ),
      ),
      [0, { title: "Later" }],
    ],
  });
  if (!board) throw Error("missing board");
  const cards = board.lists.flatMap((l) => l.cards);
  expect(kanbanCalendar(board).undated).toBe(1);
  const selected: string[] = [];
  await renderPage(<KanbanCalendar board={board} onOpen={(id) => selected.push(id)} />, { api, org: true });
  for (const open of [null, days[4], days[5]]) {
    if (open) {
      const button = document.querySelector(`[data-day="${open}"] .plan-cal__more`);
      if (!button) throw Error("missing overflow button");
      await act(async () => fireEvent.click(button));
    }
    for (const day of days) {
      const cell = document.querySelector(`[data-day="${day}"]`);
      if (!cell) throw Error("missing day");
      const entries = cards.filter((c) => c.due === day);
      const visible = day === open || entries.length <= 4 ? entries : entries.slice(0, 3);
      const chips = [...cell.querySelectorAll(".plan-cal__chip")];
      expect(chips.map((c) => c.textContent)).toEqual(visible.map((c) => c.title));
      const hidden = entries.length - visible.length;
      const more = cell.querySelector(".plan-cal__more");
      if (!hidden) expect(more).toBeNull();
      else {
        expect(more?.getAttribute("aria-label")).toContain(String(hidden));
        expect(more?.querySelector(".plan-cal__more-short")?.textContent).toBe(`+${hidden}`);
      }
      if (day === open) {
        const last = chips.at(-1);
        if (!last) throw Error("missing expanded chip");
        await act(async () => fireEvent.click(last));
        expect(selected.at(-1)).toBe(entries.at(-1)?.id);
      }
    }
  }
});
