import type { ArtifactContent, ArtifactKind, ArtifactRef } from "../api/types";
import { isLiveFileKind } from "../live/types";
import { ARTIFACT_KINDS, isArtifactKind } from "./artifact-kinds";

export { ARTIFACT_KINDS, isArtifactKind };

/** Each kind's design system icon (names from `@dougbot/ui`'s `IconName`). */
export const KIND_ICON = {
  document: "document",
  table: "table",
  diff: "code",
  diagram: "diagram",
  html: "page",
  file: "file",
  block: "page",
  poll: "check",
  choices: "check",
  spreadsheet: "spreadsheet",
  slides: "slides",
  canvas: "canvas",
} as const satisfies Record<ArtifactKind, string>;

/**
 * The whole text a viewer's "Copiar texto" takes: a document's Markdown, an HTML page's source, a diagram's Mermaid,
 * a text file's text (code, JSON, Markdown, HTML…, as the server sends it for a file small enough to show). None for
 * anything else: a live file's content is only its card's preview, never its whole text (ADR 0196 §7).
 */
export function artifactText(content: ArtifactContent): string | undefined {
  if (content.kind === "document") return content.markdown;
  if (content.kind === "html") return content.html;
  if (content.kind === "diagram") return content.mermaid;
  return content.kind === "file" ? content.text : undefined;
}

/**
 * Files a message shows before "+ N files", which opens the viewer on the rest: a message that carries dozens (a
 * person's batch of photos, an older reply) stays readable and loads only these. The web and the phone share it.
 */
export const MESSAGE_FILES_SHOWN = 5;
/** On the phone videos run the message's full width and two fill the screen: past three, two show. */
export const MESSAGE_VIDEOS_SHOWN = 2;

/** How many of `count` files show: all of them up to one past `max` ("+ 1" would only take the last one's place). */
export const filesShown = (count: number, max = MESSAGE_FILES_SHOWN) => (count > max + 1 ? max : count);

/**
 * `message.meta.artifacts` entries we can show: each file once, at its newest version (where it first came). A live
 * file may come without one (it is drawn as it is now, ADR 0196 §7) when the entry says its kind.
 */
export function artifactRefs(meta: Record<string, unknown> | undefined): ArtifactRef[] {
  const list = meta?.artifacts;
  if (!Array.isArray(list)) return [];
  const byId = new Map<string, ArtifactRef>();
  for (const r of list) {
    if (!r || typeof r !== "object" || typeof r.id !== "string") continue;
    if (typeof r.version !== "number" && r.deleted !== true && !isLiveFileKind(r.kind)) continue;
    const seen = byId.get(r.id) as { version?: number } | undefined;
    // Same file again: the newer version wins, in the first one's place.
    if (!seen || (typeof r.version === "number" && r.version >= (seen.version ?? 0))) byId.set(r.id, r as ArtifactRef);
  }
  return [...byId.values()];
}

// ── Diffs ────────────────────────────────────────────────────────────────────

export type PatchLine =
  | { kind: "same" | "add" | "del"; text: string; old: number | null; new: number | null }
  | { kind: "hunk"; text: string; old: null; new: null };

/** Read a patch once. Web cards need totals even past the visible rows. Phone cards stop at the last change shown. */
function scanPatch(patch: string, limit: number, preview?: PatchLine[]) {
  const lines = preview ?? [];
  const counts = { added: 0, removed: 0 };
  const newline = /\r\n?|\n/g;
  let oldN = 0;
  let newN = 0;
  let oldEnd = 0;
  let newEnd = 0;
  let started = false;
  let skipHeaderAt = -1;
  let blanks = 0;
  for (let at = 0; at < patch.length; ) {
    const start = at;
    const end = newline.exec(patch);
    at = end ? newline.lastIndex : patch.length;
    const raw = patch.slice(start, end?.index);
    if (raw.startsWith("diff ")) {
      oldEnd = newEnd = 0;
      continue;
    }
    // Within a hunk even a pair of --- and +++ can be a SQL comment replaced by an increment.
    if (start === skipHeaderAt) continue;
    if (oldN >= oldEnd && newN >= newEnd) {
      if (raw.startsWith("--- ") && patch.startsWith("+++ ", at)) {
        skipHeaderAt = at;
        continue;
      }
      if (!started && (raw.startsWith("--- ") || raw.startsWith("+++ "))) continue;
    }
    const hunk = raw.startsWith("@@ ") && /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    const kind = raw[0] === "+" ? "add" : raw[0] === "-" ? "del" : "same";
    if (!hunk && kind === "same" && raw[0] !== " " && !(started && !raw)) continue;
    started = true;
    if (kind === "add") counts.added++;
    if (kind === "del") counts.removed++;
    if (!raw) {
      if (!preview || lines.length) blanks++;
      oldN++;
      newN++;
      continue;
    }
    // Ignore trailing newlines, but keep explicit blank context (" ") and interior blank lines.
    while (blanks && lines.length < limit) {
      lines.push({ kind: "same", text: "", old: oldN - blanks, new: newN - blanks });
      blanks--;
    }
    if (hunk) {
      oldN = Number(hunk[1]);
      newN = Number(hunk[3]);
      oldEnd = oldN + Number(hunk[2] ?? 1);
      newEnd = newN + Number(hunk[4] ?? 1);
      if (!preview && lines.length < limit) lines.push({ kind: "hunk", text: raw, old: null, new: null });
    } else {
      const old = kind === "add" ? null : oldN++;
      const next = kind === "del" ? null : newN++;
      if (lines.length < limit && !(preview && !lines.length && kind === "same")) {
        lines.push({ kind, text: raw.slice(1), old, new: next });
      }
    }
    if (preview && lines.length >= limit) break;
  }
  return { lines, counts };
}

