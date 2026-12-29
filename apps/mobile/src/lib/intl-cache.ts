/**
 * Bounded caches for `Intl.DateTimeFormat`, `Intl.NumberFormat`, and `Intl.Collator` instances.
 * Constructing ICU formatters inside render loops and sort comparators is expensive on JS engines
 * (especially Hermes on iOS and Android); reusing them by locale + options eliminates that overhead.
 */

const MAX_ENTRIES = 128;

const dateTimeCache = new Map<string, Intl.DateTimeFormat>();
const numberCache = new Map<string, Intl.NumberFormat>();
const collatorCache = new Map<string, Intl.Collator>();

function cacheKey(locale: string | undefined, options: object | undefined): string {
  const loc = locale ?? "";
  if (!options) return loc;
  let key = loc;
  for (const k in options) {
    const v = (options as Record<string, unknown>)[k];
    if (v !== undefined) key += `|${k}=${String(v)}`;
  }
  return key;
}

function cached<T>(map: Map<string, T>, key: string, create: () => T): T {
  const hit = map.get(key);
  if (hit !== undefined) return hit;
  if (map.size >= MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  const value = create();
  map.set(key, value);
  return value;
}

/** A cached `Intl.DateTimeFormat` for `locale` and `options`. */
export function dateTimeFormat(locale?: string, options?: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  return cached(dateTimeCache, cacheKey(locale, options), () => new Intl.DateTimeFormat(locale, options));
}

/** A cached `Intl.NumberFormat` for `locale` and `options`. */
export function numberFormat(locale?: string, options?: Intl.NumberFormatOptions): Intl.NumberFormat {
  return cached(numberCache, cacheKey(locale, options), () => new Intl.NumberFormat(locale, options));
}

/** A cached `Intl.Collator` for `locale` and `options`. */
export function collator(locale?: string, options?: Intl.CollatorOptions): Intl.Collator {
  return cached(collatorCache, cacheKey(locale, options), () => new Intl.Collator(locale, options));
}
