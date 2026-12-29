import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  center,
  containsPoint,
  descendantsOf,
  type Point,
  type ShapeView,
  shapeIndex,
  strokeChunkPath,
  strokePath,
} from "@dougbot/live/canvas";
import {
  arrowLine,
  arrowLineBetween,
  distanceToPolyline,
  HIT_SLOP,
  type HitPart,
  hitShape,
  routePoints,
  strokePoints,
  topLevelOf,
} from "@/components/live/canvas/edit-math";

/**
 * Canvas editor geometry parity & scale invariants (ADR 0196 §2):
 * - `topLevelOf` matches naive ancestor/descendant filtering across nested frames, cycles and 1,000-shape canvases.
 * - `strokeChunkPath` chunks (64-point immutable SVG `<path>` segments) reproduce `strokePath` commands bit-for-bit.
 * - `hitShape` WeakMap AABB rejection matches uncached full hit-testing across all shape kinds, zooms and bound moves.
 * - `ArrowOf` stays memoized on stable endpoint shape references rather than the per-snapshot `byId` map.
 */

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Naive O(M*N) reference `topLevelOf` before optimization. */
function refTopLevelOf(ids: readonly string[], shapes: readonly ShapeView[]): string[] {
  const frames = ids.filter((id) => shapes.some((s) => s.id === id && s.type === "frame"));
  if (!frames.length) return [...ids];
  const inside = descendantsOf(frames, shapes);
  return ids.filter((id) => !inside.has(id));
}

/** Naive uncached reference `hitShape` before WeakMap AABB optimization. */
function refHitShape(
  shapes: readonly ShapeView[],
  byId: ReadonlyMap<string, ShapeView>,
  p: Point,
  z: number,
): { id: string; part: HitPart } | null {
  const slop = HIT_SLOP / z;
  let inside: string | null = null;
  for (let i = shapes.length - 1; i >= 0; i--) {
    const s = shapes[i];
    if (!s) continue;
    if (s.type === "arrow") {
      const line = arrowLine(s, byId);
      const reach = slop + (s.strokeWidth ?? 2) / 2;
      if (line && distanceToPolyline(p, routePoints(line, s.route)) <= reach) return { id: s.id, part: "body" };
      continue;
    }
    if (s.type === "draw") {
      const reach = slop + (s.strokeWidth ?? (s.tool === "marker" ? 16 : 4)) / 2;
      let q = p;
      if (s.rot) {
        const c = center(s);
        const a = (-s.rot * Math.PI) / 180;
        const dx = p.x - c.x;
        const dy = p.y - c.y;
        q = { x: c.x + dx * Math.cos(a) - dy * Math.sin(a), y: c.y + dx * Math.sin(a) + dy * Math.cos(a) };
      }
      if (distanceToPolyline(q, strokePoints(s)) <= reach) return { id: s.id, part: "body" };
      continue;
    }
    if (s.type === "frame") {
      const grown = { x: s.x - slop, y: s.y - slop, w: s.w + 2 * slop, h: s.h + 2 * slop };
      if (!containsPoint(grown, p, s.rot ?? 0)) continue;
      const shrunk = { x: s.x + slop, y: s.y + slop, w: s.w - 2 * slop, h: s.h - 2 * slop };
      if (shrunk.w <= 0 || shrunk.h <= 0 || !containsPoint(shrunk, p, s.rot ?? 0))
        return { id: s.id, part: "frameEdge" };
      inside ??= s.id;
      continue;
    }
    if (containsPoint(s, p, s.rot ?? 0)) return { id: s.id, part: "body" };
  }
  return inside ? { id: inside, part: "frameInside" } : null;
}