export const readPatch = (patch: string) => scanPatch(patch, Infinity);
export const parsePatch = (patch: string) => readPatch(patch).lines;
export const patchCounts = (patch: string) => scanPatch(patch, 0).counts;

/** Skip headings and leading context. Context after the first change can span several files. */
export function changedLines(files: { patch: string }[], limit: number) {
  const lines: PatchLine[] = [];
  for (const file of files) {
    if (lines.length >= limit) break;
    scanPatch(file.patch, limit, lines);
  }
  return lines.flatMap(({ kind, text }) => (kind === "hunk" ? [] : [{ kind, text }]));
}

/** The first file's preview and totals across every file, including those outside the cover. */
export function diffSummary(files: { patch: string }[], limit = 0) {
  const { lines, counts } = scanPatch(files[0]?.patch ?? "", limit);
  for (const file of files.slice(1)) {
    const { added, removed } = patchCounts(file.patch);
    counts.added += added;
    counts.removed += removed;
  }
  return { lines, counts };
}

export interface SideRow {
  hunk?: string;
  left: { n: number; text: string; kind: "same" | "del" } | null;
  right: { n: number; text: string; kind: "same" | "add" } | null;
}

/** Pairs removed and added lines of each change block for the side-by-side view. */
export function sideBySide(lines: PatchLine[]): SideRow[] {
  const rows: SideRow[] = [];
  let dels: PatchLine[] = [];
  let adds: PatchLine[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++) {
      const d = dels[i];
      const a = adds[i];
      rows.push({
        left: d ? { n: d.old ?? 0, text: d.text, kind: "del" } : null,
        right: a ? { n: a.new ?? 0, text: a.text, kind: "add" } : null,
      });
    }
    dels = [];
    adds = [];
  };
  for (const l of lines) {
    if (l.kind === "del") dels.push(l);
    else if (l.kind === "add") adds.push(l);
    else {
      flush();
      if (l.kind === "hunk") rows.push({ hunk: l.text, left: null, right: null });
      else
        rows.push({
          left: { n: l.old ?? 0, text: l.text, kind: "same" },
          right: { n: l.new ?? 0, text: l.text, kind: "same" },
        });
    }
  }
  flush();
  return rows;
}

// ── Tables ───────────────────────────────────────────────────────────────────

