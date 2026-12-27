import { BRAND_NAME, brandName, brandTree } from "@dougbot/i18n/brand";
import type { LocaleStrings } from "@dougbot/i18n/plurals";
import type { Platform } from "../control/platform";
import type { DesktopTranslations } from "./keys.en";
import type { AppLocale } from "./locale";

/** Desktop locales already carry `BRAND_NAME`; skip walking ~1,000+ strings unless white-label branding is active. */
export const maybeBrand = (tree: LocaleStrings): LocaleStrings => (brandName() === BRAND_NAME ? tree : brandTree(tree));

/** Per-locale loaders so helper windows (especially Notch) parse and brand only the active language. */
const LOADERS: Record<AppLocale, () => Promise<LocaleStrings>> = {
  en: () => import("./keys.en").then((m) => maybeBrand(m.desktopEn)),
  "pt-BR": () => import("./keys.pt-BR").then((m) => maybeBrand(m.desktopPtBR)),
  de: () => import("./locales/de.json").then((m) => maybeBrand(m.default as LocaleStrings)),
  es: () => import("./locales/es.json").then((m) => maybeBrand(m.default as LocaleStrings)),
  fr: () => import("./locales/fr.json").then((m) => maybeBrand(m.default as LocaleStrings)),
  id: () => import("./locales/id.json").then((m) => maybeBrand(m.default as LocaleStrings)),
  it: () => import("./locales/it.json").then((m) => maybeBrand(m.default as LocaleStrings)),
  ja: () => import("./locales/ja.json").then((m) => maybeBrand(m.default as LocaleStrings)),
  ko: () => import("./locales/ko.json").then((m) => maybeBrand(m.default as LocaleStrings)),
  nl: () => import("./locales/nl.json").then((m) => maybeBrand(m.default as LocaleStrings)),
  pl: () => import("./locales/pl.json").then((m) => maybeBrand(m.default as LocaleStrings)),
  ru: () => import("./locales/ru.json").then((m) => maybeBrand(m.default as LocaleStrings)),
  tr: () => import("./locales/tr.json").then((m) => maybeBrand(m.default as LocaleStrings)),
  "zh-Hans": () => import("./locales/zh-Hans.json").then((m) => maybeBrand(m.default as LocaleStrings)),
};

export const FALLBACK_DEVICE: Record<Platform, string> = {
  mac: "Mac",
  windows: "PC",
  linux: "computer",
};

let cacheBrand = BRAND_NAME;
const cache = new Map<AppLocale, Promise<LocaleStrings>>();

/** Loads and brands only the requested desktop locale, caching its settled promise. */
export function loadDesktopStrings(lng: AppLocale): Promise<LocaleStrings> {
  const currentBrand = brandName();
  if (currentBrand !== cacheBrand) {
    cache.clear();
    cacheBrand = currentBrand;
  }
  let pending = cache.get(lng);
  if (!pending) {
    pending = LOADERS[lng]();
    cache.set(lng, pending);
  }
  return pending;
}

/** Typed desktop translation loader used outside React (`cover/main.ts`). */
export async function loadDesktopTranslations(lng: AppLocale): Promise<DesktopTranslations> {
  return (await loadDesktopStrings(lng)) as DesktopTranslations;
}

/** Extracts the localized `device[platform]` interpolation default from loaded desktop strings. */
export function deviceNameFromStrings(strings: LocaleStrings | undefined, platform: Platform): string {
  const dev = (strings as { device?: Record<Platform, string> } | undefined)?.device?.[platform];
  return typeof dev === "string" && dev ? dev : FALLBACK_DEVICE[platform];
}
