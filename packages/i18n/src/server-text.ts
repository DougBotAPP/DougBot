import type { AppLocale } from "./locale";
import type { LocaleStrings } from "./plurals";

const leafAt = (tree: LocaleStrings, key: string): unknown =>
  key
    .split(".")
    .reduce<unknown>((node, k) => (node && typeof node === "object" ? (node as LocaleStrings)[k] : undefined), tree);

/**
 * Builds `serverText` bound to a `resources` map (eager in browser ESM, lazy in Bun).
 * Resolves `code` with per-key fallback to English, plural forms (`_zero`, CLDR category, `_other`),
 * and `{{name}}` / `{{name, number}}` interpolation.
 */
export function createServerText(resources: Record<AppLocale, { translation: LocaleStrings }>) {
  const plurals: Partial<Record<AppLocale, Intl.PluralRules>> = {};
  const numbers: Partial<Record<AppLocale, Intl.NumberFormat>> = {};

  return function serverText(code: AppLocale, key: string, vars: Record<string, string> = {}): string {
    const tree = resources[code]?.translation ?? resources.en.translation;
    const count = Number(vars.count);
    let raw: unknown;
    if (Number.isFinite(count)) {
      // i18next tries a local zero before the CLDR category (zero belongs to "one" in pt-BR).
      if (count === 0) raw = leafAt(tree, `${key}_zero`);
      plurals[code] ??= new Intl.PluralRules(code);
      raw ??= leafAt(tree, `${key}_${plurals[code].select(count)}`) ?? leafAt(tree, `${key}_other`);
    }
    raw ??= leafAt(tree, key);
    if (typeof raw !== "string") return code === "en" ? key : serverText("en", key, vars);
    return raw.replace(/\{\{\s*(\w+)\s*(,\s*number)?\s*\}\}/g, (m, name: string, format?: string) => {
      const value = vars[name];
      if (value === undefined) return m;
      if (format && Number.isFinite(Number(value))) {
        numbers[code] ??= new Intl.NumberFormat(code);
        return numbers[code].format(Number(value));
      }
      return value;
    });
  };
}