export function toCsv(columns: string[], rows: string[][]) {
  const q = (v: string) => (/[",\r\n;]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return [columns, ...rows]
    .map((r) => (r.length === 1 && !r[0] ? '""' : r.map((c) => q(c ?? "")).join(",")))
    .join("\n");
}

/** Number-aware sort ("1.234,5", "31", "2,6"), then text (locale). */
export function sortRows(rows: string[][], col: number, dir: "asc" | "desc", locale: string) {
  const num = (v: string) => {
    const s = v.trim().replace(/\s/g, "");
    if (!/^[-+]?[\d.,]+%?$/.test(s)) return null;
    const normalized = s.includes(",") ? s.replace(/\./g, "").replace(",", ".") : s;
    const n = Number.parseFloat(normalized);
    return Number.isNaN(n) ? null : n;
  };
  const { compare } = new Intl.Collator(locale, { sensitivity: "base" });
  // Comparing mixed pairs as text would give 2 < 10 < 1a < 2. Group numbers first in ascending order.
  return rows
    .map((row) => {
      const text = row[col] ?? "";
      return { row, text, n: num(text) };
    })
    .sort((a, b) => {
      const c = a.n === null ? (b.n === null ? compare(a.text, b.text) : 1) : b.n === null ? -1 : a.n - b.n;
      return dir === "asc" ? c : -c;
    })
    .map((item) => item.row);
}

// ── Files ────────────────────────────────────────────────────────────────────

/** The name a download gets. Without the content (a Drive list row), uploaded files go by their title. */
export function fileName(title: string, content: ArtifactContent | { kind: ArtifactKind }, table: "csv" = "csv") {
  // Uploaded files keep their original name.
  if (content.kind === "file") return "name" in content ? content.name : title;
  const slug =
    title
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^\w]+/g, "-")
      .replace(/^-|-$/g, "")
      .toLowerCase() || "arquivo";
  const ext = {
    // A document is a live file (ADR 0200): it downloads as Word unless another format is asked for.
    document: "docx",
    table,
    diff: "patch",
    diagram: "mmd",
    html: "html",
    block: "html",
    poll: "json",
    choices: "json",
    // A live file downloads as what other apps open (ADR 0198).
    spreadsheet: "xlsx",
    slides: "pptx",
    canvas: "json",
  }[content.kind];
  return `${slug}.${ext}`;
}

/** Code files read in the code font; any other text in the app's. */
export const CODE_EXT = new Set(
  "ts tsx js jsx mjs cjs json py rb go rs java kt swift c h cc cpp hpp cs php sh bash zsh yml yaml toml sql css scss html xml vue svelte lua dart".split(
    " ",
  ),
);

/** A signed percentage ("+12%", "−3%"): its cell takes the up or down tone. */
export const SIGNED_PERCENT = /^([+\-−])\s?\d[\d.,]*\s?%$/;
/** A column of numbers, amounts or percentages lines up on the right. */
const NUMBER = /^[+\-−]?\s?(?:[A-Z]{0,3}\$|€|£)?\s?\d[\d.,\s]*%?$/;

/** Both apps show three columns and align them using only the visible rows. */
export function coverTable(columns: string[], rows: string[][], limit: number) {
  const cols = columns.slice(0, 3);
  const shown = rows.slice(0, limit).map((row) => row.slice(0, cols.length));
  const numeric = cols.map((_, j) => {
    const cells = shown.map((r) => (r[j] ?? "").trim()).filter(Boolean);
    return cells.length > 0 && cells.every((c) => NUMBER.test(c));
  });
  return { cols, shown, numeric };
}

/** Two identical rows or headings can still be siblings. Include the occurrence in their keys. */
export function coverKeys(values: string[] | string[][]) {
  const seen = new Map<string, number>();
  return values.map((value) => {
    const key = JSON.stringify(value);
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    return `${n}:${key}`;
  });
}

/** A file's first nonempty lines, preserving their indentation. */
export function previewLines(text: string, limit: number) {
  if (limit <= 0) return [];
  const out: string[] = [];
  for (const [line] of text.matchAll(/[^\n]+/g)) {
    if (line.trim()) out.push(line);
    if (out.length === limit) break;
  }
  return out;
}

/** The start of a document for a tile's cover: at most `max` characters, cut at a line (never half a block's marks). */
export function documentStart(markdown: string, max: number) {
  if (markdown.length <= max) return markdown;
  const cut = markdown.slice(0, max);
  const line = cut.lastIndexOf("\n");
  return line > max / 2 ? cut.slice(0, line) : cut;
}

/** The first `limit` lines of a CSV or TSV, quotes understood ("a, b" in quotes is one cell). */
export function parseDelimited(text: string, sep: string, limit: number): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length && rows.length < limit; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === sep) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (rows.length < limit && (cell || row.length || text.endsWith('"'))) rows.push([...row, cell]);
  return rows;
}

/** First lines of a document, without Markdown marks or code (card preview). */
export function documentPreview(markdown: string, lines = 3) {
  const out: string[] = [];
  let fenced = false;
  for (const [raw] of markdown.matchAll(/[^\n]+/g)) {
    if (/^\s*```/.test(raw)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const l = raw
      .replace(/^#{1,6}\s+/, "")
      .replace(/^\s*([-*+>]|\d+[.)])\s+/, "")
      .replace(/[*_`]/g, "")
      .trim();
    if (l) out.push(l);
    if (out.length === lines) break;
  }
  return out;
}
