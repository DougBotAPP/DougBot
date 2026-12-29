/**
 * Sizes a conversation's rows measured, kept in memory while the app runs (nothing is stored anywhere).
 *
 * The list unmounts a row that leaves the screen and mounts it again when it comes back. A row that measures part of
 * itself to decide its size (how tall its words are before they are cut, how wide a table's columns are, how much room
 * its pictures have) drew at a guess for a frame and then changed size, and every row under it moved while the person
 * scrolled. Kept here, a row comes back at its size from its first frame; it measures only the first time it shows, out
 * of sight ahead of the scroll (the list draws a screen ahead).
 *
 * A key holds what the size depends on besides the content (`useLayoutKey`: the window's width, the text size, the
 * conversation's look). Bounded: past `MAX_KEPT` the size kept longest ago goes first.
 */

export const MAX_KEPT = 3000;

/** A height or a width, a table's columns by index, or a part the person opened (`keepOpen`). */
type Kept = number | Readonly<Record<number, number>> | true;

const kept = new Map<string, Kept>();

/** Keys longer than this (e.g. full folded message bodies) are compacted with a 64-bit dual FNV-1a digest so `kept` never pins megabytes of message strings. */
const MAX_RAW_KEY = 160;
const KEY_PREFIX = 48;

/** Short deterministic key for `kept`: short keys pass through unchanged; long keys fold to ~76 chars in one pass. */
export function compactKeptKey(key: string): string {
  const len = key.length;
  if (len <= MAX_RAW_KEY) return key;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < len; i++) {
    const ch = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ ch, 0x010001b3);
  }
  return `${key.slice(0, KEY_PREFIX)}#${len}:${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function keep(key: string, value: Kept) {
  const k = compactKeptKey(key);
  // Kept again, it becomes the newest: the oldest are the ones not seen for longest.
  kept.delete(k);
  kept.set(k, value);
  if (kept.size > MAX_KEPT) {
    const oldest = kept.keys().next();
    if (!oldest.done) kept.delete(oldest.value);
  }
}

export function keptSize(key: string): number | undefined {
  const value = kept.get(compactKeptKey(key));
  return typeof value === "number" ? value : undefined;
}

export function keepSize(key: string, size: number) {
  keep(key, size);
}

export function keptColumns(key: string): Readonly<Record<number, number>> | undefined {
  const value = kept.get(compactKeptKey(key));
  return typeof value === "object" ? value : undefined;
}

export function keepColumns(key: string, columns: Readonly<Record<number, number>>) {
  keep(key, { ...columns });
}

/**
 * Whether the person left a row's part open (a reply's tools), kept as the sizes are: a block opened and scrolled away
 * came back closed, another size than the one the list kept for its row. No key: nothing kept.
 */
export function keptOpen(key: string | undefined): boolean {
  return key !== undefined && kept.get(compactKeptKey(key)) === true;
}

export function keepOpen(key: string | undefined, open: boolean) {
  if (key === undefined) return;
  if (open) keep(key, true);
  else kept.delete(compactKeptKey(key));
}

/** Everything kept, gone (tests). */
export function forgetKeptSizes() {
  kept.clear();
}

/**
 * How far past its rule a part that folds may show before its first measure (a message's words, a live block's parts,
 * a long text on a card). React Native measures a text no taller than the room its box gives it (a text under a cap
 * reads at most the cap), so under a cap exactly at the rule a long paragraph read exactly the rule, "not over it": it
 * showed whole for a frame and then folded, moving every row under it twice. A point past the rule, words that reach
 * the cap are over the rule.
 */
export const PAST_RULE = 1;

/**
 * The height to keep after a measure of a part that folds (`ClippedMessage`'s words, `SpecBlock`'s parts), or null when
 * nothing changes. Folded (under the cut, or the cap before the first measure) the part measures shorter than it is
 * whole, since the fold changes the room around it (a text reads no taller than its room): a message near the rule
 * measured just under it folded and just over it whole, and flipped between the two on every layout. Folded, a measure
 * only ever raises the height; unfolded, it is the part's whole height.
 *
 * `cap`: the height of the fold, when it is fixed (a live block's cut). A text it clamps reads its whole room, so the
 * part then reads at least the cap; a measure under it was clamped by nothing and is the part's whole height, lower
 * too (details closed, parts hidden by a switch). Never accepted, the block stayed a cut box over blank space.
 */
export function keptHeightAfter(kept: number, measured: number, folded: boolean, cap = 0): number | null {
  if (!Number.isFinite(measured) || measured === kept) return null;
  if (folded && measured < kept && measured >= cap) return null;
  return measured;
}
