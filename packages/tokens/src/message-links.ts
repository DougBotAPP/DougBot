/**
 * A message's permalink, shared by the server (links agents write and tools return), the web ("Copiar link da
 * mensagem", the pill a pasted link becomes) and the phone (its sheet, its pill, its app links): a thread's reply opens
 * in its thread, every other message (a channel's, a DM's) in its conversation, at that message (`?m=`). A file's
 * link the same way (`filePath`, `parseFileLink`).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MESSAGE_LINK_RE = /^(https?:\/\/[^/?#]+)?(\/org\/[^?#]+)\?([^#]*)(#.*)?$/i;
const MESSAGE_PARAM_RE = /(?:^|&)m=([^&]*)/;
const AT_SERVER_RE = /^https?:\/\/[^/?#\\@]+(\/org\/([^/?#]+)(?:[/?#].*)?)$/i;
const FILE_LINK_RE = /^(https?:\/\/[^/?#]+)?(\/[^?#]*)(?:\?([^#]*))?(#.*)?$/i;
const APP_DRIVE_RE = /^\/org\/([^/]+)\/drive\/?$/;
const API_ARTIFACT_RE = /^\/api\/app\/organizations\/([^/]+)\/artifacts\/([^/]+)\/(?:file|download)\/?$/;
const ARTIFACT_PARAM_RE = /(?:^|&)artifact=([^&]*)/;
const V_PARAM_RE = /(?:^|&)v=([^&]*)/;
const VERSION_PARAM_RE = /(?:^|&)version=([^&]*)/;

function stripTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return end === s.length ? s : s.slice(0, end);
}

function matchesOrigin(origin: string, origins: readonly string[]): boolean {
  if (origins.length === 0) return false;
  const lower = origin.toLowerCase();
  for (let i = 0; i < origins.length; i++) {
    if (stripTrailingSlashes(origins[i] as string).toLowerCase() === lower) return true;
  }
  return false;
}

export interface MessagePlace {
  id: string;
  channelId: string;
  /** The thread a reply is in; a thread's root (and any other message) has none. */
  threadId?: string | null;
}

/** `/org/<org>/c/<channel>?m=<id>`, or `/org/<org>/threads/<thread>?m=<id>` for a reply. */
export function messagePath(orgId: string, m: MessagePlace): string {
  return m.threadId && m.threadId !== m.id
    ? `/org/${orgId}/threads/${m.threadId}?m=${m.id}`
    : `/org/${orgId}/c/${m.channelId}?m=${m.id}`;
}

export interface MessageLink {
  orgId: string;
  messageId: string;
  /** One of the two: where the link opens. */
  channelId: string | null;
  threadId: string | null;
}

/**
 * A message permalink (`messagePath`) in `href`: a path, or a full address on one of `origins` (this server's). Null
 * for anything else, another server's address included.
 */
export function parseMessageLink(href: string, origins: readonly string[] = []): MessageLink | null {
  if (!href.includes("?") || !href.includes("m=") || (!href.includes("/c/") && !href.includes("/threads/"))) {
    return null;
  }
  const match = MESSAGE_LINK_RE.exec(href.trim());
  if (!match) return null;
  const [, origin, path = "", query = ""] = match;
  if (origin && !matchesOrigin(origin, origins)) return null;
  const parts = path.split("/").filter(Boolean);
  if (parts.length !== 4) return null;
  const [, orgId = "", kind, placeId = ""] = parts;
  const messageId = MESSAGE_PARAM_RE.exec(query)?.[1] ?? "";
  if (!UUID.test(orgId) || !UUID.test(placeId) || !UUID.test(messageId)) return null;
  if (kind === "c") return { orgId, messageId, channelId: placeId, threadId: null };
  if (kind === "threads") return { orgId, messageId, channelId: null, threadId: placeId };
  return null;
}

/**
 * `href` at this server's address when it is a page of one of the person's workspaces here (`/org/<id>/…`, an id no
 * other server has), whatever address it was written with: a server answers at several (its public one, the machine's
 * own, a private network's) and an agent writes the one it knows, so a page of this app would open in the browser,
 * outside it. Anything else comes back as it was.
 */
export function atThisServer(href: string, server: string, orgIds: readonly string[]): string {
  if (orgIds.length === 0 || !href.includes("://")) return href;
  const match = AT_SERVER_RE.exec(href.trim());
  const orgId = match?.[2]?.toLowerCase();
  if (!match || !orgId) return href;
  let found = false;
  for (let i = 0; i < orgIds.length; i++) {
    if ((orgIds[i] as string).toLowerCase() === orgId) {
      found = true;
      break;
    }
  }
  if (!found) return href;
  return `${stripTrailingSlashes(server)}${match[1]}`;
}

/** A file's address in the app (ADR 0157): the Drive with the file open, at a version when given. */
export function filePath(orgId: string, artifactId: string, version?: number | null): string {
  return `/org/${orgId}/drive?artifact=${artifactId}${version ? `&v=${version}` : ""}`;
}

export interface FileLink {
  orgId: string;
  artifactId: string;
  /** The version it names; null for the latest. */
  version: number | null;
}

/**
 * A file's link in `href`: the app's (`filePath`), or the API's address of its bytes or its download
 * (`/api/app/organizations/<org>/artifacts/<id>/file?version=…`, which a browser's downloads keep), as a path or a
 * full address on one of `origins` (this server's). Null for anything else.
 */
export function parseFileLink(href: string, origins: readonly string[] = []): FileLink | null {
  if (!href.includes("/drive") && !href.includes("/artifacts/")) return null;
  const match = FILE_LINK_RE.exec(href.trim());
  if (!match) return null;
  const [, origin, path = "", query = ""] = match;
  if (origin && !matchesOrigin(origin, origins)) return null;
  const app = APP_DRIVE_RE.exec(path);
  const api = app ? null : API_ARTIFACT_RE.exec(path);
  if (!app && !api) return null;
  const orgId = app?.[1] ?? api?.[1] ?? "";
  const artifactId = app ? (ARTIFACT_PARAM_RE.exec(query)?.[1] ?? "") : (api?.[2] ?? "");
  if (!UUID.test(orgId) || !UUID.test(artifactId)) return null;
  const rawVer = (app ? V_PARAM_RE : VERSION_PARAM_RE).exec(query)?.[1] ?? "";
  const version = rawVer ? Number(rawVer) : 0;
  return { orgId, artifactId, version: Number.isInteger(version) && version > 0 ? version : null };
}
