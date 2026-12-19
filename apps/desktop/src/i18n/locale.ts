import { type AppLocale, appLocale, DEFAULT_LOCALE, isAppLocale } from "@dougbot/i18n/locale";

import { readPref } from "../preferences";

export type { AppLocale };
export { DEFAULT_LOCALE };

/** This computer's choice in Preferences (`dougbot.desktop.locale`, shared by every window): a code or "auto". */
export const LOCALE_PREF = "locale";

/** The system's languages (most preferred first) mapped to ours: "pt-PT" → pt-BR, "en-GB" → en, else English. */
export function pickLocale(tags: readonly (string | null | undefined)[]): AppLocale {
  return appLocale(tags) ?? DEFAULT_LOCALE;
}

export function detectedLocale(): AppLocale {
  if (typeof navigator === "undefined") return DEFAULT_LOCALE;
  return pickLocale(navigator.languages?.length ? navigator.languages : [navigator.language]);
}

/** The language picked in Preferences, else the system's. */
export function systemLocale(): AppLocale {
  const choice = readPref<unknown>(LOCALE_PREF, null);
  return isAppLocale(choice) ? choice : detectedLocale();
}
