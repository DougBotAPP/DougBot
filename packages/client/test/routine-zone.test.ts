import { expect, test } from "bun:test";
import { forAll, int, pick, record } from "@dougbot/ui/testing/property";
import { nextLabel, routineZone } from "../src/lib/format";
import { runClocks, upcomingRuns } from "../src/lib/recurrence";

test("a routine's next run is said on its own clock, as its rule is", () => {
  const at = "2026-12-21T12:00:00.000Z";
  const zone = routineZone({ type: "schedule", timezone: "America/Sao_Paulo" });
  expect(nextLabel("pt-BR", at, zone)).toContain("09:00");
  expect(nextLabel("pt-BR", at, routineZone({ type: "once", timezone: "Asia/Tokyo" }))).toContain("21:00");
  expect(routineZone({ type: "email" })).toBeUndefined();
});

test("the schedule preview uses each run's offset, before and after the server answers", () => {
  const zone = "Europe/Lisbon";
  const rule = { freq: "daily" as const, interval: 1, start: "2027-03-26", timezone: zone, times: ["09:00"] };
  const runs = upcomingRuns(rule, undefined, new Date("2027-03-25T18:00Z"));
  const preview = runClocks("pt-BR", runs, zone, "America/Sao_Paulo");
  expect(preview?.rows.map((r) => r.time)).toEqual(["09:00", "09:00", "09:00"]);
  expect(preview?.rows.map((r) => r.localTime)).toEqual(["06:00", "06:00", "05:00"]);
  expect(preview?.rows.map((r) => r.localDay)).toEqual([null, null, null]);
  const server = ["2027-03-26T09:00Z", "2027-03-29T08:00Z", "2027-03-30T08:00Z", "2027-03-31T08:00Z"];
  const described = runClocks("pt-BR", upcomingRuns(rule, server), zone, "America/Sao_Paulo");
  expect(described?.rows.map((r) => r.localTime)).toEqual(["06:00", "05:00", "05:00"]);
  expect(upcomingRuns(rule, [])).toEqual([]);
});

test("shows the local date across midnight, and a single clock for the same zone and aliases", () => {
  const runs = ["2027-01-01T01:00:00.000Z"];
  const preview = runClocks("en-US", runs, "UTC", "America/New_York");
  expect(preview?.rows[0]).toMatchObject({
    day: "Fri, Jan 1",
    time: "1:00 AM",
    localDay: "Thu, Dec 31",
    localTime: "8:00 PM",
  });
  expect(runClocks("en", runs, "Europe/Lisbon", "Europe/Lisbon")).toBeNull();
  expect(runClocks("en", runs, "UTC", "Etc/UTC")).toBeNull();
  expect(runClocks("en", runs, undefined, "UTC")).toBeNull();
});

test("the hourly preview keeps its starting phase across any number of midnights", () => {
  forAll(record({ interval: int(1, 1000), hour: int(0, 23), minute: int(0, 59) }), ({ interval, hour, minute }) => {
    const from = new Date("2026-01-31");
    const start = from.toISOString().slice(0, 10);
    const first = +from + hour * 3600000 + minute * 60000;
    const times = [new Date(first).toISOString().slice(11, 16)];
    expect(upcomingRuns({ interval, freq: "hourly", times, start, timezone: "UTC" }, undefined, from)).toEqual(
      [0, 1, 2].map((i) => new Date(first + i * interval * 3600000).toISOString()),
    );
  });
});

test("preview skips nonexistent dates and applies only the filters that will be submitted", () => {
  const from = new Date("2026-01-31");
  const base = { interval: 1, start: "2026-01-31", times: ["21:00"], timezone: "UTC" };
  forAll(record({ day: int(1, 31), freq: pick(["daily", "monthly"] as const) }), ({ day, freq }) => {
    const matches: string[] = [];
    for (let i = 0; matches.length < 3; i++) {
      const d = new Date(Date.UTC(2026, 0, 31 + i, 21));
      if (d.getUTCDate() === day) matches.push(d.toISOString());
    }
    const rule = { ...base, freq, byMonthDay: [day] };
    expect(upcomingRuns(rule, undefined, from)).toEqual(matches);
    const stale = { ...rule, byWeekday: ["MO" as const], bySetPos: -1 };
    for (const [freq, days] of [
      ["yearly", ["2026-01-31", "2027-01-31", "2028-01-31"]],
      ["monthly", ["2026-02-23", "2026-03-30", "2026-04-27"]],
    ] as const) {
      expect(upcomingRuns({ ...stale, freq }, undefined, from)).toEqual(days.map((d) => `${d}T21:00:00.000Z`));
    }
  });
});
