/**
 * The agent picker at the screen's right edge (docs/adr/doug-0163-edge-agent-picker.md): the phone's black frame
 * reaches into the screen as a pill holding a wheel of the workspace's agents. One finger pulls it out from the edge,
 * turns the wheel up and down without lifting, and pushes it back to close; the agent in the middle when it closes is
 * the conversation that opens. Everything here is plain numbers (worklets, run on the UI thread by `EdgePicker.tsx`).
 */

/** The open pill: its width out of the edge and its height. */
export const OPEN_W = 62;
export const OPEN_H = 208;
/** The distance between two agents on the wheel. */
export const STEP = 64;
/** How far the finger pulls before the pill opens, and pushes back before it closes. */
export const PULL_OPEN = 44;
export const PUSH_CLOSE = 40;
/** The pull opens early when the finger already turns the wheel: this far out, and this far up or down. */
export const PULL_EARLY = 14;
export const TURN_EARLY = 18;
/**
 * A touch on the handle that slides up or down this far, more than sideways, opens the pill and turns it with the
 * same finger. The system's back only answers a swipe inward, so a slide along the edge opens it on any phone.
 */
export const SLIDE_OPEN = 10;
/** A push back starts once the finger went this far right of its leftmost point, mostly sideways. */
export const PUSH_START = 14;
/**
 * The pill closes this long after the finger lifts (a push back closes it at once): long enough to read the agent the
 * wheel stopped on before the conversation changes (the owner's test of 10 December 2026 found 1 s too quick).
 */
export const CLOSE_AFTER_MS = 1600;
/**
 * A tap on the edge's handle opens the pill too, and holds it this long for the next touch to turn it: a tap is never
 * the system's back, so the picker opens on any phone, whatever its maker does with the edge's swipe.
 */
export const TAP_HOLD_MS = 5000;
/** A fling turns the wheel this many agents at most past where the finger left it. */
export const FLING_MAX = 1.5;
/** The touch strip at the edge (iPhone: between the bar and the composer; Android: the most it keeps from back). */
export const EDGE_TOUCH_W = 18;
export const ANDROID_EDGE_MAX = 200;

/**
 * The springs (stiffness, damping; mass 1). The pill grows and goes back at a pace the eye follows: the prototype's
 * stiffer springs read as a flash on the phone (the owner's test of 10 December 2026).
 */
export const SPRING_W = { stiffness: 240, damping: 26, mass: 1 };
export const SPRING_H = { stiffness: 150, damping: 20, mass: 1 };
export const SPRING_POS = { stiffness: 260, damping: 26, mass: 1 };
/** Closing goes through a bump the size of a fingertip first, then into the edge. */
export const CLOSE_BUMP = { w: 15, h: 26 };
export const CLOSE_BUMP_MS = 260;
/**
 * The picked conversation opens this soon after the pill starts closing: by then the pill is nearly the bump, so the
 * screen remounting in place takes no visible pill with it, and the new conversation slides in (`SWITCH_IN_MS`).
 */
export const PICK_AFTER_MS = 200;
export const SPRING_CLOSE_W = { stiffness: 170, damping: 24, mass: 1 };
export const SPRING_CLOSE_H = { stiffness: 130, damping: 20, mass: 1 };
/** The picked conversation comes in from the side the wheel turned to, this far and this long. */
export const SWITCH_IN_DY = 36;
export const SWITCH_IN_MS = 300;
/**
 * A swipe toward the left anywhere over the conversation opens the pill too, once it went this far, mostly sideways:
 * nothing else in a conversation answers a leftward swipe (a reply is a swipe to the right, the way back is from the
 * left edge), and it is never the system's back, which starts at the screen's edge.
 */
export const SCREEN_OPEN = 18;
/** Where the pill opens, as a share of the room between the bar and the composer: a little above the middle, where
 * the thumb doesn't cover it (the owner's test of 10 December 2026). */
export const PILL_AT = 0.42;
/** The bump a touch at the edge shows before it moves, and the pill's size while it is pulled. */
export const TOUCH_BUMP = { w: 8, h: 30 };

/** A cubic's handle for a quarter circle. */
const K = 0.5523;

export interface EdgePathBuilder {
  moveTo(x: number, y: number): unknown;
  cubicTo(x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): unknown;
  lineTo(x: number, y: number): unknown;
  close(): unknown;
}

/**
 * The pill's outline built directly into a reusable Skia `PathBuilder` on the UI thread (zero SVG string formatting
 * or per-frame `SkPath` leaks): exact geometric twin of `edgePath`.
 */
