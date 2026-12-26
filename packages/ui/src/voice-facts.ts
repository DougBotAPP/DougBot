/**
 * The voice eraser (ADR 0100, addendum 2026-12-15): before a recording goes, its words can be read back and only the
 * facts in them put right (names, prices, dates, quantities, times) without recording again. The same reading on the
 * apps, which offer those spans as fields, and on the server, which takes a correction only where it falls on one.
 * Nothing here makes a voice: the audio stays as it was said, and the corrected words become the message's text.
 */

export const VOICE_FACT_KINDS = ["name", "price", "date", "time", "quantity"] as const;
export type VoiceFactKind = (typeof VOICE_FACT_KINDS)[number];

/** A fact in the words: where it is and what it says. */
export interface VoiceFact {
  kind: VoiceFactKind;
  start: number;
  end: number;
  text: string;
}

/** One correction: the span `from` at `start`..`end` of the words read back becomes `to`. */
export interface VoiceFix {
  kind: VoiceFactKind;
  start: number;
  end: number;
  from: string;
  to: string;
}

/** The longest a corrected field may be, and how many a recording may carry. */
export const VOICE_FIX_MAX_CHARS = 80;
export const VOICE_FIXES_MAX = 40;
/** A fact longer than this isn't one: a whole clause would be a rewrite, not a correction. */
const FACT_MAX_CHARS = 60;

const UPPER = "A-ZÀ-ÖØ-Þ";
const LOWER = "a-zß-öø-ÿ";
const MONTHS_PT = "janeiro|fevereiro|março|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro";
const MONTHS_EN = "january|february|march|april|may|june|july|august|september|october|november|december";
const WEEKDAYS =
  "segunda(?:-feira)?|terça(?:-feira)?|terca(?:-feira)?|quarta(?:-feira)?|quinta(?:-feira)?|sexta(?:-feira)?|sábado|sabado|domingo|" +
  "monday|tuesday|wednesday|thursday|friday|saturday|sunday";
const RELATIVE_DAYS = "depois de amanhã|depois de amanha|amanhã|amanha|hoje|ontem|today|tomorrow|yesterday";
const NUMBER = String.raw`\d+(?:[.,]\d+)*`;
const UNITS =
  "unidades?|un|caixas?|pacotes?|peças?|pecas?|itens?|item|pessoas?|vezes|kg|quilos?|gramas?|g|litros?|l|ml|" +
  "metros?|m|cm|km|horas?|minutos?|dias?|semanas?|meses|mês|mes|anos?|%|por cento|" +
  "units?|boxes?|packs?|pieces?|items?|people|times|kilos?|grams?|liters?|litres?|meters?|metres?|hours?|minutes?|days?|weeks?|months?|years?|percent";

