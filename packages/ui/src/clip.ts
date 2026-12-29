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
  // Two ASCII units have a break between them except for CRLF (UAX #29, GB3).
  const left = text.charCodeAt(max - 1);
  const right = text.charCodeAt(max);
  if (left < 128 && right < 128) return text.slice(0, left === 13 && right === 10 ? max - 1 : max);
  // Slice to the first ASCII-ASCII break past `max` so ICU segments only a short prefix.
  const len = text.length;
  let end = max;
  while (end < len) {
    const c = text.charCodeAt(end);
    if (c < 128) {
      if (end + 1 >= len) {
        end = len;
        break;
      }
      const next = text.charCodeAt(end + 1);
      if (next < 128 && !(c === 13 && next === 10)) {
        end += 1;
        break;
      }
    }
    end++;
  }
  const slice = end < len ? text.slice(0, end) : text;
  // The cluster at the first excluded unit starts at the last safe boundary.
  return text.slice(0, GRAPHEMES.segment(slice).containing(max)?.index ?? 0);
}

/** `text` within `max` units: cut on a whole character, ending in "…" when it was cut. */
export function clipWhole(text: string, max: number): string {
  return text.length > max ? `${cutWhole(text, max - 1).trimEnd()}…` : text;
}
