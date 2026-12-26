/**
 * Small, dependency-free helpers to normalise mail coming out of providers
 * (Composio's Gmail and Outlook tool results and trigger payloads): JSON fields, HTML to plain text, address lists, dates and base64url bodies.
 */
import { decodeEntities, htmlToText } from "./html-text";
import type { MailAddress } from "./mail";

export type Obj = Record<string, unknown>;

/** A JSON object field, or `{}`. */
export const obj = (value: unknown): Obj =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : {};
export const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
/** A non-empty string (a number as text), else undefined. */
export const str = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : typeof value === "number" ? String(value) : undefined;
/** A search's page size: 20 by default, 1 to 50. */
export const clampLimit = (limit: number | undefined) => Math.min(50, Math.max(1, Math.floor(limit ?? 20)));

export { decodeEntities, htmlToText } from "./html-text";

const HTML_TAG_NAMES = new Set([
  "html",
  "body",
  "div",
  "p",
  "br",
  "table",
  "span",
  "td",
  "img",
  "style",
  "head",
  "meta",
  "font",
  "b",
  "strong",
  "ul",
  "li",
]);
const HREF_RE = /href/gi;

function isWsCode(c: number): boolean {
  if (c <= 32) return c === 32 || (c >= 9 && c <= 13);
  return (
    c === 0xa0 ||
    c === 0x1680 ||
    c === 0xfeff ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000
  );
}

function isAsciiWord(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isAngleStop(c: number): boolean {
  return c === 60 || c === 62 || isWsCode(c);
}

function isBareStop(c: number): boolean {
  return c === 60 || c === 62 || c === 34 || isWsCode(c);
}

function hasLineBreak(text: string, end: number): boolean {
  for (let i = 0; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) return true;
  }
  return false;
}

/** Whether a body looks like HTML rather than plain text. */
export function looksLikeHtml(text: string): boolean {
  const n = text.length;
  let pos = text.indexOf("<");
  if (pos < 0) return false;
  // Monotonic lookahead indices keep both tag and `<a ... href` checks strictly linear even on unclosed tags.
  let nextGt = -2;
  let nextAt = -2;
  let nextHref = -2;
  while (pos >= 0 && pos < n) {
    let j = pos + 1;
    const isClose = j < n && text.charCodeAt(j) === 47;
    if (nextGt !== -1) {
      if (isClose) j++;
      let k = j;
      while (k < n) {
        const lc = text.charCodeAt(k) | 32;
        if (lc < 97 || lc > 122) break;
        k++;
      }
      const len = k - j;
      if (len >= 1 && len <= 6 && (k === n || !isAsciiWord(text.charCodeAt(k)))) {
        if (HTML_TAG_NAMES.has(text.slice(j, k).toLowerCase())) {
          if (nextGt < k) nextGt = text.indexOf(">", k);
          if (nextGt >= 0) {
            if (nextAt !== -1 && nextAt < k) nextAt = text.indexOf("@", k);
            if (nextAt < 0 || nextAt > nextGt) return true;
          }
        }
      }
    }
    if (
      nextHref !== -1 &&
      !isClose &&
      pos + 2 < n &&
      (text.charCodeAt(pos + 1) | 32) === 97 &&
      isWsCode(text.charCodeAt(pos + 2))
    ) {
      const from = pos + 3;
      if (nextGt !== -1 && nextGt < from) nextGt = text.indexOf(">", from);
      if (nextHref < from) {
        HREF_RE.lastIndex = from;
        const m = HREF_RE.exec(text);
        nextHref = m ? m.index : -1;
      }
      if (nextHref >= 0 && (nextGt < 0 || nextHref < nextGt)) return true;
    }
    if (nextGt === -1 && nextHref === -1) return false;
    pos = text.indexOf("<", pos + 1);
  }
  return false;
}

/** Plain text either way: converts when the body looks like HTML. */
export function toPlainText(body: string): string {
  return looksLikeHtml(body) ? htmlToText(body) : decodeEntities(body).replace(/\r\n/g, "\n").trim();
}

/** Collapses whitespace and cuts to `max` characters (with an ellipsis). */
export function snippetOf(text: string, max = 200): string {
  if (max <= 0) {
    const flat = text.replace(/\s+/g, " ").trim();
    return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
  }
  const limit = Number.isFinite(max) ? Math.floor(max) : Number.POSITIVE_INFINITY;
  const n = text.length;
  let out = "";
  let inSpace = true;
  let hasMore = false;
  let i = 0;
  while (i < n) {
    if (isWsCode(text.charCodeAt(i))) {
      inSpace = true;
      i++;
      continue;
    }
    if (inSpace && out.length > 0) {
      if (out.length >= limit) {
        hasMore = true;
        break;
      }
      out += " ";
    }
    inSpace = false;
    const runStart = i;
    while (i < n && !isWsCode(text.charCodeAt(i))) i++;
    const need = limit - out.length;
    if (i - runStart > need) {
      out += text.slice(runStart, runStart + need);
      hasMore = true;
      break;
    }
    out += text.slice(runStart, i);
  }
  return !hasMore ? out : `${out.slice(0, max - 1).trimEnd()}…`;
}

