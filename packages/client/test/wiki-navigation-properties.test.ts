import { expect, test } from "bun:test";
import { array, forAll, pick, tuple } from "@dougbot/ui/testing/property";
import { layoutGraph, wikiTree } from "../src/lib/wiki";

test("the folder count includes every descendant once, independently of empty segments and shared prefixes", () => {
  const segment = pick(["", "a", "A", "aa", "constructor", "__proto__", "例", "É"]);
  forAll(array(tuple(segment, segment, segment, segment), { max: 60 }), (rows) => {
    const pages = rows.map(([a, b, c, title], i) => ({ folder: [a, b, c].join("/"), title, i }));
    const paths = pages.map((p) => p.folder.split("/").filter(Boolean).join("/"));
    const stack = [wikiTree(pages)];
    const seen: number[] = [];
    while (stack.length) {
      const f = stack.pop();
      if (!f) break;
      expect(f.count).toBe(paths.filter((p) => !f.path || p === f.path || p.startsWith(`${f.path}/`)).length);
      expect(f.pages).toEqual(
        pages.filter((p) => paths[p.i] === f.path).sort((a, b) => a.title.localeCompare(b.title)),
      );
      expect(f.folders.map((s) => s.name)).toEqual(f.folders.map((s) => s.name).sort((a, b) => a.localeCompare(b)));
      seen.push(...f.pages.map((p) => p.i));
      stack.push(...f.folders);
    }
    expect(seen.sort((a, b) => a - b)).toEqual(pages.map((p) => p.i));
  });
});

test("pair forces preserve the order of floating point operations even for symmetric graphs", () => {
  const nodes = Array.from({ length: 6 }, (_, i) => ({ slug: String(i) }));
  const edges = nodes.flatMap(({ slug }, i) => [1, 3].map((d) => ({ from: slug, to: String((i + d) % 6) })));
  for (const ignored of [
    [],
    [
      { from: "0", to: "0" },
      { from: "0", to: "-1" },
    ],
  ]) {
    const graph = { nodes, edges: [...ignored, ...edges] };
    expect(layoutGraph(graph, 520, 200).map((p) => [p.x, p.y])).toEqual([
      [354, 100],
      [275, 128],
      [208, 172],
      [239, 100],
      [208, 28],
      [275, 72],
    ]);
  }
});

test("drawings keep their order and box through collisions, duplicate slugs and missing endpoints", () => {
  for (const size of [0, 1, 2, 6, 40])
    for (const w of [48, 49, 520, 2240]) {
      const nodes = Array.from({ length: size }, (_, i) => ({ slug: String(i % 12) }));
      const edges = nodes.map((node, i) => ({ from: node.slug, to: String(i + 1) }));
      const shown = layoutGraph({ nodes, edges }, w, 200, 30);
      expect(shown.map((p) => p.slug)).toEqual(nodes.map((p) => p.slug));
      expect(
        shown.every(
          (p) =>
            Number.isInteger(p.x) && Number.isInteger(p.y) && p.x >= 24 && p.x <= w - 24 && p.y >= 24 && p.y <= 176,
        ),
      ).toBe(true);
      expect(
        layoutGraph({ nodes, edges: [...edges, ...nodes.map((n) => ({ from: n.slug, to: n.slug }))] }, w, 200, 30),
      ).toEqual(shown);
    }
});
