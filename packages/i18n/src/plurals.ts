import type { AppLocale } from "./locale";

export type LocaleStrings = { [key: string]: string | LocaleStrings };

/** Where CLDR's `many` only covers round millions ("1 000 000 de personnes"), the same words as `other`. */
const MANY_IS_OTHER = new Set<AppLocale>(["es", "fr", "it", "pt-BR"]);
const pluralMemo = new WeakMap<LocaleStrings, Map<AppLocale, LocaleStrings>>();

/**
 * A language's plural forms its translators may leave out, filled in from `_other`: `_many` where it reads the same,
 * and pt-BR's `_zero` ("0 pessoas", where CLDR says `one`). ru and pl get nothing: their `_few` and `_many` differ.
 * Returns a copy; `strings` is left as it is.
 */
export function fillPluralGaps(code: AppLocale, strings: LocaleStrings): LocaleStrings {
  const many = MANY_IS_OTHER.has(code);
  const zero = code === "pt-BR";
  if (!many && !zero) return strings;
  let byCode = pluralMemo.get(strings);
  const hit = byCode?.get(code);
  if (hit) return hit;
  const walk = (node: LocaleStrings): LocaleStrings => {
    let out: LocaleStrings | null = null;
    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i] as string;
      const value = node[key];
      if (typeof value === "string") {
        if (out) out[key] = value;
        const len = key.length;
        if (len <= 6 || key.charCodeAt(len - 6) !== 95 /* _ */ || !key.endsWith("_other")) continue;
        const base = key.slice(0, len - 6);
        const manyKey = `${base}_many`;
        const zeroKey = `${base}_zero`;
        const needMany = many && !(manyKey in node);
        const needZero = zero && !(zeroKey in node);
        if (needMany || needZero) {
          if (!out) {
            out = {};
            for (let j = 0; j < i; j++) {
              const prev = keys[j] as string;
              out[prev] = node[prev] as string | LocaleStrings;
            }
            out[key] = value;
          }
          if (needMany) out[manyKey] = value;
          if (needZero) out[zeroKey] = value;
        }
      } else if (value && typeof value === "object") {
        const next = walk(value);
        if (next !== value) {
          if (!out) {
            out = {};
            for (let j = 0; j < i; j++) {
              const prev = keys[j] as string;
              out[prev] = node[prev] as string | LocaleStrings;
            }
          }
          out[key] = next;
        } else if (out) {
          out[key] = value;
        }
      }
    }
    return out ?? node;
  };
  const result = walk(strings);
  if (!byCode) {
    byCode = new Map();
    pluralMemo.set(strings, byCode);
  }
  byCode.set(code, result);
  return result;
}
