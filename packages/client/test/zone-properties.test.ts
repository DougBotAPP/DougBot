import { expect, test } from "bun:test";
import { nextOccurrences, type RecurrenceRule, zonedInstant } from "@dougbot/ui/recurrence";
import { eventInstant } from "../src/lib/calendar-conflict";
import { portalAhead, portalSendIn } from "../src/lib/portal";
import { calendarClock, zoneDayStart, zoneInstant, zoneWall } from "../src/lib/zone-clock";

const hm = (minute: number) => [Math.floor(minute / 60), minute % 60].map((n) => String(n).padStart(2, "0")).join(":");

// Enumerate actual instants independently. A skipped minute has no entry and a fold has two in chronological order.
function clock(day: string, timeZone: string) {
  const fmt = new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short", timeStyle: "short", hourCycle: "h23" });
  const start = Date.parse(day);
  const minutes = new Map<string, Date[]>();
  for (let m = -15 * 60; m < 39 * 60; m++) {
    const at = new Date(start + m * 60_000);
    const local = fmt.format(at);
    if (!local.startsWith(day)) continue;
    const time = local.slice(-5);
    const times = minutes.get(time) ?? [];
    times.push(at);
    minutes.set(time, times);
  }
  return minutes;
}

// 53bb179cd9, 5a1b03dc3a
test("typed events require exact minutes, reminders advance over gaps and accept each repeated minute only once", () => {
  for (const [timezone, start] of [
    ["America/New_York", "2026-03-08"],
    ["America/New_York", "2026-11-01"],
    ["Australia/Lord_Howe", "2026-04-05"],
    ["Australia/Lord_Howe", "2026-10-04"],
    ["America/Sao_Paulo", "2018-11-04"],
    ["Asia/Kathmandu", "2026-06-01"],
    ["Pacific/Apia", "2011-12-30"],
  ] as const) {
    const valid = clock(start, timezone);
    const view = calendarClock(timezone, null);
    const day = new Date(`${start}T12:00:00`);
    const cursor = new Date(0);
    const boundary = view.dayStart(day);
    expect(+view.dayStart(day, 1) - +boundary).toBe([...valid.values()].flat().length * 60_000);
    boundary.setTime(0);
    expect(view.dayStart(day)).toEqual(valid.values().next().value?.[0] ?? new Date("2011-12-30T10:00Z"));
    const from = new Date(Date.parse(start) - 86400000);
    const times = Array.from({ length: 96 }, (_, i) => hm(i * 15));
    const rule: RecurrenceRule = {
      start,
      until: start,
      freq: "daily",
      times: [...times, ...times],
      interval: 1,
      timezone,
    };
    const expected = new Set<number>();
    const sorted = [...valid.keys()].sort();
    expect(zoneDayStart(start, timezone)).toEqual(valid.values().next().value?.[0] ?? null);
    for (const time of times) {
      const actual = valid.get(time) ?? [];
      expect(zoneInstant(start, time, timezone)).toEqual(actual[0] ?? null);
      expect(portalAhead(start, time, from, timezone)).toBe(actual.length > 0);
      expect(portalSendIn(start, time, timezone) === null).toBe(!actual.length);
      for (const at of actual) {
        cursor.setTime(+at);
        expect(view.time("en-GB", cursor)).toBe(time);
        expect(hm(view.minute(cursor))).toBe(time);
        expect(view.day(cursor).getDate()).toBe(day.getDate());
        expect(zoneWall(at, timezone)).toEqual({ day: start, time });
        expect(eventInstant(start, time, timezone, at)).toEqual(at);
      }
      const forward = valid.get(sorted.find((t) => t >= time) ?? "")?.[0];
      if (forward) expected.add(+forward);
      const once = zonedInstant(start, time, timezone);
      expect(once).toEqual(forward ?? new Date("2011-12-30T10:00Z"));
      expect(nextOccurrences({ ...rule, freq: "once", times: [time] }, from)).toEqual([once]);
    }
    const runs = [...expected].map((n) => new Date(n));
    expect(nextOccurrences(rule, from, 200)).toEqual(runs);
    for (const count of [1, 10, 90, 100])
      expect(nextOccurrences({ ...rule, count }, runs[3] ?? from, 100)).toEqual(runs.slice(3, count));
  }
});

