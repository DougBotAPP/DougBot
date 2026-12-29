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

/** Unified patch hunks → lines with old/new line numbers. */
export function parsePatch(patch: string): PatchLine[] {
  const out: PatchLine[] = [];
  let oldN = 0;
  let newN = 0;
  const all = patch.replace(/\r\n?/g, "\n").split("\n");
  for (const [i, raw] of all.entries()) {
    if (raw.startsWith("diff ") || raw.startsWith("index ")) continue;
    // A file's header is the pair; alone, `+++ i` is an added `++ i` and `--- x` a removed SQL comment.
    if (raw.startsWith("--- ") && (out.length === 0 || all[i + 1]?.startsWith("+++ "))) continue;
    if (raw.startsWith("+++ ") && (out.length === 0 || all[i - 1]?.startsWith("--- "))) continue;
    const hunk = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (hunk) {
      oldN = Number(hunk[1]);
      newN = Number(hunk[2]);
      out.push({ kind: "hunk", text: raw, old: null, new: null });
      continue;
    }
    if (raw.startsWith("\\")) continue; // "\ No newline at end of file"
    if (raw.startsWith("+")) out.push({ kind: "add", text: raw.slice(1), old: null, new: newN++ });
    else if (raw.startsWith("-")) out.push({ kind: "del", text: raw.slice(1), old: oldN++, new: null });
    else if (raw.startsWith(" ") || (raw === "" && out.length > 0)) {
      out.push({ kind: "same", text: raw.slice(1), old: oldN++, new: newN++ });
    }
  }
  // A trailing newline in the patch is not a context line.
  while (out.length && out[out.length - 1]?.kind === "same" && out[out.length - 1]?.text === "") out.pop();
  return out;
}

export function patchCounts(patch: string) {
  let added = 0;
  let removed = 0;
  for (const l of parsePatch(patch)) {
    if (l.kind === "add") added++;
    if (l.kind === "del") removed++;
  }
  return { added, removed };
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
  const q = (v: string) => (/[",\n;]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return [columns, ...rows].map((r) => r.map((c) => q(c ?? "")).join(",")).join("\n");
}

const SORT_SPACE_RE = /\s/g;
const SORT_NUM_RE = /^[-+]?[\d.,]+%?$/;
const SORT_DOT_RE = /\./g;
const COLLATOR_CACHE_MAX = 32;
const sortCollators = new Map<string, Intl.Collator>();

function baseCollator(locale: string): Intl.Collator {
  let c = sortCollators.get(locale);
  if (!c) {
    if (sortCollators.size >= COLLATOR_CACHE_MAX) {
      const oldest = sortCollators.keys().next().value;
      if (oldest !== undefined) sortCollators.delete(oldest);
    }
    c = new Intl.Collator(locale, { sensitivity: "base" });
    sortCollators.set(locale, c);
  }
  return c;
}

function parseSortNumber(v: string): number | null {
  const trimmed = v.trim();
  if (!trimmed) return null;
  const c0 = trimmed.charCodeAt(0);
  if (!((c0 >= 48 && c0 <= 57) || c0 === 45 || c0 === 43 || c0 === 46 || c0 === 44)) return null;
  const s = trimmed.replace(SORT_SPACE_RE, "");
  if (!SORT_NUM_RE.test(s)) return null;
  const normalized = s.includes(",") ? s.replace(SORT_DOT_RE, "").replace(",", ".") : s;
  const n = Number.parseFloat(normalized);
  return Number.isNaN(n) ? null : n;
}

/** Number-aware sort ("1.234,5", "31", "2,6"), then text (locale). */
export function sortRows(rows: string[][], col: number, dir: "asc" | "desc", locale: string) {
  if (rows.length <= 1) return [...rows];
  const sign = dir === "asc" ? 1 : -1;
  let collator: Intl.Collator | undefined;
  const keyed = rows.map((row) => {
    const text = row[col] ?? "";
    return { row, text, num: parseSortNumber(text) };
  });
  keyed.sort((a, b) => {
    if (a.num !== null && b.num !== null) return sign * (a.num - b.num);
    if (!collator) collator = baseCollator(locale);
    return sign * collator.compare(a.text, b.text);
  });
  return keyed.map((k) => k.row);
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
  if (rows.length < limit && (cell || row.length)) rows.push([...row, cell]);
  return rows;
}

/** First lines of a document, without Markdown marks or code (card preview). */
export function documentPreview(markdown: string, lines = 3) {
  const out: string[] = [];
  let fenced = false;
  for (const raw of markdown.split("\n")) {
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
