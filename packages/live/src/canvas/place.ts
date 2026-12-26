import type * as Y from "yjs";
import { LiveEditError } from "../errors";
import { type Box, containsPoint, type Point, rectsIntersect, union } from "./geometry";
import { ancestorsOf, descendantsOf, readShapes, shapeBounds, shapeIndex } from "./store";
import type { Placement, PlaceOptions, ShapeView } from "./types";

/**
 * Where things go on a canvas (ADR 0196 §2, ADR 0197): the bounds of what's there, the frame under a point, and free
 * room for new shapes (a batch of generated images, an agent's notes) that never lands on anything already there.
 */

/** The box around everything on the canvas, or null when it is empty. */
export function contentBounds(doc: Y.Doc): Box | null {
  const shapes = readShapes(doc, { text: false });
  const byId = shapeIndex(shapes);
  return union(shapes.map((shape) => shapeBounds(shape, byId)));
}

/**
 * The innermost frame holding the point (the deepest, then the topmost), or null. Frames in `exclude` and the frames
 * inside them are skipped (a frame being dragged can't be dropped into itself).
 */
export function frameAt(doc: Y.Doc, x: number, y: number, exclude: readonly string[] = []): string | null {
  const shapes = readShapes(doc, { text: false });
  const byId = shapeIndex(shapes);
  const skip = new Set([...exclude, ...descendantsOf(exclude, shapes)]);
  let best: string | null = null;
  let bestDepth = -1;
  for (const shape of shapes) {
    if (shape.type !== "frame" || skip.has(shape.id) || !containsPoint(shape, { x, y })) continue;
    // Shapes come in drawing order, so a later frame of the same depth is the one on top.
    const depth = ancestorsOf(shape.id, byId).length;
    if (depth >= bestDepth) {
      best = shape.id;
      bestDepth = depth;
    }
  }
  return best;
}

/** Room left above a frame for its name label (drawn above its top-left corner). */
export const FRAME_LABEL = 32;
/** A row of things placed one after another wraps past this width. */
const MAX_ROW_WIDTH = 7200;
/** How many spots a search tries before it falls back to room that is free for sure. */
const MAX_TRIES = 2500;

interface Grid {
  width: number;
  height: number;
  cells: Point[];
}

interface Size {
  w: number;
  h: number;
}

/** `count` boxes in rows (up to four in a row for a few, a squarish block for many), with `gap` between them. */
function gridOf(count: number, w: number, h: number, gap: number): Grid {
  const cols = Math.min(count, Math.max(4, Math.ceil(Math.sqrt(count))));
  const rows = Math.ceil(count / cols);
  const cells: Point[] = [];
  for (let i = 0; i < count; i++) {
    cells.push({ x: (i % cols) * (w + gap), y: Math.floor(i / cols) * (h + gap) });
  }
  return { width: cols * w + (cols - 1) * gap, height: rows * h + (rows - 1) * gap, cells };
}

function positive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Uniform spatial hash grid with flat typed-array storage for fast scalar AABB checks against many canvas obstacles. */
const GRID_MIN_OBSTACLES = 32;
const GRID_MAX_CELLS_PER_OBSTACLE = 64;
const GRID_KEY_OFFSET = 0x100000;
const GRID_KEY_STRIDE = 0x200000;

interface ObstacleIndex {
  readonly count: number;
  readonly x1: Float64Array;
  readonly y1: Float64Array;
  readonly x2: Float64Array;
  readonly y2: Float64Array;
  readonly cellSize: number;
  readonly invCellSize: number;
  readonly heads: Map<number, number> | null;
  readonly next: Int32Array | null;
  readonly items: Int32Array | null;
  readonly oversized: Int32Array | null;
}

function cellHash(cx: number, cy: number): number {
  return (cx + GRID_KEY_OFFSET) * GRID_KEY_STRIDE + (cy + GRID_KEY_OFFSET);
}

