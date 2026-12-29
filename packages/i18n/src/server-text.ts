import { brandLeaf, brandName } from "./brand";
import { cardinal, perLocale } from "./format";
import { type AppLocale, isAppLocale } from "./locale";
import { type LocaleStrings, manyFollowsOther } from "./plurals";

const numbers = perLocale((locale) => new Intl.NumberFormat(locale));

/**
 * A string the server writes itself (a computer's default name) in `code`, English where that language has none,
 * with `{{name}}` filled from `vars`. With `vars.count`, its plural form comes first (`key_one`, `key_few`…), as
 * i18next picks it.
 */
export function createServerText(load: (code: AppLocale) => LocaleStrings, source: "raw" | "rendered" = "rendered") {
  // Only successful lookups from the fixed catalog, never user data or unknown paths.
  const plain = new Map<AppLocale, Map<string, string>>();
  let brand = brandName();
  return function serverText(code: AppLocale, key: string, vars?: Record<string, string>): string {
    if (!isAppLocale(code)) return serverText("en", key, vars);
    if (!vars && source === "raw") {
      if (brand !== brandName()) {
        brand = brandName();
        plain.clear();
      }
      const cached = plain.get(code)?.get(key);
      if (cached !== undefined) return cached;
    }
    const path = key.split(".");
    const base = path.at(-1) ?? "";
    let node: LocaleStrings | string | undefined = load(code);
    for (let i = 0; i < path.length - 1; i++) {
      const part = path[i] ?? "";
      if (typeof node !== "object" || !Object.hasOwn(node, part)) {
        node = undefined;
        break;
      }
      node = node[part];
    }
    const group = typeof node === "object" ? node : undefined;
    // Match fillPluralGaps and brandLeaf only at the requested leaf. Never rename interpolated user data.
    const leaf = (name: string) => {
      if (!group) return;
      path[path.length - 1] = name;
      if (Object.hasOwn(group, name)) return group[name];
      if ((name.endsWith("_many") && manyFollowsOther(code)) || (name.endsWith("_zero") && code === "pt-BR")) {
        const other = `${name.slice(0, -5)}_other`;
        if (Object.hasOwn(group, other) && typeof group[other] === "string") return group[other];
      }
    };
    const count = vars && Object.hasOwn(vars, "count") ? Number(vars.count) : NaN;
    let value = count === 0 ? leaf(`${base}_zero`) : undefined;
    if (value === undefined && Number.isFinite(count))
      value = leaf(`${base}_${cardinal(code).select(count)}`) ?? leaf(`${base}_other`);
    value ??= leaf(base);
    if (typeof value !== "string") return code === "en" ? key : serverText("en", key, vars);
    const raw = source === "raw" ? brandLeaf(value, path) : value;
    if (!vars) {
      if (source === "raw") {
        let cache = plain.get(code);
        if (!cache) {
          cache = new Map();
          plain.set(code, cache);
        }
        cache.set(key, raw);
      }
      return raw;
    }
    if (!raw.includes("{{")) return raw;
    return raw.replace(/\{\{\s*(\w+)\s*(,\s*number)?\s*\}\}/g, (m, name: string, format?: string) => {
      const value = Object.hasOwn(vars, name) ? vars[name] : undefined;
      if (value === undefined) return m;
      if (format && Number.isFinite(Number(value))) {
        return numbers(code).format(Number(value));
      }
      return value;
    });
  };
}
