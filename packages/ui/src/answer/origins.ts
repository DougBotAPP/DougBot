import { cutText } from "@dougbot/tokens/text";

/** Only text already present in the answer and references the reader can resolve. */
export type Origin =
  | { kind: "chat"; id: string }
  | { kind: "document"; id: string; version?: number; page?: number }
  | { kind: "web"; url: string }
  | { kind: "integration"; label: string }
  | { kind: "memory"; date?: string; id?: string }
  | { kind: "inference" };
export type Claim = { text: string; origin: Origin };

const value =
  /(?<![\p{L}\p{N}_+−-])(?:[+−-]?(?:R\$|US\$|[$€£])\s*|(?:R\$|US\$|[$€£])\s*[+−-]|[+−-]?)\d+(?:[.,:/-]\d+)*(?:\s*%|h(?:\d{2})?|\s+(?:milhões|milhão|mil|reais|dias?|horas?|minutos?|anos?|meses|de (?:janeiro|fevereiro|março|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)(?: de \d{4})?))?(?![\p{L}\p{N}_])/giu;
export const valueSpans = (text: string) => text.matchAll(value);
const atPosition = new RegExp(value.source, "iuy");
const valueScan = new RegExp(value.source, "giu");
const unicodeSpace = /\s/u;
const phraseSplit = /[\n.!?;]+/u;
const phraseMarkup = /[*_~`]/g;
const hasLetter = /\p{L}/u;

// Longest non-whitespace value suffix after digits ("de fevereiro de 2026" = 20 chars); 24 leaves safety margin.
const TAIL_WINDOW = 24;

const isSpaceAt = (s: string, i: number) => {
  const c = s.charCodeAt(i);
  if (c <= 32) return c === 32 || (c >= 9 && c <= 13);
  return c >= 160 && unicodeSpace.test(s[i] ?? "");
};
const isDigit = (c: number) => c >= 48 && c <= 57;
const isNumBody = (c: number) => (c >= 48 && c <= 57) || c === 46 || c === 44 || c === 58 || c === 47 || c === 45;
const isCurrencyEnd = (c: number) => c === 36 || c === 0x20ac || c === 0xa3;
const isPrefixChar = (c: number) =>
  c === 43 ||
  c === 45 ||
  c === 0x2212 ||
  c === 36 ||
  c === 0x20ac ||
  c === 0xa3 ||
  c === 82 ||
  c === 114 ||
  c === 85 ||
  c === 117 ||
  c === 83 ||
  c === 115;

/** Earliest index in `prefix` where a value spanning or truncated at `prefix.length` can begin. */
function valueTailStart(prefix: string): number {
  const len = prefix.length;
  if (len <= TAIL_WINDOW) return 0;
  let p = len - TAIL_WINDOW;
  if (isSpaceAt(prefix, p - 1)) {
    let r = p;
    while (r > 0 && isSpaceAt(prefix, r - 1)) r--;
    if (r > 0) {
      const prev = prefix.charCodeAt(r - 1);
      if (isDigit(prev) || isCurrencyEnd(prev)) p = r;
    }
  }
  while (p > 0 && isNumBody(prefix.charCodeAt(p - 1))) p--;
  if (p > 0) {
    const sign = prefix.charCodeAt(p - 1);
    if (sign === 43 || sign === 45 || sign === 0x2212) p--;
  }
  if (p > 0 && isSpaceAt(prefix, p - 1)) {
    let r = p;
    while (r > 0 && isSpaceAt(prefix, r - 1)) r--;
    if (r > 0 && isCurrencyEnd(prefix.charCodeAt(r - 1))) p = r;
  }
  for (let steps = 0; steps < 4 && p > 0 && isPrefixChar(prefix.charCodeAt(p - 1)); steps++) p--;
  return p;
}

/** A clipped date can become two values (day and month, then a partial year). */
export function completeValuePrefix(text: string, limit: number) {
  if (text.length <= limit) return text;
  const prefix = cutText(text, limit);
  valueScan.lastIndex = valueTailStart(prefix);
  for (let match = valueScan.exec(prefix); match !== null; match = valueScan.exec(prefix)) {
    atPosition.lastIndex = match.index;
    if (atPosition.exec(text)?.[0] !== match[0]) return prefix.slice(0, match.index);
  }
  return prefix;
}
export const valuesIn = (text: string) => text.match(value) ?? [];
export const normalizeFact = (text: string) => text.toLowerCase().replace(/\s+/gu, " ").trim();
export function phrasesIn(text: string): string[] {
  const parts = text.split(phraseSplit);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const raw = parts[i];
    if (!raw || raw.length < 12) continue;
    const s = raw.replace(phraseMarkup, "").trim();
    if (s.length >= 12 && s.length <= 300 && hasLetter.test(s)) out.push(s);
  }
  return out;
}
