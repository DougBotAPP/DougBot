import type { WhatsAppChat, WhatsAppChatFilter, WhatsAppMessage, WhatsAppQuote } from "../whatsapp/types";
import type { chatWords } from "./whatsapp-words";

type Labels = Pick<typeof chatWords.en, "group" | "unknown" | "kind">;

/** A number as WhatsApp writes it: "+55 11 99999-0000" for a Brazilian one, "+<digits>" for anyone else. */
export function showPhone(digits: string | null | undefined): string {
  if (!digits) return "";
  const br = /^55(\d{2})(\d{4,5})(\d{4})$/.exec(digits);
  return br ? `+55 ${br[1]} ${br[2]}-${br[3]}` : `+${digits}`;
}

/** What a conversation is called: the name WhatsApp told, else its number, else what kind it is. */
export function chatTitle(chat: Pick<WhatsAppChat, "name" | "phone" | "group">, w: Labels): string {
  return chat.name || showPhone(chat.phone) || (chat.group ? w.group : w.unknown);
}

export function kindName(kind: string, w: Labels): string {
  return Object.hasOwn(w.kind, kind) ? w.kind[kind as keyof Labels["kind"]] : w.kind.other;
}

export function previewOf(kind: string, text: string, w: Labels): string {
  return text || (kind === "text" ? "" : kindName(kind, w));
}

/** A message as the field's reply bar and a bubble quote it. */
export function quoteOf(m: WhatsAppMessage): WhatsAppQuote {
  return {
    id: m.id,
    fromMe: m.fromMe,
    senderName: m.senderName,
    senderPhone: m.senderPhone,
    kind: m.kind,
    body: m.body.slice(0, 300),
  };
}

/** The agent left it to a person. A server that doesn't say so apart tells it by where the agent stands. */
export const waitsForPerson = (chat: WhatsAppChat) => chat.needsPerson ?? chat.agent === "person";

/** What waits on the person: a conversation the agent left to them, or one with a reply ready to send. */
export const waitsOnPerson = (chat: WhatsAppChat) => waitsForPerson(chat) || Boolean(chat.suggestion);

export function matchesChatFilter(chat: WhatsAppChat, chatFilter: WhatsAppChatFilter): boolean {
  if (chatFilter === "ignored" || chat.ignored) return chatFilter === "ignored" && !!chat.ignored;
  switch (chatFilter) {
    case "suggestions":
      return Boolean(chat.suggestion);
    case "needs_person":
      return waitsForPerson(chat);
    case "unread":
      return chat.unread > 0;
    case "awaiting_reply":
      return chat.awaitingReply === true || (!chat.lastFromMe && Boolean(chat.lastAt));
    case "clients":
      return Boolean(chat.client);
    case "groups":
      return chat.group;
    default:
      return true;
  }
}

export function chatCounts(chats: readonly WhatsAppChat[]) {
  let needs_person = 0,
    suggestions = 0,
    unread = 0;
  for (const chat of chats) {
    if (chat.ignored) continue;
    if (waitsForPerson(chat)) needs_person++;
    if (chat.suggestion) suggestions++;
    if (chat.unread > 0) unread++;
  }
  return { needs_person, suggestions, unread };
}
