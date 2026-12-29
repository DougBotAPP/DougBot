import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { nowLine, routineTimeLine } from "../src/context";
import { renderEmail } from "../src/email";
import { dayAndTime } from "../src/format";
import {
  cachedDateTimeFormat,
  cachedListFormat,
  clearIntlCaches,
  intlCacheSizes,
  isValidTimeZone,
  MAX_DATE_TIME_FORMAT_CACHE,
  MAX_LIST_FORMAT_CACHE,
  MAX_VALID_TIME_ZONE_CACHE,
} from "../src/intl-cache";
import { datesMove } from "../src/routine-script";
import { normalizeRule } from "../src/rrule";
import { sectorDay } from "../src/sector-cards/sectors";

beforeEach(() => {
  clearIntlCaches();
});

afterEach(() => {
  clearIntlCaches();
});

describe("intl-cache formatting parity", () => {
  test("cachedDateTimeFormat matches new Intl.DateTimeFormat byte-for-byte across locales, zones and options", () => {
    const dates = [
      new Date("2026-01-15T00:05:00Z"),
      new Date("2026-03-08T07:30:00Z"), // US DST transition
      new Date("2026-11-17T14:30:00Z"),
      new Date("2024-02-29T23:59:59Z"), // leap day
    ];
    const locales: Intl.LocalesArgument[] = [
      undefined,
      "en",
      "en-US",
      "en-GB",
      "en-CA",
      "pt-BR",
      "es",
      ["pt-BR", "en-US"],
      new Intl.Locale("pt-BR"),
    ];
    const zones = ["UTC", "Etc/UTC", "America/Sao_Paulo", "America/New_York", "Europe/Lisbon", "Asia/Tokyo", "+03:00"];
    const optionSets: Intl.DateTimeFormatOptions[] = [
      { weekday: "short", year: "numeric", month: "short", day: "numeric" },
      { weekday: "short", month: "short", day: "numeric" },
      { hour: "2-digit", minute: "2-digit", hourCycle: "h23" },
      { dateStyle: "long" },
      { hour: "numeric", minute: "2-digit", timeZoneName: "short" },
      { year: "numeric", month: "2-digit", day: "2-digit" },
      { weekday: "short" },
      { timeZoneName: "longOffset" },
      { hour: "2-digit", hourCycle: "h23" },
      { hour: "numeric", hour12: true },
      { hour: "numeric", hour12: false },
      // Uncommon options exercise the generic sorted-key fallback path.
      { era: "short", year: "numeric", calendar: "gregory", numberingSystem: "latn" },
    ];

    for (const locale of locales) {
      for (const timeZone of zones) {
        for (const base of optionSets) {
          const opts: Intl.DateTimeFormatOptions = { timeZone, ...base };
          const cached = cachedDateTimeFormat(locale, opts);
          const fresh = new Intl.DateTimeFormat(locale, opts);
          for (const d of dates) {
            expect(cached.format(d)).toBe(fresh.format(d));
            expect(cached.formatToParts(d)).toEqual(fresh.formatToParts(d));
          }
        }
      }
    }
  });

  test("cachedListFormat matches new Intl.ListFormat byte-for-byte across locales and options", () => {
    const samples = [[], ["Ana"], ["Ana", "Bia"], ["Ana", "Bia", "Caio", "Dani"]];
    const locales: Intl.LocalesArgument[] = [undefined, "en", "pt-BR", "es", ["pt-BR", "en"]];
    const optionSets: (Intl.ListFormatOptions | undefined)[] = [
      undefined,
      { type: "conjunction" },
      { type: "disjunction", style: "short" },
      { type: "unit", style: "narrow" },
    ];

    for (const locale of locales) {
      for (const opts of optionSets) {
        const cached = cachedListFormat(locale, opts);
        const fresh = new Intl.ListFormat(locale, opts);
        for (const list of samples) {
          expect(cached.format(list)).toBe(fresh.format(list));
          expect(cached.formatToParts(list)).toEqual(fresh.formatToParts(list));
        }
      }
    }
  });
});

