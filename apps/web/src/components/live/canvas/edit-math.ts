import {
  type ArrowEnd,
  type ArrowRoute,
  type Box,
  center,
  containsPoint,
  descendantsOf,
  type ImageCrop,
  type Point,
  rectsIntersect,
  routeArrow,
  type ShapeView,
  shapeBounds,
  union,
} from "@dougbot/live/canvas";

/**
 * The canvas editor's geometry (ADR 0196 §2), apart from React so it is tested on its own: what a press lands on,
 * what a marquee takes, how a box follows a resize handle (turned shapes too), the angle a rotation handle gives, and
 * where an arrow's line runs.
 */

/** A resize handle: the corners and the middles of the sides. */
export type Handle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

export const HANDLES: readonly Handle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
export const CORNERS: readonly Handle[] = ["nw", "ne", "se", "sw"];

/** Which way each handle pulls: -1 the left or top side, 1 the right or bottom one, 0 neither. */
export const HANDLE_DIR: Record<Handle, readonly [number, number]> = {
  nw: [-1, -1],
  n: [0, -1],
  ne: [1, -1],
  e: [1, 0],
  se: [1, 1],
  s: [0, 1],
  sw: [-1, 1],
  w: [-1, 0],
};

/** The smallest a shape gets by its handles, in world units. */
export const MIN_SIDE = 16;

const rad = (deg: number) => (deg * Math.PI) / 180;

function rotate(p: Point, deg: number): Point {
  if (!deg) return { x: p.x, y: p.y };
  const a = rad(deg);
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  return { x: p.x * cos - p.y * sin, y: p.x * sin + p.y * cos };
}

/** Where a handle sits on a (turned) box, in world units. */
export function handlePoint(box: Box, rot: number, handle: Handle): Point {
  const [hx, hy] = HANDLE_DIR[handle];
  const c = center(box);
  const off = rotate({ x: (hx * box.w) / 2, y: (hy * box.h) / 2 }, rot);
  return { x: c.x + off.x, y: c.y + off.y };
}

/**
 * A box dragged by one of its handles by `delta` (world units): the opposite side or corner stays where it is, also
 * on a turned box. `ratio` keeps its proportions (pictures always; Shift for the rest); no side goes under `min`.
 */
export function resizeBox(
  box: Box,
  rot: number,
  handle: Handle,
  delta: Point,
  opts: { ratio?: boolean; min?: number } = {},
): Box {
  const min = opts.min ?? MIN_SIDE;
  const [hx, hy] = HANDLE_DIR[handle];
  const local = rotate(delta, -rot);
  let w = box.w + hx * local.x;
  let h = box.h + hy * local.y;
  if (opts.ratio && box.w > 0 && box.h > 0) {
    const r = box.w / box.h;
    if (hx !== 0 && hy !== 0) {
      // A corner: the side pulled further leads.
      if (Math.abs(w / box.w) > Math.abs(h / box.h)) h = w / r;
      else w = h * r;
    } else if (hx !== 0) h = w / r;
    else w = h * r;
    if (w < min || h < min) {
      const k = Math.max(min / Math.max(w, 1e-9), min / Math.max(h, 1e-9));
      w *= k;
      h *= k;
    }
  } else {
    w = Math.max(min, w);
    h = Math.max(min, h);
  }
  // The fixed point: the side or corner opposite the handle (its middle, along a side that doesn't move).
  const c = center(box);
  const anchorLocal = { x: (-hx * box.w) / 2, y: (-hy * box.h) / 2 };
  const anchor = rotate(anchorLocal, rot);
  const anchorWorld = { x: c.x + anchor.x, y: c.y + anchor.y };
  const nextLocal = rotate({ x: (-hx * w) / 2, y: (-hy * h) / 2 }, rot);
  const nc = { x: anchorWorld.x - nextLocal.x, y: anchorWorld.y - nextLocal.y };
  return { x: nc.x - w / 2, y: nc.y - h / 2, w, h };
}

/**
 * Several shapes resized together by a corner of the box around them: each one keeps its place and size relative
 * to that box (`ratio` keeps the group's proportions).
 */
