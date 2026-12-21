import type { GoogleDocView } from "@dougbot/client";

type Paragraph = GoogleDocView["paragraphs"][number];

/** A paragraph's own words, whatever is marked in them (text an edit took out isn't there any more). */
const wordsOf = (p: Paragraph) => p.segments.map((s) => (s.mark === "removed" ? "" : s.text)).join("");

export interface KeyedParagraphs {
  words: string[];
  keys: string[];
  /** The next key to give. */
  next: number;
}

/** Beyond this many paragraphs moved at once they are matched in order only, not by the longest run in common. */
const COMPARED = 400;

/**
 * Each paragraph's key across two readings of a document, so one that only moved (someone wrote above it) stays the
 * same element on the page and the reader's place with it: the same start and end, the longest run in common between
 * them, and what is left in each gap in order (a paragraph someone is typing in keeps its key).
 */
export function carryKeys(prev: KeyedParagraphs | null, paragraphs: Paragraph[]): KeyedParagraphs {
  const words = paragraphs.map(wordsOf);
  const keys: (string | undefined)[] = words.map(() => undefined);
  let next = prev?.next ?? 0;
  if (prev) {
    const old = prev.words;
    let head = 0;
    while (head < old.length && head < words.length && old[head] === words[head]) {
      keys[head] = prev.keys[head];
      head++;
    }
    let tail = 0;
    while (
      tail < old.length - head &&
      tail < words.length - head &&
      old[old.length - 1 - tail] === words[words.length - 1 - tail]
    ) {
      keys[words.length - 1 - tail] = prev.keys[old.length - 1 - tail];
      tail++;
    }
    let from = head;
    let at = head;
    const gap = (oldEnd: number, newEnd: number) => {
      while (from < oldEnd && at < newEnd) keys[at++] = prev.keys[from++];
    };
    for (const [i, j] of common(old.slice(head, old.length - tail), words.slice(head, words.length - tail))) {
      gap(head + i, head + j);
      keys[head + j] = prev.keys[head + i];
      from = head + i + 1;
      at = head + j + 1;
    }
    gap(old.length - tail, words.length - tail);
  }
  return { words, keys: keys.map((k) => k ?? `p${next++}`), next };
}

/** The longest run of equal, non-empty paragraphs the two hold in the same order, as pairs of places. */
function common(a: string[], b: string[]): [number, number][] {
  if (a.length === 0 || b.length === 0 || a.length > COMPARED || b.length > COMPARED) return [];
  const w = b.length + 1;
  const best = new Uint16Array((a.length + 1) * w);
  const at = (i: number, j: number) => best[i * w + j] as number;
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      best[i * w + j] = a[i] && a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i] && a[i] === b[j]) pairs.push([i++, j++]);
    else if (at(i + 1, j) >= at(i, j + 1)) i++;
    else j++;
  }
  return pairs;
}
