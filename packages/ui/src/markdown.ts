import { EVERYONE_WORDS, mentionPattern } from "@dougbot/i18n/everyone";
import { type AnswerDirective, parseAnswerDirective, withoutStrayDirectives } from "./answer/cards";
import { clipWhole } from "./clip";
import { codeAndBoldParts } from "./code-words-parts";
import { referenceProse } from "./quote";

export { codeAndBoldParts };

/**
 * The parsing half of a small, safe Markdown renderer for chat messages and
 * artifact documents: headings, paragraphs, lists, quotes, rules, GFM tables,
 * fenced code, inline code, bold, italic, ~~strikethrough~~, links and bare
 * URLs, and with `details`, collapsed blocks (`detailsAt`). Each platform renders the blocks with its own elements
 * (the web: `apps/web/src/lib/markdown.tsx`); other raw HTML is never interpreted. Links
 * allow http(s) and mailto (`SAFE_URL`); @mentions follow `MENTION`.
 */
export type MdBlock =
  | { type: "heading"; level: number; text: string }
  | { type: "paragraph"; text: string }
  | { type: "code"; lang: string; text: string }
  /** `start`: an ordered list's first number when it isn't 1 (items split by paragraphs: "2." after a paragraph). */
  | { type: "list"; ordered: boolean; items: string[]; start?: number }
  | { type: "quote"; text: string; lines: string[] }
  | { type: "embed"; target: string }
  | { type: "rule" }
  | { type: "table"; header: string[]; rows: string[][]; align: TableAlign[] }
  /** Collapsed until opened (`detailsAt`): `body` is Markdown of its own. */
  | { type: "details"; summary: string; body: string }
  /** With `answers`: a line `::card[w1]`, `::map[p1,p2]` or `::images[i1]` (docs/adr/doug-0054-rich-answers.md). */
  | { type: "answer"; kind: AnswerDirective["kind"]; refs: string[] };

/** A column's alignment: from the separator (`:---`, `:---:`, `---:`), else right when every cell is a number. */
export type TableAlign = "left" | "center" | "right";

const LIST = /^\s*([-*+]|\d+[.)])\s+(.*)$/;

/**
 * For a reader that goes line by line (the phone's): whether the ordered line at `index` is one lone item numbered 100
 * or more, so a sentence that opens with a number ("144. Tudo pronto."), as `parseMarkdown` keeps it.
 */
export function opensWithBigNumber(lines: readonly string[], index: number): boolean {
  const numberAt = (i: number) => {
    const mark = lines[i]?.match(LIST)?.[1] ?? "";
    return /\d/.test(mark) ? Number.parseInt(mark, 10) : null;
  };
  const first = numberAt(index);
  if (first === null || first < 100) return false;
  // Past the indented lines that go on with an item: another number beside it makes them a list.
  const beside = (step: 1 | -1) => {
    let i = index + step;
    while (/^\s{2,}\S/.test(lines[i] ?? "") && numberAt(i) === null) i += step;
    return numberAt(i) !== null;
  };
  return !beside(1) && !beside(-1);
}
const splitRow = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => c.trim());
const TABLE_RULE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
// "429", "-17,2%", "~6,7%", "R$ 1.200", "$3.5k": numbers as people write them in a table.
const NUMERIC = /^[~≈<>+-]?\s*(R\$|US\$|\$|€)?\s*[+-]?\d[\d.,\s]*(%|k|mil|mi|x)?$/i;

/**
 * A GFM table starting at `lines[i]` (a row with pipes, then the `|---|` rule), or null. Shared by the
 * web and the phone app, so a table is a table anywhere in a message (also right under a sentence).
 */
