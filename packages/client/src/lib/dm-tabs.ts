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
  const all: DmTabSummary[] = [dm, ...(dm.tabs ?? [])];
  const unread = all.filter((c) => c.unread > 0);
  return (unread.length ? unread : all).reduce((front, c) => (saidAt(c) > saidAt(front) ? c : front));
}

/** What a DM has unread, its tabs included. */
export const unreadOf = (dm: Pick<DirectMessage, "unread" | "tabs">) =>
  (dm.tabs ?? []).reduce((n, tab) => n + tab.unread, dm.unread);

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
export const unreadChannelsOf = (dm: Pick<DirectMessage, "channelId" | "unread" | "tabs"> | undefined) =>
  dm ? [dm, ...(dm.tabs ?? [])].filter((c) => c.unread > 0).map((c) => c.channelId) : [];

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
  return tabs.reduce<DmTab | undefined>(
    (latest, tab) => (tab.lastAt && Date.parse(tab.lastAt) > Date.parse(latest?.lastAt ?? "1970-01-01") ? tab : latest),
    undefined,
  );
}
