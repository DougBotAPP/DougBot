import { fixedLocales } from "./catalog";
import type { AppLocale } from "./locale";
import type { LocaleStrings } from "./plurals";

// Literal requires let Bun and Metro bundle all files while parsing just the requested language.
export const loadEnglish = (): typeof import("./en").en => require("./en").en;
const sources: Record<AppLocale, () => LocaleStrings> = {
  en: loadEnglish,
  "pt-BR": () => require("./pt-BR").ptBR,
  es: () => require("./locales/es.json"),
  fr: () => require("./locales/fr.json"),
  de: () => require("./locales/de.json"),
  it: () => require("./locales/it.json"),
  nl: () => require("./locales/nl.json"),
  ja: () => require("./locales/ja.json"),
  ko: () => require("./locales/ko.json"),
  "zh-Hans": () => require("./locales/zh-Hans.json"),
  id: () => require("./locales/id.json"),
  tr: () => require("./locales/tr.json"),
  pl: () => require("./locales/pl.json"),
  ru: () => require("./locales/ru.json"),
};
/** Enumerating the supported codes must never parse a catalog. */
export function lazyLocales(loaders: Record<AppLocale, () => LocaleStrings>) {
  return fixedLocales((code) => {
    const raw = loaders[code]();
    // A JSON import followed by require() may expose a module namespace on Bun.
    return Object.prototype.toString.call(raw) === "[object Module]" && typeof raw.default === "object"
      ? raw.default
      : raw;
  });
}

const loaded = lazyLocales(sources);
export const loadRawLocale = (code: AppLocale) => loaded[code];
