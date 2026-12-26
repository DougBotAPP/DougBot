/// <reference path="./locale-split.d.ts" />
import { brandTree } from "./brand";
import type { AppLocale } from "./locale";
import { fillPluralGaps, type LocaleStrings } from "./plurals";
import { sliceLocaleTree } from "./tree";

type SplitLocaleModule = { default: LocaleStrings; __split?: true };

/** DougBot: each language leaves under this instance's name (`brandTree`), as `STRINGS` does. */
const json = (code: AppLocale, load: () => Promise<{ default: LocaleStrings }>) => () =>
  load().then((m) => brandTree(fillPluralGaps(code, m.default)));

/**
 * Loads a pre-split `?boot` or `?rest` chunk when built by Vite's `preloadLocale()` plugin, falling back to an
 * in-memory slice against `enBoot` when running under Bun/Node/dev without the build plugin.
 */
const jsonPart = (code: AppLocale, part: "boot" | "rest", load: () => Promise<SplitLocaleModule>) => () =>
  load().then(async (m) => {
    const raw = m.__split
      ? m.default
      : sliceLocaleTree(m.default, (await import("./en-boot")).enBoot as LocaleStrings, part);
    return brandTree(fillPluralGaps(code, raw));
  });

/** Each language as its own download: an app loads only the one in use (and English, the fallback). */
export const loadStrings: Record<AppLocale, () => Promise<LocaleStrings>> = {
  en: () => import("./en").then((m) => brandTree(m.en)),
  "pt-BR": () => import("./pt-BR").then((m) => brandTree(fillPluralGaps("pt-BR", m.ptBR))),
  es: json("es", () => import("./locales/es.json")),
  fr: json("fr", () => import("./locales/fr.json")),
  de: json("de", () => import("./locales/de.json")),
  it: json("it", () => import("./locales/it.json")),
  nl: json("nl", () => import("./locales/nl.json")),
  ja: json("ja", () => import("./locales/ja.json")),
  ko: json("ko", () => import("./locales/ko.json")),
  "zh-Hans": json("zh-Hans", () => import("./locales/zh-Hans.json")),
  id: json("id", () => import("./locales/id.json")),
  tr: json("tr", () => import("./locales/tr.json")),
  pl: json("pl", () => import("./locales/pl.json")),
  ru: json("ru", () => import("./locales/ru.json")),
};

/** Default references of `loadStrings` so callers can tell when a test replaces `loadStrings[code]`. */
export const defaultLoadStrings: Record<AppLocale, () => Promise<LocaleStrings>> = { ...loadStrings };

/** Initial-paint namespace subset for first boot, keeping full locale strings lazy until needed or idle. */
export const loadBootStrings: Partial<Record<AppLocale, () => Promise<LocaleStrings>>> = {
  en: () => import("./en-boot").then((m) => brandTree(m.enBoot)),
  "pt-BR": () => import("./pt-BR-boot").then((m) => brandTree(fillPluralGaps("pt-BR", m.ptBRBoot))),
  es: jsonPart("es", "boot", () => import("./locales/es.json?boot")),
  fr: jsonPart("fr", "boot", () => import("./locales/fr.json?boot")),
  de: jsonPart("de", "boot", () => import("./locales/de.json?boot")),
  it: jsonPart("it", "boot", () => import("./locales/it.json?boot")),
  nl: jsonPart("nl", "boot", () => import("./locales/nl.json?boot")),
  ja: jsonPart("ja", "boot", () => import("./locales/ja.json?boot")),
  ko: jsonPart("ko", "boot", () => import("./locales/ko.json?boot")),
  "zh-Hans": jsonPart("zh-Hans", "boot", () => import("./locales/zh-Hans.json?boot")),
  id: jsonPart("id", "boot", () => import("./locales/id.json?boot")),
  tr: jsonPart("tr", "boot", () => import("./locales/tr.json?boot")),
  pl: jsonPart("pl", "boot", () => import("./locales/pl.json?boot")),
  ru: jsonPart("ru", "boot", () => import("./locales/ru.json?boot")),
};

/** Remaining non-boot namespaces merged into i18next after first paint or upon navigation. */
export const loadRestStrings: Partial<Record<AppLocale, () => Promise<LocaleStrings>>> = {
  en: () => import("./en-rest").then((m) => brandTree(m.enRest)),
  "pt-BR": () => import("./pt-BR-rest").then((m) => brandTree(fillPluralGaps("pt-BR", m.ptBRRest))),
  es: jsonPart("es", "rest", () => import("./locales/es.json?rest")),
  fr: jsonPart("fr", "rest", () => import("./locales/fr.json?rest")),
  de: jsonPart("de", "rest", () => import("./locales/de.json?rest")),
  it: jsonPart("it", "rest", () => import("./locales/it.json?rest")),
  nl: jsonPart("nl", "rest", () => import("./locales/nl.json?rest")),
  ja: jsonPart("ja", "rest", () => import("./locales/ja.json?rest")),
  ko: jsonPart("ko", "rest", () => import("./locales/ko.json?rest")),
  "zh-Hans": jsonPart("zh-Hans", "rest", () => import("./locales/zh-Hans.json?rest")),
  id: jsonPart("id", "rest", () => import("./locales/id.json?rest")),
  tr: jsonPart("tr", "rest", () => import("./locales/tr.json?rest")),
  pl: jsonPart("pl", "rest", () => import("./locales/pl.json?rest")),
  ru: jsonPart("ru", "rest", () => import("./locales/ru.json?rest")),
};