export function tableAt(
  lines: readonly string[],
  i: number,
): { table: Extract<MdBlock, { type: "table" }>; next: number } | null {
  const line = lines[i] ?? "";
  const rule = lines[i + 1] ?? "";
  if (!line.includes("|") || !TABLE_RULE.test(rule)) return null;
  const header = splitRow(line);
  const marks = splitRow(rule);
  const rows: string[][] = [];
  let j = i + 2;
  while (j < lines.length && (lines[j] as string).includes("|") && (lines[j] as string).trim())
    rows.push(splitRow(lines[j++] as string));
  const align = header.map((_, c): TableAlign => {
    const m = marks[c] ?? "";
    if (m.startsWith(":") && m.endsWith(":")) return "center";
    if (m.endsWith(":")) return "right";
    if (m.startsWith(":")) return "left";
    const cells = rows.map((r) => (r[c] ?? "").replace(/[*_`]/g, "").trim()).filter(Boolean);
    return cells.length > 0 && cells.every((v) => NUMERIC.test(v)) ? "right" : "left";
  });
  return { table: { type: "table", header, rows, align }, next: j };
}

/** `<details>`, an optional `<summary>…</summary>`, then the start of the body, all on the line that opens it. */
export const DETAILS_OPEN = /^\s*<details>\s*(?:<summary>(.*?)<\/summary>)?(.*)$/i;
const SUMMARY = /^\s*<summary>(.*?)<\/summary>(.*)$/i;
/** `</details>` ends the line that closes the block, after the body's last words or on its own. */
export const DETAILS_CLOSE = /<\/details>\s*$/i;
const FENCE = /^\s*```/;

/**
 * A collapsed block starting at `lines[i]`, written as HTML's `<details>` (ADR 0147: agents put what only some want
 * to read there): `<details>`, a `<summary>…</summary>` (on that line or the next), the body in Markdown, and
 * `</details>` ending a line, so the whole block may sit on one line. One inside it, or in a fenced block, doesn't
 * close it; unclosed (still being written), it runs to the end. Null when the line opens none. Shared by the web and
 * the phone app.
 */
export function detailsAt(
  lines: readonly string[],
  i: number,
): { details: Extract<MdBlock, { type: "details" }>; next: number } | null {
  const open = (lines[i] ?? "").match(DETAILS_OPEN);
  if (!open) return null;
  let j = i + 1;
  let summary = open[1];
  let first = open[2] ?? "";
  const own = summary === undefined && !first.trim() ? (lines[j] ?? "").match(SUMMARY) : null;
  if (own) {
    summary = own[1];
    first = own[2] ?? "";
    j++;
  }
  const body: string[] = [];
  const done = (next: number) => ({
    details: { type: "details" as const, summary: (summary ?? "").trim(), body: body.join("\n").trim() },
    next,
  });
  const closeAt = (line: string) => line.match(DETAILS_CLOSE)?.index;
  const end = closeAt(first);
  body.push(first.slice(0, end));
  if (end !== undefined) return done(j);
  let depth = 0;
  let fence = false;
  for (; j < lines.length; j++) {
    const line = lines[j] as string;
    if (FENCE.test(line)) fence = !fence;
    else if (!fence) {
      const opens = DETAILS_OPEN.test(line);
      const close = closeAt(line);
      if (opens && close === undefined) depth++;
      else if (!opens && close !== undefined && depth-- === 0) {
        body.push(line.slice(0, close));
        return done(j + 1);
      }
    }
    body.push(line);
  }
  return done(lines.length);
}

/** A block and the source lines it came from (`[first, end)`), for an editor that keeps untouched blocks as written. */
export type MdRangedBlock = MdBlock & { range: [number, number] };

/**
 * `details`: `<details>` blocks become `details` (`detailsAt`) instead of text; off for editors that keep the source.
 * `answers`: a directive line becomes an `answer` block (an agent's reply, docs/adr/doug-0054-rich-answers.md), and
 * one in its shape that draws nothing is left out.
 */
type ParseOptions = { breaks?: boolean; details?: boolean; answers?: boolean };
const FENCE_OPEN = /^\s*```\s*([\w+#.-]*)[^`]*$/;
const FENCE_CLOSE = /^\s*```\s*$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const QUOTE = /^\s*>/;
const QUOTE_STRIP = /^\s*>\s?/;
const EMBED = /^\s*!\[\[([^[\]\n|]+)(?:\|[^\]\n]*)?\]\]\s*$/;
const INDENT_CONT = /^\s{2,}\S/;
const PARA_BREAK = /^(#{1,6})\s|^\s*```|^\s*>/;
const DIGIT = /\d/;

const isTableStart = (lines: readonly string[], i: number): boolean => {
  const line = lines[i];
  if (!line?.includes("|")) return false;
  const rule = lines[i + 1];
  return Boolean(rule && TABLE_RULE.test(rule));
};

export function parseMarkdown(source: string, options: ParseOptions & { ranges: true }): MdRangedBlock[];
export function parseMarkdown(source: string, options?: ParseOptions & { ranges?: false }): MdBlock[];
export function parseMarkdown(source: string, options: ParseOptions & { ranges?: boolean } = {}): MdBlock[] {
  const join = options.breaks ? "\n" : " ";
  const text = source.includes("\r") ? source.replace(/\r\n?/g, "\n") : source;
  const lines = (options.answers ? withoutStrayDirectives(text) : text).split("\n");
  const out: MdBlock[] = [];
  const wantRanges = options.ranges === true;
  let i = 0;
  let start = 0;
  // Each block is pushed once its lines are read (`i` is past them).
  const push = (b: MdBlock) => {
    out.push(wantRanges ? ({ ...b, range: [start, i] } as MdRangedBlock) : b);
  };
  while (i < lines.length) {
    start = i;
    const line = lines[i] as string;
    // An info string may follow the language ("```ts title=a.ts", "```c#", "```ts:src/a.ts"), never a backtick.
    const fence = line.includes("```") ? line.match(FENCE_OPEN) : null;
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !FENCE_CLOSE.test(lines[i] as string)) body.push(lines[i++] as string);
      i = Math.min(i + 1, lines.length);
      push({ type: "code", lang: fence[1] ?? "", text: body.join("\n") });
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const heading = line.charCodeAt(0) === 35 ? line.match(HEADING) : null;
    if (heading) {
      i++;
      push({ type: "heading", level: (heading[1] as string).length, text: heading[2] ?? "" });
      continue;
    }
    if (RULE.test(line)) {
      i++;
      push({ type: "rule" });
      continue;
    }
    const table = tableAt(lines, i);
    if (table) {
      i = table.next;
      push(table.table);
      continue;
    }
    const details = options.details && line.includes("<") ? detailsAt(lines, i) : null;
    if (details) {
      i = details.next;
      push(details.details);
      continue;
    }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i] as string))
        body.push((lines[i++] as string).replace(QUOTE_STRIP, ""));
      push({ type: "quote", text: body.join(join), lines: body });
      continue;
    }
    const answer = options.answers && line.includes("::") ? parseAnswerDirective(line) : null;
    if (answer) {
      i++;
      push({ type: "answer", kind: answer.kind, refs: answer.refs });
      continue;
    }
    // `![[foto.png]]` alone on its line: an Obsidian embed (an attachment or another note).
    const embed = line.includes("![[") ? line.match(EMBED) : null;
    if (embed) {
      i++;
      push({ type: "embed", target: (embed[1] ?? "").trim() });
      continue;
    }
    const item = line.match(LIST);
    if (item) {
      const ordered = DIGIT.test(item[1] as string);
      const first = ordered ? Number.parseInt(item[1] as string, 10) : 1;
      const items: string[] = [];
      while (i < lines.length) {
        const m = (lines[i] as string).match(LIST);
        if (m && DIGIT.test(m[1] as string) === ordered) {
          items.push(m[2] ?? "");
          i++;
        } else if (items.length && INDENT_CONT.test(lines[i] as string)) {
          items[items.length - 1] += `${join}${(lines[i++] as string).trim()}`;
        } else break;
      }
      // One lone "144. Tudo pronto." is a reply that opens with a number, not the 144th item of a list: kept as the
      // words it is. A short list split by paragraphs keeps its numbers ("2." after a paragraph).
      if (ordered && items.length === 1 && first >= 100) {
        const written = lines.slice(start, i).map((l) => l.trim());
        push({ type: "paragraph", text: written.join(join) });
        continue;
      }
      push({ type: "list", ordered, items, ...(first > 1 ? { start: first } : {}) });
      continue;
    }
    const para: string[] = [];
    while (i < lines.length) {
      const l = lines[i] as string;
      // The first line always joins: no block above took it, so it is prose even when it looks like a block's start
      // ("```foo```", "````", a heading cut by U+2028). Breaking on it would leave `i` where it is, forever.
      if (
        para.length &&
        (!l.trim() ||
          PARA_BREAK.test(l) ||
          LIST.test(l) ||
          isTableStart(lines, i) ||
          (options.details && l.includes("<") && DETAILS_OPEN.test(l)) ||
          (options.answers && l.includes("::") && parseAnswerDirective(l)))
      )
        break;
      para.push(l.trim());
      i++;
    }
    push({ type: "paragraph", text: para.join(join) });
  }
  return out;
}

