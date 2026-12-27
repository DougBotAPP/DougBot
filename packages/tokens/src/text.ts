/**
 * At most `max` UTF-16 units of `text`, never half of a pair (an emoji) at the end: Postgres refuses jsonb that
 * holds a lone surrogate.
 */
export const cutText = (text: string, max: number) => text.slice(0, Math.max(0, max)).replace(/[\uD800-\uDBFF]$/, "");

// ES2024 on Bun and recent browsers. Older engines can still accept non-surrogate text directly.
const ANY_SURROGATE = /[\uD800-\uDFFF]/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const WS_CHAR = /^\s$/;

const isWellFormed = (text: string & { isWellFormed?(): boolean }) =>
  text.isWellFormed ? text.isWellFormed() : !ANY_SURROGATE.test(text);

function isTrimWs(code: number): boolean {
  if (code <= 0x20) return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  if (code < 0xa0) return false;
  return WS_CHAR.test(String.fromCharCode(code));
}

/** Postgres text and jsonb refuse NUL and lone UTF-16 surrogates: `text` without either. */
export const pgSafeText = (text: string) => {
  const hasNul = text.includes("\0");
  const wellFormed = isWellFormed(text);
  if (!hasNul && wellFormed) return text;
  const out = hasNul ? text.replaceAll("\0", "") : text;
  return wellFormed ? out : out.replace(LONE_SURROGATE, "");
};

/** Only scan beyond the limit if discarded characters could make room for more of the original text. */
export function pgTextPrefix(text: string, max: number): string {
  const limit = Number.isFinite(max) ? Math.floor(max) : max;
  const len = text.length;
  if (!(limit > 0) || len === 0) return "";
  let start = 0;
  if (isTrimWs(text.charCodeAt(0))) {
    start = 1;
    while (start < len && isTrimWs(text.charCodeAt(start))) start++;
    if (start >= len) return "";
  }
  const end = Math.min(len, start + limit);
  const direct = start === 0 && end === len ? text : text.slice(start, end);
  if (!direct.includes("\0") && isWellFormed(direct)) {
    return isTrimWs(direct.charCodeAt(direct.length - 1)) ? direct.trimEnd() : direct;
  }
  let out = "";
  let i = start;
  let leading = true;
  while (i < len && out.length < limit) {
    const c = text.charCodeAt(i);
    if (c === 0) {
      i++;
      continue;
    }
    if (c >= 0xd800 && c <= 0xdbff) {
      // Removing NUL before lone surrogates lets a high and low surrogate separated only by NULs pair up.
      let j = i + 1;
      while (j < len && text.charCodeAt(j) === 0) j++;
      const next = j < len ? text.charCodeAt(j) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        leading = false;
        if (out.length + 2 <= limit) {
          out += text.charAt(i) + text.charAt(j);
          i = j + 1;
          continue;
        }
        break;
      }
      i = j;
      continue;
    }
    if (c >= 0xdc00 && c <= 0xdfff) {
      i++;
      continue;
    }
    if (leading && isTrimWs(c)) {
      i++;
      continue;
    }
    leading = false;
    let runEnd = i + 1;
    const maxRunEnd = Math.min(len, i + (limit - out.length));
    while (runEnd < maxRunEnd) {
      const rc = text.charCodeAt(runEnd);
      if (rc === 0 || (rc >= 0xd800 && rc <= 0xdfff)) break;
      runEnd++;
    }
    out += text.slice(i, runEnd);
    i = runEnd;
  }
  return out.trimEnd();
}
