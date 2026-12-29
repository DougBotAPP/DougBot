import type { Channel, DirectMessage } from "../api/types";
import { hiddenDm } from "./audience";
import { frontOf, unreadOf } from "./dm-tabs";

/**
 * The conversations to load as soon as the app opens: unread ones first, then
 * the latest activity (channels I'm in and DMs), at most `count` channel ids. A DM with an agent is the conversation
 * its row opens (`frontOf`), not always the DM's own channel.
 */
export function recentConversations(
  channels: readonly Channel[],
  dms: readonly DirectMessage[],
  count: number,
): string[] {
  const all = new Map<string, { at: string; unread: number }>();
  for (const c of channels) {
    if (c.isMember && c.lastMessage)
      all.set(c.id, { at: c.lastMessage.createdAt, unread: c.muted ? 0 : (c.unreadCount ?? 0) });
  }
  for (const d of dms) {
    const front = frontOf(d);
    if (front.lastMessage) all.set(front.channelId, { at: front.lastMessage.createdAt, unread: unreadOf(d) });
  }
  return [...all]
    .sort(([, a], [, b]) => Number(b.unread > 0) - Number(a.unread > 0) || (a.at > b.at ? -1 : a.at < b.at ? 1 : 0))
    .slice(0, count)
    .map(([id]) => id);
}

/** Where a DM sorts: its latest message, or when it began while it has none, so a new DM lands on top. */
export const dmActivityAt = (d: Pick<DirectMessage, "lastMessage" | "openedAt">) =>
  d.lastMessage?.createdAt ?? d.openedAt ?? null;

/** How long a DM nobody wrote in stays in the sidebar: no row can be closed, and every visit to a person opens one. */
export const EMPTY_DM_SHOWN_MS = 24 * 3600_000;

/**
 * The sidebar's "Mensagens diretas": latest activity first, DMs with agents hidden from me left out, and one with no
 * message only while it is new.
 */
export const recentDms = <D extends Pick<DirectMessage, "with" | "lastMessage" | "openedAt">>(
  dms: readonly D[],
  hiddenAgents?: ReadonlySet<string>,
  now = Date.now(),
): D[] => {
  const cutoffIso = new Date(now - EMPTY_DM_SHOWN_MS).toISOString();
  return dms
    .filter((d) => {
      if (hiddenDm(d, hiddenAgents)) return false;
      if (d.lastMessage !== null) return true;
      const opened = d.openedAt ?? "";
      if (opened.length === 24 && opened.charCodeAt(23) === 90 && opened.charCodeAt(19) === 46) {
        return opened > cutoffIso;
      }
      return now - Date.parse(opened) < EMPTY_DM_SHOWN_MS;
    })
    .sort((a, b) => {
      const aa = dmActivityAt(a) ?? "";
      const bb = dmActivityAt(b) ?? "";
      return aa > bb ? -1 : aa < bb ? 1 : 0;
    });
};
