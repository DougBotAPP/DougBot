import { type AppLocale, localeInfo } from "@dougbot/i18n/locale";
import { cutText, pgSafeText } from "@dougbot/tokens/text";

export { cutText, pgSafeText };

/** The email and push templates are immutable. Replacing a translation starts a fresh lookup. */
export function translatedWords<T extends object, V>(translations: Record<AppLocale, T>, merge: (source: T) => V) {
  const bySource = new WeakMap<T, V>();
  return (locale: AppLocale): V => {
    const source = Object.hasOwn(translations, locale) ? translations[locale] : translations.en;
    const cached = bySource.get(source);
    if (cached !== undefined) return cached;
    const value = merge(source);
    bySource.set(source, value);
    return value;
  };
}

/** A complete format instruction after a question. Additional work must keep its tools. */
export function singleValueFormat(text: string) {
  return /^(?:responda (?:apenas|somente|s[oó]) com (?:o|a) (?:n[uú]mero|valor|nome|c[oó]digo)|(?:return|give(?: me)?|answer with) (?:only|just) the (?:number|value|name|code))\.?$/i.test(
    text,
  );
}

/** Only an entire instruction for two comma-separated values. */
export function pairFormat(text: string) {
  return /^(?:(?:responda|retorne|informe)(?: (?:s[oó]|apenas|somente))?(?: com)? (?:os )?dois valores separados por v[ií]rgula|(?:return|give(?: me)?|answer with) (?:only |just )?(?:(?:those |the )?two values separated by (?:a )?comma|two comma-separated values))\.?$/i.test(
    text,
  );
}

/** `cutText` for text people read: a cut ends in "…", never passing for the whole. */
export const cutMarked = (text: string, max: number) =>
  max < 1 ? "" : text.length > max ? `${cutText(text, max - 1)}…` : text;

/** Give short sources their full text, then split what is left equally, keeping the input order. */
export function shareTextBudget(texts: string[], budget: number, cut = cutText): string[] {
  const parts = [...texts];
  const order = texts.map((text, i) => ({ text, i })).sort((a, b) => a.text.length - b.text.length);
  let left = budget;
  for (const [k, { text, i }] of order.entries()) {
    const take = Math.min(text.length, Math.max(0, Math.floor(left / (order.length - k))));
    if (take < text.length) parts[i] = cut(text, take);
    left -= take;
  }
  return parts;
}

/** "Ana's", for the English the agents read. */
export const possessive = (name: string) => `${name}'s`;

/** "in 3 h", "in 2 days": how soon `at` comes, for the English the agents read. */
export function fromNow(at: Date, now = Date.now()) {
  const minutes = Math.max(1, Math.round((at.getTime() - now) / 60_000));
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `in ${hours} h` : `in ${Math.round(hours / 24)} days`;
}

