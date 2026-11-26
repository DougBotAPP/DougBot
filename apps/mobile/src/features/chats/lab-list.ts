import type { SidebarFolder, SidebarPins } from "@dougbot/client";
import { arrangeConversations, type ConversationKey } from "@dougbot/client/lib/lab-list";
import type { ConversationRow } from "./logic";

/*
 * Conversas as a chat app's list, the web's lab shape on the phone (docs/adr/doug-0045-simple-mode.md, addendum
 * 2026-11-26; docs/adr/doug-0070-native-chrome.md): one list, the Doug first, what the person pinned, then everything
 * by its last message, newest on top. Sections only for the person's own categories (`SidebarView.folders`). Pure, so
 * the order is unit-tested; the rules themselves are the web's (`@dougbot/client/lib/lab-list`).
 */

/** A row's key in the person's pins and categories: `a:` an agent, `p:` a person, `c:` a channel; null: neither. */
export function labKeyOf(r: ConversationRow): ConversationKey | null {
  if (r.kind === "channel") return `c:${r.channelId}`;
  if (r.kind === "dm") return `${r.with.type === "agent" ? "a" : "p"}:${r.with.id}`;
  return null;
}

/** A row of the list with its key, name and time, as the web's rules read it. */
export interface LabRow {
  key: ConversationKey;
  name: string;
  at: string | null;
  row: ConversationRow;
}

/** The keys the person pinned, in the three kinds of `SidebarView.pins`. */
export const pinnedKeys = (pins: SidebarPins) =>
  new Set<string>([
    ...pins.agents.map((id) => `a:${id}`),
    ...pins.people.map((id) => `p:${id}`),
    ...pins.channels.map((id) => `c:${id}`),
  ]);

/**
 * The list in its places. `rows` are the conversations (a DM row before a starter of the same agent: the first of a
 * key wins); `dougId` the right hand's agent id, always the first pinned row; `name` names a row for the sort by name
 * among those that never spoke.
 */
export function labHome(
  rows: readonly ConversationRow[],
  pins: SidebarPins,
  folders: readonly SidebarFolder[],
  dougId: string | undefined,
  name: (r: ConversationRow) => string,
): { pinned: LabRow[]; folders: { folder: SidebarFolder; rows: LabRow[] }[]; rest: LabRow[] } {
  const seen = new Set<string>();
  const listed: LabRow[] = [];
  for (const row of rows) {
    const key = labKeyOf(row);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    listed.push({ key, name: name(row), at: row.at, row });
  }
  const dougKey = dougId ? `a:${dougId}` : null;
  const doug = listed.find((r) => r.key === dougKey);
  const placed = arrangeConversations(
    listed.filter((r) => r.key !== dougKey),
    pinnedKeys(pins),
    folders,
  );
  return { ...placed, pinned: doug ? [doug, ...placed.pinned] : placed.pinned };
}
