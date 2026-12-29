import type { TFunction } from "i18next";

const numberFormats = new Map<string, Intl.NumberFormat>();
function formatBalance(locale: string, value: number) {
  const key = locale || "default";
  let fmt = numberFormats.get(key);
  if (!fmt) {
    if (numberFormats.size >= 16) numberFormats.clear();
    fmt = new Intl.NumberFormat(locale || undefined);
    numberFormats.set(key, fmt);
  }
  return fmt.format(value);
}

/**
 * Why voice messages wait for credits (docs/adr/doug-0135-doug-wallet.md §8.6), with the balance when the wallet said
 * it: the same words on every phone, the iPhone's too, which adds no credits (`lib/store-rules.ts`).
 */
export function voiceCreditsBody(t: TFunction, language: string, balance: number | null) {
  const words = [t("voice.settings.noCreditsBody")];
  if (balance !== null) {
    const credits = t("wallet.creditsCount", { count: balance, formatted: formatBalance(language, balance) });
    words.push(t("voice.settings.balance", { credits }));
  }
  return words.join(" ");
}
