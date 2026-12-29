import type { TFunction } from "i18next";
import type { WikiBulkTarget, WikiFolderAudience, WikiImportSource, WikiPageSummary } from "../api/types";
import { foldWiki, headingId, leafTitle, parseMarkdown, wikiLinksIn, wikiSlug } from "./markdown";
import { rowLookup } from "./row-lookup";

/** `Página#seção` → { title: "Página", section: "seção" }. */
export function splitSection(title: string) {
  const at = title.indexOf("#");
  return at < 0 ? { title, section: null } : { title: title.slice(0, at).trim(), section: title.slice(at + 1).trim() };
}

/** The title a page's slug spells, for a link to a page that doesn't exist yet: "processos/deploy-final" → "deploy final". */
export const titleOfSlug = (slug: string) => leafTitle(slug.split("/").pop()?.replace(/-/g, " ") ?? "");

type LinkPage = Pick<WikiPageSummary, "title" | "folder" | "slug">;
const titleOf = rowLookup<LinkPage>((p) => foldWiki(p.title).trim(), "first");
const pathOf = rowLookup<LinkPage>((p) => foldWiki(p.folder ? `${p.folder}/${p.title}` : p.title).trim(), "first");
const slugOf = rowLookup<LinkPage>((p) => p.slug, "first");

/** Each index belongs to one immutable tree query. Direct titles take priority over paths and then slugs. */
export function resolveWikiLink<T extends LinkPage>(pages: readonly T[], title: string): T | undefined {
  const name = splitSection(title).title;
  const key = foldWiki(name).trim();
  return (titleOf(pages, key) ?? pathOf(pages, key) ?? slugOf(pages, wikiSlug(name))) as T | undefined;
}

export { leafTitle, wikiLinksIn, wikiSlug };

/** The outline: headings with their anchor ids. */
export const outlineOf = (body: string) =>
  parseMarkdown(body)
    .filter((b): b is { type: "heading"; level: number; text: string } => b.type === "heading")
    .map((b) => ({ level: b.level, text: b.text, id: `h-${headingId(b.text)}` }));

/** Folders as a tree: { name, path, folders, pages }. */
export interface WikiFolder<T> {
  name: string;
  path: string;
  count: number;
  folders: WikiFolder<T>[];
  pages: T[];
}

function buildTree<T extends { folder: string; title: string }>(pages: readonly T[]) {
  const root: WikiFolder<T> = { name: "", path: "", count: pages.length, folders: [], pages: [] };
  const paths = new Map<string, WikiFolder<T>>();
  for (const p of pages) {
    let node = root;
    for (const part of p.folder.split("/").filter(Boolean)) {
      const path = node.path ? `${node.path}/${part}` : part;
      let next = paths.get(path);
      if (!next) {
        next = { name: part, path, count: 0, folders: [], pages: [] };
        node.folders.push(next);
        paths.set(path, next);
      }
      next.count++;
      node = next;
    }
    node.pages.push(p);
  }
  for (const f of [root, ...paths.values()]) {
    f.folders.sort((a, b) => a.name.localeCompare(b.name));
    f.pages.sort((a, b) => a.title.localeCompare(b.title));
  }
  return { root, at: (path: string) => (path ? paths.get(path) : root) };
}

export const wikiTree = <T extends { folder: string; title: string }>(pages: readonly T[]) => buildTree(pages).root;

/** Only immutable query results may be shared. A new list, even of the same size, starts fresh. */
export function bySnapshot<T extends object, V extends object>(build: (data: T) => V) {
  const cache = new WeakMap<T, V>();
  return (data: T) => {
    const result = cache.get(data);
    if (result) return result;
    const value = build(data);
    cache.set(data, value);
    return value;
  };
}

export const wikiIndex = bySnapshot(buildTree<WikiPageSummary>);

