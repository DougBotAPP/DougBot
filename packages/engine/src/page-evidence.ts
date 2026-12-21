import { normalizeUrl, urlsIn } from "@dougbot/adapters";
import type { ModelMessage } from "@dougbot/providers";
import { cutMarked } from "./format";
import { isSayNow } from "./say-now";
import { bareName, directoryCall } from "./tools/directory";

const flat = (s: string) => s.replace(/\s+/g, " ").trim();

function quotations(reply: string) {
  return [...reply.matchAll(/["“«]([^"”»\n]{4,600})["”»]|^>[ \t]+([^\n]{4,600})$/gm)]
    .map((m) => flat(m[1] ?? m[2] ?? ""))
    .filter((q) => (q.length >= 24 || /\b\d+ \p{L}{2}/u.test(q)) && !q.includes("…") && !q.includes("..."))
    .slice(0, 12);
}

/** A quantity starting the excerpt must not lose its sign or leading digits. */
function contains(part: string, quote: string) {
  if (!/^\d/.test(quote)) return part.includes(quote);
  for (let i = part.indexOf(quote); i >= 0; i = part.indexOf(quote, i + 1)) {
    if (!/[\d.,+−-]/.test(part[i - 1] ?? "")) return true;
  }
  return false;
}

interface PageRead {
  url: string | null;
  content?: string;
}

/** Only an unambiguous tool_use followed by its one successful result can supply a passage. */
function pageReads(messages: readonly ModelMessage[], requiredSources = false) {
  const reads = new Map<string, PageRead>();
  const seen = new Set<string>();
  const other = new Set<string>();
  let attempted = false;
  for (const message of messages) {
    if (typeof message.content === "string") continue;
    for (const block of message.content) {
      if (block.type === "tool_use" && message.role === "assistant") {
        const name = bareName(block.name);
        const { named, args } = name === "use_tool" ? directoryCall(block.input) : { named: name, args: block.input };
        const tool = bareName(named);
        if (tool === "web_fetch") attempted = true;
        // Search and skill instructions can guide the read. Neither supplies the requested document.
        else if (!isSayNow(name) && !(requiredSources && (tool === "web_search" || tool === "load_skill")))
          other.add(block.id);
        if (seen.has(block.id)) reads.delete(block.id);
        else if (tool === "web_fetch") {
          const url = args && typeof args === "object" && "url" in args ? args.url : null;
          reads.set(block.id, { url: typeof url === "string" ? url : null });
        }
        seen.add(block.id);
      }
      if (block.type === "tool_result" && message.role === "user") {
        if (requiredSources && block.isError) other.delete(block.toolUseId);
        const read = reads.get(block.toolUseId);
        if (!read || read.content !== undefined || block.isError) reads.delete(block.toolUseId);
        else read.content = block.content;
        seen.add(block.toolUseId);
      }
    }
  }
  return { reads, onlyPages: !other.size, attempted };
}

const FIND = /^\d+ lines? of \d+ say "/;
const MISS = /^(?:Nothing on this page says |No (?:heading|lines) ")/;

/** Keep search arguments out of the outcome, even on an empty or truncated search. */
export function pagePreview(text: string) {
  if (!text.startsWith("Page: ")) return text;
  const body = text.slice(text.indexOf("\n") + 1);
  if (MISS.test(body)) return "(no match)";
  if (!FIND.test(body)) return text;
  return passages(text).join(" … ") || "(no excerpt)";
}

/** Undo the reader's presentation, keeping discontinuous excerpts in separate strings.
 * A line reference, the map and an echoed search (even a successful one) aren't source text. */
function passages(content: string): string[] {
  const text = content.replace(/^<external_data source="[^"]*">\n/, "").split("\n</external_data>", 1)[0] ?? "";
  const body = text.replace(/^Page: [^\n]+\n/, "");
  if (MISS.test(body)) return [];
  const find = FIND.test(body);
  if (!find && (body !== text || !/^\d+: /.test(body))) {
    const source = body
      .replace(/^(?:Lines |Section "[^\n]*", lines )\d+-\d+ of \d+:\n/, "")
      .replace(/^This page is long: [^\n]+\n\n/, "")
      .split(/\n\n(?:Map of the page \(line: heading\):|Media found on page:|\[Cut at line )/, 1)[0];
    return source ? [flat(source)] : [];
  }
  const lines = body.split("\n");
  if (find && (!lines[0]?.endsWith(":") || lines[1] !== "")) return [];
  const parts: string[][] = [];
  let previous = -1;
  for (const line of lines) {
    const row = /^(\d+): (.*)$/.exec(line);
    if (!row) continue;
    const n = Number(row[1]);
    if (n !== previous + 1 || !parts.length) parts.push([]);
    parts.at(-1)?.push(row[2] ?? "");
    previous = n;
  }
  return parts.map((part) => flat(part.join(" ")));
}

export interface QuoteGap {
  quotation: number;
  word: number;
}

/** Find the first word that breaks the longest verbatim prefix, including punctuation.
 * Only positions are used as instructions. Neither the draft nor a page supplies instruction text. */
function firstDifferentWord(quote: string, parts: string[]) {
  let lo = 0;
  let hi = quote.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const prefix = quote.slice(0, mid);
    if (parts.some((p) => contains(p, prefix))) lo = mid;
    else hi = mid - 1;
  }
  return quote.slice(0, lo).split(" ").length;
}

export function missingPageQuote(request: string, reply: string, messages: readonly ModelMessage[]): boolean {
  return !!pageQuoteGap(request, reply, messages);
}

/** Only explicit requests for literal quotations answered exclusively with page reads. */
export function pageQuoteGap(request: string, reply: string, messages: readonly ModelMessage[]): boolean | QuoteGap {
  if (
    !/\b(?:verbatim|exact (?:quote|wording|passage)|(?:trecho|citação|frase|texto) (?:literal|exat[oa])|literalmente)\b/i.test(
      request,
    )
  )
    return false;
  const prompt = flat(request).toLowerCase();
  const all = quotations(reply);
  const cited = all.filter((q) => !contains(prompt, q.toLowerCase()));
  if (!cited.length) return false;
  const each = /\b(?:cada (?:documento|fonte|página|link)|each (?:document|source|page|link))\b/i.test(request);
  const sources = new Set(each ? urlsIn(request) : []);
  if (sources.size < 2) sources.clear();
  const { reads, onlyPages, attempted } = pageReads(messages, sources.size > 0);
  if (!attempted || !onlyPages) return false;
  const parts: string[] = [];
  for (const { url, content } of reads.values()) {
    if (!content) continue;
    const source = url && normalizeUrl(url);
    for (const part of passages(content)) {
      parts.push(part);
      if (source && sources.has(source) && cited.some((q) => contains(part, q))) sources.delete(source);
    }
  }
  const missing = cited.find((q) => !parts.some((part) => contains(part, q)));
  if (missing) return { quotation: all.indexOf(missing) + 1, word: firstDifferentWord(missing, parts) };
  return sources.size > 0;
}

/** Only return text already quoted verbatim in the draft and read in the very same built-in call.
 * No surrounding transcript text goes to the judge, even when the step's 4,000 characters ran out. */
export function pageQuotes(
  reply: string,
  messages: readonly ModelMessage[],
  steps: readonly { kind: string; data: Record<string, unknown> }[],
  visible: ReadonlySet<string>,
) {
  const matches = new Map<string, string>();
  if (!messages.length) return matches;
  const quotes = quotations(reply).sort((a, b) => b.length - a.length);
  if (!quotes.length) return matches;
  const { reads } = pageReads(messages);
  const started = new Set<string>();
  const finished = new Set<string>();
  for (const { kind, data } of steps) {
    const id = data.toolUseId;
    if (typeof id !== "string" || !visible.has(id)) continue;
    const read = reads.get(id);
    if (!read?.content || !read.url) continue;
    if (kind === "tool_call") {
      const input = data.input;
      const url = input && typeof input === "object" && "url" in input ? input.url : null;
      if (started.has(id) || data.builtIn !== true || data.name !== "web_fetch" || url !== read.url) {
        reads.delete(id);
      }
      started.add(id);
    } else if (kind === "tool_result") {
      if (
        !started.has(id) ||
        finished.has(id) ||
        data.name !== "web_fetch" ||
        data.isError !== false ||
        data.external !== true ||
        data.contentChars !== read.content.length ||
        typeof data.content !== "string" ||
        !data.content.startsWith("Page: ") ||
        !read.content.startsWith(`<external_data source="web_fetch">\n${data.content}`)
      ) {
        reads.delete(id);
        continue;
      }
      finished.add(id);
    }
  }
  // Prefer passages specific to one document. Repeated reads of that URL still count as one source.
  const candidates = new Map<string, string[]>();
  const sources = new Map<string, Set<string>>();
  for (const id of finished) {
    const read = reads.get(id);
    if (!read?.content || !read.url) continue;
    const parts = passages(read.content);
    const found = quotes.filter((quote) => parts.some((s) => contains(s, quote)));
    candidates.set(id, found);
    for (const quote of found) {
      const urls = sources.get(quote) ?? new Set<string>();
      urls.add(read.url);
      sources.set(quote, urls);
    }
  }
  for (const [id, found] of candidates) {
    const best = found.find((q) => sources.get(q)?.size === 1) ?? found[0];
    if (best) matches.set(id, cutMarked(best, 288));
  }
  return matches;
}
