/**
 * Zero-dependency mail header & attachment formatting helpers shared without pulling in `mailparser` / `iconv-lite` /
 * `encoding-japanese` on paths that only format outgoing relay requests.
 */

/** What a `References` header holds at most on its way out (a long thread's grows past what senders take). */
export const MAIL_REFERENCES_MAX = 4000;

/**
 * A `References` value on one line within `max` characters, as RFC 5322 §3.6.4 allows trimming it: the thread's first
 * Message-ID, then as many of the latest as fit. Empty when not even the first fits.
 */
export function trimReferences(value: string, max = MAIL_REFERENCES_MAX): string {
  const ids = value.split(/\s+/).filter(Boolean);
  const all = ids.join(" ");
  if (all.length <= max) return all;
  const first = ids[0] ?? "";
  if (first.length > max) return "";
  const latest: string[] = [];
  let size = first.length;
  for (let i = ids.length - 1; i > 0; i--) {
    const id = ids[i] as string;
    if (size + 1 + id.length > max) break;
    latest.unshift(id);
    size += 1 + id.length;
  }
  return [first, ...latest].join(" ");
}

/**
 * An attachment's file name as a MIME header can carry it: quotes, slashes, backslashes and control characters as
 * `_`, at most 255 characters, `attachment` when nothing is left. A forwarded file keeps its name otherwise.
 */
export function mailAttachmentFilename(name: string): string {
  const unsafe = (ch: string) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 || code === 0x7f || ch === '"' || ch === "/" || ch === "\\";
  };
  const clean = Array.from(name, (ch) => (unsafe(ch) ? "_" : ch))
    .join("")
    .trim()
    .slice(0, 255);
  return clean || "attachment";
}

/** An attachment's media type without its parameters (`text/plain; charset=utf-8` → `text/plain`), else octet-stream. */
export function mailAttachmentType(type: string): string {
  const bare = (type.split(";")[0] ?? "").trim().toLowerCase();
  return bare.length <= 200 && /^[\w.+-]+\/[\w.+-]+$/.test(bare) ? bare : "application/octet-stream";
}
