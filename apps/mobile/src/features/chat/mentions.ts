/**
 * The "@" picker's pure logic (same rules as the web's composer, `useMentionSearch` and `mentionQuery`):
 * the word being typed right before the caret, who matches (the channel's members first, then the rest of
 * the workspace), the part of the name or handle that matched, and the text after picking.
 */

import type { Agent } from "@dougbot/client";
import { channelQuery, insertChannelRef } from "@dougbot/client/lib/channel-refs";
import { mentionReaches } from "@dougbot/client/lib/right-hand";

const NON_ASCII = /[^\x20-\x7e]/;

/** Lowercase, accent-free: "João" → "joao" (same length for composed text). */
export const fold = (s: string) =>
  NON_ASCII.test(s)
    ? s
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
    : s.toLowerCase();

/** "@que" right before the caret (start of text or after a space or bracket); null when not typing one. */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const m = text.slice(0, caret).match(/(^|[\s(])@([\p{L}\p{N}_-]{0,32})$/u);
  if (!m) return null;
  const query = m[2] ?? "";
  return { start: caret - query.length - 1, query };
}

export interface MentionAgent {
  id: string;
  name: string;
  handle: string;
  role?: string | null;
  /** The server's `canTalk` (absent = yes): agents that don't answer me aren't offered. */
  canTalk?: boolean;
  builtin?: Agent["builtin"];
}

export interface MentionPerson {
  userId: string;
  name: string;
  handle: string;
  email?: string;
}

export interface MentionOption {
  key: string;
  type: "agent" | "person";
  id: string;
  name: string;
  handle: string;
  /** The agent's role ("Marketing"); null for people and agents without one. */
  role: string | null;
  /** In this conversation (always true when there is no member list, e.g. a DM). */
  inChannel: boolean;
  /** Where the query matched, to underline it: in the name or in the handle, `[start, end)`. */
  match: { in: "name" | "handle"; start: number; end: number } | null;
}

/** How many rows the picker shows (a phone's card above the keyboard). */
export const MENTION_LIMIT = 6;

const defaultCollator = new Intl.Collator(undefined);

interface FoldedMention {
  rawName: string;
  rawHandle: string;
  rawExtra: string;
  name: string;
  handle: string;
  hay: string;
  nameSameLen: boolean;
  handleSameLen: boolean;
}

const mentionFoldCache = new WeakMap<object, FoldedMention>();

function foldedMentionOf(source: object, name: string, handle: string, extra: string): FoldedMention {
  const cached = mentionFoldCache.get(source);
  if (cached && cached.rawName === name && cached.rawHandle === handle && cached.rawExtra === extra) return cached;
  const fName = fold(name);
  const fHandle = fold(handle);
  const fExtra = extra ? fold(extra) : "";
  const entry: FoldedMention = {
    rawName: name,
    rawHandle: handle,
    rawExtra: extra,
    name: fName,
    handle: fHandle,
    hay: `${fName} ${fHandle} ${fExtra}`,
    nameSameLen: fName.length === name.length,
    handleSameLen: fHandle.length === handle.length,
  };
  mentionFoldCache.set(source, entry);
  return entry;
}

interface Candidate {
  type: "agent" | "person";
  id: string;
  name: string;
  handle: string;
  role: string | null;
  inChannel: boolean;
  rank: number;
  folded: FoldedMention;
}

function compareCandidates(a: Candidate, b: Candidate): number {
  return Number(b.inChannel) - Number(a.inChannel) || a.rank - b.rank || defaultCollator.compare(a.name, b.name);
}

/**
 * Who "@<query>" can mean: agents I can talk to and the other people of the workspace, filtered by name,
 * handle or e-mail; members of the conversation first, then names or handles that start with the query,
 * then the rest, by name. `members` = a channel's members (`type:id` keys), and the right hand is in every channel
 * (`mentionReaches`); null = everyone is in (a DM).
 */
