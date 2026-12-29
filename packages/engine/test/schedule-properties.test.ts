import { expect, test } from "bun:test";
import { WEEKDAYS, weekdayOfYmd, zonedInstant } from "@dougbot/ui/recurrence";
import { forAll, int, pick, record } from "@dougbot/ui/testing/property";
import { eventTimes } from "../src/calendar";
import { nextCronTime, zonedTime, zonedTimeForward } from "../src/cron";
import { checkFrequency, routineSlots } from "../src/routines";
import {
  cronToRule,
  endRuleBefore,
  localDate,
  nextOccurrence,
  normalizeRule,
  ruleOccurrences,
  ruleTimes,
  ruleToCron,
} from "../src/rrule";
import { readSchedule } from "../src/schedule";
import { localDateTimeOf, recurrenceFromFields } from "../src/schedule-reader";
import { nextRepeatDay, sameTimeOn } from "../src/task-repeat";

const utc = "UTC";
const from = new Date("2026-01-01T22:42:00Z");
const local = (d: Date) => d.toISOString().slice(0, 10);

test("7d7e4efdd4: converting a five-field expression never changes its next firing", async () => {
  const wrong: string[] = [];
  for (const timezone of [utc, "America/Sao_Paulo", "Asia/Kathmandu"]) {
    for (const phrase of [
      ...Array.from({ length: 25 }, (_, i) => `0 */${i + 1} * * *`),
      ...["1", "7", "1-5", "0,6"].flatMap((dow) => ["1", "2", "1,3"].map((month) => `0 9 15 ${month} ${dow}`)),
      "0 9 30 2 1",
      "0 9 15 * 1",
      "0 9 * * 1,3",
      "20 6,12,18 * * *",
      "0 9 1,15 1,3 *",
    ]) {
      const reading = await readSchedule(null, { orgId: "schedule", phrase, timezone, now: from });
      const want = nextCronTime(phrase, timezone, from);
      if (!reading.ok || reading.type === "once" || reading.next.getTime() !== want?.getTime())
        wrong.push(`${timezone} ${phrase}`);
    }
  }
  expect(wrong).toEqual([]);
});

test("cron restarts its hourly step each midnight, while a rule keeps its phase across days", () => {
  for (let n = 1; n <= 24; n++) {
    for (const h of [0, 1, 7, 23]) {
      const rule = normalizeRule({
        freq: "hourly",
        interval: n,
        times: [`${String(h).padStart(2, "0")}:15`],
        timezone: utc,
        start: local(from),
      });
      const cron = ruleToCron(rule);
      if (cron !== null) {
        const after = new Date("2026-01-02T00:00Z");
        expect(nextCronTime(cron, utc, after)).toEqual(nextOccurrence(rule, after));
      }
    }
  }
  expect(cronToRule("0 */5 * * *", utc)).toBeNull();
  for (const freq of ["daily", "hourly"] as const) {
    const rule = normalizeRule({ freq, byMonthDay: [1, 15], byWeekday: ["MO"], timezone: utc });
    expect(ruleToCron(rule)).toBeNull();
  }
});

test("71a8c5b377, b5af2c3ca1: structured ordinals select the stated weekday from either end of each month", () => {
  for (const [w, code] of ["SU", "MO", "TU", "WE", "TH", "FR", "SA"].entries()) {
    for (const pos of [-5, -4, -3, -2, -1, 1, 2, 3, 4, 5]) {
      const r = recurrenceFromFields(
        { kind: "recurring", freq: "monthly", weekdays: [code], weekday_position: pos },
        utc,
      );
      if (r?.type !== "rule") throw Error("monthly rule missing");
      const rule = normalizeRule({ ...r.rule, start: "2024-01-01" });
      const expected: string[] = [];
      for (let month = 0; month < 36; month++) {
        const days = [];
        for (let d = 1; d <= 31; d++) {
          const date = new Date(Date.UTC(2024, month, d));
          if (date.getUTCMonth() === month % 12 && date.getUTCDay() === w) days.push(local(date));
        }
        const nth = days.at(pos > 0 ? pos - 1 : pos);
        if (nth) expected.push(nth);
      }
      expect(ruleOccurrences(rule, new Date("2024-01-01Z"), new Date("2027-01-01Z")).map(local)).toEqual(expected);
    }
  }
});

