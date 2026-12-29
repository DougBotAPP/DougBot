import { closeAt, escapeText, openingAt, pairMarks } from "./inline";
import { canonicalRuns, clipRuns, marksOf } from "./runs";
import { RICH_MAX_LEVEL } from "./schema";
import type { RichDoc, RichParagraph, RichRun } from "./types";

export { isRichColor, isRichHref } from "./runs";

/**
 * Rich text as plain data (ADR 0196 §2): its canonical form, plain text, and the light Markdown agents and people
 * type ("- " bullets, "1. " lists, **bold**, *italic*, ~~strike~~, [links](https://…)).
 */

type Marks = Omit<RichRun, "text">;

const TYPED_HREF = /^(?:https:\/\/|mailto:)[^\s<>"'`]+$/i;

/** A run's marks, checked (its text left out). */
export function runMarks(run: Partial<RichRun>): Omit<RichRun, "text"> {
  return marksOf(run, false);
}

/** A paragraph's attributes, checked: align and list from their words, level an integer 0..4. */
export function paragraphAttrs(input: {
  align?: unknown;
  level?: unknown;
  list?: unknown;
}): Omit<RichParagraph, "runs"> {
  const out: Omit<RichParagraph, "runs"> = {};
  if (input.align === "left" || input.align === "center" || input.align === "right") out.align = input.align;
  const level =
    typeof input.level === "number" ? input.level : typeof input.level === "string" ? Number(input.level) : 0;
  if (Number.isFinite(level) && level >= 1) out.level = Math.min(RICH_MAX_LEVEL, Math.floor(level));
  if (input.list === "bullet" || input.list === "ordered") out.list = input.list;
  return out;
}

/**
 * The canonical form every reader returns and every writer stores: attributes checked, marks checked, empty runs
 * dropped, line breaks never marked (a marked run is split around them, as ProseMirror's hard breaks carry no marks
 * in the stored text), and neighbors with the same marks merged.
 */
export function normalizeRich(rich: readonly RichParagraph[]): RichDoc {
  const out: RichDoc = [];
  for (const paragraph of rich) {
    if (!paragraph || typeof paragraph !== "object") continue;
    const runs = canonicalRuns(paragraph.runs, false);
    out.push({ ...paragraphAttrs(paragraph), runs });
  }
  return out;
}

/** The words, paragraphs joined by "\n" (a line break inside a paragraph is a "\n" too). */
export function richText(rich: readonly RichParagraph[]): string {
  return rich.map((p) => p.runs.map((r) => r.text).join("")).join("\n");
}

/** How many characters the text holds (what `LIVE_LIMITS` counts). */
export function richLength(rich: readonly RichParagraph[]): number {
  let n = Math.max(0, rich.length - 1);
  for (const p of rich) for (const r of p.runs) n += r.text.length;
  return n;
}

/** The first `max` characters of the text, structure and marks kept (previews, limits). */
export function clipRich(rich: readonly RichParagraph[], max: number): RichDoc {
  const out: RichDoc = [];
  let left = Math.max(0, max);
  for (const p of rich) {
    // A separator exactly fills the budget when the next paragraph is empty in the preview.
    if (left < 0) break;
    const runs = clipRuns(p.runs, left);
    out.push({ ...p, runs });
    for (const run of runs) left -= run.text.length;
    left--;
  }
  return out;
}

/** Plain text as rich text: one paragraph per line, no marks, nothing read as Markdown. */
export function plainRich(text: string): RichDoc {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  return normalizeRich(lines.map((line) => ({ runs: [{ text: line }] })));
}

const BULLET = /^([-*+•])[ \t]+/;
const ORDERED = /^(\d{1,9})[.)][ \t]+/;
const HEADING = /^(#{1,6})[ \t]+/;

/**
 * Light Markdown to rich text: one paragraph per non-blank line; "- ", "* ", "+ " or "• " starts a bullet, "1. " an
 * ordered item, "# " a bold line; two spaces or a tab of indent is one level; **bold** (or __bold__), *italic* (or
 * _italic_), ~~strike~~ and [label](https://…) links (https and mailto only); a backslash keeps the next mark as is.
 */
export function richFromText(text: string): RichDoc {
  const out: RichParagraph[] = [];
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (!line.trim()) continue;
    const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
    let rest = line.slice(indent.length).trimEnd();
    const paragraph: RichParagraph = { runs: [] };
    const level = levelOf(indent);
    if (level) paragraph.level = level;
    let base: Marks = {};
    const bullet = BULLET.exec(rest);
    const ordered = bullet ? null : ORDERED.exec(rest);
    const heading = bullet || ordered ? null : HEADING.exec(rest);
    if (bullet) {
      paragraph.list = "bullet";
      rest = rest.slice(bullet[0].length);
    } else if (ordered) {
      paragraph.list = "ordered";
      rest = rest.slice(ordered[0].length);
    } else if (heading) {
      base = { bold: true };
      rest = rest.slice(heading[0].length);
    }
    parseInline(rest, base, paragraph.runs);
    out.push(paragraph);
  }
  return normalizeRich(out);
}

