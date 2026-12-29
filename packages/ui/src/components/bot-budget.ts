/**
 * How many bots move at once (docs/adr/doug-0083-bot-alive.md, tightened by doug-0223): only faces at work move
 * (`Avatar`), and one counter shared by the whole page holds their cost. The first ones in view take glass, up to
 * `GLASS_ALIVE`, the next the flat material, still alive, up to `ALIVE_MAX`, and the rest stand still.
 *
 * Uses the shared ranking controller in `motion/bot-budget.ts` (shared with the phone app), driven here by a single
 * `IntersectionObserver`.
 */
import { type BotBudgetHandle, type BotTier, createBotBudget } from "../brand/bot-budget";

export type { BotTier };

export const GLASS_ALIVE = 4;
export const ALIVE_MAX = 12;

const budget = createBotBudget(() => ({ glassLimit: GLASS_ALIVE, aliveLimit: ALIVE_MAX }));

/**
 * A face at rest that stays out of view this long gives its living drawing back (its WebGL body and its frames): the
 * budget keeps its tier, so it comes back as it was when it shows again, but a long list scrolled past no longer holds
 * a live body per face it passed. A face at work keeps its body. Long enough that a face scrolled past and back keeps it.
 */
export const RELEASE_OFFSCREEN_MS = 8000;
/** The priority from which a face is at work (`botBudgetPriority`, Avatar's `prioridade`): never released. */
const WORKING_PRIORITY = 4;

interface Face {
  handle: BotBudgetHandle;
  priority: number;
  onTier: (tier: BotTier) => void;
  visible: boolean;
  /** Out of view past `RELEASE_OFFSCREEN_MS`: told `parado` while the budget keeps its tier. */
  released: boolean;
  /** Returned to view after release; waiting for the budget's microtask before restoring to avoid tier flicker. */
  restoring: boolean;
}

const faces = new Map<Element, Face>();
const releaseQueue = new Map<Face, number>();
let releaseTimer: ReturnType<typeof setTimeout> | null = null;
let releaseTimerDue = Number.POSITIVE_INFINITY;
let observer: IntersectionObserver | null | undefined;

function clearReleaseTimer(): void {
  if (releaseTimer !== null) {
    clearTimeout(releaseTimer);
    releaseTimer = null;
  }
  releaseTimerDue = Number.POSITIVE_INFINITY;
}

function scheduleRelease(): void {
  if (releaseQueue.size === 0) {
    clearReleaseTimer();
    return;
  }
  // Map preserves insertion order and RELEASE_OFFSCREEN_MS is constant, so the first entry is earliest.
  const first = releaseQueue.values().next().value;
  if (first === undefined) return;
  if (releaseTimer !== null && releaseTimerDue <= first) return;
  clearReleaseTimer();
  releaseTimerDue = first;
  releaseTimer = setTimeout(flushReleases, Math.max(0, first - Date.now()));
}

function flushReleases(): void {
  releaseTimer = null;
  releaseTimerDue = Number.POSITIVE_INFINITY;
  const now = Date.now();
  for (const [face, due] of releaseQueue) {
    if (due > now) break;
    releaseQueue.delete(face);
    if (face.visible || face.priority >= WORKING_PRIORITY || face.handle.tier === "parado") continue;
    face.released = true;
    face.restoring = false;
    face.onTier("parado");
  }
  scheduleRelease();
}

function holdRelease(face: Face): void {
  if (!releaseQueue.delete(face)) return;
  if (releaseQueue.size === 0) clearReleaseTimer();
}

function releaseLater(face: Face): void {
  if (face.visible || face.released || releaseQueue.has(face)) return;
  if (face.priority >= WORKING_PRIORITY || face.handle.tier === "parado") return;
  releaseQueue.set(face, Date.now() + RELEASE_OFFSCREEN_MS);
  scheduleRelease();
}

function seen(face: Face, visible: boolean): void {
  face.visible = visible;
  if (visible) {
    holdRelease(face);
    const wasReleased = face.released;
    if (wasReleased) {
      face.released = false;
      face.restoring = true;
    }
    face.handle.setVisible(true);
    if (wasReleased) {
      // Wait for the budget's own microtask rank pass before restoring the old tier, avoiding a transient WebGL mount
      // if other visible faces already took the glass slots while this face was offscreen.
      queueMicrotask(() => {
        if (!face.restoring) return;
        face.restoring = false;
        if (face.visible && !face.released) face.onTier(face.handle.tier);
      });
    }
    return;
  }
  if (face.restoring) {
    face.restoring = false;
    face.released = true;
  }
  face.handle.setVisible(false);
  releaseLater(face);
}

function shared(): IntersectionObserver | null {
  if (observer !== undefined) return observer;
  observer =
    typeof IntersectionObserver === "undefined"
      ? null
      : new IntersectionObserver(
          (list) => {
            for (const e of list) seeBotFace(e.target, e.isIntersecting);
          },
          // The kit's own margin (`MARGEM_VISTA`): a face scrolled in is already moving when it shows.
          { rootMargin: "100px" },
        );
  return observer;
}

/**
 * Forgets every face and the shared observer, so a test can install its own `IntersectionObserver` first (the next
 * face makes the observer again).
 */
export function resetBotBudget(): void {
  releaseQueue.clear();
  clearReleaseTimer();
  faces.clear();
  observer?.disconnect();
  observer = undefined;
  budget.reset();
}

/** What the observer says when a face comes into view or leaves it. Exported for the tests. */
export function seeBotFace(el: Element, visible: boolean): void {
  const face = faces.get(el);
  if (face) seen(face, visible);
}

/** Ranks the faces in view and tells each one whose tier changed. Exported for the tests. */
export function assign(): void {
  budget.assign();
}

/**
 * Counts `el` in the page's budget until the returned `stop`; `onTier` hears its tier whenever it changes. With no
 * IntersectionObserver (a test, an old engine) every face is alive in glass: the kit then decides alone.
 */
export function joinBotBudget(
  el: Element,
  priority: number,
  onTier: (tier: BotTier) => void,
): { tier: BotTier; setPriority: (p: number) => void; stop: () => void } {
  const io = shared();
  if (!io) return { tier: "vidro", setPriority: () => {}, stop: () => {} };
  const face: Face = {
    handle: undefined as unknown as BotBudgetHandle,
    priority,
    onTier,
    visible: false,
    released: false,
    restoring: false,
  };
  // A released face hears nothing until it shows again: the budget never ranks a face out of view anyway.
  face.handle = budget.join(el, {
    priority,
    visible: false,
    onTier: (tier) => {
      if (face.released) return;
      face.restoring = false;
      onTier(tier);
    },
  });
  faces.set(el, face);
  io.observe(el);
  return {
    get tier() {
      return face.released || face.restoring ? "parado" : face.handle.tier;
    },
    setPriority(p) {
      face.priority = p;
      face.handle.setPriority(p);
      // At work: it keeps its body (one released already gets it back as it shows). At rest out of view: it may go.
      if (p >= WORKING_PRIORITY) holdRelease(face);
      else releaseLater(face);
    },
    stop() {
      face.restoring = false;
      holdRelease(face);
      io.unobserve(el);
      faces.delete(el);
      face.handle.stop();
    },
  };
}

/** What the budget holds now: for the measurements and the tests. */
export function botBudgetCounts(): Record<BotTier, number> & { offscreen: number } {
  return budget.counts();
}