/** Patterns of each kind, the stronger first; `group` names the part that is the fact when a word leads it. */
const PATTERNS: { kind: Exclude<VoiceFactKind, "name">; re: RegExp; group?: number }[] = [
  { kind: "price", re: new RegExp(String.raw`(?:R\$|US\$|U\$|\$|€|£)\s?${NUMBER}(?:\s?mil)?`, "giu") },
  {
    kind: "price",
    re: new RegExp(
      String.raw`${NUMBER}(?:\s?(?:mil|milhões|milhoes|thousand|million))?\s?(?:reais|real|centavos|dólares|dolares|dollars?|euros?|cents?|bucks)\b`,
      "giu",
    ),
  },
  { kind: "time", re: /\b(?:[01]?\d|2[0-3])(?::|h)[0-5]\d\b(?:\s?(?:am|pm))?/giu },
  {
    kind: "time",
    re: new RegExp(String.raw`\b(?:[01]?\d|2[0-3])\s?(?:h|hs|horas?|am|pm|a\.m\.|p\.m\.)(?![${LOWER}])`, "giu"),
  },
  {
    kind: "time",
    re: new RegExp(String.raw`(?<![${LOWER}${UPPER}])(?:às|as|at)\s+((?:[01]?\d|2[0-3])(?:[:h][0-5]\d)?)\b`, "giu"),
    group: 1,
  },
  { kind: "time", re: /\b(?:meio-dia|meia-noite|noon|midnight)\b/giu },
  { kind: "date", re: /\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/gu },
  { kind: "date", re: new RegExp(String.raw`\b\d{1,2}\s+de\s+(?:${MONTHS_PT})(?:\s+de\s+\d{4})?\b`, "giu") },
  { kind: "date", re: new RegExp(String.raw`\b(?:${MONTHS_EN})\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?\b`, "giu") },
  {
    kind: "date",
    re: new RegExp(String.raw`\b\d{1,2}(?:st|nd|rd|th)?\s+(?:of\s+)?(?:${MONTHS_EN})(?:,?\s+\d{4})?\b`, "giu"),
  },
  {
    kind: "date",
    re: new RegExp(String.raw`(?<![${LOWER}${UPPER}])(?:${WEEKDAYS}|${RELATIVE_DAYS})(?![${LOWER}])`, "giu"),
  },
  { kind: "quantity", re: new RegExp(String.raw`\b${NUMBER}\s?(?:${UNITS})(?![${LOWER}])`, "giu") },
  { kind: "quantity", re: new RegExp(String.raw`\b${NUMBER}\b`, "gu") },
];

/** Capitalized words that open sentences or stand for "I", never names. */
const NOT_NAMES = new Set([
  "eu",
  "i",
  "o",
  "a",
  "os",
  "as",
  "é",
  "e",
  "ok",
  "um",
  "uma",
  "the",
  "an",
  "oi",
  "olá",
  "hi",
]);
const NAME_WORD = new RegExp(`[${UPPER}][${LOWER}${UPPER}'’-]*`, "gu");
const CONNECTORS = new Set(["da", "de", "do", "dos", "das", "e"]);

const WORD_TOKEN_RE = new RegExp(`[${LOWER}${UPPER}\\d]+`, "gu");
const LEADING_WORD_RE = new RegExp(`^[${LOWER}${UPPER}\\d]+`, "u");
const LATIN1_ASCII_RE = /^[A-Za-zÀ-ÖØ-öø-ÿ0-9 \t'".,;:!?()[\]{}/\\\-_@#$%^&*+=~`|<>’‘“”–—]+$/;
const SPECIAL_CASEFOLD_RE = /[\u017f\u0178\u212a]/;
const NAME_SPAN_RE = new RegExp(`^[${UPPER}${LOWER}][${UPPER}${LOWER}'’\\- ]*$`, "u");
const TIME_SPAN_RE = /^(?:[01]?\d|2[0-3])(?:[:h][0-5]\d)?$/;
const GAP_STOP_RE = /[.!?,;\n]/;

function isWordCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 0xc0 && code <= 0xd6) ||
    (code >= 0xd8 && code <= 0xf6) ||
    (code >= 0xf8 && code <= 0xff)
  );
}

function isWsCode(c: number): boolean {
  if (c <= 32) return c === 32 || (c >= 9 && c <= 13);
  return (
    c === 0xa0 ||
    c === 0x1680 ||
    c === 0xfeff ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000
  );
}

