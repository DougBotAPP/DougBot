/**
 * The conversation list's scroll rules, kept pure so they can be tested: when the list follows new
 * content, which rows just arrived at the bottom (they animate in), what sits below the person while
 * they read older ones (the round button's count and the "Novas" line), and where the person was while
 * something covered the list.
 */

/**
 * The list follows new content only while the person is this close to the end, as a fraction of the
 * visible height (Legend List's `maintainScrollAtEndThreshold`, measured from the physical end since 3.7:
 * about Bluesky's 100 points). Farther up, they are reading: nothing moves and the round button counts what arrived.
 */
export const STICK_TO_END_THRESHOLD = 0.15;

export interface ScrollRow {
  key: string;
  /** A message (day dividers, markers and cards of what works never count). */
  kind: "message" | "other";
  /** A message row's message id, in the order the server posted them. */
  id?: string;
  /** Written by the person reading (never counts as new for them). */
  mine?: boolean;
  /** Who wrote it or is working ("agent:<id>", "person:<id>"): the pill's faces and names. */
  who?: string;
  /** The sticker or GIF an agent adds after its reply (ADR 0091): never news of its own (no count, no "Novas"). */
  silent?: boolean;
  /** Someone else's message that @mentions the person reading: the round button's count turns red. */
  mentionsMe?: boolean;
}

/** Only posted message rows can anchor an arrival. The permanent work row would mask every append. */
export function appendedMessages(prev: readonly ScrollRow[], next: readonly ScrollRow[]): ScrollRow[] {
  if (!prev.length || lastSeenKey(prev) === lastSeenKey(next)) return [];
  const before = new Set<string>();
  for (const r of prev) if (r.kind === "message") before.add(r.key);
  const added: ScrollRow[] = [];
  for (let i = next.length - 1; i >= 0; i--) {
    const row = next[i];
    if (row?.kind !== "message") continue;
    if (before.has(row.key)) return added.reverse();
    added.push(row);
  }
  return [];
}

/** The last message row: where the person has read up to when they are at the end. */
export function lastSeenKey(rows: readonly ScrollRow[]): string | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i] as ScrollRow;
    if (r.kind === "message") return r.key;
  }
  return null;
}

export interface Unseen {
  /** New messages below (an agent still at work isn't one yet). */
  messages: number;
  /** Where the "Novas" line goes: the first new message. */
  firstKey: string | null;
  /** Who wrote the new messages, in order, once each. */
  authors: string[];
  /** Who writes now ("Theo escrevendo"), once each: its reply comes below, whole once posted (the screen's runs). */
  working: string[];
  /** One of the new messages @mentions the person reading. */
  mentionsMe: boolean;
}

/**
 * What arrived below the last row the person saw, theirs left out ("↓ 2 novas · Marina e Ada · Atlas escrevendo"), and
 * the messages posted after `seenPostedId` (the one posted last when they were at the end, `lastPostedId`) in a place
 * above that row (`PLACE_KEPT_MS`): they land there and are still new.
 */
export function unseenBelow(rows: readonly ScrollRow[], seenKey: string | null, seenPostedId?: string): Unseen {
  const none: Unseen = { messages: 0, firstKey: null, authors: [], working: [], mentionsMe: false };
  if (!seenKey) return none;
  const at = rows.findIndex((r) => r.key === seenKey);
  // Its row left (a settled approval): only what was posted since counts.
  if (at < 0 && seenPostedId === undefined) return none;
  const out = none;
  // Most conversations have only a handful of authors. Index larger groups once.
  let authors: Set<string> | undefined;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] as ScrollRow;
    const postedSince = seenPostedId !== undefined && r.id !== undefined && r.id > seenPostedId;
    if ((at < 0 || i <= at) && !(r.kind === "message" && postedSince)) continue;
    if (r.kind !== "message" || r.mine || r.silent) continue;
    out.firstKey ??= r.key;
    out.messages++;
    if (r.mentionsMe) out.mentionsMe = true;
    if (r.who) {
      if (authors) authors.add(r.who);
      else if (!out.authors.includes(r.who)) {
        out.authors.push(r.who);
        if (out.authors.length > 16) authors = new Set(out.authors);
      }
    }
  }
  if (authors) out.authors = [...authors];
  return out;
}

/**
 * Where the person is in the conversation, kept while something covers it (a sheet, the agent's computer): at the
 * end, or reading, with the scroll, a row on screen and where that row was (rows above can change size meanwhile).
 */
export type Place = { end: true } | { end: false; scroll: number; key: string | null; position: number | null };

/** How far the list may drift from a kept place before it is put back (points). */
export const PLACE_SLACK = 40;

/**
 * What puts a kept place back on screen, or null when it is still there: the end (`"end"`), or the scroll that
 * shows the row where it was, either way the list moved (toward older messages or toward the end).
 */
export function placeCorrection(
  place: Place,
  now: { scroll: number; distanceFromEnd: number; positionOf: (key: string) => number | undefined },
): "end" | number | null {
  if (place.end) return now.distanceFromEnd > PLACE_SLACK ? "end" : null;
  const at = place.key !== null ? now.positionOf(place.key) : undefined;
  const moved = at !== undefined && place.position !== null ? at - place.position : 0;
  const target = place.scroll + moved;
  return Math.abs(now.scroll - target) > PLACE_SLACK ? target : null;
}
