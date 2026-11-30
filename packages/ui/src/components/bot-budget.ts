/**
 * How many bots move at once (docs/adr/doug-0083-bot-alive.md): every face of the avatar kit on the page is alive,
 * and one counter shared by the whole page keeps the frames at 60. The kit's own numbers (a Chromium, 36 px faces): 30
 * alive in glass hold 60 fps, 100 fall to 14; 100 alive flat (`chapado`) hold 60. So the faces in view take glass up to
 * `GLASS_ALIVE`, the next ones the flat material, still alive, up to `ALIVE_MAX`, and only the rest stand still.
 *
 * Faces out of view count for nothing (the kit already stops drawing them) and keep what they had, so scrolling back
 * finds them as they were. Who gets glass first: a face at work (its run's state), then the larger ones, then the one
 * that already has it (no face changes material while it stays in view), then the first to come.
 */
export type BotTier = "vidro" | "chapado" | "parado";

export const GLASS_ALIVE = 24;
export const ALIVE_MAX = 96;
export const MAC_GLASS_ALIVE = 4;
export const MAC_ALIVE_MAX = 12;

interface Entry {
  el: Element;
  priority: number;
  seq: number;
  visible: boolean;
  tier: BotTier;
  onTier: (tier: BotTier) => void;
}

const entries = new Map<Element, Entry>();
let seq = 0;
let observer: IntersectionObserver | null | undefined;
let queued = false;

function shared(): IntersectionObserver | null {
  if (observer !== undefined) return observer;
  observer =
    typeof IntersectionObserver === "undefined"
      ? null
      : new IntersectionObserver(
          (list) => {
            for (const e of list) {
              const entry = entries.get(e.target);
              if (entry) entry.visible = e.isIntersecting;
            }
            schedule();
          },
          // The kit's own margin (`MARGEM_VISTA`): a face scrolled in is already moving when it shows.
          { rootMargin: "100px" },
        );
  return observer;
}

function schedule(): void {
  if (queued) return;
  queued = true;
  queueMicrotask(() => {
    queued = false;
    assign();
  });
}

/** Ranks the faces in view and tells each one whose tier changed. Exported for the tests. */
export function assign(): void {
  const mac = typeof document !== "undefined" && document.documentElement.dataset.desktop === "mac";
  const glassLimit = mac ? MAC_GLASS_ALIVE : GLASS_ALIVE;
  const aliveLimit = mac ? MAC_ALIVE_MAX : ALIVE_MAX;
  const shown = [...entries.values()].filter((e) => e.visible);
  shown.sort(
    (a, b) =>
      b.priority - a.priority ||
      Number(b.tier === "vidro") - Number(a.tier === "vidro") ||
      Number(b.tier === "chapado") - Number(a.tier === "chapado") ||
      a.seq - b.seq,
  );
  shown.forEach((e, i) => {
    const tier: BotTier = i < glassLimit ? "vidro" : i < aliveLimit ? "chapado" : "parado";
    if (tier === e.tier) return;
    e.tier = tier;
    e.onTier(tier);
  });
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
  // Until the observer says where it is, a new face is a still portrait in glass: drawn once, at once.
  const entry: Entry = { el, priority, seq: seq++, visible: false, tier: "parado", onTier };
  entries.set(el, entry);
  io.observe(el);
  return {
    tier: entry.tier,
    setPriority(p) {
      if (p === entry.priority) return;
      entry.priority = p;
      schedule();
    },
    stop() {
      io.unobserve(el);
      entries.delete(el);
      // Its place in glass goes to the next face in view.
      if (entry.visible && entry.tier !== "parado") schedule();
    },
  };
}

/** What the budget holds now: for the measurements and the tests. */
export function botBudgetCounts(): Record<BotTier, number> & { offscreen: number } {
  const counts = { vidro: 0, chapado: 0, parado: 0, offscreen: 0 };
  for (const e of entries.values()) {
    if (!e.visible) counts.offscreen++;
    else counts[e.tier]++;
  }
  return counts;
}
