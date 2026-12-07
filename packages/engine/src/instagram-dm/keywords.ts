/**
 * Unicode-aware keyword matcher for Instagram comments and DMs (`docs/adr/doug-0146-native-instagram-and-dm-automation.md`).
 * Normalizes diacritics, folds Arabic/Persian script variants and O/0 homoglyphs in alphanumeric keywords, and checks
 * word boundaries without ReDoS-prone dynamic regular expressions.
 */

const COMBINING_MARKS = /\p{M}+/gu;
const WORD_CHAR = /[\p{L}\p{N}]/u;

function normalizeUnicode(input: string): string {
  return input
    .normalize("NFD")
    .replace(COMBINING_MARKS, "")
    .toLowerCase()
    .replace(/\u0640/g, "")
    .replace(/[\u0622\u0623\u0625\u0671]/g, "\u0627")
    .replace(/[\u0649\u06CC]/g, "\u064A")
    .replace(/\u06A9/g, "\u0643")
    .replace(/\u0629/g, "\u0647");
}

function isWordBoundary(text: string, start: number, end: number): boolean {
  const before = start > 0 ? text.slice(start - 1, start) : "";
  const after = end < text.length ? text.slice(end, end + 1) : "";
  const beforeIsWord = before.length > 0 && WORD_CHAR.test(before);
  const afterIsWord = after.length > 0 && WORD_CHAR.test(after);
  return !beforeIsWord && !afterIsWord;
}

function containsKeyword(haystack: string, needle: string, wholeWord: boolean): boolean {
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    if (!wholeWord || isWordBoundary(haystack, idx, idx + needle.length)) {
      return true;
    }
    idx = haystack.indexOf(needle, idx + 1);
  }
  return false;
}

/** Matches an incoming comment or DM text against configured keywords, preserving the original matched keyword string. */
export function matchInstagramKeywords(
  text: string,
  keywords: readonly string[],
  wholeWord = true,
): { matched: boolean; matchedKeyword: string | null } {
  if (!text || keywords.length === 0) return { matched: false, matchedKeyword: null };
  const baseHaystack = normalizeUnicode(text);
  let homoglyphHaystack: string | null = null;

  for (const raw of keywords) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const baseNeedle = normalizeUnicode(trimmed);
    if (!baseNeedle) continue;

    if (/\d/.test(baseNeedle)) {
      homoglyphHaystack ??= baseHaystack.replace(/o/g, "0");
      const homoglyphNeedle = baseNeedle.replace(/o/g, "0");
      if (containsKeyword(homoglyphHaystack, homoglyphNeedle, wholeWord)) {
        return { matched: true, matchedKeyword: trimmed };
      }
    } else if (containsKeyword(baseHaystack, baseNeedle, wholeWord)) {
      return { matched: true, matchedKeyword: trimmed };
    }
  }

  return { matched: false, matchedKeyword: null };
}
