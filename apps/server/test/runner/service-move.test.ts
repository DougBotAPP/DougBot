// A runner installed under the earlier names moving to DougBot's (docs/adr/doug-0211-runner-names.md): the files
// (`service-move.ts`) and the user service around them (`toDougbotNames` in `service.ts`).
import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { LEGACY_NAMES } from "../../runner/names";
import { launchdPlist, launchdPlistPath, systemdUnit, systemdUnitPath, toDougbotNames } from "../../runner/service";
import {
  homeBusy,
  launcherText,
  legacyHomes,
  moveHome,
  orgsMove,
  renameRunnerFiles,
  repointAlternates,
  swapRoot,
} from "../../runner/service-move";
import { removeDirs, tempDir } from "./helpers";

const dirs: string[] = [];
afterEach(() => removeDirs(dirs));

const RUNTIME = "/usr/bin/bun";

/**
 * A person's computer with a terminal install under the earlier names: its home `~/.agentes-runner` (file, launcher,
 * config with the agents' workspace, a checkout borrowing the cache), and its service on `platform` running it.
 */
function earlier(platform: "linux" | "darwin" = "linux") {
  const osHome = tempDir("move-");
  dirs.push(osHome);
  const { from, to } = legacyHomes(osHome);
  const work = path.join(osHome, "work");
  mkdirSync(path.join(from, "bin"), { recursive: true });
  mkdirSync(path.join(from, "git-cache/acme.git/objects"), { recursive: true });
  const script = path.join(from, "agentes-runner.mjs");
  writeFileSync(script, "// the runner\n");
  writeFileSync(path.join(from, "bin/agentes-runner"), launcherText(from, RUNTIME, script), { mode: 0o755 });
  // The installer's link under DougBot's name.
  symlinkSync(path.join(from, "bin/agentes-runner"), path.join(from, "bin/dougbot-runner"));
  writeFileSync(path.join(from, "config.json"), JSON.stringify({ server: "https://x.test", workspace: work }));
  const alternates = path.join(work, "ana/acme/.git/objects/info/alternates");
  mkdirSync(path.dirname(alternates), { recursive: true });
  writeFileSync(alternates, `${from}/git-cache/acme.git/objects\n`);
  const launch = { runtime: RUNTIME, script, home: from };
  const file =
    platform === "darwin"
      ? launchdPlistPath(osHome, LEGACY_NAMES.launchdLabel)
      : systemdUnitPath(osHome, LEGACY_NAMES.command);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    platform === "darwin"
      ? launchdPlist(launch, ["start"], LEGACY_NAMES)
      : systemdUnit(launch, ["start"], LEGACY_NAMES),
  );
  const calls: string[] = [];
  const lines: string[] = [];
  let active = true;
  const move = (o: { whenIdle?: boolean; busy?: (home: string) => string | null; args?: string[] } = {}) =>
    toDougbotNames({
      launch,
      print: (l) => lines.push(l),
      run: (cmd, args) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        const asks = args.includes("is-active") || args[0] === "print";
        if (asks) return { code: active ? 0 : 3, output: "" };
        // Stopping it lets the lock go.
        if (args.includes("stop") || args[0] === "bootout") active = false;
        return { code: 0, output: "" };
      },
      sleep: () => {},
      platform,
      osHome,
      uid: 501,
      busy: o.busy ?? (() => null),
      ...(o.whenIdle ? { whenIdle: true } : {}),
      ...(o.args ? { args: o.args } : {}),
    });
  return {
    osHome,
    from,
    to,
    work,
    alternates,
    file,
    calls,
    lines,
    move,
    setActive: (a: boolean) => {
      active = a;
    },
  };
}