/** Scalar AABB clearance check against raw boxes without building a spatial index (fast path when target is free). */
function freeAtLinear(x: number, y: number, need: Size, top: number, gap: number, obstacles: readonly Box[]): boolean {
  const m = gap / 2;
  const bx1m = x - m;
  const bx2m = x + need.w + m;
  const by1m = y - top - m;
  const by2m = y + need.h + m;
  for (let i = 0; i < obstacles.length; i++) {
    const o = obstacles[i] as Box;
    if (bx1m < o.x + o.w + m && o.x - m < bx2m && by1m < o.y + o.h + m && o.y - m < by2m) return false;
  }
  return true;
}

function buildObstacleIndex(obstacles: readonly Box[], needW: number, needH: number, gap: number): ObstacleIndex {
  const count = obstacles.length;
  const x1 = new Float64Array(count);
  const y1 = new Float64Array(count);
  const x2 = new Float64Array(count);
  const y2 = new Float64Array(count);
  let sizeSum = 0;
  for (let i = 0; i < count; i++) {
    const o = obstacles[i] as Box;
    x1[i] = o.x;
    y1[i] = o.y;
    x2[i] = o.x + o.w;
    y2[i] = o.y + o.h;
    sizeSum += o.w > o.h ? o.w : o.h;
  }
  if (count <= GRID_MIN_OBSTACLES) {
    return {
      count,
      x1,
      y1,
      x2,
      y2,
      cellSize: 0,
      invCellSize: 0,
      heads: null,
      next: null,
      items: null,
      oversized: null,
    };
  }
  const avgSize = sizeSum / count;
  const cellSize = Math.max(64, Math.min(4096, Math.max(needW + gap, needH + gap, avgSize)));
  const invCellSize = 1 / cellSize;

  // Two-pass flat linked-list build: zero per-cell JS array allocations.
  let totalEntries = 0;
  let oversizedCount = 0;
  for (let i = 0; i < count; i++) {
    const cx1 = Math.floor((x1[i] as number) * invCellSize);
    const cy1 = Math.floor((y1[i] as number) * invCellSize);
    const cx2 = Math.floor((x2[i] as number) * invCellSize);
    const cy2 = Math.floor((y2[i] as number) * invCellSize);
    const span = (cx2 - cx1 + 1) * (cy2 - cy1 + 1);
    if (
      cx1 < -GRID_KEY_OFFSET ||
      cx2 >= GRID_KEY_OFFSET ||
      cy1 < -GRID_KEY_OFFSET ||
      cy2 >= GRID_KEY_OFFSET ||
      span > GRID_MAX_CELLS_PER_OBSTACLE
    ) {
      oversizedCount++;
    } else {
      totalEntries += span;
    }
  }
  const heads = new Map<number, number>();
  const next = new Int32Array(totalEntries);
  const items = new Int32Array(totalEntries);
  const oversized = oversizedCount > 0 ? new Int32Array(oversizedCount) : null;
  let edge = 0;
  let over = 0;
  for (let i = 0; i < count; i++) {
    const cx1 = Math.floor((x1[i] as number) * invCellSize);
    const cy1 = Math.floor((y1[i] as number) * invCellSize);
    const cx2 = Math.floor((x2[i] as number) * invCellSize);
    const cy2 = Math.floor((y2[i] as number) * invCellSize);
    const span = (cx2 - cx1 + 1) * (cy2 - cy1 + 1);
    if (
      cx1 < -GRID_KEY_OFFSET ||
      cx2 >= GRID_KEY_OFFSET ||
      cy1 < -GRID_KEY_OFFSET ||
      cy2 >= GRID_KEY_OFFSET ||
      span > GRID_MAX_CELLS_PER_OBSTACLE
    ) {
      if (oversized) oversized[over++] = i;
      continue;
    }
    for (let cy = cy1; cy <= cy2; cy++) {
      const rowKey = cy + GRID_KEY_OFFSET + GRID_KEY_OFFSET * GRID_KEY_STRIDE;
      for (let cx = cx1; cx <= cx2; cx++) {
        const key = cx * GRID_KEY_STRIDE + rowKey;
        const prev = heads.get(key);
        items[edge] = i;
        next[edge] = prev === undefined ? -1 : prev;
        heads.set(key, edge++);
      }
    }
  }
  return { count, x1, y1, x2, y2, cellSize, invCellSize, heads, next, items, oversized };
}

