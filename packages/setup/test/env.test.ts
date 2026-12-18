import { expect, test } from "bun:test";
import { dougbotEnv } from "../src/env";

test("DougBot's name, else agentes.chat's; DougBot's wins; empty is unset", () => {
  expect(dougbotEnv({ DOUGBOT_FRAME: "1" }, "DOUGBOT_FRAME")).toBe("1");
  expect(dougbotEnv({ AGENTES_FRAME: "1" }, "DOUGBOT_FRAME")).toBe("1");
  expect(dougbotEnv({ DOUGBOT_RUNNER_HOME: "/new", AGENTES_RUNNER_HOME: "/old" }, "DOUGBOT_RUNNER_HOME")).toBe("/new");
  expect(dougbotEnv({ DOUGBOT_RUNNER_HOME: "", AGENTES_RUNNER_HOME: "/old" }, "DOUGBOT_RUNNER_HOME")).toBe("/old");
  expect(dougbotEnv({ AGENTES_RUNNER_HOME: "" }, "DOUGBOT_RUNNER_HOME")).toBeUndefined();
  expect(dougbotEnv({}, "DOUGBOT_FRAME")).toBeUndefined();
});
