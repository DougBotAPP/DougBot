import { useTranslation } from "react-i18next";

/** The Review sidebar label, kept out of the full video-review dictionary so first-screen chrome doesn't pull it in. */
export const reviewTitle = (language: string | undefined): string =>
  (language ?? "").toLowerCase().startsWith("pt") ? "Revisão" : "Review";

export function useReviewTitle(): string {
  const { i18n } = useTranslation();
  return reviewTitle(i18n.language);
}
