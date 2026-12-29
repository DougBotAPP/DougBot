/**
 * @dougbot/i18n: the UI strings of the web, phone and desktop apps (ADR 0035, ADR 0122).
 * English is the source; pt-BR keeps its TypeScript file (its comments are notes for translators); every other
 * language is a JSON file in `locales/`, filled by `bun run i18n:apply`, and falls back to English per key.
 * Apps load one language at a time through `@dougbot/i18n/load`; this module exposes them all lazily on demand.
 */
import type { en as EnTree } from "./en";
import {
  brandDefaultText,
  createLazyLocaleRecord,
  createLazyTree,
  getBrandedLocale,
  getLocaleResource,
  getRawLocale,
  isKeptKey,
} from "./lazy-resources";
import type { AppLocale } from "./locale";
import type { LocaleStrings } from "./plurals";
import type { ptBR as PtBRTree } from "./pt-BR";

export { BRAND_NAME, brandName, brandText, brandTree, setClientProductName, subscribeBrand } from "./brand";
export type { Translations as Strings, Translations } from "./en";
export { fillPluralGaps, type LocaleStrings } from "./plurals";
export { proactivityEn, proactivityPtBR } from "./proactivity";

/** English source catalog, loaded on first property access so importing `@dougbot/i18n` stays O(1). */
export const en: typeof EnTree = /* @__PURE__ */ createLazyTree(() => getRawLocale("en") as typeof EnTree);

/** Portuguese (Brazil) catalog, loaded on first property access so importing `@dougbot/i18n` stays O(1). */
export const ptBR: typeof PtBRTree = /* @__PURE__ */ createLazyTree(() => getRawLocale("pt-BR") as typeof PtBRTree);

/**
 * Every language's strings as written, loaded and branded lazily per locale. DougBot: under this instance's name
 * (`brandTree`), so a string merged from the original project that names it reads as ours with no edit to the language files.
 */
export const STRINGS: Record<AppLocale, LocaleStrings> = /* @__PURE__ */ createLazyLocaleRecord(getBrandedLocale);

/** i18next resources for every language, one namespace (`translation`), lazily materialized per locale with plural gaps filled. */
export const resources: Record<AppLocale, { translation: LocaleStrings }> =
  /* @__PURE__ */ createLazyLocaleRecord(getLocaleResource);

const leafAt = (tree: LocaleStrings, key: string): unknown =>
  key
    .split(".")
    .reduce<unknown>((node, k) => (node && typeof node === "object" ? (node as LocaleStrings)[k] : undefined), tree);

const plurals: Partial<Record<AppLocale, Intl.PluralRules>> = {};
const numbers: Partial<Record<AppLocale, Intl.NumberFormat>> = {};

/**
 * A string the server writes itself (a computer's default name) in `code`, English where that language has none,
 * with `{{name}}` filled from `vars`. With `vars.count`, its plural form comes first (`key_one`, `key_few`…), as
 * i18next picks it.
 */
export function serverText(code: AppLocale, key: string, vars: Record<string, string> = {}): string {
  const tree = getRawLocale(code) ?? getRawLocale("en");
  if (!tree) return key;
  const count = Number(vars.count);
  let raw: unknown;
  let matchedKey = key;
  if (Number.isFinite(count)) {
    // i18next tries a local zero before the CLDR category (zero belongs to "one" in pt-BR, where `fillPluralGaps` fills `_zero` from `_other`).
    if (count === 0) {
      const zeroKey = `${key}_zero`;
      raw = leafAt(tree, zeroKey);
      if (raw !== undefined) {
        matchedKey = zeroKey;
      } else if (code === "pt-BR") {
        const otherKey = `${key}_other`;
        const other = leafAt(tree, otherKey);
        if (typeof other === "string") {
          raw = other;
          matchedKey = otherKey;
        }
      }
    }
    if (raw === undefined) {
      plurals[code] ??= new Intl.PluralRules(code);
      const pluralKey = `${key}_${plurals[code].select(count)}`;
      raw = leafAt(tree, pluralKey);
      if (raw !== undefined) {
        matchedKey = pluralKey;
      } else {
        const otherKey = `${key}_other`;
        raw = leafAt(tree, otherKey);
        if (raw !== undefined) matchedKey = otherKey;
      }
    }
  }
  if (raw === undefined) {
    raw = leafAt(tree, key);
    matchedKey = key;
  }
  if (typeof raw !== "string") return code === "en" ? key : serverText("en", key, vars);
  const text = isKeptKey(matchedKey) ? raw : brandDefaultText(raw);
  return text.replace(/\{\{\s*(\w+)\s*(,\s*number)?\s*\}\}/g, (m, name: string, format?: string) => {
    const value = vars[name];
    if (value === undefined) return m;
    if (format && Number.isFinite(Number(value))) {
      numbers[code] ??= new Intl.NumberFormat(code);
      return numbers[code].format(Number(value));
    }
    return value;
  });
}
