import { locateLanguage } from "@dougbot/client/lib/country-locale";
import { localePreferences } from "@dougbot/client/lib/locale-sync";
import { type AppLocale, translationOptions } from "@dougbot/i18n/locale";
import { getLocales } from "expo-localization";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { DEFAULT_LOCALE, phoneBundles, pickLocale } from "@/i18n/merge";
import { readValueSync, writeValue } from "@/lib/storage";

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

export const preferences = localePreferences("locale", "locale-pending", readValueSync, writeValue);
export const { read: readLocaleState } = preferences;

export function startLocale(): AppLocale {
  const { stored } = readLocaleState();
  return stored && stored !== "auto" ? stored : deviceLocale();
}

/** Shows the app in `code`, parsing its strings the first time. */
export function setLocale(code: AppLocale) {
  if (!i18n.hasResourceBundle(code, "translation")) {
    i18n.addResourceBundle(code, "translation", phoneBundles[code].translation, false, false, { skipCopy: true });
  }
  void i18n.changeLanguage(code);
}

/** i18next with the shared strings plus the app's `mobile.*` ones; initialized once, synchronously. */
export function setupI18n(): typeof i18n {
  if (i18n.isInitialized) return i18n;
  const lng = startLocale();
  void i18n.use(initReactI18next).init({
    resources: Object.fromEntries([...new Set([lng, DEFAULT_LOCALE])].map((code) => [code, phoneBundles[code]])),
    ...translationOptions(lng),
  });
  // ponytail: a Hermes without Intl.ListFormat gets plain commas in `format.list`; drop once every supported Hermes has it.
  if (typeof Intl.ListFormat === "undefined") i18n.services.formatter?.add("list", (v: string[]) => v.join(", "));
  return i18n;
}

export { i18n };
