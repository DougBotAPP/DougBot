import { expect, test } from "bun:test";
import type { WikiGraph, WikiPageSummary } from "@dougbot/client";
import {
  fitStars,
  frameStars,
  mostLinked,
  pagesMap,
  placeStars,
  strongest,
} from "../../src/features/constellation/logic";
import { docBlocks, foldersIn, searchWiki, suggestPages, wikiHome } from "../../src/features/wiki/logic";

function pages(n: number) {
  return Array.from(
    { length: n },
    (_, i): WikiPageSummary => ({
      id: String(i),
      slug: `topic-${i}`,
      title: `Guía ${n - i}`,
      folder: i % 2 ? "Ops/West" : "Ops2",
      tags: [],
      updatedBy: { type: "person", id: "u" },
      updatedAt: new Date(1e12 + (i % 4)).toISOString(),
    }),
  );
}

test("folder navigation reuses a single immutable listing across screens and drops it on replacement", () => {
  const items = pages(2000);
  let reads = 0;
  const tracked = items.map((p) => ({
    ...p,
    get folder() {
      reads++;
      return p.folder;
    },
  }));
  const home = wikiHome(tracked);
  expect(home?.folders.map((f) => f.count)).toEqual([1000, 1000]);
  reads = 0;
  for (const path of ["Ops", "Ops/West", "/Ops///West/", "Ops2", "unknown"]) {
    const result = wikiHome(tracked, path);
    expect(result?.pages.length).toBe(path === "unknown" ? undefined : path === "Ops" ? 0 : 1000);
  }
  expect(reads).toBe(0);
  const updated = tracked.map((p) => ({ ...p, folder: "Changed" }));
  expect(wikiHome(updated, "Ops")).toBeNull();
  expect(wikiHome(updated)?.folders).toEqual([{ name: "Changed", path: "Changed", count: 2000 }]);
  expect(foldersIn(tracked)).toEqual(["Ops/West", "Ops2"]);
});

test("repeated autocomplete stops reading titles after enough ordered prefixes", () => {
  const items = pages(2000);
  let reads = 0;
  const tracked = items.map((p) => ({
    ...p,
    get title() {
      reads++;
      return p.title;
    },
  }));
  const expected = items
    .toSorted((a, b) => a.title.localeCompare(b.title))
    .slice(0, 3)
    .map((p) => p.id);
  for (const prefix of ["", "g", "gu", "GUÍ", "guia"]) {
    reads = 0;
    expect(suggestPages(tracked, prefix, 3).map((p) => p.id)).toEqual(expected);
    if (prefix) expect(reads).toBeLessThan(12);
  }
});

test("4dafc8cdff: small skies have a finite center and positive zoom, including an empty or tiny viewport", () => {
  for (const size of [0, 1, 16, 95, 96, 97, 320])
    for (const count of [0, 1, 8]) {
      const at = new Map(
        Array.from({ length: count }, (_, i) => [String(i), { x: 3 * i + 22, y: 5 * i + 2 }] as const),
      );
      const { center, zoom } = frameStars(at, size, size * 2);
      expect(Number.isFinite(center.x + center.y)).toBe(true);
      expect(zoom).toBeGreaterThan(0);
      expect(zoom).toBeLessThanOrEqual(1);
      if (count) expect(center).toEqual({ x: 22 + 1.5 * (count - 1), y: 2 + 2.5 * (count - 1) });
      expect(fitStars(at, size, 2 * size).size).toBe(count);
    }
});

test("4dafc8cdff: tables and rules interrupt prose without moving the next task", () => {
  for (const mark of ["-", "*", "_"])
    for (const n of [1, 4, 8]) {
      const cells = Array.from({ length: n }, (_, i) => `col${i}`);
      const blocks = docBlocks(
        [
          "lead",
          `${cells.join("|")}|`,
          `${cells.map(() => "---").join("|")}|`,
          `${cells.join("|")}|`,
          mark.repeat(4),
          "- [x] done",
        ].join("\n"),
      );
      expect(blocks.map((b) => b.kind)).toEqual(["paragraph", "table", "rule", "task"]);
      expect(blocks[1]).toMatchObject({ header: cells, rows: [cells] });
      expect(blocks[3]).toMatchObject({ line: 5, done: true });
    }
});

test("the strongest pages retain global weights, valid links, source order and title tie breaks", () => {
  for (const n of [0, 1, 2, 24, 80]) {
    const graph: WikiGraph = {
      nodes: pages(n),
      edges: Array.from({ length: 3 * n }, (_, i) => ({
        from: `topic-${i % (n + 1)}`,
        to: `topic-${(i * 7 + 1) % n}`,
      })),
    };
    const map = pagesMap(graph);
    const ids = new Set(graph.nodes.map((p) => p.slug));
    const edges = graph.edges.filter((e) => ids.has(e.from) && ids.has(e.to) && e.from !== e.to);
    const weights = map.stars.map((s) => edges.filter((e) => e.from === s.id || e.to === s.id).length);
    expect(map.stars.map((s) => s.weight)).toEqual(weights);
    const sorted = map.stars.toSorted((a, b) => b.weight - a.weight || a.title.localeCompare(b.title));
    expect(mostLinked(map)).toBe(sorted[0]?.id ?? null);
    for (const limit of [0, 1, 5, 24]) {
      const keep = new Set(sorted.slice(0, limit).map((s) => s.id));
      expect(strongest(map, limit).stars).toEqual(map.stars.filter((s) => keep.has(s.id)));
      expect(strongest(map, limit).links).toEqual(map.links.filter((e) => keep.has(e.from) && keep.has(e.to)));
    }
    expect(placeStars(map).size).toBe(n);
  }
});

test("search ranks titles before indirect matches and never reuses replaced tags or excerpts", () => {
  for (const size of [2, 17, 60]) {
    const rows = pages(size).map((page, i) => ({
      ...page,
      title: i % 3 === 0 ? "Café" : "Guía",
      tags: i % 3 === 1 ? ["CAFÉ"] : [],
      excerpt: i % 3 === 2 ? "café quente" : "",
    }));
    for (const query of ["cafe", "  CAFÉ ", "cafe ops"]) {
      expect(searchWiki(rows, query)).toEqual([
        ...rows.filter((_, i) => i % 3 === 0),
        ...rows.filter((_, i) => i % 3 !== 0),
      ]);
    }
    expect(searchWiki(rows, "quente guia")).toEqual(rows.filter((_, i) => i % 3 === 2));
    expect(
      searchWiki(
        rows.map((p) => ({ ...p, tags: [], excerpt: "" })),
        "café",
      ),
    ).toEqual(rows.filter((_, i) => i % 3 === 0).map((p) => ({ ...p, tags: [], excerpt: "" })));
  }
});
