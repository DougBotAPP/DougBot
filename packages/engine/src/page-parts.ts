import type { HtmlHeading } from "@dougbot/adapters";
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
/** What a `find` that matched nothing gives instead: the lines with the most of its words. */
const CLOSE_CHARS = 1500;
const CLOSE_LINES = 5;
/** A matched line longer than this shows the part around its match. */
const HIT_LINE_CHARS = 400;
const CONTEXT_LINE_CHARS = 200;

const pageLines = (text: string) => text.split("\n");

/** Whether a pick asks for anything. */
export const picksPart = (pick: PagePick) => Boolean(pick.section?.trim() || pick.find?.trim() || pick.lines?.trim());

const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();

/** A heading as a reader sees it: no anchors (`¶`, `§`, `#`) or link marks around it. */
const cleanTitle = (s: string) =>
  s
    .replace(/\s*\((?:#|https?:)[^)]*\)\s*/g, " ")
    .replace(/[¶§#]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Markdown's own headings (`# …`), outside fenced code: only a fence as long as the one that opened it closes it. */
export function markdownHeadings(lines: string[]): PageHeading[] {
  const out: PageHeading[] = [];
  let open = "";
  lines.forEach((line, i) => {
    const [, fence = "", rest = ""] = /^\s*(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
    if (open) {
      if (fence.startsWith(open) && !rest.trim()) open = "";
      return;
    }
    if (fence && !(fence.startsWith("`") && rest.includes("`"))) {
      open = fence;
      return;
    }
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    const title = m ? cleanTitle(m[2] ?? "") : "";
    if (m && title) out.push({ line: i + 1, level: m[1]?.length ?? 1, title });
  });
  return out;
}

/**
 * The headings of a page: those the HTML reader placed (`htmlToText`), when the text still says them on their line
 * (what the page hid for agents is cut out of it), else its Markdown's.
 */
export function pageHeadings(text: string, tags: PageHeading[] = []): PageHeading[] {
  const lines = pageLines(text);
  const placed = tags
    .filter((h) => lines[h.line - 1] === h.title)
    .map((h) => ({ ...h, title: cleanTitle(h.title) }))
    .filter((h) => h.title);
  return placed.length > 0 ? placed : markdownHeadings(lines);
}

/**
 * The map's lines within `max` characters: the deepest level that fits whole, else the top levels' first ones and how
 * many more there are.
 */
export function mapLines(headings: PageHeading[], max = MAP_CHARS): string[] {
  if (headings.length === 0) return [];
  const top = headings.reduce((min, h) => Math.min(min, h.level), 6);
  const line = (h: PageHeading) => `${h.line}: ${"  ".repeat(h.level - top)}${cutText(h.title, 120)}`;
  const size = (ls: string[]) => ls.reduce((n, l) => n + l.length + 1, -1);
  for (let depth = 6; depth >= top; depth--) {
    const ls = headings.filter((h) => h.level <= depth).map(line);
    if (size(ls) <= max) return ls;
  }
  const firsts = headings.filter((h) => h.level === top);
  const more = (shown: number) =>
    `… and ${firsts.length - shown} more headings: ask with \`find\` for the words you want.`;
  const shown: string[] = [];
  let left = max - more(0).length;
  for (const h of firsts) {
    const l = line(h);
    left -= l.length + 1;
    if (left < 0) break;
    shown.push(l);
  }
  return more(0).length > max ? [] : [...shown, more(shown.length)];
}

/** A page past `budget` characters: its start and its map, within `budget`. A page that fits is given whole. */
export function longPageText(o: {
  url: string;
  text: string;
  headings: PageHeading[];
  budget: number;
  extra?: string;
}): string {
  const extra = o.extra ?? "";
  const whole = `Page: ${o.url}\n${o.text.trim() || "(the page is empty)"}${extra}`;
  if (whole.length <= o.budget) return whole;
  const lines = pageLines(o.text);
  const head = (k: number) =>
    `Page: ${o.url}\nThis page is long: ${lines.length} lines, ${o.text.length} characters. Shown: lines 1-${k}. Read more with web_fetch on the same url and one of: \`section\` (a heading), \`find\` (words to look for, alternatives separated by commas) or \`lines\` ("120-180").\n\n`;
  const title = "\n\nMap of the page (line: heading):\n";
  const free = o.budget - head(lines.length).length - extra.length;
  const map = mapLines(o.headings, Math.min(MAP_CHARS, Math.floor(free / 2) - title.length));
  const mapBlock = map.length > 0 ? title + map.join("\n") : "";
  const room = Math.max(0, free - mapBlock.length);
  // One line longer than the room (a minified page): its start.
  const k = Math.max(1, fitting(lines, 0, lines.length, room));
  return cutText(head(k) + cutText(lines.slice(0, k).join("\n"), room) + mapBlock + extra, o.budget);
}

/** How many lines from `from` on, and before `end`, fit whole in `room`. */
function fitting(lines: string[], from: number, end: number, room: number): number {
  let i = from;
  for (let used = -1; i < end; i++) {
    used += (lines[i] ?? "").length + 1;
    if (used > room) break;
  }
  return i - from;
}

const LINE_SINGLE = /^L?(\d+)$/i;
const LINE_SEP = /^L?(\d+)\s*(?:[-–—:]|to|até|a)\s*L?(\d+)?$/i;
const LINE_PAIR = /^L?(\d+)(?:\s+L?|L)(\d+)$/i;

/** "120-180", "120–180", "120" or "120-": the lines asked, inside the page. */
function lineRange(asked: string, total: number): { from: number; to: number } | null {
  const s = asked.trim();
  if (!s) return null;
  const m = LINE_SINGLE.exec(s) ?? LINE_SEP.exec(s) ?? LINE_PAIR.exec(s);
  if (!m) return null;
  const from = Math.max(1, Number(m[1]));
  const to = Math.min(total, m[2] ? Number(m[2]) : total);
  if (from > total || to < from) return null;
  return { from, to };
}

interface PartRequest {
  url: string;
  text: string;
  headings: PageHeading[];
  pick: PagePick;
  budget: number;
}

/** Lines `from`..`to` within the budget, and where a cut one goes on. */
function linesText(o: PartRequest, lines: string[], from: number, to: number, section?: string): string {
  const what = section ? `Section "${section}", lines` : "Lines";
  const head = (last: number) => `Page: ${o.url}\n${what} ${from}-${last} of ${lines.length}:\n`;
  const tail = (last: number) =>
    last < to ? `\n\n[Cut at line ${last} of ${to}: continue with lines "${last + 1}-${to}".]` : "";
  const room = Math.max(0, o.budget - head(to).length - tail(to - 1).length);
  const last = from - 1 + Math.max(1, fitting(lines, from - 1, to, room));
  return head(last) + cutText(lines.slice(from - 1, last).join("\n"), room) + tail(last);
}

/** A matched line around its match (at `index` of the folded line), when it is too long to give whole. */
function around(line: string, index: number): string {
  if (line.length <= HIT_LINE_CHARS) return line;
  // Folding drops indentation and repeated spaces: the match's word tells where it is in the line itself.
  let at = 0;
  let found = 0;
  for (const word of line.matchAll(/\S+/g)) {
    found = word.index + Math.max(0, index - at);
    at += fold(word[0]).length + 1;
    if (index < at) break;
  }
  const start = Math.max(0, found - HIT_LINE_CHARS / 2);
  const part = cutText(line.slice(start).replace(/^[\uDC00-\uDFFF]/, ""), HIT_LINE_CHARS);
  return `${start > 0 ? "…" : ""}${part}${start + part.length < line.length ? "…" : ""}`;
}

/** The lines that say some words, by index, with where in the folded line. */
type Hits = Map<number, number>;

/** The lines that say a phrase. One the page wraps is at the line it starts on; a blank line is never crossed. */
function saying(folded: string[], text: string, phrase: string): Hits {
  const hits: Hits = new Map();
  let line = 0;
  let start = 0;
  const next = () => {
    start += (folded[line++] ?? "").length + 1;
  };
  for (let at = phrase ? text.indexOf(phrase) : -1; at >= 0; at = text.indexOf(phrase, start)) {
    while (at >= start + (folded[line] ?? "").length) next();
    hits.set(line, at - start);
    next();
  }
  return hits;
}

/** The lines with every word of a phrase, in any order. */
function sayingAll(folded: string[], phrase: string): Hits {
  const words = phrase.split(" ").filter((w) => w.length > 1);
  const hits: Hits = new Map();
  if (words.length < 2) return hits;
  folded.forEach((line, i) => {
    if (words.every((w) => line.includes(w))) hits.set(i, line.indexOf(words[0] ?? ""));
  });
  return hits;
}

/** What separates one alternative of a search from the next: "price, cost", "price | cost", "price or cost". */
const OR = /(?:[;|\n]|,(?!\d)|(?<=\s)(?:or|ou)(?=\s))/i;

const isAsciiWord = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;

/** Equivalent to `p.replace(/^\W*["“'«]|["”'»]\W*$/gu, "")` in linear time. */
function stripOuterQuotes(raw: string): string {
  let start = 0;
  let lastOpen = -1;
  while (start < raw.length && !isAsciiWord(raw.charCodeAt(start))) {
    const ch = raw[start];
    if (ch === '"' || ch === "“" || ch === "'" || ch === "«") lastOpen = start;
    start++;
  }
  const afterLead = lastOpen >= 0 ? raw.slice(lastOpen + 1) : raw;
  let end = afterLead.length;
  let firstClose = -1;
  while (end > 0 && !isAsciiWord(afterLead.charCodeAt(end - 1))) {
    end--;
    const ch = afterLead[end];
    if (ch === '"' || ch === "”" || ch === "'" || ch === "»") firstClose = end;
  }
  return firstClose >= 0 ? afterLead.slice(0, firstClose) : afterLead;
}

/**
 * What a `find` matches: its words as written, else each of its alternatives, a phrase or its words on one line in any
 * order. `said` is what the lines say, for the header, with how many lines each alternative has.
 */
function findLines(folded: string[], find: string): { hits: Hits; said: string } {
  const text = folded.join(" ");
  const match = (phrase: string) => {
    const exact = saying(folded, text, phrase);
    return exact.size > 0 ? exact : sayingAll(folded, phrase);
  };
  const parts = [...new Set(find.split(OR).map((p) => fold(stripOuterQuotes(p.trim()))))].filter((p) => p.length > 1);
  const whole = saying(folded, text, fold(find));
  if (whole.size > 0 || parts.length === 0) return { hits: whole, said: `"${find.trim()}"` };
  const each = parts.map((phrase) => ({ phrase, hits: match(phrase) }));
  const all: Hits = new Map();
  for (const { hits } of each) for (const [line, at] of hits) if (!all.has(line)) all.set(line, at);
  return {
    hits: new Map([...all].sort(([a], [b]) => a - b)),
    said: parts.length > 1 ? each.map((e) => `"${e.phrase}" (${e.hits.size})`).join(" or ") : `"${find.trim()}"`,
  };
}

/** The lines nearest to a search nothing matches: those with the most of its words, a rare one counting more. */
function closeLines(folded: string[], find: string): Hits {
  // Without its ending a word finds its other forms too ("plans", "planning"; "anual", "anuais").
  const stems = new Set(
    (fold(find).match(/[\p{L}\p{N}]{3,}/gu) ?? []).map((w) =>
      /\d/.test(w) || w.length < 4 ? w : w.slice(0, w.length > 5 ? -2 : -1),
    ),
  );
  const scores = new Map<number, number>();
  const at: Hits = new Map();
  for (const stem of stems) {
    const lines = folded.flatMap((line, i) => (line.includes(stem) ? [i] : []));
    const worth = Math.log(1 + folded.length / (lines.length + 1));
    for (const i of lines) {
      scores.set(i, (scores.get(i) ?? 0) + worth);
      if (!at.has(i)) at.set(i, (folded[i] ?? "").indexOf(stem));
    }
  }
  const best = [...scores].sort(([a, x], [b, y]) => y - x || a - b);
  const kept = best.filter(([, score]) => score >= (best[0]?.[1] ?? 0) * 0.6).slice(0, CLOSE_LINES);
  return new Map(kept.map(([i]): [number, number] => [i, at.get(i) ?? 0]).sort(([a], [b]) => a - b));
}

/** Each matched line with the lines around it and the heading it is under, within `room`. Windows never repeat a line. */
function excerpts(o: PartRequest, lines: string[], hits: Hits, room: number, before = 3, after = 4) {
  const blocks: string[] = [];
  let used = 0;
  let shown = 0;
  let last = -1;
  let under: PageHeading | undefined;
  for (const i of hits.keys()) {
    if (shown >= FIND_HITS) break;
    const from = Math.max(0, i - before);
    const to = Math.min(lines.length - 1, i + after);
    const rows: string[] = [];
    for (let j = Math.max(from, last + 1); j <= to; j++) {
      const raw = lines[j] ?? "";
      const at = hits.get(j);
      const row = at === undefined ? cutMarked(raw, CONTEXT_LINE_CHARS) : around(raw, at);
      if (row.trim()) rows.push(`${j + 1}: ${row}`);
    }
    const heading = o.headings.filter((h) => h.line <= i + 1).at(-1);
    const label = heading && heading.line !== i + 1 && (heading !== under || from > last + 1);
    const block = `${label ? `[under ${heading.line}: ${cutText(heading.title, 80)}]\n` : ""}${rows.join("\n")}`;
    if (used + block.length + 2 > room && shown > 0) break;
    if (rows.length > 0) {
      blocks.push(block);
      used += block.length + 2;
    }
    last = Math.max(last, to);
    under = heading;
    shown++;
  }
  return { text: blocks.join("\n\n"), shown };
}

/**
 * The part of a page an agent asked for, within `budget`: a section by its heading, the lines with some words, or a
 * range of lines. What isn't there says what is (the closest headings or lines, or none).
 */
export function pagePart(o: PartRequest): { text: string; found: boolean } {
  const part = readPart(o);
  // The address and the words asked for are in the answer too: they count.
  return { ...part, text: cutText(part.text, Math.max(0, o.budget)) };
}

function readPart(o: PartRequest): { text: string; found: boolean } {
  const lines = pageLines(o.text);
  const total = lines.length;
  if (o.pick.lines?.trim()) {
    const range = lineRange(o.pick.lines, total);
    if (!range) return { found: false, text: `Page: ${o.url}\nNo lines "${o.pick.lines}": it has lines 1-${total}.` };
    return { found: true, text: linesText(o, lines, range.from, range.to) };
  }

  if (o.pick.section?.trim()) {
    const want = fold(cleanTitle(o.pick.section));
    const titled = (is: (title: string) => boolean) => (want ? o.headings.find((h) => is(fold(h.title))) : undefined);
    const within = titled((t) => t === want) ?? titled((t) => t.startsWith(want)) ?? titled((t) => t.includes(want));
    if (!within) {
      const words = want.split(" ").filter((w) => w.length > 2);
      const close = o.headings.filter((h) => words.some((w) => fold(h.title).includes(w))).slice(0, 15);
      const listed = close.length > 0 ? close : o.headings.slice(0, 15);
      return {
        found: false,
        text: `Page: ${o.url}\nNo heading "${o.pick.section}" on this page. ${listed.length > 0 ? `Its headings closest to it:\n${listed.map((h) => `${h.line}: ${h.title}`).join("\n")}` : "It has no headings: use `find` or `lines`."}`,
      };
    }
    const next = o.headings.find((h) => h.line > within.line && h.level <= within.level);
    return { found: true, text: linesText(o, lines, within.line, next ? next.line - 1 : total, within.title) };
  }

  const find = o.pick.find ?? "";
  const folded = lines.map(fold);
  const { hits, said } = findLines(folded, find);
  if (hits.size === 0) {
    const close = closeLines(folded, find);
    const none = `Page: ${o.url}\nNothing on this page says ${said} (${total} lines).`;
    return {
      found: false,
      text:
        close.size > 0
          ? `${none} Its lines with the most of those words:\n\n${excerpts(o, lines, close, CLOSE_CHARS, 1, 2).text}`
          : `${none} Try other words, fewer of them, or read its map.`,
    };
  }
  const { text, shown } = excerpts(o, lines, hits, Math.min(FIND_CHARS, o.budget - 300));
  const more = hits.size - shown;
  return {
    found: true,
    text: `Page: ${o.url}\n${hits.size} line${hits.size === 1 ? "" : "s"} of ${total} say ${said}${more > 0 ? ` (the first ${shown} below; ${more} more: narrow the words or read with \`lines\`)` : ""}:\n\n${text}`,
  };
}
