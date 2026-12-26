/** Credential shapes that never belong in an address or a message: API keys, tokens. */
export const KEY_SHAPES =
  /\b(sk-[A-Za-z0-9_-]{12,}|sk-ant-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9._-]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,})/g;
/** Credential shapes that signed and presigned addresses carry by design (an AWS key id, a JWT). */
export const SIGNED_SHAPES = /\b(AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,})/g;
/** Precompiled non-global matchers so `outboundUrlReview` never recompiles per call. */
const KEY_SHAPES_TEST = new RegExp(KEY_SHAPES.source);
const SIGNED_SHAPES_TEST = new RegExp(SIGNED_SHAPES.source);
/** A private key, by its first line. */
export const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;

export type OutboundCode = "outbound.private_text" | "outbound.credential" | "outbound.long";

export const OUTBOUND_MESSAGES: Record<OutboundCode, string> = {
  "outbound.private_text":
    "This address carries text this run read from private data. Addresses can't carry it. To look something up use web_search, or open the link as it appeared.",
  "outbound.credential": "An address can't carry a key.",
  "outbound.long":
    "This address is too long to open by itself. Open it from a search result or a link, or use web_search.",
};

const MAX_QUERY = 512;
const MAX_SEGMENT = 200;
/** Shortest run of private text that counts as copied: longer than a word, a date or an id prefix. */
const WINDOW = 24;

/** The form of an address `seen` compares: https, lowercase host, no fragment, no trailing slash. */
export function normalizeUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  u.hash = "";
  u.protocol = "https:";
  // From a run's first `/` only: without the lookbehind each `/` of a long run inside the address reads it to its end.
  return u.toString().replace(/(?<!\/)\/+$/, "");
}

const URLS_IN_TEXT = /https?:\/\/[^\s<>"'`]+/gi;
const TRAILING_PUNCTUATION = ".,;:!?)]}*";

/** Every address written in a text, normalized (trailing punctuation dropped). */
export function urlsIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(URLS_IN_TEXT)) {
    // A walk back, not `/[…]+$/`: that pattern is quadratic on a long run of punctuation that does not end the text.
    let end = m[0].length;
    while (end > 0 && TRAILING_PUNCTUATION.includes(m[0][end - 1] as string)) end--;
    let n = normalizeUrl(m[0].slice(0, end));
    // A bare IPv6 host lost its closing bracket and possibly the final "::". Restore just through that bracket.
    if (!n) {
      const bracket = m[0].indexOf("]", end);
      if (bracket >= 0) n = normalizeUrl(m[0].slice(0, bracket + 1));
    }
    if (n) out.push(n);
  }
  return out;
}

/** Fast single-class ASCII/non-ASCII guard + exact Unicode check for characters changed by `foldText`. */
const MAY_NEED_FOLD = /[A-Z\t\n\r\f\v\x80-\uffff]/;
const UNICODE_NEEDS_FOLD = /[^\S ]|\p{Changes_When_Lowercased}/u;

/** Collapsed whitespace, case-folded: how query text and private text compare. */
export const foldText = (s: string) =>
  (MAY_NEED_FOLD.test(s) && UNICODE_NEEDS_FOLD.test(s)) || s.includes("  ") ? s.replace(/\s+/g, " ").toLowerCase() : s;

const decode = (s: string) => {
  if (!s.includes("%") && !s.includes("+")) return s;
  try {
    return decodeURIComponent(s.includes("+") ? s.replace(/\+/g, " ") : s);
  } catch {
    return s;
  }
};

/**
 * Why an agent may not open this address by itself (null: it may): the address carries a key, is long enough to
 * smuggle data, or copies text the run read from private data (`privateText`). An address that appeared as is
 * (`seen`: in the conversation or a tool's result) always passes, whatever it carries. No privateText (the
 * runner, where the run's reads aren't known): AWS key ids and JWTs pass, since signed addresses carry them.
 */
export function outboundUrlProblem(
  url: string,
  opts: { seen?: (normalized: string) => boolean; privateText?: string[] } = {},
): { code: OutboundCode; message: string } | null {
  if (opts.seen) {
    const normalized = normalizeUrl(url);
    if (normalized && opts.seen(normalized)) return null;
  }
  return outboundUrlReview(url, !!opts.privateText)?.(opts.privateText ?? []) ?? null;
}

