import type { Channel, ChannelActivityDelta, ChannelLastMessage } from "../api/types";
import { landedAfter } from "./timeline";

/** The server counts at most this many unread per channel (`MAX_CHANNEL_UNREAD`; the apps show "99+"). */
export const MAX_CHANNEL_UNREAD = 100;

/**
 * A list written into from events reads again from the server once it is this old: what no event says (a message
 * deleted, an edit of the last one, an event this app missed without losing its socket) is right again by then.
 */
export const CHANNELS_PATCHED_FOR_MS = 5 * 60_000;

const isLast = (v: unknown): v is ChannelLastMessage => {
  const l = v as Partial<ChannelLastMessage> | null;
  return (
    !!l &&
    typeof l.id === "string" &&
    typeof l.preview === "string" &&
    typeof l.authorType === "string" &&
    (l.authorId === null || typeof l.authorId === "string") &&
    (l.authorName === null || typeof l.authorName === "string") &&
    (l.mediaKind === null || typeof l.mediaKind === "string") &&
    (l.meta === null || typeof l.meta === "object") &&
    typeof l.createdAt === "string"
  );
};

/** A delta this app can take: what an older or newer server sends that it can't read has the list read instead. */
export function activityDeltaOf(v: unknown): ChannelActivityDelta | null {
  const d = v as Partial<ChannelActivityDelta> | null | undefined;
  if (!d || typeof d.id !== "string" || typeof d.at !== "string" || Number.isNaN(Date.parse(d.at))) return null;
  if (typeof d.unread !== "boolean") return null;
  if (d.last !== null && !isLast(d.last)) return null;
  return { id: d.id, at: d.at, unread: d.unread, mention: d.mention === true, last: d.last };
}

/**
 * The channel list with a new top-level message written in, as `GET …/channels` would answer it now
 * (docs/adr/doug-0238-channel-activity-delta.md): its preview, and one more unread (and mention) unless I read past it
 * already; said again, only its preview. `"same"`: nothing changes (the list has it as it is, or it changes nothing). Null: the list must be read, because
 * this can't be told from what the app holds (a channel it doesn't list or I'm not in, a list with a newer message,
 * which may or may not count this one, or a message that counts without a preview).
 */
export function channelsWithActivity(
  list: readonly Channel[],
  channelId: string,
  delta: ChannelActivityDelta,
): Channel[] | "same" | null {
  if (!delta.unread && !delta.last) return "same";
  if (!delta.last) return null;
  const index = list.findIndex((c) => c.id === channelId);
  const channel = list[index];
  if (!channel?.isMember) return null;
  const at = Date.parse(delta.at);
  const had = channel.lastMessage;
  const last = { ...delta.last, id: delta.id, createdAt: delta.at };
  if (had?.id === delta.id) {
    // Said again (a message changed in place that still counts as new): its words may have changed, its count not.
    if (JSON.stringify(had) === JSON.stringify(last)) return "same";
    const out = list.slice();
    out[index] = { ...channel, lastMessage: last };
    return out;
  }
  if (had) {
    const hadAt = Date.parse(had.createdAt);
    // Newer than this one (events crossed a read): whether that read counted this one can't be told.
    if (Number.isNaN(hadAt) || hadAt > at || (hadAt === at && had.id > delta.id)) return null;
  }
  const readAt = channel.lastReadAt ? Date.parse(channel.lastReadAt) : Number.NaN;
  const unread = delta.unread && (Number.isNaN(readAt) || landedAfter({ id: delta.id, createdAt: delta.at }, readAt));
  const next: Channel = {
    ...channel,
    lastMessage: last,
    ...(unread
      ? {
          unreadCount: Math.min(MAX_CHANNEL_UNREAD, (channel.unreadCount ?? 0) + 1),
          mentionCount: delta.mention
            ? Math.min(MAX_CHANNEL_UNREAD, (channel.mentionCount ?? 0) + 1)
            : (channel.mentionCount ?? 0),
        }
      : {}),
  };
  const out = list.slice();
  out[index] = next;
  return out;
}
