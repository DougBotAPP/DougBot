/**
 * Doug: cutting text people read (previews, push and notification lines, quoted replies, names) on whole characters.
 * A plain `slice` can stop inside an emoji: half of a surrogate pair shows as "�", and half of a joined emoji
 * (a family, a flag, a skin tone) shows as a different one. These cut between graphemes, what a reader calls a letter.
 */
// Doug: the phone's engine (Hermes) has no `Intl.Segmenter`, and this module loads there through the chat's quotes,
// so nothing may throw on load: without the API a cut only keeps surrogate pairs whole (a joined emoji may lose a part).
const GRAPHEMES =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

/** The same character boundaries for editing a reply as for clipping a preview. */
export function splitWhole(text: string) {
  return GRAPHEMES ? Array.from(GRAPHEMES.segment(text), (part) => part.segment) : Array.from(text);
}

/** `max` units of `text`, one less when the last would be the first half of a surrogate pair. */
function cutPairs(text: string, max: number): string {
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** The longest start of `text` within `max` UTF-16 units that ends between two whole characters. */
export function cutWhole(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return "";
  if (!GRAPHEMES) return cutPairs(text, max);
  // Two Latin-1 units have a break between them except for CRLF (UAX #29, GB3).
  const left = text.charCodeAt(max - 1);
  const right = text.charCodeAt(max);
  if (left < 256 && right < 256) return text.slice(0, left === 13 && right === 10 ? max - 1 : max);
  // The cluster at the first excluded unit starts at the last safe boundary.
  return text.slice(0, GRAPHEMES.segment(text).containing(max)?.index ?? 0);
}

/** `text` within `max` units: cut on a whole character, ending in "…" when it was cut. */
export function clipWhole(text: string, max: number): string {
  return text.length > max ? `${cutWhole(text, max - 1).trimEnd()}…` : text;
}

/** Keep a nearby word break when it falls strictly past `after`. The caller budgets any suffix. */
export function wordPrefix(text: string, limit: number, after = limit / 2): string {
  if (text.length <= limit) return text;
  const space = text.lastIndexOf(" ", limit - 1);
  return cutWhole(text, space > after ? space : limit);
}

/** Short labels reserve one unit for the ellipsis. Keep punctuation on uncut labels. */
export function clipWords(text: string, max: number, after = max / 2, trailing = /[\s,;:.–—-]+$/) {
  if (max < 1) return "";
  if (text.length <= max) return text;
  return `${wordPrefix(text, max - 1, after).replace(trailing, "")}…`;
}

/** A folded paragraph on shared pages and in link previews. The ellipsis is outside the budget. */
export function foldedText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const paragraph = cut.lastIndexOf("\n\n");
  const space = cut.lastIndexOf(" ");
  const end = paragraph > limit / 2 ? paragraph : space > limit * 0.6 ? space : limit;
  return `${cutWhole(text, cut.slice(0, end).replace(/[\s.,;:!?-]+$/, "").length)}…`;
}
