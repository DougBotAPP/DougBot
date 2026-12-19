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

test("DougBot's names share nothing with the earlier ones, which are agentes.chat's", () => {
  expect(namesOf("/home/me/.dougbot-runner/dougbot-runner.mjs")).toBe(DOUGBOT_NAMES);
  expect(namesOf("/home/me/.agentes-runner/agentes-runner.mjs")).toBe(LEGACY_NAMES);
  for (const key of Object.keys(DOUGBOT_NAMES) as (keyof typeof DOUGBOT_NAMES)[]) {
    expect([key, DOUGBOT_NAMES[key]]).not.toEqual([key, LEGACY_NAMES[key]]);
    expect(DOUGBOT_NAMES[key]).not.toContain("agentes");
  }
});

test("new system installs isolate worker homes and converted launchers keep their existing workers", async () => {
  const { workerProduct } = await import("../../runner/names");
  expect(workerProduct("/opt/dougbot-runner/dougbot-runner.mjs")).toBe("dougbot");
  expect(workerProduct("/opt/agentes-runner/dougbot-runner.mjs")).toBe("agentes");
  expect(workerProduct("/opt/agentes-runner/agentes-runner.mjs")).toBe("agentes");
});

test("under the new bundle, the runner uses DougBot's system, Mac and Windows service names", () => {
  const result = Bun.spawnSync({
    cmd: [
      process.execPath,
      "-e",
      `process.argv[1] = "dougbot-runner.mjs";
       const names = await import("./names");
       const users = await import("./agent-users");
       const shared = await import("./shared-folder");
       const service = await import("./service");
       const config = await import("./config");
       const install = await import("./install-script");
       const cmd = users.containersCommand({id:"a1b2c3d4",user:"ag-a1b2c3d4",uid:21003},true,false);
       console.log(JSON.stringify([
         cmd.includes("--unit=dougbot-containers-21003.service"),
         cmd.some(line => line.includes(".slice/dougbot-containers-")),
         service.SYSTEM_UNIT_PATH, service.LAUNCHD_LABEL, service.WINDOWS_TASK,
         config.SYSTEM_RUNNER_HOME, install.SYSTEM_BROWSER_DIR, service.AGENT_TMP_ROOT,
         names.AGENT_WORKER_HOMES, names.GROK_ACCOUNT_HOMES, users.GIT_CACHE_DIR, users.ACCOUNT_STORES,
         shared.SHARED_DIR, shared.SHARED_GROUP
       ]));`,
    ],
    cwd: `${import.meta.dir}/../../runner`,
  });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toEqual([
    true,
    true,
    "/etc/systemd/system/dougbot-runner.service",
    "app.dougbot.runner",
    "dougbot-runner",
    "/var/lib/dougbot-runner",
    "/opt/dougbot-runner/browser",
    "/var/lib/dougbot-runner-tmp",
    "/var/lib/dougbot-runner-agents",
    "/var/lib/dougbot-runner-grok",
    "/var/cache/dougbot-git",
    "/var/lib/dougbot-claude",
    "/srv/dougbot/shared",
    "dougbot-shared",
  ]);
});