/** "Ana, Bia and Caio", for the English the agents read. */
export const andList = (xs: string[]) =>
  xs.length < 2 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`;

/** The first `max` items, then how many more ("a, b, +3 more"). */
export function firstOf(items: string[], max: number) {
  if (items.length <= max) return items.join(", ");
  const shown = items.slice(0, Math.max(0, max));
  return [...shown, `+${items.length - shown.length} more`].join(", ");
}

/**
 * Whether `text` asks something by its punctuation, in any script: `?`, the full-width `？`, the Arabic `؟`, the
 * Spanish `¿`. Greek's `;` is left out: it is also a semicolon.
 */
export const hasQuestionMark = (text: string) => /[?？؟¿]/.test(text);

/** A person's first name, from their whole name. */
export const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? "";

const WORDS = new Intl.Segmenter(undefined, { granularity: "word" });
/** How many words `text` has, in any script: Chinese, Japanese or Thai, written without spaces, count theirs too. */
export function wordCount(text: string) {
  let n = 0;
  for (const s of WORDS.segment(text)) if (s.isWordLike) n++;
  return n;
}

/** `cutText` from the end: the last `max` units, never half of a pair at the start. */
export const cutTextEnd = (text: string, max: number) =>
  text.slice(Math.max(0, text.length - max)).replace(/^[\uDC00-\uDFFF]/, "");

/** The strings of an untrusted value: its string items when it is an array, else none. */
export const stringsOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

/** `value` when it is a whole number from `min` to `max`, else null: a stored hour or weekday that may hold anything. */
export const wholeIn = (value: unknown, min: number, max: number): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : null;

/** `JSON.stringify` with every string and key in it `pgSafeText`, for a jsonb write that must never fail on its text. */
export const pgSafeStringify = (value: unknown) =>
  JSON.stringify(value, (_key, v) => {
    if (typeof v === "string") return pgSafeText(v);
    if (!v || typeof v !== "object" || Array.isArray(v)) return v;
    const keys = Object.keys(v);
    // Keys come from third parties too (MCP structuredContent): rebuilt only when one needs it.
    return keys.every((k) => pgSafeText(k) === k)
      ? v
      : Object.fromEntries(keys.map((k) => [pgSafeText(k), (v as Record<string, unknown>)[k]]));
  });

/** A JSON value as `pgSafeStringify` writes it. */
export const pgSafeJson = <T>(value: T): T => {
  const json = pgSafeStringify(value);
  return json === undefined ? value : JSON.parse(json);
};

/**
 * The text of file bytes, or null when they are binary. UTF-8 first; a UTF-16 BOM decodes as UTF-16; otherwise
 * bytes with no NUL and few control characters are Windows-1252 text (an Excel CSV export, a Latin-1 file).
 */
export function textOfBytes(bytes: Uint8Array): string | null {
  const bom =
    bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : null;
  if (bom) return new TextDecoder(bom).decode(bytes, { stream: true });
  if (bytes.includes(0)) return null;
  try {
    // `stream`: a character cut at the end (the read stopped mid-file) is no reason to call it binary.
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: true });
  } catch {
    let control = 0;
    for (const b of bytes) if ((b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) || b === 0x7f) control++;
    // ponytail: control-byte share as the binary test; magic bytes would catch a NUL-free binary that passes it.
    return control > bytes.length / 20 ? null : new TextDecoder("windows-1252").decode(bytes);
  }
}

/** `2.3 MB`, `12 KB`, `512 bytes`, `50.0 GB`: sizes in the English agents read. */
export function formatBytes(n: number) {
  if (n < 1024) return `${n} bytes`;
  if (n < 1024 ** 2) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

/**
 * A moment as a person reads it in their time zone and language: the day ("November 6, 2026", "6 de novembro de
 * 2026") and the time with its zone ("3:42 PM GMT-3", "15:42 BRT").
 */
export function dayAndTime(at: Date, timeZone: string, locale: AppLocale) {
  const tag = localeInfo(locale).intl;
  return {
    day: new Intl.DateTimeFormat(tag, { timeZone, dateStyle: "long" }).format(at),
    time: new Intl.DateTimeFormat(tag, { timeZone, hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(
      at,
    ),
  };
}

/** A `YYYY-MM-DD` day from 2000 to 2999 as the ms of its start in UTC, or null when it isn't a real day. */
export function utcDayMs(day: string) {
  const ms = Date.parse(`${day}T00:00:00Z`);
  return /^2\d{3}-\d\d-\d\d$/.test(day) && !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(day) ? ms : null;
}

/** The value under `key`, made and kept the first time it is asked for. */
export function getOrMake<K, V>(map: Map<K, V>, key: K, make: () => V): V {
  const found = map.get(key);
  if (found !== undefined || map.has(key)) return found as V;
  const made = make();
  map.set(key, made);
  return made;
}

/** Levenshtein distance in UTF-16 code units. For a nonnegative integer limit, return at most limit + 1. */
export function editDistance(a: string, b: string, limit = Math.max(a.length, b.length)): number {
  if (a.length < b.length) return editDistance(b, a, limit);
  const miss = limit + 1;
  if (a.length - b.length > limit) return miss;
  let start = 0,
    n = a.length,
    m = b.length;
  while (start < m && a.charCodeAt(start) === b.charCodeAt(start)) start++;
  while (m > start && a.charCodeAt(n - 1) === b.charCodeAt(m - 1)) {
    n--;
    m--;
  }
  n -= start;
  m -= start;
  if (!m) return Math.min(n, miss);
  // A path costing at most limit cannot stray farther than that from the diagonal.
  const row = new Uint32Array(m + 1);
  for (let j = 1; j <= Math.min(m, miss); j++) row[j] = j;
  for (let i = 1; i <= n; i++) {
    const lo = Math.max(1, i - limit),
      hi = Math.min(m, i + limit);
    let diagonal = row[lo - 1] as number;
    let left = lo === 1 ? i : miss;
    row[lo - 1] = left;
    let best = left;
    for (let j = lo; j <= hi; j++) {
      const above = row[j] as number;
      const sub = diagonal + Number(a.charCodeAt(start + i - 1) !== b.charCodeAt(start + j - 1));
      left = Math.min(above + 1, left + 1, sub);
      row[j] = left;
      best = Math.min(best, left);
      diagonal = above;
    }
    if (best > limit) return miss;
    if (hi < m) row[hi + 1] = miss;
  }
  return Math.min(miss, row[m] as number);
}

/**
 * The `p` quantile (0..1) of `values` by nearest rank: the smallest of them that a `p` share of them don't exceed;
 * 0 for none.
 */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length))) - 1] as number;
}

const XML_ENTITIES = new Map(Object.entries({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }));

/** XML 1.0 §2.2. Unicode mode keeps a surrogate pair together and rejects either half alone. */
export const cleanXmlChars = (text: string) =>
  text.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "");

/** The text of XML character data: the five named entities and numeric ones (`&#233;`, `&#xE9;`) decoded. */
export const decodeXmlEntities = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, e: string) => {
    if (e[0] !== "#") return XML_ENTITIES.get(e) ?? whole;
    const code = e[1] === "x" || e[1] === "X" ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1));
    return code <= 0x10ffff ? cleanXmlChars(String.fromCodePoint(code)) || whole : whole;
  });

/** CSV with RFC 4180 quoting. */
export function tableToCsv(columns: string[], rows: string[][]): string {
  const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return [columns, ...rows].map((r) => r.map(cell).join(",")).join("\r\n");
}