test("a Linux runner under the earlier names: stopped, its home renamed, file and launcher renamed, unit gone", () => {
  const pc = earlier();
  const named = pc.move({ args: ["host", "--token-file", `${pc.osHome}/.agentes-runner/host-token`] });
  expect(named.names.command).toBe("dougbot-runner");
  expect(named.launch).toEqual({ runtime: RUNTIME, script: `${pc.to}/dougbot-runner.mjs`, home: pc.to });
  // Paths into the home follow it.
  expect(named.args).toEqual(["host", "--token-file", `${pc.to}/host-token`]);
  expect(pc.calls).toEqual([
    "systemctl --user is-active --quiet agentes-runner",
    "systemctl --user stop agentes-runner",
    "systemctl --user disable agentes-runner",
    "systemctl --user daemon-reload",
  ]);
  expect(existsSync(pc.from)).toBe(false);
  expect(existsSync(pc.file)).toBe(false);
  // The same file, renamed.
  expect(readFileSync(`${pc.to}/dougbot-runner.mjs`, "utf8")).toBe("// the runner\n");
  expect(existsSync(`${pc.to}/agentes-runner.mjs`)).toBe(false);
  expect(readdirSync(`${pc.to}/bin`)).toEqual(["dougbot-runner"]);
  expect(lstatSync(`${pc.to}/bin/dougbot-runner`).isFile()).toBe(true);
  expect(readFileSync(`${pc.to}/bin/dougbot-runner`, "utf8")).toBe(
    launcherText(pc.to, RUNTIME, `${pc.to}/dougbot-runner.mjs`),
  );
  // The agents' checkout borrows the cache at its new place.
  expect(readFileSync(pc.alternates, "utf8")).toBe(`${pc.to}/git-cache/acme.git/objects\n`);
  expect(pc.lines.join("\n")).toContain(`Moved ${pc.from} to ${pc.to} (1 checkouts follow it).`);
});

test("a Mac runner under the earlier names: booted out, moved, its plist gone", () => {
  const pc = earlier("darwin");
  const named = pc.move();
  expect(named.names.launchdLabel).toBe("app.dougbot.runner");
  expect(named.launch.home).toBe(pc.to);
  expect(pc.calls).toEqual([
    "launchctl print gui/501/chat.agentes.runner",
    "launchctl bootout gui/501/chat.agentes.runner",
  ]);
  expect(existsSync(pc.file)).toBe(false);
  expect(existsSync(`${pc.to}/dougbot-runner.mjs`)).toBe(true);
});

test("the other app's service under the earlier names is never touched", () => {
  const pc = earlier();
  // A runner of an earlier version: the same unit name, a home of its own.
  const theirs = {
    runtime: RUNTIME,
    script: "/opt/agentes-chat/agentes-runner.mjs",
    home: `${pc.osHome}/.agentes-chat`,
  };
  const text = systemdUnit(theirs, ["start"], LEGACY_NAMES);
  writeFileSync(pc.file, text);
  const named = pc.move();
  expect(pc.calls).toEqual([]);
  expect(readFileSync(pc.file, "utf8")).toBe(text);
  expect(pc.lines.join("\n")).not.toContain("Removed the service");
  // This runner's own home still moves: nothing runs from it.
  expect(named.launch.home).toBe(pc.to);
});

test("--when-idle with the earlier service running: the runner keeps its names this time", () => {
  const pc = earlier();
  const named = pc.move({ whenIdle: true });
  expect(named.names).toBe(LEGACY_NAMES);
  expect(named.launch.home).toBe(pc.from);
  expect(pc.calls).toEqual(["systemctl --user is-active --quiet agentes-runner"]);
  expect(existsSync(pc.file)).toBe(true);
  expect(existsSync(`${pc.from}/agentes-runner.mjs`)).toBe(true);
  expect(pc.lines.join("\n")).toContain("keeps its earlier names for now");
  // Stopped: nothing to interrupt, so it moves.
  pc.setActive(false);
  expect(pc.move({ whenIdle: true }).names.command).toBe("dougbot-runner");
});

