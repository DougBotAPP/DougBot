import { catalog, jsonCatalog } from "./catalog";
import type { AppLocale } from "./locale";
import type { LocaleStrings } from "./plurals";

/** Each language as its own download: an app loads only the one in use (and English, the fallback). */
export const loadStrings: Record<AppLocale, () => Promise<LocaleStrings>> = {
  en: catalog("en", async () => (await import("./en")).en),
  "pt-BR": catalog("pt-BR", async () => (await import("./pt-BR")).ptBR),
  es: jsonCatalog("es", () => import("./locales/es.json")),
  fr: jsonCatalog("fr", () => import("./locales/fr.json")),
  de: jsonCatalog("de", () => import("./locales/de.json")),
  it: jsonCatalog("it", () => import("./locales/it.json")),
  nl: jsonCatalog("nl", () => import("./locales/nl.json")),
  ja: jsonCatalog("ja", () => import("./locales/ja.json")),
  ko: jsonCatalog("ko", () => import("./locales/ko.json")),
  "zh-Hans": jsonCatalog("zh-Hans", () => import("./locales/zh-Hans.json")),
  id: jsonCatalog("id", () => import("./locales/id.json")),
  tr: jsonCatalog("tr", () => import("./locales/tr.json")),
  pl: jsonCatalog("pl", () => import("./locales/pl.json")),
  ru: jsonCatalog("ru", () => import("./locales/ru.json")),
};

/** Default references of `loadStrings` so callers can tell when a test replaces `loadStrings[code]`. */
export const defaultLoadStrings: Record<AppLocale, () => Promise<LocaleStrings>> = { ...loadStrings };

/** Initial-paint namespace subset for first boot, keeping full locale strings lazy until needed or idle. */
export const loadBootStrings: Partial<Record<AppLocale, () => Promise<LocaleStrings>>> = {
  en: catalog("en", async () => (await import("./en-boot")).enBoot),
  "pt-BR": catalog("pt-BR", async () => (await import("./pt-BR-boot")).ptBRBoot),
};

/** Remaining non-boot namespaces merged into i18next after first paint or upon navigation. */
export const loadRestStrings: Partial<Record<AppLocale, () => Promise<LocaleStrings>>> = {
  en: catalog("en", async () => (await import("./en-rest")).enRest),
  "pt-BR": catalog("pt-BR", async () => (await import("./pt-BR-rest")).ptBRRest),
};

const wanted = new WeakMap<object, symbol>();

/** Register before starting a download. An older response cannot win, even when the language is picked twice. */
export function latestLocaleRequest(instance: object, show: () => void) {
  const request = Symbol();
  wanted.set(instance, request);
  return () => {
    if (wanted.get(instance) === request) show();
  };
}
