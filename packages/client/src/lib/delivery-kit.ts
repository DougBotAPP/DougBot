import { wordPrefix } from "@dougbot/ui/clip";
import type { ArtifactKind } from "../api/types";

/*
 * The delivery kit: what a file an agent made is called when it leaves DougBot, and the approved versions of a
 * conversation's deliveries taken home in one go (a ZIP on a computer, the gallery in order on a phone). Pure rules
 * shared by the web and the phone; the bytes are fetched by each app.
 */

/** Content types and the extension a file of that type gets. The first of a type's list is the one written. */
const TYPE_EXTENSIONS: Record<string, string[]> = {
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg", "jpe"],
  "image/webp": ["webp"],
  "image/gif": ["gif"],
  "image/svg+xml": ["svg"],
  "image/avif": ["avif"],
  "image/heic": ["heic"],
  "image/heif": ["heif"],
  "image/bmp": ["bmp"],
  "image/tiff": ["tif", "tiff"],
  "video/mp4": ["mp4", "m4v"],
  "video/x-m4v": ["m4v"],
  "video/quicktime": ["mov"],
  "video/webm": ["webm"],
  "audio/mpeg": ["mp3"],
  "audio/mp4": ["m4a"],
  "audio/x-m4a": ["m4a"],
  "audio/wav": ["wav"],
  "audio/x-wav": ["wav"],
  "audio/ogg": ["ogg", "oga"],
  "audio/webm": ["weba", "webm"],
  "application/pdf": ["pdf"],
  "application/zip": ["zip"],
  "application/json": ["json"],
  "text/plain": ["txt"],
  "text/markdown": ["md", "markdown"],
  "text/csv": ["csv"],
  "text/html": ["html", "htm"],
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ["docx"],
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ["xlsx"],
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ["pptx"],
};

/** What a kind that isn't an uploaded file is saved as (the same as `fileName` in `artifacts.ts`). */
const KIND_EXTENSION: Partial<Record<ArtifactKind, string>> = {
  document: "docx",
  table: "csv",
  diff: "patch",
  diagram: "mmd",
  html: "html",
  block: "html",
  poll: "json",
  choices: "json",
  spreadsheet: "xlsx",
  slides: "pptx",
  canvas: "json",
};

/** A name's extension, lower case, without the dot ("Logo.PNG" → "png"); null without one. */
export function extensionOfName(name: string): string | null {
  const m = /\.([a-z0-9]{1,8})$/i.exec(name.trim());
  return m?.[1] ? m[1].toLowerCase() : null;
}

/**
 * The extension a download gets: the asked format first, then the original name's when it agrees with the content
 * type (a ".jpeg" stays one), then the content type's, then the original name's, then the kind's.
 */
