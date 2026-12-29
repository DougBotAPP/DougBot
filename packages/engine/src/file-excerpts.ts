import { cutText } from "./format";

const FIND_LIMIT = 160;
export const FILE_FIND = {
  type: "string",
  minLength: 1,
  maxLength: FIND_LIMIT,
  description: "Case-insensitive text. In plain CSV, IDs like AB-123 match whole codes. Use just the ID.",
} as const;
export const FILE_OFFSET = { type: "integer", minimum: 0 } as const;

// Work in the same UTF-16 offsets the reader accepts. Keep every cut on a code point.
const boundary = (text: string, at: number) => (at > 0 && /[\uDC00-\uDFFF]/.test(text[at] ?? "") ? at - 1 : at);

type Span = { from: number; to: number };

// The first column's label sometimes arrives with the identifier. Recognize it
// only when it matches the file itself. A bare code can occur in any column,
// including a change note on a different row.
function csvCode(find: string, first: string) {
  const parts = /^(?:(\p{L}[\p{L}\p{M} _-]{0,47}) )?([a-z]{2,16}-\d{3,12})$/iu.exec(find);
  if (!parts) return;
  if (parts[1]) {
    const header = first.split(/[,;\t]/, 1)[0]?.trim();
    if (header === first || header?.toLowerCase() !== parts[1].toLowerCase()) return;
  }
  return parts[2];
}

// Keep the raw excerpts. Pair values with their column names on complete rows
// with an exact key, only where the header is unambiguous.
function exactRows(text: string, first: string, spans: Span[], find: string) {
  const separators = [",", ";", "\t"].filter((s) => first.includes(s));
  const sep = separators[0];
  if (!sep || separators.length !== 1) return;
  const headers = first.split(sep).map((s) => s.trim());
  if (
    new Set(headers.map((s) => s.toLowerCase())).size !== headers.length ||
    !headers.every((s) => /^\p{L}[\p{L}\p{M}\p{N} _-]{0,47}$/u.test(s))
  )
    return;
  const findLower = find.toLowerCase();
  const lines: string[] = [];
  for (const { from, to } of spans) {
    if (text[from - 1] !== "\n" || (to < text.length && text[to] !== "\n")) return;
    const cells = text
      .slice(from, to)
      .split(sep)
      .map((s) => s.trim());
    if (cells.length !== headers.length || cells.some((v) => v.includes("\r") || v.includes("\n"))) return;
    if (cells[0]?.toLowerCase() === findLower) lines.push(cells.map((cell, i) => `${headers[i]}=${cell}`).join(" | "));
  }
  const result = lines.join("\n");
  if (result && result.length <= 480) return `[Exact rows by first column]\n${result}`;
}

export function filePage(text: string, offset: number, limit: number) {
  const start = boundary(text, offset);
  const shown = cutText(text.slice(start, start + limit), limit);
  const end = start + shown.length;
  return {
    shown,
    more: end < text.length ? `\n[${text.length - end} more characters: read on with offset ${end}]` : "",
  };
}

// Keep excerpts within the tool preview too, so the caller and the evidence reader
// see the same passages. Search the original, never a case-folded copy with shifted
// offsets. Only keep spans for this page, even on a large file with millions of hits.
export function findInFile(
  text: string,
  find: string,
  offset: number,
  options: { start?: number; csv?: boolean } = {},
) {
  if (!find.trim() || find.length > FIND_LIMIT)
    throw Error(`Use 1-${FIND_LIMIT} characters of nonblank text for find.`);
  const start = options.start ?? 0;
  const from = boundary(text, Math.max(offset, start));
  const first = options.csv ? (text.slice(start, start + 301).split("\n", 1)[0] ?? "") : "";
  // Plain CSV has one row per line. Quoted cells may span lines, so keep their context.
  // Check csvCode before scanning multi-MB CSVs for quotes; non-code queries only check on a match.
  let rows: boolean | undefined = options.csv ? undefined : false;
  const rawCode = options.csv ? csvCode(find, first) : undefined;
  let code: string | undefined;
  if (rawCode) {
    if (rows === undefined) rows = !text.includes('"');
    if (rows) code = rawCode;
  }
  const pattern = code
    ? `(?<![\\p{L}\\p{N}_-])${code}(?![\\p{L}\\p{N}_-])`
    : find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const needle = new RegExp(pattern, "giu");
  needle.lastIndex = from;
  const spans: Span[] = [];
  let room = 2600;
  let more = "";
  for (let hit = needle.exec(text); hit; hit = needle.exec(text)) {
    let left = boundary(text, Math.max(start, hit.index - 140));
    let right = boundary(text, Math.min(text.length, needle.lastIndex + 220));
    if (rows === undefined) rows = !text.includes('"');
    if (rows) {
      if (hit.index > left) {
        const prevNl = text.lastIndexOf("\n", hit.index - 1);
        if (prevNl >= left) left = prevNl + 1;
      }
      const nextNl = text.indexOf("\n", needle.lastIndex);
      if (nextNl !== -1 && nextNl < right) right = nextNl;
    }
    const prev = spans.at(-1);
    const overlap = prev && left <= prev.to;
    const cost = right - (overlap ? prev.to : left);
    if (cost > room || (!overlap && spans.length >= 8)) {
      more = `\n[More matches: repeat find with offset ${hit.index}]`;
      break;
    }
    if (overlap) prev.to = right;
    else spans.push({ from: left, to: right });
    room -= cost;
  }
  if (!spans.length)
    return {
      shown: `[No match in the available text from offset ${from}. Try one literal, or omit find to read the file.]`,
      more,
    };
  const snippets = spans.map((s) => `[offset ${s.from}]\n${text.slice(s.from, s.to)}`);
  if (first && first.length <= 300 && spans[0]?.from !== start) {
    snippets.unshift(`[First line]\n${first.trimEnd()}`);
    const exact = rows && exactRows(text, first, spans, code ?? find);
    if (exact) snippets.push(exact);
  }
  // Disjoint samples cannot be counted as consecutive pages by answer-origins.
  const label = code ? "Whole code matches in CSV" : "Excerpts from available text";
  return { shown: `[${label}]\n${snippets.join("\n\n")}`.replaceAll("\f", "\n"), more };
}
