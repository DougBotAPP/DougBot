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
       console.log(JSON.stringify([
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
