/**
 * Shared live-avatar budget controller (docs/adr/doug-0083-bot-alive.md).
 *
 * Platform-agnostic ranking shared by the web (`packages/ui/src/components/bot-budget.ts`) and the phone app
 * (`apps/mobile/src/agent/bot-budget.ts`): visible faces take glass (`vidro`) up to `glassLimit`, the next take flat
 * (`chapado`) up to `aliveLimit`, and any excess stays still (`parado`). Faces out of view count for nothing and keep
 * their last tier so scrolling back never flashes a material swap.
 *
 * Priority order: working/active faces first, then larger faces, then stability (a face already in glass keeps glass),
 * then mount order.
 */
export type BotTier = "vidro" | "chapado" | "parado";

export interface BotBudgetLimits {
  glassLimit: number;
  aliveLimit: number;
}

export interface BotBudgetHandle {
  readonly tier: BotTier;
  setPriority(priority: number): void;
  setVisible(visible: boolean): void;
  stop(): void;
}

export interface BotBudget {
  join(key: unknown, opts: { priority: number; visible: boolean; onTier: (tier: BotTier) => void }): BotBudgetHandle;
  assign(): void;
  counts(): Record<BotTier, number> & { offscreen: number };
  reset(): void;
}

interface Entry {
  key: unknown;
  priority: number;
  seq: number;
  visible: boolean;
  tier: BotTier;
  onTier: (tier: BotTier) => void;
}

export function createBotBudget(limits: () => BotBudgetLimits): BotBudget {
  const entries = new Map<unknown, Entry>();
  const visibleEntries = new Set<Entry>();
  let seq = 0;
  let queued = false;

  const assign = (): void => {
    const { glassLimit, aliveLimit } = limits();
    queued = false;
    const shown = [...visibleEntries];
    shown.sort(
      (a, b) =>
        b.priority - a.priority ||
        Number(b.tier === "vidro") - Number(a.tier === "vidro") ||
        Number(b.tier === "chapado") - Number(a.tier === "chapado") ||
        a.seq - b.seq,
    );
    let i = 0;
    for (const e of shown) {
      // An earlier onTier callback may have unmounted or replaced this face.
      if (!visibleEntries.has(e)) continue;
      const tier: BotTier = i < glassLimit ? "vidro" : i < aliveLimit ? "chapado" : "parado";
      i++;
      if (tier === e.tier) continue;
      e.tier = tier;
      e.onTier(tier);
    }
  };

  const schedule = (): void => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      if (queued) assign();
    });
  };

  function remove(entry: Entry) {
    if (entries.get(entry.key) !== entry) return;
    entries.delete(entry.key);
    if (visibleEntries.delete(entry) && entry.tier !== "parado") schedule();
  }
  return {
    join(key, { priority, visible, onTier }) {
      const entry: Entry = { key, priority, seq: seq++, visible, tier: "parado", onTier };
      const previous = entries.get(key);
      if (previous) remove(previous);
      entries.set(key, entry);
      if (visible) {
        visibleEntries.add(entry);
        schedule();
      }
      return {
        get tier() {
          return entry.tier;
        },
        setPriority(p) {
          if (entries.get(key) !== entry || p === entry.priority) return;
          entry.priority = p;
          if (entry.visible) schedule();
        },
        setVisible(v) {
          if (entries.get(key) !== entry || v === entry.visible) return;
          entry.visible = v;
          if (v) visibleEntries.add(entry);
          else visibleEntries.delete(entry);
          schedule();
        },
        stop: () => remove(entry),
      };
    },
    assign,
    counts() {
      const counts = { vidro: 0, chapado: 0, parado: 0, offscreen: entries.size - visibleEntries.size };
      for (const e of visibleEntries) counts[e.tier]++;
      return counts;
    },
    reset() {
      entries.clear();
      visibleEntries.clear();
      seq = 0;
      queued = false;
    },
  };
}

/**
 * Computes a face's priority in the budget: an agent at work comes before one at rest, and larger faces (profile,
 * headers, conversation list) come before small inline ones.
 */
export function botBudgetPriority(opts: { working: boolean; size: number }): number {
  const workBoost = opts.working ? 4 : 0;
  const sizeBoost = opts.size >= 52 ? 2 : opts.size >= 24 ? 1 : 0;
  return workBoost + sizeBoost;
}
