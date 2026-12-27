/**
 * Bounded caches for `Intl.NumberFormat` and `Intl.DateTimeFormat` instances.
 * Constructing an `Intl` formatter parses locale tags and CLDR tables every time; reusing cached instances
 * keeps list/table/cell formatting fast while bounding memory across dynamic locale changes.
 */
const MAX_CACHE_ENTRIES = 64;

function getCached<T>(cache: Map<string, T>, key: string, create: () => T): T {
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  const value = create();
  cache.set(key, value);
  return value;
}

const numberFormats = new Map<string, Intl.NumberFormat>();
const dateFormats = new Map<string, Intl.DateTimeFormat>();

export function cachedNumberFormat(
  locale: string,
  optionsKey = "",
  options?: Intl.NumberFormatOptions,
): Intl.NumberFormat {
  return getCached(numberFormats, `${locale}|${optionsKey}`, () => new Intl.NumberFormat(locale, options));
}

export function cachedDateTimeFormat(
  locale: string,
  optionsKey: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  return getCached(dateFormats, `${locale}|${optionsKey}`, () => new Intl.DateTimeFormat(locale, options));
}
