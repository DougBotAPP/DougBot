/**
 * Where a Vault login may be typed (ADR 0144): one rule, read the same way by the server (before it releases a
 * value) and by the runner (at the moment it types, against the origin of the frame that owns the field).
 *
 * - `exact`: one origin, `https://host[:port]`. The default.
 * - `site`: every HTTPS page under one registrable domain (`github.com` also fills on `gist.github.com`). The
 *   public suffix list decides what a registrable domain is, private suffixes included, so a login saved for one
 *   `*.github.io` site never fills on another person's.
 *
 * Only HTTPS ever matches. An IP address or a name with no registrable domain (`localhost`) can only be `exact`.
 */
import { getDomain } from "tldts";

export type VaultMatch = "exact" | "site";

export type VaultOriginRule = { kind: "exact"; origin: string } | { kind: "site"; domain: string };

const PSL = { allowPrivateDomains: true } as const;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const DOMAIN_CACHE_MAX = 4096;
const domainCache = new Map<string, string | null>();

function cachedDomain(hostname: string): string | null {
  if (hostname.length > 255) return getDomain(hostname, PSL);
  const hit = domainCache.get(hostname);
  if (hit !== undefined) return hit;
  const domain = getDomain(hostname, PSL);
  if (domainCache.size >= DOMAIN_CACHE_MAX) domainCache.clear();
  domainCache.set(hostname, domain);
  return domain;
}

/**
 * Zero-allocation validator for canonical lowercase ASCII `https://<host>[:<port>]` with an alphabetic TLD.
 * Returns:
 * - `-1` when `text` must fall back to `new URL(...)` (uppercase, path/query/hash, IPv4/IPv6, `--`/punycode, IDN, etc.)
 * - `text.length` when there is no port (`origin === text`, `hostname === text.slice(8)`)
 * - `colonIndex` (> 8) when there is a canonical non-443 port (`origin === text`, `hostname === text.slice(8, colonIndex)`)
 * - `-colonIndex` (< -8) when the port is `:443` (`origin === text.slice(0, colonIndex)`)
 */
function scanCanonicalHttps(text: string): number {
  const len = text.length;
  if (
    len < 11 ||
    text.charCodeAt(0) !== 104 || // h
    text.charCodeAt(1) !== 116 || // t
    text.charCodeAt(2) !== 116 || // t
    text.charCodeAt(3) !== 112 || // p
    text.charCodeAt(4) !== 115 || // s
    text.charCodeAt(5) !== 58 || // :
    text.charCodeAt(6) !== 47 || // /
    text.charCodeAt(7) !== 47 // /
  ) {
    return -1;
  }
  let colon = -1;
  let lastDot = -1;
  let labelStart = 8;
  for (let i = 8; i < len; i++) {
    const c = text.charCodeAt(i);
    if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57)) continue;
    if (c === 46) {
      if (i === labelStart || text.charCodeAt(i - 1) === 45) return -1;
      lastDot = i;
      labelStart = i + 1;
      continue;
    }
    if (c === 45) {
      // Reject leading `-` and `--` so all `xn--*` punycode labels fall back to `new URL`.
      if (i === labelStart || text.charCodeAt(i - 1) === 45) return -1;
      continue;
    }
    if (c === 58) {
      if (i === labelStart) return -1;
      colon = i;
      break;
    }
    return -1;
  }
  const hostEnd = colon === -1 ? len : colon;
  if (lastDot === -1 || hostEnd === labelStart || text.charCodeAt(hostEnd - 1) === 45) return -1;
  const tldFirst = text.charCodeAt(lastDot + 1);
  if (tldFirst < 97 || tldFirst > 122) return -1;
  if (colon === -1) return len;

  const portLen = len - colon - 1;
  if (portLen === 0 || portLen > 5) return -1;
  const d0 = text.charCodeAt(colon + 1) - 48;
  if (d0 < 0 || d0 > 9 || (portLen > 1 && d0 === 0)) return -1;
  let port = d0;
  for (let i = colon + 2; i < len; i++) {
    const d = text.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return -1;
    port = port * 10 + d;
  }
  if (port > 65535) return -1;
  return port === 443 ? -colon : colon;
}

/** `https://host[:port]` for an address a person or a page gives (`github.com/login` is HTTPS), or null. */
export function vaultOrigin(raw: string): string | null {
  const text = raw.trim();
  if (!text || text.length > 2048) return null;
  const scan = scanCanonicalHttps(text);
  if (scan !== -1) return scan < -1 ? text.slice(0, -scan) : text;
  try {
    const url = new URL(HAS_SCHEME.test(text) ? text : `https://${text}`);
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** The rule for a saved website and its match, or null when the website isn't an HTTPS address. */
export function vaultRule(website: string, match: VaultMatch): VaultOriginRule | null {
  const text = website.trim();
  if (!text || text.length > 2048) return null;
  const scan = scanCanonicalHttps(text);
  if (scan !== -1) {
    const origin = scan < -1 ? text.slice(0, -scan) : text;
    if (match === "exact") return { kind: "exact", origin };
    const hostEnd = scan < -1 ? -scan : scan;
    const domain = cachedDomain(text.slice(8, hostEnd));
    // No registrable domain (an IP, `localhost`): only the exact origin is safe.
    return domain ? { kind: "site", domain } : { kind: "exact", origin };
  }
  try {
    const url = new URL(HAS_SCHEME.test(text) ? text : `https://${text}`);
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return null;
    const origin = url.origin;
    if (match === "exact") return { kind: "exact", origin };
    const domain = cachedDomain(url.hostname);
    // No registrable domain (an IP, `localhost`): only the exact origin is safe.
    return domain ? { kind: "site", domain } : { kind: "exact", origin };
  } catch {
    return null;
  }
}

/** The rule as it travels in a box's additional data and to the runner: `exact:https://a.com` / `site:a.com`. */
export function formatVaultRule(rule: VaultOriginRule): string {
  return rule.kind === "exact" ? `exact:${rule.origin}` : `site:${rule.domain}`;
}

export function parseVaultRule(text: string): VaultOriginRule | null {
  if (text.startsWith("exact:")) {
    const raw = text.slice(6);
    const origin = vaultOrigin(raw);
    return origin && origin === raw ? { kind: "exact", origin } : null;
  }
  if (text.startsWith("site:")) {
    const domain = text.slice(5);
    return domain && cachedDomain(domain) === domain ? { kind: "site", domain } : null;
  }
  return null;
}

/** Whether a page or frame at `origin` (as the browser reports it) is a place this rule allows. */
export function vaultRuleMatches(rule: VaultOriginRule, origin: string): boolean {
  const scan = scanCanonicalHttps(origin);
  if (scan !== -1) {
    if (rule.kind === "exact") return (scan < -1 ? origin.slice(0, -scan) : origin) === rule.origin;
    const hostEnd = scan < -1 ? -scan : scan;
    return cachedDomain(origin.slice(8, hostEnd)) === rule.domain;
  }
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (rule.kind === "exact") return url.origin === rule.origin;
  return cachedDomain(url.hostname) === rule.domain;
}

/** The host people know a login by (`github.com`), for titles and lines. */
export function vaultRuleLabel(rule: VaultOriginRule): string {
  if (rule.kind === "site") return rule.domain;
  const scan = scanCanonicalHttps(rule.origin);
  if (scan !== -1) return scan < -1 ? rule.origin.slice(8, -scan) : rule.origin.slice(8);
  return new URL(rule.origin).host;
}