test("a home something still runs from stays, and the service it stopped starts again", () => {
  const pc = earlier();
  // A background task outlives the service: nothing is stopped.
  const task = pc.move({ busy: () => "a background task still runs from x" });
  expect(task.names).toBe(LEGACY_NAMES);
  expect(pc.calls).toEqual(["systemctl --user is-active --quiet agentes-runner"]);
  // The runner never lets its lock go: stopped, waited for, then started again under its names.
  pc.calls.length = 0;
  const held = pc.move({ busy: (home) => `a runner still runs from ${home} (pid 4)` });
  expect(held.names).toBe(LEGACY_NAMES);
  expect(pc.calls).toEqual([
    "systemctl --user is-active --quiet agentes-runner",
    "systemctl --user stop agentes-runner",
    "systemctl --user start agentes-runner",
  ]);
  expect(existsSync(pc.from)).toBe(true);
  expect(existsSync(pc.file)).toBe(true);
});

test("moveHome: a rename, entries into a folder that is there, never over anything, desktop homes left in place", () => {
  const root = tempDir("home-");
  dirs.push(root);
  const from = path.join(root, "a");
  const to = path.join(root, "b");
  mkdirSync(path.join(from, "tasks"), { recursive: true });
  writeFileSync(path.join(from, "config.json"), "{}");
  // The desktop app's homes are already in DougBot's folder.
  mkdirSync(path.join(to, "orgs/o1"), { recursive: true });
  expect(moveHome(from, to)).toBeNull();
  expect(readdirSync(to).sort()).toEqual(["config.json", "orgs", "tasks"]);
  expect(existsSync(from)).toBe(false);

  // A name taken in the target: nothing moves.
  mkdirSync(path.join(from, "tasks"), { recursive: true });
  writeFileSync(path.join(from, "runner.log"), "x");
  expect(moveHome(from, to)).toBe(`${to} already has tasks`);
  expect(readdirSync(from).sort()).toEqual(["runner.log", "tasks"]);

  // A home that holds desktop apps' homes (`orgs`, the earlier app's): those stay, with their folder.
  const shared = path.join(root, "c");
  const next = path.join(root, "d");
  mkdirSync(path.join(shared, "orgs/theirs"), { recursive: true });
  writeFileSync(path.join(shared, "orgs/theirs/config.json"), '{ "managedBy": "desktop" }');
  writeFileSync(path.join(shared, "config.json"), "{}");
  expect(orgsMove(shared)).toBe(false);
  expect(moveHome(shared, next)).toBeNull();
  expect(readdirSync(shared)).toEqual(["orgs"]);
  expect(readdirSync(next)).toEqual(["config.json"]);

  // The server's own computer: its organizations' homes are its own, and go with it.
  const host = path.join(root, "g");
  mkdirSync(path.join(host, "orgs/o1"), { recursive: true });
  writeFileSync(path.join(host, "orgs/o1/config.json"), '{ "managedBy": "host" }');
  expect(orgsMove(host)).toBe(true);
  expect(moveHome(host, path.join(root, "h"))).toBeNull();
  expect(existsSync(host)).toBe(false);
  expect(existsSync(path.join(root, "h/orgs/o1/config.json"))).toBe(true);

  // A link is no home of its own.
  symlinkSync(next, path.join(root, "e"));
  expect(moveHome(path.join(root, "e"), path.join(root, "f"))).toContain("isn't a folder of its own");
});

