/**
 * A Google Docs, Sheets or Slides link in a message, offered to open beside the conversation in Google's own editor
 * (docs/adr/doug-0233-google-docs-edits.md). Those three only: a form or a page published to the web isn't one.
 */

/** Cards under one message, at most: a list of links stays a list. */
export const GOOGLE_DOC_CARDS_MAX = 3;

/** The editor a file opens in, as its address names it. */
export type GoogleFileKind = "document" | "spreadsheets" | "presentation";

export interface GoogleFileLink {
  kind: GoogleFileKind;
  documentId: string;
  /** A document's tab; null for the others. */
  tabId: string | null;
  /** Which of the browser's Google accounts the link names (`/u/1/`, `authuser=1`), when it does. */
  account: number | null;
  /** The address as written. */
  url: string;
}

/** `/document/d/e/2PACX…` is a page published to the web: `e` is too short to be an id. */
const FILE = /^\/(?:a\/[^/]+\/)?(document|spreadsheets|presentation)\/(?:u\/(\d{1,2})\/)?d\/([\w-]{10,200})(?:\/|$)/;

function parsed(raw: string): { url: URL; path: RegExpExecArray } | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.host.toLowerCase() !== "docs.google.com" || url.username || url.password) {
    return null;
  }
  const path = FILE.exec(url.pathname);
  return path ? { url, path } : null;
}

/** The file an address points at, or null for anything that isn't one. */
export function googleFileLinkOf(raw: string): GoogleFileLink | null {
  const at = parsed(raw);
  if (!at) return null;
  const kind = at.path[1] as GoogleFileKind;
  const account = at.path[2] ?? at.url.searchParams.get("authuser");
  return {
    kind,
    documentId: at.path[3] as string,
    tabId: kind === "document" ? at.url.searchParams.get("tab")?.trim() || null : null,
    account: account !== null && /^\d{1,2}$/.test(account) ? Number(account) : null,
    url: raw,
  };
}

/** Where in the file the link points, per kind: the rest of its query (`usp`, `ouid`…) is dropped. */
const PLACE: Record<GoogleFileKind, readonly string[]> = {
  document: ["tab", "heading", "bookmark"],
  spreadsheets: ["gid", "range"],
  presentation: ["slide"],
};

/**
 * The file's own editor, to show in a frame as one of the browser's Google accounts (0 is the first): always `/edit`,
 * at the place the link points to, with the key an old shared link needs. Null when `raw` isn't such a file.
 */
export function googleEditorUrl(raw: string, account: number): string | null {
  const at = parsed(raw);
  if (!at) return null;
  const kind = at.path[1] as GoogleFileKind;
  const hash = new URLSearchParams(at.url.hash.slice(1));
  const query = new URLSearchParams();
  const place = new URLSearchParams();
  for (const key of PLACE[kind]) {
    const inHash = hash.get(key);
    const value = inHash ?? at.url.searchParams.get(key);
    if (value === null) continue;
    // Docs reads its tab from the query; Sheets and Slides read their place from the hash too.
    if (key === "tab") query.set(key, value);
    else place.set(key, value);
  }
  const resourceKey = at.url.searchParams.get("resourcekey");
  if (resourceKey) query.set("resourcekey", resourceKey);
  query.set("authuser", String(account));
  // `:` and `!` stay readable: Sheets writes `range=A1:B2` this way.
  const h = place.size > 0 ? `#${place.toString().replaceAll("%3A", ":").replaceAll("%21", "!")}` : "";
  return `https://docs.google.com/${kind}/d/${at.path[3]}/edit?${query}${h}`;
}

/** The place in a sheet or presentation a link points to (`gid=…`, `slide=…`); null when it names none. */
export function googlePlaceOf(raw: string | null): string | null {
  if (!raw || googleFileLinkOf(raw)?.kind === "document") return null;
  return googleEditorUrl(raw, 0)?.split("#")[1] ?? null;
}

/** Code in a message is text someone wrote out, never a link to open. */
const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;
const ADDRESS = /https:\/\/docs\.google\.com\/[^\s<>()[\]"'`]+/gi;

// . , ; : ! ? * _
function trimTrailingPunct(value: string): string {
  let end = value.length;
  while (end > 0) {
    const c = value.charCodeAt(end - 1);
    if (c !== 46 && c !== 44 && c !== 59 && c !== 58 && c !== 33 && c !== 63 && c !== 42 && c !== 95) break;
    end--;
  }
  return end === value.length ? value : value.slice(0, end);
}

/** The files a message links to, each once, in order, at most `GOOGLE_DOC_CARDS_MAX`. */
export function googleFileLinksIn(body: string | null | undefined): GoogleFileLink[] {
  if (!body?.includes("docs.google.com/")) return [];
  const seen = new Set<string>();
  const out: GoogleFileLink[] = [];
  const text = body.includes("`") ? body.replace(CODE, " ") : body;
  for (const match of text.matchAll(ADDRESS)) {
    const link = googleFileLinkOf(trimTrailingPunct(match[0]));
    if (!link || seen.has(link.documentId)) continue;
    seen.add(link.documentId);
    out.push(link);
    if (out.length >= GOOGLE_DOC_CARDS_MAX) break;
  }
  return out;
}

/** A Google Docs, Sheets or Slides file open beside the conversation when a message was sent (`meta.googleFile`). */
export interface OpenGoogleFile {
  url: string;
  kind: GoogleFileKind;
  documentId: string;
  title?: string;
}

const cleanTitle = (raw: unknown): string | undefined => {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, 200);
  return trimmed || undefined;
};

/** `meta.googleFile` read back safely, or null when missing or not a valid Google file link. */
export function openGoogleFileOf(meta: Record<string, unknown> | null | undefined): OpenGoogleFile | null {
  const raw = meta?.googleFile;
  if (!raw || typeof raw !== "object") return null;
  const { url, title } = raw as { url?: unknown; title?: unknown };
  if (typeof url !== "string") return null;
  const link = googleFileLinkOf(url);
  if (!link) return null;
  const named = cleanTitle(title);
  return { url: link.url, kind: link.kind, documentId: link.documentId, ...(named ? { title: named } : {}) };
}
