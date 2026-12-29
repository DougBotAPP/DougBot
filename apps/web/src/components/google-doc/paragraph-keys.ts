import type { GoogleDocView } from "@dougbot/client";
import { diffBounds, diffLines } from "@dougbot/ui/diff";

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
  const keys: (string | undefined)[] = new Array(words.length);
  let next = prev?.next ?? 0;
  if (prev) {
    const old = prev.words;
    const { start, endA, endB } = diffBounds(old, words);
    for (let i = 0; i < start; i++) keys[i] = prev.keys[i];
    for (let i = 0; i < old.length - endA; i++) keys[endB + i] = prev.keys[endA + i];
    let from = start;
    let at = start;
    const gap = (oldEnd: number, newEnd: number) => {
      while (from < oldEnd && at < newEnd) keys[at++] = prev.keys[from++];
    };
    if (endA > start && endB > start && endA - start <= COMPARED && endB - start <= COMPARED) {
      // Blank paragraphs never anchor the middle, but their positions still affect ties.
      // Prefix every new paragraph and only nonempty old ones so the two blanks cannot match.
      const a = old.slice(start, endA).map((text) => text && ` ${text}`);
      const b = words.slice(start, endB).map((text) => ` ${text}`);
      let i = start;
      let j = start;
      for (const { kind } of diffLines(a, b)) {
        if (kind === "same") {
          gap(i, j);
          keys[j] = prev.keys[i];
          from = i + 1;
          at = j + 1;
        }
        if (kind !== "add") i++;
        if (kind !== "del") j++;
      }
    }
    gap(endA, endB);
  }
  for (let i = 0; i < keys.length; i++) keys[i] ??= `p${next++}`;
  return { words, keys: keys as string[], next };
}
