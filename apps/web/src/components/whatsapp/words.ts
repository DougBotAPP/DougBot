import { useWhatsAppLocalePack } from "./locale-store";
import type { WhatsAppWords } from "./words.en";

/**
 * The WhatsApp screens' words. This feature is this instance's own (docs/adr/doug-0001-whatsapp-numbers.md), so its
 * words live beside it, in Portuguese and English, instead of in every language's file: any other language reads
 * English, as it does for a string not yet translated. Each locale is split into its own chunk (`words.en.ts` and
 * `words.pt-BR.ts`) and loaded on demand via `locale-store.ts`.
 */
export { chatTitle, preview, type SidebarPreviewWords, showPhone } from "./sidebar-preview";
export type { WhatsAppWords };

/** The screens' words in the person's language: Portuguese for `pt-*`, English for every other. */
export function useWords(): WhatsAppWords {
  return useWhatsAppLocalePack().words;
}