export function buildEdgePath(p: EdgePathBuilder, w: number, h: number, c: number, edge: number): void {
  "worklet";
  if (w < 0.5 || h < 0.5) return;
  const r = Math.max(0, Math.min(24, h / 2, w * 0.8));
  const f = Math.max(0, Math.min(16, w - r, h * 0.6));
  const t = c - h / 2;
  const b = c + h / 2;
  const l = edge - w;
  p.moveTo(edge, t - f);
  p.cubicTo(edge, t - f + K * f, edge - f + K * f, t, edge - f, t);
  p.lineTo(l + r, t);
  p.cubicTo(l + r - K * r, t, l, t + r - K * r, l, t + r);
  p.lineTo(l, b - r);
  p.cubicTo(l, b - r + K * r, l + r - K * r, b, l + r, b);
  p.lineTo(edge - f, b);
  p.cubicTo(edge - f + K * f, b, edge, b + f - K * f, edge, b + f);
  p.lineTo(edge + 20, b + f);
  p.lineTo(edge + 20, t - f);
  p.close();
}

/**
 * The pill's outline as an SVG path: a rounded tab `w` wide and `h` tall centered at `c`, grown out of the edge at
 * `x = edge`, joined to it by concave fillets so it reads as the frame itself. Empty while it has no size.
 */
export function edgePath(w: number, h: number, c: number, edge: number): string {
  "worklet";
  if (w < 0.5 || h < 0.5) return "";
  const r = Math.max(0, Math.min(24, h / 2, w * 0.8));
  const f = Math.max(0, Math.min(16, w - r, h * 0.6));
  const t = c - h / 2;
  const b = c + h / 2;
  const l = edge - w;
  const n = (x: number) => Math.round(x * 100) / 100;
  return (
    `M${n(edge)} ${n(t - f)}` +
    `C${n(edge)} ${n(t - f + K * f)} ${n(edge - f + K * f)} ${n(t)} ${n(edge - f)} ${n(t)}` +
    `H${n(l + r)}C${n(l + r - K * r)} ${n(t)} ${n(l)} ${n(t + r - K * r)} ${n(l)} ${n(t + r)}` +
    `V${n(b - r)}C${n(l)} ${n(b - r + K * r)} ${n(l + r - K * r)} ${n(b)} ${n(l + r)} ${n(b)}` +
    `H${n(edge - f)}C${n(edge - f + K * f)} ${n(b)} ${n(edge)} ${n(b + f - K * f)} ${n(edge)} ${n(b + f)}` +
    `H${n(edge + 20)}V${n(t - f)}Z`
  );
}

/** Where agent `i` sits from the wheel's middle (in agents), the shortest way round: [-n/2, n/2). */
export function wheelDistance(i: number, pos: number, n: number): number {
  "worklet";
  if (n <= 0) return 0;
  let d = (i - pos) % n;
  if (d < 0) d += n;
  if (d >= n / 2) d -= n;
  return d;
}

/** How far the pill has opened, 0 to 1, from its height (the wheel shows as it grows). */
export function revealOf(h: number): number {
  "worklet";
  return Math.max(0, Math.min(1, (h - 60) / (OPEN_H - 60)));
}

/** An agent's place on the wheel: its offset from the middle, size and opacity. */
export function wheelItem(d: number, reveal: number): { y: number; scale: number; opacity: number } {
  "worklet";
  const a = Math.abs(d);
  const fade = a <= 1 ? 1 - 0.45 * a : Math.max(0, 0.55 - (a - 1) * 0.9);
  return { y: d * STEP * (0.55 + 0.45 * reveal), scale: 1.12 - 0.36 * Math.min(1, a), opacity: fade * reveal };
}

/** The agent in the middle (an index into the list) for a wheel position. */
export function middleIndex(pos: number, n: number): number {
  "worklet";
  if (n <= 0) return 0;
  return ((Math.round(pos) % n) + n) % n;
}

/** Where the wheel settles when the finger lifts: the nearest agent, a fling taking it at most `FLING_MAX` further. */
export function settleAt(pos: number, velocity: number): number {
  "worklet";
  return Math.round(pos + Math.max(-FLING_MAX, Math.min(FLING_MAX, velocity * 0.12)));
}

