/**
 * How a link opens on the phone (docs/adr/doug-0057-redesign-vidro-celular.md, "Links that open apps"): pure, so the
 * routing table, the Maps conversion and the opening's decisions are unit-tested; `open-link.ts` gives them the
 * system's calls.
 *
 * - `app`: a site whose links belong in its own app (Instagram, YouTube, WhatsApp, Spotify, Google Docs…): the system
 *   opens it, and its universal link or app link hands it to the installed app, else to Safari or Chrome.
 * - `maps`: Google Maps: on an iPhone the Google Maps app when it is installed, else the same place in Apple Maps; on
 *   Android the system (its Maps app takes the link).
 * - `browser`: any other web page, in the in-app browser.
 * - `system`: a link of another kind (`mailto:`, `tel:`, an app's own scheme): the system.
 * - `none`: what must never open (`javascript:`, `data:`, `file:`, an address that doesn't parse).
 */

/**
 * One site whose links open in its app: its host (and every subdomain of it), and the paths that count, if not all.
 * `google.*` and `maps.google.*` are Google in any country (google.com.br, google.de, google.co.uk…).
 */
export interface AppLinkSite {
  host: string;
  /** Only links whose path starts with this ("/maps" of google.com). */
  path?: string;
  /** Google Maps: its own way on an iPhone (the app when installed, else Apple Maps). */
  maps?: true;
}

/** The sites whose links open in their own app. One list: add a site here, and its test. */
export const APP_LINK_SITES: readonly AppLinkSite[] = [
  { host: "instagram.com" },
  { host: "tiktok.com" },
  { host: "youtube.com" },
  { host: "youtu.be" },
  { host: "linkedin.com" },
  { host: "wa.me" },
  { host: "api.whatsapp.com" },
  // A WhatsApp group's invitation.
  { host: "chat.whatsapp.com" },
  { host: "open.spotify.com" },
  { host: "x.com" },
  { host: "twitter.com" },
  { host: "maps.google.*", maps: true },
  { host: "google.*", path: "/maps", maps: true },
  { host: "goo.gl", path: "/maps", maps: true },
  { host: "maps.app.goo.gl", maps: true },
  { host: "waze.com" },
  { host: "maps.apple.com" },
  { host: "docs.google.com" },
  { host: "sheets.google.com" },
  { host: "slides.google.com" },
  { host: "drive.google.com" },
  { host: "notion.so" },
  { host: "figma.com" },
  { host: "facebook.com" },
  { host: "threads.net" },
  { host: "pinterest.com" },
];

export type LinkRoute = "app" | "maps" | "browser" | "system" | "none";

/** Schemes that never open, whatever wrote them. */
const NEVER = new Set(["javascript:", "data:", "file:", "about:", "blob:", "vbscript:"]);

/** Google's domain in any country: google.com, google.de, google.com.br, google.co.uk (and their subdomains). */
const GOOGLE = /^(?:[a-z0-9-]+\.)*google\.(?:[a-z]{2,3}|com?\.[a-z]{2})$/;
const MAPS_GOOGLE = /^maps\.google\.(?:[a-z]{2,3}|com?\.[a-z]{2})$/;

const SITES_BY_HOST = new Map<string, AppLinkSite[]>();
let GOOGLE_MAPS_SITE: AppLinkSite | null = null;
let GOOGLE_PATH_MAPS_SITE: AppLinkSite | null = null;

for (const site of APP_LINK_SITES) {
  if (site.host === "maps.google.*") {
    GOOGLE_MAPS_SITE = site;
  } else if (site.host === "google.*") {
    GOOGLE_PATH_MAPS_SITE = site;
  } else {
    const list = SITES_BY_HOST.get(site.host);
    if (list) list.push(site);
    else SITES_BY_HOST.set(site.host, [site]);
  }
}

const onHost = (host: string, site: string) => {
  if (site === "google.*") return GOOGLE.test(host);
  if (site === "maps.google.*") return MAPS_GOOGLE.test(host);
  return host === site || host.endsWith(`.${site}`);
};

