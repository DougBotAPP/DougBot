import { expect, test } from "bun:test";
import { DOUGBOT_BUNDLE, DOUGBOT_NAMES, dougbotNames, LEGACY_NAMES, namesOf, RUNNER_COMMAND } from "../../runner/names";

test("the runner's names come from its own file, which an update keeps", () => {
  expect(DOUGBOT_BUNDLE).toBe("dougbot-runner.mjs");
  expect(dougbotNames("/home/dougbot/.dougbot-runner/dougbot-runner.mjs")).toBe(true);
  // Every runner installed before: its service, home and launcher keep their names.
  expect(dougbotNames("/home/agentes/.agentes-runner/agentes-runner.mjs")).toBe(false);
  expect(dougbotNames("/opt/agentes-runner/agentes-runner.mjs")).toBe(false);
  // The desktop app's single executable: DougBot's, whatever name it was compiled under.
  expect(dougbotNames("/$bunfs/root/agentes-runner")).toBe(true);
  expect(dougbotNames("B:\\~BUN\\root\\agentes-runner.exe")).toBe(true);
  expect(dougbotNames(undefined)).toBe(false);
  // Under the test runner, the earlier names.
  expect(RUNNER_COMMAND).toBe("agentes-runner");
});

test("DougBot's names share nothing with the earlier ones, which belong to an earlier version", () => {
  expect(namesOf("/home/me/.dougbot-runner/dougbot-runner.mjs")).toBe(DOUGBOT_NAMES);
  expect(namesOf("/home/me/.agentes-runner/agentes-runner.mjs")).toBe(LEGACY_NAMES);
  for (const key of Object.keys(DOUGBOT_NAMES) as (keyof typeof DOUGBOT_NAMES)[]) {
    expect([key, DOUGBOT_NAMES[key]]).not.toEqual([key, LEGACY_NAMES[key]]);
    expect(DOUGBOT_NAMES[key]).not.toContain("agentes");
  }
});
