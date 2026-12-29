import { type AppLocale, DEFAULT_LOCALE, isAppLocale, pickLocale } from "@dougbot/i18n/locale";

import { readPref } from "../preferences";

export type { AppLocale };
export { DEFAULT_LOCALE, pickLocale };

/** This computer's choice in Preferences (`dougbot.desktop.locale`, shared by every window): a code or "auto". */
export const LOCALE_PREF = "locale";

export function detectedLocale(): AppLocale {
  if (typeof navigator === "undefined") return DEFAULT_LOCALE;
  return pickLocale(navigator.languages?.length ? navigator.languages : [navigator.language]);
}

/** The language picked in Preferences, else the system's. */
export function systemLocale(): AppLocale {
  const choice = readPref<unknown>(LOCALE_PREF, null);
  return isAppLocale(choice) ? choice : detectedLocale();
}
