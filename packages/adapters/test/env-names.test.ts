import { expect, test } from "bun:test";
import { deleteDougbotEnv, dougbotEnv, legacyEnvName } from "../src/env-names";

test("the older name is agentes.chat's", () => {
  expect(legacyEnvName("DOUGBOT_RUNNER_HOME")).toBe("AGENTES_RUNNER_HOME");
});

test("DougBot's name, else the older one: DougBot's wins when both are set", () => {
  expect(dougbotEnv({ DOUGBOT_RUNNER_HOME: "/new" }, "DOUGBOT_RUNNER_HOME")).toBe("/new");
  expect(dougbotEnv({ AGENTES_RUNNER_HOME: "/old" }, "DOUGBOT_RUNNER_HOME")).toBe("/old");
  expect(dougbotEnv({ DOUGBOT_RUNNER_HOME: "/new", AGENTES_RUNNER_HOME: "/old" }, "DOUGBOT_RUNNER_HOME")).toBe("/new");
  expect(dougbotEnv({}, "DOUGBOT_RUNNER_HOME")).toBeUndefined();
});

test("empty counts as unset under either name", () => {
  expect(dougbotEnv({ DOUGBOT_RUNNER_HOME: "", AGENTES_RUNNER_HOME: "/old" }, "DOUGBOT_RUNNER_HOME")).toBe("/old");
  expect(dougbotEnv({ AGENTES_RUNNER_HOME: "" }, "DOUGBOT_RUNNER_HOME")).toBeUndefined();
});

test("taken out under both names", () => {
  const env: Record<string, string | undefined> = {
    DOUGBOT_RUNNER_SERVICE: "systemd",
    AGENTES_RUNNER_SERVICE: "systemd",
    PATH: "/bin",
  };
  deleteDougbotEnv(env, "DOUGBOT_RUNNER_SERVICE");
  expect(env).toEqual({ PATH: "/bin" });
});
