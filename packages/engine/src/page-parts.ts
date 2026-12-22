import { type HtmlHeading, htmlToText, normalizeUrl, urlsIn } from "@dougbot/adapters";
import { cutMarked, cutText } from "./format";

/**
 * A long page read in parts (ADR 0109, addendum 2026-12-09): `web_fetch` used to give the first 20,000 characters of
 * a page and nothing after them. A page past that gives its start and a map of its headings with their line numbers,
 * and the same call with `section`, `find` or `lines` reads any part of it. Pure: the page's text in, words out.
 */

/** A heading of the page, at its line (1-based) of the page's text. */
export type PageHeading = HtmlHeading;

/** What part of a page an agent asks for. */
export interface PagePick {
  section?: string;
  find?: string;
  lines?: string;
}

/** The most a map takes of a long page's answer; the start of the page gets the rest. */
export const MAP_CHARS = 6000;
/** What one `find` gives: its matches, each with the lines around it. */
const FIND_CHARS = 8000;
const FIND_HITS = 20;
const FIND_REFERENCES = 100;
/** A matched line longer than this shows the part around its match. */
const HIT_LINE_CHARS = 400;
const CONTEXT_LINE_CHARS = 200;
export const MEASUREMENT_NOTE = " after a number (selected excerpts, use find or lines for other context)";
/** At most one ordinary excerpt window, from three lines before the hit to four after it. */
export const MAX_PROSE_LINES = 8;

export const pageLines = (text: string) => text.split("\n");

/** Whether a pick asks for anything. */
export const picksPart = (pick: PagePick) => Boolean(pick.section?.trim() || pick.find?.trim() || pick.lines?.trim());

const compactSpaces = (s: string) => (/ {2}|[^\S ]/.test(s) ? s.replace(/\s+/g, " ") : s);

const fold = (s: string) => {
  // Trim indentation before checking for repeated spaces. On printable ASCII
  // lines only runs of ordinary spaces can need collapsing.
  const text = s.trim();
  if (/[^ -~]/.test(text)) return compactSpaces(s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim());
  const lower = text.toLowerCase();
  return lower.includes("  ") ? lower.replace(/ {2,}/g, " ") : lower;
};

