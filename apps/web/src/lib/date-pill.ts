/** How long the floating date stays once scrolling stops. */
export const DATE_PILL_IDLE_MS = 1200;

/**
 * The day of what is at the top of a scrolled list: the last day divider (`[data-day]`) at or above the list's top
 * edge. Null above the first one, where the conversation starts with its greeting and cards, which have no day (a date
 * there would float over them), and with none.
 */
export function dayAtTop(list: HTMLElement): string | null {
  const dividers = list.querySelectorAll<HTMLElement>("[data-day]");
  const len = dividers.length;
  if (len === 0) return null;
  const edge = list.getBoundingClientRect().top + 1;
  let lo = 0;
  let hi = len - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const divider = dividers[mid];
    if (!divider) break;
    if (divider.getBoundingClientRect().top <= edge) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  while (idx >= 0) {
    const day = dividers[idx]?.dataset.day;
    if (day !== undefined) return day;
    idx -= 1;
  }
  return null;
}
