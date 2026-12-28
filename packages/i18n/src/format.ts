/**
 * Dates, numbers, money, lists and plurals through the built-in Intl APIs, for the apps and the engine alike. `locale`
 * is an Intl tag (`intlLocale`) or an app code: both work.
 */

const MAX_CACHE = 128;

function setBounded<V>(map: Map<string, V>, key: string, value: V, max = MAX_CACHE) {
  if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function localClock(date: Date) {
  const clock = new Date(0);
  clock.setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate());
  clock.setUTCHours(date.getHours(), date.getMinutes(), date.getSeconds(), date.getMilliseconds());
  return clock;
}

let pluralCtor: typeof Intl.PluralRules | undefined;
const pluralRules = new Map<string, Intl.PluralRules>();

/** A plural form from `forms`: `zero` at 0 when given, else the language's category, else `other`. */
export function plural(
  locale: string,
  n: number,
  forms: Partial<Record<Intl.LDMLPluralRule, string>> & { other: string },
): string {
  if (n === 0 && forms.zero !== undefined) return forms.zero;
  if (Intl.PluralRules !== pluralCtor) {
    pluralRules.clear();
    pluralCtor = Intl.PluralRules;
  }
  let rules = pluralRules.get(locale);
  if (!rules) {
    rules = new Intl.PluralRules(locale);
    setBounded(pluralRules, locale, rules, 64);
  }
  return forms[rules.select(n)] ?? forms.other;
}

let listCtor: typeof Intl.ListFormat | undefined;
const listFormats = new Map<string, Intl.ListFormat>();

/** "Ada, Atlas and Theo", "Ada、Atlas、Theo". */
export const formatList = (
  locale: string,
  items: readonly string[],
  type: Intl.ListFormatType = "conjunction",
): string => {
  if (Intl.ListFormat !== listCtor) {
    listFormats.clear();
    listCtor = Intl.ListFormat;
  }
  const key = `${locale}|${type}`;
  let fmt = listFormats.get(key);
  if (!fmt) {
    fmt = new Intl.ListFormat(locale, { type, style: "long" });
    setBounded(listFormats, key, fmt, 64);
  }
  return fmt.format(items);
};

let numberCtor = Intl.NumberFormat;
const moneyFormats = new Map<string, Intl.NumberFormat>();

/**
 * US dollars in the language's own way ("$0.42", "US$ 0,42", "0,42 $"), with more decimals for tiny amounts: 3 under
 * a cent, 4 under a tenth of one.
 */
export function formatMoneyUsd(locale: string, n: number): string {
  if (Intl.NumberFormat !== numberCtor) {
    moneyFormats.clear();
    numberCtor = Intl.NumberFormat;
  }
  const abs = Math.abs(n);
  const digits = abs === 0 || abs >= 0.01 ? 2 : abs >= 0.001 ? 3 : 4;
  const key = `${locale}|${digits}`;
  let fmt = moneyFormats.get(key);
  if (!fmt) {
    fmt = new Intl.NumberFormat(locale, {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
    setBounded(moneyFormats, key, fmt);
  }
  return fmt.format(n);
}

let dateCtor = Intl.DateTimeFormat;
const dateFormats = new Map<string, Intl.DateTimeFormat>();
const dayMonthOrders = new Map<string, "dm" | "md">();

function resetDateCachesIfMocked() {
  if (Intl.DateTimeFormat !== dateCtor) {
    dateFormats.clear();
    dayMonthOrders.clear();
    dateCtor = Intl.DateTimeFormat;
  }
}

export const formatDate = (locale: string, d: Date | string | number, opts: Intl.DateTimeFormatOptions) => {
  const date = new Date(d);
  // Formats requesting a local zone name must resolve the active device zone rather than spoofing UTC.
  if (!opts.timeZone && opts.timeZoneName) return new Intl.DateTimeFormat(locale, opts).format(date);
  resetDateCachesIfMocked();
  const key = `${locale}|${JSON.stringify(opts)}`;
  let fmt = dateFormats.get(key);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, opts.timeZone ? opts : { timeZone: "UTC", ...opts });
    setBounded(dateFormats, key, fmt);
  }
  return fmt.format(opts.timeZone ? date : localClock(date));
};

/** "10:42", "10:42 AM", by the language's own clock. */
export const formatTime = (locale: string, d: Date | string | number) =>
  formatDate(locale, d, { hour: "numeric", minute: "2-digit" });

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 86_400_000],
  ["month", 30 * 86_400_000],
  ["week", 7 * 86_400_000],
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
];

let rtfCtor: typeof Intl.RelativeTimeFormat | undefined;
const rtfFormats = new Map<string, Intl.RelativeTimeFormat>();

/** "2 min ago", "yesterday", "in 3 days", "now" (under a minute). */
export function relativeTime(locale: string, d: Date | string | number, now: Date = new Date()): string {
  const diff = new Date(d).getTime() - now.getTime();
  if (Intl.RelativeTimeFormat !== rtfCtor) {
    rtfFormats.clear();
    rtfCtor = Intl.RelativeTimeFormat;
  }
  let rtf = rtfFormats.get(locale);
  if (!rtf) {
    rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "short" });
    setBounded(rtfFormats, locale, rtf, 64);
  }
  for (const [unit, ms] of UNITS) if (Math.abs(diff) >= ms) return rtf.format(Math.trunc(diff / ms), unit);
  return rtf.format(0, "second");
}

/** Whether the language writes the day before the month ("24/10") or after it ("10/24", "10月24日"). */
export function dayMonthOrder(locale: string): "dm" | "md" {
  resetDateCachesIfMocked();
  const cached = dayMonthOrders.get(locale);
  if (cached) return cached;
  const parts = new Intl.DateTimeFormat(locale, { day: "numeric", month: "numeric" }).formatToParts(
    new Date(2026, 9, 24),
  );
  const day = parts.findIndex((p) => p.type === "day");
  const month = parts.findIndex((p) => p.type === "month");
  const order = day < month ? "dm" : "md";
  setBounded(dayMonthOrders, locale, order, 64);
  return order;
}
