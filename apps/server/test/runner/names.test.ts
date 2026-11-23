import { expect, test } from "bun:test";
import { DOUGBOT_BUNDLE, dougbotNames, RUNNER_COMMAND } from "../../runner/names";

test("the runner's names come from its own file, which an update keeps", () => {
  expect(DOUGBOT_BUNDLE).toBe("dougbot-runner.mjs");
  expect(dougbotNames("/home/dougbot/.dougbot-runner/dougbot-runner.mjs")).toBe(true);
  // Every runner installed before: its service, home and launcher keep their names.
  expect(dougbotNames("/home/agentes/.agentes-runner/agentes-runner.mjs")).toBe(false);
  expect(dougbotNames("/opt/agentes-runner/agentes-runner.mjs")).toBe(false);
  expect(dougbotNames("/$bunfs/root/agentes-runner")).toBe(false);
  expect(dougbotNames(undefined)).toBe(false);
  // Under the test runner, the earlier names.
  expect(RUNNER_COMMAND).toBe("agentes-runner");
});