test("5a1b03dc3a: a gap advances to the first real minute of that day, even for jumps longer than two hours", () => {
  for (const [zone, y, m, d, h, mi, length] of [
    ["America/New_York", 2026, 3, 8, 2, 0, 60],
    ["Australia/Lord_Howe", 2026, 10, 4, 2, 0, 30],
    ["Antarctica/Casey", 2018, 10, 7, 4, 0, 180],
    ["America/Sao_Paulo", 2018, 11, 4, 0, 0, 60],
  ] as const) {
    const end = h * 60 + mi + length;
    const expected = zonedTime(y, m, d, Math.floor(end / 60), end % 60, zone);
    expect(expected).not.toBeNull();
    for (let i = 0; i < length; i += 7) {
      const t = h * 60 + mi + i;
      expect(zonedTime(y, m, d, Math.floor(t / 60), t % 60, zone)).toBeNull();
      expect(zonedTimeForward(y, m, d, Math.floor(t / 60), t % 60, zone)).toEqual(expected);
    }
  }
  for (const hour of [0, 12, 23]) expect(zonedTimeForward(2011, 12, 30, hour, 0, "Pacific/Apia")).toBeNull();
});

test("5a1b03dc3a: the minimum interval holds past slot 300, including the first day of daylight saving", () => {
  const timezone = "America/New_York";
  const target = { type: "channel" as const, channelId: "daily" };
  const now = new Date("2026-01-01T18:00Z");
  for (const minute of [0, 5, 10, 15, 20]) {
    const mm = String(minute).padStart(2, "0");
    const rule = normalizeRule({ freq: "hourly", times: [`00:${mm}`], start: local(now), timezone });
    for (const schedule of [
      { cron: `${minute} * * * *`, rule: null },
      { cron: null, rule: { ...rule } },
    ]) {
      const run = { ...schedule, triggerType: "schedule", timezone };
      const check = () => checkFrequency(run, target, now);
      if (minute > 0 && minute < 15) expect(check).toThrow(expect.objectContaining({ code: "routine.too_frequent" }));
      else expect(check).not.toThrow();
    }
  }
});

test("slots in adjacent windows compose, with no duplicates across gaps or repeated hours", () => {
  const timezone = "America/New_York";
  for (const day of ["2026-03-08", "2026-11-01"]) {
    const start = new Date(`${day}T04:00Z`),
      end = new Date(`${day}T10:00Z`);
    for (const cron of ["0 * * * *", "10 * * * *", "*/15 * * * *", "0,30 1,2,3 * * *"]) {
      const data = { rule: null, cron, timezone };
      const all = routineSlots(data, start, end);
      expect(all.length).toBeGreaterThan(0);
      expect(all.every((d, i) => d >= start && d < end && (!i || Number(d) > Number(all[i - 1])))).toBe(true);
      for (const mid of [new Date(`${day}T06:10Z`), new Date(`${day}T07:00Z`), new Date(`${day}T07:00:00.001Z`)]) {
        expect([...routineSlots(data, start, mid), ...routineSlots(data, mid, end)]).toEqual(all);
      }
      for (const n of [0, 1, 3, 100]) expect(routineSlots(data, start, end, n)).toEqual(all.slice(0, n));
    }
  }
});

test("the number of visible occurrences respects the limit and the series count in any window", () => {
  for (const count of [1, 3, 9, null]) {
    const rule = normalizeRule({ freq: "daily", start: "2026-01-01", timezone: utc, times: ["07:00", "18:00"], count });
    const to = new Date("2026-01-12Z");
    const all = ruleOccurrences(rule, from, to);
    expect(all.length).toBe(count === null ? 20 : Math.max(0, count - 2));
    for (const n of [0, 1, 3, 8]) expect(ruleOccurrences(rule, from, to, n)).toEqual(all.slice(0, n));
  }
});

