import { expect, test } from "bun:test";
import { nextCronTime, zonedTime, zonedTimeForward } from "../src/cron";
import { checkFrequency, routineSlots } from "../src/routines";
import { cronToRule, nextOccurrence, normalizeRule, ruleOccurrences, ruleToCron } from "../src/rrule";
import { readSchedule } from "../src/schedule";
import { recurrenceFromFields } from "../src/schedule-reader";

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
