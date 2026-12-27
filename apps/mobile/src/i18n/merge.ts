import { brandTree } from "@dougbot/i18n/brand";
import { type AppLocale, appLocale, DEFAULT_LOCALE, isAppLocale } from "@dougbot/i18n/locale";
import { fillPluralGaps, type LocaleStrings } from "@dougbot/i18n/plurals";
import { deepMerge } from "@dougbot/i18n/tree";
import { type LocaleAssetModule, readLocaleAsset, readLocaleAssetSync } from "./locale-asset";

export type { AppLocale };
export { DEFAULT_LOCALE, deepMerge };

const LOADERS: Record<AppLocale, () => LocaleAssetModule> = {
  en: () => (require("./keys.en") as { mobileEn: LocaleStrings }).mobileEn,
  "pt-BR": () => (require("./keys.pt-BR") as { mobilePtBR: LocaleStrings }).mobilePtBR,
  es: () => require("./locales/es.json") as LocaleAssetModule,
  fr: () => require("./locales/fr.json") as LocaleAssetModule,
  de: () => require("./locales/de.json") as LocaleAssetModule,
  it: () => require("./locales/it.json") as LocaleAssetModule,
  nl: () => require("./locales/nl.json") as LocaleAssetModule,
  ja: () => require("./locales/ja.json") as LocaleAssetModule,
  ko: () => require("./locales/ko.json") as LocaleAssetModule,
  "zh-Hans": () => require("./locales/zh-Hans.json") as LocaleAssetModule,
  id: () => require("./locales/id.json") as LocaleAssetModule,
  tr: () => require("./locales/tr.json") as LocaleAssetModule,
  pl: () => require("./locales/pl.json") as LocaleAssetModule,
  ru: () => require("./locales/ru.json") as LocaleAssetModule,
};

const loaded: Partial<Record<AppLocale, LocaleStrings>> = {};
const inflight: Partial<Record<AppLocale, Promise<LocaleStrings>>> = {};

/** Synchronously loads and caches a mobile base locale if inline or already on disk; returns `null` if async. */
export function tryLoadMobileLocaleSync(code: AppLocale): LocaleStrings | null {
  const cached = loaded[code];
  if (cached) return cached;
  const parsed = readLocaleAssetSync(LOADERS[code]());
  if (parsed) loaded[code] = parsed;
  return parsed;
}

/** Parses and caches a single mobile base locale on demand without loading the other 13 languages. */
export function loadMobileLocale(code: AppLocale): LocaleStrings {
  return tryLoadMobileLocaleSync(code) ?? {};
}

/** Loads and caches a single mobile base locale asynchronously from its raw UTF-8 asset when not inline. */
export function loadMobileLocaleAsync(code: AppLocale): Promise<LocaleStrings> {
  const sync = tryLoadMobileLocaleSync(code);
  if (sync) return Promise.resolve(sync);
  let pending = inflight[code];
  if (!pending) {
    pending = readLocaleAsset(LOADERS[code]()).then(
      (parsed) => {
        loaded[code] = parsed;
        delete inflight[code];
        return parsed;
      },
      (error) => {
        delete inflight[code];
        throw error;
      },
    );
    inflight[code] = pending;
  }
  return pending;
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
    const mobile = brandTree(fillPluralGaps(code, more ? deepMerge(base, more) : base));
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
