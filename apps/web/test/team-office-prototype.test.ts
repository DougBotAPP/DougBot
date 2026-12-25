import { expect, test } from "bun:test";
import { eta, snapshot, team, time } from "../../../docs/design/office/model";

test("the office distinguishes work, blocked time and time since completion", () => {
  const desks = team.map((desk) => snapshot(desk, 0, null));
  expect(desks.map((s) => s.status)).toEqual(["running", "running", "running", "running", "waiting", "free"]);
  expect(desks.map(eta)).toEqual(["≈ 4 min", "≈ 2 min", "≈ 6 min", "≈ 12 min", "", ""]);
  expect(time(desks[4]?.since ?? 0)).toBe("3 min");
  expect(time(desks[5]?.since ?? 0)).toBe("14 min");
});

test("no future steps appear and a finished task has no remaining time", () => {
  for (const desk of team.filter((d) => d.id !== "kiara")) {
    const end = desk.duration - desk.elapsed;
    if (end < 0) continue;
    const running = snapshot(desk, end - 1, null);
    expect(eta(running)).toBe("< 1 min");
    expect(running.current).toEqual(desk.steps[desk.steps.length - 1] as typeof running.current);
    const finished = snapshot(desk, end, null);
    expect(finished.status).toBe("free");
    expect(eta(finished)).toBe("");
    expect(finished.since).toBe(0);
    expect(snapshot(desk, 0, null).steps.length).toBeLessThan(finished.steps.length);
  }
});

test("waiting never times out and only a local approval resumes the task", () => {
  const kiara = team.find((d) => d.id === "kiara");
  if (!kiara) throw new Error("Missing approval fixture");
  const waiting = snapshot(kiara, 3600, null);
  expect(waiting.status).toBe("waiting");
  expect(time(waiting.since)).toBe("1 h 3 min");
  expect(eta(waiting)).toBe("");
  expect(snapshot(kiara, 3600, 3600).status).toBe("running");
  expect(snapshot(kiara, 3630, 3600).status).toBe("free");
  expect(snapshot(kiara, 0, null).steps).toEqual(kiara.steps);
});