describe("topLevelOf parity and scale", () => {
  test("matches reference across deep frame hierarchies, non-frame parents, cycles, and partial selections", () => {
    const rand = mulberry32(42);
    const shapes: ShapeView[] = [
      { id: "f0", type: "frame", x: 0, y: 0, w: 100, h: 100, z: "a0" },
      { id: "f1", type: "frame", x: 0, y: 0, w: 80, h: 80, z: "a1", parent: "f0" },
      { id: "f2", type: "frame", x: 0, y: 0, w: 60, h: 60, z: "a2", parent: "f1" },
      { id: "n1", type: "note", x: 0, y: 0, w: 20, h: 20, z: "b1", parent: "f2" },
      // Non-frame intermediate parent inside a frame.
      { id: "n2", type: "note", x: 0, y: 0, w: 20, h: 20, z: "b2", parent: "n1" },
      // Cycle between two frames (possible from concurrent edits).
      { id: "cycA", type: "frame", x: 0, y: 0, w: 50, h: 50, z: "c1", parent: "cycB" },
      { id: "cycB", type: "frame", x: 0, y: 0, w: 50, h: 50, z: "c2", parent: "cycA" },
      // Non-frame cycle not touching any frame.
      { id: "loop1", type: "note", x: 0, y: 0, w: 10, h: 10, z: "d1", parent: "loop2" },
      { id: "loop2", type: "note", x: 0, y: 0, w: 10, h: 10, z: "d2", parent: "loop1" },
      { id: "solo", type: "note", x: 200, y: 200, w: 50, h: 50, z: "e1" },
    ];
    const byId = shapeIndex(shapes);
    const pool = [...shapes.map((s) => s.id), "missing-id"];

    for (let trial = 0; trial < 100; trial++) {
      const sel = pool.filter(() => rand() < 0.5);
      const expected = refTopLevelOf(sel, shapes);
      expect(topLevelOf(sel, shapes, byId)).toEqual(expected);
      expect(topLevelOf(sel, shapes)).toEqual(expected);
    }
  });

  test("1,000-shape canvas matches reference with and without byId", () => {
    const shapes: ShapeView[] = [];
    for (let f = 0; f < 25; f++) {
      shapes.push({
        id: `f-${f}`,
        type: "frame",
        x: f * 500,
        y: 0,
        w: 400,
        h: 400,
        z: `a${f}`,
        parent: f >= 5 && f % 5 === 0 ? `f-${f - 5}` : undefined,
      });
    }
    for (let i = 0; i < 975; i++) {
      shapes.push({
        id: `s-${i}`,
        type: "note",
        x: i * 10,
        y: 20,
        w: 100,
        h: 100,
        z: `b${i}`,
        parent: i < 600 ? `f-${i % 25}` : undefined,
      });
    }
    const byId = shapeIndex(shapes);
    const allIds = shapes.map((s) => s.id);
    const expected = refTopLevelOf(allIds, shapes);
    expect(topLevelOf(allIds, shapes, byId)).toEqual(expected);
    expect(topLevelOf(allIds, shapes)).toEqual(expected);
  });
});

describe("chunked freehand SVG stroke parity", () => {
  test("64-point immutable chunks + active tail match strokePath bit-for-bit for every point count 0..260", () => {
    const CHUNK = 64;
    const allPoints: number[] = [];
    for (let i = 0; i < 260; i++) {
      allPoints.push(i * 3.17 + Math.cos(i * 0.23) * 14.3, Math.sin(i * 0.19) * 82.7 + i * 0.41);
    }

    for (let n = 0; n <= 260; n++) {
      const pts = allPoints.slice(0, n * 2);
      const chunks: string[] = [];
      let frozen = 0;
      while (n - frozen > CHUNK) {
        const end = frozen + CHUNK;
        chunks.push(strokeChunkPath(pts, frozen, end, false));
        frozen = end;
      }
      const tail = strokeChunkPath(pts, frozen, n, true);
      if (tail) chunks.push(tail);

      if (n === 0) {
        expect(chunks).toEqual([]);
        expect(strokePath(pts)).toBe("");
        continue;
      }

      // Verify exact C0/C1 seam continuity between adjacent chunks: chunk[k] ends where chunk[k+1] starts.
      for (let k = 0; k + 1 < chunks.length; k++) {
        const prevTokens = (chunks[k] as string).split(" ");
        const prevEnd = `${prevTokens[prevTokens.length - 2]} ${prevTokens[prevTokens.length - 1]}`;
        const nextTokens = (chunks[k + 1] as string).split(" ");
        const nextStart = `${nextTokens[0]?.slice(1)} ${nextTokens[1]}`;
        expect(nextStart).toBe(prevEnd);
      }

      // Joining all chunk commands (dropping the redundant `M x y` seam move at the start of chunk k > 0)
      // must produce the EXACT SVG path string of `strokePath(pts)`.
      const stitched = chunks
        .map((d, idx) => (idx === 0 ? d : d.replace(/^M\S+ \S+(?: |$)/, "")))
        .filter(Boolean)
        .join(" ");
      expect(stitched).toBe(strokePath(pts));
    }
  });
});

