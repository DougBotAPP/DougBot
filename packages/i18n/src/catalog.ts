import { BRAND_NAME, brandName, brandTree } from "./brand";
import { type AppLocale, LOCALE_CODES } from "./locale";
import { fillPluralGaps, type LocaleStrings } from "./plurals";

// An identity render under the default name can be restored without retaining another copy.
const unchanged = new WeakSet<LocaleStrings>();
const candidates = new WeakMap<object, string[]>();
const originals = new WeakMap<LocaleStrings, LocaleStrings>();

/** Recover the words as shipped, including plural fallbacks, when a client changes its name. */
export const catalogSource = (tree: LocaleStrings) => originals.get(tree) ?? tree;

const rendered = new WeakMap<LocaleStrings, { name: string; tree: LocaleStrings }>();

/** Recheck the name after an asynchronous download, since a server response may have arrived in between. */
export function renderCatalog(tree: LocaleStrings) {
  const source = catalogSource(tree);
  const name = brandName();
  const cached = rendered.get(source);
  if (cached?.name === name) return cached.tree;
  const result = name === BRAND_NAME && unchanged.has(source) ? source : brandTree(source, [], candidates);
  if (name === BRAND_NAME && result === source) unchanged.add(source);
  if (result !== source) originals.set(result, source);
  rendered.set(source, { name, tree: result });
  return result;
}

/** Imports are shared by the module system. Only retain the last rendering of each immutable catalog. */
export function catalog(code: AppLocale, load: () => Promise<LocaleStrings>) {
  let source: Promise<LocaleStrings> | undefined;
  return async () => {
    source ??= load()
      .then((raw) => fillPluralGaps(code, raw))
      .catch((error) => {
        source = undefined;
        throw error;
      });
    return renderCatalog(await source);
  };
}

export const jsonCatalog = (code: AppLocale, load: () => Promise<{ default: LocaleStrings }>) =>
  catalog(code, async () => (await load()).default);

/** Immutable data shared by all client names. */
export const fixedLocales = <T>(read: (code: AppLocale) => T) => byLocale(read, () => "raw");

/** A synchronous view of immutable catalogs, retaining only the latest name per language. */
export function byLocale<T>(read: (code: AppLocale) => T, revision = brandName) {
  const result = {} as Record<AppLocale, T>;
  for (const code of LOCALE_CODES) {
    let version: string | undefined;
    let value: T;
    Object.defineProperty(result, code, {
      enumerable: true,
      configurable: true,
      get() {
        const current = revision();
        if (version !== current) {
          value = read(code);
          version = current;
        }
        return value;
      },
    });
  }
  return result;
}

export type Resources = Record<string, Record<string, object>>;

/** Preserve each namespace and its own keys when adding a platform's local strings. */
export function withPlatformKeys(
  resources: Resources,
  platform: "mobile" | "desktop",
  read: (locale: string) => LocaleStrings,
): Record<string, Record<string, Record<string, unknown>>> {
  return Object.fromEntries(
    Object.entries(resources).map(([locale, namespaces]) => {
      const strings = read(locale);
      return [
        locale,
        Object.fromEntries(Object.entries(namespaces).map(([ns, shared]) => [ns, { ...shared, [platform]: strings }])),
      ];
    }),
  );
}
