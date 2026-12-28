import type { MarketplaceWords } from "./marketplace-words-en";

const isPortuguese = (language?: string) => language?.toLowerCase().startsWith("pt") === true;

/**
 * Loads only the active locale's Marketplace word tree on demand (`marketplace-words-pt-BR` or `marketplace-words-en`)
 * without statically referencing either catalog, so bundlers emit two separate per-locale chunks.
 */
export const loadMarketplaceWords = (language?: string): Promise<MarketplaceWords> =>
  isPortuguese(language)
    ? import("./marketplace-words-pt-BR").then((m) => m.marketplaceWordsPtBR)
    : import("./marketplace-words-en").then((m) => m.marketplaceWordsEn);
