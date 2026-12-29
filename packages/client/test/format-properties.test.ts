import { expect, test } from "bun:test";
import { dayMonthOrder, formatList, formatMoneyUsd, plural, relativeTime } from "@dougbot/i18n/format";
import { LOCALE_CODES, localeInfo } from "@dougbot/i18n/locale";
import type { TFunction } from "i18next";
import { atMinute, shiftDays, viewDays } from "../src/lib/calendar";
import {
  dateFormat,
  daysBetween,
  formatDecimal,
  formatInt,
  formatPercent,
  formatShortDate,
  formatTime,
  formatUsd,
  NAMES_SHOWN,
  namesText,
  ordinalForm,
  parseDayInput,
  relativeDay,
  sentAtLine,
  toYmd,
} from "../src/lib/format";
import { planMeterText } from "../src/lib/plan-usage";
import { dayText, hourText, weekDay } from "../src/lib/team-week";
import { formatUsageUsd, usagePriceLine } from "../src/lib/usage";

const locales = LOCALE_CODES.map((code) => localeInfo(code).intl);
const now = new Date(2026, 9, 24);

// 914f703d0e
test("typed dates follow Intl field order and preserve the exact four-digit Gregorian year", () => {
  for (const locale of [...locales, "en-GB", "en-US"]) {
    const order = new Intl.DateTimeFormat(locale, { day: "numeric", month: "numeric" })
      .formatToParts(now)
      .filter((p) => p.type === "day" || p.type === "month")
      .map((p) => p.type[0])
      .join("");
    expect(order).toBe(dayMonthOrder(locale));
    for (const year of ["0001", "0099", "1900", "2000", "2024", "2100", "9999"])
      for (const month of [1, 2, 4, 12])
        for (const day of [0, 1, 28, 29, 30, 31, 32]) {
          const input = order === "dm" ? [day, month] : [month, day];
          const iso = [year, month, day].map((x) => String(x).padStart(2, "0")).join("-");
          const valid = new Date(iso).toJSON()?.startsWith(iso);
          for (const sep of ["/", "-", "."])
            expect(parseDayInput([...input, year].join(sep), now, locale)).toBe(valid ? iso : null);
        }
  }
});

// ec9fe64bda, 979f5bd233
test("both price columns retain currency and every positive cost survives rounding in every locale", () => {
  const values = [Number.MIN_VALUE, 1e-8, 0.0000499, 0.00005, 0.0001, 0.001, 0.0026, 0.009999, 0.01, 1, 1e6];
  const t = ((_key: string, { input, output }: { input: string; output: string }) =>
    `${input} | ${output}`) as TFunction;
  for (const locale of locales) {
    const money = (digits: number) =>
      new Intl.NumberFormat(locale, {
        style: "currency",
        currency: "USD",
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
      });
    const usage = (n: number) => money(n >= 0.01 ? 2 : 4).format(n < 0.00005 ? 0.0001 : n);
    for (const input of values) {
      expect(formatUsageUsd(locale, input)).toBe(usage(input));
      expect(formatUsageUsd(locale, input)).not.toBe(formatUsageUsd(locale, 0));
      expect(formatUsd(locale, input)).not.toBe(formatUsd(locale, 0));
      expect(formatMoneyUsd(locale, input)).toBe(money(input >= 0.01 ? 2 : input >= 0.001 ? 3 : 4).format(input));
      const output = input * 100;
      expect(usagePriceLine(t, { price: { input, output } }, locale)).toBe(`${usage(input)} | ${usage(output)}`);
    }
    expect(usagePriceLine(t, { price: null }, locale)).toBeNull();
  }
});

