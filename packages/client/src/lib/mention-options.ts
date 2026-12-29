import type { Agent } from "../api/types";
import { mentionReaches } from "./right-hand";

import { norm as fold } from "./search-fold";

export { fold };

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

interface Directory {
  agents: readonly MentionAgent[];
  people: readonly MentionPerson[];
  meId: string | null;
  members: ReadonlySet<string> | null;
  kind?: "channel" | "dm";
  agentLabel?: (name: string) => string;
  limit?: number;
}

/** Normalize one directory snapshot once. Stable name order within each bucket breaks ties. */
export function createMentionSearch({
  agents,
  people,
  meId,
  members,
  kind = "channel",
  agentLabel,
  limit = MENTION_LIMIT,
}: Directory) {
  function index(
    type: "agent" | "person",
    id: string,
    name: string,
    handle: string,
    role: string | null,
    reached: boolean,
    email?: string,
  ) {
    const title = fold(name);
    const alias = fold(handle);
    const hay = type === "person" ? `${title} ${alias} ${fold(email ?? "")}` : `${title} ${alias}`;
    return { key: "", type, id, name, handle, role, inChannel: reached, label: name, title, alias, hay };
  }
  const rows: ReturnType<typeof index>[] = [];
  for (const a of agents) {
    if (a.canTalk !== false) rows.push(index("agent", a.id, a.name, a.handle, a.role || null, mentionReaches(a, kind)));
  }
  for (const p of people) {
    if (p.userId !== meId) rows.push(index("person", p.userId, p.name, p.handle, null, false, p.email));
  }
  let sorted = false;

  return (query: string): MentionOption[] => {
    const q = fold(query);
    if (!sorted) {
      if (q && !rows.some((row) => row.hay.includes(q))) return [];
      for (const row of rows) {
        row.key = `${row.type}:${row.id}`;
        if (row.type === "agent" && agentLabel) row.label = agentLabel(row.name);
        row.inChannel ||= !members || members.has(row.key);
      }
      rows.sort((a, b) => a.label.localeCompare(b.label));
      sorted = true;
    }
    const groups: (typeof rows)[] = [[], [], [], []];
    for (const row of rows) {
      if (q && !row.hay.includes(q)) continue;
      const prefix = row.title.startsWith(q) || row.alias.startsWith(q);
      const rank = (row.inChannel ? 0 : 2) + (prefix ? 0 : 1);
      const group = groups[rank];
      if (group && (limit < 0 || group.length < limit)) group.push(row);
      if (rank === 0 && group?.length === limit) break;
    }
    return groups
      .flat()
      .slice(0, limit)
      .map(({ key, type, id, name, handle, role, inChannel, title, alias }) => {
        // Only underline where folding preserved the original offsets.
        const n = q && title.length === name.length ? title.indexOf(q) : -1;
        const h = q && alias.length === handle.length ? alias.indexOf(q) : -1;
        const start = n >= 0 ? n : h;
        return {
          key,
          type,
          id,
          name,
          handle,
          role,
          inChannel,
          match: start < 0 ? null : { in: n >= 0 ? "name" : "handle", start, end: start + q.length },
        };
      });
  };
}

export function mentionOptions(input: Directory & { query: string }): MentionOption[] {
  return createMentionSearch(input)(input.query);
}
