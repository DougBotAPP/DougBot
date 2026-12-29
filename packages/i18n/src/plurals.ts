import type { AppLocale } from "./locale";

export type LocaleStrings = { [key: string]: string | LocaleStrings };

/** Where CLDR's `many` only covers round millions ("1 000 000 de personnes"), the same words as `other`. */
export const manyFollowsOther = (code: AppLocale) =>
  code === "es" || code === "fr" || code === "it" || code === "pt-BR";

/**
 * A language's plural forms its translators may leave out, filled in from `_other`: `_many` where it reads the same,
 * and pt-BR's `_zero` ("0 pessoas", where CLDR says `one`). ru and pl get nothing: their `_few` and `_many` differ.
 * Returns a copy; `strings` is left as it is.
 */
export function fillPluralGaps(code: AppLocale, strings: LocaleStrings): LocaleStrings {
  if (!manyFollowsOther(code)) return strings;
  const zero = code === "pt-BR";
  const walk = (node: LocaleStrings): LocaleStrings => {
    let out: LocaleStrings | null = null;
    const set = (key: string, value: string | LocaleStrings) => {
      out ??= { ...node };
      out[key] = value;
    };
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (typeof value === "string") {
        if (!key.endsWith("_other")) continue;
        const base = key.slice(0, -"_other".length);
        if (!Object.hasOwn(node, `${base}_many`)) set(`${base}_many`, value);
        if (zero && !Object.hasOwn(node, `${base}_zero`)) set(`${base}_zero`, value);
      } else if (value) {
        const next = walk(value);
        if (next !== value) set(key, next);
      }
    }
    return out ?? node;
  };
  return walk(strings);
}
