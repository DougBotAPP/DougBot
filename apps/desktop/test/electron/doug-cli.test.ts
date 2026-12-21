import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dougCommand, refreshDougCommand, setDougCommand } from "../../electron/main/doug-cli";
import { configurePaths } from "../../electron/main/paths";

/** The app puts the `doug` it carries in the terminal and takes it back (docs/adr/doug-0219-local-folder-and-cli.md). */

let root = "";
let env: Record<string, string> = {};
const carried = () => join(root, "app", "web", "install", "doug.js");
const placed = () => join(root, "home", ".local", "share", "doug", "doug.js");
const stored = () => join(root, "home", ".config", "dougbot", "cli.json");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "doug-desktop-"));
  const home = join(root, "home");
  for (const dir of [home, join(root, "app", "web", "install"), join(root, "app", "bin")])
    mkdirSync(dir, { recursive: true });
  env = { HOME: home, PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" };
  configurePaths({ home, platform: "linux", env: {}, resources: join(root, "app") });
});
afterEach(() => {
  configurePaths(null);
  rmSync(root, { recursive: true, force: true });
});

test.if(process.platform !== "win32")("on, updated with the app, off", async () => {
  expect(dougCommand(env)).toBeNull();
  // The app's runner stands in as a script that says it ran as a Bun, with what.
  const runner = join(root, "app", "bin", "dougbot-runner");
  writeFileSync(runner, `#!/bin/sh\necho "$BUN_BE_BUN $*" >> ${join(root, "ran")}\n`);
  chmodSync(runner, 0o755);
  writeFileSync(carried(), "#!/usr/bin/env node\n// one\n");
  expect(dougCommand(env)).toEqual({ path: null });
  const at = join(root, "home", ".local", "bin", "doug");
  expect(await setDougCommand(true, env)).toEqual({ path: at });
  expect(dougCommand(env)).toEqual({ path: at });
  Bun.spawnSync([at, "status"], { env });
  expect(readFileSync(join(root, "ran"), "utf8")).toBe(`1 ${placed()} status\n`);

  // The same version of the app leaves what `doug update` brought; another brings its own.
  writeFileSync(placed(), "from the server");
  refreshDougCommand(env);
  expect(readFileSync(placed(), "utf8")).toBe("from the server");
  writeFileSync(join(placed(), "..", "app-version"), "0.0.1");
  refreshDougCommand(env);
  expect(readFileSync(placed(), "utf8")).toContain("// one");

  mkdirSync(join(stored(), ".."), { recursive: true });
  writeFileSync(stored(), "{}");
  expect(await setDougCommand(false, env)).toEqual({ path: null });
  // It ended its own connection first, and nothing that signs in stays.
  expect(readFileSync(join(root, "ran"), "utf8")).toContain("doug.js uninstall --json");
  expect([existsSync(at), existsSync(placed()), existsSync(stored())]).toEqual([false, false, false]);
});

test.if(process.platform !== "win32")("another program called doug is left alone, and named", async () => {
  writeFileSync(join(root, "app", "bin", "dougbot-runner"), "");
  writeFileSync(carried(), "#!/usr/bin/env node\n");
  const theirs = join(root, "home", "bin", "doug");
  mkdirSync(join(theirs, ".."));
  writeFileSync(theirs, "theirs");
  expect(await setDougCommand(true, { ...env, PATH: join(theirs, "..") })).toEqual({ path: null, foreign: theirs });
  expect(readFileSync(theirs, "utf8")).toBe("theirs");
});