function namesIn(text: string, known: readonly string[]): VoiceFact[] {
  const found: VoiceFact[] = [];
  // Names the workspace has (its people, agents and channels): anywhere, any case.
  if (known.length > 0 && text.length > 0) {
    const lowerText = text.toLowerCase();
    const canIndex = lowerText.length === text.length && !SPECIAL_CASEFOLD_RE.test(text);
    const wordPositions = new Map<string, number[]>();
    if (canIndex) {
      WORD_TOKEN_RE.lastIndex = 0;
      let m = WORD_TOKEN_RE.exec(text);
      while (m !== null) {
        const w = m[0].toLowerCase();
        let list = wordPositions.get(w);
        if (!list) {
          list = [];
          wordPositions.set(w, list);
        }
        list.push(m.index);
        m = WORD_TOKEN_RE.exec(text);
      }
    }
    const seenKnown = new Set<string>();
    for (let k = 0; k < known.length; k++) {
      const clean = (known[k] as string).trim();
      if (clean.length < 2 || clean.length > FACT_MAX_CHARS) continue;
      const cleanLower = clean.toLowerCase();
      if (seenKnown.has(cleanLower)) continue;
      seenKnown.add(cleanLower);
      const lead = canIndex && LATIN1_ASCII_RE.test(clean) ? LEADING_WORD_RE.exec(clean)?.[0] : undefined;
      if (lead) {
        const positions = wordPositions.get(lead.toLowerCase());
        if (!positions) continue;
        const len = clean.length;
        if (lead.length === len) {
          for (let p = 0; p < positions.length; p++) {
            const idx = positions[p] as number;
            found.push({ kind: "name", start: idx, end: idx + len, text: text.slice(idx, idx + len) });
          }
        } else {
          let lastEnd = -1;
          for (let p = 0; p < positions.length; p++) {
            const idx = positions[p] as number;
            if (idx < lastEnd) continue;
            const end = idx + len;
            if (end > text.length) break;
            if (lowerText.startsWith(cleanLower, idx) && (end === text.length || !isWordCode(text.charCodeAt(end)))) {
              found.push({ kind: "name", start: idx, end, text: text.slice(idx, end) });
              lastEnd = end;
            }
          }
        }
      } else {
        const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const re = new RegExp(`(?<![${LOWER}${UPPER}\\d])${escaped}(?![${LOWER}${UPPER}\\d])`, "giu");
        for (const m of text.matchAll(re))
          found.push({ kind: "name", start: m.index, end: m.index + m[0].length, text: m[0] });
      }
    }
  }
  // A capitalized word inside a sentence, and the capitalized words joined to it ("Ana Paula da Silva").
  const words = [...text.matchAll(NAME_WORD)];
  let i = 0;
  while (i < words.length) {
    const first = words[i];
    if (!first) break;
    const fIdx = first.index;
    let prev = fIdx - 1;
    while (prev >= 0 && isWsCode(text.charCodeAt(prev))) prev--;
    let opensSentence = prev < 0;
    if (!opensSentence) {
      const ch = text.charCodeAt(prev);
      opensSentence = ch === 46 || ch === 33 || ch === 63 || ch === 58 || ch === 10;
    }
    const joinsLetter = fIdx > 0 && isWordCode(text.charCodeAt(fIdx - 1));
    if (opensSentence || joinsLetter || NOT_NAMES.has(first[0].toLowerCase())) {
      i++;
      continue;
    }
    let end = fIdx + first[0].length;
    let j = i + 1;
    while (j < words.length) {
      const next = words[j];
      if (!next) break;
      if (next.index - end > 6) break;
      const gap = text.slice(end, next.index);
      if (GAP_STOP_RE.test(gap)) break;
      const trimmedGap = gap.trim();
      const linked = trimmedGap.length === 0 || trimmedGap.split(/\s+/).every((w) => CONNECTORS.has(w.toLowerCase()));
      if (!linked) break;
      end = next.index + next[0].length;
      j++;
    }
    found.push({ kind: "name", start: fIdx, end, text: text.slice(fIdx, end) });
    i = j;
  }
  return found;
}

/**
 * The facts in words read back from a recording, in order and never overlapping: a price before a time, a time
 * before a date, a date before a quantity, and a name last. `names` are the workspace's own (people, agents).
 */