// Code, bold, italic (not inside words, so `snake_case` and URLs stay as typed), links, bare URLs,
// wiki links, ~~strikethrough~~.
export const INLINE =
  /(`[^`]+`)|(\*\*[^*]+?\*\*|__[^_]+?__)|((?<![\w*])\*[^*\s][^*]*?\*(?![\w*])|(?<![\w_])_[^_\s][^_]*?_(?![\w_]))|(\[[^\]]+\]\([^)\s]+\))|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"])|(\[\[[^[\]\n]+\]\])|(~~[^~\s](?:[^~]*?[^~\s])?~~)/;
export const SAFE_URL = /^(https?:|mailto:)/i;

/** The words for everyone outside the handles' letters (`@全員`, `@все`); the others are handles to `MENTION` already. */
const OTHER_SCRIPT_EVERYONE = EVERYONE_WORDS.filter((w) => !/^[a-z0-9_-]+$/.test(w));
/**
 * Same rule as the backend (`parseMentionHandles`): emails are not mentions. Also the mention of everyone in any
 * script (`@全員`), as the backend reads it (`mentionsEveryone`).
 */
const HANDLE = /[a-zA-Z0-9][a-zA-Z0-9_-]{1,31}/;
export const HANDLE_MENTION = mentionPattern(HANDLE.source, "gu");
export const MENTION = mentionPattern(`${HANDLE.source}|${OTHER_SCRIPT_EVERYONE.join("|")}`, "giu");

/** Lowercase and unique, in the order written. */
export function parseMentionHandles(body: string): string[] {
  if (!body.includes("@")) return [];
  const found = new Set<string>();
  for (const match of referenceProse(body).matchAll(HANDLE_MENTION)) if (match[2]) found.add(match[2].toLowerCase());
  return [...found];
}

/** First agent addressed in the text, with directory order breaking a tie. */
export function firstMentioned<A extends { handle: string }>(text: string, agents: readonly A[]): A | undefined {
  if (!agents.length || !text.includes("@")) return;
  const matches = referenceProse(text).matchAll(MENTION);
  const first = matches.next().value?.[2]?.toLowerCase();
  if (!first) return;
  const direct = agents.find((a) => a.handle.toLowerCase() === first);
  if (direct) return direct;
  let byHandle: Map<string, A> | undefined;
  for (const m of matches) {
    if (!byHandle) {
      byHandle = new Map();
      for (const a of agents) {
        const key = a.handle.toLowerCase();
        if (!byHandle.has(key)) byHandle.set(key, a);
      }
    }
    const agent = byHandle.get(m[2]?.toLowerCase() ?? "");
    if (agent) return agent;
  }
}

export function mentionsHandle(text: string, handle: string): boolean {
  if (!text.includes("@")) return false;
  const wanted = handle.toLowerCase();
  for (const m of referenceProse(text).matchAll(MENTION)) if (m[2]?.toLowerCase() === wanted) return true;
  return false;
}

/** Same title and slug in a chat link, a wiki page and its backlinks. Folders are paths, not part of a slug. */
export const leafTitle = (title: string) => title.split("/").pop()?.trim() || title;
export const foldWiki = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
export const wikiSlug = (title: string) =>
  foldWiki(leafTitle(title))
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80)
    .replace(/-$/, "");

/** `[[Processos/Onboarding|o onboarding]]` → { title: "Processos/Onboarding", label: "o onboarding" }. */
export function parseWikiToken(token: string) {
  const inner = token.slice(2, -2);
  const bar = inner.indexOf("|");
  const title = (bar >= 0 ? inner.slice(0, bar) : inner).trim();
  const label = (bar >= 0 ? inner.slice(bar + 1) : inner).trim() || title;
  return { title, label };
}

/**
 * Whether a `[[link]]` to no page reads as a page's name. A sentence in brackets (ends like one, or runs long) is an
 * agent's styling, so it shows as plain text instead of an offer to create a page of that name.
 */
export const readsAsPageTitle = (title: string) => title.length <= 80 && !/[.!?…:;]$/.test(title.trim());

/** Every `[[link]]` title in a text, in order, without repeats. */
export function wikiLinksIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/(?<!!)\[\[([^[\]\n]+)\]\]/g)) {
    const { title } = parseWikiToken(m[0]);
    if (title) out.add(title);
  }
  return [...out];
}

/** An internal id in a text, after the word naming its kind when one does ("artifact 0193…", "id=0193…"). */
const INTERNAL_ID =
  /(\b(?:artifact|artefato|id)[ _]?(?:id)?\s*[:=]?\s*)?\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;

export interface InternalId {
  at: number;
  /** The id with the word naming its kind, as written. */
  text: string;
  /** Lower case. */
  id: string;
  /** Written as ours, as agents copy it from what they read ("artifact 0193…", "id=0193…"), not a bare one. */
  marked: boolean;
}

/**
 * The internal ids in a text, in order: the apps show what each names in its place (`splitIdRefs`), text with no pill
 * drops the marked ones (`plainInline`). Never one inside an address (`exemplo.com/x/0193…`, `?id=0193…`).
 */
export function internalIds(text: string): InternalId[] {
  if (text.length < 36 || !text.includes("-")) return [];
  const out: InternalId[] = [];
  for (const m of text.matchAll(INTERNAL_ID)) {
    const at = m.index ?? 0;
    if (/[/?&=#%.+@~-]/.test(text[at - 1] ?? "")) continue;
    out.push({ at, text: m[0], id: (m[2] ?? "").toLowerCase(), marked: /artifact|artefato|=/i.test(m[1] ?? "") });
  }
  return out;
}

/**
 * A text without its marked ids, nor the commas and brackets they leave ("(print, artifact 0193…)" → "(print)"). A
 * bare one stays: it may be the person's own (an order's).
 */
function withoutMarkedIds(text: string): string {
  const marked = internalIds(text).filter((m) => m.marked);
  if (marked.length === 0) return text;
  let out = "";
  let last = 0;
  for (const m of marked) {
    out += text.slice(last, m.at);
    last = m.at + m.text.length;
  }
  return `${out}${text.slice(last)}`
    .replace(/\(\s*[,;:]?\s*\)/g, "")
    .replace(/\s*[,;:]\s*(?=\))/g, "")
    .replace(/\(\s*[,;:]\s*/g, "(")
    .replace(/[ \t]+(?=[,.;:!?)])/g, "")
    .replace(/[ \t]{2,}/g, " ");
}

const INLINE_ALL = new RegExp(INLINE.source, "g");

/**
 * A line's words without its inline marks: links and wiki links as their labels, an image as its alt text. Nor an id
 * of ours an agent wrote, which no person reads (`withoutMarkedIds`).
 */
export const plainInline = (text: string): string =>
  withoutMarkedIds(
    text
      .replace(/!(?=\[)/g, "")
      .replace(INLINE_ALL, (tok, code, bold, em, link, _url, wiki, strike) =>
        code
          ? tok.slice(1, -1)
          : bold || strike
            ? plainInline(tok.slice(2, -2))
            : em
              ? plainInline(tok.slice(1, -1))
              : link
                ? plainInline(tok.slice(1, tok.indexOf("](")))
                : wiki
                  ? parseWikiToken(tok).label
                  : tok,
      ),
  );

/**
 * A Markdown text's prose as plain lines, the way a person reads it: each line of its paragraphs, list items
 * and quotes, without their marks. Headings, rules, code, tables and embeds are left out: they frame what it
 * says rather than say it.
 */
export function plainLines(source: string | readonly MdBlock[], limit = Number.POSITIVE_INFINITY): string[] {
  if (limit <= 0) return [];
  // A blank line ends every prose block. Inside a fence, neither the unfinished
  // fence nor its continuation contributes prose. Slice the same normalized sample.
  if (typeof source === "string" && Number.isFinite(limit) && source.length > 256) {
    const sample = source.slice(0, 256).replace(/\r\n?/g, "\n");
    const end = sample.lastIndexOf("\n\n");
    if (end > 0) {
      const prefix = plainLines(sample.slice(0, end), limit);
      if (prefix.length === limit) return prefix;
    }
  }
  const out: string[] = [];
  for (const b of typeof source === "string" ? parseMarkdown(source, { breaks: true }) : source) {
    const lines = b.type === "paragraph" ? [b.text] : b.type === "list" ? b.items : b.type === "quote" ? b.lines : [];
    for (const text of lines) {
      for (const line of text.includes("\n") ? text.split("\n") : [text]) {
        const words = looseMarks(plainInline(line)).replace(/\s+/g, " ").trim();
        if (words) out.push(words);
        if (out.length >= limit) return out;
      }
    }
  }
  return out;
}

/** A table row that lost its table (a cut text): its cells, without the separator's. */
const rowCells = (line: string) => splitRow(line).filter((cell) => cell && !/^:?-+:?$/.test(cell));

/**
 * Marks left unpaired where a text was cut, and the tags of a collapsed block. `**` between spaces is a word ("2 ** 3").
 */
const looseMarks = (text: string) =>
  text.replace(/(?<=\S)(?:\*\*|~~)|(?:\*\*|~~)(?=\S)|`|<\/?(?:details|summary)>/gi, "");

