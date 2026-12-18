import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isBunfsPath, isCompiled, selfCommand } from "../../runner/launch";
import { acquireLock, bootId, LOCK_FILE, pidNamespace, processStartedAt, readLock } from "../../runner/lock";
import { LEGACY_NAMES } from "../../runner/names";
import {
  launchdPlist,
  launchdPlistPath,
  removeOwnService,
  runsThisRunner,
  systemdUnit,
  systemdUnitPath,
  windowsTaskCommand,
} from "../../runner/service";
import { removeDirs, tempDir } from "./helpers";

const dirs: string[] = [];
afterEach(() => removeDirs(dirs));

const same = (p: string) => p;

test("compiled: the entry is in Bun's embedded file system, missing, or the executable itself", () => {
  expect(isBunfsPath("/$bunfs/root/agentes-runner")).toBe(true);
  expect(isBunfsPath("B:/~BUN/root/agentes-runner.exe")).toBe(true);
  expect(isBunfsPath("B:\\~BUN\\root\\agentes-runner.exe")).toBe(true);
  expect(isBunfsPath("/home/me/.agentes-runner/agentes-runner.mjs")).toBe(false);
  expect(isBunfsPath(undefined)).toBe(false);

  const app = "/Applications/agentes.app/Contents/MacOS/agentes-runner";
  expect(isCompiled({ execPath: app, argv1: "/$bunfs/root/agentes-runner" }, same)).toBe(true);
  expect(isCompiled({ execPath: app, bunMain: "/$bunfs/root/main.js", argv1: "/whatever" }, same)).toBe(true);
  expect(isCompiled({ execPath: app }, same)).toBe(true);
  expect(isCompiled({ execPath: app, argv1: app }, same)).toBe(true);
  expect(selfCommand({ execPath: app, argv1: "/$bunfs/root/agentes-runner" }, same)).toEqual([app]);
});

test("bundled: the runtime plus the script (real path)", () => {
  const node = "/usr/bin/node";
  const script = "/home/me/.agentes-runner/agentes-runner.mjs";
  expect(isCompiled({ execPath: node, argv1: script }, same)).toBe(false);
  expect(selfCommand({ execPath: node, argv1: script }, same)).toEqual([node, script]);
  // A symlinked launcher resolves to the script it points at.
  const resolve = (p: string) => (p === "/usr/local/bin/agentes-runner.mjs" ? script : p);
  expect(selfCommand({ execPath: node, argv1: "/usr/local/bin/agentes-runner.mjs" }, resolve)).toEqual([node, script]);
  expect(selfCommand({ execPath: "/home/me/.bun/bin/bun", bunMain: script, argv1: script }, same)).toEqual([
    "/home/me/.bun/bin/bun",
    script,
  ]);
});

test("service files for a compiled runner name the executable alone", () => {
  const launch = { runtime: "/opt/agentes/agentes-runner", home: "/home/me/.agentes-runner" };
  expect(systemdUnit(launch)).toContain('ExecStart="/opt/agentes/agentes-runner" start\n');
  const plist = launchdPlist(launch);
  expect(plist).toContain(
    "<array>\n    <string>/opt/agentes/agentes-runner</string>\n    <string>start</string>\n  </array>",
  );
  expect(plist).not.toContain("<string></string>");
  expect(windowsTaskCommand({ ...launch, runtime: "C:\\agentes\\agentes-runner.exe" }).install).toContain(
    '/TR "\\"C:\\agentes\\agentes-runner.exe\\" start"',
  );
});

test("lock: one runner per home; a second one is refused, a stale lock is taken over", () => {
  const home = tempDir("home-");
  dirs.push(home);
  const first = acquireLock(home, "app");
  expect(first.ok).toBe(true);
  expect(readLock(home)).toMatchObject({ pid: process.pid, mode: "app" });

  // Another process (another pid) finds ours alive.
  const second = acquireLock(home, "start", { pid: process.pid + 100_000, alive: () => true });
  expect(second).toMatchObject({ ok: false, holder: { pid: process.pid, mode: "app" } });

  // Released: the file goes, and anyone can take it.
  if (first.ok) first.release();
  expect(existsSync(path.join(home, LOCK_FILE))).toBe(false);

  // A lock left by a process that is gone is stale.
  writeFileSync(path.join(home, LOCK_FILE), JSON.stringify({ pid: 4_000_000, mode: "start", startedAt: "x" }));
  const taken = acquireLock(home, "start", { alive: (pid) => pid === process.pid });
  expect(taken.ok).toBe(true);
  expect(JSON.parse(readFileSync(path.join(home, LOCK_FILE), "utf8")).pid).toBe(process.pid);

  // Releasing never removes a lock someone else took over meanwhile.
  writeFileSync(path.join(home, LOCK_FILE), JSON.stringify({ pid: 4_000_001, mode: "app", startedAt: "x" }));
  if (taken.ok) taken.release();
  expect(existsSync(path.join(home, LOCK_FILE))).toBe(true);
});