test("c3612be9fe: malformed schedules cannot silently turn into valid days in the rule editor", () => {
  for (const phrase of [
    "0 9 * * 8",
    "0 9 * * 6-1",
    "60 9 * * *",
    "0 24 * * 1",
    "0 0 0 * *",
    "0 9 10 13 *",
    "0 9 * * 1-9",
    "0 */0 * * *",
    "0 9 * * *-3",
  ]) {
    expect(cronToRule(phrase, utc)).toBeNull();
    expect(() => nextCronTime(phrase, utc, from)).toThrow();
  }
  for (const days of ["7", "0,7", "6-7", "0,6,7", "1-7"]) {
    const cron = `20 15 * * ${days}`;
    const rule = cronToRule(cron, utc);
    if (!rule) throw Error(cron);
    expect(nextOccurrence(normalizeRule(rule, from), from)).toEqual(nextCronTime(cron, utc, from));
  }
});

test("a leap-day cron has a next slot across a non-leap century", () => {
  for (const year of [2096, 2196, 2296, 2396]) {
    const after = new Date(Date.UTC(year, 1, 29, 12));
    const expected = new Date(Date.UTC(year + (year === 2396 ? 4 : 8), 1, 29, 12));
    expect(nextCronTime("0 12 29 2 *", utc, after)).toEqual(expected);
  }
});

test("1e82f9557e: the frequency verdict matches every real slot over 400 days including clock jumps", () => {
  for (const [timezone, year] of [
    ["UTC", 2024],
    ["America/New_York", 2026],
    ["Australia/Lord_Howe", 2026],
    ["Pacific/Apia", 2011],
    ["Antarctica/Casey", 2018],
    ["Asia/Kathmandu", 1985],
  ] as const) {
    const start = new Date(Date.UTC(year, 0, 1, 0, 0, 0, 1));
    const end = new Date(+start + 400 * 86400000);
    for (const minute of ["0,15,30,45", "5,20,35,50", "0,14,30", "5", "20"]) {
      const times = minute.split(",").map((m) => `02:${m.padStart(2, "0")}`);
      for (const schedule of [
        { timezone, cron: `${minute} * * * *`, rule: null },
        { timezone: utc, cron: "* * * * *", rule: { ...normalizeRule({ freq: "daily", times, timezone }, start) } },
      ]) {
        const slots = routineSlots(schedule, start, end, Infinity);
        const invalid = slots.some((at, i) => i > 0 && +at - Number(slots[i - 1]) < 900000);
        const check = () => checkFrequency({ ...schedule, triggerType: "schedule" }, { type: "dm" }, start);
        if (invalid) expect(check).toThrow(expect.objectContaining({ code: "routine.too_frequent" }));
        else expect(check).not.toThrow();
      }
    }
  }
}, 30000);

test("a gap ending at the first instant of the validation window still counts", () => {
  const schedule = { triggerType: "schedule", timezone: "America/New_York", cron: "5 * * * *", rule: null };
  expect(() => checkFrequency(schedule, { type: "dm" }, new Date("2026-03-08T07:00:00Z"))).toThrow(
    "at most every 15 minutes",
  );
});

test("a daily UTC count is measured from the origin even when the query opens decades later", () => {
  const start = "1940-01-01",
    origin = Date.parse(start),
    day = 86400000;
  forAll(
    record({
      interval: int(1, 25),
      index: int(0, 5001),
      offset: int(-1, 1),
      remaining: int(-2, 4),
      timezone: pick(["UTC", "Etc/UTC"]),
    }),
    ({ interval, index, offset, remaining, timezone }) => {
      const count = Math.max(1, Math.min(10000, index * 2 + remaining));
      const rule = normalizeRule({
        freq: "daily",
        start,
        interval,
        count,
        timezone,
        times: ["17:00", "09:00", "09:00"],
      });
      const from = new Date(origin + index * interval * day + 9 * 3600000 + offset);
      const to = new Date(+from + interval * day * 2);
      const expected: Date[] = [];
      for (let i = index * 2; i < count; i++) {
        const at = new Date(origin + Math.floor(i / 2) * interval * day + (i % 2 === 0 ? 9 : 17) * 3600000);
        if (at >= from && at < to) expected.push(at);
      }
      expect(ruleOccurrences(rule, from, to)).toEqual(expected);
    },
  );
});

