import { brandTree } from "@dougbot/i18n/brand";
import { type AppLocale, appLocale, DEFAULT_LOCALE, isAppLocale } from "@dougbot/i18n/locale";
import { fillPluralGaps, type LocaleStrings } from "@dougbot/i18n/plurals";
import { deepMerge } from "@dougbot/i18n/tree";

export type { AppLocale };
export { DEFAULT_LOCALE, deepMerge };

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

const loaded: Partial<Record<AppLocale, LocaleStrings>> = {};

/** Parses and caches a single mobile base locale on demand without loading the other 13 languages. */
export function loadMobileLocale(code: AppLocale): LocaleStrings {
  let entry = loaded[code];
  if (!entry) {
    entry = LOADERS[code]();
    loaded[code] = entry;
  }
  return entry;
}

/** The app's own strings per language (English is the source; a missing key falls back to it), loaded lazily. */
export const MOBILE = {} as Record<AppLocale, LocaleStrings>;
for (const code of Object.keys(LOADERS) as AppLocale[]) {
  Object.defineProperty(MOBILE, code, {
    enumerable: true,
    configurable: true,
    get: () => loadMobileLocale(code),
  });
}

type Strings = Record<string, unknown>;
type Resources = Record<string, Record<string, Strings>>;

const isPlainTree = (v: unknown): v is Strings => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Shallow-first merge for mobile string trees: mobile base keys and feature keys occupy disjoint top-level groups
 * (`shared-i18n.test.ts`), so non-colliding groups copy by reference while any colliding key still merges deeply.
 */
function mergeMobileTrees(base: LocaleStrings, more: object): LocaleStrings {
  const out: Strings = { ...base };
  for (const k of Object.keys(more)) {
    const v = (more as Strings)[k];
    const prev = out[k];
    out[k] = prev !== undefined && isPlainTree(prev) && isPlainTree(v) ? deepMerge(prev, v) : v;
  }
  return out as LocaleStrings;
}

/**
 * The shared resources (`@dougbot/i18n`, i18next shape: locale -> namespace -> strings) with the app's
 * own strings added under `mobile` in every namespace, so `t("mobile.auth.social.failed")` works with
 * whatever namespace the shared package uses. `extra` adds more `mobile.*` strings per locale (the
 * screens' keys); a key a language lacks falls back to English through i18next's `fallbackLng`.
 */
export function withMobileKeys(
  resources: Record<string, Record<string, object>>,
  extra: Partial<Record<AppLocale, object>> = {},
): Resources {
  const out: Resources = {};
  for (const [locale, namespaces] of Object.entries(resources)) {
    const code = isAppLocale(locale) ? locale : DEFAULT_LOCALE;
    const more = extra[code];
    // DougBot: the app's own strings leave under this instance's name too (`brandTree`), as the shared ones do.
    const base = loadMobileLocale(code);
    const mobile = brandTree(fillPluralGaps(code, more ? mergeMobileTrees(base, more) : base));
    const merged: Record<string, Strings> = {};
    for (const [ns, strings] of Object.entries(namespaces)) merged[ns] = { ...(strings as Strings), mobile };
    out[locale] = merged;
  }
  return out;
}

/** The phone's languages (most preferred first) mapped to ours: "pt-PT" → pt-BR, "en-GB" → en, else English. */
export function pickLocale(tags: readonly (string | null | undefined)[]): AppLocale {
  return appLocale(tags) ?? DEFAULT_LOCALE;
}