export function scaleGroup(
  bounds: Box,
  handle: Handle,
  delta: Point,
  boxes: readonly Box[],
  opts: { ratio?: boolean } = {},
): { bounds: Box; boxes: Box[] } {
  const next = resizeBox(bounds, 0, handle, delta, { ratio: opts.ratio, min: MIN_SIDE });
  const kx = bounds.w > 0 ? next.w / bounds.w : 1;
  const ky = bounds.h > 0 ? next.h / bounds.h : 1;
  return {
    bounds: next,
    boxes: boxes.map((b) => ({
      x: next.x + (b.x - bounds.x) * kx,
      y: next.y + (b.y - bounds.y) * ky,
      w: Math.max(1, b.w * kx),
      h: Math.max(1, b.h * ky),
    })),
  };
}

/** The angle (degrees, 0..360) a rotation handle above the box gives with the pointer at `p`; Shift snaps to 15°. */
export function rotationAt(c: Point, p: Point, snap = false): number {
  let deg = (Math.atan2(p.y - c.y, p.x - c.x) * 180) / Math.PI + 90;
  if (snap) deg = Math.round(deg / 15) * 15;
  return ((deg % 360) + 360) % 360;
}

/** How far `p` is from the segment `a`–`b`. */
export function distanceToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = dx * dx + dy * dy;
  const t = len === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** How far `p` is from a line through `points` (one point: from it; none: endless). */
export function distanceToPolyline(p: Point, points: readonly Point[]): number {
  if (points.length === 1) {
    const only = points[0] as Point;
    return Math.hypot(p.x - only.x, p.y - only.y);
  }
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i + 1 < points.length; i++) {
    best = Math.min(best, distanceToSegment(p, points[i] as Point, points[i + 1] as Point));
  }
  return best;
}

/** A point in a turned shape's own (unturned) frame. */
function unturned(s: Box & { rot?: number }, p: Point): Point {
  if (!s.rot) return p;
  const c = center(s);
  const q = rotate({ x: p.x - c.x, y: p.y - c.y }, -s.rot);
  return { x: c.x + q.x, y: c.y + q.y };
}

/** A pen stroke's points in the world (they are kept from its box's corner). */
export function strokePoints(s: Pick<ShapeView, "x" | "y" | "points">): Point[] {
  const pts = s.points ?? [];
  const out: Point[] = [];
  for (let i = 0; i + 1 < pts.length; i += 2) {
    out.push({ x: s.x + (pts[i] as number), y: s.y + (pts[i + 1] as number) });
  }
  return out;
}

/** Points a curve is drawn through, to take and outline it (`routeArrow`'s path, which every app draws). */
const CURVE_STEPS = 16;

/** The points along an arrow's route: its two ends, the corners of an elbow, or a curve's points. */
export function routePoints(
  line: { x1: number; y1: number; x2: number; y2: number },
  route: ArrowRoute | undefined,
): Point[] {
  const a = { x: line.x1, y: line.y1 };
  const b = { x: line.x2, y: line.y2 };
  if (!route || route === "straight") return [a, b];
  const d = routeArrow(line, route).d;
  const n = (d.match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi) ?? []).map(Number);
  if (d.includes("Q")) {
    const [sx = a.x, sy = a.y, cx = a.x, cy = a.y, ex = b.x, ey = b.y] = n;
    const out: Point[] = [];
    for (let i = 0; i <= CURVE_STEPS; i++) {
      const t = i / CURVE_STEPS;
      const u = 1 - t;
      out.push({ x: u * u * sx + 2 * u * t * cx + t * t * ex, y: u * u * sy + 2 * u * t * cy + t * t * ey });
    }
    return out;
  }
  const out: Point[] = [];
  for (let i = 0; i + 1 < n.length; i += 2) out.push({ x: n[i] as number, y: n[i + 1] as number });
  return out.length >= 2 ? out : [a, b];
}

/**
 * A pen stroke's points (x, y pairs) made lighter to keep: points nearer than `tolerance` to the line between the
 * ones kept around them go (Ramer-Douglas-Peucker), at most `max` numbers are left (every so many kept past that),
 * each rounded to a hundredth. The stroke still reads the same: its path is smoothed when drawn (`strokePath`).
 */