export function voiceFacts(text: string, options: { names?: readonly string[] } = {}): VoiceFact[] {
  const candidates: VoiceFact[] = [];
  for (const { kind, re, group } of PATTERNS) {
    for (const m of text.matchAll(re)) {
      const part = group ? m[group] : m[0];
      if (!part) continue;
      const start = m.index + (group ? m[0].indexOf(part) : 0);
      candidates.push({ kind, start, end: start + part.length, text: part });
    }
  }
  const names = namesIn(text, options.names ?? []);
  for (let i = 0; i < names.length; i++) candidates.push(names[i] as VoiceFact);
  const taken: VoiceFact[] = [];
  for (let c = 0; c < candidates.length; c++) {
    const fact = candidates[c] as VoiceFact;
    if (fact.text.length > FACT_MAX_CHARS || !fact.text.trim()) continue;
    let lo = 0;
    let hi = taken.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((taken[mid] as VoiceFact).end <= fact.start) lo = mid + 1;
      else hi = mid;
    }
    if (lo < taken.length && (taken[lo] as VoiceFact).start < fact.end) continue;
    taken.splice(lo, 0, fact);
  }
  return taken;
}

/** Whether a span reads as a fact of its kind: the server takes a correction only on one. */
export function isVoiceFact(kind: VoiceFactKind, text: string): boolean {
  const span = text.trim();
  if (!span || span.length > FACT_MAX_CHARS || span.includes("\n")) return false;
  if (kind === "name") return NAME_SPAN_RE.test(span) && span.split(/\s+/).length <= 5;
  // "às 15": the hour alone is the time that was found.
  if (kind === "time" && TIME_SPAN_RE.test(span)) return true;
  // One fact, the whole span; a number read as a quantity may be the price or time it was meant as.
  const [fact, ...more] = voiceFacts(span);
  if (!fact || more.length > 0 || fact.start !== 0 || fact.end !== span.length) return false;
  return fact.kind === kind || (fact.kind === "quantity" && /^\d/.test(span));
}

/**
 * The words with their corrections in, or null when a correction is not one: out of place, not on its fact, empty,
 * too long, a new line, or two on the same span. Corrections that change nothing are dropped.
 */
export function applyVoiceFixes(said: string, fixes: readonly VoiceFix[]): { text: string; fixes: VoiceFix[] } | null {
  if (fixes.length > VOICE_FIXES_MAX) return null;
  const kept: VoiceFix[] = [];
  for (const fix of fixes) {
    if (!VOICE_FACT_KINDS.includes(fix.kind)) return null;
    if (!Number.isInteger(fix.start) || !Number.isInteger(fix.end) || fix.start < 0 || fix.end <= fix.start)
      return null;
    if (fix.end > said.length || said.slice(fix.start, fix.end) !== fix.from) return null;
    if (!isVoiceFact(fix.kind, fix.from)) return null;
    const to = fix.to.trim();
    if (!to || to.length > VOICE_FIX_MAX_CHARS || /[\r\n]/.test(to)) return null;
    if (to === fix.from) continue;
    kept.push({ ...fix, to });
  }
  kept.sort((a, b) => a.start - b.start);
  for (let i = 1; i < kept.length; i++) {
    const prev = kept[i - 1];
    const cur = kept[i];
    if (prev && cur && cur.start < prev.end) return null;
  }
  let text = "";
  let at = 0;
  for (const fix of kept) {
    text += said.slice(at, fix.start) + fix.to;
    at = fix.end;
  }
  text += said.slice(at);
  return { text, fixes: kept };
}

/** The corrections the fields hold: each fact whose field now says something else. */
export function voiceFixesOf(facts: readonly VoiceFact[], values: Readonly<Record<number, string>>): VoiceFix[] {
  return facts.flatMap((fact, i) => {
    const to = values[i]?.trim();
    return to && to !== fact.text ? [{ kind: fact.kind, start: fact.start, end: fact.end, from: fact.text, to }] : [];
  });
}

/** The words split into plain text and the facts between it, for a field per fact. */
export function voiceFactParts(text: string, facts: readonly VoiceFact[]): ({ text: string } | { fact: number })[] {
  const parts: ({ text: string } | { fact: number })[] = [];
  let at = 0;
  facts.forEach((fact, i) => {
    if (fact.start > at) parts.push({ text: text.slice(at, fact.start) });
    parts.push({ fact: i });
    at = fact.end;
  });
  if (at < text.length) parts.push({ text: text.slice(at) });
  return parts;
}