// a2fee127c4, db25d0af54
test("both plan meter labels translate known windows and preserve arbitrary property names", () => {
  const t = ((key: string) => key) as TFunction;
  for (const locale of locales) {
    const meter = planMeterText(t, locale);
    for (const form of ["window", "short"] as const) {
      for (const label of Object.getOwnPropertyNames(Object.prototype))
        expect(meter[form]({ kind: "other", label })).toBe(label);
      for (const [label, key] of [
        ["Extra usage", "extraUsage"],
        ["OAuth apps", "oauthApps"],
      ] as const)
        expect(meter[form]({ kind: "other", label })).toBe(`aiAccounts.usage.${form}.${key}`);
    }
  }
});

// 435235e750, 914f703d0e
test("a truncated team says the total omitted, including names absent from the sample", () => {
  expect(NAMES_SHOWN).toBe(4);
  for (const locale of locales) {
    const t = ((key: string, data: { names: string[]; count: number }) =>
      key === "format.list" ? formatList(locale, data.names) : String(data.count)) as TFunction;
    const list = new Intl.ListFormat(locale);
    for (let total = 0; total <= 12; total++)
      for (let available = 0; available <= total; available++) {
        const names = Array.from({ length: available }, (_, i) => `N${i}`);
        for (const max of [1, 2, 4]) {
          const shown = names.slice(0, max);
          if (total > shown.length) shown.push(String(total - shown.length));
          expect(namesText(t, names, max, total)).toBe(list.format(shown));
        }
      }
  }
});

test("interleaved locale and precision choices agree with fresh Intl objects across cache eviction", () => {
  const forms = { zero: "zero", one: "one", two: "two", few: "few", many: "many", other: "other" };
  for (const locale of [...locales, ...Array.from({ length: 70 }, (_, i) => `en-x-${i}`), ...[...locales].reverse()]) {
    for (const n of [-1.25, 0, 0.3, 1, 9.99, 10, 21, 1000000]) {
      expect(formatDecimal(locale, n)).toBe(new Intl.NumberFormat(locale, { maximumFractionDigits: 4 }).format(n));
      expect(formatInt(locale, n)).toBe(new Intl.NumberFormat(locale).format(Math.round(n)));
      const small = n > 0 && n < 1;
      const percent = new Intl.NumberFormat(locale, {
        style: "percent",
        maximumFractionDigits: !small && n < 10 ? 1 : 0,
      });
      expect(formatPercent(locale, n)).toBe((small ? "<" : "") + percent.format(small ? 0.01 : n / 100));
      expect(ordinalForm(locale, n)).toBe(new Intl.PluralRules(locale, { type: "ordinal" }).select(n));
      expect(plural(locale, n, forms)).toBe(n === 0 ? "zero" : new Intl.PluralRules(locale).select(n));
    }
    for (const offset of [-1, 0, 1] as const) {
      expect(relativeDay(locale, offset)).toBe(
        new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(offset, "day"),
      );
      const fmt = new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "short" });
      expect(relativeTime(locale, +now + offset * 86400000, now)).toBe(fmt.format(offset, offset ? "day" : "second"));
    }
  }
});