export function thinStroke(points: readonly number[], tolerance: number, max = 4000): number[] {
  const n = Math.floor(points.length / 2);
  const at = (i: number): Point => ({ x: points[2 * i] as number, y: points[2 * i + 1] as number });
  const r = (v: number) => Math.round(v * 100) / 100;
  let kept: number[];
  if (n <= 2) kept = Array.from({ length: n }, (_, i) => i);
  else {
    const keep = new Uint8Array(n);
    keep[0] = 1;
    keep[n - 1] = 1;
    const spans: [number, number][] = [[0, n - 1]];
    while (spans.length) {
      const [i, j] = spans.pop() as [number, number];
      let far = tolerance;
      let pick = -1;
      for (let k = i + 1; k < j; k++) {
        const d = distanceToSegment(at(k), at(i), at(j));
        if (d > far) {
          far = d;
          pick = k;
        }
      }
      if (pick >= 0) {
        keep[pick] = 1;
        spans.push([i, pick], [pick, j]);
      }
    }
    kept = [];
    for (let i = 0; i < n; i++) if (keep[i]) kept.push(i);
  }
  const most = Math.max(2, Math.floor(max / 2));
  if (kept.length > most) {
    const step = (kept.length - 1) / (most - 1);
    const all = kept;
    kept = Array.from({ length: most }, (_, i) => all[Math.round(i * step)] as number);
  }
  return kept.flatMap((i) => [r(points[2 * i] as number), r(points[2 * i + 1] as number)]);
}

/** A picture's whole extent in the world, of which its box shows the part its crop says (ADR 0196 §2). */
export function fullImageBox(shape: Box & { crop?: ImageCrop }): Box {
  const c = shape.crop ?? { x: 0, y: 0, w: 1, h: 1 };
  const w = shape.w / c.w;
  const h = shape.h / c.h;
  return { x: shape.x - c.x * w, y: shape.y - c.y * h, w, h };
}

/**
 * The crop window dragged by `delta` (world units): by a handle, the opposite side staying put, or moved whole, always
 * inside the picture and never smaller than `min` on a side.
 */
