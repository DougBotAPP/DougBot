import { BRAND_NAME, brandName, brandTree } from "@dougbot/i18n/brand";
import { byLocale, fixedLocales, type Resources, renderCatalog, withPlatformKeys } from "@dougbot/i18n/catalog";
import { type AppLocale, DEFAULT_LOCALE, isAppLocale, pickLocale } from "@dougbot/i18n/locale";
import { fillPluralGaps, type LocaleStrings } from "@dougbot/i18n/plurals";
import { lazyLocales, loadRawLocale } from "@dougbot/i18n/sync";
import { deepMerge } from "@dougbot/i18n/tree";
import { loadFeatureLocale } from "../features/i18n/locales";

export type { AppLocale };
export { DEFAULT_LOCALE, deepMerge, pickLocale };

const LOADERS: Record<AppLocale, () => LocaleStrings> = {
  en: () => (require("./keys.en") as { mobileEn: LocaleStrings }).mobileEn,
  "pt-BR": () => (require("./keys.pt-BR") as { mobilePtBR: LocaleStrings }).mobilePtBR,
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

export const MOBILE = lazyLocales(LOADERS);
export const loadMobileLocale = (code: AppLocale) => MOBILE[code];

function mobileStrings(code: AppLocale, extra?: object) {
  const base = MOBILE[code];
  return fillPluralGaps(code, extra ? deepMerge(base, extra) : base);
}

/** Each app language uses its own base, plus optional screen strings under mobile.*. */
export function withMobileKeys(resources: Resources, extra: Partial<Record<AppLocale, object>> = {}) {
  return withPlatformKeys(resources, "mobile", (locale) => {
    const code = isAppLocale(locale) ? locale : DEFAULT_LOCALE;
    return brandTree(mobileStrings(code, extra[code]));
  });
}

/** The shipped catalogs already use the default brand (checked in lazy-locale-properties). */
const complete = fixedLocales((code) => ({
  ...fillPluralGaps(code, loadRawLocale(code)),
  mobile: mobileStrings(code, loadFeatureLocale(code)),
}));
export const phoneBundles = byLocale((code) => {
  const words = complete[code];
  return { translation: brandName() === BRAND_NAME ? words : renderCatalog(words) };
});