test("nonexistent calendar dates, malformed clock values and unknown zones cannot silently change an appointment", () => {
  for (const zone of ["UTC", "Asia/Tokyo", "America/New_York"]) {
    for (const day of ["2026-02-29", "2026-04-31", "2026-12-00", "2026-13-01", "2026-1-01"])
      expect(zoneInstant(day, "23:30", zone)).toBeNull();
    for (const time of ["24:00", "23:60", "00:99", "2:03"]) expect(zoneInstant("2026-10-10", time, zone)).toBeNull();
  }
  for (const zone of ["Unknown/Zone", "2026-03-08T02:30Z", "2026-03-08T02:30[Asia/Kathmandu]"])
    expect(zoneInstant("2026-10-10", "10:00", zone)).toBeNull();
  expect(zonedInstant("2026-10-10", "10:00", "Unknown/Zone")).toEqual(new Date("2026-10-10T10:00Z"));
});

test("seeking to a local day preserves the series phase, inclusive lower bound and finite count", () => {
  for (const timezone of ["UTC", "Pacific/Kiritimati", "America/Los_Angeles", "Asia/Kathmandu"]) {
    for (const freq of ["once", "daily", "hourly", "weekly", "monthly", "yearly"] as const) {
      const rule = { timezone, start: "2025-01-31", interval: 2, times: ["00:15", "23:45"], freq };
      const from = new Date("2025-01-30T00:00Z");
      const series = nextOccurrences(rule, from, 40);
      for (const at of series.slice(0, 12))
        for (const delta of [-1, 0, 1]) {
          const point = new Date(+at + delta);
          for (const count of [undefined, 5, 15]) {
            const want = series
              .slice(0, count)
              .filter((d) => d >= point)
              .slice(0, 3);
            expect(nextOccurrences({ ...rule, count }, point)).toEqual(want);
          }
        }
    }
    const old = { timezone, start: "1980-01-01", interval: 1, times: ["09:00"], freq: "daily" } as const;
    const at = zonedInstant("2026-10-25", "09:00", timezone);
    expect(nextOccurrences({ ...old, times: [...old.times] }, at, 1)).toEqual([at]);
  }
});

test("an instant belongs to its displayed day even when historical offsets include seconds", () => {
  for (const timeZone of ["America/Havana", "Asia/Kathmandu", "Europe/Paris", "Africa/Monrovia"]) {
    const view = calendarClock(timeZone, null);
    const fmt = new Intl.DateTimeFormat("sv-SE", {
      timeZone,
      dateStyle: "short",
      timeStyle: "medium",
      hourCycle: "h23",
    });
    for (const year of [1900, 1910, 1925, 1969, 1972, 2026]) {
      const day = new Date(year, 5, 1, 12);
      const start = view.dayStart(day);
      const label = `${year}-06-01`;
      expect(fmt.format(start)).toBe(`${label} 00:00:00`);
      expect(zoneInstant(label, "00:00", timeZone)).toEqual(start);
      for (const delta of [-1, 0, 1, 23999, 59999, 60000, 86399999, 86400000]) {
        const at = new Date(+start + delta);
        const shown = view.day(at);
        expect(view.dayStart(shown) <= at && at < view.dayStart(shown, 1)).toBe(true);
        expect(view.second(at)).toBe(Number(fmt.format(at).slice(-2)));
        const legacy = Object.defineProperty(new Date(+at), "toTemporalInstant", { value: undefined });
        expect(view.second(legacy)).toBe(view.second(at));
        expect(view.minute(legacy)).toBe(view.minute(at));
      }
    }
  }
});