/** Shortcuts use the folders with pages directly in them, not every ancestor. */
export const foldersIn = bySnapshot((pages: readonly WikiPageSummary[]) =>
  [...new Set(pages.map((p) => p.folder).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
);

// The editor (web and phone): the `[[` being typed, and the toolbar's marks.

/** `[[que` right before the caret (no `]]` yet): the link being typed. */
export function wikiQuery(text: string, caret: number): { start: number; query: string } | null {
  if (caret < 2) return null;
  const end = Math.min(text.length, caret);
  const before = text.slice(Math.max(0, end - 82), end);
  const at = before.lastIndexOf("[[");
  if (at < 0) return null;
  const query = before.slice(at + 2);
  if (/[\]\n[]/.test(query)) return null;
  return { start: end - query.length - 2, query };
}

/** Wraps the selection (or inserts a placeholder) and returns the new text and selection. */
export function wrapSelection(text: string, start: number, end: number, before: string, after = before, empty = "") {
  const selected = text.slice(start, end) || empty;
  const next = text.slice(0, start) + before + selected + after + text.slice(end);
  return { text: next, start: start + before.length, end: start + before.length + selected.length };
}

/** Prefixes each selected line ("## ", "- ", "- [ ] "). */
export function prefixLines(text: string, start: number, end: number, prefix: string) {
  const lineStart = start === 0 ? 0 : text.lastIndexOf("\n", start - 1) + 1;
  const block = text.slice(lineStart, end);
  const prefixed = block
    .split("\n")
    .map((l) => (l.startsWith(prefix) ? l : prefix + l))
    .join("\n");
  const next = text.slice(0, lineStart) + prefixed + text.slice(end);
  return {
    text: next,
    start: block.startsWith(prefix) ? start : start + prefix.length,
    end: lineStart + prefixed.length,
  };
}

/** Complete a typed link, consuming a closing pair supplied by the editor. */
export function completeWikiLink(text: string, token: { start: number; query: string }, title: string) {
  const tail = text.slice(token.start + 2 + token.query.length).replace(/^\]\]/, "");
  const head = `${text.slice(0, token.start)}[[${title}]]`;
  return { text: head + tail, start: head.length, end: head.length };
}

/** Read the current selection on press, including keyboard shortcuts. */
export function wikiTools(
  text: string,
  selection: () => { start: number; end: number },
  apply: (r: ReturnType<typeof wrapSelection>) => void,
  t: TFunction,
  linkPlaceholder = false,
) {
  const mark =
    (left: string, empty: () => string, right = left) =>
    () => {
      const { start, end } = selection();
      apply(wrapSelection(text, start, end, left, right, start === end ? empty() : ""));
    };
  const lines = (prefix: string) => () => {
    const { start, end } = selection();
    apply(prefixLines(text, start, end, prefix));
  };
  return {
    bold: mark("**", () => t("wiki.editor.boldText")),
    italic: mark("_", () => t("wiki.editor.italicText")),
    heading: lines("## "),
    list: lines("- "),
    task: lines("- [ ] "),
    link: mark("[[", () => (linkPlaceholder ? t("wiki.editor.linkText") : ""), "]]"),
    code: mark("`", () => t("wiki.editor.codeSample")),
  };
}

/** Checks or unchecks the task on line `line` (`- [ ]` ↔ `- [x]`); the text as it was when that line is no task. */
export function toggleTask(body: string, line: number): string {
  const lines = body.split("\n");
  const at = lines[line];
  if (at === undefined) return body;
  const next = at.replace(/^(\s*[-*]\s+\[)([ xX])\]/, (_m, open: string, mark: string) =>
    mark === " " ? `${open}x]` : `${open} ]`,
  );
  if (next === at) return body;
  lines[line] = next;
  return lines.join("\n");
}

export interface Placed {
  slug: string;
  x: number;
  y: number;
}

/**
 * A small force-directed layout (no library): nodes repel, links pull,
 * everything drifts to the center. Deterministic (starts on a circle), so
 * the same graph always lands the same way.
 */
