import { jidPhone, type WhatsAppMessage } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { notifyWhatsAppMessage } from "../notification-producers";
import type { NotificationDeps } from "../notifications";
import { teamDougHere, type WhatsAppAccountRow } from "./accounts";
import { whatsappAgentState } from "./agent";
import { groupAgentState, type WhatsAppGroupConfigRow } from "./groups";

/** The media with words of its own in a notice; the rest go by their caption or their file's name. */
const MEDIA: Partial<Record<WhatsAppMessage["kind"], "voice" | "photo" | "sticker">> = {
  audio: "voice",
  image: "photo",
  sticker: "sticker",
};

/**
 * Tells a number's people that someone wrote and nobody answers them (docs/adr/doug-0001-whatsapp-numbers.md, addendum
 * 2026-12-21). Silent where the number answers by itself: a keyword's reply, or an agent at work on it (never one that
 * only suggests, nor one quiet, off or waiting on a person). In a group, only a message that calls the number: an @ to
 * it, or a reply to something it said.
 */
export async function tellPeopleOfMessage(
  deps: NotificationDeps,
  account: WhatsAppAccountRow,
  chatId: string,
  message: WhatsAppMessage,
  on: {
    /** An agent was given this message to answer. */
    answering: boolean;
    /** A keyword already answered it. */
    byRule: boolean;
    groupConfig: WhatsAppGroupConfigRow | null;
    /** Whether a group's message calls the number. */
    calls: () => Promise<boolean>;
  },
) {
  if (account.people.length === 0 || on.byRule) return;
  if (message.group && !(await on.calls())) return;
  const chats = schema.whatsappChats;
  const [chat] = await deps.db
    .select({
      jid: chats.jid,
      name: chats.name,
      group: chats.group,
      ignored: chats.ignored,
      agentOff: chats.agentOff,
      needsPerson: chats.needsPerson,
      personAt: chats.personAt,
      pausedUntil: chats.pausedUntil,
      memberUserId: chats.memberUserId,
    })
    .from(chats)
    .where(eq(chats.id, chatId));
  if (!chat || chat.ignored) return;
  if (on.answering) {
    const state = on.groupConfig
      ? groupAgentState(account, chat, on.groupConfig)
      : whatsappAgentState(account, chat).state;
    const suggests = !on.groupConfig && !teamDougHere(account, chat) && account.agentMode === "suggest";
    // `null` with a message handed on: a member's, answered in their own workspace on a shared number.
    if ((state === "on" && !suggests) || state === null) return;
  }
  const media = message.text ? undefined : MEDIA[message.kind];
  const phone = jidPhone(chat.jid);
  await notifyWhatsAppMessage(deps, {
    orgId: account.orgId,
    accountId: account.id,
    // One of the number's people writing to it from their own phone hears nothing of their own words.
    people: account.people.filter((userId) => userId !== chat.memberUserId),
    chatId,
    chatName: chat.name || (message.group ? "" : message.senderName) || (phone ? `+${phone}` : "WhatsApp"),
    sender: message.group ? message.senderName : undefined,
    text: message.text || (media ? "" : (message.media?.fileName ?? "")),
    media,
  });
}
