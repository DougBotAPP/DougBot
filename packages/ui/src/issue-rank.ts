type Ranked = { boardRank: number };
const STEP = 1000;

const slot = (length: number, index: number) => Math.max(0, Math.min(length, Math.trunc(index) || 0));

/** Null means the requested slot cannot be represented without moving a neighbour. */
export function rankAt(others: readonly Ranked[], index: number, now = Date.now()) {
  const at = slot(others.length, index);
  const lo = others[at - 1]?.boardRank;
  const hi = others[at]?.boardRank;
  const rank = lo === undefined ? (hi === undefined ? -now : hi - STEP) : hi === undefined ? lo + STEP : (lo + hi) / 2;
  return Number.isFinite(rank) && (lo === undefined || lo < rank) && (hi === undefined || rank < hi) ? rank : null;
}

/**
 * Insert into a sorted column with the moving card removed. At a tie or exhausted gap, widen the
 * window geometrically until its slots fit strictly inside the two untouched bounds. The whole
 * column always fits from zero. Check the actual rounded values, including at the extremes of binary64.
 */
export function issuePlacement(others: readonly (Ranked & { id: string })[], index: number) {
  const at = slot(others.length, index);
  const rank = rankAt(others, at);
  if (rank !== null) return { boardRank: rank };
  for (let radius = 1; ; radius *= 2) {
    const start = Math.max(0, at - radius),
      end = Math.min(others.length, at + radius);
    const lo = others[start - 1]?.boardRank,
      hi = others[end]?.boardRank;
    const slots = end - start + 2;
    const base = lo ?? (hi === undefined ? 0 : hi - STEP * slots);
    const step = hi === undefined ? STEP : Math.min(STEP, (hi - base) / slots);
    if (!(step > 0)) continue;
    const changes = new Map<string, number>();
    let prev = base;
    for (let i = start; i <= end; i++) {
      const next = base + step * (i - start + 1);
      if (!Number.isFinite(next) || next <= prev || (hi !== undefined && next >= hi)) break;
      const item = i === at ? undefined : others[i < at ? i : i - 1];
      if (item && item.boardRank !== next) changes.set(item.id, next);
      if (i === end)
        return { boardRank: base + step * (at - start + 1), boardBeforeId: others[at]?.id ?? null, changes };
      prev = next;
    }
  }
}
