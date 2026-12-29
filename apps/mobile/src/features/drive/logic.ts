import type { Artifact, ArtifactContent, ArtifactLiveContent, DriveFolder } from "@dougbot/client";
import { changedLines, documentPreview } from "@dougbot/client/lib/artifacts";
import { artifactPlace } from "@dougbot/client/lib/drive";
import { foldersIn } from "@dougbot/client/lib/drive-folders";
import { type FileIconName, fileIcon, previewKind } from "@dougbot/client/lib/files";
import { daysBetween } from "@dougbot/client/lib/format";

/** Server kinds and, for uploads, the icon that identifies the type within a page of results. */
const FILTERS = {
  documents: { kinds: ["document", "file"], upload: "document" },
  spreadsheets: { kinds: ["spreadsheet"] },
  presentations: { kinds: ["slides", "file"], upload: "slides" },
  canvases: { kinds: ["canvas"] },
  images: { kinds: ["file"], upload: "image" },
  tables: { kinds: ["table", "file"], upload: "table" },
  diffs: { kinds: ["diff"] },
} satisfies Record<string, { kinds: Artifact["kind"][]; upload?: FileIconName }>;

export type DriveType = "all" | keyof typeof FILTERS;
export const DRIVE_TYPES: DriveType[] = ["all", ...(Object.keys(FILTERS) as (keyof typeof FILTERS)[])];

type FileSummary = Pick<Artifact, "kind" | "title">;

export function kindsOfType(type: DriveType): Artifact["kind"][] | undefined {
  return type === "all" ? undefined : [...FILTERS[type].kinds];
}

export function matchesType(a: FileSummary, type: DriveType): boolean {
  if (type === "all") return true;
  const filter = FILTERS[type];
  if (a.kind === "file") return "upload" in filter && fileIcon(a.title) === filter.upload;
  const kinds: Artifact["kind"][] = filter.kinds;
  return kinds.includes(a.kind);
}

/** A grid card shows a preview for these kinds and for uploaded images. */
export type CardShape = "document" | "table" | "diff" | "image" | "spreadsheet" | "slides" | "canvas" | "file";

export function cardShape({ kind, title }: FileSummary): CardShape {
  if (kind === "file" && fileIcon(title) === "image") return "image";
  return kind === "document" ||
    kind === "table" ||
    kind === "diff" ||
    kind === "spreadsheet" ||
    kind === "slides" ||
    kind === "canvas"
    ? kind
    : "file";
}

/** The 2-column grid's rows. */
export function gridRows<T>(items: T[], columns = 2): T[][] {
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += columns) rows.push(items.slice(i, i + columns));
  return rows;
}

export const DOC_LINES = 4;
export const TABLE_ROWS = 4;
export const TABLE_COLS = 3;
export const DIFF_LINES = 6;

export type CardPreview =
  | { kind: "document"; head: string; lines: string[] }
  | { kind: "table"; columns: string[]; rows: string[][] }
  | { kind: "diff"; lines: ReturnType<typeof changedLines> }
  | { kind: "image" }
  /** A live file: its card draws the preview it carries (ADR 0196 §7). */
  | { kind: "live"; content: ArtifactLiveContent }
  | { kind: "file"; ext: string };

const extOf = (name: string) => (/\.([a-z0-9]{1,8})$/i.exec(name)?.[1] ?? "").slice(0, 4).toUpperCase();

/** What a card draws from the item's content (at its version). `title` is the fallback heading. */
export function cardPreview(title: string, content: ArtifactContent): CardPreview {
  switch (content.kind) {
    case "document": {
      const [head, ...lines] = documentPreview(content.markdown, DOC_LINES + 1);
      return { kind: "document", head: head ?? title, lines };
    }
    case "table": {
      const columns = content.columns.slice(0, TABLE_COLS);
      return {
        kind: "table",
        columns,
        rows: content.rows.slice(0, TABLE_ROWS).map((r) => columns.map((_, j) => r[j] ?? "")),
      };
    }
    case "diff":
      return { kind: "diff", lines: changedLines(content.files, DIFF_LINES) };
    case "file":
      return previewKind(content.contentType) === "image"
        ? { kind: "image" }
        : { kind: "file", ext: extOf(content.name) || extOf(title) || "FILE" };
    case "diagram":
      return { kind: "file", ext: "MMD" };
    case "html":
    case "block":
      return { kind: "file", ext: "HTML" };
    case "poll":
    case "choices":
      return { kind: "file", ext: "POLL" };
    case "spreadsheet":
    case "slides":
    case "canvas":
      return { kind: "live", content };
  }
}

