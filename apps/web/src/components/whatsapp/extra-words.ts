import type { ExtraWords } from "./extra-words.en";
import { useWhatsAppLocalePack } from "./locale-store";

/**
 * Words of a WhatsApp number's automatic replies, Meta connection, spoken directions, Pix and board
 * (docs/adr/doug-0001-whatsapp-numbers.md), split per locale (`extra-words.en.ts` and `extra-words.pt-BR.ts`) like
 * the feature's other words (`words.ts`).
 */
export type { ExtraWords };

/** The words in the person's language: Portuguese for `pt-*`, English for every other. */
export function useExtraWords(): ExtraWords {
  return useWhatsAppLocalePack().extra;
}
