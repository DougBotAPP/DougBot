/** Credential shapes that never belong in an address or a message: API keys, tokens. */
export const KEY_SHAPES =
  /\b(sk-[A-Za-z0-9_-]{12,}|sk-ant-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9._-]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,})/g;
/** Credential shapes that signed and presigned addresses carry by design (an AWS key id, a JWT). */
export const SIGNED_SHAPES = /\b(AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,})/g;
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

/** Collapsed whitespace, case-folded: how query text and private text compare. */
export const foldText = (s: string) => s.replace(/\s+/g, " ").toLowerCase();

const decode = (s: string) => {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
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
  if (
    new RegExp(KEY_SHAPES.source).test(whole) ||
    PRIVATE_KEY.test(whole) ||
    (checkPrivate && new RegExp(SIGNED_SHAPES.source).test(whole))
  ) {
    return () => problem("outbound.credential");
  }
  if (decoded.length > MAX_QUERY || u.pathname.split("/").some((s) => s.length > MAX_SEGMENT)) {
    return () => problem("outbound.long");
  }
  if (!checkPrivate) return null;
  const query = foldText(decoded);
  if (query.length < WINDOW) return null;
  return (texts: string[], alreadyFolded = false) =>
    texts.length && copiesPrivateText(query, texts, alreadyFolded) ? problem("outbound.private_text") : null;
}

/** The text an address carries for its server: its query values and fragment, decoded. */
function carried(u: URL) {
  return [...u.searchParams.values(), decode(u.hash.slice(1))].filter(Boolean).join(" ");
}

/** Whether an address's query or fragment copies a private text (`outboundUrlProblem`'s private-text rule alone). */
export function urlCopiesPrivateText(url: string, privateText: string[], alreadyFolded = false): boolean {
  try {
    return copiesPrivateText(foldText(carried(new URL(url))), privateText, alreadyFolded);
  } catch {
    return false;
  }
}

/** Pigeonhole probe block size: any `WINDOW`-char overlap must contain at least one `BLOCK`-char grid probe spaced by `STEP`. */
const BLOCK = 16;
const MAX_PAD = WINDOW - BLOCK;
const STEP = MAX_PAD + 1;

/** Whether some `WINDOW`-long run of `query` appears in a private text (both folded). */
function copiesPrivateText(query: string, privateText: string[], alreadyFolded = false): boolean {
  const qLen = query.length;
  if (qLen < WINDOW || privateText.length === 0) return false;

  // Every `WINDOW`-char window `[i, i + WINDOW)` (`0 <= i <= qLen - WINDOW`) spans `[i, i + MAX_PAD]` of length `STEP`,
  // so it contains a unique multiple `p = ceil(i / STEP) * STEP` with `p + BLOCK <= i + WINDOW <= qLen`.
  const offsets: number[] = [];
  const needles: string[] = [];
  if (qLen < BLOCK + 2 * STEP) {
    for (let p = 0; p + BLOCK <= qLen; p += STEP) {
      offsets.push(p);
      needles.push(query.slice(p, p + BLOCK));
    }
  } else {
    const seen = new Set<string>();
    for (let p = 0; p + BLOCK <= qLen; p += STEP) {
      const lo = Math.max(0, p - MAX_PAD);
      const hi = Math.min(qLen, p + BLOCK + MAX_PAD);
      const key = `${p - lo}:${query.slice(lo, hi)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      offsets.push(p);
      needles.push(query.slice(p, p + BLOCK));
    }
  }

  const probeCount = offsets.length;
  for (let t = 0; t < privateText.length; t++) {
    const raw = privateText[t] as string;
    if (alreadyFolded && raw.length < WINDOW) continue;
    const text = alreadyFolded ? raw : foldText(raw);
    const tLen = text.length;
    if (tLen < WINDOW) continue;
    for (let k = 0; k < probeCount; k++) {
      const needle = needles[k] as string;
      let pos = text.indexOf(needle);
      if (pos === -1) continue;
      const p = offsets[k] as number;
      const qLeftMax = p < MAX_PAD ? p : MAX_PAD;
      const qRightAvail = qLen - (p + BLOCK);
      while (pos !== -1) {
        const maxLeft = pos < qLeftMax ? pos : qLeftMax;
        let left = 0;
        while (left < maxLeft && query.charCodeAt(p - 1 - left) === text.charCodeAt(pos - 1 - left)) left++;
        const need = MAX_PAD - left;
        if (need === 0) return true;
        if (need <= qRightAvail && pos + BLOCK + need <= tLen) {
          let right = 0;
          while (right < need && query.charCodeAt(p + BLOCK + right) === text.charCodeAt(pos + BLOCK + right)) {
            right++;
          }
          if (right === need) return true;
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
