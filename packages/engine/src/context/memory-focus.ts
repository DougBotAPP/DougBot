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
const LETTER_MARK_NUM = /[\p{L}\p{M}\p{N}_]/u;
const ASCII_TERM = /^[a-z0-9]+$/;

/** Precomputed accent variants for ASCII Latin letters (Latin-1 + Latin Extended-A/B), built once at module load. */
const ACCENT_VARIANTS = (() => {
  const map = new Map<string, string>();
  for (let cp = 0x0041; cp <= 0x005a; cp++) {
    const upper = String.fromCharCode(cp);
    const lower = upper.toLowerCase();
    map.set(lower, lower + upper);
  }
  for (let cp = 0x00c0; cp <= 0x024f; cp++) {
    const ch = String.fromCharCode(cp);
    const folded = normalOf(ch);
    if (folded.length === 1 && folded >= "a" && folded <= "z") {
      map.set(folded, (map.get(folded) ?? folded) + ch);
    }
  }
  return map;
})();

function termToPattern(term: string): string {
  let out = "";
  for (let i = 0; i < term.length; i++) {
    const ch = term.charAt(i);
    if (ch >= "a" && ch <= "z") {
      out += `[${ACCENT_VARIANTS.get(ch) ?? `${ch}${ch.toUpperCase()}`}]\\p{M}{0,3}`;
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return out;
}

interface RefHit {
  index: number;
  length: number;
  key: string;
}

function charBefore(text: string, idx: number): string {
  const code = text.charCodeAt(idx - 1);
  if (code >= 0xdc00 && code <= 0xdfff && idx >= 2) return text.slice(idx - 2, idx);
  return text.charAt(idx - 1);
}

function charAt(text: string, idx: number): string {
  const code = text.charCodeAt(idx);
  if (code >= 0xd800 && code <= 0xdbff && idx + 1 < text.length) return text.slice(idx, idx + 2);
  return text.charAt(idx);
}

/** Local to one authorized retrieval. Keep a request's evidence in both the index excerpt and the model excerpt. */
export function memoryFocus(query: string) {
  const { refs, words, complete } = memoryTerms(query, QUESTION_REFERENCE);
  const family = (ref: string) => ref.replace(/\d+$/, "");
  const families = new Set(refs.map(family));
  const terms = new Set(words.map(normalOf));
  const references = new Set(refs);
  const numbers = [...new Set(refs.map((ref) => ref.replace(/^\D+/, "")).filter(Boolean))];
  const pattern = refs.some((ref) => !ref.includes("-")) ? QUESTION_REFERENCE : undefined;
  let termPattern: RegExp | null | undefined;
  let normalizedWordHits: RegExp | undefined;

  function findRefMatches(text: string, minStart = 0, maxEnd = text.length): RefHit[] {
    if (numbers.length === 0) return [];
    const hits: RefHit[] = [];
    const seen = new Set<number>();
    const maxPos = Math.min(text.length, maxEnd + 96);
    for (const num of numbers) {
      const searchFrom = Math.max(0, minStart - num.length + 1);
      let pos = text.indexOf(num, searchFrom);
      while (pos !== -1 && pos < maxPos) {
        const afterNum = pos + num.length;
        if (afterNum < text.length && LETTER_MARK_NUM.test(charAt(text, afterNum))) {
          pos = text.indexOf(num, pos + 1);
          continue;
        }
        // Validate SOURCE_REFERENCE only in a local window before the matched digits (at most 16 Latin chars + marks + '-').
        const winStart = Math.max(0, pos - 96);
        const winEnd = Math.min(text.length, afterNum + 2);
        const slice = text.slice(winStart, winEnd);
        SOURCE_REFERENCE.lastIndex = 0;
        let m: RegExpExecArray | null = SOURCE_REFERENCE.exec(slice);
        while (m !== null) {
          const absIdx = winStart + m.index;
          if (absIdx + m[0].length === afterNum && !seen.has(absIdx)) {
            if (absIdx === winStart && winStart > 0 && LETTER_MARK_NUM.test(charBefore(text, absIdx))) {
              m = SOURCE_REFERENCE.exec(slice);
              continue;
            }
            const key = normalOf(m[0]);
            if (references.has(key)) {
              seen.add(absIdx);
              hits.push({ index: absIdx, length: m[0].length, key });
            }
          }
          m = SOURCE_REFERENCE.exec(slice);
        }
        pos = text.indexOf(num, pos + 1);
      }
    }
    if (hits.length > 1) hits.sort((a, b) => a.index - b.index);
    return hits;
  }

  function directTermRegex(): RegExp | null {
    if (termPattern !== undefined) return termPattern;
    if (terms.size === 0) {
      termPattern = null;
      return null;
    }
    const list = [...terms];
    if (!list.every((t) => ASCII_TERM.test(t))) {
      termPattern = null;
      return null;
    }
    termPattern = new RegExp(
      `(?<![\\p{L}\\p{M}\\p{N}])(?:${list.map(termToPattern).join("|")})(?![\\p{L}\\p{M}\\p{N}])`,
      "gu",
    );
    return termPattern;
  }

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

  function fallbackTermMatches(text: string): IterableIterator<RegExpExecArray> {
    const normalized = normalOf(text);
    if (normalized.length !== text.length) return text.matchAll(WORD);
    normalizedWordHits ??= new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${[...terms].join("|")})(?![\p{L}\p{N}])`, "gu");
    return normalized.matchAll(normalizedWordHits);
  }

  function anchor(text: string, room: number) {
    // A single mention wins by definition. Scan for words only if they can decide between passages.
    const refHits = findRefMatches(text);
    const singleHit = refHits.length === 1 ? refHits[0] : undefined;
    if (singleHit) return singleHit.index;
    const repeated = refHits.length > 1;
    // With no matching identifier, look only for the remaining query words.
    if (!repeated && !terms.size) return 0;

    // Prefer a passage with several distinct query words over a repeated keyword. Keep the opening on ties.
    const last = new Map<string, number>();
    let best = 0;
    let at = 0;
    const halfRoom = room / 2;
    const visit = (term: string, pos: number): boolean => {
      for (const [word, index] of last) if (pos - index > halfRoom) last.delete(word);
      last.set(term, pos);
      // Prioritize an exact reference over any number of keywords. For repeated references prefer the
      // later equally informative passage, so a correction below the original can reach the prompt.
      const exact = repeated && refs.some((ref) => last.has(ref));
      const score = last.size + (exact ? terms.size : 0);
      if (score > best || (exact && score === best)) {
        best = score;
        let minIdx = pos;
        for (const index of last.values()) if (index < minIdx) minIdx = index;
        at = minIdx;
        return !repeated && best === terms.size;
      }
      return false;
    };

    let ri = 0;
    let coveredEnd = 0;
    const emitRefsUpTo = (pos: number) => {
      while (ri < refHits.length) {
        const hit = refHits[ri];
        if (!hit || hit.index > pos) break;
        if (hit.index + hit.length > coveredEnd) coveredEnd = hit.index + hit.length;
        visit(hit.key, hit.index);
        ri++;
      }
    };

    if (terms.size > 0) {
      const direct = directTermRegex();
      if (direct) {
        direct.lastIndex = 0;
        let m: RegExpExecArray | null = direct.exec(text);
        while (m !== null) {
          if (m[0].length <= 128) {
            emitRefsUpTo(m.index);
            if (m.index >= coveredEnd) {
              const term = normalOf(m[0]);
              if (terms.has(term) && visit(term, m.index)) return at;
            }
          }
          m = direct.exec(text);
        }
      } else {
        for (const m of fallbackTermMatches(text)) {
          if (m[0].length > 128) continue;
          const pos = m.index ?? 0;
          emitRefsUpTo(pos);
          if (pos < coveredEnd) continue;
          const term = normalOf(m[0]);
          if (terms.has(term) && visit(term, pos)) return at;
        }
      }
    }
    while (ri < refHits.length) {
      const hit = refHits[ri];
      if (hit) visit(hit.key, hit.index);
      ri++;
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
    if (numbers.length === 0) return [];
    const hits = findRefMatches(text, Math.max(0, start - displaced), Math.min(text.length, end + displaced));
    const positions = new Map<string, number>();
    let missing = false;
    for (const hit of hits) {
      if (hit.index >= end + displaced) break;
      const after = hit.index + hit.length;
      if (after <= start - displaced) continue;
      if (after > start && hit.index < end) missing = true;
      positions.set(hit.key, hit.index);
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