test("weekly jumps preserve Monday boundaries on either side of the Unix epoch", () => {
  const day = 86400000;
  forAll(
    record({ start: int(-10000, 10000), interval: int(1, 32), skip: int(0, 500) }),
    ({ start, interval, skip }) => {
      const rule = normalizeRule({
        freq: "weekly",
        start: local(new Date(start * day)),
        interval,
        timezone: utc,
        byWeekday: ["SU", "MO", "SU"],
      });
      const from = new Date((start + skip) * day);
      const to = new Date(+from + day * 365);
      const expected: Date[] = [];
      let week = 0;
      for (let i = 0; i < skip + 365; i++) {
        const at = new Date((start + i) * day + 9 * 3600000);
        if (i && at.getUTCDay() === 1) week++;
        if (at >= from && week % interval === 0 && at.getUTCDay() <= 1) expected.push(at);
      }
      expect(ruleOccurrences(rule, from, to)).toEqual(expected);
    },
  );
});

test("a finite series keeps its forward search window when earlier slots require a local clock or a filter", () => {
  const from = new Date("2026-01-01"),
    to = new Date("2026-01-02");
  for (const timezone of ["UTC", "America/New_York"]) {
    for (const freq of ["monthly", "yearly"] as const) {
      // Jan 1, 2006 is the first slot. The exact final slot is included once, the next is absent.
      const prior = freq === "monthly" ? 240 : 20;
      for (const count of [prior, prior + 1]) {
        const rule = normalizeRule({ freq, timezone, start: "2006-01-01", count, byMonthDay: [1] });
        const expected = new Date(timezone === "UTC" ? "2026-01-01T09:00Z" : "2026-01-01T14:00Z");
        expect(ruleOccurrences(rule, from, to)).toEqual(count === prior ? [] : [expected]);
      }
    }
  }
});

test("3554a3f7b4: without a reader, every suggested cron can be retried in the same workspace", async () => {
  for (const timezone of ["UTC", "Asia/Kathmandu", "America/Sao_Paulo", "Pacific/Kiritimati"])
    for (const phrase of ["weekdays at 9am", "todos os dias às 15h", "每天早上", "le lundi à 8h"]) {
      const input = { orgId: "org", timezone, phrase, now: from };
      const result = await readSchedule(null, input);
      if (result.ok) throw Error("expected retry guidance");
      expect(result.code).toBe("schedule.unreadable");
      const examples = Array.from(result.error.matchAll(/"([^"]+)"/g), (m) => m[1] ?? "");
      expect(examples).toContain("0 9 * * 1-5");
      for (const cron of examples) {
        const retry = await readSchedule(null, { ...input, phrase: cron });
        expect(retry).toMatchObject({ ok: true, next: nextCronTime(cron, timezone, from) });
      }
    }
});

test("repeating a task preserves the local minute even at the first instant of a UTC+14 day", () => {
  for (const timezone of ["Pacific/Kiritimati", "Asia/Kathmandu", "America/New_York", "Etc/GMT+12", "UTC"])
    for (const hm of ["00:00", "00:01", "01:30", "02:15", "23:59"])
      for (const day of ["2028-02-29", "2028-03-12", "2028-11-05"]) {
        const source = zonedInstant("2028-01-03", hm, timezone);
        expect(sameTimeOn(source, day, timezone)).toEqual(zonedInstant(day, hm, timezone));
      }
});

test("a repeat always lands strictly after both the planned day and today, skipping a missing day", () => {
  for (const timezone of ["Pacific/Kiritimati", "Pacific/Apia", "America/New_York", "Etc/GMT+12", "UTC"])
    for (const day of ["2011-12-28", "2011-12-29", "2011-12-31", "2012-01-01", null]) {
      const now = zonedInstant("2011-12-29", "23:59", timezone);
      const after = day && day > "2011-12-29" ? day : "2011-12-29";
      const next = new Date(Date.parse(after) + 86400000);
      if (timezone === "Pacific/Apia" && local(next) === "2011-12-30") next.setUTCDate(31);
      expect(nextRepeatDay({ freq: "daily", timezone, start: "2011-12-28" }, day, now)).toBe(local(next));
    }
});