describe("intl-cache reuse, canonical keys and non-pollution", () => {
  test("canonical keys reuse the same instance regardless of option property order or undefined values", () => {
    const a = cachedDateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });
    const b = cachedDateTimeFormat("en-US", { day: "numeric", month: "short", timeZone: "UTC", weekday: "short" });
    const c = cachedDateTimeFormat("en-US", {
      timeZone: "UTC",
      weekday: "short",
      month: "short",
      day: "numeric",
      year: undefined,
    });
    expect(a).toBe(b);
    expect(a).toBe(c);
    expect(intlCacheSizes().dateTimeFormats).toBe(1);

    // Generic fallback path (uncommon options) is also order-independent.
    const g1 = cachedDateTimeFormat("en-US", { timeZone: "UTC", calendar: "gregory", era: "short" });
    const g2 = cachedDateTimeFormat("en-US", { era: "short", timeZone: "UTC", calendar: "gregory" });
    expect(g1).toBe(g2);
    expect(intlCacheSizes().dateTimeFormats).toBe(2);

    const l1 = cachedListFormat("pt-BR", { type: "conjunction", style: "long" });
    const l2 = cachedListFormat("pt-BR", { style: "long", type: "conjunction" });
    expect(l1).toBe(l2);
    expect(intlCacheSizes().listFormats).toBe(1);
  });

  test("undefined locale does not collide with empty-string locale", () => {
    const defaultFmt = cachedDateTimeFormat(undefined, { timeZone: "UTC" });
    expect(defaultFmt).toBe(cachedDateTimeFormat(undefined, { timeZone: "UTC" }));
    expect(() => cachedDateTimeFormat("", { timeZone: "UTC" })).toThrow(RangeError);
    expect(intlCacheSizes().dateTimeFormats).toBe(1);
  });

  test("invalid time zones and locales throw RangeError without polluting caches", () => {
    const validFmt = cachedDateTimeFormat("en-US", { timeZone: "UTC", hour: "2-digit", minute: "2-digit" });
    const validList = cachedListFormat("pt-BR", { type: "conjunction" });
    expect(isValidTimeZone("UTC")).toBe(true);
    expect(isValidTimeZone("America/Sao_Paulo")).toBe(true);

    const before = intlCacheSizes();
    for (let i = 0; i < 300; i++) {
      const badZone = `Not_A_Zone/City_${i}`;
      expect(() => cachedDateTimeFormat("en-US", { timeZone: badZone })).toThrow(RangeError);
      expect(isValidTimeZone(badZone)).toBe(false);
    }
    expect(isValidTimeZone("")).toBe(false);
    expect(() => cachedDateTimeFormat("", { timeZone: "UTC" })).toThrow(RangeError);
    expect(() => cachedDateTimeFormat("en-US", { weekday: "bogus" as never })).toThrow(RangeError);
    expect(() => cachedListFormat("", { type: "conjunction" })).toThrow(RangeError);
    expect(() => cachedListFormat("en-US", { type: "bogus" as never })).toThrow(RangeError);

    expect(intlCacheSizes()).toEqual(before);
    expect(cachedDateTimeFormat("en-US", { timeZone: "UTC", hour: "2-digit", minute: "2-digit" })).toBe(validFmt);
    expect(cachedListFormat("pt-BR", { type: "conjunction" })).toBe(validList);
  });
});

