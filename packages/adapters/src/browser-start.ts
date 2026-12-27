/** The agent's start page: a file the runner writes for each agent, which its Chrome opens on (protocol 33). */
export const START_FILE = "dougbot-start.html";
/**
 * The start page's name before DougBot had its own (docs/adr/doug-0209-dougbot-wire-names.md): runners not yet updated
 * write it, and tabs kept from before open it.
 */
export const LEGACY_START_FILE = "agentes-start.html";
/** A new tab: Chrome's own new tab page. */
export const NEW_TAB_URL = "chrome://newtab/";
const START_SUFFIX = `/${START_FILE}`;
const LEGACY_SUFFIX = `/${LEGACY_START_FILE}`;
const FILE_TAIL = [105, 108, 101, 58] as const;

/** Whether `url` starts with ASCII `file:` (case-insensitive) under WHATWG URL leading-C0 and tab/newline stripping. */
function hasFileScheme(url: string): boolean {
  const len = url.length;
  let i = 0;
  while (i < len && url.charCodeAt(i) <= 0x20) i++;
  if (i >= len || (url.charCodeAt(i) | 32) !== 102) return false; // f
  i++;
  if (
    i + 4 <= len &&
    (url.charCodeAt(i) | 32) === 105 && // i
    (url.charCodeAt(i + 1) | 32) === 108 && // l
    (url.charCodeAt(i + 2) | 32) === 101 && // e
    url.charCodeAt(i + 3) === 58 // :
  ) {
    return true;
  }
  for (const want of FILE_TAIL) {
    while (i < len) {
      const c = url.charCodeAt(i);
      if (c !== 9 && c !== 10 && c !== 13) break;
      i++;
    }
    if (i >= len) return false;
    const c = url.charCodeAt(i++);
    if ((want === 58 ? c : c | 32) !== want) return false;
  }
  return true;
}

/** The pages Chrome shows with no site in them, inert for the allowlist: the agent's start page, a new tab. */
export function isStartPage(url: string): boolean {
  if (url === NEW_TAB_URL || url === "chrome://new-tab-page/") return true;
  const c0 = url.charCodeAt(0);
  if (c0 > 0x20 && (c0 | 32) !== 102) return false;
  if (!hasFileScheme(url)) return false;
  try {
    const u = new URL(url);
    return u.protocol === "file:" && (u.pathname.endsWith(START_SUFFIX) || u.pathname.endsWith(LEGACY_SUFFIX));
  } catch {
    return false;
  }
}