/** Whether a box at (x, y) of `need` keeps `gap` away from every obstacle (with `top` more room above it). */
function freeAt(x: number, y: number, need: Size, top: number, gap: number, index: ObstacleIndex): boolean {
  const bx1 = x;
  const by1 = y - top;
  const bx2 = x + need.w;
  const by2 = y + need.h;
  const m = gap / 2;
  const bx1m = bx1 - m;
  const bx2m = bx2 + m;
  const by1m = by1 - m;
  const by2m = by2 + m;
  const { x1, y1, x2, y2, heads, next, items, oversized, count, invCellSize } = index;
  if (!heads || !next || !items) {
    for (let i = 0; i < count; i++) {
      if (
        bx1m < (x2[i] as number) + m &&
        (x1[i] as number) - m < bx2m &&
        by1m < (y2[i] as number) + m &&
        (y1[i] as number) - m < by2m
      ) {
        return false;
      }
    }
    return true;
  }
  if (oversized) {
    for (let k = 0; k < oversized.length; k++) {
      const i = oversized[k] as number;
      if (
        bx1m < (x2[i] as number) + m &&
        (x1[i] as number) - m < bx2m &&
        by1m < (y2[i] as number) + m &&
        (y1[i] as number) - m < by2m
      ) {
        return false;
      }
    }
  }
  const cx1 = Math.floor((bx1 - gap) * invCellSize);
  const cy1 = Math.floor((by1 - gap) * invCellSize);
  const cx2 = Math.floor((bx2 + gap) * invCellSize);
  const cy2 = Math.floor((by2 + gap) * invCellSize);
  if (
    cx1 < -GRID_KEY_OFFSET ||
    cx2 >= GRID_KEY_OFFSET ||
    cy1 < -GRID_KEY_OFFSET ||
    cy2 >= GRID_KEY_OFFSET ||
    (cx2 - cx1 + 1) * (cy2 - cy1 + 1) > count
  ) {
    for (let i = 0; i < count; i++) {
      if (
        bx1m < (x2[i] as number) + m &&
        (x1[i] as number) - m < bx2m &&
        by1m < (y2[i] as number) + m &&
        (y1[i] as number) - m < by2m
      ) {
        return false;
      }
    }
    return true;
  }
  for (let cy = cy1; cy <= cy2; cy++) {
    for (let cx = cx1; cx <= cx2; cx++) {
      let e = heads.get(cellHash(cx, cy));
      while (e !== undefined && e !== -1) {
        const i = items[e] as number;
        if (
          bx1m < (x2[i] as number) + m &&
          (x1[i] as number) - m < bx2m &&
          by1m < (y2[i] as number) + m &&
          (y1[i] as number) - m < by2m
        ) {
          return false;
        }
        e = next[e] as number;
      }
    }
  }
  return true;
}

