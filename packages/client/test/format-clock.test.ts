import { expect, test } from "bun:test";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import { formatClock, formatFullDate, formatTime, nextLabel, untilTime } from "../src/lib/format";

const AT = "2026-11-14T23:43:00Z";

test("a gutter's clock drops only the day period: digits and their separator, never a space to wrap at", () => {
  for (const locale of [...LOCALE_CODES, "en-US", "ko", "ar", "hi", "es-MX"]) {
    const clock = formatClock(locale, AT);
    // Hours and minutes as the whole time writes them, in its digits.
    expect(formatTime(locale, AT)).toContain(clock);
    expect(clock).toMatch(/^\p{Nd}{1,2}[^\s\p{Nd}]\p{Nd}{2}$/u);
  }
  expect(formatTime("en-US", AT)).toMatch(/[AP]M$/);
  expect(formatClock("pt-BR", AT)).toBe(formatTime("pt-BR", AT));
});

test("a deadline up to a day away says tomorrow's word when it ends then, and only its hour today", () => {
  const now = new Date(2026, 10, 14, 21, 10);
  const today = new Date(2026, 10, 14, 23, 5).toISOString();
  const tomorrow = new Date(2026, 10, 15, 21, 5).toISOString();
  expect(untilTime("pt-BR", today, now)).toBe("23:05");
  expect(untilTime("pt-BR", tomorrow, now)).toBe("amanhã, 21:05");
  expect(untilTime("en-GB", tomorrow, now)).toBe("tomorrow, 21:05");
  // Past midnight counts as tomorrow however close it is.
  expect(untilTime("pt-BR", new Date(2026, 10, 15, 0, 5).toISOString(), now)).toBe("amanhã, 00:05");
});

test("a time made after the device changes time zone is in the new zone", () => {
  const was = process.env.TZ;
  try {
    process.env.TZ = "UTC";
    expect(formatTime("en-GB", AT)).toBe("23:43");
    process.env.TZ = "Asia/Tokyo";
    expect(formatTime("en-GB", AT)).toBe("08:43");
  } finally {
    // Assigning `undefined` leaves the text "undefined" and the process on Tokyo's clock for every file after this one:
    // an unset zone is deleted, which puts the machine's back.
    if (was === undefined) delete process.env.TZ;
    else process.env.TZ = was;
  }
});

test("dad2029d52: cached clocks agree with the device even if two zones share only part of the year", () => {
  const was = process.env.TZ;
  // Actual repository timestamps on either side of the change to standard time.
  const dates = ["2026-12-19T20:45:26+00:00", "2026-10-24T01:53:21-03:00", "2026-10-24T20:58:16-03:00"];
  try {
    for (const zone of ["America/New_York", "America/Lima", "Europe/London", "UTC", "Asia/Kathmandu"]) {
      process.env.TZ = zone;
      for (const locale of LOCALE_CODES) {
        const show = new Intl.DateTimeFormat(locale, { timeZone: zone, dateStyle: "full", timeStyle: "short" });
        for (const iso of dates) {
          expect(formatFullDate(locale, iso)).toBe(show.format(new Date(iso)));
          expect(nextLabel(locale, iso)).toBe(nextLabel(locale, iso, zone));
        }
      }
    }
  } finally {
    if (was === undefined) delete process.env.TZ;
    else process.env.TZ = was;
  }
});
