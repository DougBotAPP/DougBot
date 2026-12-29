import { describe, expect, test } from "bun:test";
import { layoutGraph } from "../src/lib/wiki";

/** Reference O(N^2) all-pairs implementation kept here to guarantee exact parity on small graphs (N <= 100). */
function referenceLayout(
  graph: { nodes: { slug: string }[]; edges: { from: string; to: string }[] },
  width = 720,
  height = 460,
  steps = 240,
) {
  const n = graph.nodes.length;
  if (n === 0) return [];
  const k = Math.sqrt((width * height) / n) * 0.6;
  const pos = graph.nodes.map((node, i) => {
    const a = (2 * Math.PI * i) / n;
    return {
      slug: node.slug,
      x: width / 2 + Math.cos(a) * width * 0.3,
      y: height / 2 + Math.sin(a) * height * 0.3,
      vx: 0,
      vy: 0,
    };
  });
  const index = new Map(pos.map((p, i) => [p.slug, i]));
  const edges = graph.edges
    .map((e) => [index.get(e.from), index.get(e.to)] as const)
    .filter((e): e is readonly [number, number] => e[0] !== undefined && e[1] !== undefined && e[0] !== e[1]);
  for (let step = 0; step < steps; step++) {
    const cool = 1 - step / steps;
    for (let i = 0; i < n; i++) {
      const a = pos[i] as (typeof pos)[number];
      for (let j = i + 1; j < n; j++) {
        const b = pos[j] as (typeof pos)[number];
        let dx = a.x - b.x;
        let dy = a.y - b.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 0.01) {
          dx = 0.1 * (i - j);
          dy = 0.1;
          d2 = dx * dx + dy * dy;
        }
        const f = (k * k) / d2;
        a.vx += dx * f * 0.02;
        a.vy += dy * f * 0.02;
        b.vx -= dx * f * 0.02;
        b.vy -= dy * f * 0.02;
      }
    }
    for (const [i, j] of edges) {
      const a = pos[i] as (typeof pos)[number];
      const b = pos[j] as (typeof pos)[number];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const f = ((d - k) / d) * 0.06;
      a.vx += dx * f;
      a.vy += dy * f;
      b.vx -= dx * f;
      b.vy -= dy * f;
    }
    for (const p of pos) {
      p.vx += (width / 2 - p.x) * 0.004;
      p.vy += (height / 2 - p.y) * 0.004;
      const max = 12 * cool + 1;
      p.x += Math.max(-max, Math.min(max, p.vx));
      p.y += Math.max(-max, Math.min(max, p.vy));
      p.vx *= 0.6;
      p.vy *= 0.6;
      p.x = Math.max(24, Math.min(width - 24, p.x));
      p.y = Math.max(24, Math.min(height - 24, p.y));
    }
  }
  return pos.map(({ slug, x, y }) => ({ slug, x: Math.round(x), y: Math.round(y) }));
}

function makeGraph(n: number) {
  const nodes = Array.from({ length: n }, (_, i) => ({ slug: `page-${i}` }));
  const edges: { from: string; to: string }[] = [];
  for (let i = 0; i < n; i++) {
    edges.push({ from: `page-${i}`, to: `page-${(i + 1) % n}` });
    edges.push({ from: `page-${i}`, to: `page-${(i * 7 + 3) % n}` });
  }
  return { nodes, edges };
}

describe("layoutGraph", () => {
  test("returns empty array for empty graph", () => {
    expect(layoutGraph({ nodes: [], edges: [] })).toEqual([]);
  });

  test("preserves exact all-pairs coordinates for small graphs (N <= 100)", () => {
    for (const n of [1, 12, 50, 100]) {
      const g = makeGraph(n);
      expect(layoutGraph(g, 720, 460, 240)).toEqual(referenceLayout(g, 720, 460, 240));
    }
  });

  test("large graphs (N > 100) stay deterministic, bounded, finite and well-spread", () => {
    const g = makeGraph(1000);
    // Include self-loops and dangling endpoints to verify filtering parity.
    g.edges.push({ from: "page-0", to: "page-0" }, { from: "page-0", to: "missing-node" });

    const first = layoutGraph(g, 720, 460, 240);
    const second = layoutGraph(g, 720, 460, 240);

    expect(first).toHaveLength(1000);
    expect(first).toEqual(second);

    const unique = new Set<string>();
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < first.length; i++) {
      const p = first[i] as (typeof first)[number];
      expect(p.slug).toBe(`page-${i}`);
      expect(Number.isInteger(p.x)).toBe(true);
      expect(Number.isInteger(p.y)).toBe(true);
      expect(p.x).toBeGreaterThanOrEqual(24);
      expect(p.x).toBeLessThanOrEqual(720 - 24);
      expect(p.y).toBeGreaterThanOrEqual(24);
      expect(p.y).toBeLessThanOrEqual(460 - 24);
      unique.add(`${p.x},${p.y}`);
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    // Nodes should spread across the canvas without collapsing onto a point.
    expect(unique.size).toBeGreaterThan(900);
    expect(maxX - minX).toBeGreaterThan(200);
    expect(maxY - minY).toBeGreaterThan(150);
  });

  test("handles disconnected large graphs without NaN or out-of-bounds positions", () => {
    const nodes = Array.from({ length: 180 }, (_, i) => ({ slug: `iso-${i}` }));
    const placed = layoutGraph({ nodes, edges: [] }, 600, 400, 120);
    expect(placed).toHaveLength(180);
    for (const p of placed) {
      expect(Number.isFinite(p.x)).toBe(true);
      expect(Number.isFinite(p.y)).toBe(true);
      expect(p.x).toBeGreaterThanOrEqual(24);
      expect(p.x).toBeLessThanOrEqual(600 - 24);
      expect(p.y).toBeGreaterThanOrEqual(24);
      expect(p.y).toBeLessThanOrEqual(400 - 24);
    }
  });
});
