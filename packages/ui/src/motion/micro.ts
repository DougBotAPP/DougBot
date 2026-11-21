/**
 * The small motions of the apps (docs/adr/doug-0060-animations.md), as numbers both apps read: what a press does,
 * how the tab pill slides, how a new message comes in, the send arrow, the approve check. Transform and opacity only;
 * each has its reduced-motion form (a fade, or nothing). Pure, worklet-marked.
 */

/** A spring as Reanimated takes it. */
export interface SpringSpec {
  damping: number;
  stiffness: number;
  mass: number;
}

/** The tab bar's glass pill sliding to the chosen tab: quick, one small overshoot. */
export const TAB_PILL_SPRING: SpringSpec = { damping: 18, stiffness: 260, mass: 0.9 };

/** Where the pill stands for tab `index` of `count` in a bar `width` wide (its inner width, padding taken off). */
export function tabPillX(index: number, count: number, width: number): number {
  "worklet";
  if (count <= 0) return 0;
  const i = index < 0 ? 0 : index >= count ? count - 1 : index;
  return (width / count) * i;
}

/** A pressed card: down to this scale, its rim brighter by `PRESS_RIM` (0…1 of the bright rim over the card's own). */
export const PRESS_SCALE = 0.98;
export const PRESS_RIM = 0.55;

/** A new message: up from this far below, fading in, over this long. Only messages that arrive, never on first load. */
export const MESSAGE_RISE = 10;
export const MESSAGE_IN_MS = 220;

/**
 * Whether a message row comes in with the rise: it arrived after the list first showed (its time is after the
 * list's mount) and the person isn't asking for less motion.
 */
export function messageEnters(createdAt: number, listShownAt: number, reduced: boolean): boolean {
  return !reduced && createdAt > listShownAt;
}

/** The send arrow: up and out (points, ms), then back in from below once the message is on its way. */
export const SEND_FLY = { up: 22, outMs: 160, backMs: 220 } as const;

/** The send arrow at `p` (0 → 1 over out and back): where it is and how visible. */
export function sendArrow(p: number): { y: number; opacity: number } {
  "worklet";
  const out = SEND_FLY.outMs / (SEND_FLY.outMs + SEND_FLY.backMs);
  if (p <= 0 || p >= 1) return { y: 0, opacity: 1 };
  if (p < out) {
    const k = p / out;
    return { y: -SEND_FLY.up * k * k, opacity: 1 - k };
  }
  const k = (p - out) / (1 - out);
  const e = 1 - (1 - k) * (1 - k);
  return { y: SEND_FLY.up * 0.6 * (1 - e), opacity: e };
}

/** The approve check drawing itself: the stroke's share drawn at `ms`, and the light confetti (important ones only). */
export const CHECK_DRAW_MS = 260;
export const CONFETTI_MS = 620;
/** Lime only (the brand): a few small pieces, never a shower. */
export const CONFETTI_COLORS = ["#9CFA05", "#C5FF52", "#E2FF98"] as const;
export const CONFETTI_PIECES = 10;

export function checkDrawn(ms: number): number {
  "worklet";
  if (ms <= 0) return 0;
  if (ms >= CHECK_DRAW_MS) return 1;
  const k = ms / CHECK_DRAW_MS;
  return 1 - (1 - k) ** 3;
}

/**
 * Piece `i` of the confetti at `ms`: thrown out and up from the check, slowing, falling a little, fading. Deterministic
 * (the same burst every time).
 */
export function confettiPiece(i: number, ms: number): { x: number; y: number; rotate: number; opacity: number } {
  "worklet";
  const k = ms <= 0 ? 0 : ms >= CONFETTI_MS ? 1 : ms / CONFETTI_MS;
  const angle = -Math.PI / 2 + ((i / (CONFETTI_PIECES - 1)) * 2 - 1) * 1.15;
  const speed = 26 + ((i * 37) % 11);
  const out = 1 - (1 - k) ** 2;
  return {
    x: Math.cos(angle) * speed * out,
    y: Math.sin(angle) * speed * out + 18 * k * k,
    rotate: (i % 2 ? 1 : -1) * 220 * k,
    opacity: k < 0.6 ? 1 : 1 - (k - 0.6) / 0.4,
  };
}

/** The success toast's nod: the Doug dips his head once (points) as it comes in. */
export function toastNod(ms: number): number {
  "worklet";
  if (ms <= 0 || ms >= 420) return 0;
  return 3 * Math.sin((ms / 420) * Math.PI * 2) * (1 - ms / 420);
}

/** The skeleton's silver sheen: one sweep across in this long, a pause, again. */
export const SHIMMER_MS = 1300;
export const SHIMMER_PAUSE_MS = 500;

/**
 * An approval that earns the confetti: the sensitive actions (a merge, a deploy, a rollback, a release, publishing,
 * a payment), read from the tool's name. Everything else gets the drawn check alone.
 */
export function importantApproval(tool: string | null | undefined): boolean {
  if (!tool) return false;
  return /merge|deploy|rollback|release|publish|payment|pagamento|transfer|refund/i.test(tool);
}
