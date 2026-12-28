import { brandTree } from "@dougbot/i18n/brand";
import { type AppLocale, DEFAULT_LOCALE, isAppLocale } from "@dougbot/i18n/locale";
import { fillPluralGaps, type LocaleStrings } from "@dougbot/i18n/plurals";
import type { i18n as I18n } from "i18next";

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

/**
 * Cold-start boot subsets for split locales (`en`, `pt-BR`): avoids parsing ~140 KB of deferred screen strings
 * before Frame-0 while keeping every initial-screen key warm.
 */
const BOOT_LOADERS: Partial<Record<AppLocale, () => LocaleStrings>> = {
  en: () => (require("./keys.en") as { featureKeysEnBoot: LocaleStrings }).featureKeysEnBoot,
  "pt-BR": () => (require("./keys.pt-BR") as { featureKeysPtBRBoot: LocaleStrings }).featureKeysPtBRBoot,
};

/** Deferred non-boot namespaces loaded after Frame-0 (or synchronously on first miss in `parseMissingKeyHandler`). */
const REST_LOADERS: Partial<Record<AppLocale, () => LocaleStrings>> = {
  en: () => (require("./keys.en.rest") as { featureKeysEnRest: LocaleStrings }).featureKeysEnRest,
  "pt-BR": () => (require("./keys.pt-BR.rest") as { featureKeysPtBRRest: LocaleStrings }).featureKeysPtBRRest,
};

const loaded: Partial<Record<AppLocale, LocaleStrings>> = {};
const loadedBoot: Partial<Record<AppLocale, LocaleStrings>> = {};
const loadedRest: Partial<Record<AppLocale, LocaleStrings>> = {};

/** Whether `code` splits its feature strings into a cold-start boot subset and a deferred rest module. */
export function hasDeferredFeatureLocale(code: AppLocale): boolean {
  return Boolean(BOOT_LOADERS[code] && REST_LOADERS[code]);
}

/** Parses and caches only the cold-start boot feature strings for split locales (full locale for unsplit ones). */
export function loadFeatureBootLocale(code: AppLocale): LocaleStrings {
  const bootLoader = BOOT_LOADERS[code];
  if (!bootLoader) return loadFeatureLocale(code);
  let entry = loadedBoot[code];
  if (!entry) {
    entry = bootLoader();
    loadedBoot[code] = entry;
  }
  return entry;
}

/** Parses and caches the deferred non-boot feature strings synchronously on demand (null for unsplit locales). */
export function loadFeatureRestLocale(code: AppLocale): LocaleStrings | null {
  const restLoader = REST_LOADERS[code];
  if (!restLoader) return null;
  let entry = loadedRest[code];
  if (!entry) {
    entry = restLoader();
    loadedRest[code] = entry;
  }
  return entry;
}

/** Parses and caches a single feature locale on demand without loading the remaining languages. */
export function loadFeatureLocale(code: AppLocale): LocaleStrings {
  let entry = loaded[code];
  if (!entry) {
    entry = LOADERS[code]();
    loaded[code] = entry;
  }
  return entry;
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

const hydratedRest = new WeakMap<I18n, Set<AppLocale>>();

/** Whether the deferred feature strings for `code` are already merged into `instance`. */
export function isFeatureRestHydrated(instance: I18n, code: AppLocale): boolean {
  return !hasDeferredFeatureLocale(code) || Boolean(hydratedRest.get(instance)?.has(code));
}

/**
 * Synchronously loads and merges the deferred non-boot feature strings for `code` into `instance`.
 * Used both after Frame-0 and synchronously inside `parseMissingKeyHandler` so a deferred key accessed
 * before Frame-0 completes resolves immediately with zero raw-key flash.
 */
export function hydrateFeatureRestSync(instance: I18n, code: AppLocale): boolean {
  if (!hasDeferredFeatureLocale(code)) return false;
  let set = hydratedRest.get(instance);
  if (!set) {
    set = new Set();
    hydratedRest.set(instance, set);
  }
  if (set.has(code)) return false;
  set.add(code);
  const rest = loadFeatureRestLocale(code);
  if (!rest) return false;
  const mobile = brandTree(fillPluralGaps(code, rest));
  instance.addResourceBundle(code, "translation", { mobile }, true, false);
  return true;
}

/** Schedules asynchronous post-Frame-0 hydration of deferred feature strings for `codes`. */
export function scheduleFeatureRestHydration(instance: I18n, codes: readonly AppLocale[]) {
  const pending = codes.filter((code) => !isFeatureRestHydrated(instance, code));
  if (pending.length === 0) return;
  const hydrate = () => {
    for (const code of pending) hydrateFeatureRestSync(instance, code);
  };
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => setTimeout(hydrate, 0));
  } else {
    setTimeout(hydrate, 0);
  }
}

/**
 * Synchronous `parseMissingKeyHandler` fallback for deferred `mobile.*` keys: hydrates `keys.*.rest.ts`
 * on first miss and resolves the real translation immediately so no raw key ever flashes on screen.
 */
export function createFeatureMissingKeyHandler(instance: I18n) {
  return (key: string, defaultValue?: string, options?: Record<string, unknown>) => {
    if (key.startsWith("mobile.")) {
      const rawLng = typeof options?.lng === "string" ? options.lng : instance.language;
      const target = isAppLocale(rawLng) ? rawLng : DEFAULT_LOCALE;
      const hydratedTarget = hydrateFeatureRestSync(instance, target);
      const hydratedFallback = target !== DEFAULT_LOCALE ? hydrateFeatureRestSync(instance, DEFAULT_LOCALE) : false;
      if (hydratedTarget || hydratedFallback) {
        return instance.t(key, options as never);
      }
    }
    return defaultValue ?? key;
  };
}
