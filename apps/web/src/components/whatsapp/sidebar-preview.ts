import type { WhatsAppChat } from "@dougbot/client";
import { useTranslation } from "react-i18next";

/**
 * Minimal WhatsApp conversation preview strings and phone/title helpers shared between the sidebar
 * (`WhatsAppParts`) and the full WhatsApp screens (`words.ts`), keeping the sidebar decoupled from
 * the full bilingual WhatsApp dictionary.
 */
export const sidebarPreviewEn = {
  you: "You",
  group: "Group",
  unknown: "Unknown number",
  kind: {
    image: "Photo",
    video: "Video",
    audio: "Voice message",
    document: "Document",
    sticker: "Sticker",
    location: "Location",
    contact: "Contact",
    poll: "Poll",
    other: "Message",
    deleted: "Message deleted",
  },
};

export type SidebarPreviewWords = typeof sidebarPreviewEn;

export const sidebarPreviewPtBR: SidebarPreviewWords = {
  you: "Você",
  group: "Grupo",
  unknown: "Número desconhecido",
  kind: {
    image: "Foto",
    video: "Vídeo",
    audio: "Mensagem de voz",
    document: "Documento",
    sticker: "Figurinha",
    location: "Localização",
    contact: "Contato",
    poll: "Enquete",
    other: "Mensagem",
    deleted: "Mensagem apagada",
  },
};

/** The sidebar preview words in the given language: Portuguese for `pt-*`, English for every other. */
export function sidebarPreviewWords(language?: string | null): SidebarPreviewWords {
  return language?.toLowerCase().startsWith("pt") ? sidebarPreviewPtBR : sidebarPreviewEn;
}

/** The sidebar preview words in the person's active language. */
export function useSidebarPreviewWords(): SidebarPreviewWords {
  const { i18n } = useTranslation();
  return sidebarPreviewWords(i18n.language);
}

/** A phone's digits as people read them: Brazil's shape for `55…`, a plain `+` for the rest. */
export function showPhone(digits: string | null): string {
  if (!digits) return "";
  const br = /^55(\d{2})(\d{4,5})(\d{4})$/.exec(digits);
  return br ? `+55 ${br[1]} ${br[2]}-${br[3]}` : `+${digits}`;
}

/** What a conversation is called: the name WhatsApp told, else its number, else what kind it is. */
export const chatTitle = (chat: WhatsAppChat, w: Pick<SidebarPreviewWords, "group" | "unknown">) =>
  chat.name || showPhone(chat.phone) || (chat.group ? w.group : w.unknown);

/** A message's words for the list: its text, or its kind's name when it has none. */
export const preview = (kind: string, text: string, w: Pick<SidebarPreviewWords, "kind">) =>
  text || (kind in w.kind ? w.kind[kind as keyof SidebarPreviewWords["kind"]] : kind === "text" ? "" : w.kind.other);
