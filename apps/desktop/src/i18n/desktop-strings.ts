import { brandTree } from "@dougbot/i18n/brand";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import type { LocaleStrings } from "@dougbot/i18n/plurals";
import { deepMerge } from "@dougbot/i18n/tree";
import type { Platform } from "../control/platform";
import type { DesktopTranslations } from "./keys.en";
import { type AppLocale, DEFAULT_LOCALE, detectedLocale, LOCALE_PREF, pickLocale, systemLocale } from "./locale";

export type { AppLocale };
export { DEFAULT_LOCALE, detectedLocale, LOCALE_PREF, pickLocale, systemLocale };

const localeCache = new Map<AppLocale, LocaleStrings>();
const mergedCache = new Map<AppLocale, DesktopTranslations>();

function loadDesktopLocaleSync(lng: AppLocale): LocaleStrings {
  let cached = localeCache.get(lng);
  if (cached) return cached;
  let raw: LocaleStrings;
  if (lng === "en") {
    raw = (require(["./keys", "en"].join(".")) as { desktopEn: LocaleStrings }).desktopEn;
  } else if (lng === "pt-BR") {
    raw = (require(["./keys", "pt-BR"].join(".")) as { desktopPtBR: LocaleStrings }).desktopPtBR;
  } else {
    const mod = require(["./locales", `${lng}.json`].join("/")) as { default: LocaleStrings } | LocaleStrings;
    raw = (mod && typeof mod === "object" && "default" in mod ? mod.default : mod) as LocaleStrings;
  }
  // DougBot: the app's own strings leave under this instance's name too (`brandTree`), as the shared ones do.
  cached = brandTree(raw);
  localeCache.set(lng, cached);
  return cached;
}

/**
 * Each language's desktop strings loaded lazily on first property access and memoized per locale, keeping cold import
 * cost near zero while preserving synchronous access (`DESKTOP_STRINGS[code]`) for tests and tools.
 */
export const DESKTOP_STRINGS = {} as Record<AppLocale, LocaleStrings>;
for (const code of LOCALE_CODES) {
  Object.defineProperty(DESKTOP_STRINGS, code, {
    enumerable: true,
    configurable: false,
    get: () => loadDesktopLocaleSync(code),
  });
}

/** A language's desktop strings with English under every key it lacks (the cover page reads them without i18next). */
export const desktopStrings = (lng: AppLocale): DesktopTranslations => {
  let cached = mergedCache.get(lng);
  if (!cached) {
    const own = loadDesktopLocaleSync(lng);
    cached =
      lng === "en" ? (own as DesktopTranslations) : deepMerge(loadDesktopLocaleSync("en") as DesktopTranslations, own);
    mergedCache.set(lng, cached);
  }
  return cached;
};

/** This computer's name in `lng` ("Mac", "PC", "computador"). */
export const deviceName = (lng: AppLocale, platform: Platform) => {
  const own = (loadDesktopLocaleSync(lng) as { device?: Partial<Record<Platform, string>> }).device?.[platform];
  return typeof own === "string" && own ? own : desktopStrings(lng).device[platform];
};
