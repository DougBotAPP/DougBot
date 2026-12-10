import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { STEP_TIME_MS, setupProgressPercent, setupSteps, stepClock, stepStates } from "../src/control/local-server";

describe("first-open setup and cover migration progress feedback", () => {
  test("stepClock reveals the live elapsed timer at 3 s instead of waiting 10 s during long migrations", () => {
    expect(STEP_TIME_MS).toBe(3_000);
    expect(stepClock(2_999).time).toBe(false);
    expect(stepClock(3_000).time).toBe(true);
    expect(stepClock(15_000)).toEqual({ time: true, slow: false });
  });

  test("setupProgressPercent visibly advances within the active database migration step without reaching step 2 early", () => {
    const steps = setupSteps(false);
    const activeDb = stepStates(steps, [{ step: "database", state: "active" }]);
    const at0 = setupProgressPercent(steps, activeDb, 0);
    const at6s = setupProgressPercent(steps, activeDb, 6_000);
    const at18s = setupProgressPercent(steps, activeDb, 18_000);

    // Non-zero immediately when database step starts, monotonically increasing, never crossing into step 2 (25%).
    expect(at0).toBeGreaterThan(0);
    expect(at6s).toBeGreaterThan(at0);
    expect(at18s).toBeGreaterThan(at6s);
    expect(at18s).toBeLessThan(25);

    // Once database finishes and start activates, progress crosses 25%.
    const activeStart = stepStates(steps, [
      { step: "database", state: "done" },
      { step: "start", state: "active" },
    ]);
    expect(setupProgressPercent(steps, activeStart, 0)).toBeGreaterThan(25);

    // All steps done -> 100%.
    const allDone = stepStates(
      steps,
      steps.map((step) => ({ step, state: "done" as const })),
    );
    expect(setupProgressPercent(steps, allDone, 0)).toBe(100);
  });

  test("cover checks local server status immediately on startup instead of waiting CHECK_MS", () => {
    const coverMain = readFileSync(path.join(import.meta.dir, "../src/cover/main.ts"), "utf8");
    expect(coverMain).toMatch(/startTimers\(\);\s*(?:\/\/[^\n]*\n\s*)*void check\(\);/);
  });
});
