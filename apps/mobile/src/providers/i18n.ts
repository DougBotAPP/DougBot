import { locateLanguage } from "@dougbot/client/lib/country-locale";
import type { LocaleState } from "@dougbot/client/lib/locale-sync";
import { type AppLocale, isAppLocale, LOCALE_CODES, localeInfo } from "@dougbot/i18n/locale";
import { fillPluralGaps, type LocaleStrings } from "@dougbot/i18n/plurals";
import { getLocales } from "expo-localization";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { loadFeatureLocale } from "@/features/i18n/locales";
import { DEFAULT_LOCALE, pickLocale, withMobileKeys } from "@/i18n/merge";
import { readValueSync, writeValue } from "@/lib/storage";

/**
 * Boot-only shared subsets for the split ready locales (`en`, `pt-BR`): Metro evaluates each module on first
 * `require`, so Frame 0 parses only ~73 KB of boot strings instead of ~2.94 MB across both full languages.
 */
const SHARED_BOOT: Partial<Record<AppLocale, () => LocaleStrings>> = {
  en: () => require("@dougbot/i18n/en-boot").enBoot,
  "pt-BR": () => require("@dougbot/i18n/pt-BR-boot").ptBRBoot,
};

/** Deferred non-boot shared strings for split locales, merged after Frame 0 or synchronously on first miss. */
const SHARED_REST: Partial<Record<AppLocale, () => LocaleStrings>> = {
  en: () => require("@dougbot/i18n/en-rest").enRest,
  "pt-BR": () => require("@dougbot/i18n/pt-BR-rest").ptBRRest,
};

/** Full shared strings for non-split locales, required only when that language is actually used. */
const SHARED_FULL: Record<Exclude<AppLocale, "en" | "pt-BR">, () => LocaleStrings> = {
  es: () => require("@dougbot/i18n/locales/es.json"),
  fr: () => require("@dougbot/i18n/locales/fr.json"),
  de: () => require("@dougbot/i18n/locales/de.json"),
  it: () => require("@dougbot/i18n/locales/it.json"),
  nl: () => require("@dougbot/i18n/locales/nl.json"),
  ja: () => require("@dougbot/i18n/locales/ja.json"),
  ko: () => require("@dougbot/i18n/locales/ko.json"),
  "zh-Hans": () => require("@dougbot/i18n/locales/zh-Hans.json"),
  id: () => require("@dougbot/i18n/locales/id.json"),
  tr: () => require("@dougbot/i18n/locales/tr.json"),
  pl: () => require("@dougbot/i18n/locales/pl.json"),
  ru: () => require("@dougbot/i18n/locales/ru.json"),
};

/** Locales whose complete translation tree (boot + rest, or single JSON) is already loaded into `i18n`. */
const fullLocales = new Set<AppLocale>();

const bootBundle = (code: AppLocale) => {
  const loader = SHARED_BOOT[code] ?? SHARED_FULL[code as Exclude<AppLocale, "en" | "pt-BR">];
  return (
    withMobileKeys({ [code]: { translation: fillPluralGaps(code, loader()) } }, { [code]: loadFeatureLocale(code) })[
      code
    ] ?? {}
  );
};

/**
 * Ensures `code` has both its boot + mobile strings and (for split locales) its deferred `*-rest` bundle loaded.
 * Returns `true` if any new resources were added to `i18n`.
 */
function hydrateLocale(code: AppLocale): boolean {
  if (fullLocales.has(code)) return false;
  fullLocales.add(code);
  let added = false;
  if (!i18n.hasResourceBundle(code, "translation")) {
    for (const [ns, strings] of Object.entries(bootBundle(code)))
      i18n.addResourceBundle(code, ns, strings, true, false);
    added = true;
  }
  const loadRest = SHARED_REST[code];
  if (loadRest) {
    i18n.addResourceBundle(code, "translation", fillPluralGaps(code, loadRest()), true, false);
    added = true;
  }
  return added;
}

