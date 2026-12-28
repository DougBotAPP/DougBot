import type { MarketplaceCategory } from "../marketplace/types";
import { type MarketplaceWords, marketplaceWordsEn } from "./marketplace-words-en";
import { marketplaceWordsPtBR } from "./marketplace-words-pt-BR";

/**
 * The Marketplace's words (docs/adr/doug-0114-marketplace-bots-skills.md). The feature is this instance's own, so its
 * words live in Portuguese and English, here for the web and the phone alike: any other language reads English.
 *
 * Each locale lives in its own leaf module (`marketplace-words-en`, `marketplace-words-pt-BR`) so callers that only
 * need one locale can import it directly or dynamically via `@dougbot/client/lib/marketplace-words-load`.
 */
export type { MarketplaceWords } from "./marketplace-words-en";
export { marketplaceWordsEn } from "./marketplace-words-en";
export { marketplaceWordsPtBR } from "./marketplace-words-pt-BR";

const isPortuguese = (language?: string) => language?.toLowerCase().startsWith("pt") === true;

/** Portuguese for `pt-*`, English for every other language. */
export const marketplaceWords = (language?: string): MarketplaceWords =>
  isPortuguese(language) ? marketplaceWordsPtBR : marketplaceWordsEn;

/** A category's name; one this build doesn't know reads as the server wrote it. */
export const categoryName = (w: MarketplaceWords, category: string) =>
  w.category[category as MarketplaceCategory] ?? category;

/** Human-readable comma-separated labels for internal 3-way part names (`name`, `description`, etc.). */
export const formatMarketplaceParts = (w: MarketplaceWords, parts: readonly string[]): string =>
  parts.map((part) => w.origin.parts[part as keyof MarketplaceWords["origin"]["parts"]] ?? part).join(", ");
