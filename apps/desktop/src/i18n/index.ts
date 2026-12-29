import { resources as shared } from "@dougbot/i18n";
import { type Resources, withPlatformKeys } from "@dougbot/i18n/catalog";
import { isAppLocale } from "@dougbot/i18n/locale";
import { fillPluralGaps } from "@dougbot/i18n/plurals";
import i18next, { type i18n as I18n } from "i18next";
import { initReactI18next } from "react-i18next";
import type { Platform } from "../control/platform";
import { DESKTOP_STRINGS, deviceName } from "./desktop-strings";
import { type AppLocale, i18nOptions, systemLocale } from "./runtime";

export { DESKTOP_STRINGS, desktopStrings, deviceName } from "./desktop-strings";
export { type AppLocale, DEFAULT_LOCALE, detectedLocale, LOCALE_PREF, pickLocale, systemLocale } from "./locale";
export { loadDesktopI18n, locales, switchDesktopLocale } from "./runtime";

export function withDesktopKeys(resources: Resources) {
  return withPlatformKeys(resources, "desktop", (locale) =>
    isAppLocale(locale) ? fillPluralGaps(locale, DESKTOP_STRINGS[locale]) : {},
  );
}

/** An instance with every language loaded at once (tests). */
export function createDesktopI18n(lng: AppLocale = systemLocale(), platform: Platform = "mac"): I18n {
  const instance = i18next.createInstance();
  void instance
    .use(initReactI18next)
    .init({ ...i18nOptions(lng, platform, deviceName(lng, platform)), resources: withDesktopKeys(shared) });
  return instance;
}
