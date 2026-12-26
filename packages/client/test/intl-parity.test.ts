import { describe, expect, test } from "bun:test";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import type { TFunction } from "i18next";
import { hourWords, pricesInReais, renewsWhen } from "../src/lib/ai-panel";
import { clockHour } from "../src/lib/format";
import { clearsText } from "../src/lib/presence";
import { nearDay } from "../src/lib/routine-alerts";
import { dayText, hourText, weekDay } from "../src/lib/team-week";
import { formatUsageUsd } from "../src/lib/usage";
import { zoneInstant, zoneWall } from "../src/lib/zone-clock";

const t = ((key: string, values?: Record<string, string>) =>
  values ? `${key}:${values.time ?? values.when ?? ""}` : key) as unknown as TFunction;

describe("cached Intl formatters maintain exact string parity across locales", () => {
  const now = new Date(2026, 10, 17, 12, 0);
  const sameDay = new Date(2026, 10, 17, 15, 30);
  const sameDayWhole = new Date(2026, 10, 17, 15, 0);
  const inThreeDays = new Date(2026, 10, 20, 15, 30);
  const inTwoWeeks = new Date(2026, 11, 5, 15, 30);

  test("clearsText, formatUsageUsd, team-week, ai-panel, and nearDay match uncached Intl output", () => {
    for (const locale of LOCALE_CODES) {
      // usage.ts
      for (const value of [0, 0.00001, 0.0026, 0.01, 0.04, 12.345]) {
        const digits = value >= 0.01 ? 2 : 4;
        const shown = value > 0 && value < 0.00005 ? 0.0001 : value;
        const expected = new Intl.NumberFormat(locale, {
          style: "currency",
          currency: "USD",
          minimumFractionDigits: digits,
          maximumFractionDigits: digits,
        }).format(shown);
        expect(formatUsageUsd(locale, value)).toBe(expected);
      }

      // presence.ts clearsText (same day, < 7 days, >= 7 days)
      expect(clearsText(t, locale, sameDay.toISOString(), now)).toBe(
        `presence.clearsAt:${sameDay.toLocaleTimeString(locale, { hour: clockHour(locale), minute: "2-digit" })}`,
      );
      expect(clearsText(t, locale, inThreeDays.toISOString(), now)).toBe(
        `presence.clearsOn:${inThreeDays.toLocaleDateString(locale, { weekday: "long" })}`,
      );
      expect(clearsText(t, locale, inTwoWeeks.toISOString(), now)).toBe(
        `presence.clearsOn:${inTwoWeeks.toLocaleDateString(locale, { day: "numeric", month: "short" })}`,
      );

      // team-week.ts
      expect(weekDay(locale, "2026-11-06")).toBe(
        new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", timeZone: "UTC" }).format(
          new Date(Date.UTC(2026, 10, 6, 12)),
        ),
      );
      expect(hourText(locale, 17)).toBe(
        new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", timeZone: "UTC" }).format(
          new Date(Date.UTC(2026, 10, 1, 17)),
        ),
      );
      expect(dayText(locale, 5)).toBe(
        new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }).format(
          new Date(Date.UTC(2026, 10, 6, 12)),
        ),
      );

      // ai-panel.ts
      if (!locale.startsWith("pt")) {
        expect(hourWords(locale, sameDayWhole.toISOString())).toBe(
          new Intl.DateTimeFormat(locale, { hour: "numeric" }).format(sameDayWhole),
        );
        expect(hourWords(locale, sameDay.toISOString())).toBe(
          new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(sameDay),
        );
      }
      expect(renewsWhen(locale, { resetsAt: inThreeDays.toISOString() }, now)?.day).toBe(
        new Intl.DateTimeFormat(locale, { weekday: "short" }).format(inThreeDays).replace(/\.$/, ""),
      );
      const expectedBrl = (usd: number) => {
        const digits = usd * 5.4 < 10 ? 2 : 0;
        return new Intl.NumberFormat(locale, {
          style: "currency",
          currency: "BRL",
          minimumFractionDigits: digits,
          maximumFractionDigits: digits,
        })
          .format(usd * 5.4)
          .replace(/\u00a0/g, " ");
      };
      expect(pricesInReais({ input: 0.1, output: 10 }, locale)).toEqual({
        input: expectedBrl(0.1),
        output: expectedBrl(10),
      });

      // routine-alerts.ts nearDay
      expect(nearDay(t, locale, "2026-12-20", "2026-12-16")).toBe(
        new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric" }).format(new Date(2026, 11, 20)),
      );
    }
  });

  test("zone-clock handles DST, extremes, invalid zones, and cache eviction past 64 zones", () => {
    const sample = new Date("2026-03-08T07:30:00Z");
    expect(zoneWall(sample, "America/New_York")).toEqual({ day: "2026-03-08", time: "03:30" });
    expect(zoneWall(sample, "Pacific/Kiritimati")).toEqual({ day: "2026-03-08", time: "21:30" });
    expect(zoneWall(sample, "Pacific/Niue")).toEqual({ day: "2026-03-07", time: "20:30" });
    expect(zoneWall(sample, "Not/AZone")).toBeNull();
    expect(zoneInstant("2026-03-08", "03:30", "America/New_York")?.toISOString()).toBe("2026-03-08T07:30:00.000Z");
    expect(zoneInstant("2026-03-08", "03:30", "Not/AZone")).toBeNull();

    // Eviction past 64 cached entries stays accurate
    for (let i = 0; i < 70; i++) expect(zoneWall(sample, `Invalid/Zone_${i}`)).toBeNull();
    expect(zoneWall(sample, "America/New_York")).toEqual({ day: "2026-03-08", time: "03:30" });
  });
});
