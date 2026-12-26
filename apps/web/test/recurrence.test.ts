import { describe, expect, test } from "bun:test";
import { nextOccurrences, type RecurrenceRule } from "@dougbot/ui";
import type { TFunction } from "i18next";
import { createI18n } from "@/i18n";
import { fromApiRule, ruleSentence, toApiRule, upcomingLabels } from "@/lib/recurrence";

const i18n = createI18n("pt-BR");
const t = i18n.t.bind(i18n) as TFunction;
const SP = "America/Sao_Paulo";
const base: RecurrenceRule = { freq: "weekly", interval: 1, times: ["09:00"], timezone: SP, start: "2026-10-12" };
/** São Paulo local times of the next occurrences ("2026-10-14 09:00"). */
const local = (rule: RecurrenceRule, from = "2026-10-12T00:00:00-03:00", n = 3) =>
  nextOccurrences(rule, new Date(from), n).map((d) =>
    new Intl.DateTimeFormat("sv-SE", {
      timeZone: SP,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(d),
  );

describe("next occurrences", () => {
  test("every 2 weeks on Monday and Wednesday at 09:00", () => {
    expect(local({ ...base, interval: 2, byWeekday: ["MO", "WE"] }, undefined, 4)).toEqual([
      "2026-10-12 09:00",
      "2026-10-14 09:00",
      "2026-10-26 09:00",
      "2026-10-28 09:00",
    ]);
  });

  test("business days only, two times a day", () => {
    expect(
      local(
        { ...base, freq: "daily", byWeekday: ["MO", "TU", "WE", "TH", "FR"], times: ["18:00", "08:30"] },
        "2026-10-16T12:00:00-03:00",
      ),
    ).toEqual(["2026-10-16 18:00", "2026-10-19 08:30", "2026-10-19 18:00"]);
  });

  test("monthly: the 2nd Tuesday; the last business day; day 31 in a short month", () => {
    expect(local({ ...base, freq: "monthly", byWeekday: ["TU"], bySetPos: 2 }, undefined, 2)).toEqual([
      "2026-10-13 09:00",
      "2026-11-10 09:00",
    ]);
    expect(
      local({ ...base, freq: "monthly", byWeekday: ["MO", "TU", "WE", "TH", "FR"], bySetPos: -1 }, undefined, 2),
    ).toEqual(["2026-10-30 09:00", "2026-11-30 09:00"]);
    expect(local({ ...base, freq: "monthly", byMonthDay: [31], start: "2026-10-01" }, undefined, 2)).toEqual([
      "2026-10-31 09:00",
      "2026-11-30 09:00",
    ]);
  });

  test("until and count end the series; once is a single day", () => {
    expect(local({ ...base, freq: "daily", until: "2026-10-13" }, undefined, 5)).toEqual([
      "2026-10-12 09:00",
      "2026-10-13 09:00",
    ]);
    expect(local({ ...base, freq: "daily", count: 2 }, "2026-10-13T00:00:00-03:00", 5)).toEqual(["2026-10-13 09:00"]);
    expect(local({ ...base, freq: "once", start: "2026-10-20" }, undefined, 5)).toEqual(["2026-10-20 09:00"]);
  });

  test("every 6 hours from 06:00", () => {
    expect(local({ ...base, freq: "hourly", interval: 6, times: ["06:00"] }, "2026-10-12T07:00:00-03:00", 3)).toEqual([
      "2026-10-12 12:00",
      "2026-10-12 18:00",
      "2026-10-13 06:00",
    ]);
  });

  test("exact ms parity across DST spring/fall, UTC+14, UTC-11, count, until, once, and invalid TZ", () => {
    const refOffset = (tz: string, at: number) => {
      try {
        const parts = new Intl.DateTimeFormat("en-US", {
          timeZone: tz,
          hourCycle: "h23",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        }).formatToParts(new Date(at));
        const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
        return (
          Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second")) -
          Math.floor(at / 1000) * 1000
        );
      } catch {
        return 0;
      }
    };
    const refInstant = (ymd: string, hm: string, tz: string) => {
      const [y, mo, da] = ymd.split("-").map(Number);
      const [h, m] = hm.split(":").map(Number);
      const guess = Date.UTC(y ?? 1970, (mo ?? 1) - 1, da ?? 1) + ((h ?? 0) * 60 + (m ?? 0)) * 60_000;
      const first = guess - refOffset(tz, guess);
      return new Date(guess - refOffset(tz, first));
    };

    // DST spring forward (America/New_York 2026-03-08) and fall back (2026-11-01)
    for (const [tz, start, from] of [
      ["America/New_York", "2026-03-07", "2026-03-07T00:00:00Z"],
      ["America/New_York", "2026-10-31", "2026-10-31T00:00:00Z"],
      ["Pacific/Kiritimati", "2024-01-01", "2026-10-12T00:30:00Z"],
      ["Pacific/Niue", "2024-01-01", "2026-10-12T23:30:00Z"],
      ["Not/AZone", "2024-01-01", "2026-10-12T12:00:00Z"],
    ] as const) {
      const rule: RecurrenceRule = {
        freq: "daily",
        interval: 1,
        times: ["00:30", "02:30", "23:30"],
        timezone: tz,
        start,
      };
      const got = nextOccurrences(rule, new Date(from), 6).map((d) => d.getTime());
      expect(got).toHaveLength(6);
      // Verify every returned instant matches reference zonedInstant to the exact millisecond.
      const startDay = new Date(`${start}T00:00:00Z`);
      const fromMs = new Date(from).getTime();
      const expected: number[] = [];
      for (let i = 0; i < 1200 && expected.length < 6; i++) {
        const d = new Date(startDay.getTime() + i * 86_400_000);
        const ymd = d.toISOString().slice(0, 10);
        for (const hm of ["00:30", "02:30", "23:30"]) {
          const at = refInstant(ymd, hm, tz).getTime();
          if (at >= fromMs) expected.push(at);
          if (expected.length >= 6) break;
        }
      }
      expect(got).toEqual(expected);
    }

    // Long skip with count active vs exhausted, until before from, and once before from
    const withCount: RecurrenceRule = {
      freq: "daily",
      interval: 1,
      times: ["09:00", "18:00"],
      timezone: "Pacific/Kiritimati",
      start: "2026-01-01",
      count: 202,
    };
    const fromCount = new Date("2026-04-10T00:00:00Z");
    const gotCount = nextOccurrences(withCount, fromCount, 5);
    expect(gotCount.map((d) => d.getTime())).toEqual([
      refInstant("2026-04-10", "18:00", "Pacific/Kiritimati").getTime(),
      refInstant("2026-04-11", "09:00", "Pacific/Kiritimati").getTime(),
      refInstant("2026-04-11", "18:00", "Pacific/Kiritimati").getTime(),
    ]);
    expect(nextOccurrences({ ...withCount, count: 5 }, fromCount, 3)).toEqual([]);
    expect(
      nextOccurrences(
        { freq: "daily", interval: 1, times: ["09:00"], timezone: SP, start: "2020-01-01", until: "2025-12-31" },
        new Date("2026-10-12T00:00:00Z"),
        3,
      ),
    ).toEqual([]);
    expect(
      nextOccurrences(
        { freq: "once", interval: 1, times: ["09:00"], timezone: SP, start: "2020-01-01" },
        new Date("2026-10-12T00:00:00Z"),
        3,
      ),
    ).toEqual([]);
  });
});

describe("rule ⇄ sentence ⇄ API", () => {
  const now = new Date(2026, 9, 15);
  test("the live sentence", () => {
    expect(ruleSentence(t, "pt-BR", { ...base, interval: 2, byWeekday: ["MO", "WE"], until: "2026-12-31" }, now)).toBe(
      "A cada 2 semanas, seg e qua, às 09:00 (horário de Brasília), até 31/12",
    );
    expect(
      ruleSentence(
        t,
        "pt-BR",
        { ...base, freq: "daily", byWeekday: ["MO", "TU", "WE", "TH", "FR"], times: ["18:00"] },
        now,
      ),
    ).toBe("De segunda a sexta, às 18:00 (horário de Brasília)");
    expect(ruleSentence(t, "pt-BR", { ...base, freq: "monthly", byWeekday: ["TU"], bySetPos: 2 }, now)).toBe(
      "Todo mês na 2ª terça-feira, às 09:00 (horário de Brasília)",
    );
    expect(ruleSentence(t, "pt-BR", { ...base, freq: "daily", count: 10 }, now)).toBe(
      "Todos os dias, às 09:00 (horário de Brasília), 10 vezes",
    );
  });

  test("picker → API rule → picker gives the same rule (the rule is what's sent, never a phrase)", () => {
    const rules: RecurrenceRule[] = [
      { ...base, interval: 2, byWeekday: ["MO", "WE"] },
      { ...base, freq: "daily", byWeekday: ["MO", "TU", "WE", "TH", "FR"], times: ["08:30"] },
      { ...base, freq: "monthly", byMonthDay: [15] },
      { ...base, freq: "monthly", byWeekday: ["TU"], bySetPos: 2 },
      { ...base, freq: "daily", interval: 3 },
    ];
    for (const r of rules) expect(toApiRule(fromApiRule(toApiRule(r), base.start))).toEqual(toApiRule(r));
  });

  test("the API's positions (2TU, -1FR) and byMonth", () => {
    const nth = fromApiRule({ freq: "monthly", byWeekday: ["2TU"], times: ["09:00"], timezone: SP }, "2026-10-01");
    expect(nth).toMatchObject({ byWeekday: ["TU"], bySetPos: 2, start: "2026-10-01" });
    expect(toApiRule(nth).byWeekday).toEqual(["2TU"]);
    expect(toApiRule({ ...base, freq: "yearly", start: "2026-03-15" })).toMatchObject({
      byMonth: [3],
      byMonthDay: [15],
    });
  });

  test("next occurrences are formatted in the rule's zone", () => {
    expect(upcomingLabels("pt-BR", { ...base, freq: "daily" }, new Date("2026-10-12T10:00:00-03:00"), 2)).toEqual([
      "ter, 13 out · 09:00",
      "qua, 14 out · 09:00",
    ]);
  });
});