export function dragCrop(rect: Box, full: Box, handle: Handle | "move", delta: Point, min = MIN_SIDE): Box {
  const right = full.x + full.w;
  const bottom = full.y + full.h;
  if (handle === "move") {
    const x = Math.min(Math.max(rect.x + delta.x, full.x), right - rect.w);
    const y = Math.min(Math.max(rect.y + delta.y, full.y), bottom - rect.h);
    return { x, y, w: rect.w, h: rect.h };
  }
  const side = Math.min(min, full.w, full.h);
  const [hx, hy] = HANDLE_DIR[handle];
  let x1 = rect.x;
  let y1 = rect.y;
  let x2 = rect.x + rect.w;
  let y2 = rect.y + rect.h;
  if (hx < 0) x1 = Math.min(Math.max(x1 + delta.x, full.x), x2 - side);
  if (hx > 0) x2 = Math.max(Math.min(x2 + delta.x, right), x1 + side);
  if (hy < 0) y1 = Math.min(Math.max(y1 + delta.y, full.y), y2 - side);
  if (hy > 0) y2 = Math.max(Math.min(y2 + delta.y, bottom), y1 + side);
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

/** What a crop window makes of a picture: its new box (the window) and the part shown (null: the whole picture). */
export function cropFrom(rect: Box, full: Box): { box: Box; crop: ImageCrop | null } {
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  const x = clamp((rect.x - full.x) / full.w);
  const y = clamp((rect.y - full.y) / full.h);
  const w = Math.min(clamp(rect.w / full.w), 1 - x);
  const h = Math.min(clamp(rect.h / full.h), 1 - y);
  const whole = x < 1e-3 && y < 1e-3 && w > 1 - 2e-3 && h > 1 - 2e-3;
  return { box: { x: rect.x, y: rect.y, w: rect.w, h: rect.h }, crop: whole ? null : { x, y, w, h } };
}

function resolveEndShape(end: ArrowEnd | undefined, shape: ShapeView | undefined): Box | Point | null {
  if (!end) return null;
  if ("shape" in end) {
    return shape && shape.type !== "arrow" ? { x: shape.x, y: shape.y, w: shape.w, h: shape.h } : null;
  }
  return end;
}

/** An arrow's line given its already-resolved endpoint shapes (lets `memo(ArrowOf)` skip unrelated shapes). */
export function arrowLineBetween(
  arrow: ShapeView,
  fromShape: ShapeView | undefined,
  toShape: ShapeView | undefined,
): { x1: number; y1: number; x2: number; y2: number } | null {
  const from = resolveEndShape(arrow.from, fromShape);
  const to = resolveEndShape(arrow.to, toShape);
  if (!from || !to) return null;
  const a = "w" in from ? center(from) : from;
  const b = "w" in to ? center(to) : to;
  const start = "w" in from ? exitPoint(from, b) : a;
  const end = "w" in to ? exitPoint(to, a) : b;
  return { x1: start.x, y1: start.y, x2: end.x, y2: end.y };
}

/** An arrow's line now: its ends' boxes from border to border (bound ends follow their shapes), or null. */
export function arrowLine(
  arrow: ShapeView,
  byId: ReadonlyMap<string, ShapeView>,
): { x1: number; y1: number; x2: number; y2: number } | null {
  const fromShape = arrow.from && "shape" in arrow.from ? byId.get(arrow.from.shape) : undefined;
  const toShape = arrow.to && "shape" in arrow.to ? byId.get(arrow.to.shape) : undefined;
  return arrowLineBetween(arrow, fromShape, toShape);
}

/** Where the line from a box's center towards `toward` leaves the box, a little outside it. */
function exitPoint(box: Box, toward: Point): Point {
  const c = center(box);
  const dx = toward.x - c.x;
  const dy = toward.y - c.y;
  if (dx === 0 && dy === 0) return c;
  const tx = dx === 0 ? Number.POSITIVE_INFINITY : Math.abs(box.w / 2 / dx);
  const ty = dy === 0 ? Number.POSITIVE_INFINITY : Math.abs(box.h / 2 / dy);
  const t = Math.min(tx, ty, 1);
  const len = Math.hypot(dx, dy);
  // A few units of air between the shape and the arrow's end.
  const gap = t < 1 ? 6 / len : 0;
  return { x: c.x + dx * (t + gap), y: c.y + dy * (t + gap) };
}

/** The filled head of an arrow ending at (x2, y2), as polygon points, `size` world units long. */
export function arrowHead(line: { x1: number; y1: number; x2: number; y2: number }, size = 14): string {
  const angle = Math.atan2(line.y2 - line.y1, line.x2 - line.x1);
  const spread = Math.PI / 7;
  const p = (a: number) => `${line.x2 - size * Math.cos(a)},${line.y2 - size * Math.sin(a)}`;
  return `${line.x2},${line.y2} ${p(angle - spread)} ${p(angle + spread)}`;
}

/** How near (screen pixels) a press must be to an arrow or a frame's edge to take it. */
export const HIT_SLOP = 6;

/** What a press on a shape's body takes: a frame's inside is room for a marquee unless the frame is chosen. */
export type HitPart = "body" | "frameInside" | "frameEdge";

interface Aabb {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface RotatedAabb extends Aabb {
  /** Multiplier for growing the AABB when the shape is expanded by `slop` on each local side (`|cos| + |sin|`). */
  slopMul: number;
}

interface ArrowHitCache extends Aabb {
  fromRef: ShapeView | undefined;
  toRef: ShapeView | undefined;
  fx: number;
  fy: number;
  fw: number;
  fh: number;
  tx: number;
  ty: number;
  tw: number;
  th: number;
  points: Point[] | null;
}

const rotatedAabbCache = new WeakMap<ShapeView, RotatedAabb>();
const drawAabbCache = new WeakMap<ShapeView, Aabb | null>();
const arrowHitCache = new WeakMap<ShapeView, ArrowHitCache>();

function rotatedAabbOf(s: ShapeView): RotatedAabb {
  const cached = rotatedAabbCache.get(s);
  if (cached) return cached;
  const a = rad(s.rot ?? 0);
  const cos = Math.abs(Math.cos(a));
  const sin = Math.abs(Math.sin(a));
  const hw = (s.w * cos + s.h * sin) / 2;
  const hh = (s.w * sin + s.h * cos) / 2;
  const cx = s.x + s.w / 2;
  const cy = s.y + s.h / 2;
  const entry: RotatedAabb = {
    minX: cx - hw,
    minY: cy - hh,
    maxX: cx + hw,
    maxY: cy + hh,
    slopMul: cos + sin,
  };
  rotatedAabbCache.set(s, entry);
  return entry;
}

function drawAabbOf(s: ShapeView): Aabb | null {
  const cached = drawAabbCache.get(s);
  if (cached !== undefined) return cached;
  const pts = s.points;
  if (!pts || pts.length < 2) {
    drawAabbCache.set(s, null);
    return null;
  }
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let i = 0; i + 1 < pts.length; i += 2) {
    const x = s.x + (pts[i] as number);
    const y = s.y + (pts[i + 1] as number);
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  let box: Aabb = { minX, minY, maxX, maxY };
  if (s.rot) {
    // Rotate the 4 corners of the unturned points box around `center(s)` so world-space AABB rejection is exact.
    const c = center(s);
    const a = rad(s.rot);
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    let rMinX = Number.POSITIVE_INFINITY;
    let rMinY = Number.POSITIVE_INFINITY;
    let rMaxX = Number.NEGATIVE_INFINITY;
    let rMaxY = Number.NEGATIVE_INFINITY;
    for (const [bx, by] of [
      [minX, minY],
      [maxX, minY],
      [maxX, maxY],
      [minX, maxY],
    ] as const) {
      const dx = bx - c.x;
      const dy = by - c.y;
      const rx = c.x + dx * cos - dy * sin;
      const ry = c.y + dx * sin + dy * cos;
      if (rx < rMinX) rMinX = rx;
      if (rx > rMaxX) rMaxX = rx;
      if (ry < rMinY) rMinY = ry;
      if (ry > rMaxY) rMaxY = ry;
    }
    box = { minX: rMinX, minY: rMinY, maxX: rMaxX, maxY: rMaxY };
  }
  drawAabbCache.set(s, box);
  return box;
}

/** Distance from `p` to a flat `[x0, y0, x1, y1, ...]` polyline offset by `(ox, oy)` without allocating Point objects. */
function distanceToFlatPolyline(p: Point, ox: number, oy: number, pts: readonly number[]): number {
  const n = pts.length >> 1;
  if (n === 0) return Number.POSITIVE_INFINITY;
  if (n === 1) return Math.hypot(p.x - (ox + (pts[0] as number)), p.y - (oy + (pts[1] as number)));
  let best = Number.POSITIVE_INFINITY;
  let ax = ox + (pts[0] as number);
  let ay = oy + (pts[1] as number);
  for (let i = 2; i + 1 < pts.length; i += 2) {
    const bx = ox + (pts[i] as number);
    const by = oy + (pts[i + 1] as number);
    const dx = bx - ax;
    const dy = by - ay;
    const len = dx * dx + dy * dy;
    const t = len === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - ax) * dx + (p.y - ay) * dy) / len));
    const d = Math.hypot(p.x - (ax + t * dx), p.y - (ay + t * dy));
    if (d < best) best = d;
    ax = bx;
    ay = by;
  }
  return best;
}

