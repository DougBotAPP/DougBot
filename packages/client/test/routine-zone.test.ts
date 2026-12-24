import { expect, test } from "bun:test";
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
