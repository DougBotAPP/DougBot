import { withoutTrailingSlashes } from "./server-url";

/**
 * A message's permalink, shared by the server (links agents write and tools return), the web ("Copiar link da
 * mensagem", the pill a pasted link becomes) and the phone (its sheet, its pill, its app links): a thread's reply opens
 * in its thread, every other message (a channel's, a DM's) in its conversation, at that message (`?m=`). A file's
 * link the same way (`filePath`, `parseFileLink`).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  const match = /^(https?:\/\/[^/?#]+)?(\/org\/[^?#]+)\?([^#]*)(#.*)?$/i.exec(href.trim());
  if (!match) return null;
  const [, origin, path = "", query = ""] = match;
  if (origin && !origins.some((o) => withoutTrailingSlashes(o).toLowerCase() === origin.toLowerCase())) return null;
  const parts = path.split("/").filter(Boolean);
  if (parts.length !== 4) return null;
  const [, orgId = "", kind, placeId = ""] = parts;
  const messageId = /(?:^|&)m=([^&]*)/.exec(query)?.[1] ?? "";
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
  const match = /^https?:\/\/[^/?#\\@]+(\/org\/([^/?#]+)(?:[/?#].*)?)$/i.exec(href.trim());
  const orgId = match?.[2]?.toLowerCase();
  if (!match || !orgId || !orgIds.some((id) => id.toLowerCase() === orgId)) return href;
  return `${withoutTrailingSlashes(server)}${match[1]}`;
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
  const match = /^(https?:\/\/[^/?#]+)?(\/[^?#]*)(?:\?([^#]*))?(#.*)?$/i.exec(href.trim());
  if (!match) return null;
  const [, origin, path = "", query = ""] = match;
  if (origin && !origins.some((o) => withoutTrailingSlashes(o).toLowerCase() === origin.toLowerCase())) return null;
  const param = (name: string) => new RegExp(`(?:^|&)${name}=([^&]*)`).exec(query)?.[1] ?? "";
  const app = /^\/org\/([^/]+)\/drive\/?$/.exec(path);
  const api = /^\/api\/app\/organizations\/([^/]+)\/artifacts\/([^/]+)\/(?:file|download)\/?$/.exec(path);
  const orgId = app?.[1] ?? api?.[1] ?? "";
  const artifactId = app ? param("artifact") : (api?.[2] ?? "");
  if (!UUID.test(orgId) || !UUID.test(artifactId)) return null;
  const version = Number(param(app ? "v" : "version"));
  return { orgId, artifactId, version: Number.isInteger(version) && version > 0 ? version : null };
}

export type LinkVerdict = "open" | "asks_access" | "broken" | "unchecked";

export interface LinkCheck {
  url: string;
  verdict: LinkVerdict;
  /** How many people in the conversation can't open a file on this server. */
  blocked?: number;
}

export const LINKS_CHECKED = 5;

/** First distinct links of the draft, without sentence punctuation. Stop once the request is full. */
export function linksToCheck(text: string): string[] {
  const links: string[] = [];
  const pattern = /https?:\/\/[^\s<>()"'`]+/gi;
  for (let hit = pattern.exec(text); hit; hit = pattern.exec(text)) {
    const url = hit[0].replace(/[.,;:!?)\]}]+$/, "");
    if (!links.includes(url)) links.push(url);
    if (links.length === LINKS_CHECKED) break;
  }
  return links;
}

/** File access is the same at every version. A local path works even when the app uses another server alias. */
export function driveFileOf(raw: string, origin?: string | null): Pick<FileLink, "orgId" | "artifactId"> | null {
  let path = raw;
  if (!raw.startsWith("/")) {
    if (!origin) return null;
    try {
      const url = new URL(raw);
      if (url.origin !== new URL(origin).origin || !/^https?:$/.test(url.protocol)) return null;
      path = url.pathname + url.search;
    } catch {
      return null;
    }
  }
  const link = parseFileLink(path);
  const legacy = link ? null : /^\/org\/([^/]+)\/drive\/([^/?#]+)(?:[/?#]|$)/i.exec(path);
  const orgId = link?.orgId ?? legacy?.[1] ?? "";
  const artifactId = link?.artifactId ?? legacy?.[2] ?? "";
  return UUID.test(orgId) && UUID.test(artifactId)
    ? { orgId: orgId.toLowerCase(), artifactId: artifactId.toLowerCase() }
    : null;
}
