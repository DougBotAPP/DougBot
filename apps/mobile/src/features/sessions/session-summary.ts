import { keys } from "@dougbot/client";
import type { QueryClient } from "@tanstack/react-query";
import type { ChatSession, SessionSummary } from "../chat/sessions-logic";

/*
 * The phone's side of a session's compaction and of a channel-wide "Nova sessão"
 * (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-11-21): pure helpers plus the realtime reaction. The same
 * helpers as the sessions change's own, reading the phone's session type until `@dougbot/client` has it here.
 */

/** What "Sessões anteriores" says under a session's name: its summary once written, one short line. */
export function summaryLine(summary: SessionSummary | null | undefined, max = 140): string | null {
  if (summary?.status !== "done" || !summary.text) return null;
  const text = summary.text.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** What is still open in a closed session, for a second line (none when nothing is). */
export const openItemsOf = (summary: SessionSummary | null | undefined) =>
  summary?.status === "done" ? summary.openItems : [];

/** The quiet line a new session starts with on the phone: who started it (`null`: nobody named, the pencil's own). */
export function startedByOf(session: Pick<ChatSession, "startedBy"> | null | undefined, meId: string) {
  const by = session?.startedBy;
  if (!by) return null;
  return by.id === meId ? { you: true as const, name: by.name } : { you: false as const, name: by.name };
}

/** The shared hooks' sessions list (`sessionKeys.list` in `@dougbot/client`'s conversation hooks). */
const sharedListKey = (orgId: string, channelId: string) => ["org", orgId, "channel", channelId, "sessions"] as const;

/**
 * `conversation.session` reached this conversation: someone started a session here (in a channel, everyone's screen
 * empties to it) or the closed one got its summary. The shared hooks' list, the redesign's own list
 * (`["vidro", "sessions", …]`) and, for a new session, the messages are read again.
 */
export function onSessionEvent(
  qc: QueryClient,
  orgId: string,
  event: { channelId: string; change: "started" | "summarized" },
) {
  void qc.invalidateQueries({ queryKey: sharedListKey(orgId, event.channelId) });
  void qc.invalidateQueries({ queryKey: ["vidro", "sessions", orgId, event.channelId] });
  if (event.change === "started") void qc.invalidateQueries({ queryKey: keys.messages(orgId, event.channelId) });
}
