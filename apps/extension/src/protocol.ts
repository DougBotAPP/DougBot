/**
 * What the side panel and the DougBot site say to each other (docs/adr/doug-0078-browser-extension.md), and the
 * checks on both ends. Pure: no `chrome.*`, so it is tested as it is.
 *
 * The site is the server's app in a frame (`?surface=extension`); every message carries `doug-extension: 1` and is
 * taken only from the frame's own window at the server's origin (the panel's side) or from the parent extension page
 * (the site's side, `apps/web/src/lib/extension.ts`).
 */

export const TAG = "doug-extension";

export interface PageRead {
  url: string;
  title: string;
  selection?: string;
  text?: string;
}

/** The longest of each field the panel sends: the server cuts to the same (`PAGE_LIMITS` in the engine). */
export const PAGE_MAX = { url: 2048, title: 300, selection: 4000, text: 30_000 } as const;

export type FromSite =
  | { type: "ready" }
  | { type: "read-page" }
  | { type: "open"; url: string }
  /** An agent's call to act in the person's tabs (docs/adr/doug-0079-person-browser.md); `call` is checked by `callOf`. */
  | { type: "tab-call"; id: string; call: unknown }
  | { type: "tab-link?" };

/** A message from the site, or null for anything else (another frame, another shape, an address that isn't web). */
export function siteMessage(data: unknown): FromSite | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (d[TAG] !== 1) return null;
  if (d.type === "ready" || d.type === "read-page" || d.type === "tab-link?") return { type: d.type };
  if (d.type === "tab-call") {
    return typeof d.id === "string" && /^[0-9a-f-]{36}$/i.test(d.id)
      ? { type: "tab-call", id: d.id, call: d.call }
      : null;
  }
  if (d.type === "open") {
    const url = webUrl(d.url);
    return url ? { type: "open", url } : null;
  }
  return null;
}

/** An http or https address as the URL parser writes it, or null. */
export function webUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > PAGE_MAX.url) return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * The server's origin from what the person typed: "dougbot.app", "https://dougbot.app/org/x" and
 * "http://localhost:3000" all work; a bare host is https unless it is this computer. Null when it isn't an address.
 */
export function serverOrigin(typed: string): string | null {
  const raw = typed.trim();
  if (!raw) return null;
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(raw);
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `${local ? "http" : "https"}://${raw}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!url.hostname.includes(".") && !/^localhost$/i.test(url.hostname) && !url.hostname.startsWith("[")) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

/** The host-permission pattern for an origin (Chrome's match pattern: no port in it). */
export function originPattern(origin: string): string {
  const url = new URL(origin);
  return `${url.protocol}//${url.hostname}/*`;
}

/** What the site gets of a tab: an http or https page only, its title cut. */
export function tabInfo(tab: { url?: string; title?: string } | undefined): { url: string; title: string } | null {
  const url = webUrl(tab?.url);
  if (!url) return null;
  return { url, title: (tab?.title || new URL(url).host).slice(0, PAGE_MAX.title) };
}

/** A page as read in the tab, every field cut to its limit; null when the tab wasn't a web page. */
export function cleanRead(value: unknown): PageRead | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const url = webUrl(v.url);
  if (!url) return null;
  const str = (x: unknown, max: number) => (typeof x === "string" && x.trim() ? x.trim().slice(0, max) : undefined);
  const selection = str(v.selection, PAGE_MAX.selection);
  const text = str(v.text, PAGE_MAX.text);
  return {
    url,
    title: str(v.title, PAGE_MAX.title) ?? new URL(url).host,
    ...(selection ? { selection } : {}),
    ...(text ? { text } : {}),
  };
}