/** The site of the app list a web address belongs to, if any. */
export function appLinkSite(url: URL): AppLinkSite | null {
  const host = url.hostname.toLowerCase();
  let lowerPath: string | null = null;
  const pathMatches = (prefix: string | undefined) => {
    if (!prefix) return true;
    if (lowerPath === null) lowerPath = url.pathname.toLowerCase();
    return lowerPath === prefix || (lowerPath.startsWith(prefix) && lowerPath.charCodeAt(prefix.length) === 47);
  };
  if (host.includes("google.")) {
    if (GOOGLE_MAPS_SITE && MAPS_GOOGLE.test(host) && pathMatches(GOOGLE_MAPS_SITE.path)) return GOOGLE_MAPS_SITE;
    if (GOOGLE_PATH_MAPS_SITE && pathMatches(GOOGLE_PATH_MAPS_SITE.path) && GOOGLE.test(host)) {
      return GOOGLE_PATH_MAPS_SITE;
    }
  }
  let at = 0;
  while (at >= 0) {
    const candidate = at === 0 ? host : host.slice(at);
    const list = SITES_BY_HOST.get(candidate);
    if (list) {
      for (let i = 0; i < list.length; i++) {
        const site = list[i] as AppLinkSite;
        if (pathMatches(site.path)) return site;
      }
    }
    const dot = host.indexOf(".", at);
    at = dot >= 0 ? dot + 1 : -1;
  }
  return null;
}

/** How a link opens (see the module's note). */
export function linkRoute(href: string): LinkRoute {
  let url: URL;
  try {
    url = new URL(href.trim());
  } catch {
    return "none";
  }
  const scheme = url.protocol.toLowerCase();
  if (NEVER.has(scheme)) return "none";
  if (scheme !== "http:" && scheme !== "https:") return "system";
  const site = appLinkSite(url);
  return site ? (site.maps ? "maps" : "app") : "browser";
}

/** A Google Maps short link (maps.app.goo.gl, goo.gl/maps): its place is known only once it is followed. */
export function isShortMapsLink(href: string): boolean {
  try {
    const url = new URL(href);
    const host = url.hostname.toLowerCase();
    return (
      onHost(host, "maps.app.goo.gl") || (onHost(host, "goo.gl") && url.pathname.toLowerCase().startsWith("/maps"))
    );
  } catch {
    return false;
  }
}

/** Where a Google Maps link points, in Apple Maps' terms: a search (`q`), a spot (`ll`), a route (`saddr`/`daddr`). */
export interface MapsPlace {
  q?: string;
  ll?: string;
  saddr?: string;
  daddr?: string;
}

const LAT_LNG = /^-?\d{1,2}(?:\.\d+)?,\s*-?\d{1,3}(?:\.\d+)?$/;
/** The "@lat,lng,zoom" part of a Google Maps path. */
const AT = /@(-?\d{1,2}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)/;

/** A path segment as words: "Caf%C3%A9+Aurora" → "Café Aurora". */
const words = (segment: string) => {
  try {
    return decodeURIComponent(segment.replace(/\+/g, " ")).trim();
  } catch {
    return segment.replace(/\+/g, " ").trim();
  }
};

/**
 * The place a Google Maps link points to (its long form: maps.google.com, google.com/maps), or null when the link
 * doesn't say (a short link not followed yet, the bare home page).
 */