/** The kind chip on the preview: `mobile.drive.kind.<key>`. */
export function kindKey(a: FileSummary): CardShape {
  if (a.kind !== "file") return cardShape(a);
  const icon = fileIcon(a.title);
  return icon === "document" || icon === "slides" || icon === "image" ? icon : "file";
}

/** A row's type mark: its tile's color and glyph (a text, a table, slides, a PDF, a picture…). */
export type FileMark = "doc" | "sheet" | "slide" | "pdf" | "image" | "video" | "code" | "zip" | "file";

const MARKS: Partial<Record<Artifact["kind"] | FileIconName, FileMark>> = {
  document: "doc",
  table: "sheet",
  spreadsheet: "sheet",
  diff: "code",
  diagram: "slide",
  html: "slide",
  slides: "slide",
  image: "image",
  video: "video",
  code: "code",
  page: "slide",
  archive: "zip",
};

export function fileMark({ kind, title }: FileSummary): FileMark {
  if (kind === "file" && /\.pdf$/i.test(title)) return "pdf";
  return MARKS[kind === "file" ? fileIcon(title) : kind] ?? "file";
}

/** How long back "Modificado" reaches. */
export type DriveWhen = "any" | "today" | "week" | "month" | "year";
export const DRIVE_WHENS: DriveWhen[] = ["any", "today", "week", "month", "year"];

/** Whether an update falls in the "Modificado" range (the last 7 or 30 days; this year by the calendar). */
export function changedWithin(iso: string, when: DriveWhen, now = new Date()): boolean {
  if (when === "any") return true;
  const days = daysBetween(iso, now);
  if (when === "today") return days <= 0;
  if (when === "week") return days < 7;
  if (when === "month") return days < 30;
  return new Date(iso).getFullYear() === now.getFullYear();
}

/** A row's line: who made the last change and how ("editou", "enviou", "criou"), as an i18n key. */
export function changeKey(a: Pick<Artifact, "kind" | "version">): "edited" | "sent" | "made" {
  if (a.version > 1) return "edited";
  return a.kind === "file" ? "sent" : "made";
}

/** A conversation that files came from, one choice of the "Conversa" filter. */
export interface DriveConversation {
  /** The conversation's id (the files' `channelId`). */
  id: string;
  /** A channel's name; a DM's other side, for the screen to name. */
  name: string | null;
  dmWith: Artifact["createdBy"] | null;
}

/**
 * The conversations the files came from, the one with the newest change first. Those I can't open (a file shared with
 * me from one: `outside`, `between`) are no choice.
 */
export function driveConversations(list: readonly Artifact[]): DriveConversation[] {
  const byId = new Map<string, DriveConversation>();
  for (const a of [...list].sort((x, y) => y.updatedAt.localeCompare(x.updatedAt))) {
    if (!a.channelId || byId.has(a.channelId) || !artifactPlace(a)) continue;
    const au = a.audience;
    byId.set(a.channelId, {
      id: a.channelId,
      name: au.kind === "channel" ? au.name : null,
      dmWith: au.kind === "dm" ? au.with : null,
    });
  }
  return [...byId.values()];
}

/**
 * What a folder's row says it holds: its files, counted as the web counts them, or, when it only holds folders, their
 * names ("0 arquivos" over full folders reads as empty). `files` words the count.
 */
export function folderLine(
  folder: Pick<DriveFolder, "id" | "files">,
  folders: ReadonlyMap<string | null, DriveFolder[]>,
  files: (count: number) => string,
  locale: string,
): string {
  const inside = folder.files ? [] : foldersIn(folders, folder.id, locale);
  return inside.length > 0 ? inside.map((f) => f.name).join(", ") : files(folder.files ?? 0);
}

/** "Nome ↑", "Nome ↓" or the newest first. */
export type DriveOrder = "recent" | "name" | "nameDesc";

/** The rows in the chosen order (names by the person's language, accents aside). */
export function orderFiles<T extends { title?: string; name?: string | null; updatedAt: string }>(
  list: readonly T[],
  order: DriveOrder,
  locale: string,
  nameOf: (x: T) => string = (x) => x.title ?? x.name ?? "",
): T[] {
  const out = [...list];
  if (order === "recent") return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const cmp = new Intl.Collator(locale, { sensitivity: "base", numeric: true });
  out.sort((a, b) => cmp.compare(nameOf(a), nameOf(b)));
  return order === "nameDesc" ? out.reverse() : out;
}

/** "Sugeridos": the two files changed last, with a picture to show. */
export function suggestedFiles(list: readonly Artifact[], count = 2): Artifact[] {
  return [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, count);
}
