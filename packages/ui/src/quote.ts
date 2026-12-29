import type { TextEdit } from "./format";

/**
 * Passages quoted inside a message (docs/adr/doug-0232-quote-a-passage.md): plain Markdown quotes in the body, so the
 * reader and the agent tell them from new words with no field of their own. Pure functions over a draft's text, the
 * same on the web, on the phone and on the server.
 */

/** A quote's place in a text: its lines from the first `>` to the end of the last one, and what they say. */
export interface QuoteRange {
  start: number;
  end: number;
  text: string;
}

const QUOTE_LINE = /^\s*>\s?/;
// The parser's own rule (`parseMarkdown`).
const FENCE_OPEN = /^\s*```[^`]*$/;
const FENCE_CLOSE = /^\s*```\s*$/;

interface Block {
  start: number;
  end: number;
  kind: "quote" | "code";
  /** A code block nobody closed runs to the end of the text. */
  open?: boolean;
}

/** The quotes and the fenced code of a text, in order. A `>` inside code is code. */
function blocksOf(value: string): Block[] {
  const out: Block[] = [];
  let code: Block | null = null;
  let quote: Block | null = null;
  let at = 0;
  for (const line of value.split("\n")) {
    const end = at + line.length;
    if (code) {
      code.end = end;
      if (FENCE_CLOSE.test(line)) {
        code.open = false;
        code = null;
      }
    } else if (QUOTE_LINE.test(line)) {
      if (quote) quote.end = end;
      else {
        quote = { start: at, end, kind: "quote" };
        out.push(quote);
      }
    } else {
      quote = null;
      if (FENCE_OPEN.test(line)) {
        code = { start: at, end, kind: "code", open: true };
        out.push(code);
      }
    }
    at = end + 1;
  }
  return out;
}

/** The text as a Markdown quote, a `>` on every line (an empty one too, or the quote would end there). */
export function quoteBlock(text: string): string {
  const value = text.trimEnd().replace(/\r\n?|\u2028|\u2029/g, "\n");
  if (!value) return "";
  // Skip leading blank lines, preserving indentation on the first nonblank line.
  const start = value.lastIndexOf("\n", value.search(/\S/)) + 1;
  return value
    .slice(start)
    .split("\n")
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");
}

/** The quotes of a text, in order. */
export function quotesIn(value: string): QuoteRange[] {
  if (!value.includes(">")) return [];
  return blocksOf(value)
    .filter((b) => b.kind === "quote")
    .map(({ start, end }) => ({
      start,
      end,
      text: value
        .slice(start, end)
        .split("\n")
        .map((line) => line.replace(QUOTE_LINE, ""))
        .join("\n")
        .trim(),
    }));
}

/**
 * Puts passages in a draft as quotes where the caret is, each a quote of its own, and leaves the caret on an empty
 * line under them for the comment. Nothing typed is replaced or lost: what was before stays above and what was after
 * stays below. In the middle of a quote or of code the passages go right after it, whole.
 */
export function insertQuotes(value: string, caret: number, passages: readonly string[]): TextEdit {
  const quote = passages.map(quoteBlock).filter(Boolean).join("\n\n");
  if (!quote) return { value, start: caret, end: caret };
  const inside = blocksOf(value).find((b) => caret > b.start && (caret <= b.end || b.open));
  const at = inside ? inside.end : caret;
  const above = value.slice(0, at).trimEnd() + (inside?.open ? "\n```" : "");
  const below = value.slice(at).replace(/^\s+/, "");
  const head = `${above ? `${above}\n\n` : ""}${quote}\n\n`;
  return { value: below ? `${head}\n\n${below}` : head, start: head.length, end: head.length };
}

/** The draft without its quote number `index`; every comment stays, and the caret goes where the quote was. */
export function removeQuote(value: string, index: number): TextEdit {
  const quote = quotesIn(value)[index];
  if (!quote) return { value, start: value.length, end: value.length };
  const above = value.slice(0, quote.start).trimEnd();
  const below = value.slice(quote.end).replace(/^\s+/, "");
  const head = above && below ? `${above}\n\n` : above;
  return { value: head + below, start: head.length, end: head.length };
}

/**
 * A text without its quotes, for whatever reads what its author asks: a name quoted from another message calls
 * nobody. Code stays, as written.
 */
export function withoutQuotes(text: string): string {
  if (!text.includes(">")) return text;
  let out = "";
  let last = 0;
  for (const { start, end, kind } of blocksOf(text)) {
    if (kind !== "quote") continue;
    out += text.slice(last, start);
    last = end;
  }
  return out + text.slice(last);
}

// Keep UTF-16 offsets so the author’s spelling and formatting survive a full-name replacement.
// A fence still being typed extends to the end. Links never continue into another paragraph.
const LITERAL =
  /^[^\S\r\n]*```[^`\r\n]*\r?\n[\s\S]*?(?:^[^\S\r\n]*```[^\S\r\n]*$|(?![\s\S]))|```[\s\S]*?(?:```|(?![\s\S]))|~~~[\s\S]*?(?:~~~|(?![\s\S]))|`[^`\r\n]+`|\[[^[\]\r\n]*\]\([^)\s]*\)|https?:\/\/\S+/gim;
const QUOTED_OR_LITERAL = new RegExp(String.raw`^[^\S\r\n]*>[^\r\n]*|${LITERAL.source}`, "gim");

/** Only prose can address someone. Channel links also work in a quoted passage. */
export function referenceProse(text: string, keepQuotes = false): string {
  if (!/[`~>[]|https?:/i.test(text)) return text;
  return text.replace(keepQuotes ? LITERAL : QUOTED_OR_LITERAL, (part) => " ".repeat(part.length));
}
