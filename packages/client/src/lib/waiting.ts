import { compareUtc } from "@dougbot/ui/session-roots";
import type { AppNotification, WaitingItem } from "../api/types";

/**
 * What waits on me in this conversation with its card not on the loaded timeline (older than what is loaded, or in
 * one of its threads): the cards that are loaded speak for themselves. In a thread's view, only that thread's.
 * `since`: where the current session starts (docs/adr/doug-0056-conversation-sessions.md): what an earlier session
 * left waiting is behind "Sessões anteriores" and in Decisões, not "aqui".
 */
export function waitingAway(
  items: readonly WaitingItem[] | undefined,
  channelId: string,
  threadId: string | null,
  loaded: Pick<ReadonlySet<string>, "has">,
  since: string | null = null,
): WaitingItem[] {
  return (items ?? []).filter(
    (i) =>
      // A routine's alert (doug-0165) has no card to answer in the message it opens.
      i.kind !== "routine_alert" &&
      i.source.channelId === channelId &&
      typeof i.source.messageId === "string" &&
      !loaded.has(i.source.messageId) &&
      (threadId === null || i.source.threadId === threadId) &&
      (since === null || compareUtc(i.since, since) >= 0),
  );
}

/** A waiting item as the inbox row it is a view of, for what opens a notification. */
export const waitingNotification = (item: WaitingItem): AppNotification => ({
  id: item.id,
  kind: item.kind,
  waiting: true,
  actors: item.asker ? [item.asker] : [],
  count: 1,
  source: item.source,
  // A routine's alert (doug-0165) opens as its own words when it has no message.
  latest:
    item.kind === "routine_alert"
      ? {
          title: item.question,
          ...(item.detail ? { text: item.detail } : {}),
          ...(item.dueAt ? { dueAt: item.dueAt } : {}),
        }
      : {},
  readAt: null,
  doneAt: null,
  snoozedUntil: null,
  createdAt: item.since,
  updatedAt: item.since,
});