function arrowHitOf(s: ShapeView, byId: ReadonlyMap<string, ShapeView>): ArrowHitCache {
  const fromRef = s.from && "shape" in s.from ? byId.get(s.from.shape) : undefined;
  const toRef = s.to && "shape" in s.to ? byId.get(s.to.shape) : undefined;
  const fx = fromRef ? fromRef.x : Number.NaN;
  const fy = fromRef ? fromRef.y : Number.NaN;
  const fw = fromRef ? fromRef.w : Number.NaN;
  const fh = fromRef ? fromRef.h : Number.NaN;
  const tx = toRef ? toRef.x : Number.NaN;
  const ty = toRef ? toRef.y : Number.NaN;
  const tw = toRef ? toRef.w : Number.NaN;
  const th = toRef ? toRef.h : Number.NaN;
  const cached = arrowHitCache.get(s);
  if (
    cached &&
    cached.fromRef === fromRef &&
    cached.toRef === toRef &&
    (!fromRef || (cached.fx === fx && cached.fy === fy && cached.fw === fw && cached.fh === fh)) &&
    (!toRef || (cached.tx === tx && cached.ty === ty && cached.tw === tw && cached.th === th))
  ) {
    return cached;
  }
  const line = arrowLineBetween(s, fromRef, toRef);
  let points: Point[] | null = null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  if (line) {
    points = routePoints(line, s.route);
    for (const q of points) {
      if (q.x < minX) minX = q.x;
      if (q.x > maxX) maxX = q.x;
      if (q.y < minY) minY = q.y;
      if (q.y > maxY) maxY = q.y;
    }
  }
  const entry: ArrowHitCache = { fromRef, toRef, fx, fy, fw, fh, tx, ty, tw, th, points, minX, minY, maxX, maxY };
  arrowHitCache.set(s, entry);
  return entry;
}

