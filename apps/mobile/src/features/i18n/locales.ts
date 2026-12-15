import type { AppLocale } from "@dougbot/i18n/locale";
import type { LocaleStrings } from "@dougbot/i18n/plurals";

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

const loaded: Partial<Record<AppLocale, LocaleStrings>> = {};

/** Parses and caches a single feature locale on demand without loading the remaining languages. */
export function loadFeatureLocale(code: AppLocale): LocaleStrings {
  let entry = loaded[code];
  if (!entry) {
    entry = LOADERS[code]();
    loaded[code] = entry;
  }
  return entry;
}

/** Whether `code` has already been parsed into memory in this process. */
export function isFeatureLocaleLoaded(code: AppLocale): boolean {
  return loaded[code] !== undefined;
}

/** The screens' strings per language, backed by lazy getters so unaccessed locales stay unparsed. */
export const FEATURES = {} as Record<AppLocale, LocaleStrings>;
for (const code of Object.keys(LOADERS) as AppLocale[]) {
  Object.defineProperty(FEATURES, code, {
    enumerable: true,
    configurable: true,
    get: () => loadFeatureLocale(code),
  });
}
