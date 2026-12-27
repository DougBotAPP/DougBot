/**
 * Cached `Intl` formatters keyed by `(locale, options)` so hot renders and list rows avoid re-constructing
 * ICU formatters on every call. Each cache is bounded so unusual dynamic locales can never grow without limit.
 */

const MAX_CACHE = 128;

function getOrCreate<T>(cache: Map<string, T>, key: string, make: () => T): T {
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  if (cache.size >= MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  const created = make();
  cache.set(key, created);
  return created;
}

function stableKey(locale: string | undefined, options?: object): string {
  const loc = locale ?? "";
  if (!options) return loc;
  const keys = Object.keys(options);
  if (keys.length === 0) return loc;
  if (keys.length > 1) keys.sort();
  let out = loc;
  const rec = options as Record<string, unknown>;
  for (const k of keys) {
    const v = rec[k];
    if (v !== undefined) out += `|${k}=${String(v)}`;
  }
  return out;
}

const numberFormats = new Map<string, Intl.NumberFormat>();
const dateTimeFormats = new Map<string, Intl.DateTimeFormat>();
const relativeTimeFormats = new Map<string, Intl.RelativeTimeFormat>();
const listFormats = new Map<string, Intl.ListFormat>();
const displayNamesCache = new Map<string, Intl.DisplayNames>();

export function numberFormat(locale: string | undefined, options?: Intl.NumberFormatOptions): Intl.NumberFormat {
  return getOrCreate(numberFormats, stableKey(locale, options), () => new Intl.NumberFormat(locale, options));
}

export function dateTimeFormat(locale: string | undefined, options?: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  return getOrCreate(dateTimeFormats, stableKey(locale, options), () => new Intl.DateTimeFormat(locale, options));
}

export function relativeTimeFormat(
  locale: string | undefined,
  options?: Intl.RelativeTimeFormatOptions,
): Intl.RelativeTimeFormat {
  return getOrCreate(
    relativeTimeFormats,
    stableKey(locale, options),
    () => new Intl.RelativeTimeFormat(locale, options),
  );
}

export function listFormat(locale: string | undefined, options?: Intl.ListFormatOptions): Intl.ListFormat {
  return getOrCreate(listFormats, stableKey(locale, options), () => new Intl.ListFormat(locale, options));
}

export function displayNames(locale: string | undefined, options: Intl.DisplayNamesOptions): Intl.DisplayNames {
  return getOrCreate(
    displayNamesCache,
    stableKey(locale, options),
    () => new Intl.DisplayNames(locale ? [locale] : undefined, options),
  );
}

export function formatNumber(locale: string | undefined, value: number, options?: Intl.NumberFormatOptions): string {
  return numberFormat(locale, options).format(value);
}

export function formatDateTime(
  locale: string | undefined,
  date: Date | number | string,
  options?: Intl.DateTimeFormatOptions,
): string {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return d.toString();
  return dateTimeFormat(locale, options).format(d);
}
