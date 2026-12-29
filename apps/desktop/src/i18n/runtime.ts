import { renderCatalog } from "@dougbot/i18n/catalog";
import { latestLocaleRequest, loadStrings } from "@dougbot/i18n/load";
import { languageChoices, translationOptions } from "@dougbot/i18n/locale";
import type { LocaleStrings } from "@dougbot/i18n/plurals";
import i18next, { type i18n as I18n, type InitOptions } from "i18next";
import { initReactI18next } from "react-i18next";
import type { Platform } from "../control/platform";
import { deviceNameFromStrings, FALLBACK_DEVICE, loadDesktopStrings } from "./desktop-strings-lazy";
import { type AppLocale, DEFAULT_LOCALE, detectedLocale, LOCALE_PREF, pickLocale, systemLocale } from "./locale";

export type { AppLocale };
export { DEFAULT_LOCALE, detectedLocale, LOCALE_PREF, pickLocale, systemLocale };

/** The languages people can pick, each by its own name. */
export const locales = languageChoices();

/** `{{device}}` is filled in for every string, so callers never pass it. */
export const i18nOptions = (lng: AppLocale, platform: Platform, device?: string): InitOptions =>
  translationOptions(lng, device ?? FALLBACK_DEVICE[platform]);

/** Render only after both languages finish downloading. A client name can arrive in between. */
async function bundleFor(lng: AppLocale, webStrings: boolean) {
  const [shared, desktop] = await Promise.all([webStrings ? loadStrings[lng]() : {}, loadDesktopStrings(lng)]);
  return () => ({ ...renderCatalog(shared), desktop: renderCatalog(desktop) });
}

/** The app's instance with only `lng` and English (every key's fallback) loaded; English if `lng` can't load. */
export async function loadDesktopI18n(
  lng: AppLocale,
  platform: Platform,
  options?: { webStrings?: boolean },
): Promise<I18n> {
  const webStrings = options?.webStrings ?? true;
  const [english, selected] = await Promise.all([
    bundleFor(DEFAULT_LOCALE, webStrings),
    lng === DEFAULT_LOCALE ? null : bundleFor(lng, webStrings).catch(() => null),
  ]);
  const en = english();
  const own = selected?.();
  const use = own ? lng : DEFAULT_LOCALE;
  const active = own ?? en;
  const device = deviceNameFromStrings(active.desktop, platform);
  const instance = i18next.createInstance();
  void instance.use(initReactI18next).init({
    ...i18nOptions(use, platform, device),
    resources: { [DEFAULT_LOCALE]: { translation: en }, ...(own ? { [lng]: { translation: own } } : {}) },
  });
  return instance;
}

/** Shows `instance` in `lng`, with `{{device}}` in that language's words. */
export function switchDesktopLocale(
  instance: I18n,
  lng: AppLocale,
  platform: Platform,
  options?: { webStrings?: boolean },
) {
  const webStrings = options?.webStrings ?? true;
  const show = latestLocaleRequest(instance, () => {
    const interpolation = instance.options.interpolation;
    const desktop = instance.getResource(lng, "translation", "desktop") as LocaleStrings | undefined;
    if (interpolation) interpolation.defaultVariables = { device: deviceNameFromStrings(desktop, platform) };
    void instance.changeLanguage(lng);
    if (typeof document !== "undefined") document.documentElement.lang = lng;
  });
  // A helper window may have installed just desktop.* before the full app needs shared strings.
  const ready = (code: AppLocale) =>
    instance.hasResourceBundle(code, "translation") &&
    (!webStrings || instance.getResource(code, "translation", "app.tabTitle") !== undefined);
  const missing = (lng === DEFAULT_LOCALE ? [lng] : [DEFAULT_LOCALE, lng]).filter((code) => !ready(code));
  if (!missing.length) return show();
  const load = async (code: AppLocale) => ({ code, render: await bundleFor(code, webStrings) });
  return Promise.all(missing.map(load))
    .then((downloads) => {
      for (const { code, render } of downloads) {
        if (!ready(code)) instance.addResourceBundle(code, "translation", render(), false, false, { skipCopy: true });
      }
      show();
    })
    .catch(() => {});
}
