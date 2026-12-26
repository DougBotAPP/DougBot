/**
 * Extracts a request URL's pathname without allocating a WHATWG `URL` object on the hot path.
 * Falls back to `new URL(...)` when dot-segments or backslashes require normalization.
 */
export function urlPathname(rawUrl: string): string {
  const schemeEnd = rawUrl.indexOf("://");
  const authorityStart = schemeEnd >= 0 ? schemeEnd + 3 : 0;
  const pathStart = schemeEnd >= 0 ? rawUrl.indexOf("/", authorityStart) : 0;
  if (pathStart < 0) return "/";
  if (schemeEnd >= 0) {
    const earlyQuery = rawUrl.indexOf("?", authorityStart);
    const earlyHash = rawUrl.indexOf("#", authorityStart);
    if ((earlyQuery >= 0 && earlyQuery < pathStart) || (earlyHash >= 0 && earlyHash < pathStart)) {
      return "/";
    }
  }
  const queryStart = rawUrl.indexOf("?", pathStart);
  const hashStart = rawUrl.indexOf("#", pathStart);
  let end = rawUrl.length;
  if (queryStart >= 0 && queryStart < end) end = queryStart;
  if (hashStart >= 0 && hashStart < end) end = hashStart;
  const path = rawUrl.slice(pathStart, end);
  if (path.includes("..") || path.includes("\\") || path.includes("/./") || path.endsWith("/.")) {
    try {
      return new URL(rawUrl).pathname;
    } catch {
      return path;
    }
  }
  return path || "/";
}
