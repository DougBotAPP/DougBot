import type { AppLocale } from "@dougbot/i18n/locale";
import { deepMerge } from "@dougbot/i18n/tree";
import { en, type Words } from "./en";

export type { Words };

type DeepPartial<T> = { [K in keyof T]?: T[K] extends (...args: never[]) => unknown ? T[K] : DeepPartial<T[K]> };
/** A translation of the emails: any word group or word English has, in the same shape. */
export type EmailWords = DeepPartial<Words>;

/**
 * Lazy loaders per locale: static string literal `require(...)` calls so bundlers include every locale while
 * deferring non-English module evaluation until that locale is first needed.
 */
const LOCALE_LOADERS: Record<AppLocale, () => EmailWords> = {
  en: () => en,
  "pt-BR": () => (require("./pt-BR") as typeof import("./pt-BR")).ptBR,
  es: () => (require("./es") as typeof import("./es")).words,
  fr: () => (require("./fr") as typeof import("./fr")).words,
  de: () => (require("./de") as typeof import("./de")).words,
  it: () => (require("./it") as typeof import("./it")).words,
  nl: () => (require("./nl") as typeof import("./nl")).words,
  ja: () => (require("./ja") as typeof import("./ja")).words,
  ko: () => (require("./ko") as typeof import("./ko")).words,
  "zh-Hans": () => (require("./zh-Hans") as typeof import("./zh-Hans")).words,
  id: () => (require("./id") as typeof import("./id")).words,
  tr: () => (require("./tr") as typeof import("./tr")).words,
  pl: () => (require("./pl") as typeof import("./pl")).words,
  ru: () => (require("./ru") as typeof import("./ru")).words,
};

const rawCache = new Map<AppLocale, EmailWords>([["en", en]]);
const mergedCache = new Map<AppLocale, Words>([["en", en]]);

function loadRaw(locale: AppLocale): EmailWords {
  const cached = rawCache.get(locale);
  if (cached) return cached;
  const loaded = LOCALE_LOADERS[locale]();
  rawCache.set(locale, loaded);
  return loaded;
}

/** Every language's translation as written (`bun run i18n:status` counts them), loaded lazily on first access. */
export const WORDS = Object.defineProperties(
  {} as Record<AppLocale, EmailWords>,
  Object.fromEntries(
    (Object.keys(LOCALE_LOADERS) as AppLocale[]).map((locale) => [
      locale,
      { enumerable: true, configurable: true, get: () => loadRaw(locale) },
    ]),
  ),
) as Record<AppLocale, EmailWords>;

/** The emails' words in `locale`, English where it has none. Memoized per locale. */
export function wordsFor(locale: AppLocale): Words {
  const cached = mergedCache.get(locale);
  if (cached) return cached;
  const merged = deepMerge(en, loadRaw(locale));
  mergedCache.set(locale, merged);
  return merged;
}