const plainProse = (text: string) =>
  looseMarks(
    plainInline(
      text
        .split("\n")
        .map((line) => (/^\s*\|/.test(line) ? rowCells(line).join(" · ") : line))
        .join("\n"),
    ),
  );

/**
 * A Markdown text on one line, as whatever shows it outside the message reads it: previews, quotes, the inbox, push,
 * search. Every word stays, those of code blocks and tables too (it may be what was searched for), and no mark does.
 * `shown`: the most that will show, so a list of previews on the server's hot path never parses whole 40,000-character
 * bodies (marks and addresses take room, hence the margin).
 */
export function plainLine(source: string, shown = Number.POSITIVE_INFINITY): string {
  return parseMarkdown(source.slice(0, shown * 8), { breaks: true })
    .flatMap((b) => {
      if (b.type === "code") return [b.text];
      if (b.type === "paragraph" || b.type === "heading") return [plainProse(b.text)];
      if (b.type === "list") return b.items.map((item) => plainProse(item.replace(/^\[[ xX]\]\s+/, "")));
      if (b.type === "quote") return b.lines.map(plainProse);
      if (b.type === "table") return [...b.header, ...b.rows.flat()].map(plainProse);
      return b.type === "embed" ? [b.target] : [];
    })
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

export const REPLY_EXCERPT_LENGTH = 200;

// A conservative subset with no open inline marks. Each alternative consumes
// a complete word, bold span or link. Other syntax needs the ordinary parser.
const CLOSED_PROSE = /^(?:[\p{L}\p{M} .,?\n]+|\*\*[^*\r\n]+\*\*|\[[^\]\r\n]+\]\([^)\s]+\))*/u;