test("four-digit schedule years agree with ISO dates, weekday, cron, the picker and the end of a split series", () => {
  for (const year of ["0001", "0004", "0099", "0100", "0400", "0999", "1000", "1900", "2000"]) {
    const start = `${year}-02-28`;
    const day = new Date(start);
    const at = new Date(+day + 9 * 3600000);
    const rule = normalizeRule({ freq: "daily", timezone: utc, start });
    expect(zonedInstant(start, "09:00", utc)).toEqual(at);
    expect(WEEKDAYS.indexOf(weekdayOfYmd(start))).toBe((day.getUTCDay() + 6) % 7);
    expect(localDate(at, utc)).toBe(start);
    expect(localDateTimeOf(at, utc)).toBe(`${start}T09:00`);
    expect(nextCronTime("0 9 * * *", utc, day)).toEqual(at);
    expect(nextOccurrence(rule, day)).toEqual(at);
    expect(endRuleBefore(rule, local(new Date(+day + 86400000)))?.until).toBe(start);
  }
});

test("shortening a finite series cannot create occurrences after its count is exhausted", () => {
  for (const freq of ["daily", "weekly", "monthly", "yearly"] as const)
    for (const count of [1, 2, 3]) {
      const start = "2024-01-01",
        stop = "2032-01-01";
      const original = normalizeRule({ freq, start, timezone: utc, count });
      const cropped = endRuleBefore(original, stop);
      if (!cropped) throw Error("missing prefix");
      expect(ruleOccurrences(cropped, new Date(start), new Date(stop))).toEqual(
        ruleOccurrences(original, new Date(start), new Date(stop)),
      );
    }
});

test("finite weekly and hourly windows equal the corresponding slice of the full series", () => {
  forAll(
    record({
      origin: int(-3000, 4000),
      interval: int(1, 21),
      count: int(1, 120),
      skip: int(0, 400),
      offset: int(-1, 1),
      timezone: pick(["UTC", "Etc/UTC"]),
    }),
    ({ origin, interval, count, skip, offset, timezone }) => {
      const day = 86400000;
      const start = local(new Date(origin * day));
      for (const freq of ["weekly", "hourly"] as const)
        for (const byWeekday of [undefined, ["MO", "SU", "WE", "MO"]]) {
          const rule = normalizeRule({
            start,
            timezone,
            freq,
            interval,
            count,
            byWeekday,
            times: ["17:30", "09:00", "09:00"],
          });
          const a = new Date((origin + skip) * day + 9 * 3600000 + offset);
          const b = new Date(+a + 60 * day);
          const all = ruleOccurrences(rule, new Date(start), b);
          expect(ruleOccurrences(rule, a, b)).toEqual(all.filter((t) => t >= a));
        }
    },
  );
});

test("all-day events reject impossible final dates and start at the first valid minute after a midnight gap", () => {
  for (const endDate of ["2026-02-29", "2026-04-31", "2026-13-01", "2026-02-00"])
    expect(() => eventTimes({ allDay: true, startDate: "2026-01-01", endDate }, utc)).toThrow();
  for (const [timezone, startDate] of [
    ["America/Sao_Paulo", "2018-11-04"],
    ["Antarctica/Casey", "2020-10-04"],
    ["Antarctica/Casey", "2020-03-08"],
    ["UTC", "0099-12-31"],
  ] as const) {
    const times = eventTimes({ allDay: true, startDate }, timezone);
    expect(times.start).toEqual(zonedInstant(startDate, "00:00", timezone));
    expect(times.end).toEqual(zonedInstant(local(new Date(Date.parse(startDate) + 86400000)), "00:00", timezone));
  }
});

