import type { Config } from "@dougbot/config";
import { isValidSlug } from "@dougbot/engine";

/**
 * Where a published app lives (docs/adr/doug-0191-published-apps.md): its own origin under `APPS_DOMAIN`, or, on a
 * server with no such domain, a folder of the server's own address. Made from the name as stored, never from a request.
 */
export interface AppAddress {
  mode: "subdomain" | "subpath";
  origin: string;
  /** What comes before the app's own paths: "" or `/a/<slug>`. */
  base: string;
  url: string;
  /** The session and sign-in cookies, only this app's, and what every one of them says. */
  cookies: { session: string; state: string; attributes: string };
}

type AddressConfig = Pick<Config, "PUBLIC_URL" | "APPS_DOMAIN" | "APPS_HOST_PREFIX">;

let cachedPublicUrl: string | undefined;
let cachedPublicOrigin = "";
let cachedSecureAttr = "";

export function appAddress(config: AddressConfig, slug: string): AppAddress {
  if (config.APPS_DOMAIN) {
    const prefix = config.APPS_HOST_PREFIX ?? "";
    const origin = `https://${prefix}${slug}.${config.APPS_DOMAIN}`;
    return {
      mode: "subdomain",
      origin,
      base: "",
      url: `${origin}/`,
      // `__Host-`: the browser refuses it with a Domain, so no sibling app can plant or read one.
      cookies: {
        session: "__Host-doug_app",
        state: "__Host-doug_app_state",
        attributes: "Path=/; HttpOnly; Secure; SameSite=Lax",
      },
    };
  }
  if (config.PUBLIC_URL !== cachedPublicUrl) {
    const { origin, protocol } = new URL(config.PUBLIC_URL);
    cachedPublicUrl = config.PUBLIC_URL;
    cachedPublicOrigin = origin;
    cachedSecureAttr = protocol === "https:" ? "; Secure" : "";
  }
  const base = `/a/${slug}`;
  return {
    mode: "subpath",
    origin: cachedPublicOrigin,
    base,
    url: `${cachedPublicOrigin}${base}/`,
    cookies: {
      session: `doug_app_${slug}`,
      state: `doug_app_state_${slug}`,
      attributes: `Path=${base}; HttpOnly; SameSite=Lax${cachedSecureAttr}`,
    },
  };
}

const hostName = (host: string) => host.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");

/** Whether a request's `Host` is the apps' domain or anything under it: none of those ever reaches the workspace. */
export function isAppsHost(domain: string | undefined, host: string | null): boolean {
  if (!domain || !host) return false;
  const name = hostName(host);
  return name === domain || name.endsWith(`.${domain}`);
}

/** The app a host names, or null: one label under the domain, and one an app may have. */
export function slugOfHost(domain: string | undefined, host: string | null, prefix = ""): string | null {
  if (!domain || !host) return null;
  const name = hostName(host);
  if (!name.endsWith(`.${domain}`)) return null;
  const label = name.slice(0, -domain.length - 1);
  if (label.includes(".")) return null;
  if (prefix && !label.startsWith(prefix)) return null;
  const slug = prefix ? label.slice(prefix.length) : label;
  return isValidSlug(slug) ? slug : null;
}

/** `/a/<slug>` and what follows it, or null. */
export function slugOfPath(pathname: string): { slug: string; rest: string } | null {
  const m = /^\/a\/([a-z0-9-]+)(\/.*)?$/.exec(pathname);
  return m?.[1] && isValidSlug(m[1]) ? { slug: m[1], rest: m[2] ?? "/" } : null;
}

export function readCookie(header: string | null, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

export const setCookie = (address: AppAddress, which: "session" | "state", value: string, maxAgeSeconds: number) =>
  `${address.cookies[which]}=${value}; ${address.cookies.attributes}; Max-Age=${maxAgeSeconds}`;