test("homeBusy: the runner's lock, a background task, a browser profile in use", () => {
  const home = tempDir("busy-");
  dirs.push(home);
  const alive = (pid: number) => pid === 42;
  expect(homeBusy(home, alive)).toBeNull();
  writeFileSync(path.join(home, "runner.lock"), JSON.stringify({ pid: 41, mode: "start", startedAt: "x" }));
  expect(homeBusy(home, alive)).toBeNull();
  writeFileSync(path.join(home, "runner.lock"), JSON.stringify({ pid: 42, mode: "start", startedAt: "x" }));
  expect(homeBusy(home, alive)).toStartWith("a runner still runs from");
  writeFileSync(path.join(home, "runner.lock"), JSON.stringify({ pid: 1, mode: "start", startedAt: "x" }));
  const task = path.join(home, "tasks/t1");
  mkdirSync(task, { recursive: true });
  writeFileSync(path.join(task, "child.pid"), "42\n");
  expect(homeBusy(home, alive)).toBe(`a background task still runs from ${task}`);
  writeFileSync(path.join(task, "exit.json"), "{}");
  expect(homeBusy(home, alive)).toBeNull();
  const profile = path.join(home, "browser/profiles/ana");
  mkdirSync(profile, { recursive: true });
  symlinkSync("host-42", path.join(profile, "SingletonLock"));
  expect(homeBusy(home, alive)).toBe(`a browser still has ${profile} open`);
  rmSync(path.join(profile, "SingletonLock"));
  // An organization's runner of the server's own computer, which stops a moment after it.
  const org = path.join(home, "orgs/o1");
  mkdirSync(org, { recursive: true });
  writeFileSync(path.join(org, "config.json"), '{ "managedBy": "host" }');
  writeFileSync(path.join(org, "runner.lock"), JSON.stringify({ pid: 42, mode: "start", startedAt: "x" }));
  expect(homeBusy(home, alive)).toBe(`a runner still runs from ${org} (pid 42)`);
  // A desktop app's home there stays where it is: its runner is no reason to wait.
  writeFileSync(path.join(org, "config.json"), '{ "managedBy": "desktop" }');
  expect(homeBusy(home, alive)).toBeNull();
});

test("renameRunnerFiles: the newest file wins, a launcher of someone else's stays", () => {
  const home = tempDir("files-");
  dirs.push(home);
  mkdirSync(path.join(home, "bin"));
  writeFileSync(path.join(home, "agentes-runner.mjs"), "old");
  writeFileSync(path.join(home, "dougbot-runner.mjs"), "new");
  // Not the installer's launcher for this home.
  writeFileSync(path.join(home, "bin/agentes-runner"), "#!/bin/sh\nexec /elsewhere\n");
  expect(renameRunnerFiles(home, RUNTIME, path.join(home, "agentes-runner.mjs"))).toBe(
    path.join(home, "dougbot-runner.mjs"),
  );
  expect(readdirSync(home).sort()).toEqual(["bin", "dougbot-runner.mjs"]);
  expect(readFileSync(path.join(home, "dougbot-runner.mjs"), "utf8")).toBe("new");
  expect(readdirSync(path.join(home, "bin")).sort()).toEqual(["agentes-runner", "dougbot-runner"]);
  // A compiled runner (no script) or a script outside the home keeps its file.
  expect(renameRunnerFiles(home, RUNTIME, "/opt/x/agentes-runner.mjs")).toBe("/opt/x/agentes-runner.mjs");
});

test("repointAlternates: only lines under the old home, never through a link, never inside the old home", () => {
  const root = tempDir("alt-");
  dirs.push(root);
  const from = path.join(root, ".agentes-runner");
  const to = path.join(root, ".dougbot-runner");
  const a = path.join(root, "w/x/.git/objects/info/alternates");
  mkdirSync(path.dirname(a), { recursive: true });
  writeFileSync(a, `${from}/git-cache/r.git/objects\n/srv/other/objects\n${from}-2/objects\n`);
  symlinkSync(path.join(root, "w"), path.join(root, "link"));
  expect(repointAlternates([path.join(root, "w"), path.join(root, "link"), from], from, to)).toEqual([a]);
  expect(readFileSync(a, "utf8")).toBe(`${to}/git-cache/r.git/objects\n/srv/other/objects\n${from}-2/objects\n`);
  expect(swapRoot(`${from}-2/x`, from, to)).toBe(`${from}-2/x`);
});
