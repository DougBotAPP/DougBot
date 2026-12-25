/**
 * Bounded cache of `Intl.DateTimeFormat` instances keyed by locale and format options.
 * Creating a fresh `Intl.DateTimeFormat` inside calendar grids (42 cells) or board card loops
 * is expensive on Hermes; reusing the formatter preserves exact locale output.
 */

export type CachedDateFormatOptions = Pick<
  Intl.DateTimeFormatOptions,
  "year" | "month" | "day" | "weekday" | "hour" | "minute" | "hour12" | "timeZone"
>;

const MAX_FORMATTERS = 64;
const cache = new Map<string, Intl.DateTimeFormat>();

export function dateTimeFormat(locale: string, options: CachedDateFormatOptions): Intl.DateTimeFormat {
  const key = `${locale}|${options.year ?? ""}|${options.month ?? ""}|${options.day ?? ""}|${options.weekday ?? ""}|${options.hour ?? ""}|${options.minute ?? ""}|${options.hour12 ?? ""}|${options.timeZone ?? ""}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const fmt = new Intl.DateTimeFormat(locale, options);
  if (cache.size >= MAX_FORMATTERS) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, fmt);
  return fmt;
}
