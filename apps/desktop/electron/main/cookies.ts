/**
 * The server windows' cookies, read and removed through Electron's sessions (the ones the server windows load their
 * pages in: the default one, and a partition of its own for a server on this computer's loopback that isn't the server
 * here, `sessions.ts`), so a server's sign-in there is what the app reads for that server's workspaces and sends with
 * its own requests. Nothing here waits on a window: a session answers on its own.
 *
 * Queries Electron's `cookies.get({ url })` scoped to the requested server/URL instead of dumping the entire cookie
 * jar, then applies `sentTo` / `cookieFor` on the returned subset so our matching rules (including loopback and
 * `__Host-` prefix checks) always hold.
 */
import { hasControl } from "./ids";
import { DEFAULT_PARTITION, partitionFor, sessionOf } from "./sessions";

/** A cookie as the rule reads it. */
export interface CookieEntry {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure?: boolean;
}

/** Filter passed to Electron's `session.cookies.get`. */
export interface CookieFilter {
  url?: string;
}

/** The part of Electron's `session.cookies` this uses. */
export interface CookieJar {
  get(filter: CookieFilter): Promise<CookieEntry[]>;
  remove(url: string, name: string): Promise<void>;
}

const jars = new Map<string, CookieJar>();

/** The jar the app reads: the default session's. Tests set a fake one. */
export function setCookieJar(next: CookieJar | null): void {
  setCookieJarFor(DEFAULT_PARTITION, next);
}

/** The jar of one partition's session (tests). */
export function setCookieJarFor(partition: string, next: CookieJar | null): void {
  if (next) jars.set(partition, next);
  else jars.delete(partition);
}

async function theJar(partition: string = DEFAULT_PARTITION): Promise<CookieJar | null> {
  // Fakes (tests): a partition given none reads the default one's, as one store for every server.
  const fake = jars.get(partition) ?? jars.get(DEFAULT_PARTITION);
  if (fake) return fake;
  try {
    // The default session's jar is `session.defaultSession.cookies`; a server's own partition's is that session's.
    if (partition === DEFAULT_PARTITION) {
      const { session } = await import("electron");
      return session.defaultSession.cookies as unknown as CookieJar;
    }
    return sessionOf(partition).cookies as unknown as CookieJar;
  } catch {
    return null;
  }
}

/** The partition whose jar holds `origin`'s sign-in; the default one when no origin is named. */
const partitionOfOrigin = (origin?: string | null): string => (origin ? partitionFor(origin) : DEFAULT_PARTITION);

/**
 * Cookies the session of `origin`'s pages keeps for `origin` (or the default session's full jar when none is named);
 * empty when there is no session (before Electron is ready, a test).
 */
export async function readAll(origin?: string | null): Promise<CookieEntry[]> {
  return readJar(partitionOfOrigin(origin), origin ?? undefined);
}

async function readJar(partition: string, url?: string): Promise<CookieEntry[]> {
  const cookies = await theJar(partition);
  if (!cookies) return [];
  try {
    return await cookies.get(url ? { url } : {});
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
export function sentTo(cookie: CookieEntry, url: URL): boolean {
  if (cookie.name.startsWith("__Host-")) {
    return (
      cookie.secure === true &&
      cookie.path === "/" &&
      cookie.domain?.toLowerCase() === url.hostname &&
      url.protocol === "https:"
    );
  }
  return cookieFor(cookie.domain, cookie.secure === true, cookie.path, url);
}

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
  const all = await readAll(url.href);
  return cookieHeader(all.filter((c) => sentTo(c, url)).map((c) => [c.name, c.value] as const));
}

/** The address a cookie answers to, for removing it. */
function cookieUrl(cookie: CookieEntry): string {
  const host = (cookie.domain ?? "").replace(/^\.+/, "");
  const shown = host.includes(":") ? `[${host}]` : host;
  return `${cookie.secure ? "https" : "http"}://${shown}${cookie.path || "/"}`;
}

/** Removes the cookies that `gone` picks, from the session of `origin`'s pages (the default one when none is named). */
export async function removeWhere(gone: (cookie: CookieEntry) => boolean, origin?: string | null): Promise<void> {
  const partition = partitionOfOrigin(origin);
  const cookies = await theJar(partition);
  if (!cookies) return;
  for (const cookie of await readJar(partition, origin ?? undefined)) {
    if (!gone(cookie)) continue;
    try {
      await cookies.remove(cookieUrl(cookie), cookie.name);
    } catch {
      // A cookie that won't go stays; the next sign-in replaces it.
    }
  }
}

/**
 * The cookies that go with requests to `origin` go, from the session its pages use: its sign-in there ends. Cookies
 * are per host, not per port: in the default session they are also every other server's on the same host.
 */
export async function dropForOrigin(origin: string): Promise<void> {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return;
  }
  await removeWhere((cookie) => sentTo(cookie, url), url.origin);
}
