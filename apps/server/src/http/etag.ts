/** Strip weak ETag prefix (`W/` or `w/`) for RFC 9110 §13.1.2 weak comparison. */
function stripWeak(tag: string): string {
  return tag.length >= 2 && (tag[0] === "W" || tag[0] === "w") && tag[1] === "/" ? tag.slice(2) : tag;
}

/**
 * Whether an `If-None-Match` header matches `etag` using weak comparison (RFC 9110 §13.1.2): handles `*`,
 * comma-separated lists, and `W/` prefixes added by compression middleware.
 */
export function matchesIfNoneMatch(header: string | null | undefined, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  const target = stripWeak(etag);
  for (const part of trimmed.split(",")) {
    const candidate = part.trim();
    if (!candidate) continue;
    if (candidate === "*" || stripWeak(candidate) === target) return true;
  }
  return false;
}