function scheduleDeferredHydration(lng: AppLocale) {
  const needsLng = !fullLocales.has(lng);
  const needsFallback = !localeInfo(lng).ready && !fullLocales.has(DEFAULT_LOCALE);
  if (!needsLng && !needsFallback) return;
  const timer = setTimeout(() => {
    if (needsLng) hydrateLocale(lng);
    if (needsFallback) hydrateLocale(DEFAULT_LOCALE);
  }, 0);
  if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
    timer.unref();
  }
}

let initialLanguage: AppLocale | undefined;
let lookup: Promise<AppLocale> | undefined;

export async function suggestPhoneLanguage() {
  if (readLocaleState().stored || initialLanguage) return;
  lookup ??= locateLanguage(deviceLocale(), fetch);
  const language = await lookup;
  if (readLocaleState().stored) return;
  initialLanguage = language;
  if (i18n.language !== language) setLocale(language);
}

export function deviceLocale(): AppLocale {
  if (initialLanguage) return initialLanguage;
  try {
    return pickLocale(getLocales().map((l) => l.languageTag));
  } catch {
    return DEFAULT_LOCALE;
  }
}

/** This phone's choice (a code or "auto"), kept through a restart and a sign-out. */
const LOCALE_KEY = "locale";
/** "1" while a choice made signed out waits for the next sign-in to reach the server. */
const PENDING_KEY = "locale-pending";

export function readLocaleState(): LocaleState {
  const stored = readValueSync(LOCALE_KEY);
  return {
    stored: stored === "auto" ? "auto" : isAppLocale(stored) ? stored : null,
    pending: readValueSync(PENDING_KEY) === "1",
  };
}

export function rememberLocale(store: AppLocale | "auto", pending: boolean) {
  void writeValue(LOCALE_KEY, store);
  void writeValue(PENDING_KEY, pending ? "1" : null);
}

function startLocale(): AppLocale {
  const { stored } = readLocaleState();
  return stored && stored !== "auto" ? stored : deviceLocale();
}

/** Shows the app in `code`, parsing its full strings the first time. */
export function setLocale(code: AppLocale) {
  hydrateLocale(code);
  if (!localeInfo(code).ready) hydrateLocale(DEFAULT_LOCALE);
  void i18n.changeLanguage(code);
}

/**
 * i18next with the active locale's boot subset plus the app's `mobile.*` strings; initialized synchronously for
 * Frame 0, while the ~1.4 MB `*-rest` chunk and fallback locale load asynchronously after first paint (or
 * synchronously on demand inside `parseMissingKeyHandler` so `t(...)` never returns a raw key).
 */
export function setupI18n(): typeof i18n {
  if (i18n.isInitialized) return i18n;
  const lng = startLocale();
  const bootCodes: AppLocale[] = localeInfo(lng).ready || lng === DEFAULT_LOCALE ? [lng] : [lng, DEFAULT_LOCALE];
  const resources = Object.fromEntries(
    bootCodes.map((code) => {
      if (!SHARED_REST[code]) fullLocales.add(code);
      return [code, bootBundle(code)];
    }),
  );
  let reentering = false;
  void i18n.use(initReactI18next).init({
    resources,
    lng,
    fallbackLng: DEFAULT_LOCALE,
    supportedLngs: LOCALE_CODES,
    load: "currentOnly",
    interpolation: { escapeValue: false },
    initAsync: false,
    parseMissingKeyHandler(key, defaultValue, options) {
      if (!reentering) {
        const cur = isAppLocale(i18n.language) ? i18n.language : lng;
        let loaded = hydrateLocale(cur);
        const checkOpts = options as Record<string, unknown> | undefined;
        if (!i18n.exists(key, checkOpts)) {
          if (hydrateLocale(DEFAULT_LOCALE)) loaded = true;
        }
        if (loaded) {
          reentering = true;
          try {
            return i18n.t(key, checkOpts);
          } finally {
            reentering = false;
          }
        }
      }
      return defaultValue !== undefined ? defaultValue : key;
    },
  });
  // ponytail: a Hermes without Intl.ListFormat gets plain commas in `format.list`; drop once every supported Hermes has it.
  if (typeof Intl.ListFormat === "undefined") i18n.services.formatter?.add("list", (v: string[]) => v.join(", "));
  scheduleDeferredHydration(lng);
  return i18n;
}

export { i18n };
