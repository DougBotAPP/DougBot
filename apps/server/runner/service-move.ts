/**
 * Moving a runner installed under the earlier names to DougBot's (docs/adr/doug-0211-runner-names.md, continuing
 * doug-0206): its home `~/.agentes-runner` becomes `~/.dougbot-runner`, its file `dougbot-runner.mjs` and its
 * launcher `bin/dougbot-runner`. Only files: the services are `service.ts`'s, which calls these once the earlier
 * service, when it was this runner's, has stopped. Everything here is a rename, never a copy and delete, and never
 * over something already there; a home something still runs from stays where it is.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { readLock } from "./lock";
import { DOUGBOT_NAMES, LEGACY_NAMES } from "./names";

const alive = (pid: number) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

const isLink = (file: string) => {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
};

const read = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

/** Whether `target` is `root` or below it. */
export const inside = (root: string, target: string) => target === root || target.startsWith(`${root}${path.sep}`);

/** `p` with `from` at its start swapped for `to` (anything else as it is). */
export const swapRoot = (p: string, from: string, to: string) => (inside(from, p) ? to + p.slice(from.length) : p);

/** The folders right inside `dir`, none through a link. */
const folders = (dir: string) => {
  try {
    return readdirSync(dir)
      .map((name) => path.join(dir, name))
      .filter((p) => !isLink(p) && lstatSync(p).isDirectory());
  } catch {
    return [];
  }
};

/**
 * Whether `home/orgs` is this runner's own: the organizations' homes of the server's own computer (`host.ts`,
 * `managedBy: "host"`), which move with it. Anything else there is desktop apps' homes (the app of an earlier
 * version's, and
 * DougBot's from before it moved them, `apps/desktop/electron/main/runner-move.ts`), each with a runner of its own,
 * which stay where they are.
 */
export function orgsMove(home: string): boolean {
  return folders(path.join(home, "orgs")).every((org) => {
    const text = read(path.join(org, "config.json"));
    if (text === null) return true;
    try {
      return (JSON.parse(text) as { managedBy?: unknown }).managedBy === "host";
    } catch {
      return false;
    }
  });
}

/** The runner homes that move with `home`: itself and the organizations' homes it keeps (`orgsMove`). */
const movingHomes = (home: string) => [
  home,
  ...(orgsMove(home) ? folders(path.join(home, "orgs")) : []),
  ...folders(path.join(home, "host", "orgs")),
];

/**
 * Why nothing should move `home` now, or null: a runner holds its lock, a background task still runs from it (they
 * outlive the service, ADR 0029), or a browser still has a profile open in it; in it or in an organization's home it
 * keeps (`host.ts`, whose runners stop a few seconds after it).
 */
export function homeBusy(home: string, isAlive: (pid: number) => boolean = alive): string | null {
  for (const dir of movingHomes(home)) {
    const why = busyHere(dir, isAlive);
    if (why) return why;
  }
  return null;
}

function busyHere(home: string, isAlive: (pid: number) => boolean): string | null {
  const lock = readLock(home);
  if (lock && isAlive(lock.pid)) return `a runner still runs from ${home} (pid ${lock.pid})`;
  const tasks = path.join(home, "tasks");
  for (const id of existsSync(tasks) ? readdirSync(tasks) : []) {
    const dir = path.join(tasks, id);
    if (existsSync(path.join(dir, "exit.json"))) continue;
    const pid = Number(read(path.join(dir, "child.pid"))?.trim());
    if (isAlive(pid)) return `a background task still runs from ${dir}`;
  }
  // Chrome's profile lock is a link to `<host>-<pid>`.
  const look = (dir: string, depth: number): string | null => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return null;
    }
    for (const name of names) {
      const file = path.join(dir, name);
      if (name === "SingletonLock" && isLink(file)) {
        const [, pid] = /-(\d+)$/.exec(readlinkSync(file)) ?? [];
        if (isAlive(Number(pid))) return `a browser still has ${dir} open`;
      } else if (depth > 0 && !isLink(file)) {
        try {
          if (lstatSync(file).isDirectory()) {
            const found = look(file, depth - 1);
            if (found) return found;
          }
        } catch {}
      }
    }
    return null;
  };
  return look(path.join(home, "browser"), 3);
}

/**
 * Moves the home `from` to `to` by a rename. Where `to` is there already (the desktop app keeps its homes in
 * `~/.dougbot-runner/orgs`), or `from` holds desktop apps' homes that stay (`orgsMove`), each of `from`'s other
 * entries is renamed into it instead, only when none of them is there: nothing is ever written over. Returns why it
 * didn't, or null once moved.
 */
