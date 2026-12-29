/**
 * What the side panel and the DougBot site say to each other (docs/adr/doug-0078-browser-extension.md,
 * docs/adr/doug-0087-browser-annotation-mode.md), and the checks on both ends. Pure: no `chrome.*`, so it is tested
 * as it is.
 *
 * The site is the server's app in a frame (`?surface=extension`); every message carries `doug-extension: 1` and is
 * taken only from the frame's own window at the server's origin (the panel's side) or from the parent extension page
 * (the site's side, `apps/web/src/lib/extension.ts`).
 */

import { PAGE_LIMITS as PAGE_MAX, pinIndex, pinNote, webUrl } from "@dougbot/tokens/page-ref";

export {
  cleanAnnotation,
  cleanAnnotations,
  cleanRead,
  cleanViewport,
  type PageAnnotation,
  type PageAnnotationFramework,
  type PageAnnotationRect,
  type PageRef as PageRead,
  type PageViewport,
  tabInfo,
} from "@dougbot/tokens/page-ref";
export { PAGE_MAX, webUrl };

export const TAG = "doug-extension";

export type FromSite =
  | { type: "ready" }
  | { type: "read-page" }
  | { type: "open"; url: string }
  /** An agent's call to act in the person's tabs (docs/adr/doug-0079-person-browser.md); `call` is checked by `callOf`. */
  | { type: "tab-call"; id: string; call: unknown }
  | { type: "tab-link?" }
  /** Visual annotation mode (docs/adr/doug-0087-browser-annotation-mode.md). */
  | { type: "annotate-start" }
  | { type: "annotate-stop" }
  | { type: "annotate-remove"; index: number }
  | { type: "annotate-note"; index: number; note: string }
  | { type: "annotate-capture" };

const TAB_CALL_ID = /^[0-9a-f-]{36}$/i;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/** A message from the site, or null for anything else (another frame, another shape, an address that isn't web). */
export function siteMessage(data: unknown): FromSite | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (d[TAG] !== 1) return null;
  if (
    d.type === "ready" ||
    d.type === "read-page" ||
    d.type === "tab-link?" ||
    d.type === "annotate-start" ||
    d.type === "annotate-stop" ||
    d.type === "annotate-capture"
  ) {
    return { type: d.type };
  }
  if (d.type === "annotate-remove") {
    return pinIndex(d.index) ? { type: "annotate-remove", index: d.index } : null;
  }
  if (d.type === "annotate-note") {
    return pinIndex(d.index) && typeof d.note === "string"
      ? { type: "annotate-note", index: d.index, note: pinNote(d.note) }
      : null;
  }
  if (d.type === "tab-call") {
    return typeof d.id === "string" && d.id.length === 36 && TAB_CALL_ID.test(d.id)
      ? { type: "tab-call", id: d.id, call: d.call }
      : null;
  }
  if (d.type === "open") {
    const url = webUrl(d.url);
    return url ? { type: "open", url } : null;
  }
  return null;
}

/**
 * A host on the person's own network, where a self-hosted server usually runs without https (docs/adr/doug-0078-browser-extension.md,
 * addendum 2026-12-16):
 * this computer, a private or Tailscale address, a `.local`/`.lan`/`.internal`/`.home.arpa` name, or one word.
 */
export function localNetworkHost(hostname: string): boolean {
  let host = hostname.toLowerCase();
  if (host.charCodeAt(0) === 91) host = host.slice(1);
  if (host.charCodeAt(host.length - 1) === 93) host = host.slice(0, -1);
  if (host === "localhost" || host === "::1" || (!host.includes(".") && !host.includes(":"))) return true;
  if (host.endsWith(".local") || host.endsWith(".lan") || host.endsWith(".internal") || host.endsWith(".home.arpa")) {
    return true;
  }
  const ip = IPV4.exec(host);
  if (!ip) return false;
  const a = Number(ip[1]);
  const b = Number(ip[2]);
  return (
    a === 10 ||
    a === 127 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/**
 * The server's origins to try for what the person typed, the likelier first: with a scheme, that one alone; without,
 * https alone for a public name (never plain http on the internet unless the person typed it), and http first then https
 * on the person's own network (a self-hosted server on `192.168.0.10:3000`). "dougbot.app", "https://dougbot.app/org/x" and "doug:3000" work; one
 * word with no port ("doug") is no address.
 */
export function serverCandidates(typed: string): string[] {
  const raw = typed.trim();
  if (!raw) return [];
  const schemed = HAS_SCHEME.test(raw);
  let url: URL;
  try {
    url = new URL(schemed ? raw : `https://${raw}`);
  } catch {
    return [];
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return [];
  const oneWord = !url.hostname.includes(".") && !url.hostname.startsWith("[") && url.hostname !== "localhost";
  if (oneWord && !url.port) return [];
  if (schemed) return [url.origin];
  if (!localNetworkHost(url.hostname)) return [url.origin];
  const plainOrigin = url.port === "80" ? `http://${url.hostname}` : `http://${url.host}`;
  return [plainOrigin, url.origin];
}

/** The server's origin from what the person typed: the likelier of `serverCandidates`. Null when it isn't an address. */
export function serverOrigin(typed: string): string | null {
  return serverCandidates(typed)[0] ?? null;
}

/** The host-permission pattern for an origin (Chrome's match pattern: no port in it). */
export function originPattern(origin: string): string {
  const url = new URL(origin);
  return `${url.protocol}//${url.hostname}/*`;
}
