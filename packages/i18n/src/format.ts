/**
 * Dates, numbers, money, lists and plurals through the built-in Intl APIs, for the apps and the engine alike. `locale`
 * is an Intl tag (`intlLocale`) or an app code: both work.
 */

/** One bounded cache per fixed set of options. Never cache a device's current time zone here. */
export function perLocale<T>(create: (locale: string) => T) {
  const entries = new Map<string, T>();
  return (locale: string) => {
    const cached = entries.get(locale);
    if (cached !== undefined) return cached;
    const value = create(locale);
    if (entries.size >= 64) entries.clear();
    entries.set(locale, value);
    return value;
  };
}

export const cardinal = perLocale((locale) => new Intl.PluralRules(locale));
const relative = perLocale((locale) => new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "short" }));
const list = (type: Intl.ListFormatType) => perLocale((locale) => new Intl.ListFormat(locale, { type, style: "long" }));
const lists = { conjunction: list("conjunction"), disjunction: list("disjunction"), unit: list("unit") };

export const listFor = lists.conjunction;

/** A plural form from `forms`: `zero` at 0 when given, else the language's category, else `other`. */
export function plural(
  locale: string,
  n: number,
  forms: Partial<Record<Intl.LDMLPluralRule, string>> & { other: string },
): string {
  if (n === 0 && forms.zero !== undefined) return forms.zero;
  return forms[cardinal(locale).select(n)] ?? forms.other;
}

/** "Ada, Atlas and Theo", "Ada、Atlas、Theo". */
export const formatList = (
  locale: string,
  items: readonly string[],
  type: Intl.ListFormatType = "conjunction",
): string => lists[type](locale).format(items);

const dollars = (digits: number) =>
  perLocale(
    (locale) =>
      new Intl.NumberFormat(locale, {
        style: "currency",
        currency: "USD",
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
      }),
  );
const usd = { 2: dollars(2), 3: dollars(3), 4: dollars(4) };

export const formatUsdDigits = (locale: string, n: number, digits: 2 | 3 | 4) => usd[digits](locale).format(n);

/**
 * US dollars in the language's own way ("$0.42", "US$ 0,42", "0,42 $"), with more decimals for tiny amounts: 3 under
 * a cent, 4 under a tenth of one.
 */
export function formatMoneyUsd(locale: string, n: number): string {
  const abs = Math.abs(n);
  const digits = abs === 0 || abs >= 0.01 ? 2 : abs >= 0.001 ? 3 : 4;
  return formatUsdDigits(locale, n, digits);
}

// A cached Intl formatter fixes its time zone. Project the instant's local fields onto UTC
// so a change of device zone takes effect even when two zones share today's offset.
function localClock(date: Date) {
  const clock = new Date(0);
  clock.setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate());
  clock.setUTCHours(date.getHours(), date.getMinutes(), date.getSeconds(), date.getMilliseconds());
  return clock;
}

function makeDateFormat(locale: string, options: Intl.DateTimeFormatOptions) {
  const local = options.timeZone === undefined;
  const named =
    local && (options.timeZoneName !== undefined || options.timeStyle === "long" || options.timeStyle === "full");
  // A zone label needs the device's actual zone at display time.
  const native = () => new Intl.DateTimeFormat(locale, options);
  const fmt = local && !named ? new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }) : native();
  const { hour12, timeZone } = fmt.resolvedOptions();
  return {
    hour12: hour12 === true,
    timeZone,
    format: (date: Date) => (named ? native().format(date) : fmt.format(local ? localClock(date) : date)),
    formatToParts: (date: Date) =>
      named ? native().formatToParts(date) : fmt.formatToParts(local ? localClock(date) : date),
  };
}

const dateFormats = new Map<string, ReturnType<typeof makeDateFormat>>();

/** Cache fixed Intl options by value, independent of subsequent edits by the caller. */
export function dateFormat(locale: string, options: Intl.DateTimeFormatOptions) {
  const key = `${locale}|${JSON.stringify(options)}`;
  let format = dateFormats.get(key);
  if (!format) {
    format = makeDateFormat(locale, { ...options });
    if (dateFormats.size >= 256) dateFormats.clear();
    dateFormats.set(key, format);
  }
  return format;
}

export const formatDate = (locale: string, d: Date | string | number, opts: Intl.DateTimeFormatOptions) =>
  dateFormat(locale, opts).format(d instanceof Date ? d : new Date(d));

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

/** "2 min ago", "yesterday", "in 3 days", "now" (under a minute). */
export function relativeTime(locale: string, d: Date | string | number, now: Date = new Date()): string {
  const diff = new Date(d).getTime() - now.getTime();
  const rtf = relative(locale);
  for (const [unit, ms] of UNITS) if (Math.abs(diff) >= ms) return rtf.format(Math.trunc(diff / ms), unit);
  return rtf.format(0, "second");
}

/** Whether the language writes the day before the month ("24/10") or after it ("10/24", "10月24日"). */
export const dayMonthOrder = perLocale((locale): "dm" | "md" => {
  const parts = new Intl.DateTimeFormat(locale, { day: "numeric", month: "numeric" }).formatToParts(
    new Date(2026, 9, 24),
  );
  const day = parts.findIndex((p) => p.type === "day");
  const month = parts.findIndex((p) => p.type === "month");
  return day < month ? "dm" : "md";
});