/** The free spot nearest to `target` (a top-left corner) on rings around it, or null when none is near. */
function nearestFree(target: Point, need: Size, top: number, gap: number, obstacles: readonly Box[]): Point | null {
  if (freeAtLinear(target.x, target.y, need, top, gap, obstacles)) return target;
  const index = buildObstacleIndex(obstacles, need.w, need.h + top, gap);
  const step = Math.max(16, gap, Math.min(need.w, need.h) / 3);
  let tries = 1;
  for (let ring = 1; tries < MAX_TRIES; ring++) {
    let bestX = 0;
    let bestY = 0;
    let found = false;
    let bestDistSq = Number.POSITIVE_INFINITY;
    const rSq = ring * ring;
    for (let i = -ring; i <= ring; i++) {
      const distSq = i * i + rSq;
      tries += 2;
      if (distSq >= bestDistSq) continue;
      const sx = target.x + i * step;
      const syTop = target.y - ring * step;
      if (freeAt(sx, syTop, need, top, gap, index)) {
        bestX = sx;
        bestY = syTop;
        found = true;
        bestDistSq = distSq;
        continue;
      }
      const syBot = target.y + ring * step;
      if (freeAt(sx, syBot, need, top, gap, index)) {
        bestX = sx;
        bestY = syBot;
        found = true;
        bestDistSq = distSq;
      }
    }
    for (let j = -ring + 1; j < ring; j++) {
      const distSq = rSq + j * j;
      tries += 2;
      if (distSq >= bestDistSq) continue;
      const sy = target.y + j * step;
      const sxLeft = target.x - ring * step;
      if (freeAt(sxLeft, sy, need, top, gap, index)) {
        bestX = sxLeft;
        bestY = sy;
        found = true;
        bestDistSq = distSq;
        continue;
      }
      const sxRight = target.x + ring * step;
      if (freeAt(sxRight, sy, need, top, gap, index)) {
        bestX = sxRight;
        bestY = sy;
        found = true;
        bestDistSq = distSq;
      }
    }
    if (found) return { x: bestX, y: bestY };
  }
  return null;
}

/** The top-level shape added last (the highest stacking key), whose right side the next things go to. */
function lastTopLevel(shapes: readonly ShapeView[]): ShapeView | null {
  let last: ShapeView | null = null;
  for (const shape of shapes) {
    if (shape.parent || shape.type === "arrow") continue;
    if (!last || shape.z > last.z) last = shape;
  }
  return last;
}

/**
 * Free room for `count` boxes of `w`×`h` (`gap` apart, and `gap` away from everything): around `near` when given,
 * else to the right of what was added last (a new row under everything once a row is past 7200 units wide), the
 * nearest spot that is free. With `frame`, inside a new frame (its box comes back too, with `gap` of padding and room
 * for its name above it); with `within`, inside that existing frame, which grows when it has no room left. The boxes
 * never overlap anything on the canvas, nor each other.
 */
export function placeBoxes(doc: Y.Doc, opts: PlaceOptions): Placement {
  const count = Math.min(500, Math.max(1, Math.floor(positive(opts.count, 1))));
  const w = positive(opts.w, 200);
  const h = positive(opts.h, 200);
  const gap = typeof opts.gap === "number" && Number.isFinite(opts.gap) && opts.gap >= 0 ? opts.gap : 40;
  const shapes = readShapes(doc, { text: false });
  const byId = shapeIndex(shapes);
  const grid = gridOf(count, w, h, gap);
  const at = (origin: Point, pad: number): Box[] =>
    grid.cells.map((cell) => ({ x: origin.x + pad + cell.x, y: origin.y + pad + cell.y, w, h }));
  if (opts.within) return placeWithin(shapes, byId, opts.within, grid, gap, (origin) => at(origin, 0));
  const pad = opts.frame ? gap : 0;
  const need = { w: grid.width + 2 * pad, h: grid.height + 2 * pad };
  const top = opts.frame ? FRAME_LABEL : 0;
  const obstacles: Box[] = new Array(shapes.length);
  let x1 = Number.POSITIVE_INFINITY;
  let y1 = Number.POSITIVE_INFINITY;
  let x2 = Number.NEGATIVE_INFINITY;
  let y2 = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < shapes.length; i++) {
    const b = shapeBounds(shapes[i] as ShapeView, byId);
    obstacles[i] = b;
    const bx2 = b.x + b.w;
    const by2 = b.y + b.h;
    if (b.x < x1) x1 = b.x;
    if (bx2 < x1) x1 = bx2;
    if (b.y < y1) y1 = b.y;
    if (by2 < y1) y1 = by2;
    if (b.x > x2) x2 = b.x;
    if (bx2 > x2) x2 = bx2;
    if (b.y > y2) y2 = b.y;
    if (by2 > y2) y2 = by2;
  }
  const bounds: Box | null = Number.isFinite(x1) ? { x: x1, y: y1, w: x2 - x1, h: y2 - y1 } : null;
  const near = opts.near && Number.isFinite(opts.near.x) && Number.isFinite(opts.near.y) ? opts.near : null;
  let origin: Point;
  if (!bounds) {
    origin = near ? { x: near.x - need.w / 2, y: near.y - need.h / 2 } : { x: 0, y: top };
  } else {
    // Below everything is free for sure: where things go when nothing near the target is.
    const below = { x: bounds.x, y: bounds.y + bounds.h + 2 * gap + top };
    let target: Point;
    if (near) target = { x: near.x - need.w / 2, y: near.y - need.h / 2 };
    else {
      const last = lastTopLevel(shapes);
      const anchor = last ? shapeBounds(last, byId) : bounds;
      const right = anchor.x + anchor.w + 2 * gap;
      target = right + need.w - bounds.x <= MAX_ROW_WIDTH ? { x: right, y: anchor.y + top } : below;
    }
    origin = nearestFree(target, need, top, gap, obstacles) ?? below;
  }
  const boxes = at(origin, pad);
  return opts.frame ? { frame: { x: origin.x, y: origin.y, w: need.w, h: need.h }, boxes } : { boxes };
}

