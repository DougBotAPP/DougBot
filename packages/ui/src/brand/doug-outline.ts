import DougBot from "./dougbot-avatar.js";

/**
 * The Doug's head as a line: the identity's own path (`CABECA`, the head with its curl) flattened to points, so a
 * mark can draw only its contour and light a stretch of it. Our working indicator and the "waiting for you" mark
 * are this outline instead of a generic square or ring.
 */
export type OutlinePoint = readonly [number, number];

/** The head's box in the identity's 120 × 120 frame. */
export const DOUG_OUTLINE_BOX = { x: 24, y: 21, w: 72, h: 81 } as const;

/** The head's path, as the identity draws it (closed). */
export const DOUG_OUTLINE_PATH: string = DougBot.CABECA;

/** Segments per curve: the curl's tight turns stay round at 32 px. */
const STEPS = 10;

/** The path's absolute `M`, `C`, `H`, `V` and `Z` commands as a closed polyline. */
export function flattenPath(d: string): OutlinePoint[] {
  const pts: [number, number][] = [];
  let x = 0;
  let y = 0;
  for (const [, cmd = "", args = ""] of d.matchAll(/([MCHVZ])([^MCHVZ]*)/g)) {
    const n = (args.match(/-?\d*\.?\d+/g) ?? []).map(Number);
    if (cmd === "M") {
      x = n[0] ?? 0;
      y = n[1] ?? 0;
      pts.push([x, y]);
    } else if (cmd === "H") {
      x = n[0] ?? x;
      pts.push([x, y]);
    } else if (cmd === "V") {
      y = n[0] ?? y;
      pts.push([x, y]);
    } else if (cmd === "C") {
      for (let i = 0; i + 5 < n.length; i += 6) {
        const [x1 = 0, y1 = 0, x2 = 0, y2 = 0, x3 = 0, y3 = 0] = n.slice(i, i + 6);
        for (let s = 1; s <= STEPS; s++) {
          const t = s / STEPS;
          const u = 1 - t;
          pts.push([
            u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
            u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3,
          ]);
        }
        x = x3;
        y = y3;
      }
    }
  }
  return pts;
}

export interface Outline {
  /** The closed line, clockwise on screen; the last point joins the first. */
  points: OutlinePoint[];
  /** Each point's distance along the line, 0–1 (one more than `points`: the last is 1, back at the start). */
  at: number[];
}

let cached: Outline | null = null;

/** The head's contour, clockwise, with each point's place along it. */
export function dougOutline(): Outline {
  if (cached) return cached;
  // The identity draws it counter-clockwise: turned around, the light runs the way a clock does.
  const points = flattenPath(DOUG_OUTLINE_PATH).reverse();
  const at = [0];
  let total = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i] as OutlinePoint;
    const b = points[(i + 1) % points.length] as OutlinePoint;
    total += Math.hypot(b[0] - a[0], b[1] - a[1]);
    at.push(total);
  }
  cached = { points, at: at.map((v) => v / total) };
  return cached;
}

const wrap = (v: number) => ((v % 1) + 1) % 1;

/** First index `i` in `0..len-1` where `at[i + 1] >= v`, found via binary search. */
function segmentAt(at: readonly number[], len: number, v: number): number {
  let lo = 0;
  let hi = len - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((at[mid + 1] ?? 1) < v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** First index `i` in `0..at.length` where `at[i] > v`, found via binary search. */
function upperBound(at: readonly number[], v: number): number {
  let lo = 0;
  let hi = at.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((at[mid] ?? 1) <= v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function pointCoords(t: number, outline: Outline): [number, number] {
  const { points, at } = outline;
  const len = points.length;
  const v = wrap(t);
  const i = segmentAt(at, len, v);
  const a = points[i] as OutlinePoint;
  const b = points[(i + 1) % len] as OutlinePoint;
  const from = at[i] ?? 0;
  const span = (at[i + 1] ?? 1) - from;
  const k = span > 0 ? (v - from) / span : 0;
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
}

/** The point at `t` (0–1, wrapping) along the contour. */
export function outlinePoint(t: number, outline = dougOutline()): OutlinePoint {
  return pointCoords(t, outline);
}

/**
 * Allocation-free traversal of the contour stretch from `from` to `to` (in turns, wrapping past the start).
 * Calls `visit(x, y, first)` for the start point, each passed corner in order, and the end point.
 */
export function traceOutlineSlice(
  from: number,
  to: number,
  visit: (x: number, y: number, first: boolean) => void,
  outline = dougOutline(),
): void {
  const { points, at } = outline;
  const len = points.length;
  const start = wrap(from);
  const span = Math.min(1, Math.max(0, to - from));

  // Start point
  const si = segmentAt(at, len, start);
  const sa = points[si] as OutlinePoint;
  const sb = points[(si + 1) % len] as OutlinePoint;
  const sFrom = at[si] ?? 0;
  const sSpan = (at[si + 1] ?? 1) - sFrom;
  const sk = sSpan > 0 ? (start - sFrom) / sSpan : 0;
  visit(sa[0] + (sb[0] - sa[0]) * sk, sa[1] + (sb[1] - sa[1]) * sk, true);

  // Interior corners in strictly non-decreasing `ahead` order, breaking as soon as we pass `span`.
  const ub = upperBound(at, start);
  const first = ub < len ? ub : 0;
  for (let k = 0; k < len; k++) {
    const i = (first + k) % len;
    const raw = (at[i] ?? 0) - start;
    const ahead = raw < 0 ? raw + 1 : raw;
    if (ahead <= 0) continue;
    if (ahead >= span) break;
    const pt = points[i] as OutlinePoint;
    visit(pt[0], pt[1], false);
  }

  // End point
  const end = wrap(from + span);
  const ei = segmentAt(at, len, end);
  const ea = points[ei] as OutlinePoint;
  const eb = points[(ei + 1) % len] as OutlinePoint;
  const eFrom = at[ei] ?? 0;
  const eSpan = (at[ei + 1] ?? 1) - eFrom;
  const ek = eSpan > 0 ? (end - eFrom) / eSpan : 0;
  visit(ea[0] + (eb[0] - ea[0]) * ek, ea[1] + (eb[1] - ea[1]) * ek, false);
}

/** The stretch of the contour from `from` to `to` (in turns, `to` ahead of `from`, wrapping past the start). */
export function outlineSlice(
  from: number,
  to: number,
  outline = dougOutline(),
  out: OutlinePoint[] = [],
): OutlinePoint[] {
  const { points, at } = outline;
  const len = points.length;
  out.length = 0;
  out.push(pointCoords(from, outline));
  const start = wrap(from);
  const span = Math.min(1, Math.max(0, to - from));
  const ub = upperBound(at, start);
  const first = ub < len ? ub : 0;
  for (let k = 0; k < len; k++) {
    // Every corner the stretch passes, in the order it passes them.
    const i = (first + k) % len;
    const raw = (at[i] ?? 0) - start;
    const ahead = raw < 0 ? raw + 1 : raw;
    if (ahead <= 0) continue;
    if (ahead >= span) break;
    out.push(points[i] as OutlinePoint);
  }
  out.push(pointCoords(from + span, outline));
  return out;
}
