/**
 * The main window's cookies, read and removed through Electron's session (the one the main window and its cover load
 * their pages in: the default one), so a server's sign-in there is what the app reads for that server's workspaces
 * and sends with its own requests. Nothing here waits on a window: the session answers on its own.
 *
 * Which cookies go with a request to a server is `cookieFor`'s rule, the browser's, enough for our servers; Electron's
 * own `cookies.get({ url })` is not asked, so the server on this computer (`http://127.0.0.1:4310`) is matched the
 * way the app has always matched it.
 */
import { hasControl } from "./ids";

/** A cookie as the rule reads it. */
export interface CookieEntry {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure?: boolean;
}

/** The part of Electron's `session.cookies` this uses. */
export interface CookieJar {
  get(filter: Record<string, never>): Promise<CookieEntry[]>;
  remove(url: string, name: string): Promise<void>;
}

let jar: CookieJar | null = null;

/** The jar the app reads: the default session's. Tests set a fake one. */
export function setCookieJar(next: CookieJar | null): void {
  jar = next;
}

async function theJar(): Promise<CookieJar | null> {
  if (jar) return jar;
  try {
    const { session } = await import("electron");
    return session.defaultSession.cookies as unknown as CookieJar;
  } catch {
    return null;
  }
}

/** Every cookie the window keeps; empty when there is no session (before Electron is ready, a test). */
export async function readAll(): Promise<CookieEntry[]> {
  const cookies = await theJar();
  if (!cookies) return [];
  try {
    return await cookies.get({});
  } catch {
    return [];
  }
}

/** Whether `hostname` (a URL's) is this computer's own: `localhost` or a loopback address. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  if (host === "localhost" || host === "::1") return true;
  const parts = host.split(".");
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255) && parts[0] === "127";
}

/** Whether `hostname` is an IP address (v4 or v6), which never takes a parent domain's cookie. */
function isIpHost(hostname: string): boolean {
  const host = hostname.replace(/^\[/, "").replace(/\]$/, "");
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

/**
 * The browser's rule, enough for our servers: the same host (an IP address too) or a parent domain the cookie names
 * (".example.com"), a path the request's starts with, and a secure cookie only over https or on this computer.
 */
export function cookieFor(domain: string | undefined, secure: boolean, path: string | undefined, url: URL): boolean {
  if (!url.hostname || !domain) return false;
  const host = url.hostname.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  const wanted = domain.replace(/^\.+/, "").toLowerCase();
  const hostOk = host === wanted || (!isIpHost(url.hostname) && host.endsWith(`.${wanted}`));
  const here = isLoopbackHost(url.hostname);
  const secureOk = !secure || url.protocol === "https:" || here;
  const pathOk = !path || url.pathname.startsWith(path);
  return hostOk && secureOk && pathOk;
}

/** Whether the window's cookie goes with a request to `url`. */
export const sentTo = (cookie: CookieEntry, url: URL): boolean =>
  cookieFor(cookie.domain, cookie.secure === true, cookie.path, url);

/** The `Cookie` header for a server from the window's cookies for it. */
export function cookieHeader(cookies: Iterable<readonly [string, string]>): string {
  const pairs: string[] = [];
  for (const [name, value] of cookies) {
    if (!name || hasControl(`${name}${value}`) || `${name}${value}`.includes(";")) continue;
    pairs.push(`${name}=${value}`);
  }
  return pairs.join("; ");
}

/** The `Cookie` header the window's session sends to `url` (empty when it has none there). */
export async function cookiesHeaderFor(url: URL): Promise<string> {
  const all = await readAll();
  return cookieHeader(all.filter((c) => sentTo(c, url)).map((c) => [c.name, c.value] as const));
}

/** The address a cookie answers to, for removing it. */
function cookieUrl(cookie: CookieEntry): string {
  const host = (cookie.domain ?? "").replace(/^\.+/, "");
  const shown = host.includes(":") ? `[${host}]` : host;
  return `${cookie.secure ? "https" : "http"}://${shown}${cookie.path || "/"}`;
}

/** Removes the window's cookies that `gone` picks. */
export async function removeWhere(gone: (cookie: CookieEntry) => boolean): Promise<void> {
  const cookies = await theJar();
  if (!cookies) return;
  for (const cookie of await readAll()) {
    if (!gone(cookie)) continue;
    try {
      await cookies.remove(cookieUrl(cookie), cookie.name);
    } catch {
      // A cookie that won't go stays; the next sign-in replaces it.
    }
  }
}

/** The window's cookies that go with requests to `origin` go: its sign-in there ends. Cookies are per host, not per port. */
export async function dropForOrigin(origin: string): Promise<void> {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return;
  }
  await removeWhere((cookie) => sentTo(cookie, url));
}