test("valid long intervals keep the next occurrence beyond the old twelve-year search window", () => {
  const start = "2028-01-03",
    origin = new Date(`${start}T09:00:00Z`);
  for (const [freq, interval] of [
    ["weekly", 1000],
    ["monthly", 180],
    ["yearly", 15],
    ["yearly", 1000],
  ] as const) {
    const rule = normalizeRule({ freq, interval, start, timezone: utc, count: 2 });
    const expected = new Date(origin);
    if (freq === "weekly") expected.setUTCDate(expected.getUTCDate() + 7 * interval);
    else if (freq === "monthly") expected.setUTCMonth(expected.getUTCMonth() + interval);
    else expected.setUTCFullYear(expected.getUTCFullYear() + interval);
    expect(nextOccurrence(rule, origin)).toEqual(expected);
    expect(ruleOccurrences(rule, origin, new Date(+expected + 1))).toEqual([origin, expected]);
    expect(nextOccurrence(rule, expected)).toBeNull();
  }
  const leap = normalizeRule({ freq: "yearly", interval: 15, start: "2028-02-29", timezone: utc });
  expect(nextOccurrence(leap, new Date("2028-02-29T09:00Z"))).toEqual(new Date("2088-02-29T09:00Z"));
});

test("a bounded prefix is the same slice as counting every instant, including gaps and skipped days", () => {
  for (const [timezone, start, cut] of [
    ["America/New_York", "2026-01-01", "2026-12-01"],
    ["Australia/Lord_Howe", "2026-08-01", "2026-10-10"],
    ["Pacific/Apia", "2011-10-01", "2012-01-03"],
    ["America/Sao_Paulo", "2018-09-01", "2018-11-08"],
    ["America/Havana", "1900-03-01", "1900-05-01"],
    ["Etc/GMT+12", "1969-01-01", "1969-06-01"],
    ["UTC", "1969-12-01", "1970-02-01"],
  ] as const) {
    const first = new Date(+new Date(start) - 86400000);
    const mid = new Date(cut);
    const end = new Date(+mid + 16 * 86400000);
    for (const mode of ["schedule", "picker"] as const) {
      for (const freq of ["daily", "weekly", "hourly"] as const) {
        for (const interval of [1, 3]) {
          for (const times of [["09:00"], ["00:10", "01:00", "02:10", "02:30", "02:45", "03:00", "23:59"]]) {
            const byWeekday =
              freq === "weekly" || (freq === "daily" && times.length === 1) ? ["SU", "MO", "MO", "TH"] : undefined;
            const r = normalizeRule({ freq, interval, byWeekday, times, timezone, start });
            const all = [...ruleTimes(r, first, end, mode)];
            const i = all.findIndex((at) => at >= mid);
            if (i < 0) continue;
            for (const count of [i, i + 1, i + 4]) {
              const window = [...ruleTimes({ ...r, count }, mid, end, mode)];
              expect(window).toEqual(all.slice(i, count));
            }
          }
        }
      }
    }
  }
});

test("a sparse daily series cannot end before its first matching day of the month", () => {
  for (const interval of [101, 997, 1000]) {
    for (const day of [3, 7, 15, 28, 31, -1]) {
      const r = normalizeRule({ freq: "daily", timezone: utc, start: "2026-01-01", interval, byMonthDay: [day] });
      const [first] = ruleOccurrences(r, from, new Date("4000-01-01"), 1);
      if (!first) throw new Error("Missing bounded reference occurrence");
      expect(nextOccurrence(r, from)).toEqual(first);
    }
  }
});

test("a sparse hourly phase can meet both date filters decades after the old horizon", () => {
  for (const interval of [25, 173, 997, 999, 1000]) {
    for (const day of [3, 28, 31]) {
      const rule = normalizeRule({
        freq: "hourly",
        start: "2026-01-01",
        interval,
        timezone: utc,
        byMonthDay: [day],
        byWeekday: ["MO"],
        times: ["09:05"],
      });
      // Independent oracle walks hourly periods, never calendar days.
      let at = new Date("2026-01-01T09:05Z");
      while (at.getUTCDay() !== 1 || at.getUTCDate() !== day) {
        at = new Date(+at + interval * 3600000);
        if (at.getUTCFullYear() > 4000) throw new Error("Missing hourly reference");
      }
      expect(nextOccurrence(rule, from)).toEqual(at);
      expect(nextOccurrence(rule, new Date(+at - 1))).toEqual(at);
    }
  }
});
