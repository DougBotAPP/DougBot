/**
 * DougBot's runner homes out of the folder it shared with the agentes.chat app. Both apps ran every home in
 * `~/.agentes-runner/orgs`, so with both on one computer the one that opened first ran the other's workspaces too, with
 * its own runner and under its own name in the system (issue #527). DougBot's homes now live in `~/.dougbot-runner/orgs`
 * (`paths.ts`), and the ones it had in the shared folder move there.
 *
 * Which ones is decided once, on the first start that finds no plan (`runner-homes-moved.json` in the app's data folder),
 * so a home the agentes.chat app pairs later for a server both apps open is never taken. A home is DougBot's by the
 * server its config names. An unknown or shared server never proves ownership, even without the other app installed.
 * A local port can be reused by a new install. Only a recognized older DougBot server can claim its old host homes.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { validHomeId } from "./ids";
import {
  agentesAppConfigDir,
  appConfigDir,
  appDataDir,
  homeDir,
  orgsRoot,
  serverFolder,
  sharedOrgsRoot,
} from "./paths";
import { movedServerTo } from "./server-folder-move";
import { CLOUD_SERVER, isLoopback, originOf } from "./servers";

/** The homes still to move, in the app's data folder; written once with all of them, then as they move. */
export const PLAN_FILE = "runner-homes-moved.json";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

/** The servers an app opens, from the `servers.json` in its config folder; none when there is none. */
export function listedServers(configDir: string): string[] {
  const file = readJson(join(configDir, "servers.json"));
  const servers = isRecord(file) && Array.isArray(file.servers) ? file.servers : [];
  return servers.map((s) => (typeof s === "string" ? originOf(s) : null)).filter((s): s is string => s !== null);
}

export interface Owners {
  /** The servers DougBot opens, and the server here's loopback address while it runs. */
  dougbot: readonly string[];
  /** The servers the agentes.chat app opens. */
  agentes: readonly string[];
}

const under = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

/** Whether a home pointing at `server` (its config's) is DougBot's. */
export function dougbotServer(server: unknown, owners: Owners): boolean {
  const origin = typeof server === "string" ? originOf(server) : null;
  if (!origin || owners.agentes.includes(origin)) return false;
  const host = new URL(origin).hostname;
  if (under(host, "agentes.chat")) return false;
  return owners.dougbot.includes(origin) || under(host, new URL(CLOUD_SERVER).hostname);
}

/** The ids of DougBot's homes in `shared`: signed in (a `config.json`) and of a DougBot server. */
export function dougbotHomes(shared: string, owners: Owners): string[] {
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(shared, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && validHomeId(e.name))
    .filter((e) => {
      const config = readJson(join(shared, e.name, "config.json"));
      return isRecord(config) && dougbotServer(config.server, owners);
    })
    .map((e) => e.name)
    .sort();
}

let thisBoot: string | undefined;

/** This boot of the computer, as the system names it; "" where it doesn't say (as the runner's `bootId`). */
function bootId(): string {
  if (thisBoot === undefined) {
    try {
      thisBoot =
        process.platform === "linux"
          ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
          : process.platform === "darwin"
            ? execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
                encoding: "utf8",
                stdio: ["ignore", "pipe", "ignore"],
              }).trim()
            : "";
    } catch {
      thisBoot = "";
    }
  }
  return thisBoot;
}

/**
 * A runner runs in `dir` now: its `runner.lock` names a live process of this boot. A lock of an earlier boot, or whose
 * process is gone, is the runner's stale one (`lock.ts`).
 */
export function heldNow(dir: string, boot: string = bootId()): boolean {
  const lock = readJson(join(dir, "runner.lock"));
  if (!isRecord(lock) || typeof lock.pid !== "number" || !Number.isInteger(lock.pid) || lock.pid <= 0) return false;
  if (typeof lock.boot === "string" && lock.boot && boot && lock.boot !== boot) return false;
  try {
    process.kill(lock.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Moves the homes `ids` from `shared` to `target`; returns the ones still to move (their runner runs now, or the move
 * failed). A home already gone from `shared`, or whose id `target` has already, is done: nothing is overwritten.
 */
export function moveHomes(shared: string, target: string, ids: readonly string[], held = heldNow): string[] {
  const waiting: string[] = [];
  for (const id of ids) {
    if (!validHomeId(id)) continue;
    const from = join(shared, id);
    const to = join(target, id);
    if (!existsSync(from) || existsSync(to)) continue;
    if (held(from)) {
      waiting.push(id);
      continue;
    }
    try {
      mkdirSync(target, { recursive: true });
      if (process.platform !== "win32") chmodSync(target, 0o700);
      renameSync(from, to);
    } catch {
      waiting.push(id);
    }
  }
  return waiting;
}

/** The plan's homes, or null when there is no plan yet. */
function readPlan(file: string): string[] | null {
  const plan = readJson(file);
  if (!isRecord(plan) || !Array.isArray(plan.pending)) return null;
  return plan.pending.filter((id): id is string => typeof id === "string" && validHomeId(id));
}

function writePlan(file: string, pending: readonly string[]): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ pending }));
  } catch {
    // The next try plans again.
  }
}

