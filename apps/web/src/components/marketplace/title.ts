import { useTranslation } from "react-i18next";

const isPt = (language: string | undefined) => (language ?? "").toLowerCase().startsWith("pt");

/** The Marketplace's sidebar label, kept out of the full feature dictionary so first-screen chrome doesn't pull it in. */
export const marketplaceTitle = (_language: string | undefined): string => "Marketplace";

/** The agent settings card title for Marketplace publishing, matching `marketplaceWords(language).publishing.cardTitle`. */
export const marketplaceCardTitle = (language: string | undefined): string =>
  isPt(language) ? "Template do Marketplace" : "Marketplace template";

export function useMarketplaceTitle(): string {
  const { i18n } = useTranslation();
  return marketplaceTitle(i18n.language);
}

export function useMarketplaceCardTitle(): string {
  const { i18n } = useTranslation();
  return marketplaceCardTitle(i18n.language);
}