export function deliveryExtension(input: {
  kind: ArtifactKind;
  fileName?: string | null | undefined;
  contentType?: string | null | undefined;
  format?: string | null | undefined;
}): string {
  if (input.format) return input.format.toLowerCase();
  const fromName = input.fileName ? extensionOfName(input.fileName) : null;
  const type = (input.contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const known = Object.hasOwn(TYPE_EXTENSIONS, type) ? TYPE_EXTENSIONS[type] : undefined;
  if (known) return fromName && known.includes(fromName) ? fromName : (known[0] ?? "bin");
  if (fromName) return fromName;
  return KIND_EXTENSION[input.kind] ?? "bin";
}

/**
 * A name that says nothing of what the file is: what tools and cameras write by themselves ("image.png", "output (2)",
 * "IMG_2041", "generated-image-3", "file", a hash or an id, a number alone).
 */
export function isGenericName(stem: string): boolean {
  const s = stem
    .trim()
    .toLowerCase()
    .replace(/\s*\(\d+\)$/, "")
    .replace(/[-_ ]?(copy|copia|cópia)$/, "");
  if (!s) return true;
  if (/^[\d\s._-]+$/.test(s)) return true;
  // Hashes and ids: 12+ hex characters, or a uuid.
  if (/^[0-9a-f]{12,}$/.test(s.replace(/[-_]/g, ""))) return true;
  if (/^(img|dsc|dscn|pxl|mvimg|vid|screenshot|screen[ _-]?shot|captura de tela|photo|foto)[\s_-]*[\d\s._-]*$/.test(s))
    return true;
  return /^(image|imagem|img|picture|pic|photo|foto|file|arquivo|download|output|out|result|resultado|untitled|sem[ _-]?t[ií]tulo|generated|generated[ _-]?image|gen|render|video|vídeo|clip|audio|áudio|document|documento|doc|export|final|new|novo|temp|tmp|blob|asset)([\s_-]*\d*)*$/.test(
    s,
  );
}

/** Characters no file system takes, control characters, dots at either end, runs of spaces; at most `max` long. */
export function cleanStem(text: string, max = 90): string {
  const cleaned = text
    .normalize("NFC")
    .replace(/\p{Cc}/gu, "")
    .replace(/[/\\:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s-]+/, "")
    .replace(/[.\s-]+$/, "");
  return wordPrefix(cleaned, max, max * 0.6).replace(/[.\s-]+$/, "");
}

/** A title without a trailing extension it carries ("Relatório.pdf" → "Relatório") or a version it names ("Logo v2"). */
function bareTitle(title: string): string {
  return title
    .trim()
    .replace(/\.[a-z0-9]{2,5}$/i, "")
    .replace(/[\s_-]+(v|vers[aã]o|version)\s*\d+$/i, "")
    .trim();
}

export interface DeliveryNameInput {
  /** The file's title in DougBot. */
  title: string;
  kind: ArtifactKind;
  /** An uploaded file's own name (`report.pdf`), when it has one. */
  fileName?: string | null | undefined;
  contentType?: string | null | undefined;
  /** A converted copy asked for ("pdf", "docx"…): its extension wins. */
  format?: string | null | undefined;
  /** The version downloaded, and the newest there is: "v2" is written when the file has more than one. */
  version?: number | undefined;
  latest?: number | undefined;
  /** An agent made it: its tool's name gives way to the title. A person's upload keeps the name it came with. */
  madeByAgent: boolean;
  /** Words for a file whose title and name both say nothing: the conversation, a version's note. */
  context?: string | null | undefined;
  /** The last resort, in the reader's language ("entrega"). */
  fallback: string;
}

/**
 * An uploaded file listed without its content (the Drive's list, its "Download" menu) carries neither its name nor its
 * type, and would leave as ".bin": its title, which an upload takes from the file's name ("report.pdf"), still has the
 * extension. Only for an uploaded file, and only when nothing better came.
 */
function uploadNameFromTitle(input: DeliveryNameInput): string | null {
  if (input.kind !== "file" || input.fileName || input.contentType || input.format) return null;
  // A short one with a letter in it: "Relatório 12.2026" and "Plano v. final" name no format.
  const ext = extensionOfName(input.title);
  return ext && /^(?=.*[a-z])[a-z0-9]{2,5}$/.test(ext) ? input.title.trim() : null;
}

/**
 * The name a file leaves DougBot with. A file an agent made goes by what it is (its title, else the original name when
 * that says something, else the context), with "v2" when it has versions and the extension its content really has.
 * A person's own upload keeps its name, its extension put right. The stored file is never renamed: this is only the
 * copy's name.
 */
export function deliveryFileName(input: DeliveryNameInput): string {
  const ext = deliveryExtension({ ...input, fileName: input.fileName ?? uploadNameFromTitle(input) });
  const original = input.fileName?.trim() ?? "";
  const originalStem = original.replace(/\.[a-z0-9]{1,8}$/i, "");
  // "v1" too once a file has a second version: the two copies never read as the same file.
  const shown = input.version ?? input.latest;
  const v = shown && Math.max(input.latest ?? 0, shown) > 1 ? ` v${shown}` : "";
  if (!input.madeByAgent && originalStem && !isGenericName(originalStem)) {
    // A person's own file: its name as sent, only its extension put right (and the version when there are several).
    return `${cleanStem(originalStem)}${v}.${ext}`;
  }
  const candidates = [bareTitle(input.title), originalStem, bareTitle(input.context ?? "")];
  const stem = candidates.map((c) => cleanStem(c)).find((c) => c && !isGenericName(c)) ?? cleanStem(input.fallback);
  return `${stem || "file"}${v}.${ext}`;
}

/**
 * Names made unique in one folder, whatever their case ("Logo.png", "Logo (2).png"): nothing in the kit overwrites
 * another of its files.
 */
export function uniqueNames(names: string[]): string[] {
  const taken = new Set<string>();
  const next = new Map<string, number>();
  return names.map((name) => {
    const key = name.toLowerCase();
    if (!taken.has(key)) {
      taken.add(key);
      return name;
    }
    const ext = extensionOfName(name);
    const stem = ext ? name.slice(0, -(ext.length + 1)) : name;
    const numbered = (n: number) => `${stem} (${n})${ext ? `.${ext}` : ""}`;
    // Lowercase the numbered form: inserting a space can change a Greek final sigma.
    const family = numbered(2).toLowerCase();
    let n = next.get(family) ?? 2;
    let candidate = numbered(n);
    while (taken.has(candidate.toLowerCase())) candidate = numbered(++n);
    next.set(family, n + 1);
    taken.add(candidate.toLowerCase());
    return candidate;
  });
}

/** An approved version of one of a conversation's deliveries, as the server lists them. */
export interface ApprovedDelivery {
  artifactId: string;
  title: string;
  kind: ArtifactKind;
  version: number;
  /** The newest version of the file. */
  latest: number;
  fileName: string | null;
  contentType: string | null;
  size: number;
  /** An agent made the file. */
  madeByAgent: boolean;
  /** When this version was delivered: the kit's order. */
  deliveredAt: string;
  approvedAt: string;
  approvedBy: { id: string; name: string };
  /** The version's note ("Fundo azul"). */
  note: string | null;
}

/** Where a file of the kit goes on a phone: its photos in order, or the share sheet (Arquivos, other apps). */
export type KitPlace = "gallery" | "share";

export interface KitFile {
  item: ApprovedDelivery;
  /** Its place in the delivery's order, from 1. */
  index: number;
  /** "01 - Logo Acme v2.png": its name in the ZIP's folder, numbered so a folder sorts as it was delivered. */
  path: string;
  /** Its name alone, for a phone's copy. */
  name: string;
  place: KitPlace;
}

/** A picture or a clip the phone's gallery takes as it is; the rest go through the share sheet. */
export function kitPlace(contentType: string | null | undefined, kind: ArtifactKind): KitPlace {
  if (kind !== "file") return "share";
  const type = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (/^image\/(png|jpeg|gif|webp|heic|heif)$/.test(type)) return "gallery";
  if (/^video\/(mp4|quicktime)$/.test(type)) return "gallery";
  return "share";
}

/**
 * The kit to take home: only approved versions (never a version merely shown or the newest one by default), in the
 * order they were delivered (then title, then version), each file numbered and named, in one folder named after the
 * conversation. Two approved versions of one file both go, each with its "v".
 */
export function approvedKit(
  items: readonly (ApprovedDelivery & { approved?: boolean })[],
  words: { folder: string; fallback: string },
): { folder: string; files: KitFile[] } {
  const approved = items
    .filter((i) => i.approved !== false && Boolean(i.approvedAt))
    .sort(
      (a, b) =>
        a.deliveredAt.localeCompare(b.deliveredAt) ||
        a.title.localeCompare(b.title) ||
        a.artifactId.localeCompare(b.artifactId) ||
        a.version - b.version,
    );
  const width = Math.max(2, String(approved.length).length);
  const names = uniqueNames(
    approved.map((item) =>
      deliveryFileName({
        title: item.title,
        kind: item.kind,
        fileName: item.fileName,
        contentType: item.contentType,
        version: item.version,
        latest: item.latest,
        madeByAgent: item.madeByAgent,
        context: item.note,
        fallback: words.fallback,
      }),
    ),
  );
  const folder = cleanStem(words.folder, 80) || cleanStem(words.fallback) || "kit";
  return {
    folder,
    files: approved.map((item, i) => {
      const index = i + 1;
      const name = names[i] ?? `${index}`;
      return {
        item,
        index,
        name,
        path: `${folder}/${String(index).padStart(width, "0")} - ${name}`,
        place: kitPlace(item.contentType, item.kind),
      };
    }),
  };
}

/** The ZIP's own name: the folder's, so the archive and what it opens into read the same. */
export const kitArchiveName = (folder: string) => `${folder}.zip`;