/** The pill's middle for a touch at `y`, kept clear of the bar above and the composer below. */
export function pillCenter(y: number, top: number, bottom: number): number {
  "worklet";
  const lo = top + OPEN_H / 2;
  const hi = bottom - OPEN_H / 2;
  if (hi < lo) return (top + bottom) / 2;
  return Math.max(lo, Math.min(hi, y));
}

/** The pill's middle, at `PILL_AT` of the room between `top` and `bottom` and whole inside it. */
export function pillHome(top: number, bottom: number): number {
  "worklet";
  return pillCenter(top + (bottom - top) * PILL_AT, top, bottom);
}

/** Whether a move over the conversation opens the pill: leftward past `SCREEN_OPEN`, more sideways than up or down. */
export function screenSwipeOpens(dx: number, dy: number): boolean {
  "worklet";
  return dx <= -SCREEN_OPEN && -dx > Math.abs(dy) * 1.5;
}

/** Whether a move over the conversation is someone else's: a scroll up or down, or a swipe to the right. */
export function screenSwipeFails(dx: number, dy: number): boolean {
  "worklet";
  return dx > 10 || Math.abs(dy) > 14;
}

/** The pill's size while the finger pulls `pull` points out of the edge (it opens at `PULL_OPEN`). */
export function pulledSize(pull: number): { w: number; h: number } {
  "worklet";
  const t = Math.min(1, Math.max(0, pull) / PULL_OPEN);
  return { w: TOUCH_BUMP.w + (OPEN_W - TOUCH_BUMP.w) * t, h: TOUCH_BUMP.h + (OPEN_H * 0.55 - TOUCH_BUMP.h) * t };
}

/** Whether a pull opens the pill now: far enough out, or already turning the wheel. */
export function pullOpens(pull: number, vertical: number): boolean {
  "worklet";
  return pull >= PULL_OPEN || (pull > PULL_EARLY && Math.abs(vertical) > TURN_EARLY);
}

/** Whether a turning finger starts pushing the pill back: right of its leftmost point, mostly sideways. */
export function pushStarts(right: number, vertical: number): boolean {
  "worklet";
  return right > PUSH_START && right > Math.abs(vertical) * 2;
}

/** The pill's size while the finger pushes it back `back` points (it closes at `PUSH_CLOSE`). */
export function pushedSize(back: number): { w: number; h: number } {
  "worklet";
  const t = Math.min(1, Math.max(0, back) / PUSH_CLOSE);
  return { w: OPEN_W - (OPEN_W - 14) * t, h: OPEN_H - (OPEN_H - 40) * t };
}

/** The agents written to last that stand nearest: the two the open pill shows, one on each side of the middle. */
export const RECENT_NEAR = 2;

/**
 * The agents on the wheel, around the one whose conversation is open (it is first, so in the middle as the pill
 * opens): the `RECENT_NEAR` the person wrote to last stand right beside it, then the ones they write to most, one under,
 * one over, and so on out to the least. An agent they never wrote to is the furthest away.
 *
 * `recent` and `talked` are the server's orders (empty from an older server, or before it answers); then `latest`, the
 * agents with a conversation, the one that moved last first; then the right hand and the directory's order. Hidden ones
 * are left out.
 * The wheel itself keeps its order while it is open (`EdgePicker`): nothing moves under the finger.
 */
export function wheelAgents<A extends { id: string }>(
  agents: readonly A[],
  hidden: ReadonlySet<string>,
  isRightHand: (a: A) => boolean,
  by: { currentId: string; recent: readonly string[]; talked: readonly string[]; latest: readonly string[] },
): A[] {
  const shown = agents.filter((a) => !hidden.has(a.id));
  const beside = new Set(shown.flatMap((a) => (a.id === by.currentId ? [] : [a.id])));
  const last = by.recent.filter((id) => beside.has(id)).slice(0, RECENT_NEAR);
  const place = new Map<string, number>();
  for (const id of [...last, ...by.talked, ...by.latest]) if (!place.has(id)) place.set(id, place.size);
  const rank = (a: A) => place.get(a.id) ?? place.size + (isRightHand(a) ? 0 : 1);
  const current = shown.filter((a) => a.id === by.currentId);
  // `sort` is stable: the ones with no place keep the directory's order.
  const others = shown.filter((a) => a.id !== by.currentId).sort((a, b) => rank(a) - rank(b));
  const under = others.filter((_, i) => i % 2 === 0);
  const over = others.filter((_, i) => i % 2 === 1);
  // The wheel is a loop: what is over the middle is the end of the list, the nearest last.
  return [...current, ...under, ...over.reverse()];
}
