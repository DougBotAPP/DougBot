/**
 * Bounded per-process caches for stateless `Intl` formatters and validated IANA time zones.
 *
 * Construction of `Intl.DateTimeFormat` and `Intl.ListFormat` allocates ICU objects on every call,
 * while `.format()` and `.formatToParts()` are stateless and re-entrant. Caching instances by a
 * canonical `(locales, options)` key eliminates repeated construction across hot engine paths.
 *
 * Invalid locales, options, or time zones propagate the native `RangeError` (or return `false` in
 * `isValidTimeZone`) without inserting anything into the caches, preventing cache pollution.
 */

export const MAX_DATE_TIME_FORMAT_CACHE = 256;
export const MAX_LIST_FORMAT_CACHE = 64;
export const MAX_VALID_TIME_ZONE_CACHE = 256;

const dateTimeFormatCache = new Map<string, Intl.DateTimeFormat>();
const listFormatCache = new Map<string, Intl.ListFormat>();
const validTimeZones = new Set<string>();

function localeKey(locales?: Intl.LocalesArgument): string {
  if (locales === undefined) return "\x02";
  if (typeof locales === "string") return locales;
  if (Array.isArray(locales)) return locales.length === 0 ? "\x03" : locales.map(String).join("\x01");
  return String(locales);
}

function genericOptionsKey(base: string, options: object): string {
  const record = options as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  let out = `${base}\x04`;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i] as string;
    const v = record[k];
    if (v !== undefined) out += `\0${k}\x01${typeof v}:${String(v)}`;
  }
  return out;
}

function dateTimeKey(locales: Intl.LocalesArgument | undefined, options?: Intl.DateTimeFormatOptions): string {
  const base = localeKey(locales);
  if (!options) return base;
  let seen = 0;
  let out = base;
  const tz = options.timeZone;
  if (tz !== undefined) {
    out += `\0tz=${tz}`;
    seen++;
  }
  const ds = options.dateStyle;
  if (ds !== undefined) {
    out += `\0ds=${ds}`;
    seen++;
  }
  const ts = options.timeStyle;
  if (ts !== undefined) {
    out += `\0ts=${ts}`;
    seen++;
  }
  const wd = options.weekday;
  if (wd !== undefined) {
    out += `\0wd=${wd}`;
    seen++;
  }
  const yr = options.year;
  if (yr !== undefined) {
    out += `\0yr=${yr}`;
    seen++;
  }
  const mo = options.month;
  if (mo !== undefined) {
    out += `\0mo=${mo}`;
    seen++;
  }
  const dy = options.day;
  if (dy !== undefined) {
    out += `\0dy=${dy}`;
    seen++;
  }
  const hr = options.hour;
  if (hr !== undefined) {
    out += `\0hr=${hr}`;
    seen++;
  }
  const mi = options.minute;
  if (mi !== undefined) {
    out += `\0mi=${mi}`;
    seen++;
  }
  const sc = options.second;
  if (sc !== undefined) {
    out += `\0sc=${sc}`;
    seen++;
  }
  const hc = options.hourCycle;
  if (hc !== undefined) {
    out += `\0hc=${hc}`;
    seen++;
  }
  const h12 = options.hour12;
  if (h12 !== undefined) {
    out += `\0h12=${typeof h12}:${h12}`;
    seen++;
  }
  const tzn = options.timeZoneName;
  if (tzn !== undefined) {
    out += `\0tzn=${tzn}`;
    seen++;
  }
  let total = 0;
  for (const k in options) {
    if (Object.hasOwn(options, k) && (options as Record<string, unknown>)[k] !== undefined) total++;
  }
  return total === seen ? out : genericOptionsKey(base, options);
}

function listKey(locales: Intl.LocalesArgument | undefined, options?: Intl.ListFormatOptions): string {
  const base = localeKey(locales);
  if (!options) return base;
  let seen = 0;
  let out = base;
  const lm = options.localeMatcher;
  if (lm !== undefined) {
    out += `\0lm=${lm}`;
    seen++;
  }
  const st = options.style;
  if (st !== undefined) {
    out += `\0st=${st}`;
    seen++;
  }
  const ty = options.type;
  if (ty !== undefined) {
    out += `\0ty=${ty}`;
    seen++;
  }
  let total = 0;
  for (const k in options) {
    if (Object.hasOwn(options, k) && (options as Record<string, unknown>)[k] !== undefined) total++;
  }
  return total === seen ? out : genericOptionsKey(base, options);
}

function lruGet<V>(cache: Map<string, V>, key: string, max: number): V | undefined {
  const hit = cache.get(key);
  if (hit === undefined) return undefined;
  if (cache.size > max >> 1) {
    cache.delete(key);
    cache.set(key, hit);
  }
  return hit;
}

function lruSet<V>(cache: Map<string, V>, key: string, value: V, max: number): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= max) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

/**
 * Returns a cached `Intl.DateTimeFormat` for `(locales, options)`.
 * Invalid inputs throw the native `RangeError` without polluting the cache.
 */
export function cachedDateTimeFormat(
  locales?: Intl.LocalesArgument,
  options?: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const key = dateTimeKey(locales, options);
  const hit = lruGet(dateTimeFormatCache, key, MAX_DATE_TIME_FORMAT_CACHE);
  if (hit) return hit;
  const formatter = new Intl.DateTimeFormat(locales, options);
  lruSet(dateTimeFormatCache, key, formatter, MAX_DATE_TIME_FORMAT_CACHE);
  return formatter;
}

/**
 * Returns a cached `Intl.ListFormat` for `(locales, options)`.
 * Invalid inputs throw the native `RangeError` without polluting the cache.
 */
export function cachedListFormat(locales?: Intl.LocalesArgument, options?: Intl.ListFormatOptions): Intl.ListFormat {
  const key = listKey(locales, options);
  const hit = lruGet(listFormatCache, key, MAX_LIST_FORMAT_CACHE);
  if (hit) return hit;
  const formatter = new Intl.ListFormat(locales, options);
  lruSet(listFormatCache, key, formatter, MAX_LIST_FORMAT_CACHE);
  return formatter;
}

/**
 * Whether `timeZone` is accepted by `Intl.DateTimeFormat`.
 * Known-valid time zones are stored in a bounded LRU set; invalid values are never cached.
 */
export function isValidTimeZone(timeZone: string): boolean {
  if (typeof timeZone !== "string" || timeZone.length === 0) return false;
  if (validTimeZones.has(timeZone)) {
    if (validTimeZones.size > MAX_VALID_TIME_ZONE_CACHE >> 1) {
      validTimeZones.delete(timeZone);
      validTimeZones.add(timeZone);
    }
    return true;
  }
  try {
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    return false;
  }
  if (validTimeZones.size >= MAX_VALID_TIME_ZONE_CACHE) {
    const oldest = validTimeZones.values().next().value;
    if (oldest !== undefined) validTimeZones.delete(oldest);
  }
  validTimeZones.add(timeZone);
  return true;
}

/** Current entry counts across the Intl caches (for diagnostics and tests). */
export function intlCacheSizes() {
  return {
    dateTimeFormats: dateTimeFormatCache.size,
    listFormats: listFormatCache.size,
    validTimeZones: validTimeZones.size,
  };
}

/** Clears all Intl caches (for tests). */
export function clearIntlCaches(): void {
  dateTimeFormatCache.clear();
  listFormatCache.clear();
  validTimeZones.clear();
}