/** Clip rendered words. A blank line ends a paragraph, and within fenced code
 * it only adds whitespace. A later marked id can change even earlier punctuation. */
export function plainExcerpt(source: string, max = REPLY_EXCERPT_LENGTH): string {
  if (!source || max <= 0) return "";
  const sample = source.slice(0, max * 8);
  const hyphen = source.includes("-");
  if (
    !/^\s*(?:\d|[-+])/.test(sample) &&
    !/[\r\n#|>*_~`[<]/.test(sample) &&
    (!hyphen || (!/[*_~`[]/.test(source) && !/[a-f0-9]{4}-/i.test(source)))
  ) {
    // Ordinary single spaces already have the format used by plainLine.
    const words = (/\s\s|[^\S ]/.test(sample) ? sample.replace(/\s+/g, " ") : sample).trim();
    if (source.length === sample.length || words.length > max) return clipWhole(words, max);
  } else if (source.length > sample.length) {
    const split = sample.lastIndexOf("\n\n");
    const complete =
      split >= 0
        ? sample.slice(0, split)
        : !hyphen && !source.includes("|")
          ? CLOSED_PROSE.exec(sample.slice(0, max * 4))?.[0]
          : "";
    if (complete && complete.length > max) {
      const prefix = plainLine(complete);
      if (prefix.length > max) return clipWhole(prefix, max);
    }
  }
  return clipWhole(plainLine(source), max);
}

const WIDE_BLOCK_CACHE = new Map<string, boolean>();
const WIDE_BLOCK_MAX = 512;

/** A text with a code block or a table: it needs the conversation's whole width, never a bubble's. */
export function hasWideBlock(source: string): boolean {
  if (!source.includes("```") && !source.includes("|")) return false;
  const cached = WIDE_BLOCK_CACHE.get(source);
  if (cached !== undefined) return cached;
  const result = parseMarkdown(source).some((b) => b.type === "code" || b.type === "table");
  if (WIDE_BLOCK_CACHE.size >= WIDE_BLOCK_MAX) {
    const oldest = WIDE_BLOCK_CACHE.keys().next().value;
    if (oldest !== undefined) WIDE_BLOCK_CACHE.delete(oldest);
  }
  WIDE_BLOCK_CACHE.set(source, result);
  return result;
}

/** Heading anchor ids for the outline: "Como pedimos acesso" → "como-pedimos-acesso". */
export const headingId = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
