import { keys, type Message } from "@dougbot/client";
import { messageKey, ordered } from "@dougbot/client/lib/message-order";
import { groupBy } from "@dougbot/ui/groups";
import type { QueryClient } from "@tanstack/react-query";
import { localVoiceMessage } from "./logic";
import type { VoiceSend } from "./outbox";

/** Oldest first within each conversation, independent of the other servers and threads. */
export const voiceLanes = (items: VoiceSend[]) =>
  groupBy(items, (x) => JSON.stringify([x.server ?? "", x.orgId, x.channelId, x.threadId ?? ""]));

/** Reconcile each loaded page once. The server message can arrive before the upload returns,
 * and a reply may already be in its thread while its local copy is still on the channel. */
export function showBubbles(qc: QueryClient, orgId: string, items: VoiceSend[], place: string) {
  const channels = groupBy(items, (x) =>
    x.orgId === orgId && (x.server ?? place) === place ? x.channelId : undefined,
  );
  for (const [channelId, takes] of channels) {
    const rows = takes.map(localVoiceMessage);
    const pages: [readonly string[], Message[]][] = [[keys.messages(orgId, channelId), rows]];
    for (const [id, replies] of groupBy(rows, (m) => m.threadId || undefined))
      pages.push([keys.thread(orgId, channelId, id), replies]);
    const confirmed = new Set<string>();
    for (const [key] of pages)
      for (const m of qc.getQueryData<Message[]>(key) ?? []) if (!m.local && m.clientId) confirmed.add(messageKey(m));
    for (const [key, additions] of pages)
      qc.setQueryData<Message[]>(key, (list) => {
        if (!list) return;
        const incoming = new Map(additions.map((m) => [messageKey(m), m]));
        // An acknowledgement may only update a bubble that still exists. Its reply
        // might have landed while the thread was closed, removing the channel copy.
        const present = new Set<string>();
        const kept = list.filter((m) => {
          if (!m.local || !incoming.has(messageKey(m))) return true;
          present.add(messageKey(m));
          return false;
        });
        for (const [id, m] of incoming)
          if (confirmed.has(id) || (m.meta?.voiceAccepted && !present.has(id))) incoming.delete(id);
        if (!incoming.size && kept.length === list.length) return;
        return ordered(kept.concat([...incoming.values()]));
      });
  }
}