/** Host-managed homes in `shared` belonging to DougBot's own local server (`ownServer`), even after initial planning. */
function ownHostHomes(shared: string, ownServer: string | null): string[] {
  const ownOrigin = ownServer ? originOf(ownServer) : null;
  if (!ownOrigin) return [];
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(shared, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && validHomeId(e.name))
    .filter((e) => {
      const config = readJson(join(shared, e.name, "config.json"));
      return (
        isRecord(config) &&
        config.managedBy === "host" &&
        typeof config.server === "string" &&
        originOf(config.server) === ownOrigin
      );
    })
    .map((e) => e.name)
    .sort();
}

/**
 * Memoized steady-state key for completed (`moved === 0 && waiting === 0`) `moveDougBotHomes` runs,
 * avoiding 60s synchronous directory/JSON scans while neither the plan file nor the shared folder changed.
 */
let settledCache: { key: string; planSig: string; sharedSig: string } | null = null;

function pathSig(path: string): string {
  try {
    const st = statSync(path, { bigint: true });
    return `${st.ino}:${st.nlink}:${st.mtimeNs}:${st.ctimeNs}:${st.size}`;
  } catch {
    return "missing";
  }
}

/**
 * Moves DougBot's homes out of the shared folder (deciding which on the first call ever, `ownServer` the server here's
 * loopback address when it runs): how many moved now, and how many still wait for their runner to stop.
 */
export function moveDougBotHomes(ownServer: string | null): { moved: number; waiting: number } {
  const dataDir = appDataDir();
  const shared = sharedOrgsRoot();
  const file = join(dataDir, PLAN_FILE);
  const cacheKey = `${dataDir}\0${shared}\0${ownServer ?? ""}`;
  const planSig = pathSig(file);
  const sharedSig = pathSig(shared);
  if (
    settledCache &&
    settledCache.key === cacheKey &&
    settledCache.planSig === planSig &&
    settledCache.sharedSig === sharedSig
  ) {
    return { moved: 0, waiting: 0 };
  }
  const rememberSettled = () => {
    settledCache = { key: cacheKey, planSig: pathSig(file), sharedSig: pathSig(shared) };
    return { moved: 0, waiting: 0 };
  };
  let pending = readPlan(file);
  if (ownServer) {
    const folder = serverFolder();
    if (folder !== join(homeDir(), ".agentes") && !movedServerTo(folder)) ownServer = null;
  }
  if (pending?.length === 0 && !ownServer) return rememberSettled();
  const owners: Owners = {
    dougbot: listedServers(appConfigDir()).filter((origin) => !isLoopback(origin)),
    agentes: listedServers(agentesAppConfigDir()),
  };
  if (ownServer && !owners.agentes.includes(ownServer)) owners.dougbot = [...owners.dougbot, ownServer];
  else ownServer = null;
  if (pending === null) {
    pending = dougbotHomes(shared, owners);
    writePlan(file, pending);
  } else if (ownServer) {
    // If `startAll()` planned before the local server finished booting (`ownServer === null`), still pick up this
    // server's own `managedBy: "host"` homes once its loopback address is known.
    const extra = ownHostHomes(shared, ownServer).filter((id) => !pending?.includes(id));
    if (extra.length > 0) {
      pending = [...pending, ...extra].sort();
      writePlan(file, pending);
    }
  }
  if (pending.length === 0) return rememberSettled();
  // An old plan may predate the ownership checks, or an id may now name another server.
  const confirmed = new Set(dougbotHomes(shared, owners));
  const eligible = pending.filter((id) => confirmed.has(id));
  const waiting = moveHomes(shared, orgsRoot(), eligible);
  if (waiting.length !== pending.length) writePlan(file, waiting);
  const moved = eligible.filter((id) => !waiting.includes(id) && existsSync(join(orgsRoot(), id))).length;
  if (moved === 0 && waiting.length === 0) return rememberSettled();
  settledCache = null;
  return { moved, waiting: waiting.length };
}