test("lock: one taken before the computer restarted is stale, whichever process has its pid now", () => {
  const home = tempDir("home-");
  dirs.push(home);
  const other = process.pid + 100_000;
  const left = (boot?: string, startedAt = new Date().toISOString()) =>
    writeFileSync(
      path.join(home, LOCK_FILE),
      JSON.stringify({ pid: other, mode: "start", startedAt, ...(boot ? { boot } : {}) }),
    );
  const alive = () => true;
  left("earlier-boot");
  const taken = acquireLock(home, "start", { alive, boot: "this-boot" });
  expect(taken.ok).toBe(true);
  expect(readLock(home)).toMatchObject({ pid: process.pid, boot: "this-boot" });
  // Taken in this boot, by a live process: held.
  left("this-boot");
  expect(acquireLock(home, "start", { alive, boot: "this-boot" })).toMatchObject({ ok: false, holder: { pid: other } });
  // An older version's lock doesn't say its boot: taken before the computer started, it's stale…
  left(undefined, "2000-01-01T00:00:00.000Z");
  expect(acquireLock(home, "start", { alive, boot: "this-boot" }).ok).toBe(true);
  // …and since, its pid decides.
  left();
  expect(acquireLock(home, "start", { alive, boot: "this-boot" }).ok).toBe(false);
  if (process.platform === "linux" || process.platform === "darwin") expect(bootId()).toMatch(/^[\w-]{8,}$/);
});

test("lock: one an earlier box wrote is stale though its pid is alive here; this namespace's live one is held", () => {
  const home = tempDir("home-");
  dirs.push(home);
  // Each box numbers its processes from 1: pid 18 of the box before is a live process of this one.
  const left = (over: Record<string, unknown>) =>
    writeFileSync(
      path.join(home, LOCK_FILE),
      JSON.stringify({ pid: 18, mode: "start", startedAt: new Date().toISOString(), boot: "this-boot", ...over }),
    );
  const here = { alive: () => true, boot: "this-boot", pidNs: "pid:[4026532900]", startedAt: () => null };
  const lines: string[] = [];
  left({ pidNs: "pid:[4026532111]" });
  const taken = acquireLock(home, "start", { ...here, log: (l) => lines.push(l) });
  expect(taken.ok).toBe(true);
  expect(readLock(home)).toMatchObject({ pid: process.pid, pidNs: "pid:[4026532900]" });
  expect(lines).toEqual([expect.stringContaining("lock of an earlier box (another PID namespace)")]);
  expect(lines[0]).toContain("taken");
  if (taken.ok) taken.release();

  // The same namespace, alive: held.
  left({ pidNs: "pid:[4026532900]" });
  expect(acquireLock(home, "start", here)).toMatchObject({ ok: false, holder: { pid: 18 } });

  // Another boot: still taken, whatever its namespace.
  left({ pidNs: "pid:[4026532900]", boot: "earlier-boot" });
  const again = acquireLock(home, "start", here);
  expect(again.ok).toBe(true);
  if (again.ok) again.release();

  // An older lock that doesn't say its namespace: its pid is now a process that started after it was written.
  left({ startedAt: new Date(Date.now() - 3_600_000).toISOString() });
  const later = acquireLock(home, "start", { ...here, startedAt: () => Date.now() - 60_000 });
  expect(later.ok).toBe(true);
  if (later.ok) later.release();
  // …and one whose process started before it was written is held.
  left({ startedAt: new Date(Date.now() - 60_000).toISOString() });
  expect(acquireLock(home, "start", { ...here, startedAt: () => Date.now() - 3_600_000 }).ok).toBe(false);

  if (process.platform === "linux") {
    expect(pidNamespace()).toMatch(/^pid:\[\d+\]$/);
    const started = processStartedAt(process.pid);
    expect(started).not.toBeNull();
    expect(Math.abs((started ?? 0) - (Date.now() - performance.now()))).toBeLessThan(10_000);
  }
});

