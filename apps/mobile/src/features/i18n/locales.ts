import type { AppLocale } from "@dougbot/i18n/locale";
import type { LocaleStrings } from "@dougbot/i18n/plurals";
import { type LocaleAssetModule, readLocaleAsset, readLocaleAssetSync } from "@/i18n/locale-asset";

/**
 * The screens' strings, loaded only when a language is used: `en` and `pt-BR` stay inline in JS while the 12
 * non-default locales ship as raw UTF-8 static assets outside Hermes bytecode and are parsed on demand.
 */
const LOADERS: Record<AppLocale, () => LocaleAssetModule> = {
  en: () => (require("./keys.en") as { featureKeysEn: LocaleStrings }).featureKeysEn,
  "pt-BR": () => (require("./keys.pt-BR") as { featureKeysPtBR: LocaleStrings }).featureKeysPtBR,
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

/** Synchronously loads and caches a feature locale if inline or already on disk; returns `null` if async. */
export function tryLoadFeatureLocaleSync(code: AppLocale): LocaleStrings | null {
  const cached = loaded[code];
  if (cached) return cached;
  const parsed = readLocaleAssetSync(LOADERS[code]());
  if (parsed) loaded[code] = parsed;
  return parsed;
}

/** Parses and caches a single feature locale on demand without loading the remaining languages. */
export function loadFeatureLocale(code: AppLocale): LocaleStrings {
  return tryLoadFeatureLocaleSync(code) ?? {};
}

/** Loads and caches a single feature locale asynchronously from its raw UTF-8 asset when not inline. */
export function loadFeatureLocaleAsync(code: AppLocale): Promise<LocaleStrings> {
  const sync = tryLoadFeatureLocaleSync(code);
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

/** The screens' strings per language, backed by lazy getters so unaccessed locales stay unparsed. */
export const FEATURES = {} as Record<AppLocale, LocaleStrings>;
for (const code of Object.keys(LOADERS) as AppLocale[]) {
  Object.defineProperty(FEATURES, code, {
    enumerable: true,
    configurable: true,
    get: () => loadFeatureLocale(code),
  });
}
