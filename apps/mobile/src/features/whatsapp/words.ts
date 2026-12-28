import { useTranslation } from "react-i18next";
import type { WhatsAppWordsBase } from "./words.en";

interface WhatsAppTick {
  sending: string;
  sent: string;
  delivered: string;
  read: string;
  received: string;
  failed: string;
}

export type WhatsAppWords = WhatsAppWordsBase & { tick: WhatsAppTick };

const TICK_EN: WhatsAppTick = {
  sending: "Sending",
  sent: "Sent",
  delivered: "Delivered",
  read: "Read",
  received: "",
  failed: "Failed",
};

const TICK_PT: WhatsAppTick = {
  sending: "Enviando",
  sent: "Enviada",
  delivered: "Entregue",
  read: "Lida",
  received: "",
  failed: "Não enviada",
};

let enCache: WhatsAppWords | null = null;
let ptCache: WhatsAppWords | null = null;

/**
 * The WhatsApp screens' words on the phone, loaded lazily so only the active language is parsed.
 * Portuguese for any `pt`, English for everything else.
 */
export const whatsappWords = (language: string | undefined): WhatsAppWords => {
  if (language?.toLowerCase().startsWith("pt")) {
    if (!ptCache) {
      const base = (require("./words.pt-BR") as { ptBRBase: WhatsAppWordsBase }).ptBRBase;
      ptCache = { ...base, tick: TICK_PT };
    }
    return ptCache;
  }
  if (!enCache) {
    const base = (require("./words.en") as { enBase: WhatsAppWordsBase }).enBase;
    enCache = { ...base, tick: TICK_EN };
  }
  return enCache;
};

/** The words in the app's language. */
export function useWhatsAppWords(): WhatsAppWords {
  const { i18n } = useTranslation();
  return whatsappWords(i18n.language);
}