function inZone(zone: string, check: () => void) {
  const previous = process.env.TZ;
  try {
    process.env.TZ = zone;
    check();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

for (const style of [
  { timeZone: undefined, hour: "2-digit", second: "2-digit", minute: "2-digit" },
  { timeStyle: "long" },
  { timeZoneName: "short", hour: "numeric" },
  { timeZone: "Pacific/Kiritimati", timeStyle: "full" },
  { timeStyle: "medium" },
] as const)
  test(`cached date options are snapshots and follow device zone changes: ${JSON.stringify(style)}`, () => {
    for (const locale of locales) {
      const options: Intl.DateTimeFormatOptions = { ...style };
      const cached = dateFormat(locale, options);
      options.timeZone = options.timeZone === undefined ? "UTC" : undefined;
      for (const zone of ["America/New_York", "Asia/Kathmandu", "America/Sao_Paulo"])
        inZone(zone, () => {
          const native = new Intl.DateTimeFormat(locale, {
            ...style,
            timeZone: ("timeZone" in style ? style.timeZone : undefined) ?? zone,
          });
          for (const d of [
            new Date("2026-03-08T06:59:59Z"),
            new Date("2026-03-08T07:00:00Z"),
            new Date("2026-11-01T06:30:00Z"),
          ]) {
            expect(cached.format(d)).toBe(native.format(d));
            expect(dateFormat(locale, { ...style }).formatToParts(d)).toEqual(native.formatToParts(d));
          }
        });
    }
  });

// 543fb411da. A receipt's day is a difference of calendar dates, even across a skipped date.
test("every sent line picks today, yesterday or a dated time by local calendar day", () => {
  const t = ((key: string, args: unknown) => JSON.stringify([key, args])) as TFunction;
  for (const zone of ["Pacific/Apia", "America/New_York", "UTC", "Asia/Kathmandu"])
    inZone(zone, () => {
      for (const [a, b] of [
        ["0099-12-31", "0100-01-01"],
        ["0000-02-28", "0000-03-01"],
        ["2011-12-29", "2011-12-31"],
        ["2026-03-08", "2026-03-09"],
        ["2026-11-01", "2026-11-01"],
      ] as const) {
        const iso = new Date(`${a}T00:15:00`).toISOString();
        const today = new Date(`${b}T23:45:00`);
        const days = (Date.parse(b) - Date.parse(a)) / 86400000;
        expect(daysBetween(iso, today)).toBe(days);
        expect(daysBetween(today.toISOString(), new Date(iso))).toBe(-days || 0);
        for (const locale of locales) {
          const time = formatTime(locale, iso);
          const expected =
            days < 2
              ? t(days ? "receipts.sentYesterday" : "receipts.sentToday", { time })
              : t("receipts.sentOn", { date: formatShortDate(locale, iso, a.slice(0, 4) !== b.slice(0, 4)), time });
          expect(sentAtLine(t, locale, iso, today)).toBe(expected);
        }
      }
    });
});

test("the month grid and wall clock keep the full year, including leap day in year zero", () => {
  inZone("UTC", () => {
    for (const y of ["0000", "0001", "0099", "0100", "1900", "2000", "2100", "9999"])
      for (const m of ["01", "02", "03", "12"]) {
        const focus = new Date(`${y}-${m}-01T15:22:13.567Z`);
        const grid = viewDays("month", focus);
        const start = Date.parse(`${y}-${m}-01`) - ((focus.getUTCDay() + 6) % 7) * 86400000;
        expect(grid.map(Number)).toEqual(Array.from({ length: 42 }, (_, i) => start + i * 86400000));
        expect(toYmd(focus)).toBe(`${y}-${m}-01`);
        for (const n of [-1, 0, 1, 28, 31]) {
          expect(+shiftDays(focus, n, 39)).toBe(+focus + n * 86400000 + 39 * 60000);
          expect(+atMinute(focus, n)).toBe(Date.parse(`${y}-${m}-01`) + n * 60000);
        }
      }
  });
});

test("schedule choices agree with the workspace clock across all device zones and locales sampled", () => {
  for (const zone of ["Pacific/Kiritimati", "America/New_York", "UTC"])
    inZone(zone, () => {
      for (const locale of locales) {
        const date = new Intl.DateTimeFormat(locale, { timeZone: "UTC", day: "numeric", month: "short" });
        for (const ymd of ["0000-02-29", "0099-12-31", "2026-03-08"])
          expect(weekDay(locale, ymd)).toBe(date.format(new Date(`${ymd}T12:00:00Z`)));
        const hours = new Intl.DateTimeFormat(locale, { timeZone: "UTC", hour: "numeric", minute: "2-digit" });
        const days = new Intl.DateTimeFormat(locale, { timeZone: "UTC", weekday: "long" });
        for (let h = -1; h <= 24; h++) expect(hourText(locale, h)).toBe(hours.format(Date.UTC(2026, 10, 1, h)));
        for (let d = -1; d <= 7; d++) expect(dayText(locale, d)).toBe(days.format(Date.UTC(2026, 10, 1 + d, 12)));
      }
    });
});
