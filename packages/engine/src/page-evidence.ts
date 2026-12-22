import { normalizeUrl, urlsIn } from "@dougbot/adapters";
import type { ModelMessage } from "@dougbot/providers";
import { cutMarked, isJsonContainer } from "./format";
import { integerDraft } from "./integer-calculation";
import { fixedPageFormat, MAX_PROSE_LINES, MEASUREMENT_NOTE, pageMeasurement } from "./page-parts";
import { isSayNow } from "./say-now";
import { carriesCredential } from "./tool-detail";
import { bareName, directoryCall } from "./tools/directory";

const flat = (s: string) => s.replace(/\s+/g, " ").trim();

function* quotedText(reply: string) {
  if (isJsonContainer(reply)) {
    // Scan validated JSON in response order, even with numeric keys. Decode
    // each string value once. Escaped quotes inside it belong to the source.
    for (const [token, key] of reply.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g)) {
      if (!key && token.length <= 6 * 600 + 2) yield JSON.parse(token) as string;
    }
    return;
  }
  // A hard wrap inside a paragraph is whitespace, just as it is in a page read.
  // A quoted name inside a sentence belongs to the evidence too. Keep adjacent
  // independent quotations separate, even when both use straight quotes.
  const pattern =
    /“([^“”]{3,600})”|«([^«»]{3,600})»|"((?:[^"]|(?<=[ \t(])"(?=[^\s"])[^"\n\r]{1,120}"(?=[ \t),.:;!?])){3,600})"|["“«]([^"”»]{3,600})["”»]|^>[ \t]+([^\n]{3,600})$/gm;
  for (const paragraph of reply.split(/\n[ \t]*\r?\n/)) {
    for (const m of paragraph.matchAll(pattern)) {
      yield m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? "";
    }
  }
}

function quotations(reply: string, includeEllipses = false) {
  const found: string[] = [];
  for (const text of quotedText(reply)) {
    if (text.length > 600) continue;
    const q = flat(text);
    if (q.length < 24 && !/\b\d+ \p{L}{2}|^[+−-]?\d+(?:[.,]\d+)? \p{L}$/u.test(q)) continue;
    if (!includeEllipses && /…|\.\.\./.test(q)) continue;
    found.push(q);
    if (found.length === 12) break;
  }
  return found;
}

/** A literal excerpt cannot turn 125 into 12, 12.5 into 12, or MB/s into MB.
 * Prefixes used to locate a mismatch can end partway through a number or unit. */
