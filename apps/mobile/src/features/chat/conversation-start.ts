/**
 * What the start of a conversation shows (pure, so it is unit-tested). A new session (the pencil) is empty: no
 * greeting, no checklist, no first-day message, only the faint logo of the Doug in his own conversation. The first
 * session keeps the right hand's greeting and checklist, a new agent's checklist, the first-day message or a channel's
 * greeting, as before.
 */
export type ConversationStart = "fresh" | "rightHand" | "setup" | "firstDay" | "channelHello" | "quiet";

export function conversationStart(at: {
  fresh: boolean;
  isThread: boolean;
  dmAgent: boolean;
  rightHand: boolean;
  setupIntro: boolean;
  channelHello: boolean;
}): ConversationStart {
  if (at.fresh && !at.isThread) return "fresh";
  if (at.dmAgent && at.rightHand) return "rightHand";
  if (at.dmAgent && at.setupIntro) return "setup";
  if (at.dmAgent && !at.isThread) return "firstDay";
  if (at.channelHello && !at.isThread) return "channelHello";
  return "quiet";
}

/** Whether the list's top (over the first messages) carries the greeting or checklist: only in the first session. */
export const introAtTop = (start: ConversationStart) => start === "rightHand" || start === "setup";
