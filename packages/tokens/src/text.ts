/**
 * At most `max` UTF-16 units of `text`, never half of a pair (an emoji) at the end: Postgres refuses jsonb that
 * holds a lone surrogate.
 */
export const cutText = (text: string, max: number) => text.slice(0, Math.max(0, max)).replace(/[\uD800-\uDBFF]$/, "");

// ES2024 on Bun and recent browsers. Older engines can still accept non-surrogate text directly.
const pgReady = (text: string & { isWellFormed?(): boolean }) =>
  !text.includes("\0") && (text.isWellFormed?.() ?? !/[\uD800-\uDFFF]/.test(text));

/** Postgres text and jsonb refuse NUL and lone UTF-16 surrogates: `text` without either. */
export const pgSafeText = (text: string) =>
  pgReady(text)
    ? text
    : text.replaceAll("\0", "").replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");

/** Only scan beyond the limit if discarded characters could make room for more of the original text. */
export function pgTextPrefix(text: string, max: number): string {
  const prefix = text.trimStart().slice(0, Math.max(0, max));
  return (pgReady(prefix) ? prefix : cutText(pgSafeText(text).trimStart(), max)).trimEnd();
}