export function mapsPlace(href: string): MapsPlace | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const get = (key: string) => url.searchParams.get(key)?.trim() || undefined;
  const place: MapsPlace = {};
  // The documented links (`?api=1&query=`, `&destination=`) and the old ones (`?q=`, `?ll=`, `?daddr=`).
  const q = get("query") ?? get("q");
  const destination = get("destination") ?? get("daddr");
  const origin = get("origin") ?? get("saddr");
  const ll = get("ll") ?? get("center");
  if (destination) place.daddr = destination;
  if (origin) place.saddr = origin;
  if (q) place.q = q;
  if (ll && LAT_LNG.test(ll)) place.ll = ll.replace(/\s+/g, "");
  // The path: /maps/place/<name>/@lat,lng,…  /maps/search/<words>/…  /maps/dir/<from>/<to>/…  /maps/@lat,lng,…
  const parts = url.pathname.split("/").filter(Boolean);
  const at = url.pathname.match(AT);
  const after = (key: string) => {
    const i = parts.indexOf(key);
    return i >= 0 ? parts.slice(i + 1).filter((p) => !p.startsWith("@") && !p.startsWith("data=")) : [];
  };
  const named = after("place")[0] ?? after("search")[0];
  if (!place.q && named) place.q = words(named);
  const route = after("dir");
  if (!place.daddr && route.length > 0) {
    const [from, to] = route.length > 1 ? route : [undefined, route[0]];
    if (to) place.daddr = words(to);
    if (from && !place.saddr) place.saddr = words(from);
  }
  if (!place.ll && at) place.ll = `${at[1]},${at[2]}`;
  return Object.keys(place).length > 0 ? place : null;
}

/** The same place in Apple Maps (https://maps.apple.com/?q=…, ?ll=…, ?daddr=…). */
export function appleMapsUrl(place: MapsPlace): string {
  const params = new URLSearchParams();
  if (place.q) params.set("q", place.q);
  if (place.ll) params.set("ll", place.ll);
  if (place.saddr) params.set("saddr", place.saddr);
  if (place.daddr) params.set("daddr", place.daddr);
  return `https://maps.apple.com/?${params.toString()}`;
}

/** A Google Maps web link opened in the Google Maps app (its documented `comgooglemapsurl://` scheme). */
export function googleMapsAppUrl(href: string): string {
  return href.replace(/^https?:\/\//i, "comgooglemapsurl://");
}

/** What opening a link needs of the system (`open-link.ts` gives React Native's and the in-app browser's). */
export interface LinkSystem {
  os: string;
  openURL(url: string): Promise<unknown>;
  canOpenURL(url: string): Promise<boolean>;
  openBrowser(url: string): Promise<unknown>;
  /** Where a short link leads (its redirect followed), or null when it doesn't say in time. */
  follow(url: string): Promise<string | null>;
}

/**
 * Opens a link by its route: a site with its own app goes to the system (its universal link or app link picks the
 * installed app, else Safari or Chrome); Google Maps on an iPhone opens in the Google Maps app when it is installed,
 * else as the same place in Apple Maps; any other page in the in-app browser; what must never open doesn't.
 */
export async function openLinkWith(href: string, sys: LinkSystem): Promise<void> {
  const url = href.trim();
  const route = linkRoute(url);
  if (route === "none") return;
  try {
    if (route === "maps") await openMaps(url, sys);
    else if (route === "app" || route === "system") await sys.openURL(url);
    else await sys.openBrowser(url);
  } catch {
    // The in-app browser or an app refused it: the system, quietly if that can't either.
    if (route !== "system") await sys.openURL(url).catch(() => undefined);
  }
}

async function openMaps(url: string, sys: LinkSystem): Promise<void> {
  // Android's Maps app takes Google Maps links itself (its app links), the browser where it isn't installed.
  if (sys.os !== "ios") {
    await sys.openURL(url);
    return;
  }
  if (await sys.canOpenURL("comgooglemaps://").catch(() => false)) {
    // A short link is a universal link of the Google Maps app; a long one goes by the app's own scheme.
    await sys.openURL(isShortMapsLink(url) ? url : googleMapsAppUrl(url));
    return;
  }
  const long = isShortMapsLink(url) ? await sys.follow(url).catch(() => null) : url;
  const place = long ? mapsPlace(long) : null;
  await sys.openURL(place ? appleMapsUrl(place) : url);
}