/** A heading as a reader sees it: no anchors (`¶`, `§`, `#`) or link marks around it. */
const cleanTitle = (s: string) =>
  s
    .replace(/\s*\((?:#|https?:)[^)]*\)\s*/g, " ")
    .replace(/[¶§#]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// A shorter fence, a different marker or a line with more code cannot close the example.
function codeFence() {
  let open = "";
  return (line: string) => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line);
    if (!marker) return Boolean(open);
    const rest = line.slice(marker[0].length);
    if (!open) {
      if (marker[1]?.startsWith("`") && rest.includes("`")) return false;
      open = marker[1] ?? "";
    } else if (marker[1]?.startsWith(open) && !rest.trim()) open = "";
    return true;
  };
}

/** Markdown's own headings (`# …`), outside fenced code. */
export function markdownHeadings(lines: string[]): PageHeading[] {
  const out: PageHeading[] = [];
  const inCode = codeFence();
  lines.forEach((line, i) => {
    if (inCode(line)) return;
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    const title = m ? cleanTitle(m[2] ?? "") : "";
    if (m && title) out.push({ line: i + 1, level: m[1]?.length ?? 1, title });
  });
  return out;
}

/** The headings of a page: the HTML's when it was HTML, else its Markdown's. */
export function pageHeadings(text: string, source?: string | PageHeading[] | null): PageHeading[] {
  const tags = Array.isArray(source) ? source : [];
  if (typeof source === "string") htmlToText(source, tags);
  // Markdown headings start in column one. Skip splitting plain text without any candidates.
  if (!tags.length && !text.startsWith("#") && !text.includes("\n#")) return [];
  const lines = pageLines(text);
  // Screening can remove phrases. Only show headings still present on the same line.
  const placed: PageHeading[] = [];
  for (const h of tags) {
    if (lines[h.line - 1] !== h.title) continue;
    const title = cleanTitle(h.title);
    if (title) placed.push({ ...h, title });
  }
  return placed.length ? placed : markdownHeadings(lines);
}

/**
 * The map's lines within `max` characters: the deepest level that fits whole, else the top levels' first ones and how
 * many more there are.
 */
export function mapLines(headings: PageHeading[], max = MAP_CHARS): string[] {
  if (!headings.length || max <= 0) return [];
  const top = headings.reduce((min, h) => Math.min(min, h.level), 6);
  const line = (h: PageHeading) => `${h.line}: ${"  ".repeat(Math.max(0, h.level - top))}${cutText(h.title, 120)}`;
  levels: for (let depth = 6; depth >= top; depth--) {
    const shown: string[] = [];
    let used = 0;
    for (const h of headings) {
      if (h.level > depth) continue;
      const row = line(h);
      if (used + row.length > max) {
        if (depth !== top) continue levels;
        const total = headings.reduce((n, h) => n + Number(h.level === top), 0);
        for (;;) {
          const end = `… and ${total - shown.length} more headings: ask with \`find\` for the words you want.`;
          if (used + end.length <= max) return [...shown, end];
          const last = shown.pop();
          if (!last) return [];
          used -= last.length + 1;
        }
      }
      shown.push(row);
      used += row.length + 1;
    }
    return shown;
  }
  return [];
}

// Only fixed terms can become a local search. No part of the question goes to a site.
const oneUnit = (plural: string) => (plural === "meses" ? "mês" : plural.slice(0, -1));
const unitGap = "[ \\t]+|[ \\t]*\\r?\\n[ \\t]*";
const UNITS = [
  "bytes",
  "bits",
  "octets|octetos",
  "digits|dígitos|digitos",
  "characters|caracteres",
  "pixels",
  "milliseconds|milissegundos",
  "seconds|segundos",
  "minutes|minutos",
  "hours|horas",
  "days|dias",
  "weeks|semanas",
  "months|meses",
  "years|anos",
  "meters|metros",
  "kilometers|quilômetros",
  "liters|litros",
  "grams|gramas",
  "kilograms|quilogramas",
  "pages|páginas",
  "words|palavras",
].map((terms) => ({
  ask: new RegExp(
    `\\b(?:in|em|of|de|many|quantos|quantas|and|e) (?:${terms})(?![\\p{L}\\p{N}\\p{M}/_-]| (?:per|por) )`,
    "iu",
  ),
  // A question in seconds can have an answer of "1 second". Don't turn the end of 2011 into a one.
  value: new RegExp(
    `(?:\\d(?:${unitGap})(${terms})|(?<![\\p{L}\\p{N}\\p{M}.,/_+−-])1(?:${unitGap})(${terms.split("|").map(oneUnit).join("|")}))(?![\\p{L}\\p{N}\\p{M}/_-])`,
    "iu",
  ),
}));

/** Only for direct measurement reads. A requested chart or workspace comparison still needs its usual context. */
export function fixedPageFormat(question: string): boolean {
  const text = question.replace(/https?:\/\/\S+/gi, " ").replace(/\s+/g, " ");
  if (/\b(?:n[ãa]o|nunca|never|do not|don['’]t)\b[^.?!]{0,60}\b(?:formato|format)\b/iu.test(text)) return false;
  return (
    /\b(?:formato exato|exatamente (?:no|neste|nesse|o) formato|exact (?:output )?format|exactly (?:in )?(?:(?:this|the|the following) )?format)\b/i.test(
      text,
    ) &&
    !/\b(?:charts?|graphs?|gr[áa]ficos?|tabelas?|tables?|equipe|nosso time|agentes?|agents?|team|workspace|or[çc]amento|budget|channels?|canal|canais|empresa|company|settings|configura[çc][ãa]o)\b/iu.test(
      text,
    )
  );
}

/** A quoted measurement in one unit, or one explicit question per distinct address. */
export function pageMeasurement(question: string) {
  const text = question.replace(/https?:\/\/\S+/gi, " ").replace(/\s+/g, " ");
  if (!/\b(?:quote|verbatim|literal|cite)\b/i.test(text)) return;
  const units = (s: string) => UNITS.filter((u) => u.ask.test(s));
  const matches = units(text);
  if (!matches.length) return;
  const pages = urlsIn(question);
  if (matches.length === 1) {
    const addresses = new Set(pages);
    return (url: string) => (addresses.has(normalizeUrl(url) ?? "") ? matches[0]?.value : undefined);
  }
  // Skip ambiguous lists, conversions and conflicting instructions for fragments of one page.
  if (/\b(?:convert\p{L}*|convers(?:ão|ões|ao|oes|ions?))\b/iu.test(text)) return;
  const sections = question.replace(/\s+/g, " ").split(/https?:\/\/\S+/i);
  if (pages.length < 2 || sections.length !== pages.length + 1 || units(sections[0] ?? "").length) return;
  const byPage = new Map<string, RegExp>();
  for (const [i, page] of pages.entries()) {
    const [ask, rest, extra] = sections[i + 1]?.split(/[?？]/) ?? [];
    if (!ask || rest === undefined || extra !== undefined || units(rest).length || byPage.has(page)) return;
    const [unit, other] = units(ask);
    if (!unit || other) return;
    byPage.set(page, unit.value);
  }
  return (url: string) => byPage.get(normalizeUrl(url) ?? "");
}

/** A page that fits is given whole. Otherwise use its opening and map, or the measurements requested. */
export function longPageText(o: {
  url: string;
  text: string;
  headings: PageHeading[];
  budget: number;
  extra?: string;
  measure?: RegExp;
}): string {
  const extra = o.extra ?? "";
  const body = o.text.trim() || "(the page is empty)";
  const address = `Page: ${o.url}\n`;
  if (address.length + body.length + extra.length <= o.budget) return address + body + extra;
  const lines = pageLines(o.text);
  const how =
    'Read more with web_fetch on the same url and one of: `section` (heading), `find` (words) or `lines` ("120-180").';
  const header = (k: number) =>
    `${address}This page is long: ${lines.length} lines, ${o.text.length} characters. Shown: lines 1-${k}. ${how}\n\n`;
  // Reserve the largest possible line number and leave room for the opening even on a small budget.
  const available = o.budget - header(lines.length).length - extra.length;
  const title = "\n\nMap of the page (line: heading):\n";
  const mapRoom = Math.min(MAP_CHARS, Math.floor(available / 2) - title.length);
  const map = mapRoom > 100 ? mapLines(o.headings, mapRoom) : [];
  const mapBlock = map.length ? title + map.join("\n") : "";
  // Keep the map and media intact. A partial page can have headings past its retained text.
  if (o.measure && (map.length || (!extra && !o.headings.length)) && (o.headings.at(-1)?.line ?? 0) <= lines.length) {
    const budget = o.budget - mapBlock.length - extra.length;
    const part = measuredLines(o.text, lines, o.measure, o.url, budget, o.headings);
    if (part) return part + mapBlock + extra;
  }
  const room = Math.max(0, available - mapBlock.length);
  let k = 0;
  let used = 0;
  while (k < lines.length && used + (lines[k]?.length ?? 0) + 1 <= room) used += (lines[k++]?.length ?? 0) + 1;
  // One line longer than the room (a minified page): its start.
  if (k === 0) k = 1;
  const opening = cutText(lines.slice(0, k).join("\n"), room);
  return cutText(header(k) + opening + mapBlock + extra, Math.max(0, o.budget));
}

// A table of contents can fill the opening. Use numbered passages only when
// all matching lines fit without clipping and the unit is unambiguous.
function measuredLines(
  text: string,
  lines: string[],
  measure: RegExp,
  url: string,
  budget: number,
  headings: PageHeading[],
) {
  const hits = new Map<number, number>();
  // A full read has more room than find. Still bound the number of windows before building them.
  const limit = Math.max(FIND_HITS, Math.floor(budget / HIT_LINE_CHARS));
  let unit = "";
  const forms = new Set<string>();
  let i = 0;
  let start = 0;
  for (const match of text.matchAll(new RegExp(measure, "giu"))) {
    const plural = match[1]?.toLowerCase();
    const word = plural ? oneUnit(plural) : match[2]?.toLowerCase();
    if (!word) continue;
    while (start + (lines[i]?.length ?? 0) < match.index) start += (lines[i++]?.length ?? 0) + 1;
    // HTML often puts several values in a single paragraph. Keep the whole row or use the opening.
    if ((unit && word !== unit) || (lines[i]?.length ?? 0) > (headings.length ? budget : HIT_LINE_CHARS)) return;
    // The following line is context. Never clip a wrapped unit in it.
    if (match[0].includes("\n") && (lines[i + 1]?.length ?? 0) > CONTEXT_LINE_CHARS) return;
    unit = word;
    forms.add(plural ?? word);
    hits.set(i, match.index - start);
    if (hits.size > limit) return;
  }
  if (!hits.size) return;
  const part = excerptsFor(
    { url, headings, pick: { find: [...forms].join('" or "') }, budget, measure },
    lines,
    hits,
    unit,
  );
  if (part.complete && part.text.length <= budget) return part.text;
}

/** "120-180", "120–180", "120" or "120-": the lines asked, inside the page. */
function lineRange(asked: string, total: number): { from: number; to: number } | null {
  const m = /^\s*L?(\d+)\s*(?:[-–—:]|to|até|a)?\s*L?(\d+)?\s*$/i.exec(asked);
  if (!m) return null;
  const from = Math.max(1, Number(m[1]));
  const to = Math.min(total, m[2] ? Number(m[2]) : total);
  if (from > total || to < from) return null;
  return { from, to };
}

/** Reserve the actual URL and heading, plus room for the largest continuation in this range. */
function linesText(o: PartRequest, page: PageIndex, from: number, to: number, title?: string) {
  const { lines } = page;
  const label = title ? `Section "${title}", lines` : "Lines";
  const head = (last: number) => `Page: ${o.url}\n${label} ${from}-${last} of ${lines.length}:\n`;
  const tail = (last: number) =>
    last < to ? `\n\n[Cut at line ${last} of ${to}: continue with lines "${last + 1}-${to}".]` : "";
  const budget = o.budget - head(to).length - (from < to ? tail(to - 1).length : 0);
  let last = from;
  const first = lines[from - 1] ?? "";
  let used = first.length + 1;
  while (last < to && used + (lines[last]?.length ?? 0) + 1 <= budget) used += (lines[last++]?.length ?? 0) + 1;
  const start = page.offsets?.[from - 1];
  const body =
    last === from
      ? cutText(first, Math.max(0, budget))
      : start === undefined
        ? lines.slice(from - 1, last).join("\n")
        : o.text.slice(start, start + used - 1);
  return { found: true, text: head(last) + body + tail(last) };
}

/** A line around its match, when it is too long to give whole. */
function rawOffset(line: string, index: number): number {
  // The match index is in folded text. Restore offsets lost to indentation, whitespace
  // runs and combining marks before cropping the original, preserving its spelling.
  let at = 0;
  for (const token of line.matchAll(/\S+/gu)) {
    const length = fold(token[0]).length;
    if (index < at + length) {
      let offset = index - at;
      index = token.index;
      for (const ch of token[0]) {
        if (offset <= 0) break;
        offset -= fold(ch).length;
        index += ch.length;
      }
      break;
    }
    at += length + 1;
  }
  return index;
}

function around(line: string, index: number): string {
  if (line.length <= HIT_LINE_CHARS) return line;
  const offset = line.length === fold(line).length ? index : rawOffset(line, index);
  const start = Math.max(0, offset - HIT_LINE_CHARS / 2);
  const part = cutText(line.slice(start).replace(/^[\uDC00-\uDFFF]/, ""), HIT_LINE_CHARS);
  return `${start > 0 ? "…" : ""}${part}${start + part.length < line.length ? "…" : ""}`;
}

/** Maximum retained text per page, also the upper bound for caching its search index. */
export const KEPT_PAGE_CHARS = 600_000;

// Keep only the search index of a retained page. A different body (a refresh or a truncated
// copy) cannot reuse offsets. The page cache owns its lifetime, never a URL shared by tenants.
interface SearchIndex {
  normalized: string | Buffer;
  starts: Uint32Array;
  wide: boolean;
}
interface PageIndex {
  text: string;
  lines: string[];
  search?: SearchIndex;
  sections?: NumberedHeading[];
  offsets?: Uint32Array;
  titles?: ReturnType<typeof headingIndex>;
}
const indexed = new WeakMap<object, PageIndex>();

function searchIndex(lines: string[], keep: boolean): SearchIndex {
  const starts = new Uint32Array(lines.length);
  let length = 0;
  const normalized = lines
    .map((line, i) => {
      const s = fold(line);
      starts[i] = length;
      length += s.length + 1;
      return s;
    })
    .join(" ");
  // Keep a single representation. UTF-16 preserves string positions even across surrogate pairs.
  const wide = keep && /[^\p{ASCII}]/u.test(normalized);
  return { normalized: keep ? Buffer.from(normalized, wide ? "utf16le" : "utf8") : normalized, starts, wide };
}

const searchWords = (phrase: string) => phrase.split(" ").filter((w) => w.length > 1);

function findLines(index: SearchIndex, phrase: string) {
  const { normalized, starts, wide } = index;
  const endOfText = (wide ? normalized.length / 2 : normalized.length) + 1;
  // The encoded search respects code unit boundaries. Signed shift also preserves -1 for a miss.
  const locate = (term: string, from = 0) =>
    wide && typeof normalized !== "string"
      ? normalized.indexOf(term, from * 2, "utf16le") >> 1
      : normalized.indexOf(term, from);
  const exact = new Map<number, number>();
  const wrapped = new Map<number, number>();
  // Count every matching line, but keep only the windows, their trailing context and the next addresses.
  let exactCount = 0;
  let wrappedCount = 0;
  const record = (hits: Map<number, number>, line: number, offset: number) => {
    if (hits === exact) exactCount++;
    else wrappedCount++;
    if (hits.size < FIND_HITS + FIND_REFERENCES) hits.set(line, offset);
  };
  // Both scans move forward by whole lines. A rare word near the end of a long
  // page need not visit every preceding line, even when the phrase didn't match.
  const lineAt = (at: number, line: number) => {
    let end = starts.length;
    while (line + 1 < end) {
      const mid = (line + end) >>> 1;
      if ((starts[mid] ?? Infinity) <= at) line = mid;
      else end = mid;
    }
    return line;
  };
  for (let at = phrase ? locate(phrase) : -1, line = 0; at >= 0; line++) {
    line = lineAt(at, line);
    const next = starts[line + 1] ?? endOfText;
    // A quotation may wrap within the excerpt. A blank line produces two spaces in the
    // index, which a folded phrase (one space) cannot cross.
    const stop = at + phrase.length;
    if (stop < next) record(exact, line, at - (starts[line] ?? 0));
    else if (stop < (starts[line + 4] ?? endOfText)) record(wrapped, line, at - (starts[line] ?? 0));
    at = locate(phrase, next);
  }
  // Only after no phrase was found, try its words on a single line in any order.
  if (!exactCount && !wrappedCount) {
    const words = searchWords(phrase);
    if (words.length >= 2) {
      // Only a line containing the longest word could match all the words.
      const longest = words.reduce((a, b) => (a.length >= b.length ? a : b));
      for (let at = locate(longest), i = 0; at >= 0; i++) {
        i = lineAt(at, i);
        const next = starts[i + 1] ?? endOfText;
        const from = starts[i] ?? 0;
        const line =
          typeof normalized === "string"
            ? normalized.slice(from, next - 1)
            : wide
              ? normalized.toString("utf16le", from * 2, (next - 1) * 2)
              : normalized.toString("utf8", from, next - 1);
        if (words.every((w) => line.includes(w))) record(exact, i, line.indexOf(words[0] ?? ""));
        at = locate(longest, next);
      }
    }
  }
  return { exact, wrapped, count: exactCount || wrappedCount };
}

interface NumberedHeading extends PageHeading {
  id: string;
  names: string[];
  first?: string;
}

// In a structured document the numbered lines before the body can be the table
// of contents. Adjacent links often join the section number and its title.
function headingIndex(headings: PageHeading[]) {
  let numbered = false;
  const entries = headings.map((h) => {
    const title = fold(h.title);
    const m = /^(?:Appendix )?((?:[A-Z]|\d{1,4})(?:\.\d{1,4}){0,5})\.\s*(\S.*)$/.exec(h.title);
    if (!m?.[1] || !m[2]) return { h, title };
    numbered = true;
    const id = m[1].toLowerCase();
    const name = fold(m[2]);
    return { h, title, id, name, full: `${id}. ${name}` };
  });
  return { headings, numbered, entries };
}

function headingMatches(index: ReturnType<typeof headingIndex>, want: string, id?: string) {
  const exact: PageHeading[] = [];
  const named: PageHeading[] = [];
  const partial: PageHeading[] = [];
  for (const entry of index.entries) {
    if (entry.title === want) exact.push(entry.h);
    else if (id ? entry.id === id : entry.name === want || entry.full === want) named.push(entry.h);
    else if (want && !id && entry.title.includes(want)) partial.push(entry.h);
  }
  return exact.length ? exact : named.length ? named : partial;
}

/** Plain text specifications and licenses: a numbered heading after an empty line, outside code.
 * An indented table of contents or a line of dots and a page number is not the clause itself. */
function numberedHeadings(lines: string[]): NumberedHeading[] {
  const headings: NumberedHeading[] = [];
  const inCode = codeFence();
  const roots = new Set<string>();
  const bare = new Set<number>();
  let hierarchy = false;
  for (const [i, raw] of lines.entries()) {
    if (inCode(raw) || !raw || lines[i - 1]?.trim() || !/^[A-Z\d]/.test(raw)) continue;
    // A license can put the body on the same line as the title. Keep the whole original line in the excerpt.
    const rawTitle = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const line =
      rawTitle.length > 150 ? /^\d{1,4}\. +\p{Lu}[^.\r\n]{1,140}\.(?= +\p{Lu})/u.exec(rawTitle)?.[0] : rawTitle;
    if (!line || /(?:\.\s*){3,}\d+$/.test(line)) continue;
    const m = /^(?:Appendix )?((?:[A-Z]|\d{1,4})(?:\.\d{1,4}){0,5})(\.?)[ \t]+(\S.*)$/.exec(line);
    if (!m?.[1] || !m[3]) continue;
    const id = m[1].toLowerCase();
    // A wrapped title is aligned under its first word, with a blank before the body.
    const extra = lines[i + 1] ?? "";
    const indent = line.length - m[3].length;
    const wrap = extra.length <= 151 && extra.search(/\S/) === indent && !lines[i + 2]?.trim() ? extra.trimEnd() : "";
    // Older specifications omit the final period. Require an actual parent and child, not just numbers in a list.
    if (!m[2] && (!/^\d/.test(id) || (extra.trim() && !wrap))) continue;
    const dot = id.indexOf(".");
    if (dot === -1) roots.add(id);
    else if (!m[2] && !roots.has(id.slice(0, dot))) continue;
    if (!m[2]) {
      if (dot !== -1) hierarchy = true;
      bare.add(i + 1);
    }
    const title = cleanTitle(line + wrap);
    const names = [fold(title), fold(cleanTitle(m[3] + wrap))];
    // A word broken after a hyphen may be quoted either way. Keep the original in the excerpt.
    if (wrap && line.endsWith("-")) {
      const rest = wrap.trimStart();
      names.push(fold(cleanTitle(line + rest)), fold(cleanTitle(m[3] + rest)));
    }
    headings.push({
      id,
      line: i + 1,
      level: id.split(".").length,
      title,
      names,
      ...(wrap ? { first: fold(cleanTitle(m[3])) } : {}),
    });
  }
  const found = hierarchy || !bare.size ? headings : headings.filter((h) => !bare.has(h.line));
  return found.length > 1 ? found : [];
}

interface PartRequest {
  url: string;
  text: string;
  headings: PageHeading[];
  pick: PagePick;
  budget: number;
  requestedUnit?: RegExp;
}

/**
 * The part of a page an agent asked for, within `budget`: a section by its heading, the lines with some words, or a
 * range of lines. What isn't there says what is (the closest headings, or none).
 */
export function pagePart(o: PartRequest, owner?: object): { text: string; found: boolean } {
  const { text, found } = readPart(o, owner);
  // Even an empty result includes its URL, the query and possibly the nearest headings.
  return { text: cutText(text, Math.max(0, o.budget)), found };
}

function readPart(o: PartRequest, owner?: object) {
  const cached = owner && indexed.get(owner);
  const page: PageIndex = cached?.text === o.text ? cached : { text: o.text, lines: pageLines(o.text) };
  const { lines } = page;
  // Don't retain a large array of tiny lines or a full page that the reader itself would trim.
  const keep = Boolean(owner) && lines.length * 24 <= o.text.length && o.text.length <= KEPT_PAGE_CHARS;
  if (owner && keep && cached !== page) indexed.set(owner, page);
  const total = lines.length;
  // Only a second read of a retained page pays for the line offsets. Reuse its original text for excerpts.
  if (cached === page && !page.offsets && (o.pick.lines || o.pick.section)) {
    const offsets = new Uint32Array(total);
    for (let i = 1; i < total; i++) offsets[i] = (offsets[i - 1] ?? 0) + (lines[i - 1]?.length ?? 0) + 1;
    page.offsets = offsets;
  }
  if (o.pick.lines?.trim()) {
    const range = lineRange(o.pick.lines, total);
    if (!range) {
      return { found: false, text: `Page: ${o.url}\nNo lines "${o.pick.lines}": it has lines 1-${total}.` };
    }
    return linesText(o, page, range.from, range.to);
  }

  if (o.pick.section?.trim()) {
    const want = fold(cleanTitle(o.pick.section));
    let headings = o.headings;
    const id = /^(?:(?:section|appendix|§)\s*)?((?:[a-z]|\d{1,4})(?:\.\d{1,4}){0,5})\.?$/.exec(want)?.[1];
    const index = page.titles?.headings === headings ? page.titles : headingIndex(headings);
    if (keep && index !== page.titles && headings.reduce((n, h) => n + 384 + 4 * h.title.length, 0) <= o.text.length)
      page.titles = index;
    let matches = headingMatches(index, want, id);
    if (want && !matches.length && !index.numbered) {
      const numbered = page.sections ?? numberedHeadings(lines);
      if (keep && numbered.length * 384 <= o.text.length) page.sections = numbered;
      matches = numbered.filter((h) => (id ? h.id === id : h.names.includes(want)));
      // Some tables of contents link just the first physical line of a wrapped heading.
      if (!id && !matches.length) matches = numbered.filter((h) => h.first === want);
      if (matches.length || !headings.length) headings = numbered;
    }
    if (matches.length > 1) {
      const choices = matches
        .slice(0, 15)
        .map((h) => `${h.line}: ${h.title}`)
        .join("\n");
      return {
        found: false,
        text: `Page: ${o.url}\nNo heading "${o.pick.section}" is unique. Ask by section number or line:\n${choices}`,
      };
    }
    const within = matches[0];
    if (!within) {
      const words = want.split(" ").filter((w) => w.length > 2);
      const close = headings.filter((h) => words.some((w) => fold(h.title).includes(w))).slice(0, 15);
      const listed = close.length > 0 ? close : headings.slice(0, 15);
      return {
        found: false,
        text: `Page: ${o.url}\nNo heading "${o.pick.section}" on this page. ${listed.length > 0 ? `Its headings closest to it:\n${listed.map((h) => `${h.line}: ${h.title}`).join("\n")}` : "It has no headings: use `find` or `lines`."}`,
      };
    }
    let next = headings.indexOf(within) + 1;
    while (next < headings.length) {
      const h = headings[next++];
      if (h && h.line > within.line && h.level <= within.level)
        return linesText(o, page, within.line, h.line - 1, within.title);
    }
    return linesText(o, page, within.line, total, within.title);
  }

  const phrase = fold(o.pick.find ?? "");
  page.search ??= searchIndex(lines, keep);
  const { exact, wrapped, count } = findLines(page.search, phrase);
  // A quoted field name or different wording can hide the value the question asks for.
  // Never trade a literal hit for a related passage, or present the latter as an exact match.
  if (o.requestedUnit && exact.size + wrapped.size < FIND_HITS) {
    const hits = new Map([...exact, ...wrapped]);
    const related = relatedMeasurements(o.requestedUnit, lines, hits, phrase);
    if (related) {
      const both = new Map([...hits, ...related].sort(([a], [b]) => a - b));
      const part = excerptsFor(o, lines, both, phrase, both.size, related.size);
      if (part.complete && part.text.length <= o.budget) return { text: part.text, found: count > 0 };
    }
  }
  if (!count) {
    return {
      found: false,
      text: `Page: ${o.url}\nNothing on this page says "${o.pick.find}" (${total} lines). Try other words, fewer of them, or read its map.`,
    };
  }
  // A wrapped phrase must not displace literal hits. Combine them only when all windows fit.
  if (exact.size && wrapped.size && exact.size + wrapped.size <= FIND_HITS) {
    const both = new Map([...exact, ...wrapped].sort(([a], [b]) => a - b));
    const result = excerptsFor(o, lines, both, phrase);
    if (result.complete && result.text.length <= o.budget) return result;
  }
  return excerptsFor(o, lines, exact.size ? exact : wrapped, phrase, count);
}

/** Only a short, complete set of values next to a word from the search, when no hit shows the unit yet. */
function relatedMeasurements(unit: RegExp, lines: string[], hits: Map<number, number>, phrase: string) {
  const words = new Set(phrase.match(/\p{L}{5,}/gu));
  if (!words.size || !phrase.includes(" ")) return;
  for (const i of hits.keys()) {
    if (unit.test(lines.slice(Math.max(0, i - 3), i + 5).join("\n"))) return;
  }
  const related = new Map<number, number>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.length > CONTEXT_LINE_CHARS || !/\d/.test(line)) continue;
    const context = lines.slice(Math.max(0, i - 1), i + 2);
    if (context.some((s) => s.length > CONTEXT_LINE_CHARS)) continue;
    const at = unit.exec(`${line}\n${lines[i + 1] ?? ""}`)?.index;
    if (at === undefined || at >= line.length) continue;
    if (
      !fold(context.join(" "))
        .match(/\p{L}+/gu)
        ?.some((word) => words.has(word))
    )
      continue;
    related.set(i, 0);
    if (related.size > 4 || related.size + hits.size > FIND_HITS) return;
  }
  return related.size ? related : undefined;
}

// Keep hard-wrapped prose quotable. Exclude common list, column and code markers.
function proseLine(line: string) {
  if (line.length > 120 || !line.startsWith(" ")) return;
  const text = line.trim();
  if (!/^\p{L}/u.test(text) || /[|<>{}`=\t]| {3}/.test(text)) return;
  return { indent: line.search(/\S/), text };
}

function excerptsFor(
  o: Omit<PartRequest, "text"> & { measure?: RegExp },
  lines: string[],
  matches: Map<number, number>,
  phrase: string,
  count = matches.size,
  related = 0,
) {
  const total = lines.length;
  const hits = [...matches.keys()];
  // A phrase in a unique heading can identify the right section without appearing in its answer.
  // Show its short introduction only if this preserves every hit that fits in the normal windows.
  const room = o.measure ? o.budget - 300 : Math.min(FIND_CHARS, o.budget - 300);
  const titles =
    o.headings.length && hits.length <= FIND_HITS && searchWords(phrase).length > 1
      ? o.headings.filter((h) => fold(h.title).includes(phrase) && matches.has(h.line - 1))
      : [];
  const title = titles.length === 1 ? titles[0] : undefined;
  const excerpts = (expand: boolean) => {
    const blocks: string[] = [];
    let used = 0;
    let shown = 0;
    let lastLine = -2;
    let lastHeading: PageHeading | undefined;
    let next = 0;
    let expanded = false;
    for (const i of hits) {
      if (!o.measure && shown >= FIND_HITS) break;
      const from = Math.max(0, i - 3);
      while ((o.headings[next]?.line ?? Infinity) <= i + 1) next++;
      const heading = o.headings[next - 1];
      let to = Math.min(total - 1, i + 4);
      // In plain text, avoid the start of a different paragraph that won't fit.
      // Keep visible rules and defaults. Each measurement has its own lead-in.
      if (o.measure && !o.headings.length && lines[to + 1]?.trim() && lines[to]?.trim()) {
        for (let j = to - 1; j > i; j--) {
          if (!lines[j]?.trim() && /[.!?]\s*$/.test(lines[j - 1] ?? "")) {
            const tail = lines.slice(j + 1, to + 1).join(" ");
            if (!/\b(?:must|shall|should|not|unless|except|if|default|devem?|não|exceto|se|padrão)\b/i.test(tail))
              to = j - 1;
            break;
          }
        }
      }
      // Reference manuals often set a name on its own line, then indent the
      // description and the default underneath. Stop at the next peer.
      const line = lines[i] ?? "";
      if (expand && line.length <= 120 && fold(line) === phrase) {
        const indent = line.search(/\S/);
        for (let j = i + 1; j <= i + 8 && j < total; j++) {
          const row = lines[j] ?? "";
          if (!row.trim()) continue;
          if (row.search(/\S/) <= indent) break;
          if (j > to && /^\s*(?:default|padrão|valor padrão)\s*:/i.test(row)) {
            to = j;
            expanded = true;
          }
        }
      }
      if (expand && heading) {
        // A code example often names a setting and the last paragraph of the section explains its limits.
        const end = (o.headings[next]?.line ?? total + 1) - 2;
        const reach = title ? (title.line === i + 1 ? 100 : 0) : 12;
        if (end > to && end - i <= reach) {
          to = end;
          expanded = true;
        }
      }
      const rows: string[] = [];
      for (let j = Math.max(from, lastLine + 1); j <= to; j++) {
        const raw = lines[j] ?? "";
        const first = o.measure && !o.headings.length && proseLine(raw);
        if (first) {
          const start = j;
          let paragraph = first.text;
          while (j < to && j - start + 1 < MAX_PROSE_LINES && (lines[j]?.trim().length ?? 0) >= 40) {
            const next = proseLine(lines[j + 1] ?? "");
            if (!next || next.indent !== first.indent) break;
            paragraph += ` ${next.text}`;
            j++;
          }
          if (start !== j) {
            rows.push(`${start + 1}-${j + 1}: ${paragraph}`);
            continue;
          }
        }
        const at = matches.get(j) ?? -1;
        const shownLine = at < 0 ? cutMarked(raw, CONTEXT_LINE_CHARS) : o.measure ? raw : around(raw, at);
        if (shownLine.trim()) rows.push(`${j + 1}: ${shownLine}`);
      }
      if (!rows.length) {
        shown++;
        continue;
      }
      // Repeating the same heading between touching windows would split a quotation.
      const label = heading && heading.line !== i + 1 && (heading !== lastHeading || from > lastLine + 1);
      const block = `${label ? `[under ${heading.line}: ${cutText(heading.title, 80)}]\n` : ""}${rows.join("\n")}`;
      if (used + block.length + 2 > room && shown > 0) break;
      blocks.push(block);
      used += block.length + 2;
      lastLine = to;
      lastHeading = heading;
      shown++;
    }
    return { blocks, shown, used, expanded, lastLine };
  };
  const draft = excerpts(hits.length <= FIND_HITS);
  const { blocks, shown, used, lastLine } =
    !related && draft.expanded && (draft.shown < hits.length || draft.used > room) ? excerpts(false) : draft;
  const more = count - shown;
  const literal = count - related;
  const header =
    `Page: ${o.url}\n${literal} line${literal === 1 ? "" : "s"} of ${total} say "${compactSpaces(o.pick.find ?? "")}"` +
    (related ? " (also showing related measurements)" : "") +
    (o.measure ? MEASUREMENT_NOTE : "");
  let hint = "";
  if (more) {
    hint = ` (the first ${shown} below; ${more} more: narrow the words or read with \`lines\``;
    // Keep references inside the header so the judge cannot treat line numbers as quoted text.
    const space = o.budget - header.length - hint.length - used - 4;
    let refs = "";
    for (const i of hits.slice(shown, shown + FIND_REFERENCES)) {
      const ref = `${refs ? ", " : "; next at "}${i + 1}`;
      if (refs.length + ref.length > space) break;
      refs += ref;
    }
    hint += `${refs})`;
    // A common term can have pages of introductory mentions before its limit.
    // Spend only spare space after the original windows and their navigation.
    const note = " (also showing later matches with numbers)";
    let spare = Math.min(room - used, o.budget - header.length - hint.length - note.length - used - 1);
    let last = lastLine;
    for (const i of hits.slice(shown)) {
      if (spare < 32) break;
      if (i <= last) continue;
      const from = Math.max(i - 1, last + 1);
      const rows = lines.slice(from, i + 3);
      if (rows.some((s) => s.length > CONTEXT_LINE_CHARS)) continue;
      if (!/(?<![\w.,])\d+(?:[.,]\d+)? +\p{L}{2}/u.test(`${lines[i]} ${lines[i + 1] ?? ""}`)) continue;
      const block = rows.flatMap((s, j) => (s.trim() ? [`${from + j + 1}: ${s}`] : [])).join("\n");
      if (block.length + 2 > spare) continue;
      blocks.push(block);
      spare -= block.length + 2;
      last = i + 2;
    }
    if (last > lastLine) hint += note;
  }
  return {
    complete: !more && used <= room,
    found: true,
    text: `${header}${hint}:\n\n${blocks.join("\n\n")}`,
  };
}
