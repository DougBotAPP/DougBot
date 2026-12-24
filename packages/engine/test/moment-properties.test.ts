import { expect, test } from "bun:test";
import { normalizeRule } from "../src/rrule";
import { parseWhen } from "../src/schedule";
import { momentFromFields, recurrenceFromFields, type ScheduleReader } from "../src/schedule-reader";

const orgId = "reminders";
const timezone = "UTC";
const now = new Date("2024-01-01T10:00:15.876Z");

test("4005be5c28: impossible dates never silently roll over to a different day in ISO reminders", async () => {
  for (const date of [
    "2025-02-29",
    "2028-02-30",
    "2100-02-29",
    "2026-04-31",
    "2026-13-01",
    "2026-00-25",
    "2026-03-00",
  ]) {
    for (const suffix of ["", "Z", "+02:30", "-0700"]) {
      const result = await parseWhen(null, { orgId, timezone, text: `${date}T10:00:00${suffix}`, now });
      expect(result.ok).toBe(false);
    }
  }
  for (const t of ["10:00:60", "10:59:99.000", "24:00:00", "10:69:17"]) {
    for (const suffix of ["", "Z", "+02:00"]) {
      const result = await parseWhen(null, { orgId, timezone, text: `2029-01-01T${t}${suffix}`, now });
      expect(result.ok).toBe(false);
    }
  }
});

test("7d7e4efdd4: invalid first or last days never become valid through UTC overflow", () => {
  for (const date of [
    "2025-02-29",
    "2028-02-30",
    "2100-02-29",
    "2026-04-31",
    "2026-13-01",
    "2026-00-25",
    "2026-03-00",
  ]) {
    for (const key of ["start", "until"]) {
      expect(() => normalizeRule({ freq: "daily", timezone, [key]: date }, now)).toThrow(
        expect.objectContaining({ code: `schedule.invalid_${key}` }),
      );
    }
    expect(recurrenceFromFields({ kind: "recurring", freq: "daily", until: date }, timezone)).toBeNull();
  }
  for (const date of ["2000-02-29", "2028-02-29", "2100-02-28", "2026-04-30", "2026-12-31"]) {
    expect(normalizeRule({ freq: "daily", timezone, start: date, until: date }, now)).toMatchObject({
      start: date,
      until: date,
    });
  }
});

test("a local reminder and the same instant with an explicit ISO offset retain seconds and milliseconds", async () => {
  for (const [zone, offset] of [
    ["UTC", "Z"],
    ["Asia/Kathmandu", "+05:45"],
    ["America/Sao_Paulo", "-03:00"],
  ] as const) {
    for (const seconds of ["00", "12", "59.79", "58.123", "45.123456"]) {
      const text = `2028-02-29T14:37:${seconds}`;
      const expected = new Date(text + offset);
      for (const value of [text, text.replace("T", " "), text + offset]) {
        expect(await parseWhen(null, { now, orgId, text: value, timezone: zone })).toMatchObject({
          ok: true,
          at: expected,
        });
      }
    }
  }
  expect(await parseWhen(null, { now, orgId, text: "2024-01-01T10:00:15.877", timezone })).toMatchObject({
    ok: true,
    at: new Date(now.getTime() + 1),
  });
});

test("b5af2c3ca1: elapsed minutes keep the exact instant across spring gaps and both sides of a fall fold", async () => {
  for (const [zone, start] of [
    ["America/New_York", "2026-11-01T05:55:00Z"],
    ["America/New_York", "2026-03-08T06:55:22.500Z"],
    ["Australia/Lord_Howe", "2026-04-04T14:55:00Z"],
    ["America/Sao_Paulo", "2019-02-17T01:55:06.990Z"],
    ["Asia/Kathmandu", "2026-01-01T18:14:59.999Z"],
  ] as const) {
    const instant = new Date(start);
    for (const minutes of [1, 5, 10, 20, 30, 60, 120, 1440]) {
      const reader: ScheduleReader = {
        name: "elapsed",
        readMoment: async (input) => momentFromFields({ status: "ok", in_minutes: minutes }, input.timezone, input.now),
        readRecurrence: async () => null,
      };
      expect(
        await parseWhen(reader, { orgId, text: `in ${minutes} minutes`, timezone: zone, now: instant }),
      ).toMatchObject({ ok: true, at: new Date(instant.getTime() + minutes * 60000) });
    }
  }
  for (const minutes of [1e15, Number.MAX_SAFE_INTEGER]) {
    expect(momentFromFields({ status: "ok", in_minutes: minutes }, timezone, now)).toEqual({ error: "unreadable" });
  }
});