/**
 * The topmost shape under the world point `p` (`z`: the zoom, for slop in screen pixels): arrows near their line,
 * frames on their edge or (as `frameInside`) anywhere inside, the rest inside their turned box. Locked shapes are
 * taken too (they still select; they don't move).
 */
export function hitShape(
  shapes: readonly ShapeView[],
  byId: ReadonlyMap<string, ShapeView>,
  p: Point,
  z: number,
): { id: string; part: HitPart } | null {
  const slop = HIT_SLOP / z;
  const px = p.x;
  const py = p.y;
  let inside: string | null = null;
  for (let i = shapes.length - 1; i >= 0; i--) {
    const s = shapes[i];
    if (!s) continue;
    if (s.type === "arrow") {
      const hit = arrowHitOf(s, byId);
      if (!hit.points) continue;
      const reach = slop + (s.strokeWidth ?? 2) / 2;
      if (px < hit.minX - reach || px > hit.maxX + reach || py < hit.minY - reach || py > hit.maxY + reach) continue;
      if (distanceToPolyline(p, hit.points) <= reach) return { id: s.id, part: "body" };
      continue;
    }
    if (s.type === "draw") {
      // A pen stroke is taken near its line, not anywhere in its box (a circle drawn round a picture leaves it free).
      const box = drawAabbOf(s);
      if (!box) continue;
      const reach = slop + (s.strokeWidth ?? (s.tool === "marker" ? 16 : 4)) / 2;
      if (px < box.minX - reach || px > box.maxX + reach || py < box.minY - reach || py > box.maxY + reach) continue;
      const pts = s.points as readonly number[];
      if (distanceToFlatPolyline(unturned(s, p), s.x, s.y, pts) <= reach) return { id: s.id, part: "body" };
      continue;
    }
    if (s.type === "frame") {
      if (!s.rot) {
        if (px < s.x - slop || px > s.x + s.w + slop || py < s.y - slop || py > s.y + s.h + slop) continue;
        if (
          s.w - 2 * slop <= 0 ||
          s.h - 2 * slop <= 0 ||
          px < s.x + slop ||
          px > s.x + s.w - slop ||
          py < s.y + slop ||
          py > s.y + s.h - slop
        ) {
          return { id: s.id, part: "frameEdge" };
        }
        inside ??= s.id;
        continue;
      }
      const box = rotatedAabbOf(s);
      const pad = slop * box.slopMul;
      if (px < box.minX - pad || px > box.maxX + pad || py < box.minY - pad || py > box.maxY + pad) continue;
      const grown = { x: s.x - slop, y: s.y - slop, w: s.w + 2 * slop, h: s.h + 2 * slop };
      if (!containsPoint(grown, p, s.rot)) continue;
      const shrunk = { x: s.x + slop, y: s.y + slop, w: s.w - 2 * slop, h: s.h - 2 * slop };
      if (shrunk.w <= 0 || shrunk.h <= 0 || !containsPoint(shrunk, p, s.rot)) return { id: s.id, part: "frameEdge" };
      // Frames are drawn first: anything else over this point wins, so keep looking and fall back to the frame.
      inside ??= s.id;
      continue;
    }
    if (!s.rot) {
      if (px >= s.x && px <= s.x + s.w && py >= s.y && py <= s.y + s.h) return { id: s.id, part: "body" };
      continue;
    }
    const box = rotatedAabbOf(s);
    if (px < box.minX || px > box.maxX || py < box.minY || py > box.maxY) continue;
    if (containsPoint(s, p, s.rot)) return { id: s.id, part: "body" };
  }
  return inside ? { id: inside, part: "frameInside" } : null;
}

