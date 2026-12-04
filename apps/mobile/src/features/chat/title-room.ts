/**
 * The room of a conversation's title in the native bar (docs/adr/doug-0070-native-chrome.md). Pure, so the numbers
 * are unit-tested.
 */

/** One bar button's room (44 and the system's spacing). */
export const BAR_BUTTON = 44;
/** The face's box beside the words. */
export const TITLE_LEAD = 32;
/** The widest the title gets, so a long name never reaches the bar's buttons on a wide screen either. */
export const TITLE_MAX = 260;
/** The bar's own margin on each side. */
const MARGIN = 16;

/**
 * The widest the title can be: iOS centers it, so it keeps clear of the wider side (the back button on the left,
 * `buttons` bar buttons on the right), never past `TITLE_MAX` and never narrower than its face.
 */
export function chatTitleWidth(screen: number, buttons: number): number {
  const side = MARGIN + Math.max(1, buttons) * BAR_BUTTON;
  return Math.max(TITLE_LEAD, Math.min(TITLE_MAX, screen - 2 * side));
}

/** On left-aligned bars (Android, web), the left side holds only the back button (`1` button). */
export function chatTitleWidthLeft(screen: number, buttons: number): number {
  const left = MARGIN + BAR_BUTTON;
  const right = MARGIN + Math.max(1, buttons) * BAR_BUTTON;
  return Math.max(TITLE_LEAD, Math.min(TITLE_MAX, screen - left - right));
}

/** Concise unread-topic indicator shown in the chat header subtitle when followed threads have unread replies. */
export function unreadTopicsLine(lang: string | undefined, count: number): string | null {
  if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) return null;
  const n = Math.floor(count);
  if (n <= 0) return null;
  if (lang?.toLowerCase().startsWith("pt")) {
    return n === 1 ? "1 tópico não lido" : `${n} tópicos não lidos`;
  }
  return n === 1 ? "1 unread topic" : `${n} unread topics`;
}