describe("hitShape WeakMap AABB parity and cache invalidation", () => {
  test("matches uncached reference across 1,000 mixed shapes and multiple zoom levels", () => {
    const rand = mulberry32(99);
    const shapes: ShapeView[] = [];
    for (let i = 0; i < 80; i++) {
      shapes.push({
        id: `f-${i}`,
        type: "frame",
        x: (i % 10) * 350,
        y: Math.floor(i / 10) * 350,
        w: 280,
        h: 220,
        rot: i % 3 === 0 ? (i * 17) % 360 : undefined,
        z: `a${String(i).padStart(4, "0")}`,
      });
    }
    for (let i = 0; i < 720; i++) {
      shapes.push({
        id: `n-${i}`,
        type: "note",
        x: Math.floor(rand() * 3400),
        y: Math.floor(rand() * 2800),
        w: 40 + Math.floor(rand() * 140),
        h: 30 + Math.floor(rand() * 110),
        rot: i % 4 === 0 ? Math.floor(rand() * 360) : undefined,
        z: `b${String(i).padStart(4, "0")}`,
      });
    }
    for (let i = 0; i < 120; i++) {
      const bound = i < 90;
      shapes.push({
        id: `a-${i}`,
        type: "arrow",
        x: 0,
        y: 0,
        w: 0,
        h: 0,
        z: `c${String(i).padStart(4, "0")}`,
        from: bound ? { shape: `n-${i * 2}` } : { x: rand() * 3400, y: rand() * 2800 },
        to: bound ? { shape: `n-${i * 2 + 1}` } : { x: rand() * 3400, y: rand() * 2800 },
        route: i % 3 === 0 ? "curve" : i % 3 === 1 ? "elbow" : "straight",
        strokeWidth: 2 + (i % 4) * 2,
      });
    }
    for (let i = 0; i < 80; i++) {
      const pts: number[] = [];
      for (let k = 0; k < 60; k++) pts.push(k * 3, Math.sin(k * 0.25) * 35);
      shapes.push({
        id: `d-${i}`,
        type: "draw",
        x: Math.floor(rand() * 3200),
        y: Math.floor(rand() * 2600),
        w: 180,
        h: 70,
        rot: i % 3 === 0 ? 40 : undefined,
        tool: i % 2 === 0 ? "pen" : "marker",
        z: `d${String(i).padStart(4, "0")}`,
        points: pts,
      });
    }
    const byId = shapeIndex(shapes);

    // Probe a mix of random points, exact shape centers, frame edges, arrow midpoints and stroke points across zooms.
    const probes: Point[] = [];
    for (let i = 0; i < 300; i++) probes.push({ x: rand() * 3600 - 100, y: rand() * 3000 - 100 });
    for (let i = 0; i < 20; i++) {
      const f = shapes[i] as ShapeView;
      probes.push({ x: f.x + 1, y: f.y + f.h / 2 }, center(f));
    }
    for (const s of shapes.slice(800, 830)) {
      const line = arrowLine(s, byId);
      if (line) probes.push({ x: (line.x1 + line.x2) / 2, y: (line.y1 + line.y2) / 2 });
    }
    for (const s of shapes.slice(920, 940)) {
      const pts = strokePoints(s);
      if (pts[10]) probes.push(pts[10]);
    }

    for (const z of [0.25, 1, 4]) {
      for (const p of probes) {
        expect(hitShape(shapes, byId, p, z)).toEqual(refHitShape(shapes, byId, p, z));
      }
    }
  });

  test("bound arrow hit cache invalidates when a connected endpoint moves", () => {
    const a: ShapeView = { id: "a", type: "note", x: 0, y: 0, w: 100, h: 100, z: "a" };
    const b: ShapeView = { id: "b", type: "note", x: 400, y: 0, w: 100, h: 100, z: "b" };
    const arrow: ShapeView = {
      id: "arr",
      type: "arrow",
      x: 0,
      y: 0,
      w: 0,
      h: 0,
      z: "c",
      from: { shape: "a" },
      to: { shape: "b" },
    };

    const list1 = [a, b, arrow];
    const byId1 = shapeIndex(list1);
    expect(hitShape(list1, byId1, { x: 250, y: 50 }, 1)).toEqual({ id: "arr", part: "body" });

    // Move shape `b` downward (new ShapeView ref, same `arrow` ref — exactly as `CanvasShapes` snapshots emit).
    const bMoved: ShapeView = { ...b, y: 400 };
    const list2 = [a, bMoved, arrow];
    const byId2 = shapeIndex(list2);
    expect(hitShape(list2, byId2, { x: 250, y: 50 }, 1)).toBeNull();
    expect(hitShape(list2, byId2, { x: 250, y: 250 }, 1)).toEqual({ id: "arr", part: "body" });
  });
});