export function layoutGraph(
  graph: { nodes: { slug: string }[]; edges: { from: string; to: string }[] },
  width = 720,
  height = 460,
  steps = 240,
): Placed[] {
  const n = graph.nodes.length;
  if (!n) return [];
  const x = new Float64Array(n),
    y = new Float64Array(n);
  const vx = new Float64Array(n),
    vy = new Float64Array(n);
  const index = new Map<string, number>();
  graph.nodes.forEach(({ slug }, i) => {
    const a = (2 * Math.PI * i) / n;
    x[i] = width / 2 + Math.cos(a) * width * 0.3;
    y[i] = height / 2 + Math.sin(a) * height * 0.3;
    index.set(slug, i);
  });
  const ends: number[] = [];
  for (const e of graph.edges) {
    const i = index.get(e.from),
      j = index.get(e.to);
    if (i !== undefined && j !== undefined && i !== j) ends.push(i, j);
  }
  const k = Math.sqrt((width * height) / n) * 0.6;
  for (let step = 0; step < steps; step++) {
    for (let i = 0; i < n; i++) {
      const px = x[i] as number,
        py = y[i] as number;
      let u = vx[i] as number,
        v = vy[i] as number;
      for (let j = i + 1; j < n; j++) {
        let dx = px - (x[j] as number),
          dy = py - (y[j] as number);
        let d2 = dx * dx + dy * dy;
        if (d2 < 0.01) {
          dx = 0.1 * (i - j);
          dy = 0.1;
          d2 = dx * dx + dy * dy;
        }
        // Keep the multiplication order. Factoring 0.02 into f breaks symmetric layouts.
        const f = (k * k) / d2;
        const fx = dx * f * 0.02,
          fy = dy * f * 0.02;
        u += fx;
        v += fy;
        vx[j] = (vx[j] as number) - fx;
        vy[j] = (vy[j] as number) - fy;
      }
      vx[i] = u;
      vy[i] = v;
    }
    for (let a = 0; a < ends.length; a += 2) {
      const i = ends[a] as number,
        j = ends[a + 1] as number;
      const dx = (x[j] as number) - (x[i] as number),
        dy = (y[j] as number) - (y[i] as number);
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const f = ((d - k) / d) * 0.06;
      vx[i] = (vx[i] as number) + dx * f;
      vy[i] = (vy[i] as number) + dy * f;
      vx[j] = (vx[j] as number) - dx * f;
      vy[j] = (vy[j] as number) - dy * f;
    }
    const max = 12 * (1 - step / steps) + 1;
    advance(x, vx, width, max);
    advance(y, vy, height, max);
  }
  return graph.nodes.map(({ slug }, i) => ({ slug, x: Math.round(x[i] as number), y: Math.round(y[i] as number) }));
}

function advance(position: Float64Array, velocity: Float64Array, span: number, max: number) {
  for (let i = 0; i < position.length; i++) {
    const p = position[i] as number;
    const speed = (velocity[i] as number) + (span / 2 - p) * 0.004;
    position[i] = Math.max(24, Math.min(span - 24, p + Math.max(-max, Math.min(max, speed))));
    velocity[i] = speed * 0.6;
  }
}

export function linkDegrees(edges: readonly { from: string; to: string }[]) {
  const degree = new Map<string, number>();
  for (const e of edges) {
    degree.set(e.from, (degree.get(e.from) ?? 0) + 1);
    degree.set(e.to, (degree.get(e.to) ?? 0) + 1);
  }
  return degree;
}

/** What someone may do with a wiki page or folder. */
export type WikiLevel = "none" | "view" | "edit";

/** Who sees and who edits a page or a folder, as the server takes it: `null` lists mean everyone. */
export type WikiAccess = Omit<WikiFolderAudience, "folder">;

/** The same as the "Quem vê" form holds it: a level for everyone, and one per role, person and agent. */
export interface WikiAccessDraft {
  people: WikiLevel;
  agents: WikiLevel;
  roles: Record<string, WikiLevel>;
  users: Record<string, WikiLevel>;
  agentRows: Record<string, WikiLevel>;
}

export const OPEN_WIKI_ACCESS: WikiAccess = { audience: null, agentIds: null, editors: null, agentEditorIds: null };

