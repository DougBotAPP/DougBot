/**
 * How many bots move at once (docs/adr/doug-0083-bot-alive.md): every face of the avatar kit on the page is alive,
 * and one counter shared by the whole page keeps the frames at 60. The kit's own numbers (a Chromium, 36 px faces): 30
 * alive in glass hold 60 fps, 100 fall to 14; 100 alive flat (`chapado`) hold 60. So the faces in view take glass up to
 * `GLASS_ALIVE`, the next ones the flat material, still alive, up to `ALIVE_MAX`, and only the rest stand still.
 *
 * Uses the shared ranking controller in `motion/bot-budget.ts` (shared with the phone app), driven here by a single
 * `IntersectionObserver`.
 */
import { type BotBudgetHandle, type BotTier, createBotBudget } from "../brand/bot-budget";

export type { BotTier };

export const GLASS_ALIVE = 24;
export const ALIVE_MAX = 96;
export const MAC_GLASS_ALIVE = 4;
export const MAC_ALIVE_MAX = 12;

const budget = createBotBudget(() => {
  const desktop = typeof document !== "undefined" && Boolean(document.documentElement.dataset.desktop);
  return {
    glassLimit: desktop ? MAC_GLASS_ALIVE : GLASS_ALIVE,
    aliveLimit: desktop ? MAC_ALIVE_MAX : ALIVE_MAX,
  };
});

const handles = new Map<Element, BotBudgetHandle>();
let observer: IntersectionObserver | null | undefined;

function shared(): IntersectionObserver | null {
  if (observer !== undefined) return observer;
  observer =
    typeof IntersectionObserver === "undefined"
      ? null
      : new IntersectionObserver(
          (list) => {
            for (const e of list) {
              handles.get(e.target)?.setVisible(e.isIntersecting);
            }
          },
          // The kit's own margin (`MARGEM_VISTA`): a face scrolled in is already moving when it shows.
          { rootMargin: "100px" },
        );
  return observer;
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
  const handle = budget.join(el, { priority, visible: false, onTier });
  handles.set(el, handle);
  io.observe(el);
  return {
    get tier() {
      return handle.tier;
    },
    setPriority(p) {
      handle.setPriority(p);
    },
    stop() {
      io.unobserve(el);
      handles.delete(el);
      handle.stop();
    },
  };
}

/** What the budget holds now: for the measurements and the tests. */
export function botBudgetCounts(): Record<BotTier, number> & { offscreen: number } {
  return budget.counts();
}
