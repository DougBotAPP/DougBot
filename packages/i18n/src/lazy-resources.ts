/**
 * Lazy per-locale loading for `@dougbot/i18n` (ADR 0035, ADR 0122).
 *
 * Importing the barrel stays O(1) without parsing all 14 UI catalogs (~25 MB of source) or
 * cloning them through `brandTree` and `fillPluralGaps`. Each locale is loaded on first read
 * and cached under the build's default brand (`BRAND_NAME`), matching eager module evaluation.
 */
import { BRAND_NAME, brandName, brandTree, KEPT_KEYS, UPSTREAM_NAME } from "./brand";
import { type AppLocale, LOCALE_CODES } from "./locale";
import { fillPluralGaps, type LocaleStrings } from "./plurals";

const UPSTREAM_WORD = /(^|[^\w@./:-])agentes\.chat(?![\w/]|\.\w)/g;
const UPSTREAM_HYPHEN_NAME = "agentes-chat";
const UPSTREAM_HYPHEN = /(^|[^\w@./:-])agentes-chat(?![\w/-]|\.\w)/g;

const KEPT_LEAVES = /* @__PURE__ */ new Set([...KEPT_KEYS].map((k) => k.slice(k.lastIndexOf(".") + 1)));

const unwrapJson = (mod: unknown): LocaleStrings => {
  if (mod && typeof mod === "object" && "default" in mod) {
    const inner = (mod as { default?: unknown }).default;
    if (inner && typeof inner === "object") return inner as LocaleStrings;
  }
  return mod as LocaleStrings;
};

/**
 * Static `require` call sites keep every locale statically discoverable by `Bun.build` (single-file
 * native server bundles) while deferring file read, JSON/TS evaluation and object allocation until
 * the specific locale is requested.
 */
const RAW_LOADERS: Record<AppLocale, () => LocaleStrings> = {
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

const rawCache = /* @__PURE__ */ new Map<AppLocale, LocaleStrings>();
const brandedCache = /* @__PURE__ */ new Map<AppLocale, LocaleStrings>();
const resourceCache = /* @__PURE__ */ new Map<AppLocale, { translation: LocaleStrings }>();

/** Whether `dottedKey` (or any dot-suffix of it) is held out of product branding (`KEPT_KEYS`). */
export function isKeptKey(dottedKey: string): boolean {
  if (KEPT_KEYS.has(dottedKey)) return true;
  for (const kept of KEPT_KEYS) {
    if (dottedKey.endsWith(`.${kept}`)) return true;
  }
  return false;
}

const isKeptPath = (path: readonly string[]): boolean => {
  const last = path[path.length - 1];
  if (!last || !KEPT_LEAVES.has(last)) return false;
  if (KEPT_KEYS.has(last)) return true;
  let suffix = last;
  for (let i = path.length - 2; i >= 0; i--) {
    suffix = `${path[i]}.${suffix}`;
    if (KEPT_KEYS.has(suffix)) return true;
  }
  return false;
};

/**
 * Renames the upstream product name to this build's `BRAND_NAME`, independent of any active
 * client product name (`setClientProductName`), matching eager module-load `brandText`.
 */
export function brandDefaultText(text: string): string {
  if (!text.includes("agentes")) return text;
  let out = text.includes(UPSTREAM_NAME)
    ? text.replace(UPSTREAM_WORD, (_m, before: string) => `${before}${BRAND_NAME}`)
    : text;
  if (out.includes(UPSTREAM_HYPHEN_NAME)) {
    out = out.replace(UPSTREAM_HYPHEN, (_m, before: string) => `${before}${BRAND_NAME}`);
  }
  return out;
}

/**
 * Brands a locale tree under `BRAND_NAME` so lazy materialization while a client name is active
 * (e.g. `setClientProductName` during tests or web boot) never leaks that client name into the
 * shared `STRINGS` / `resources` caches.
 */
function brandDefaultTree<T>(tree: T): T {
  if (brandName() === BRAND_NAME) return brandTree(tree);
  const stack: string[] = [];
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") return isKeptPath(stack) ? node : brandDefaultText(node);
    if (Array.isArray(node)) {
      let out: unknown[] | null = null;
      for (let i = 0; i < node.length; i++) {
        const item = node[i];
        stack.push(String(i));
        const next = walk(item);
        stack.pop();
        if (next !== item) {
          out ??= node.slice(0, i);
          out.push(next);
        } else if (out) {
          out.push(item);
        }
      }
      return out ?? node;
    }
    if (node && typeof node === "object") {
      let out: Record<string, unknown> | null = null;
      const keys = Object.keys(node);
      const record = node as Record<string, unknown>;
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i] as string;
        const value = record[key];
        stack.push(key);
        const next = walk(value);
        stack.pop();
        if (next !== value) {
          if (!out) {
            out = {};
            for (let j = 0; j < i; j++) {
              const prev = keys[j] as string;
              out[prev] = record[prev];
            }
          }
          out[key] = next;
        } else if (out) {
          out[key] = value;
        }
      }
      return out ?? node;
    }
    return node;
  };
  return walk(tree) as T;
}

