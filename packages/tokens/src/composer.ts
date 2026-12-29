export const stripSlash = (s: string) => (s.startsWith("/") ? s.slice(1) : s).toLowerCase();

export interface SearchableCommand {
  key: string;
  label: string;
  aliases?: readonly string[];
  keywords?: readonly string[];
  description?: unknown;
}

/** Scores and filters slash commands (exact > exact alias > prefix > alias prefix > substring > keywords/description). */
export function rankSlashCommands<T extends SearchableCommand>(commands: readonly T[], rawQuery: string): T[] {
  const q = stripSlash(rawQuery.trim());
  if (!q) return [...commands];
  const scored: { item: T; score: number; index: number }[] = [];
  for (let i = 0; i < commands.length; i++) {
    const c = commands[i];
    if (!c) continue;
    const primary = stripSlash(c.label);
    const aliases = (c.aliases ?? []).map(stripSlash);
    const keywords = (c.keywords ?? []).map((k) => k.toLowerCase());
    const desc = typeof c.description === "string" ? c.description.toLowerCase() : "";
    let score = 0;
    if (primary === q) score = 1000;
    else if (aliases.includes(q)) score = 950;
    else if (primary.startsWith(q)) score = 850;
    else if (aliases.some((a) => a.startsWith(q))) score = 800;
    else if (primary.includes(q)) score = 650;
    else if (aliases.some((a) => a.includes(q))) score = 600;
    else if (keywords.some((k) => k.startsWith(q))) score = 450;
    else if (keywords.some((k) => k.includes(q))) score = 350;
    else if (desc.includes(q)) score = 200;
    if (score > 0) scored.push({ item: c, score, index: i });
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map((s) => s.item);
}

/** "@que" right before the caret (start of text or after a space or bracket); null when not typing one. */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  // Up to 32 Unicode code points, the marker and its left boundary.
  const m = text.slice(Math.max(0, caret - 66), caret).match(/(^|[\s(])@([\p{L}\p{N}_-]{0,32})$/u);
  if (!m) return null;
  const query = m[2] ?? "";
  return { start: caret - query.length - 1, query };
}

export function isCurrencyAmountQuery(query: string): boolean {
  return /^\d/.test(query.trimStart());
}

/** A dollar trigger has no length cap. Only a whitespace boundary makes a short suffix sufficient. */
export function skillQuery(text: string, caret: number) {
  const end = Math.max(0, Math.min(caret, text.length));
  let before = text.slice(Math.max(0, end - 128), end);
  if (end > 128 && !/\s/.test(before)) before = text.slice(0, end);
  const query = /(?:^|[\s([{"'“‘])\$([^\s]*)$/.exec(before)?.[1];
  if (query === undefined || isCurrencyAmountQuery(query)) return null;
  return { start: end - query.length - 1, query };
}

export function insertSuggestion(
  text: string,
  token: { start: number; query: string },
  prefix: "@" | "#" | "[[" | "$" | "/skill:",
  value: string,
  consume = false,
) {
  const end = token.start + prefix.length + token.query.length;
  const wiki = prefix === "[[";
  const tail = text.slice(end).replace(wiki ? /^\]\]\s?/ : /^ /, "");
  const inserted = consume && (wiki || prefix === "@") ? "" : `${prefix}${value}${wiki ? "]]" : ""} `;
  return { text: text.slice(0, token.start) + inserted + tail, caret: token.start + inserted.length };
}

export function insertMention(text: string, token: { start: number; query: string }, handle: string) {
  return insertSuggestion(text, token, "@", handle);
}
