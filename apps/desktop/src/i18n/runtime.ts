import { loadStrings } from "@dougbot/i18n/load";
import { LOCALE_CODES, localeInfo, readyLocales } from "@dougbot/i18n/locale";
import { fillPluralGaps, type LocaleStrings } from "@dougbot/i18n/plurals";
import i18next, { type i18n as I18n, type InitOptions } from "i18next";
import { initReactI18next } from "react-i18next";
import type { Platform } from "../control/platform";
import { deviceNameFromStrings, FALLBACK_DEVICE, loadDesktopStrings } from "./desktop-strings-lazy";
import { type AppLocale, DEFAULT_LOCALE, detectedLocale, LOCALE_PREF, pickLocale, systemLocale } from "./locale";

export type { AppLocale };
export { DEFAULT_LOCALE, detectedLocale, LOCALE_PREF, pickLocale, systemLocale };

/** The languages people can pick, each by its own name. */
export const locales = readyLocales().map((l) => ({ code: l.code, label: l.native }));

/** `{{device}}` is filled in for every string, so callers never pass it. */
export const i18nOptions = (lng: AppLocale, platform: Platform, device?: string): InitOptions => ({
  lng,
  fallbackLng: DEFAULT_LOCALE,
  supportedLngs: LOCALE_CODES,
  load: "currentOnly",
  interpolation: { escapeValue: false, defaultVariables: { device: device ?? FALLBACK_DEVICE[platform] } },
  initAsync: false,
  returnNull: false,
});

/** One language's shared strings, downloaded, with the desktop's own under `desktop`. */
const bundleFor = (lng: AppLocale, webStrings: boolean) =>
  Promise.all([webStrings ? loadStrings[lng]() : Promise.resolve({}), loadDesktopStrings(lng)]).then(
    ([strings, desktop]) => ({
      ...strings,
      desktop: fillPluralGaps(lng, desktop),
    }),
  );

const loadingFallback = new WeakMap<I18n, Promise<void>>();

/** Loads English on demand into `instance` if a ready locale ever misses a key at runtime. */
function ensureEnglishFallback(instance: I18n, webStrings: boolean): Promise<void> {
  if (instance.hasResourceBundle(DEFAULT_LOCALE, "translation")) return Promise.resolve();
  const existing = loadingFallback.get(instance);
  if (existing) return existing;
  const task = bundleFor(DEFAULT_LOCALE, webStrings)
    .then((enStrings) => {
      if (!instance.hasResourceBundle(DEFAULT_LOCALE, "translation")) {
        instance.addResourceBundle(DEFAULT_LOCALE, "translation", enStrings);
        instance.emit("languageChanged", instance.language);
      }
    })
    .catch(() => {})
    .finally(() => {
      loadingFallback.delete(instance);
    });
  loadingFallback.set(instance, task);
  return task;
}

/**
 * The app's instance with only `lng` loaded when `lng` is ready (ADR 0122: every ready locale holds all keys);
 * English is loaded upfront only for partial/non-ready locales or if `lng` fails to load, and lazily if a missing
 * key is ever encountered at runtime.
 */
export async function loadDesktopI18n(
  lng: AppLocale,
  platform: Platform,
  options?: { webStrings?: boolean },
): Promise<I18n> {
  const webStrings = options?.webStrings ?? true;
  const ready = localeInfo(lng).ready;
  let en: Awaited<ReturnType<typeof bundleFor>> | null = null;
  let own: Awaited<ReturnType<typeof bundleFor>> | null = null;

  if (lng === DEFAULT_LOCALE) {
    en = await bundleFor(DEFAULT_LOCALE, webStrings);
  } else if (ready) {
    own = await bundleFor(lng, webStrings).catch(() => null);
    if (!own) en = await bundleFor(DEFAULT_LOCALE, webStrings);
  } else {
    [en, own] = await Promise.all([
      bundleFor(DEFAULT_LOCALE, webStrings),
      bundleFor(lng, webStrings).catch(() => null),
    ]);
  }

  const use = own ? lng : DEFAULT_LOCALE;
  const active = own ?? en;
  const device = deviceNameFromStrings(active?.desktop, platform);
  const resources: Record<string, { translation: Record<string, unknown> }> = {};
  if (en) resources[DEFAULT_LOCALE] = { translation: en };
  if (own) resources[lng] = { translation: own };

  const instance = i18next.createInstance();
  void instance.use(initReactI18next).init({
    ...i18nOptions(use, platform, device),
    ...(!en
      ? {
          saveMissing: true,
          missingKeyHandler: (_lngs: readonly string[], _ns: string, _key: string, fallbackValue: string) => {
            if (fallbackValue === "") return;
            void ensureEnglishFallback(instance, webStrings);
          },
        }
      : {}),
    resources,
  });
  return instance;
}

/** The language picked last (a slower download of an earlier pick must not win). */
let wanted: AppLocale | null = null;

/** Shows `instance` in `lng`, with `{{device}}` in that language's words. */
export function switchDesktopLocale(
  instance: I18n,
  lng: AppLocale,
  platform: Platform,
  options?: { webStrings?: boolean },
) {
  wanted = lng;
  const webStrings = options?.webStrings ?? true;
  const needFallback =
    lng !== DEFAULT_LOCALE && !localeInfo(lng).ready && !instance.hasResourceBundle(DEFAULT_LOCALE, "translation");
  const apply = (device: string) => {
    if (wanted !== lng) return;
    const interpolation = instance.options.interpolation;
    if (interpolation) interpolation.defaultVariables = { device };
    void instance.changeLanguage(lng);
    document.documentElement.lang = lng;
  };
  const existing = instance.getResource(lng, "translation", "desktop") as LocaleStrings | undefined;
  if (instance.hasResourceBundle(lng, "translation") && !needFallback) {
    apply(deviceNameFromStrings(existing, platform));
  } else {
    Promise.all([
      instance.hasResourceBundle(lng, "translation") ? Promise.resolve(null) : bundleFor(lng, webStrings),
      needFallback ? ensureEnglishFallback(instance, webStrings) : Promise.resolve(),
    ])
      .then(([strings]) => {
        if (strings) {
          instance.addResourceBundle(lng, "translation", strings);
          apply(deviceNameFromStrings(strings.desktop, platform));
        } else {
          apply(deviceNameFromStrings(existing, platform));
        }
      })
      .catch(() => {});
  }
}