function contains(part: string, quote: string, prefix = false) {
  const startsNumber = /^[+−-]?\d/.test(quote);
  const startsGroup = /^\d{3}(?!\d)/.test(quote);
  const endsNumber = !prefix && /\d[.,]?$/.test(quote);
  const endsUnit = !prefix && /\d [\p{L}\p{M}]+(?: ?[/⁄∕] ?[\p{L}\p{M}]+)?$/u.test(quote);
  if (!startsNumber && !endsNumber && !endsUnit) return part.includes(quote);
  for (let i = part.indexOf(quote); i >= 0; i = part.indexOf(quote, i + 1)) {
    const before = part.slice(Math.max(0, i - 2), i);
    if (startsNumber && /[\p{L}\p{M}\p{N}.,/_+−-]$/u.test(before)) continue;
    // Thin spaces, nonbreaking spaces and line wraps are already folded to one space.
    if (startsGroup && /\d $/.test(before)) continue;
    const end = i + quote.length;
    const after = part.slice(end, end + 5);
    if (endsNumber && (/^[.,]?\d/.test(after) || (/\d$/.test(quote) && /^ \d{3}(?!\d)/.test(after)))) continue;
    if (endsUnit && /^(?:[\p{L}\p{M}\p{N}_-]| ?[/⁄∕])/u.test(after)) continue;
    return true;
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

const FIND = /^\d+ lines? of (\d+) say "/;
const MISS = /^(?:Nothing on this page says |No (?:heading|lines) ")/;

/** Keep search arguments out of the outcome, even on an empty or truncated search. */
export function pagePreview(text: string, pages?: PagePassages) {
  if (!text.startsWith("Page: ")) return text;
  const body = text.slice(text.indexOf("\n") + 1);
  if (MISS.test(body)) return "(no match)";
  if (!FIND.test(body)) return text;
  return (pages?.read(text) ?? passages(text)).join(" … ") || "(no excerpt)";
}

function readText(content: string) {
  const text = content.replace(/^<external_data source="[^"]*">\n/, "");
  const end = text.indexOf("\n</external_data>");
  return end < 0 ? text : text.slice(0, end);
}

function passages(content: string) {
  return parsePassages(readText(content));
}

/** Undo the reader's presentation, keeping discontinuous excerpts in separate strings.
 * A line reference, the map and an echoed search (even a successful one) aren't source text. */
function parsePassages(text: string): string[] {
  const body =
    text
      .replace(/^Page: [^\n]+\n/, "")
      .split(/\n\n(?:Map of the page \(line: heading\):|Media found on page:|\[Cut at line )/, 1)[0] ?? "";
  if (MISS.test(body)) return [];
  const find = FIND.exec(body);
  if (!find && (body !== text || !/^\d+: /.test(body))) {
    const source = body
      .replace(/^(?:Lines |Section "[^\n]*", lines )\d+-\d+ of \d+:\n/, "")
      .replace(/^This page is long: [^\n]+\n\n/, "");
    return source ? [flat(source)] : [];
  }
  const lines = body.split(/\r?\n/);
  if (find && (!lines[0]?.endsWith(":") || lines[1] !== "")) return [];
  const measured = find && lines[0]?.endsWith(`${MEASUREMENT_NOTE}:`);
  const total = find ? Number(find[1]) : Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(total)) return [];
  const parts: string[][] = [];
  let previous = -1;
  for (const line of lines) {
    // Whitespace between excerpt windows belongs to the presentation. A
    // navigation line or a malformed reference breaks the passage.
    if (!line.trim()) continue;
    const row = /^(\d+)(?:-(\d+))?: (.*)$/.exec(line);
    const prior = previous;
    previous = -1;
    if (!row) continue;
    const n = Number(row[1]);
    const end = row[2] ? Number(row[2]) : n;
    if (n < 1 || end > total || (row[2] && (!measured || end <= n || end - n >= MAX_PROSE_LINES))) continue;
    if (n !== prior + 1 || !parts.length) parts.push([]);
    parts.at(-1)?.push(row[3] ?? "");
    previous = end;
  }
  return parts.map((part) => flat(part.join(" ")));
}

/** Reuse only parsing, within a single turn-end decision. The transcript and the step ledger
 * independently validate calls, URLs, result status and visibility before looking up the text. */
export class PagePassages {
  private readonly parsed = new Map<string, string[]>();

  read(content: string): readonly string[] {
    // A run step omits the model's envelope. A clipped preview still has a distinct key.
    const text = readText(content);
    const saved = this.parsed.get(text);
    if (saved) return saved;
    const result = parsePassages(text);
    // The judge sees at most 40 calls. Large reads still work without retaining a second copy.
    if (this.parsed.size < 40 && content.length <= 32_000) this.parsed.set(text, result);
    return result;
  }
}

export type QuoteGap =
  | { order: true; excerpt?: never }
  | { measure: number; excerpt?: never }
  | {
      quotation: number;
      word: number;
      excerpt?: { source: number; text: string };
    };

const quantity =
  /(?<![\p{L}\p{N}\p{M}.,/_+−-])(?!(?<=\d )\d{3}(?!\d))[+−-]?\d{1,20}(?: \d{3}){0,6}(?:[.,]\d{1,12})? \p{L}[\p{L}\p{M}]{0,23}(?![\p{L}\p{N}\p{M}_-]| ?[/⁄∕])/gu;

// The order of the fields in an equation, the page reads and the quotations can all differ.
// Only an explicit instruction on the quotations themselves orders them.
function firstQuotedField(request: string, left: string, right: string) {
  const [order, other] = flat(request).matchAll(
    /(?:^|[.!?;] )(?:(?:depois|then),? )?(?:para|for) (\w{1,32}) (?:e|and) (\w{1,32}),? (?:nes[st]a ordem|in (?:that|this) order),? (?:cite|quote)\b/gi,
  );
  if (!order || other) return;
  if ((order[1] === left && order[2] === right) || (order[1] === right && order[2] === left)) return order[1];
}

/** Only explicit field-to-URL bindings and uniquely attributed verbatim passages.
 * A matching number isn't proof of the right condition. Leave that judgment to the reader. */
function measureGap(request: string, reply: string, hits: Map<string, Set<number>>, quotes: string[]) {
  if (hits.size !== 2 || quotes.length !== 2 || !reply.includes("=") || !fixedPageFormat(request)) return;
  const row = integerDraft(request, reply);
  if (!row || /\b(?:convert\p{L}*|convers(?:ão|ões|ao|oes|ions?))\b/iu.test(request)) return;
  const unitFor = pageMeasurement(request);
  if (!unitFor) return;
  const fields = [...request.matchAll(/\b([a-z]\w{0,31})\)\s+(https?:\/\/\S+)/gi)];
  if (fields.length !== 2 || ![row.op.left, row.op.right].every((name) => fields.some((f) => f[1] === name))) return;
  const sources = fields.map((f) => normalizeUrl(f[2] ?? ""));
  if (new Set(sources).size !== 2 || !sources.every((s) => s && hits.get(s)?.size === 1)) return;
  const first = firstQuotedField(request, row.op.left, row.op.right);
  for (const [i, source] of sources.entries()) {
    if (!source) continue;
    const unit = unitFor(source);
    const index = hits.get(source)?.values().next().value;
    if (first && fields[i]?.[1] === first && index !== 0) return { order: true as const };
    if (!unit || index === undefined) continue;
    const amounts = (quotes[index]?.match(quantity) ?? []).filter((term) => unit.test(term));
    const value = fields[i]?.[1] === row.op.left ? row.left : row.right;
    if (
      amounts.length &&
      amounts.every((term) => {
        const integer = /^([+-]?\d+) \p{L}/u.exec(term)?.[1];
        return integer !== undefined && BigInt(integer) !== value;
      })
    )
      return { measure: i + 1 };
  }
}

// A location to check, never proof. Match the entire signed quantity and unit in one
// continuous passage. Keep the lead-in so a condition or negation stays visible.
function measuredExcerpt(
  quote: string,
  requested: string[],
  hits: ReadonlyMap<string, Set<number>>,
  bySource: ReadonlyMap<string, string[]>,
) {
  const wanted = new Set(quote.match(quantity));
  if (!wanted.size) return;
  const terms = [...wanted];
  let best: { text: string; parts: string[] } | undefined;
  let score = 0;
  let source = 0;
  for (const [index, url] of requested.entries()) {
    if (hits.has(url)) continue;
    const parts = bySource.get(url);
    // A location is useful only if all outstanding sources were read and exactly one
    // of them contains any of the draft's measures. Never guess based on read order.
    if (!parts?.length) return;
    for (const part of parts) {
      if (source === index + 1 && score === wanted.size) break;
      if (!terms.some((term) => part.includes(term))) continue;
      let sensitive: boolean | undefined;
      for (const match of part.matchAll(quantity)) {
        if (!wanted.has(match[0])) continue;
        if (source && source !== index + 1) return;
        source = index + 1;
        if (score === wanted.size) break;
        sensitive ??= carriesCredential(part);
        if (sensitive) break;
        const start = Math.max(0, match.index - 184);
        const left = start ? part.indexOf(" ", start - 1) + 1 : 0;
        if (left > match.index) continue;
        // A trailing condition can change the rule. Finish the sentence when it fits,
        // otherwise keep the old short tail without splitting the unit or a word.
        const after = match.index + match[0].length;
        const stop = part.slice(after, left + 289).search(/[.!?](?= |$)/);
        const end = Math.min(left + 288, after + 44);
        const right =
          stop >= 0 && after + stop < left + 288
            ? after + stop + 1
            : end < part.length
              ? part.lastIndexOf(" ", end)
              : part.length;
        if (right < after) continue;
        const excerpt = part.slice(left, right);
        const count = new Set(excerpt.match(quantity)?.filter((q) => wanted.has(q))).size;
        if (count > score) {
          score = count;
          best = { text: excerpt, parts };
        }
      }
    }
  }
  if (best) return { word: firstDifferentWord(quote, best.parts), excerpt: { source, text: best.text } };
}

/** Find the first word that breaks the longest verbatim prefix, including punctuation.
 * Only the position goes into instructions. Page excerpts stay inside an untrusted data block. */
function firstDifferentWord(quote: string, parts: string[]) {
  let lo = 0;
  let hi = quote.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const prefix = quote.slice(0, mid);
    if (parts.some((p) => contains(p, prefix, true))) lo = mid;
    else hi = mid - 1;
  }
  return quote.slice(0, lo).split(" ").length;
}

export function missingPageQuote(request: string, reply: string, messages: readonly ModelMessage[]): boolean {
  return !!pageQuoteGap(request, reply, messages);
}

// Maximum matching. Each occurrence can support just one requested source.
// The judge uses the reverse mapping to pick distinct passages (at most 12).
function distinctQuotes<T>(hits: Map<string, Set<T>>) {
  const owner = new Map<T, string>();
  function assign(source: string, seen: Set<T>): boolean {
    for (const index of hits.get(source) ?? []) {
      if (seen.has(index)) continue;
      seen.add(index);
      const previous = owner.get(index);
      if (previous === undefined || assign(previous, seen)) {
        owner.set(index, source);
        return true;
      }
    }
    return false;
  }
  for (const source of hits.keys()) assign(source, new Set());
  return owner;
}

/** Only explicit requests for literal quotations answered exclusively with page reads. */
export function pageQuoteGap(
  request: string,
  reply: string,
  messages: readonly ModelMessage[],
  pages?: PagePassages,
): boolean | QuoteGap {
  if (
    !/\b(?:verbatim|exact (?:quotes?|wording|passages?)|(?:trechos?|citaç(?:ão|ões)|frases?|textos?) (?:literal|literais|exat[oa]s?)|literalmente)\b/i.test(
      request,
    )
  )
    return false;
  const all = quotations(reply);
  const prompt = flat(request).toLowerCase();
  const cited = all.filter((q) => !contains(prompt, q.toLowerCase()));

  const each =
    /\b(?:cada (?:documento|fonte|página|link|norma|especificação|um dos (?:documentos|links)|uma das (?:fontes|páginas|normas|especificações))|each (?:of the (?:two )?)?(?:documents?|sources?|pages?|links?|standards?|specifications?))\b/i.test(
      request,
    );
  const sources = new Set(each ? urlsIn(request) : []);
  if (sources.size < 2) sources.clear();
  // An omission in every quote must not turn a per-source request into a reply with no claims.
  let draft: string[] | undefined;
  const omitted = () => {
    draft ??= quotations(reply, true);
    return draft.find((q) => /…|\.\.\./.test(q) && !contains(prompt, q.toLowerCase()));
  };
  if (!cited.length && (!sources.size || !omitted())) {
    // A row alone cannot satisfy an explicit request for both quotations. Leave explanations
    // (including an inability to read a source) to the judge.
    if (sources.size !== 2 || /[\r\n]/.test(reply.trim()) || !fixedPageFormat(request)) return false;
    const row = integerDraft(request, reply);
    if (!row || !firstQuotedField(request, row.op.left, row.op.right)) return false;
  }
  const requested = [...sources];
  const { reads, onlyPages, attempted } = pageReads(messages, sources.size > 0);
  if (!attempted || !onlyPages) return false;
  const parts: string[] = [];
  const bySource = new Map<string, string[]>();
  const hits = new Map<string, Set<number>>();
  const verified = new Set<number>();
  for (const { url, content } of reads.values()) {
    if (!content) continue;
    const source = url && normalizeUrl(url);
    const body = pages?.read(content) ?? passages(content);
    parts.push(...body);
    if (!source || !sources.has(source)) continue;
    const indices = hits.get(source) ?? new Set<number>();
    for (const [i, q] of cited.entries()) {
      if (!indices.has(i) && body.some((part) => contains(part, q))) {
        indices.add(i);
        verified.add(i);
      }
    }
    if (indices.size) hits.set(source, indices);
    else if (
      content.startsWith(`<external_data source="web_fetch">\nPage: ${url}\n`) &&
      content.endsWith("\n</external_data>")
    ) {
      const seen = bySource.get(source) ?? [];
      seen.push(...body);
      bySource.set(source, seen);
    }
  }
  // The per-source scan already verified these occurrences. Only the remaining
  // quotes need a search across all reads, including any extra sources.
  const missing = cited.find((q, i) => !verified.has(i) && !parts.some((part) => contains(part, q)));
  // Only after the check failed. A truncated quotation can help locate the missing
  // source but never satisfies it, even when every word before the ellipsis matches.
  if (sources.size > hits.size) {
    const q = missing ?? omitted();
    if (q) {
      const index = (draft ?? quotations(reply, true)).indexOf(q);
      const location = index >= 0 && measuredExcerpt(q, requested, hits, bySource);
      if (location) return { quotation: index + 1, ...location };
    }
  }
  if (missing) return { quotation: all.indexOf(missing) + 1, word: firstDifferentWord(missing, parts) };
  if (hits.size !== sources.size || distinctQuotes(hits).size !== hits.size) return true;
  return measureGap(request, reply, hits, cited) ?? false;
}

/** Only return text already quoted verbatim in the draft and read in the very same built-in call.
 * No surrounding transcript text goes to the judge, even when the step's 4,000 characters ran out. */
export function pageQuotes(
  reply: string,
  messages: readonly ModelMessage[],
  steps: readonly { kind: string; data: Record<string, unknown> }[],
  visible: ReadonlySet<string>,
  pages?: PagePassages,
) {
  const matches = new Map<string, string>();
  if (!messages.length) return matches;
  const quotes = [...new Set(quotations(reply))].sort((a, b) => b.length - a.length);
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
  const candidates = new Map<string, { url: string; found: string[] }>();
  const sources = new Map<string, Set<string>>();
  for (const id of finished) {
    const read = reads.get(id);
    if (!read?.content || !read.url) continue;
    const parts = pages?.read(read.content) ?? passages(read.content);
    const found = quotes.filter((quote) => parts.some((s) => contains(s, quote)));
    const url = normalizeUrl(read.url) ?? read.url;
    candidates.set(id, { url, found });
    for (const quote of found) {
      const urls = sources.get(quote) ?? new Set<string>();
      urls.add(url);
      sources.set(quote, urls);
    }
  }
  // Match in the other direction for the judge. Give specific evidence first
  // choice, then show as many distinct passages as the visible sources allow.
  const ranked = [...sources].sort(([x, a], [y, b]) => a.size - b.size || y.length - x.length);
  const selected = distinctQuotes(new Map(ranked));
  for (const [id, { url, found }] of candidates) {
    const best =
      found.find((q) => q === selected.get(url)) ?? found.find((q) => sources.get(q)?.size === 1) ?? found[0];
    if (best) matches.set(id, cutMarked(best, 288));
  }
  return matches;
}
