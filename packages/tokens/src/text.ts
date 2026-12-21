/**
 * At most `max` UTF-16 units of `text`, never half of a pair (an emoji) at the end: Postgres refuses jsonb that
 * holds a lone surrogate.
 */
export const cutText = (text: string, max: number) => text.slice(0, Math.max(0, max)).replace(/[\uD800-\uDBFF]$/, "");

/** Postgres text and jsonb refuse NUL and lone UTF-16 surrogates: `text` without either. */
export const pgSafeText = (text: string) =>
  text.replaceAll("\0", "").replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