export function mentionOptions(input: {
  query: string;
  agents: readonly MentionAgent[];
  people: readonly MentionPerson[];
  meId: string | null;
  members: ReadonlySet<string> | null;
  limit?: number;
}): MentionOption[] {
  const limit = input.limit ?? MENTION_LIMIT;
  if (limit <= 0) return [];
  const q = fold(input.query);
  const members = input.members;
  const top: Candidate[] = [];
  const consider = (
    source: object,
    type: "agent" | "person",
    id: string,
    name: string,
    handle: string,
    role: string | null,
    extra: string,
    reached: boolean,
  ) => {
    const folded = foldedMentionOf(source, name, handle, extra);
    if (q && !folded.hay.includes(q)) return;
    const inChannel = reached || !members || members.has(`${type}:${id}`);
    const rank = !q || folded.name.startsWith(q) || folded.handle.startsWith(q) ? 0 : 1;
    const cand: Candidate = { type, id, name, handle, role, inChannel, rank, folded };
    if (top.length === limit && compareCandidates(cand, top[limit - 1] as Candidate) >= 0) return;
    let pos = top.length;
    while (pos > 0 && compareCandidates(cand, top[pos - 1] as Candidate) < 0) pos--;
    top.splice(pos, 0, cand);
    if (top.length > limit) top.pop();
  };
  for (let i = 0; i < input.agents.length; i++) {
    const a = input.agents[i] as MentionAgent;
    if (a.canTalk !== false) {
      consider(a, "agent", a.id, a.name, a.handle, a.role || null, "", mentionReaches(a, "channel"));
    }
  }
  for (let i = 0; i < input.people.length; i++) {
    const p = input.people[i] as MentionPerson;
    if (p.userId !== input.meId) {
      consider(p, "person", p.userId, p.name, p.handle, null, p.email ?? "", false);
    }
  }
  return top.map((c) => {
    let match: MentionOption["match"] = null;
    if (q) {
      const n = c.folded.nameSameLen ? c.folded.name.indexOf(q) : -1;
      if (n >= 0) {
        match = { in: "name", start: n, end: n + q.length };
      } else {
        const h = c.folded.handleSameLen ? c.folded.handle.indexOf(q) : -1;
        if (h >= 0) match = { in: "handle", start: h, end: h + q.length };
      }
    }
    return {
      key: `${c.type}:${c.id}`,
      type: c.type,
      id: c.id,
      name: c.name,
      handle: c.handle,
      role: c.role,
      inChannel: c.inChannel,
      match,
    };
  });
}

/** The text with "@handle " in place of the "@que" being typed, and where the caret goes. */
export function insertMention(
  text: string,
  token: { start: number; query: string },
  handle: string,
): { text: string; caret: number } {
  const end = token.start + 1 + token.query.length;
  const inserted = `@${handle} `;
  return {
    text: text.slice(0, token.start) + inserted + text.slice(end).replace(/^ /, ""),
    caret: token.start + inserted.length,
  };
}

/** A label split around the matched part: [before, matched, after]. */
export function splitMatch(value: string, range: { start: number; end: number } | null): [string, string, string] {
  if (!range || range.start < 0 || range.end > value.length) return [value, "", ""];
  return [value.slice(0, range.start), value.slice(range.start, range.end), value.slice(range.end)];
}

/** The "#channel" or "@who" being typed right before the caret (`sigil: "#"` for a channel); null when neither. */
export function refQuery(text: string, caret: number): { start: number; query: string; sigil?: "#" } | null {
  const channel = channelQuery(text, caret);
  return channel ? { ...channel, sigil: "#" } : mentionQuery(text, caret);
}

/** The text after picking from either list: "#name " for a channel, "@handle " for someone. */
export function insertRef(
  text: string,
  token: { start: number; query: string; sigil?: "#" },
  value: string,
): { text: string; caret: number } {
  return token.sigil === "#" ? insertChannelRef(text, token, value) : insertMention(text, token, value);
}