describe("ArrowOf memoization and endpoint resolution", () => {
  test("arrowLineBetween matches arrowLine for bound, free, and dangling ends", () => {
    const a: ShapeView = { id: "a", type: "note", x: 10, y: 20, w: 120, h: 80, z: "a" };
    const b: ShapeView = { id: "b", type: "note", x: 400, y: 200, w: 100, h: 60, z: "b" };
    const otherArrow: ShapeView = { id: "oa", type: "arrow", x: 0, y: 0, w: 0, h: 0, z: "c" };
    const byId = shapeIndex([a, b, otherArrow]);

    const cases: ShapeView[] = [
      { id: "1", type: "arrow", x: 0, y: 0, w: 0, h: 0, z: "z1", from: { shape: "a" }, to: { shape: "b" } },
      { id: "2", type: "arrow", x: 0, y: 0, w: 0, h: 0, z: "z2", from: { x: 5, y: 5 }, to: { shape: "b" } },
      { id: "3", type: "arrow", x: 0, y: 0, w: 0, h: 0, z: "z3", from: { shape: "missing" }, to: { shape: "b" } },
      { id: "4", type: "arrow", x: 0, y: 0, w: 0, h: 0, z: "z4", from: { shape: "oa" }, to: { x: 100, y: 100 } },
    ];
    for (const arr of cases) {
      const fromShape = arr.from && "shape" in arr.from ? byId.get(arr.from.shape) : undefined;
      const toShape = arr.to && "shape" in arr.to ? byId.get(arr.to.shape) : undefined;
      expect(arrowLineBetween(arr, fromShape, toShape)).toEqual(arrowLine(arr, byId));
    }
  });

  test("Canvas wraps ArrowOf in memo with stable endpoint refs instead of per-snapshot byId", () => {
    const src = readFileSync(join(import.meta.dir, "../src/components/live/canvas/Canvas.tsx"), "utf8");
    expect(src).toContain("const ArrowOf = memo(function ArrowOf(");
    expect(src).toContain('fromShape={s.from && "shape" in s.from ? byId.get(s.from.shape) : undefined}');
    expect(src).toContain('toShape={s.to && "shape" in s.to ? byId.get(s.to.shape) : undefined}');
  });
});