const rowLevels = (seen: string[] | null, editors: string[] | null) => {
  const rows: Record<string, WikiLevel> = Object.create(null);
  const edit = seen && editors ? new Set(editors) : null;
  for (const id of seen ?? editors ?? []) rows[id] = !edit || edit.has(id) ? "edit" : "view";
  return rows;
};

const baseLevel = (seen: unknown, editors: unknown): WikiLevel => (seen ? "none" : editors ? "view" : "edit");

export function wikiAccessDraft(a: Partial<WikiAccess>): WikiAccessDraft {
  return {
    people: baseLevel(a.audience, a.editors),
    agents: baseLevel(a.agentIds, a.agentEditorIds),
    roles: rowLevels(a.audience?.roleIds ?? null, a.editors?.roleIds ?? null),
    users: rowLevels(a.audience?.userIds ?? null, a.editors?.userIds ?? null),
    agentRows: rowLevels(a.agentIds ?? null, a.agentEditorIds ?? null),
  };
}

function chosen(rows: Record<string, WikiLevel>) {
  const see: string[] = [],
    edit: string[] = [];
  for (const id of Object.keys(rows)) {
    if (rows[id] !== "none") see.push(id);
    if (rows[id] === "edit") edit.push(id);
  }
  return { see, edit, viewOnly: see.length > edit.length };
}

/** A folder with named editors requires explicit subsets, even if everyone
 * selected edits or the selection is empty. Otherwise null means all readers. */
export function wikiAccessOf(d: WikiAccessDraft, above?: WikiAccess | null): WikiAccess {
  const roles = chosen(d.roles),
    users = chosen(d.users),
    agents = chosen(d.agentRows);
  return {
    audience: d.people === "none" ? { roleIds: roles.see, userIds: users.see } : null,
    agentIds: d.agents === "none" ? agents.see : null,
    editors:
      d.people === "view" || (d.people === "none" && (above?.editors || roles.viewOnly || users.viewOnly))
        ? { roleIds: roles.edit, userIds: users.edit }
        : null,
    agentEditorIds:
      d.agents === "view" || (d.agents === "none" && (above?.agentEditorIds || agents.viewOnly)) ? agents.edit : null,
  };
}

/** Whether a draft limits anything. */
export const wikiAccessLimited = (a: WikiAccess) => Boolean(a.audience || a.agentIds || a.editors || a.agentEditorIds);

/** Levels for "everyone" that stay inside a limited folder: it can only be narrower. */
export function wikiBaseLevels(cap: WikiLevel): WikiLevel[] {
  return cap === "edit" ? ["edit", "view", "none"] : cap === "view" ? ["view", "none"] : ["none"];
}

/** The most one row may reach inside a limited folder (`base`: the folder's level for everyone). */
export function wikiRowCap(base: WikiLevel, row: WikiLevel | undefined): WikiLevel {
  if (base === "edit") return "edit";
  if (base === "view") return row === "edit" ? "edit" : "view";
  return row ?? "none";
}

type Imported = Pick<WikiPageSummary, "sourceType" | "sourceName" | "importId">;

const IMPORT_SOURCES: readonly string[] = ["obsidian", "github", "files"] satisfies WikiImportSource[];

/** Whether a page came from an import (a vault, a GitHub link, Markdown files), by its `sourceType`. */
export const isImportedPage = (sourceType: string | null | undefined): sourceType is WikiImportSource =>
  IMPORT_SOURCES.includes(sourceType ?? "");

/**
 * Everything `page`'s import brought, and the target that deletes it: by the import's id, or by vault for pages
 * imported before imports had ids. Null for a page that wasn't imported.
 */
export function wikiImportOf<T extends Imported>(
  pages: T[],
  page: Imported,
): { name: string; pages: T[]; target: WikiBulkTarget } | null {
  const name = page.sourceName;
  if (!isImportedPage(page.sourceType) || !name) return null;
  if (page.importId) {
    const importId = page.importId;
    return { name, pages: pages.filter((p) => p.importId === importId), target: { importId } };
  }
  return {
    name,
    pages: pages.filter((p) => p.sourceType === page.sourceType && p.sourceName === name && !p.importId),
    target: { source: { type: page.sourceType, name } },
  };
}
