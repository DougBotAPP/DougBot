import type { DirectMessage, DmTab, DmTabSummary } from "../api/types";

/**
 * The conversations open with one agent, as one row (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-12-21
 * (2)): the DM itself and the tabs "+" opened on a computer, each a channel of its own that the list of DMs keeps under
 * its agent (`DirectMessage.tabs`).
 */

/** When something was last said in it; a conversation with nothing yet has no time. */
const saidAt = (c: Pick<DmTabSummary, "lastMessage">) => (c.lastMessage ? Date.parse(c.lastMessage.createdAt) : 0);

/**
 * The conversation a DM's row stands for: the unread one said to last, else the one said to last. The DM itself while
 * no tab has anything newer.
 */
export function frontOf(dm: DirectMessage): DmTabSummary {
  const tabs = dm.tabs;
  if (!tabs?.length) return dm;
  let hasUnread = dm.unread > 0;
  let best: DmTabSummary = dm;
  let bestAt = saidAt(dm);
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i] as DmTabSummary;
    const tabUnread = tab.unread > 0;
    if (hasUnread) {
      if (!tabUnread) continue;
      const at = saidAt(tab);
      if (at > bestAt) {
        best = tab;
        bestAt = at;
      }
    } else if (tabUnread) {
      hasUnread = true;
      best = tab;
      bestAt = saidAt(tab);
    } else {
      const at = saidAt(tab);
      if (at > bestAt) {
        best = tab;
        bestAt = at;
      }
    }
  }
  return best;
}

/** What a DM has unread, its tabs included. */
export function unreadOf(dm: Pick<DirectMessage, "unread" | "tabs">): number {
  const tabs = dm.tabs;
  if (!tabs?.length) return dm.unread;
  let total = dm.unread;
  for (let i = 0; i < tabs.length; i++) total += (tabs[i] as DmTabSummary).unread;
  return total;
}

/**
 * A DM as a list's one row says it: what was said last and where it opens are those of the conversation in front, the
 * unread count is of all of them. `base` is the DM's own channel.
 */
export function frontRow(dm: DirectMessage): Omit<DirectMessage, "tabs"> & { base: string } {
  const { tabs: _, ...own } = dm;
  const { channelId, lastMessage, openedAt } = frontOf(dm);
  return { ...own, channelId, lastMessage, ...(openedAt && { openedAt }), unread: unreadOf(dm), base: dm.channelId };
}

/** The channels of a DM with something unread, its tabs included: what marking it read clears. */
export function unreadChannelsOf(dm: Pick<DirectMessage, "channelId" | "unread" | "tabs"> | undefined): string[] {
  if (!dm) return [];
  const tabs = dm.tabs;
  if (!tabs?.length) return dm.unread > 0 ? [dm.channelId] : [];
  const out: string[] = [];
  if (dm.unread > 0) out.push(dm.channelId);
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i] as DmTabSummary;
    if (tab.unread > 0) out.push(tab.channelId);
  }
  return out;
}

/** The DM a channel belongs to, whether it is the DM itself or one of its tabs. */
export const dmOfChannel = <D extends Pick<DirectMessage, "channelId" | "tabs">>(
  dms: readonly D[] | undefined,
  channelId: string,
) => dms?.find((d) => d.channelId === channelId || d.tabs?.some((tab) => tab.channelId === channelId));

/** The DMs with one conversation read; the same list when it had nothing unread. */
export function withTabRead(dms: DirectMessage[], channelId: string): DirectMessage[] {
  const read = <T extends { channelId: string; unread: number }>(c: T): T =>
    c.channelId === channelId && c.unread > 0 ? { ...c, unread: 0 } : c;
  let changed = false;
  const next = dms.map((dm) => {
    const tabs = dm.tabs?.map(read);
    const own = read(dm);
    if (own === dm && !tabs?.some((tab, i) => tab !== dm.tabs?.[i])) return dm;
    changed = true;
    return tabs ? { ...own, tabs } : own;
  });
  return changed ? next : dms;
}

/** The tab a window with no choice of its own opens on: the one said to last, wherever that was. */
export function latestTab(tabs: readonly DmTab[]): DmTab | undefined {
  let latest: DmTab | undefined;
  let bestAt = 0;
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i] as DmTab;
    if (!tab.lastAt) continue;
    const at = Date.parse(tab.lastAt);
    if (at > bestAt) {
      latest = tab;
      bestAt = at;
    }
  }
  return latest;
}