/** Splits an address header on commas outside quotes and angle brackets. */
function splitAddresses(value: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  let angle = 0;
  for (const char of value) {
    if (char === '"') quoted = !quoted;
    else if (!quoted && char === "<") angle++;
    else if (!quoted && char === ">") angle = Math.max(0, angle - 1);
    if ((char === "," || char === ";") && !quoted && angle === 0) {
      parts.push(current);
      current = "";
    } else current += char;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

/** One address: `Name <a@b.c>`, `"Last, First" <a@b.c>` or `a@b.c`; null when there is no address. */
export function parseAddress(value: string): MailAddress | null {
  const trimmed = value.trim();
  const firstAt = trimmed.indexOf("@");
  if (firstAt < 0) return null;
  if (trimmed.charCodeAt(trimmed.length - 1) === 62) {
    const open = trimmed.lastIndexOf("<");
    if (open >= 0 && !hasLineBreak(trimmed, open)) {
      let s = open + 1;
      let e = trimmed.length - 1;
      while (s < e && isWsCode(trimmed.charCodeAt(s))) s++;
      while (e > s && isWsCode(trimmed.charCodeAt(e - 1))) e--;
      const atIn = e - s >= 3 ? trimmed.indexOf("@", s + 1) : -1;
      if (atIn > s && atIn < e - 1) {
        let valid = true;
        for (let i = s; i < e; i++) {
          if (isAngleStop(trimmed.charCodeAt(i))) {
            valid = false;
            break;
          }
        }
        if (valid) {
          let rawName = trimmed.slice(0, open).trim();
          if (rawName.length >= 2 && rawName.charCodeAt(0) === 34 && rawName.charCodeAt(rawName.length - 1) === 34) {
            rawName = rawName.slice(1, -1).trim();
          }
          const name = decodeEntities(rawName);
          const address = trimmed.slice(s, e).toLowerCase();
          return name && name.toLowerCase() !== address ? { name, address } : { address };
        }
      }
    }
  }
  let at = firstAt;
  while (at >= 0) {
    let l = at;
    while (l > 0 && !isBareStop(trimmed.charCodeAt(l - 1))) l--;
    let r = at + 1;
    while (r < trimmed.length && !isBareStop(trimmed.charCodeAt(r))) r++;
    const innerAt = r - l >= 3 ? trimmed.indexOf("@", l + 1) : -1;
    if (innerAt > l && innerAt < r - 1) return { address: trimmed.slice(l, r).toLowerCase() };
    at = trimmed.indexOf("@", r);
  }
  return null;
}

/** An address list header (or an array of strings / Graph recipients) into lowercase addresses. */
export function parseAddressList(value: unknown): MailAddress[] {
  if (value == null) return [];
  if (Array.isArray(value)) return value.flatMap((item) => parseAddressList(item));
  if (typeof value === "object") {
    const graph = graphRecipient(value);
    return graph ? [graph] : [];
  }
  if (typeof value !== "string") return [];
  return splitAddresses(value)
    .map(parseAddress)
    .filter((address): address is MailAddress => address !== null);
}

/** A Microsoft Graph recipient (`{ emailAddress: { name, address } }`). */
export function graphRecipient(value: unknown): MailAddress | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const inner = (record.emailAddress ?? record.email_address ?? record) as Record<string, unknown>;
  const address = typeof inner.address === "string" ? inner.address.trim().toLowerCase() : "";
  if (!address.includes("@")) return null;
  const name = typeof inner.name === "string" ? inner.name.trim() : "";
  return name && name.toLowerCase() !== address ? { name, address } : { address };
}

/**
 * A date as ISO 8601: accepts ISO strings, RFC 2822 headers and epoch
 * milliseconds or seconds (number or numeric string). Null when unreadable.
 */
export function toIsoDate(value: unknown): string | null {
  if (value == null || value === "") return null;
  let date: Date;
  if (typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value.trim()))) {
    const n = Number(value);
    date = new Date(n < 1e12 ? n * 1000 : n);
  } else if (typeof value === "string") {
    date = new Date(value);
  } else return null;
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Decodes base64 or base64url (padding optional). */
export function decodeBase64(data: string): Uint8Array {
  const normal = data.replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
  const padded = normal + "=".repeat((4 - (normal.length % 4)) % 4);
  return new Uint8Array(Buffer.from(padded, "base64"));
}

/** Decodes a base64url body to UTF-8 text. */
export function decodeBase64Text(data: string): string {
  return new TextDecoder().decode(decodeBase64(data));
}
