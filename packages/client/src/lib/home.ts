import type { AppNotification, Channel, DirectMessage, DmTabSummary, Routine, WaitingItem } from "../api/types";
import { frontRow } from "./dm-tabs";
import { isVisible, sortWaiting } from "./notifications";
import { can } from "./permissions";
import { type StartPlace, startPlace } from "./start-place";
import { looksUnread } from "./unread";

/**
 * Início (ADR 0108): what opens when the app starts and the home's sections. Pure:
 * the web's Início and the phone's start draw them.
 */

export { type StartPlace, startPlace };

/** How many rows a section of Início shows before "Ver tudo". */
export const HOME_ROWS = 5;
/** How long something an agent finished stays news on Início. */
export const DONE_MS = 7 * 86_400_000;

const DONE_KINDS: ReadonlySet<string> = new Set(["mission_finished", "routine_finished", "agent_reply"]);

const isDone = (n: AppNotification) =>
  DONE_KINDS.has(n.kind) || (n.kind === "issue_status" && n.latest.statusTo === "done");

/** "Esperando você", from the inbox: what still waits on me (not done, not snoozed), in the inbox's order. */
export const homeWaiting = (items: AppNotification[], now = Date.now()) =>
  sortWaiting(items.filter((n) => n.waiting && isVisible(n, now)));

const byNewest = (a: { updatedAt: string }, b: { updatedAt: string }) =>
  b.updatedAt < a.updatedAt ? -1 : b.updatedAt > a.updatedAt ? 1 : 0;

/**
 * My widgets that stopped updating (ADR 0135): they show in "Waiting on you" with Resolve until their next good
 * update resolves them, though nothing waits on them. Newest first.
 */
export const homeWidgetFailures = (items: AppNotification[], now = Date.now()) =>
  items.filter((n) => n.kind === "widget_failed" && isVisible(n, now)).sort(byNewest);

/** Mentions of me not read yet. */
export const homeMentions = (items: AppNotification[], now = Date.now()) =>
  items.filter((n) => n.kind === "mention" && n.readAt === null && isVisible(n, now));

/**
 * "Desde a sua última visita": what an agent finished that I haven't seen, newest first. Unread is the inbox's own
 * "not seen yet", on any device, so no visit time is kept.
 */
export const homeDone = (items: AppNotification[], now = Date.now()) =>
  items
    .filter((n) => isDone(n) && n.readAt === null && isVisible(n, now) && now - Date.parse(n.updatedAt) <= DONE_MS)
    .sort(byNewest);

/**
 * The next runs of active scheduled routines, soonest first. A widget's own routine (ADR 0135) is left out: it redoes
 * its widget in place, and one every 30 minutes would fill the list.
 */
export function upcomingRoutines<T extends Pick<Routine, "active" | "nextRunAt"> & { target?: Routine["target"] }>(
  routines: readonly T[],
  now = Date.now(),
  max = 3,
): T[] {
  const dated: [T, number][] = [];
  for (let i = 0; i < routines.length; i++) {
    const r = routines[i];
    if (!r || !r.active || r.target?.type === "widget" || !r.nextRunAt) continue;
    const ts = Date.parse(r.nextRunAt);
    if (ts > now) dated.push([r, ts]);
  }
  dated.sort((a, b) => a[1] - b[1]);
  return dated.slice(0, max).map(([r]) => r);
}

/** What this person may do of a new workspace's setup, from this membership and the agents they own. */
export const stepPermissions = (
  org: { permissions?: readonly string[] } | null | undefined,
  meId: string | null | undefined,
  agents: readonly { ownerUserId: string | null }[],
) => ({
  createAgents: can(org, "create_agents"),
  connectAi: can(org, "manage_credentials") || (meId != null && agents.some((a) => a.ownerUserId === meId)),
  talk: can(org, "talk_to_agents"),
  invite: can(org, "invite_people"),
  routines: can(org, "manage_routines"),
  pay: can(org, "manage_billing"),
});

/**
 * Whether an ask waiting on me already stands for an unread conversation, so "Esperando você" lists it once, as the ask:
 * the same conversation, asked at its top level, or in a thread whose asked message is the conversation's latest.
 * An ask in a thread leaves the conversation's other unread words on their own row, and so does a routine's alert
 * (doug-0165), which stands only for the message it opens.
 */
export const askStandsFor = (
  ask: Pick<WaitingItem, "source" | "kind">,
  conversation: { channelId: string; lastMessageId?: string | null | undefined },
) => {
  const { channelId, dmId, threadId, messageId } = ask.source;
  if ((dmId ?? channelId) !== conversation.channelId) return false;
  return (
    (!threadId && ask.kind !== "routine_alert") || (messageId !== undefined && messageId === conversation.lastMessageId)
  );
};

/** Give each conversation's unread badge to at most one ask, keeping every distinct decision reachable.
 * Match before collapsing an agent's tabs so an ask in one tab never hides unread messages in another. */
export function homeUnread(
  asks: readonly Pick<WaitingItem, "id" | "source" | "kind">[],
  dms: readonly DirectMessage[],
  channels: readonly Channel[],
) {
  const unreadByAsk = new Map<string, number>();
  const dmChannels = new Set<string>();
  let asksByChannel: Map<string, Pick<WaitingItem, "id" | "source" | "kind">[]> | null = null;
  const getAsksByChannel = () => {
    if (asksByChannel) return asksByChannel;
    asksByChannel = new Map();
    for (let i = 0; i < asks.length; i++) {
      const ask = asks[i];
      if (!ask) continue;
      const cid = ask.source.dmId ?? ask.source.channelId;
      if (!cid) continue;
      const bucket = asksByChannel.get(cid);
      if (bucket) bucket.push(ask);
      else asksByChannel.set(cid, [ask]);
    }
    return asksByChannel;
  };
  const represented = (channelId: string, lastMessageId: string | undefined, unread: number) => {
    if (asks.length === 0) return false;
    const bucket = getAsksByChannel().get(channelId);
    if (!bucket) return false;
    let fallback: Pick<WaitingItem, "id" | "source" | "kind"> | undefined;
    for (let i = 0; i < bucket.length; i++) {
      const ask = bucket[i];
      if (!ask || !askStandsFor(ask, { channelId, lastMessageId })) continue;
      if (ask.source.messageId === lastMessageId) {
        unreadByAsk.set(ask.id, unread);
        return true;
      }
      fallback ??= ask;
    }
    if (!fallback) return false;
    unreadByAsk.set(fallback.id, unread);
    return true;
  };
  const remaining = <T extends DmTabSummary>(tab: T): T => {
    dmChannels.add(tab.channelId);
    return tab.unread > 0 && represented(tab.channelId, tab.lastMessage?.id, tab.unread) ? { ...tab, unread: 0 } : tab;
  };
  const unreadDms = dms.flatMap((dm) => {
    const row = frontRow({ ...remaining(dm), ...(dm.tabs && { tabs: dm.tabs.map(remaining) }) });
    return row.unread > 0 ? [row] : [];
  });
  const unreadChannels = channels.filter(
    (c) => !dmChannels.has(c.id) && looksUnread(c) && !represented(c.id, c.lastMessage?.id, c.unreadCount ?? 0),
  );
  return { unreadByAsk, unreadDms, unreadChannels, dmChannels, count: unreadDms.length + unreadChannels.length };
}