test("lock: processes that try at the same moment, on a new home or a stale lock, get it once", async () => {
  const lock = path.join(import.meta.dir, "../../runner/lock.ts");
  const child = (home: string, at: number) =>
    Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { acquireLock } = await import(${JSON.stringify(lock)});
         while (Date.now() < ${at}) {}
         const r = acquireLock(${JSON.stringify(home)}, "server", { file: "server.lock" });
         await Bun.sleep(150);
         console.log(r.ok ? "ok" : "held");`,
      ],
      { stdout: "pipe" },
    );
  for (const stale of [false, true, false, true, false, true]) {
    const home = tempDir("race-");
    dirs.push(home);
    if (stale) {
      const gone = Bun.spawn(["true"]);
      await gone.exited;
      writeFileSync(path.join(home, "server.lock"), JSON.stringify({ pid: gone.pid, mode: "server", startedAt: "" }));
    }
    const at = Date.now() + 400;
    const outs = await Promise.all([child(home, at), child(home, at)].map((c) => new Response(c.stdout).text()));
    expect(outs.map((o) => o.trim()).sort()).toEqual(["held", "ok"]);
    expect(readdirSync(home)).toEqual(["server.lock"]);
  }
}, 30_000);

test("a runner removed from its workspace takes its own login service away; one not started by a service, nothing", () => {
  const home = tempDir("svc-");
  dirs.push(home);
  const plist = launchdPlistPath(home);
  mkdirSync(path.dirname(plist), { recursive: true });
  writeFileSync(plist, "<plist/>");
  const ran: string[][] = [];
  const run = (file: string, args: string[]) => {
    ran.push([file, ...args]);
    return { code: 0, output: "" };
  };
  // Started by the desktop app or a terminal: nothing to remove.
  expect(removeOwnService({ manager: undefined, home, platform: "darwin" }, run)).toBeNull();
  expect(existsSync(plist)).toBe(true);
  // launchd: the file goes, no bootout (the exit code already stops it coming back).
  expect(removeOwnService({ manager: "launchd", home, platform: "darwin" }, run)).toBe(plist);
  expect(existsSync(plist)).toBe(false);
  expect(ran).toEqual([]);
  expect(removeOwnService({ manager: "launchd", home, platform: "darwin" }, run)).toBeNull();
  // systemd's user unit: disabled, removed, reloaded.
  const unit = systemdUnitPath(home);
  mkdirSync(path.dirname(unit), { recursive: true });
  writeFileSync(unit, "[Unit]");
  expect(removeOwnService({ manager: "systemd", home, uid: 1000, platform: "linux" }, run)).toBe(unit);
  expect(existsSync(unit)).toBe(false);
  expect(ran).toEqual([
    ["systemctl", "--user", "disable", "dougbot-runner"],
    ["systemctl", "--user", "daemon-reload"],
  ]);

  // Under the earlier names (docs/adr/doug-0211-runner-names.md): only the service that runs this runner, from its
  // home; a runner of an earlier version, under the same names with a home of its own, is never touched.
  const mine = {
    runtime: "/usr/bin/bun",
    script: `${home}/.agentes-runner/agentes-runner.mjs`,
    home: `${home}/.agentes-runner`,
  };
  const theirs = { ...mine, script: `${home}/.agentes-chat/agentes-runner.mjs`, home: `${home}/.agentes-chat` };
  const legacyPlist = launchdPlistPath(home, LEGACY_NAMES.launchdLabel);
  writeFileSync(legacyPlist, launchdPlist(theirs, ["start"], LEGACY_NAMES));
  expect(removeOwnService({ manager: "launchd", home, platform: "darwin", launch: mine }, run)).toBeNull();
  expect(existsSync(legacyPlist)).toBe(true);
  writeFileSync(legacyPlist, launchdPlist(mine, ["start"], LEGACY_NAMES));
  expect(removeOwnService({ manager: "launchd", home, platform: "darwin", launch: mine }, run)).toBe(legacyPlist);
  expect(existsSync(legacyPlist)).toBe(false);
  const legacyUnit = systemdUnitPath(home, LEGACY_NAMES.command);
  writeFileSync(legacyUnit, systemdUnit(theirs, ["start"], LEGACY_NAMES));
  ran.length = 0;
  expect(removeOwnService({ manager: "systemd", home, uid: 1000, platform: "linux", launch: mine }, run)).toBeNull();
  expect(ran).toEqual([]);
  writeFileSync(legacyUnit, systemdUnit(mine, ["start"], LEGACY_NAMES));
  expect(removeOwnService({ manager: "systemd", home, uid: 1000, platform: "linux", launch: mine }, run)).toBe(
    legacyUnit,
  );
  expect(ran[0]).toEqual(["systemctl", "--user", "disable", "agentes-runner"]);
});

test("whether a service file runs this runner: its home and its file (or the file's twin under the other name)", () => {
  const mine = {
    runtime: "/usr/bin/bun",
    script: "/home/me/.agentes-runner/agentes-runner.mjs",
    home: "/home/me/.agentes-runner",
  };
  const moved = { ...mine, script: "/home/me/.agentes-runner/dougbot-runner.mjs" };
  for (const text of [systemdUnit(mine), launchdPlist(mine, ["start"])]) {
    expect(runsThisRunner(text, mine)).toBe(true);
    // A bundle renamed in the same folder is still this runner.
    expect(runsThisRunner(text, moved)).toBe(true);
    // Another home is another runner, whatever file it runs.
    expect(runsThisRunner(text, { ...mine, home: "/home/me/.agentes-chat" })).toBe(false);
    // The same home with a file somewhere else: not this runner's service.
    expect(runsThisRunner(text, { ...mine, script: "/opt/x/agentes-runner.mjs" })).toBe(false);
    // A home that only starts with this one's path.
    expect(runsThisRunner(text, { ...mine, home: "/home/me/.agentes-runner-2" })).toBe(false);
  }
});
