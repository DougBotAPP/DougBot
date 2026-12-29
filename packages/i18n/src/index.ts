/**
 * @dougbot/i18n: the UI strings of the web, phone and desktop apps (ADR 0035, ADR 0122).
 * English is the source; pt-BR keeps its TypeScript file (its comments are notes for translators); every other
 * language is a JSON file in `locales/`, filled by `bun run i18n:apply`, and falls back to English per key.
 * Apps load one language at a time through `@dougbot/i18n/load`; this module holds them all lazily (server, tests,
 * tools), loading and branding each language synchronously on first access so cold boot does not parse all 14 trees.
 */
import { brandDefaultTree } from "./brand";
import type { en as EnStrings, Translations } from "./en";
import { type AppLocale, LOCALE_CODES } from "./locale";
import { fillPluralGaps, type LocaleStrings } from "./plurals";
import type { ptBR as PtBRStrings } from "./pt-BR";
import { createServerText } from "./server-text";

export { BRAND_NAME, brandName, brandText, brandTree, setClientProductName, subscribeBrand } from "./brand";
export { fillPluralGaps, type LocaleStrings } from "./plurals";
export { proactivityEn, proactivityPtBR } from "./proactivity";
export type { Translations as Strings, Translations };

const unwrapJson = (mod: unknown): LocaleStrings =>
  mod &&
  typeof mod === "object" &&
  "default" in mod &&
  ((mod as { [Symbol.toStringTag]?: unknown })[Symbol.toStringTag] === "Module" || !("common" in mod))
    ? (mod as { default: LocaleStrings }).default
    : (mod as LocaleStrings);

/**
 * Literal `require(...)` loaders per locale: in Bun runtime a file is read and parsed only when its language is first
 * accessed; in `bun build --target=bun` (native server bundle) every literal specifier is bundled lazily inside the
 * output so the standalone binary needs no external JSON files on disk.
 */
const rawLoaders: Record<AppLocale, () => LocaleStrings> = {
  en: () => (require("./en") as { en: LocaleStrings }).en,
  "pt-BR": () => (require("./pt-BR") as { ptBR: LocaleStrings }).ptBR,
  es: () => unwrapJson(require("./locales/es.json")),
  fr: () => unwrapJson(require("./locales/fr.json")),
  de: () => unwrapJson(require("./locales/de.json")),
  it: () => unwrapJson(require("./locales/it.json")),
  nl: () => unwrapJson(require("./locales/nl.json")),
  ja: () => unwrapJson(require("./locales/ja.json")),
  ko: () => unwrapJson(require("./locales/ko.json")),
  "zh-Hans": () => unwrapJson(require("./locales/zh-Hans.json")),
  id: () => unwrapJson(require("./locales/id.json")),
  tr: () => unwrapJson(require("./locales/tr.json")),
  pl: () => unwrapJson(require("./locales/pl.json")),
  ru: () => unwrapJson(require("./locales/ru.json")),
};

const rawCache: Partial<Record<AppLocale, LocaleStrings>> = {};
const brandedCache: Partial<Record<AppLocale, LocaleStrings>> = {};
const resourceCache: Partial<Record<AppLocale, { translation: LocaleStrings }>> = {};

function loadRaw(code: AppLocale): LocaleStrings {
  const cached = rawCache[code];
  if (cached) return cached;
  const loaded = rawLoaders[code]();
  rawCache[code] = loaded;
  return loaded;
}

function loadBranded(code: AppLocale): LocaleStrings {
  const cached = brandedCache[code];
  if (cached) return cached;
  const branded = brandDefaultTree(loadRaw(code));
  brandedCache[code] = branded;
  return branded;
}

function loadResource(code: AppLocale): { translation: LocaleStrings } {
  const cached = resourceCache[code];
  if (cached) return cached;
  const entry = { translation: fillPluralGaps(code, loadBranded(code)) };
  resourceCache[code] = entry;
  return entry;
}

function lazyTree<T extends object>(load: () => T): T {
  let target: T | undefined;
  const resolve = () => (target ??= load());
  return new Proxy({} as T, {
    get(_t, prop) {
      const resolved = resolve();
      return Reflect.get(resolved, prop, resolved);
    },
    has(_t, prop) {
      return Reflect.has(resolve(), prop);
    },
    ownKeys() {
      return Reflect.ownKeys(resolve());
    },
    getOwnPropertyDescriptor(_t, prop) {
      return Reflect.getOwnPropertyDescriptor(resolve(), prop);
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(resolve());
    },
  });
}

function buildLazyRecord<V>(load: (code: AppLocale) => V): Record<AppLocale, V> {
  const record = {} as Record<AppLocale, V>;
  for (const code of LOCALE_CODES) {
    Object.defineProperty(record, code, {
      enumerable: true,
      configurable: true,
      get() {
        const value = load(code);
        // Materialize as a plain data property on first read so subsequent lookups pay zero getter overhead.
        Object.defineProperty(record, code, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        return value;
      },
    });
  }
  return record;
}

export const en: typeof EnStrings = /* @__PURE__ */ lazyTree(() => loadRaw("en") as typeof EnStrings);
export const ptBR: typeof PtBRStrings = /* @__PURE__ */ lazyTree(() => loadRaw("pt-BR") as typeof PtBRStrings);

/**
 * Every language's strings as written, loaded and branded lazily per locale. DougBot: under this instance's name
 * (`brandDefaultTree`), so a string merged from the original project that names it reads as ours with no edit to the
 * language files.
 */
export const STRINGS: Record<AppLocale, LocaleStrings> = /* @__PURE__ */ buildLazyRecord(loadBranded);

/** i18next resources for every language, one namespace (`translation`), loaded and plural-filled lazily per locale. */
export const resources: Record<AppLocale, { translation: LocaleStrings }> =
  /* @__PURE__ */ buildLazyRecord(loadResource);

/**
 * A string the server writes itself (a computer's default name) in `code`, English where that language has none,
 * with `{{name}}` filled from `vars`. With `vars.count`, its plural form comes first (`key_one`, `key_few`…), as
 * i18next picks it.
 */
export const serverText = /* @__PURE__ */ createServerText(resources);
