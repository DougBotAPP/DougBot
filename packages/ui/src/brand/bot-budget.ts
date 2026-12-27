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
  mark: number;
  inActive: boolean;
}

function tierRank(tier: BotTier): number {
  return tier === "vidro" ? 2 : tier === "chapado" ? 1 : 0;
}

function isBetter(a: Entry, b: Entry): boolean {
  if (a.priority !== b.priority) return a.priority > b.priority;
  const av = tierRank(a.tier);
  const bv = tierRank(b.tier);
  if (av !== bv) return av > bv;
  return a.seq < b.seq;
}

function compareEntry(a: Entry, b: Entry): number {
  return b.priority - a.priority || tierRank(b.tier) - tierRank(a.tier) || a.seq - b.seq;
}

export function createBotBudget(limits: () => BotBudgetLimits): BotBudget {
  const entries = new Map<unknown, Entry>();
  const visible = new Set<Entry>();
  const active: Entry[] = [];
  const top: Entry[] = [];
  let seq = 0;
  let queued = false;
  let gen = 0;

  const assign = (): void => {
    const { glassLimit, aliveLimit } = limits();
    const cap = Math.max(0, glassLimit, aliveLimit);
    top.length = 0;
    if (cap > 0 && visible.size > 0) {
      if (cap > 32 && visible.size <= cap * 2) {
        for (const e of visible) top.push(e);
        top.sort(compareEntry);
        if (top.length > cap) top.length = cap;
      } else {
        for (const e of visible) {
          const len = top.length;
          if (len < cap) {
            let i = len;
            while (i > 0 && isBetter(e, top[i - 1] as Entry)) {
              top[i] = top[i - 1] as Entry;
              i--;
            }
            top[i] = e;
          } else if (isBetter(e, top[cap - 1] as Entry)) {
            let i = cap - 1;
            while (i > 0 && isBetter(e, top[i - 1] as Entry)) {
              top[i] = top[i - 1] as Entry;
              i--;
            }
            top[i] = e;
          }
        }
      }
    }
    const stamp = ++gen;
    for (let i = 0; i < top.length; i++) (top[i] as Entry).mark = stamp;
    for (let i = 0; i < active.length; i++) {
      const e = active[i] as Entry;
      e.inActive = false;
      if (e.visible && e.mark !== stamp && e.tier !== "parado") {
        e.tier = "parado";
        e.onTier("parado");
      }
    }
    active.length = 0;
    for (let i = 0; i < top.length; i++) {
      const e = top[i] as Entry;
      const tier: BotTier = i < glassLimit ? "vidro" : i < aliveLimit ? "chapado" : "parado";
      if (tier !== "parado") {
        e.inActive = true;
        active.push(e);
      }
      if (tier === e.tier) continue;
      e.tier = tier;
      e.onTier(tier);
    }
  };

  const schedule = (): void => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      assign();
    });
  };

  return {
    join(key, { priority, visible: isVisible, onTier }) {
      const existing = entries.get(key);
      if (existing) {
        existing.visible = false;
        visible.delete(existing);
      }
      const entry: Entry = {
        key,
        priority,
        seq: seq++,
        visible: isVisible,
        tier: "parado",
        onTier,
        mark: 0,
        inActive: false,
      };
      entries.set(key, entry);
      if (isVisible) {
        visible.add(entry);
        schedule();
      }
      return {
        get tier() {
          return entry.tier;
        },
        setPriority(p) {
          if (p === entry.priority) return;
          entry.priority = p;
          if (entry.visible) schedule();
        },
        setVisible(v) {
          if (v === entry.visible) return;
          entry.visible = v;
          if (v) {
            visible.add(entry);
            if (entry.tier !== "parado" && !entry.inActive) {
              entry.inActive = true;
              active.push(entry);
            }
          } else {
            visible.delete(entry);
          }
          schedule();
        },
        stop() {
          const shouldSchedule = entry.visible && entry.tier !== "parado";
          entry.visible = false;
          if (entries.get(key) === entry) entries.delete(key);
          visible.delete(entry);
          if (shouldSchedule) schedule();
        },
      };
    },
    assign,
    counts() {
      const counts = { vidro: 0, chapado: 0, parado: 0, offscreen: entries.size - visible.size };
      for (const e of visible) counts[e.tier]++;
      return counts;
    },
    reset() {
      entries.clear();
      visible.clear();
      active.length = 0;
      top.length = 0;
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