/** Whether `other`, outside the frame's current box, would end up inside it once it grows to `next`. */
function swallows(other: Box, current: Box, next: Box): boolean {
  return !rectsIntersect(other, current) && rectsIntersect(other, next);
}

function placeWithin(
  shapes: readonly ShapeView[],
  byId: ReadonlyMap<string, ShapeView>,
  frameId: string,
  grid: Grid,
  gap: number,
  at: (origin: Point) => Box[],
): Placement {
  const frame = byId.get(frameId);
  if (frame?.type !== "frame") throw new LiveEditError("not_found", `No frame ${frameId}`);
  const box: Box = { x: frame.x, y: frame.y, w: frame.w, h: frame.h };
  const outer = new Set([frameId, ...ancestorsOf(frameId, byId)]);
  const obstacles = shapes.filter((s) => !outer.has(s.id)).map((s) => shapeBounds(s, byId));
  const need = { w: grid.width, h: grid.height };
  const index = buildObstacleIndex(obstacles, need.w, need.h, gap);
  // Inside, row by row from the top left.
  const step = Math.max(8, gap / 2);
  let tries = 0;
  for (let y = box.y + gap; y + need.h <= box.y + box.h - gap && tries < MAX_TRIES; y += step) {
    for (let x = box.x + gap; x + need.w <= box.x + box.w - gap && tries < MAX_TRIES; x += step) {
      tries++;
      if (freeAt(x, y, need, 0, gap, index)) return { boxes: at({ x, y }) };
    }
  }
  const grown = (origin: Point): Placement => {
    const right = Math.max(box.x + box.w, origin.x + need.w + gap);
    const bottom = Math.max(box.y + box.h, origin.y + need.h + gap);
    const next = { x: box.x, y: box.y, w: right - box.x, h: bottom - box.y };
    return { boxes: at(origin), grow: { id: frameId, box: next } };
  };
  const fits = (origin: Point): boolean => {
    if (!freeAt(origin.x, origin.y, need, 0, gap, index)) return false;
    const next = grown(origin).grow?.box ?? box;
    return !obstacles.some((other) => swallows(other, box, next));
  };
  const inside = obstacles.filter((other) => rectsIntersect(other, box));
  // Under what's in it (the frame growing down), else beside it (the frame growing right).
  const under = { x: box.x + gap, y: Math.max(box.y, ...inside.map((o) => o.y + o.h)) + gap };
  if (fits(under)) return grown(under);
  const beside = { x: Math.max(box.x, ...inside.map((o) => o.x + o.w)) + gap, y: box.y + gap };
  if (fits(beside)) return grown(beside);
  // Below everything in the boxes' column: free for sure, the frame growing down to it.
  const left = box.x;
  const right = box.x + need.w + 2 * gap;
  const column = obstacles.filter((o) => o.x < right && o.x + o.w > left);
  const lowest = Math.max(box.y + box.h, ...column.map((o) => o.y + o.h));
  return grown({ x: box.x + gap, y: lowest + gap });
}
