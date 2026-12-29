/**
 * The `#channel` reference rules shared by the server (`parseChannelNames`), the apps' renderer
 * (`@dougbot/client/lib/channel-refs`) and both composers, so what one suggests the others recognise.
 */

/**
 * `#name` after a space or punctuation, never `a#b`, `&#39;` or `##`. It holds a letter, so `PR #123` or `#42` stays
 * an issue number even where a channel is named with digits only.
 */
export const CHANNEL_REF = /(^|[^\w#&/])#(?=[0-9_-]{0,79}[a-zA-Z])([a-zA-Z0-9][a-zA-Z0-9_-]{0,79})(?![\w-])/g;

const WS_CHAR = /^\s$/;

function isQueryChar(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45;
}

function isChannelLead(c: number): boolean {
  if (c === 40 || c === 32 || (c >= 9 && c <= 13)) return true;
  if (c < 0xa0) return false;
  return WS_CHAR.test(String.fromCharCode(c));
}

/** "#que" right before the caret (start of text or after a space or bracket); null when not typing one. */
export function channelQuery(text: string, caret: number): { start: number; query: string } | null {
  const c = Math.trunc(caret);
  const end = Number.isNaN(c) ? 0 : c < 0 ? Math.max(0, text.length + c) : Math.min(c, text.length);
  let i = end;
  const minHash = Math.max(0, end - 81);
  while (i > minHash && isQueryChar(text.charCodeAt(i - 1))) i--;
  if (i === 0 || end - i > 80 || text.charCodeAt(i - 1) !== 35) return null;
  const hashIdx = i - 1;
  if (hashIdx > 0 && !isChannelLead(text.charCodeAt(hashIdx - 1))) return null;
  const query = text.slice(i, end);
  return { start: caret - query.length - 1, query };
}

/** The text with "#name " in place of the "#que" being typed, and where the caret goes. */
export function insertChannelRef(
  text: string,
  token: { start: number; query: string },
  name: string,
): { text: string; caret: number } {
  const end = token.start + 1 + token.query.length;
  const inserted = `#${name} `;
  return {
    text: text.slice(0, token.start) + inserted + text.slice(end).replace(/^ /, ""),
    caret: token.start + inserted.length,
  };
}