/** Loads and caches the raw (unbranded, un-plural-filled) strings for `code`, or `undefined` if unknown. */
export function getRawLocale(code: AppLocale): LocaleStrings | undefined {
  const hit = rawCache.get(code);
  if (hit) return hit;
  const loader = Object.hasOwn(RAW_LOADERS, code) ? RAW_LOADERS[code] : undefined;
  if (!loader) return undefined;
  const loaded = loader();
  rawCache.set(code, loaded);
  return loaded;
}

/** Loads and caches the `BRAND_NAME`-branded strings for `code` (backs `STRINGS[code]`). */
export function getBrandedLocale(code: AppLocale): LocaleStrings {
  const hit = brandedCache.get(code);
  if (hit) return hit;
  const raw = getRawLocale(code);
  if (!raw) return {};
  const branded = brandDefaultTree(raw);
  brandedCache.set(code, branded);
  return branded;
}

/** Loads and caches the i18next resource `{ translation }` with plural gaps filled (backs `resources[code]`). */
export function getLocaleResource(code: AppLocale): { translation: LocaleStrings } {
  const hit = resourceCache.get(code);
  if (hit) return hit;
  const resource = { translation: fillPluralGaps(code, getBrandedLocale(code)) };
  resourceCache.set(code, resource);
  return resource;
}

/**
 * Plain object with enumerable lazy getters for every code in `LOCALE_CODES`. `Object.keys()` and
 * `code in obj` work without loading any locale; reading `obj[code]` materializes only `code`.
 */
export function createLazyLocaleRecord<V>(load: (code: AppLocale) => V): Record<AppLocale, V> {
  const record = {} as Record<AppLocale, V>;
  for (const code of LOCALE_CODES) {
    Object.defineProperty(record, code, {
      enumerable: true,
      configurable: true,
      get() {
        const value = load(code);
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

/** Transparent lazy object proxy that defers loading `en` / `ptBR` until first property read or enumeration. */
export function createLazyTree<T extends object>(load: () => T): T {
  let cached: T | undefined;
  const target = (): T => {
    if (cached === undefined) cached = load();
    return cached;
  };
  return new Proxy({} as T, {
    get(_t, prop) {
      return Reflect.get(target(), prop);
    },
    has(_t, prop) {
      return Reflect.has(target(), prop);
    },
    ownKeys() {
      return Reflect.ownKeys(target());
    },
    getOwnPropertyDescriptor(_t, prop) {
      const desc = Reflect.getOwnPropertyDescriptor(target(), prop);
      if (!desc) return undefined;
      return { ...desc, configurable: true };
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(target());
    },
    set(_t, prop, value) {
      return Reflect.set(target(), prop, value);
    },
    defineProperty(_t, prop, descriptor) {
      return Reflect.defineProperty(target(), prop, descriptor);
    },
    deleteProperty(_t, prop) {
      return Reflect.deleteProperty(target(), prop);
    },
  });
}

/** Diagnostic snapshot of which locales have been loaded into each tier in this process (for tests). */
export function loadedLocaleState(): { raw: AppLocale[]; branded: AppLocale[]; resources: AppLocale[] } {
  return {
    raw: [...rawCache.keys()],
    branded: [...brandedCache.keys()],
    resources: [...resourceCache.keys()],
  };
}
