/**
 * Long answers open at their start.
 *
 * While the person follows the bottom of the conversation, a new agent answer
 * (or a streamed one growing) that is taller than the list lands with its
 * first line at the top, a little air above it, instead of showing only its
 * last paragraph. Short answers keep sticking to the bottom.
 */

/** Air above the first line of a long answer. */
export const READING_TOP_PAD = 12;

export interface ReadingGeometry {
  /** The list's current scroll position, visible height and content height. */
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
  /** The answer's top, in the list's content coordinates (0 = top of the content). */
  rowTop: number;
  rowHeight: number;
}

/**
 * Where to scroll for the newest answer: `held` when it is taller than the
 * list (its start at the top, the rest below the fold), else the bottom.
 * Never past the bottom nor above the top.
 */
export function readingLanding(g: ReadingGeometry, pad = READING_TOP_PAD): { top: number; held: boolean } {
  const bottom = Math.max(0, g.scrollHeight - g.clientHeight);
  if (g.rowHeight + pad <= g.clientHeight) return { top: bottom, held: false };
  const start = Math.max(0, Math.min(bottom, g.rowTop - pad));
  return start < bottom ? { top: start, held: true } : { top: bottom, held: false };
}

/**
 * How far past one screen a conversation may run after the person's own last message and still open with that message
 * in view: a third of a screen, so the newest rows stay mostly on it too. Further than that, what came after it is the
 * news, and the list opens at its end.
 */
export const OWN_REACH = 1 / 3;

/**
 * Opening a conversation at its end: where to land so the person's own last message (its "Você" line) is not cut at
 * the top when what others said after it runs a little past one screen (a group's answers, their covers, a card).
 * `ownTop` is that message's top in content coordinates. Null when the end already shows it, or when it is too far up.
 */
export function ownLanding(
  g: { clientHeight: number; scrollHeight: number; ownTop: number },
  pad = READING_TOP_PAD,
): number | null {
  const bottom = Math.max(0, g.scrollHeight - g.clientHeight);
  const start = Math.max(0, g.ownTop - pad);
  if (start >= bottom) return null;
  return bottom - start <= g.clientHeight * OWN_REACH ? start : null;
}

/** Whether an element is one of the person's own message rows (`.ac-msg--own, [data-own]`). */
const isOwnRow = (el: Element): el is HTMLElement =>
  el instanceof HTMLElement && (el.classList.contains("ac-msg--own") || el.hasAttribute("data-own"));

/**
 * Last descendant matching `.ac-msg--own, [data-own]` in document order — identical to
 * `[...root.querySelectorAll<HTMLElement>(".ac-msg--own, [data-own]")].at(-1)`, walked backwards
 * from the end so recent own messages resolve in O(1) without scanning the entire timeline.
 */
export function lastOwnRow(root: HTMLElement): HTMLElement | null {
  let cur: Element | null = root.lastElementChild;
  if (!cur) return null;
  while (cur.lastElementChild) cur = cur.lastElementChild;
  while (cur && cur !== root) {
    if (isOwnRow(cur)) return cur;
    if (cur.previousElementSibling) {
      cur = cur.previousElementSibling;
      while (cur.lastElementChild) cur = cur.lastElementChild;
    } else {
      cur = cur.parentElement;
    }
  }
  return null;
}

/**
 * Where the person's last run of their own rows starts (its "Você" line), in the list's content coordinates; null when
 * they wrote nothing here or nothing drawn has a size.
 */
export function ownRunTop(scroller: HTMLElement): number | null {
  let row = lastOwnRow(scroller);
  if (!row || row.offsetHeight === 0) return null;
  for (let prev = row.previousElementSibling; prev && isOwnRow(prev); ) {
    row = prev;
    prev = row.previousElementSibling;
  }
  return row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
}