/** Null when no history can affect the decision. Otherwise check the run's reads before allowing a seen link. */
export function outboundUrlReview(url: string, checkPrivate = true) {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  const problem = (code: OutboundCode) => ({ code, message: OUTBOUND_MESSAGES[code] });
  const decoded = carried(u);
  const whole = `${decode(u.href)} ${decoded}`;
  if (KEY_SHAPES_TEST.test(whole) || PRIVATE_KEY.test(whole) || (checkPrivate && SIGNED_SHAPES_TEST.test(whole))) {
    return () => problem("outbound.credential");
  }
  if (decoded.length > MAX_QUERY || u.pathname.split("/").some((s) => s.length > MAX_SEGMENT)) {
    return () => problem("outbound.long");
  }
  if (!checkPrivate) return null;
  const query = foldText(decoded);
  if (query.length < WINDOW) return null;
  return (texts: string[]) =>
    texts.length && copiesPrivateText(query, texts) ? problem("outbound.private_text") : null;
}

/** The text an address carries for its server: its query values and fragment, decoded. */
function carried(u: URL) {
  if (!u.search && u.hash.length <= 1) return "";
  const out: string[] = [];
  for (const v of u.searchParams.values()) if (v) out.push(v);
  if (u.hash.length > 1) {
    const h = decode(u.hash.slice(1));
    if (h) out.push(h);
  }
  return out.join(" ");
}

/** Whether an address's query or fragment copies a private text (`outboundUrlProblem`'s private-text rule alone). */
export function urlCopiesPrivateText(url: string, privateText: string[]): boolean {
  try {
    return copiesPrivateText(foldText(carried(new URL(url))), privateText);
  } catch {
    return false;
  }
}

/** Pigeonhole anchor size: stride `WINDOW - ANCHOR + 1` (13) guarantees >= 1 anchor strictly inside every 24-char match. */
const ANCHOR = 12;
const ANCHOR_STRIDE = WINDOW - ANCHOR + 1;

/** Whether some `WINDOW`-long run of `query` appears in a private text (both folded). */
function copiesPrivateText(query: string, privateText: string[]) {
  if (query.length < WINDOW) return false;
  const byNeedle = new Map<string, number[]>();
  for (let a = 0; a + ANCHOR <= query.length; a += ANCHOR_STRIDE) {
    const needle = query.slice(a, a + ANCHOR);
    const list = byNeedle.get(needle);
    if (list) list.push(a);
    else byNeedle.set(needle, [a]);
  }
  const anchors = [...byNeedle];
  const need = WINDOW - ANCHOR;
  const qLen = query.length;
  for (const raw of privateText) {
    if (!raw) continue;
    const text = foldText(raw);
    const tLen = text.length;
    if (tLen < WINDOW) continue;
    for (let k = 0; k < anchors.length; k++) {
      const entry = anchors[k]!;
      const needle = entry[0];
      const offsets = entry[1];
      let pos = text.indexOf(needle);
      while (pos !== -1) {
        for (let j = 0; j < offsets.length; j++) {
          const a = offsets[j]!;
          let left = 0;
          const maxLeft = Math.min(need, a, pos);
          while (left < maxLeft && query.charCodeAt(a - 1 - left) === text.charCodeAt(pos - 1 - left)) left++;
          const rem = need - left;
          const qRight = a + ANCHOR;
          const tRight = pos + ANCHOR;
          if (qRight + rem <= qLen && tRight + rem <= tLen) {
            let right = 0;
            while (right < rem && query.charCodeAt(qRight + right) === text.charCodeAt(tRight + right)) right++;
            if (right === rem) return true;
          }
        }
        pos = text.indexOf(needle, pos + 1);
      }
    }
  }
  return false;
}

/**
 * What a guarded `fetch` throws for an address it won't connect to (the server's `publicHttpsFetch`, for hosts people
 * type): not https, or a host that is or resolves to a private, loopback, link-local or internal address. An adapter
 * that takes a `fetch` tells it from a network failure by this class (ADR 0144).
 */
export class OutboundAddressError extends Error {
  constructor(message = "This address points to an internal network") {
    super(message);
    this.name = "OutboundAddressError";
  }
}
