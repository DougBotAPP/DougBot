import type { AppLocale } from "@dougbot/i18n/locale";
import type { LocaleStrings } from "@dougbot/i18n/plurals";
import { lazyLocales } from "@dougbot/i18n/sync";

/**
 * The screens' strings, required only when a language is used: Metro bundles every file, while lazy `require`
 * thunks defer parsing ~2 MB of unused translations until that locale is actually requested.
 */
const LOADERS: Record<AppLocale, () => LocaleStrings> = {
  en: () => (require("./keys.en") as { featureKeysEn: LocaleStrings }).featureKeysEn,
  "pt-BR": () => (require("./keys.pt-BR") as { featureKeysPtBR: LocaleStrings }).featureKeysPtBR,
  es: () => require("./locales/es.json") as LocaleStrings,
  fr: () => require("./locales/fr.json") as LocaleStrings,
  de: () => require("./locales/de.json") as LocaleStrings,
  it: () => require("./locales/it.json") as LocaleStrings,
  nl: () => require("./locales/nl.json") as LocaleStrings,
  ja: () => require("./locales/ja.json") as LocaleStrings,
  ko: () => require("./locales/ko.json") as LocaleStrings,
  "zh-Hans": () => require("./locales/zh-Hans.json") as LocaleStrings,
  id: () => require("./locales/id.json") as LocaleStrings,
  tr: () => require("./locales/tr.json") as LocaleStrings,
  pl: () => require("./locales/pl.json") as LocaleStrings,
  ru: () => require("./locales/ru.json") as LocaleStrings,
};

export const FEATURES = lazyLocales(LOADERS);
export const loadFeatureLocale = (code: AppLocale) => FEATURES[code];
