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
  const len = value.length;
  let at = 0;
  while (at <= len) {
    let end = value.indexOf("\n", at);
    if (end < 0) end = len;
    let p = at;
    while (p < end) {
      const ch = value.charCodeAt(p);
      if (ch === 32 || ch === 9 || ch === 13 || ch === 12 || ch === 11) p++;
      else break;
    }
    const first = p < end ? value.charCodeAt(p) : 0;
    if (code) {
      code.end = end;
      if ((first === 96 && value.charCodeAt(p + 1) === 96 && value.charCodeAt(p + 2) === 96) || first >= 128) {
        if (FENCE_CLOSE.test(value.slice(at, end))) {
          code.open = false;
          code = null;
        }
      }
    } else if (first === 62 || (first >= 128 && QUOTE_LINE.test(value.slice(at, end)))) {
      if (quote) quote.end = end;
      else {
        quote = { start: at, end, kind: "quote" };
        out.push(quote);
      }
    } else {
      quote = null;
      if ((first === 96 && value.charCodeAt(p + 1) === 96 && value.charCodeAt(p + 2) === 96) || first >= 128) {
        if (FENCE_OPEN.test(value.slice(at, end))) {
          code = { start: at, end, kind: "code", open: true };
          out.push(code);
        }
      }
    }
    if (end === len) break;
    at = end + 1;
  }
  return out;
}

/** The text as a Markdown quote, a `>` on every line (an empty one too, or the quote would end there). */
export function quoteBlock(text: string): string {
  const normalized =
    text.includes("\r") || text.includes("\u2028") || text.includes("\u2029")
      ? text.replace(/\r\n?|\u2028|\u2029/g, "\n")
      : text;
  const raw = normalized.split("\n");
  let start = 0;
  let end = raw.length;
  while (start < end && !(raw[start] as string).trimEnd()) start++;
  while (end > start && !(raw[end - 1] as string).trimEnd()) end--;
  if (start === end) return "";
  const out = new Array<string>(end - start);
  for (let i = start; i < end; i++) {
    const line = (raw[i] as string).trimEnd();
    out[i - start] = line ? `> ${line}` : ">";
  }
  return out.join("\n");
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
  const blocks = blocksOf(text);
  let out = "";
  let last = 0;
  let found = false;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (!block || block.kind !== "quote") continue;
    found = true;
    out += text.slice(last, block.start);
    last = block.end;
  }
  return found ? out + text.slice(last) : text;
}
