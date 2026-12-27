/** Per key: `run` at once, then at most once per `gapMs`; calls inside a gap are one more run when it ends. */
export function pacer(gapMs: number) {
  const gaps = new Map<string, { again: boolean }>();
  return function pace(key: string, run: () => void) {
    const open = gaps.get(key);
    if (open) {
      open.again = true;
      return;
    }
    run();
    const gap = { again: false };
    gaps.set(key, gap);
    setTimeout(() => {
      gaps.delete(key);
      if (gap.again) pace(key, run);
    }, gapMs);
  };
}

interface BurstEntry {
  lastAt: number;
  pending: (() => void) | null;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Leading + trailing burst coalescer per key:
 * - The first call outside a `gapMs` window runs immediately with zero timer allocation.
 * - Calls arriving within `gapMs` coalesce into a single trailing run when the window closes.
 */
export function burstPacer(gapMs: number) {
  const entries = new Map<string, BurstEntry>();
  return function pace(key: string, run: () => void) {
    const now = Date.now();
    let entry = entries.get(key);
    if (entry && (entry.timer !== null || now - entry.lastAt < gapMs)) {
      entry.pending = run;
      if (entry.timer === null) {
        const wait = Math.max(1, entry.lastAt + gapMs - now);
        const current = entry;
        current.timer = setTimeout(() => {
          current.timer = null;
          const next = current.pending;
          current.pending = null;
          if (next) {
            current.lastAt = Date.now();
            next();
          }
        }, wait);
      }
      return;
    }
    if (!entry) {
      if (entries.size > 256) {
        for (const [k, v] of entries) {
          if (v.timer === null && now - v.lastAt >= gapMs) entries.delete(k);
        }
      }
      entry = { lastAt: now, pending: null, timer: null };
      entries.set(key, entry);
    } else {
      entry.lastAt = now;
    }
    run();
  };
}