describe("intl-cache bounded LRU eviction", () => {
  test("DateTimeFormat cache caps at MAX_DATE_TIME_FORMAT_CACHE and preserves recently used entries", () => {
    const zones = Intl.supportedValuesOf("timeZone");
    expect(zones.length).toBeGreaterThan(MAX_DATE_TIME_FORMAT_CACHE + 10);

    const first = cachedDateTimeFormat("en-US", { timeZone: zones[0] });
    const second = cachedDateTimeFormat("en-US", { timeZone: zones[1] });
    for (let i = 2; i < MAX_DATE_TIME_FORMAT_CACHE; i++) {
      cachedDateTimeFormat("en-US", { timeZone: zones[i] });
    }
    expect(intlCacheSizes().dateTimeFormats).toBe(MAX_DATE_TIME_FORMAT_CACHE);

    // Access zones[0] while cache is full so LRU promotes it ahead of zones[1].
    expect(cachedDateTimeFormat("en-US", { timeZone: zones[0] })).toBe(first);

    // Inserting one more evicts zones[1], keeping zones[0] and the size cap.
    cachedDateTimeFormat("en-US", { timeZone: zones[MAX_DATE_TIME_FORMAT_CACHE] });
    expect(intlCacheSizes().dateTimeFormats).toBe(MAX_DATE_TIME_FORMAT_CACHE);
    expect(cachedDateTimeFormat("en-US", { timeZone: zones[0] })).toBe(first);
    expect(cachedDateTimeFormat("en-US", { timeZone: zones[1] })).not.toBe(second);
  });

  test("ListFormat cache caps at MAX_LIST_FORMAT_CACHE and preserves recently used entries", () => {
    const tags = Array.from({ length: MAX_LIST_FORMAT_CACHE + 5 }, (_, i) => `en-x-t${i}`);
    const first = cachedListFormat(tags[0], { type: "conjunction" });
    const second = cachedListFormat(tags[1], { type: "conjunction" });
    for (let i = 2; i < MAX_LIST_FORMAT_CACHE; i++) {
      cachedListFormat(tags[i], { type: "conjunction" });
    }
    expect(intlCacheSizes().listFormats).toBe(MAX_LIST_FORMAT_CACHE);

    expect(cachedListFormat(tags[0], { type: "conjunction" })).toBe(first);
    cachedListFormat(tags[MAX_LIST_FORMAT_CACHE], { type: "conjunction" });
    expect(intlCacheSizes().listFormats).toBe(MAX_LIST_FORMAT_CACHE);
    expect(cachedListFormat(tags[0], { type: "conjunction" })).toBe(first);
    expect(cachedListFormat(tags[1], { type: "conjunction" })).not.toBe(second);
  });

  test("validTimeZones set stays bounded at MAX_VALID_TIME_ZONE_CACHE", () => {
    const zones = Intl.supportedValuesOf("timeZone");
    for (const tz of zones.slice(0, MAX_VALID_TIME_ZONE_CACHE + 40)) {
      expect(isValidTimeZone(tz)).toBe(true);
    }
    expect(intlCacheSizes().validTimeZones).toBe(MAX_VALID_TIME_ZONE_CACHE);
  });
});

describe("engine callers preserve fallback and formatting semantics", () => {
  test("nowLine, routineTimeLine, datesMove, dayAndTime, normalizeRule, sectorDay and renderEmail", () => {
    const wed = new Date("2026-11-18T14:30:00Z");
    const tue = new Date("2026-11-17T14:30:00Z");
    const mon = new Date("2026-11-16T14:30:00Z");
    const sun = new Date("2026-11-15T14:30:00Z");

    expect(nowLine("America/Sao_Paulo", "Ana", mon, tue)).toContain("(America/Sao_Paulo)");
    expect(nowLine("Invalid/Zone", "Ana", null, tue)).toBe(nowLine("UTC", "Ana", null, tue));

    const rtl = routineTimeLine({ trigger: "schedule", dueAt: "2026-11-17T14:00:00Z" }, "America/Sao_Paulo", mon, tue);
    expect(rtl).toContain("(America/Sao_Paulo)");
    expect(rtl).toContain("30 min late");

    // Three consecutive weekdays in the same zone move; mixing weekday + weekend does not.
    expect(datesMove(wed, tue, mon, "America/Sao_Paulo")).toBe(true);
    expect(datesMove(tue, mon, sun, "America/Sao_Paulo")).toBe(false);
    expect(datesMove(wed, tue, mon, "Invalid/Zone")).toBe(false);

    const dt = dayAndTime(tue, "America/Sao_Paulo", "pt-BR");
    expect(dt.day).toBe(
      new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "long" }).format(tue),
    );
    expect(dt.time).toBe(
      new Intl.DateTimeFormat("pt-BR", {
        timeZone: "America/Sao_Paulo",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      }).format(tue),
    );

    expect(normalizeRule({ freq: "daily", time: "09:00", timezone: "America/Sao_Paulo" }, tue).timezone).toBe(
      "America/Sao_Paulo",
    );
    expect(() => normalizeRule({ freq: "daily", time: "09:00", timezone: "Invalid/Zone" }, tue)).toThrow(
      "Unknown time zone",
    );

    expect(sectorDay(tue, "America/Sao_Paulo")).toBe("2026-11-17");
    expect(sectorDay(tue, "Invalid/Zone")).toBe("2026-11-17");

    const invite = renderEmail({
      kind: "invitation",
      locale: "pt-BR",
      orgName: "Acme",
      inviterName: "Ana",
      role: "member",
      roles: ["Editor", "Revisor"],
      channels: ["geral", "ops"],
      url: "https://app.example.com/invite/1",
    });
    expect(invite.text).toContain("Editor e Revisor");
    expect(invite.text).toContain("#geral e #ops");
  });
});