function levelOf(indent: string): number {
  let level = 0;
  let spaces = 0;
  for (const ch of indent) {
    if (ch === "\t") {
      level++;
      spaces = 0;
    } else if (++spaces === 2) {
      level++;
      spaces = 0;
    }
  }
  return Math.min(RICH_MAX_LEVEL, level);
}

const ESCAPABLE = "\\*_~[]()#`";

/** Where the delimiter `delim` that opens at `from` closes (with something between), or -1. */
function closing(src: string, from: number, delim: string): number {
  for (let j = from + delim.length + 1; j <= src.length - delim.length; j++) {
    if (src[j - 1] === "\\") continue;
    if (delim === "*" && src.startsWith("**", j)) {
      // A "**…**" inside an italic: step over it (or over a stray "**").
      const inner = closing(src, j, "**");
      j = inner > 0 ? inner + 1 : j + 1;
      continue;
    }
    const end = closeAt(src, j, delim);
    if (end >= 0) return end;
  }
  return -1;
}

function parseInline(src: string, marks: Marks, out: RichRun[]): void {
  if (!/[\\*_~[]/.test(src)) {
    if (src) out.push({ text: src, ...marks });
    return;
  }
  let labels: Map<number, number> | undefined;
  let missed: Set<string> | undefined;
  let buffer = "";
  const flush = () => {
    if (buffer) out.push({ text: buffer, ...marks });
    buffer = "";
  };
  let i = 0;
  while (i < src.length) {
    const ch = src[i] ?? "";
    const next = src[i + 1];
    if (ch === "\\" && next !== undefined && ESCAPABLE.includes(next)) {
      buffer += next;
      i += 2;
      continue;
    }
    const pair = openingAt(src, i);
    if (pair && !missed?.has(pair)) {
      const end = closing(src, i, pair);
      if (end > i + pair.length) {
        flush();
        parseInline(src.slice(i + pair.length, end), pairMarks(pair, marks), out);
        i = end + pair.length;
        continue;
      }
      // Every later search for this delimiter starts in the suffix just ruled out.
      // An italic search can jump over a bold span, so its skipped positions are still candidates.
      if (pair !== "*" || !src.includes("**", i)) {
        missed ??= new Set();
        missed.add(pair);
      }
    }
    if (ch === "[") {
      labels ??= linkEnds(src);
      const link = linkAt(src, i, labels);
      if (link) {
        flush();
        parseInline(link.label, { ...marks, link: link.href }, out);
        i = link.end;
        continue;
      }
    }
    buffer += ch;
    i++;
  }
  flush();
}

/** Pair nested brackets once per inline fragment, including labels inside unclosed brackets. */
function linkEnds(src: string): Map<number, number> {
  const ends = new Map<number, number>();
  if (!src.includes("](")) return ends;
  const stack: number[] = [];
  for (let i = 0; i < src.length; i++) {
    if (src[i] === "\\") i++;
    else if (src[i] === "[") stack.push(i);
    else if (src[i] === "]") {
      const start = stack.pop();
      if (start !== undefined && src[i + 1] === "(") ends.set(start, i);
    }
  }
  return ends;
}

function linkAt(src: string, at: number, labels: Map<number, number>) {
  const j = labels.get(at);
  if (j === undefined || j === at + 1) return null;
  const close = src.indexOf(")", j + 2);
  if (close < 0) return null;
  const href = src.slice(j + 2, close).trim();
  return TYPED_HREF.test(href) ? { label: src.slice(at + 1, j), href, end: close + 1 } : null;
}

/**
 * Rich text as the light Markdown `richFromText` reads (how agents read slides and canvases): bullets, numbered
 * items, indent, bold, italic, strike and links; underline and color have no Markdown and come out as plain text.
 */
export function richToMarkdown(rich: readonly RichParagraph[]): string {
  const lines: string[] = [];
  const counters: number[] = [];
  for (const p of rich) {
    const level = p.level ?? 0;
    counters.length = Math.min(counters.length, level + 1);
    let marker = "";
    if (p.list === "ordered") {
      counters[level] = (counters[level] ?? 0) + 1;
      marker = `${counters[level]}. `;
    } else {
      counters[level] = 0;
      if (p.list === "bullet") marker = "- ";
    }
    lines.push(`${"  ".repeat(level)}${marker}${p.runs.map(runMarkdown).join("")}`);
  }
  return lines.join("\n");
}

function runMarkdown(run: RichRun): string {
  const text = run.text;
  if (!text.trim()) return text;
  // Marks go around the words, never around the spaces next to them (Markdown wouldn't read them).
  // Sliced by trim, not by an end-anchored pattern (which is quadratic on a long run of spaces).
  const lead = text.slice(0, text.length - text.trimStart().length);
  const trail = text.slice(text.trimEnd().length);
  let core = escapeText(text.slice(lead.length, text.length - trail.length), false);
  if (run.strike) core = `~~${core}~~`;
  if (run.italic) core = `*${core}*`;
  if (run.bold) core = `**${core}**`;
  if (run.link) core = `[${core}](${run.link})`;
  return `${lead}${core}${trail}`;
}

/** Equal rich texts (after normalizing both). */
export function sameRich(a: readonly RichParagraph[], b: readonly RichParagraph[]): boolean {
  return JSON.stringify(normalizeRich(a)) === JSON.stringify(normalizeRich(b));
}