/**
 * What a marquee over the world box `rect` takes: shapes it touches, frames only when it holds them whole (a marquee
 * started inside a frame never takes the frame), and nothing inside a frame it takes (the frame carries them).
 */
export function marqueeHits(shapes: readonly ShapeView[], byId: ReadonlyMap<string, ShapeView>, rect: Box): string[] {
  const hits: string[] = [];
  for (const s of shapes) {
    const b = shapeBounds(s, byId);
    if (s.type === "frame") {
      if (b.x >= rect.x && b.y >= rect.y && b.x + b.w <= rect.x + rect.w && b.y + b.h <= rect.y + rect.h) {
        hits.push(s.id);
      }
      continue;
    }
    if (rectsIntersect(b, rect) || (b.w === 0 && b.h === 0 && containsPoint(rect, b))) hits.push(s.id);
  }
  return topLevelOf(hits, shapes, byId);
}

/** The ids without the ones inside a frame that is among them. */
export function topLevelOf(
  ids: readonly string[],
  shapes: readonly ShapeView[],
  byId?: ReadonlyMap<string, ShapeView>,
): string[] {
  if (!ids.length) return [];
  let map = byId;
  if (!map) {
    const wanted = new Set(ids);
    let hasFrame = false;
    for (const s of shapes) {
      if (s.type === "frame" && wanted.has(s.id)) {
        hasFrame = true;
        break;
      }
    }
    if (!hasFrame) return [...ids];
    const built = new Map<string, ShapeView>();
    for (const s of shapes) built.set(s.id, s);
    map = built;
  }
  const frames = new Set<string>();
  for (const id of ids) {
    if (map.get(id)?.type === "frame") frames.add(id);
  }
  if (!frames.size) return [...ids];
  const out: string[] = [];
  for (const id of ids) {
    let cur = map.get(id)?.parent;
    let inside = false;
    if (cur) {
      let steps = 0;
      let seen: Set<string> | undefined;
      while (cur) {
        if (frames.has(cur)) {
          inside = true;
          break;
        }
        const parentShape = map.get(cur);
        if (!parentShape?.parent) break;
        if (++steps > 8) {
          seen ??= new Set<string>();
          if (seen.has(cur)) break;
          seen.add(cur);
        }
        cur = parentShape.parent;
      }
    }
    if (!inside) out.push(id);
  }
  return out;
}

/** The box around shapes (their turned bounds), or null. */
export function boundsOf(ids: readonly string[], byId: ReadonlyMap<string, ShapeView>): Box | null {
  const boxes: Box[] = [];
  for (const id of ids) {
    const s = byId.get(id);
    if (s) boxes.push(shapeBounds(s, byId));
  }
  return union(boxes);
}

/**
 * The boxes a moving selection snaps to: every shape on screen that isn't moving (nor inside a moving frame), and
 * isn't an arrow.
 */
export function snapTargets(
  shapes: readonly ShapeView[],
  byId: ReadonlyMap<string, ShapeView>,
  moving: ReadonlySet<string>,
  visible: Box,
): Box[] {
  const inside = descendantsOf(moving, shapes);
  const out: Box[] = [];
  for (const s of shapes) {
    if (s.type === "arrow" || moving.has(s.id) || inside.has(s.id)) continue;
    const b = shapeBounds(s, byId);
    if (rectsIntersect(b, visible, 200)) out.push(b);
  }
  return out;
}

/** A box from two corners (a drag in any direction). */
export function boxFrom(a: Point, b: Point): Box {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
}
