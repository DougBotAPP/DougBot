import { cutText, cutTextEnd } from "../format";
import { normalOf } from "../search-normalization";
import { looksLikeSecret } from "./items";
import { redactForReview } from "./memory-review-prompt";
import type { MemoryDocument } from "./qmd";
import { memoryReferences, memoryTerms, QUESTION_REFERENCE } from "./second-brain";

const WORD = /[\p{L}\p{M}\p{N}]{3,}/gu;
// Query references have already lost their accents. Scan the source spelling
// (including combining marks) so offsets still point into the original text.
const SOURCE_REFERENCE =
  /(?<![\p{L}\p{M}\p{N}_])(?:\p{Script=Latin}\p{M}{0,3}){2,16}(?:-\d{3,12}|\d{1,12})(?![\p{L}\p{M}\p{N}_])/gu;
const REFERENCE_OR_WORD = new RegExp(`${SOURCE_REFERENCE.source}|${WORD.source}`, "gu");

/** Local to one authorized retrieval. Keep a request's evidence in both the index excerpt and the model excerpt. */
export function memoryFocus(query: string) {
  const { refs, words, complete } = memoryTerms(query, QUESTION_REFERENCE);
  const family = (ref: string) => ref.replace(/\d+$/, "");
  const families = new Set(refs.map(family));
  const terms = new Set(words.map(normalOf));
  const references = new Set(refs);
  const numbers = refs.map((ref) => ref.replace(/^\D+/, ""));
  const hasNumber = (text: string) => numbers.some((n) => text.includes(n));
  const pattern = refs.some((ref) => !ref.includes("-")) ? QUESTION_REFERENCE : undefined;
  let wordHits: RegExp | undefined;

  // A match on "delivery" for a different order is particularly misleading. Keep general notes, references
  // from other series, and records linking the requested order to another one.
  function otherCase(item: { title: string; content: string }) {
    if (!complete || !refs.length) return false;
    const named = memoryReferences(`${item.title} ${item.content}`, pattern);
    return named.some((r) => families.has(family(r))) && !named.some((r) => refs.includes(r));
  }

  // Call in rank order, on authorized excerpts only. A second result for a case
  // already represented can fill a spare slot after the other cases have a turn.
  function coverage() {
    const remaining = new Set(refs);
    return {
      get complete() {
        return remaining.size === 0;
      },
      adds(text: string) {
        if (!remaining.size) return false;
        const before = remaining.size;
        for (const ref of memoryReferences(text, pattern)) remaining.delete(ref);
        return remaining.size < before;
      },
    };
  }

  // When comparing cases, reserve one result per case before filling the remaining slots by rank.
  // A single case can otherwise take all 50 lexical hits. Only the authorized, verified pool can add hits.
  function cover(ranked: string[], docs: MemoryDocument[]) {
    if (refs.length < 2) return ranked;
    const cases = coverage();
    const pool = new Map(docs.map((d) => [d.id, d]));
    const chosen = new Set<string>();
    for (const id of new Set([...ranked, ...pool.keys()])) {
      const doc = pool.get(id);
      if (!doc) continue;
      if (cases.adds(`${doc.title} ${doc.body}`)) chosen.add(id);
      if (cases.complete) break;
    }
    return [...chosen, ...ranked.filter((id) => !chosen.has(id))];
  }

  function passages(text: string) {
    // Scan for the query terms in one pass. memoryTerms bounds these to 24 words of letters and digits.
    // If removing accents changes offsets, match the original words and normalize each one instead.
    const normalized = normalOf(text);
    if (normalized.length !== text.length) return text.matchAll(WORD);
    wordHits ??= new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${[...terms].join("|")})(?![\p{L}\p{N}])`, "gu");
    return normalized.matchAll(wordHits);
  }

  function anchor(text: string, room: number) {
    // A single mention wins by definition. Scan for words only if they can decide between passages.
    let repeated = false;
    if (hasNumber(text)) {
      let first: number | undefined;
      for (const match of text.matchAll(SOURCE_REFERENCE)) {
        if (!references.has(normalOf(match[0]))) continue;
        if (first !== undefined) {
          repeated = true;
          break;
        }
        first = match.index;
      }
      if (!repeated && first !== undefined) return first;
    }
    // With no matching identifier, look only for the remaining query words.
    if (!repeated && !terms.size) return 0;
    const matches = repeated ? text.matchAll(REFERENCE_OR_WORD) : passages(text);
    // Prefer a passage with several distinct query words over a repeated keyword. Keep the opening on ties.
    const last = new Map<string, number>();
    let best = 0;
    let at = 0;
    for (const match of matches) {
      if (match[0].length > 128) continue;
      const term = normalOf(match[0]);
      if (!terms.has(term) && !references.has(term)) continue;
      const pos = match.index ?? 0;
      for (const [word, index] of last) if (pos - index > room / 2) last.delete(word);
      last.set(term, pos);
      // Prioritize an exact reference over any number of keywords. For repeated references prefer the
      // later equally informative passage, so a correction below the original can reach the prompt.
      const exact = repeated && refs.some((ref) => last.has(ref));
      const score = last.size + (exact ? terms.size : 0);
      if (score > best || (exact && score === best)) {
        best = score;
        at = Math.min(...last.values());
        if (!repeated && best === terms.size) break;
      }
    }
    return at;
  }

  function around(text: string, room: number, at: number) {
    if (at < room / 4) return `${cutText(text, room - 1)}…`;
    const start = Math.min(text.length - room + 2, at - Math.floor(room / 4));
    const tail = cutTextEnd(text, text.length - start);
    // Avoid starting in the middle of a word. New text remains a verbatim substring.
    const space = tail.slice(0, Math.floor(room / 5)).search(/\s/);
    const part = tail.slice(space + 1);
    return part.length < room ? `…${part}` : `…${cutText(part, room - 2)}…`;
  }

  // One source may contain both sides of a comparison. Prefer the latest mention of each,
  // retaining source order and marking gaps even when the first passage starts at the top.
  function locations(text: string, start = 0, end = text.length, displaced = 0) {
    if (!hasNumber(text)) return [];
    const positions = new Map<string, number>();
    let missing = false;
    for (const match of text.matchAll(SOURCE_REFERENCE)) {
      if (match.index >= end + displaced) break;
      const after = match.index + match[0].length;
      if (after <= start - displaced) continue;
      const key = normalOf(match[0]);
      if (!references.has(key)) continue;
      if (after > start && match.index < end) missing = true;
      positions.set(key, match.index);
    }
    // Include references that inserting a passage would push out of the head or tail,
    // but only insert it if a reference was missing in the first place.
    return missing ? [...positions.values()].sort((a, b) => a - b) : [];
  }

  function across(text: string, room: number, offsets: number[]) {
    const first = offsets[0] as number;
    if ((offsets.at(-1) as number) - first <= room / 2) return around(text, room, first);
    const part = Math.floor((room - offsets.length + 1) / offsets.length);
    // Keep enough words to explain each number. Very long lists can still be opened in full.
    if (part >= 64) return offsets.map((at) => around(text, part, at)).join(" ");
    return around(text, room, anchor(text, room));
  }

  function excerpt(text: string, room: number) {
    if (text.length <= room) return text;
    if (refs.length > 1) {
      const offsets = locations(text);
      if (offsets.length > 1) return across(text, room, offsets);
    }
    return around(text, room, anchor(text, room));
  }

  // At most one extra passage per old message, including a correction to a reference already
  // present in the opening. Never pull a credential out of the omitted text.
  function missingPassage(text: string, start: number, end = text.length, room = 300, displaced = 0) {
    if (!refs.length) return;
    // A reference right on a cut can lose the fact beside it, even when the
    // identifier itself is still visible. Leave a few words on both sides.
    const offsets = locations(text, Math.max(0, start - 32), Math.min(text.length, end + 32), displaced);
    if (!offsets.length || looksLikeSecret(text) || redactForReview(text) !== text) return;
    return across(text, room, offsets.slice(-4));
  }
  return { otherCase, cover, coverage, excerpt, pattern, missingPassage };
}
