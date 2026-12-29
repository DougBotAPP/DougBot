import { brandTree } from "@dougbot/i18n/brand";
import { isAppLocale, localeInfo } from "@dougbot/i18n/locale";
import { fillPluralGaps, type LocaleStrings } from "@dougbot/i18n/plurals";
import i18next, { type i18n as I18n, type Resource } from "i18next";
import { initReactI18next } from "react-i18next";
import type { Platform } from "../control/platform";
import { DESKTOP_STRINGS, desktopStrings, deviceName } from "./desktop-strings";
import {
  type AppLocale,
  DEFAULT_LOCALE,
  detectedLocale,
  i18nOptions,
  LOCALE_PREF,
  loadDesktopI18n,
  locales,
  pickLocale,
  switchDesktopLocale,
  systemLocale,
} from "./runtime";

export type { AppLocale };
export {
  DEFAULT_LOCALE,
  DESKTOP_STRINGS,
  desktopStrings,
  detectedLocale,
  deviceName,
  LOCALE_PREF,
  loadDesktopI18n,
  locales,
  pickLocale,
  switchDesktopLocale,
  systemLocale,
};

/**
 * The shared resources (locale → namespace → strings) with the app's own strings under `desktop`
 * in every namespace, so `t("desktop.tray.now")` works next to the shared keys.
 */
export function withDesktopKeys(resources: Record<string, Record<string, object>>) {
  const out: Record<string, Record<string, Record<string, unknown>>> = {};
  for (const [locale, namespaces] of Object.entries(resources)) {
    const desktop = isAppLocale(locale) ? fillPluralGaps(locale, DESKTOP_STRINGS[locale]) : {};
    const merged: Record<string, Record<string, unknown>> = {};
    for (const [ns, strings] of Object.entries(namespaces)) merged[ns] = { ...(strings as object), desktop };
    out[locale] = merged;
  }
  return out;
}

const bundleCache = new Map<AppLocale, Record<string, unknown>>();

function loadSharedLocaleSync(lng: AppLocale): LocaleStrings {
  let raw: LocaleStrings;
  if (lng === "en") {
    raw = (require(["@dougbot", "i18n", "en"].join("/")) as { en: LocaleStrings }).en;
  } else if (lng === "pt-BR") {
    raw = (require(["@dougbot", "i18n", "pt-BR"].join("/")) as { ptBR: LocaleStrings }).ptBR;
  } else {
    const mod = require(["@dougbot", "i18n", "locales", `${lng}.json`].join("/")) as
      | { default: LocaleStrings }
      | LocaleStrings;
    raw = (mod && typeof mod === "object" && "default" in mod ? mod.default : mod) as LocaleStrings;
  }
  return fillPluralGaps(lng, brandTree(raw));
}

function desktopBundleFor(lng: AppLocale): Record<string, unknown> {
  let cached = bundleCache.get(lng);
  if (!cached) {
    cached = {
      ...loadSharedLocaleSync(lng),
      desktop: fillPluralGaps(lng, DESKTOP_STRINGS[lng]),
    };
    bundleCache.set(lng, cached);
  }
  return cached;
}

/** An instance with only `lng` (and English when `lng` is not ready) loaded on demand and memoized (tests). */
export function createDesktopI18n(lng: AppLocale = systemLocale(), platform: Platform = "mac"): I18n {
  const codes: AppLocale[] = lng === DEFAULT_LOCALE || localeInfo(lng).ready ? [lng] : [lng, DEFAULT_LOCALE];
  const resources: Resource = Object.fromEntries(codes.map((code) => [code, { translation: desktopBundleFor(code) }]));
  const instance = i18next.createInstance();
  void instance.use(initReactI18next).init({ ...i18nOptions(lng, platform, deviceName(lng, platform)), resources });
  return instance;
}
