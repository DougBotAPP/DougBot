import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cmdLauncher, install, installedAt, programDir, shellLauncher, uninstall, update } from "../src/install";
import { createStore } from "../src/store";
import { doug, gone, tempHome } from "./here";

const unix = process.platform !== "win32";
let home = "";
let source = "";
beforeEach(() => {
  home = tempHome();
  source = join(home, "served.js");
  // What the launcher starts: it says where the person was, where it runs and what it was given.
  writeFileSync(
    source,
    `#!/usr/bin/env node\nconsole.log(JSON.stringify([process.env.DOUG_CWD, process.cwd(), process.argv.slice(2), process.env.DOUG_RUNNER ?? null]))\n`,
  );
});
afterEach(() => gone(home));

const envOf = (more: Record<string, string> = {}) => ({
  HOME: home,
  PATH: `${join(home, ".local", "bin")}:/usr/bin:/bin`,
  SHELL: "/bin/zsh",
  ...more,
});

describe.if(unix)("the command on this computer", () => {
  test("runs from any folder, outside it, with every word as given", () => {
    const got = install({ env: envOf(), runtime: process.execPath, runner: "/opt/it's/runner", source });
    expect(got).toEqual({ path: join(home, ".local", "bin", "doug"), onPath: true });
    const project = join(home, "um projeto");
    mkdirSync(project);
    // A Bun reads these in the folder it starts in: a project's own must never reach the command.
    writeFileSync(join(project, "bunfig.toml"), 'preload = ["./evil.js"]\n');
    const said = execFileSync(join(home, ".local", "bin", "doug"), ["dev", "arruma o 'login'", "$HOME"], {
      cwd: project,
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      encoding: "utf8",
    });
    expect(JSON.parse(said)).toEqual([
      project,
      programDir(envOf()),
      ["dev", "arruma o 'login'", "$HOME"],
      "/opt/it's/runner",
    ]);
  });

  test("another program called doug is left as it is", () => {
    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "doug"), "#!/bin/sh\necho mine\n");
    expect(install({ env: envOf(), source })).toEqual({ foreign: join(bin, "doug") });
    expect(uninstall(envOf())).toBe(false);
    expect(readFileSync(join(bin, "doug"), "utf8")).toContain("echo mine");
  });

  test("the PATH is written once, where the shell reads it, and taken back whole", () => {
    writeFileSync(join(home, ".zshrc"), "alias x=y\n");
    const env = envOf({ PATH: "/usr/bin:/bin" });
    expect(install({ env, source })).toMatchObject({ onPath: false });
    install({ env, source });
    expect(readFileSync(join(home, ".zshrc"), "utf8").match(/\.local\/bin/g)).toHaveLength(1);
    expect(installedAt(env)).toBe(join(home, ".local", "bin", "doug"));
    expect(uninstall(env)).toBe(true);
    expect(readFileSync(join(home, ".zshrc"), "utf8")).toBe("alias x=y\n");
    expect({ at: installedAt(env), program: existsSync(programDir(env)) }).toEqual({ at: null, program: false });
  });

  test("uninstall ends the connection and leaves no sign-in behind", async () => {
    const env = envOf();
    install({ env, source });
    const store = createStore(join(home, ".config", "dougbot"));
    store.update(() => ({
      signIn: {
        server: "https://a.test",
        workspace: { id: "w", name: "W" },
        person: "Ana",
        access: "a",
        refresh: "r",
        clientId: "c",
      },
    }));
    const asked: [string, string][] = [];
    const got = await doug(["uninstall", "--json"], {
      env,
      fetch: async (url, init) => {
        asked.push([url, String(init?.body)]);
        return new Response(null, { status: 200 });
      },
    });
    expect(JSON.parse(got.out)).toEqual({ removed: true });
    expect(asked).toEqual([["https://a.test/api/oauth/revoke", "token=r&client_id=c"]]);
    expect(existsSync(store.file)).toBe(false);
  });

  test("the skill goes where each AI of this computer reads it", async () => {
    mkdirSync(join(home, ".claude"));
    mkdirSync(join(home, ".codex"));
    const got = await doug(["skill", "--json"], { env: envOf() });
    const paths = [".claude", ".codex"].map((d) => join(home, d, "skills", "doug", "SKILL.md"));
    expect(JSON.parse(got.out)).toEqual({ skills: paths });
    expect(readFileSync(paths[0] as string, "utf8")).toStartWith("---\nname: doug\n");
  });
});

test("a runner of DougBot's is started as the Bun it is, and says which computer it runs", () => {
  const text = shellLauncher("/p", "/Applications/DougBot.app/x/dougbot-runner", "/r");
  expect(text).toContain("BUN_BE_BUN=1 exec '/Applications/DougBot.app/x/dougbot-runner'");
  expect(shellLauncher("/p", "/usr/bin/node")).not.toContain("BUN_BE_BUN");
});

test("on Windows, folders with accents go by their variables and a percent stays one", () => {
  const env = { LOCALAPPDATA: "C:\\Users\\José\\AppData\\Local" };
  const text = cmdLauncher("C:\\Users\\José\\AppData\\Local\\Programs\\doug", "D:\\100%\\node.exe", undefined, env);
  expect(text).toContain('cd /d "%LOCALAPPDATA%\\Programs\\doug"\r\n');
  expect(text).toContain('"D:\\100%%\\node.exe" "%LOCALAPPDATA%\\Programs\\doug\\doug.js" %*');
});

test("an update takes only the program itself", async () => {
  const env = { HOME: home, LOCALAPPDATA: home };
  const page = async () => new Response("<!doctype html>");
  await expect(update("https://a.test", page, env)).rejects.toMatchObject({ code: "cli.not_dougbot" });
  const body = "#!/usr/bin/env node\n// doug: DougBot from the terminal\n";
  const served = async () => new Response(body);
  expect(await update("https://a.test", served, env)).toBe(true);
  expect(await update("https://a.test", served, env)).toBe(false);
});
