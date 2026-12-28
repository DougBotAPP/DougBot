import { locateLanguage } from "@dougbot/client/lib/country-locale";
import type { LocaleState } from "@dougbot/client/lib/locale-sync";
import { type AppLocale, isAppLocale, LOCALE_CODES } from "@dougbot/i18n/locale";
import { fillPluralGaps, type LocaleStrings } from "@dougbot/i18n/plurals";
import { getLocales } from "expo-localization";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import {
  createFeatureMissingKeyHandler,
  hasDeferredFeatureLocale,
  loadFeatureBootLocale,
  loadFeatureLocale,
  scheduleFeatureRestHydration,
} from "@/features/i18n/locales";
import { DEFAULT_LOCALE, pickLocale, withMobileKeys } from "@/i18n/merge";
import { readValueSync, writeValue } from "@/lib/storage";

/**
 * The shared strings, required only when the language is used: Metro bundles every file but runs one only on its
 * first `require`, so the phone starts with English and its own language parsed.
 */
const SHARED: Record<AppLocale, () => LocaleStrings> = {
  en: () => require("@dougbot/i18n/en").en,
  "pt-BR": () => require("@dougbot/i18n/pt-BR").ptBR,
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

const bundle = (code: AppLocale) =>
  withMobileKeys(
    { [code]: { translation: fillPluralGaps(code, SHARED[code]()) } },
    { [code]: hasDeferredFeatureLocale(code) ? loadFeatureBootLocale(code) : loadFeatureLocale(code) },
  )[code] ?? {};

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

/** Shows the app in `code`, parsing its strings the first time. */
export function setLocale(code: AppLocale) {
  if (!i18n.hasResourceBundle(code, "translation")) {
    for (const [ns, strings] of Object.entries(bundle(code))) i18n.addResourceBundle(code, ns, strings);
    scheduleFeatureRestHydration(i18n, [code]);
  }
  void i18n.changeLanguage(code);
}

/** i18next with the shared strings plus the app's `mobile.*` ones; initialized once, synchronously. */
export function setupI18n(): typeof i18n {
  if (i18n.isInitialized) return i18n;
  const lng = startLocale();
  const startupCodes = [...new Set<AppLocale>([lng, DEFAULT_LOCALE])];
  void i18n.use(initReactI18next).init({
    resources: Object.fromEntries(startupCodes.map((code) => [code, bundle(code)])),
    lng,
    fallbackLng: DEFAULT_LOCALE,
    supportedLngs: LOCALE_CODES,
    load: "currentOnly",
    interpolation: { escapeValue: false },
    initAsync: false,
    parseMissingKeyHandler: createFeatureMissingKeyHandler(i18n),
  });
  // ponytail: a Hermes without Intl.ListFormat gets plain commas in `format.list`; drop once every supported Hermes has it.
  if (typeof Intl.ListFormat === "undefined") i18n.services.formatter?.add("list", (v: string[]) => v.join(", "));
  scheduleFeatureRestHydration(i18n, startupCodes);
  return i18n;
}

export { i18n };