export function moveHome(from: string, to: string): string | null {
  if (isLink(from) || !existsSync(from)) return `${from} isn't a folder of its own`;
  if (isLink(to)) return `${to} is a link`;
  const all = readdirSync(from);
  const stays = all.includes("orgs") && !orgsMove(from) ? ["orgs"] : [];
  if (!existsSync(to) && stays.length === 0) {
    renameSync(from, to);
    return null;
  }
  const entries = all.filter((name) => !stays.includes(name));
  const taken = entries.filter((name) => existsSync(path.join(to, name)) || isLink(path.join(to, name)));
  if (taken.length > 0) return `${to} already has ${taken.join(", ")}`;
  mkdirSync(to, { recursive: true, mode: 0o700 });
  for (const name of entries) renameSync(path.join(from, name), path.join(to, name));
  if (stays.length === 0) rmdirSync(from);
  return null;
}

/** The configs of the runner homes in `home` (itself and its organizations'), for the agents' folders they name. */
export const homeConfigs = (home: string) => movingHomes(home).map((h) => path.join(h, "config.json"));

/** The launcher the installer writes (`install-script.ts`, `get_runner`): the home, then the runtime and the file. */
export function launcherText(home: string, runtime: string, bundle: string): string {
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  return `#!/bin/sh\nDOUGBOT_RUNNER_HOME=${q(home)}\nexport DOUGBOT_RUNNER_HOME\nexec ${q(runtime)} ${q(bundle)} "$@"\n`;
}

/**
 * The home's file and launcher under DougBot's names, after the home moved (or where it is): `script` renamed to
 * `dougbot-runner.mjs` when it is the earlier file in the home, `bin/dougbot-runner` written for it, and the earlier
 * launcher taken off when it ran this home's runner. Returns the file the service runs.
 */
export function renameRunnerFiles(home: string, runtime: string, script: string | undefined): string | undefined {
  let bundle = script;
  if (script && path.dirname(script) === home) {
    const next = path.join(home, DOUGBOT_NAMES.bundle);
    // The installer may have put the new file beside the earlier one: the newest wins, the earlier goes.
    if (path.basename(script) === LEGACY_NAMES.bundle) {
      if (existsSync(next)) rmSync(script, { force: true });
      else renameSync(script, next);
    } else if (path.basename(script) === DOUGBOT_NAMES.bundle) {
      rmSync(path.join(home, LEGACY_NAMES.bundle), { force: true });
    }
    bundle = next;
  }
  const bin = path.join(home, "bin");
  if (bundle && existsSync(bin)) {
    const launcher = path.join(bin, DOUGBOT_NAMES.command);
    // The installer made it a link to the earlier launcher: a file of its own now.
    rmSync(launcher, { force: true });
    writeFileSync(`${launcher}.new`, launcherText(home, runtime, bundle), { mode: 0o755 });
    renameSync(`${launcher}.new`, launcher);
    const before = path.join(bin, LEGACY_NAMES.command);
    const text = read(before);
    if (text?.startsWith("#!") && text.includes(LEGACY_NAMES.dir)) rmSync(before, { force: true });
  }
  return bundle;
}

/**
 * Agents' checkouts borrow the objects of the runner's cache in its home (`git.ts`, `--reference`), by its absolute
 * path in `objects/info/alternates`: with the home moved, those lines follow it. Looks through `roots` (the agents'
 * folders) a few levels down, never through a link. Returns the files changed.
 */
export function repointAlternates(roots: string[], from: string, to: string, depth = 5): string[] {
  const changed: string[] = [];
  let budget = 50_000;
  const visit = (dir: string, left: number) => {
    if (budget-- <= 0) return;
    const file = path.join(dir, "objects", "info", "alternates");
    const text = read(file);
    if (text !== null) {
      const lines = text.split("\n").map((line) => swapRoot(line, from, to));
      const next = lines.join("\n");
      if (next !== text) {
        writeFileSync(`${file}.new`, next);
        renameSync(`${file}.new`, file);
        changed.push(file);
      }
    }
    if (left <= 0) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name === "node_modules" || name === "objects") continue;
      const sub = path.join(dir, name);
      try {
        if (!isLink(sub) && lstatSync(sub).isDirectory()) visit(sub, left - 1);
      } catch {}
    }
  };
  for (const root of new Set(roots)) if (root && !inside(from, root)) visit(root, depth);
  return changed;
}

/** The home a terminal install under the earlier names has, and the one it moves to, in `osHome`. */
export const legacyHomes = (osHome: string = os.homedir()) => ({
  from: path.join(osHome, LEGACY_NAMES.dir),
  to: path.join(osHome, DOUGBOT_NAMES.dir),
});
