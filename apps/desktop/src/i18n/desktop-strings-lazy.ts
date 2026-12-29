import { catalog, jsonCatalog } from "@dougbot/i18n/catalog";
import type { LocaleStrings } from "@dougbot/i18n/plurals";
import type { Platform } from "../control/platform";
import type { DesktopTranslations } from "./keys.en";
import type { AppLocale } from "./locale";

/** Per-locale loaders so helper windows (especially Notch) parse and brand only the active language. */
const LOADERS: Record<AppLocale, () => Promise<LocaleStrings>> = {
  en: catalog("en", async () => (await import("./keys.en")).desktopEn),
  "pt-BR": catalog("pt-BR", async () => (await import("./keys.pt-BR")).desktopPtBR),
  de: jsonCatalog("de", () => import("./locales/de.json")),
  es: jsonCatalog("es", () => import("./locales/es.json")),
  fr: jsonCatalog("fr", () => import("./locales/fr.json")),
  id: jsonCatalog("id", () => import("./locales/id.json")),
  it: jsonCatalog("it", () => import("./locales/it.json")),
  ja: jsonCatalog("ja", () => import("./locales/ja.json")),
  ko: jsonCatalog("ko", () => import("./locales/ko.json")),
  nl: jsonCatalog("nl", () => import("./locales/nl.json")),
  pl: jsonCatalog("pl", () => import("./locales/pl.json")),
  ru: jsonCatalog("ru", () => import("./locales/ru.json")),
  tr: jsonCatalog("tr", () => import("./locales/tr.json")),
  "zh-Hans": jsonCatalog("zh-Hans", () => import("./locales/zh-Hans.json")),
};

export const FALLBACK_DEVICE: Record<Platform, string> = {
  mac: "Mac",
  windows: "PC",
  linux: "computer",
};

export const loadDesktopStrings = (lng: AppLocale) => LOADERS[lng]();

/** Typed desktop translation loader used outside React (`cover/main.ts`). */
export async function loadDesktopTranslations(lng: AppLocale): Promise<DesktopTranslations> {
  return (await loadDesktopStrings(lng)) as DesktopTranslations;
}

/** Extracts the localized `device[platform]` interpolation default from loaded desktop strings. */
export function deviceNameFromStrings(strings: LocaleStrings | undefined, platform: Platform): string {
  const dev = (strings as { device?: Record<Platform, string> } | undefined)?.device?.[platform];
  return typeof dev === "string" && dev ? dev : FALLBACK_DEVICE[platform];
}
