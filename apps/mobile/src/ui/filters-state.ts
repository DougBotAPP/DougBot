import { fadesOf } from "./filters-edges";

/** Horizontal scroll geometry held in a ref so scroll ticks don't trigger React re-renders. */
export interface FilterMetrics {
  width: number;
  content: number;
  x: number;
}

/** Visible edge fades derived from scroll geometry. */
export interface FilterFades {
  readonly left: boolean;
  readonly right: boolean;
}

export const INITIAL_FILTER_FADES: FilterFades = { left: false, right: false };

/** Returns `prev` unchanged when both edge fade booleans match, avoiding unnecessary React state updates. */
export function nextFilterFades(prev: FilterFades, metrics: FilterMetrics): FilterFades {
  const next = fadesOf(metrics.width, metrics.content, metrics.x);
  return next.left === prev.left && next.right === prev.right ? prev : next;
}
