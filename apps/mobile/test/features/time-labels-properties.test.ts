import { expect, test } from "bun:test";
import { clockHour } from "@dougbot/client/lib/format";
import { shortCache, whenFormatsOf } from "../../src/features/shared/time-labels";

test("da536dd903: the same cached label follows travel, local midnight and both daylight-saving transitions", () => {
  const was = process.env.TZ;
  try {
    for (const locale of ["en-US", "pt-BR", "tr"]) {
      const label = shortCache(whenFormatsOf(locale), "yesterday");
      expect(label("")).toBe("");
      for (const zone of [
        "America/Sao_Paulo",
        "UTC",
        "America/New_York",
        "Asia/Kathmandu",
        "Europe/Berlin",
        "Australia/Lord_Howe",
        "UTC",
      ]) {
        process.env.TZ = zone;
        const time = new Intl.DateTimeFormat(locale, { timeZone: zone, hour: clockHour(locale), minute: "2-digit" });
        const week = new Intl.DateTimeFormat(locale, { timeZone: zone, weekday: "short" });
        const date = new Intl.DateTimeFormat(locale, { timeZone: zone, day: "numeric", month: "short" });
        for (const at of [
          "2026-01-01T19:00Z",
          "2026-03-08T06:59Z",
          "2026-03-08T07:01Z",
          "2026-11-01T05:30Z",
          "2026-11-01T06:30Z",
        ]) {
          const d = new Date(at);
          for (const diff of [0, 1, 2, 6, 7, 9, 1, 0]) {
            const now = new Date(d.getFullYear(), d.getMonth(), d.getDate() + diff, 0, 1);
            const expected =
              diff === 0
                ? time.format(d)
                : diff === 1
                  ? "yesterday"
                  : (diff < 7 ? week : date).format(d).replace(".", "");
            expect(label(at, now)).toBe(expected);
            expect(label(at, now)).toBe(expected);
          }
        }
      }
    }
  } finally {
    if (was === undefined) delete process.env.TZ;
    else process.env.TZ = was;
  }
});
