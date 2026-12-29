import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { keys, type WikiPageSummary } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { graphDrawing, graphWidth, layoutGraph } from "@/components/WikiGraph";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(cleanup);

async function open(slug = "") {
  const api = createFakeApi(seedState(), { seed: true });
  const result = await renderApp(`/org/${ORG_ID}/wiki${slug}`, { api });
  await settle(8);
  const qc = result.services.queryClient;
  return async (pages: WikiPageSummary[]) =>
    act(async () => {
      qc.setQueryData(keys.wikiTree(ORG_ID), pages);
      await settle(4);
    });
}

function page(i: number, folder: string): WikiPageSummary {
  return {
    id: String(i),
    slug: `p${i}`,
    title: i === 0 ? "Visible" : `Topic ${i}`,
    folder,
    tags: [],
    updatedBy: { type: "person", id: "u" },
    updatedAt: new Date(1e12 + i).toISOString(),
  };
}

test("a folder confirmation counts all loaded descendants while its row counts search matches only", async () => {
  const replace = await open();
  const rows = (n: number) => [
    page(0, "Ops"),
    ...Array.from({ length: n - 1 }, (_, i) => page(i + 1, "Ops/B/C")),
    page(n, "Ops2"),
  ];
  await replace(rows(3));
  const field = screen().getByRole("searchbox", { name: "Buscar páginas" });
  await act(async () => fireEvent.change(field, { target: { value: "Visible" } }));
  const nav = within(document.querySelector<HTMLElement>(".wiki-nav nav") as HTMLElement);
  expect(nav.getByRole("button", { name: "Ops 1" })).toBeTruthy();
  await act(async () => fireEvent.click(nav.getByRole("button", { name: "Apagar a pasta Ops" })));
  for (const n of [3, 5, 2]) {
    await replace(rows(n));
    const dialog = within(screen().getByRole("dialog"));
    expect(dialog.queryByRole("button", { name: `Mover ${n} páginas para a Lixeira` })).toBeTruthy();
  }
});

test("e86d862a29 and 53b89c3586: recent cards keep the source with the folder, the time after the title and stable ties", async () => {
  const replace = await open();
  for (const n of [1, 6, 9]) {
    const rows = Array.from({ length: n }, (_, i) => ({
      ...page(i, "Ops"),
      updatedAt: new Date(1e12 + (i % 3)).toISOString(),
      sourceType: ["github", "files", "obsidian", null][i % 4] ?? null,
    }));
    await replace(rows);
    const wanted = rows.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 6);
    const cards = [...document.querySelectorAll(".wiki-card")];
    expect(cards).toHaveLength(wanted.length);
    for (const [i, p] of wanted.entries()) {
      const card = cards[i];
      expect(card?.querySelector(".wiki-card__title")?.textContent).toBe(p.title);
      expect(!!card?.querySelector(".wiki-card__where > .wiki-card__folder + .wiki-card__src:last-child")).toBe(
        !!p.sourceType,
      );
      expect(card?.querySelector(".wiki-card__title ~ .wiki-card__by .wiki-card__when")).toBeTruthy();
    }
  }
});

test("b44a178f11: the navigation menu and the open page menu have distinct names", async () => {
  for (const slug of ["onboarding", "deploy"]) {
    await open(`/${slug}`);
    for (const name of ["Mais ações: Wiki", "Mais ações"])
      expect(screen().getAllByRole("button", { name })).toHaveLength(1);
    cleanup();
  }
});

test("435dc3cdd7: the drawing follows its box's aspect ratio between one and four", () => {
  for (const height of [0, 1, 37, 560, 801])
    for (const width of [0, 1, 134, 560, 1432, 9912]) {
      const actual = graphWidth(width, height);
      if (!width || !height) expect(actual).toBe(960);
      else expect(Math.abs(actual - 560 * Math.max(1, Math.min(width / height, 4)))).toBeLessThanOrEqual(0.5);
    }
});

test("reopening a drawing reuses the query until the size or snapshot changes", () => {
  for (const size of [0, 1, 6, 26]) {
    const nodes = Array.from({ length: size }, (_, i) => page(i, "Ops"));
    const edges = nodes.flatMap(({ slug }, i) =>
      [slug, "missing", `p${(i + 1) % size}`].map((to) => ({ from: slug, to })),
    );
    const graph = { nodes, edges };
    const mini = graphDrawing(graph, 520, true);
    for (const width of [960, 700, 2210, 960]) {
      const { at, degree } = graphDrawing(graph, width, false);
      expect(graphDrawing(graph, width, false).at).toBe(at);
      expect(graphDrawing(graph, 520, true).at).toBe(mini.at);
      expect([...at.values()]).toEqual(layoutGraph(graph, width, 560));
      for (const { slug } of nodes) {
        expect(degree.get(slug)).toBe(
          edges.filter((e) => e.from === slug).length + edges.filter((e) => e.to === slug).length,
        );
      }
      const next = graphDrawing({ nodes, edges: [] }, width, false);
      expect(next.at).not.toBe(at);
      expect(next.degree.size).toBe(0);
    }
  }
});
