import type { WhatsAppChatSuggestion } from "../whatsapp/types";

/** A null reference is a follow-up drafted before anyone replied. A page may contain only our messages. */
export function staleWhatsAppSuggestion(suggestion: WhatsAppChatSuggestion | null, latestInboundId: string | null) {
  return suggestion != null && latestInboundId != null && suggestion.forMessageId !== latestInboundId;
}
