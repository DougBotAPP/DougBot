import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { lockedCache } from "../../runner/git";
import {
  borrowedObjects,
  CACHE_IDLE_MS,
  GONE_FOLDER_MS,
  goneServers,
  listProcesses,
  pruneGitCache,
} from "../../runner/leftovers";
import { removeDirs, tempDir } from "./helpers";

const dirs: string[] = [];
afterEach(() => removeDirs(dirs.splice(0)));
const temp = (name: string) => {
  const dir = realpathSync(tempDir(name));
  dirs.push(dir);
  return dir;
};

const SELF = 50;
const proc = (pid: number, cwd: string | null, more: { ppid?: number; uid?: number; started?: string } = {}) => ({
  pid,
  ppid: 1,
  uid: 1000,
  started: "1",
  cwd,
  ...more,
});

test("a detached server whose folder is gone is stopped after hours of it; everything else goes on", async () => {
  let now = 0;
  const killed: [number, string][] = [];
  let procs = [
    proc(SELF, "/runner"),
    proc(10, "/work/dev/app (deleted)"),
    // Its folder is there; not an agent's folder; another user's; a command of a turn still going.
    proc(11, "/work/dev/site"),
    proc(12, "/elsewhere/app (deleted)"),
    proc(13, "/work/dev/app (deleted)", { uid: 1001 }),
    proc(14, "/work/dev/app (deleted)", { ppid: SELF }),
    proc(15, "/work/dev/app (deleted)", { ppid: 14 }),
    // `/workshop` isn't under `/work`.
    proc(16, "/workshop/app (deleted)"),
  ];
  const look = goneServers({
    roots: () => ["/work"],
    uids: () => new Set([1000]),
    log: () => {},
    list: () => procs,
    kill: (pid, signal) => killed.push([pid, signal]),
    now: () => now,
    self: SELF,
    killAfterMs: 1,
  });
  expect(look()).toBe(0);
  now = GONE_FOLDER_MS - 1;
  expect(look()).toBe(0);
  // The pid used again by another process starts its own count.
  procs = procs.map((p) => (p.pid === 10 ? { ...p, started: "2" } : p));
  now = GONE_FOLDER_MS;
  expect(look()).toBe(0);
  now = GONE_FOLDER_MS * 2;
  expect(look()).toBe(1);
  await Bun.sleep(20);
  // Still there after the grace: killed.
  expect(killed).toEqual([
    [10, "SIGTERM"],
    [10, "SIGKILL"],
  ]);
});

test.skipIf(process.platform !== "linux")("the kernel's own word for a folder that is gone", async () => {
  const dir = path.join(temp("gone-"), "app");
  mkdirSync(dir);
  const child = spawn("sleep", ["30"], { cwd: dir, stdio: "ignore" });
  try {
    const mine = () => listProcesses().find((p) => p.pid === child.pid);
    for (let i = 0; i < 100 && mine()?.cwd !== dir; i++) await Bun.sleep(10);
    expect(mine()).toMatchObject({ cwd: dir, ppid: process.pid, uid: process.getuid?.() });
    rmSync(dir, { recursive: true });
    expect(mine()?.cwd).toBe(`${dir} (deleted)`);
  } finally {
    child.kill("SIGKILL");
  }
});

/** A cached repository last fetched `daysAgo`, with a commit a clone can borrow. */
function cached(root: string, repo: string, daysAgo: number) {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "pipe" });
  const src = temp("src-");
  git(src, "init", "-q", "-b", "main");
  writeFileSync(path.join(src, "a"), repo);
  git(src, "add", ".");
  git(src, "commit", "-q", "-m", "one");
  const dir = path.join(root, `${repo}.git`);
  mkdirSync(path.dirname(dir), { recursive: true });
  git(src, "clone", "-q", "--bare", src, dir);
  writeFileSync(path.join(dir, "FETCH_HEAD"), "");
  const at = (Date.now() - daysAgo * 86_400_000) / 1000;
  utimesSync(path.join(dir, "FETCH_HEAD"), at, at);
  return dir;
}

test.skipIf(process.platform === "win32")(
  "the git cache lets go of an old repository no checkout borrows from, and of nothing when it can't tell",
  async () => {
    const root = temp("cache-");
    const work = temp("work-");
    const unused = cached(root, "conn/acme/unused", 200);
    const used = cached(root, "conn/acme/used", 200);
    const recent = cached(root, "conn/acme/recent", 10);
    const deep = path.join(work, "dev", "copies", "of", "it");
    execFileSync("git", ["clone", "-q", "--reference", used, used, deep], { stdio: "pipe" });
    const log: string[] = [];
    const prune = (more: Partial<Parameters<typeof pruneGitCache>[0]> = {}) =>
      pruneGitCache({ root, checkouts: [work], locked: lockedCache, log: (l) => log.push(l), ...more });

    // A folder that can't be read, or none to read: nobody knows what is borrowed.
    expect(await prune({ borrowed: async () => null })).toEqual([]);
    expect(await prune({ checkouts: [path.join(work, "missing")] })).toEqual([]);
    expect(existsSync(unused)).toBe(true);
    // One fetched again while the folders were read stays.
    const busy = async (roots: string[]) => {
      utimesSync(path.join(unused, "FETCH_HEAD"), new Date(), new Date());
      return borrowedObjects(roots);
    };
    expect(await prune({ borrowed: busy })).toEqual([]);
    const old = new Date(Date.now() - CACHE_IDLE_MS - 1000);
    utimesSync(path.join(unused, "FETCH_HEAD"), old, old);

    expect(await prune()).toEqual(["conn/acme/unused.git"]);
    expect([unused, used, recent].map((d) => existsSync(d))).toEqual([false, true, true]);
    // The checkout that borrows is whole.
    execFileSync("git", ["fsck", "--full"], { cwd: deep, stdio: "pipe" });

    // Its last checkout gone, it goes too.
    rmSync(path.join(work, "dev"), { recursive: true });
    expect(await prune()).toEqual(["conn/acme/used.git"]);
  },
);
