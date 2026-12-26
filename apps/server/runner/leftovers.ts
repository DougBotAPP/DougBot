import { existsSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { execFile } from "./spawn";

/**
 * What agents leave behind on a computer that nothing can use again, and that nothing else takes away
 * (docs/adr/doug-0095-idle-cli-sessions-and-process-cleanup.md, addendum 2026-12-18): a dev server whose folder is
 * gone, and a cached repository no checkout borrows from. Anything that may still be of use stays.
 */

/** A server whose folder is gone is stopped when it has been so for this long: a build may put the folder back. */
export const GONE_FOLDER_MS = 6 * 3600_000;
const KILL_AFTER_MS = 10_000;

interface Proc {
  pid: number;
  ppid: number;
  uid: number;
  /** Its start time: a pid used again by another process isn't this one. */
  started: string;
  /** Its folder as the kernel names it (` (deleted)` after one that is gone), or null when it can't be read. */
  cwd: string | null;
}

function readProcStat(proc: string, pid: number | string): { state: string; ppid: number; started: string } | null {
  try {
    const stat = readFileSync(path.join(proc, String(pid), "stat"), "utf8");
    // After the parenthesized name, which may hold spaces.
    const close = stat.lastIndexOf(")");
    if (close === -1) return null;
    const fields = stat.slice(close + 2).split(" ");
    if (!fields[19]) return null;
    return { state: fields[0] ?? "", ppid: Number(fields[1]), started: fields[19] };
  } catch {
    return null;
  }
}

/** The computer's processes (`/proc`); none where there is no `/proc`. Optional `filterUids` skips unrelated UIDs before reading `stat`/`cwd`. */
export function listProcesses(proc = "/proc", filterUids?: ReadonlySet<number>): Proc[] {
  let names: string[];
  try {
    names = readdirSync(proc);
  } catch {
    return [];
  }
  const out: Proc[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const dir = path.join(proc, name);
      const uid = statSync(dir).uid;
      if (filterUids && !filterUids.has(uid)) continue;
      const st = readProcStat(proc, name);
      if (!st || st.state === "Z") continue;
      let cwd: string | null = null;
      try {
        cwd = readlinkSync(path.join(dir, "cwd"));
      } catch {
        // Another user's, or it has just ended.
      }
      out.push({ pid: Number(name), ppid: st.ppid, uid, started: st.started, cwd });
    } catch {
      // Process exited during scan.
    }
  }
  return out;
}

const GONE = " (deleted)";
const under = (root: string, p: string) => p.startsWith(root.endsWith("/") ? root : `${root}/`);

export interface GoneServersOptions {
  /** The agents' own folders: only a process that worked under one of them is looked at. */
  roots: () => string[];
  /** The users agents run as. */
  uids: () => Set<number>;
  log: (line: string) => void;
  list?: () => Proc[];
  proc?: string;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  now?: () => number;
  self?: number;
  killAfterMs?: number;
}

/**
 * Stops the detached processes whose folder was removed (a mission's worktree, a checkout an agent deleted): a dev
 * server there serves nothing. One under this runner is a turn or a command still going, which its own limits end.
 * Each call is one look; a process goes once it was found so for `GONE_FOLDER_MS`.
 */
export function goneServers(o: GoneServersOptions) {
  const since = new Map<string, number>();
  const kill = o.kill ?? ((pid, signal) => void process.kill(pid, signal));
  const procDir = o.proc ?? "/proc";
  const now = o.now ?? Date.now;
  const self = o.self ?? process.pid;
  const key = (p: Proc) => `${p.pid}:${p.started}`;
  const end = (p: Proc, signal: NodeJS.Signals) => {
    try {
      kill(p.pid, signal);
      return true;
    } catch {
      return false;
    }
  };
  /** Fast `/proc` scan: prefilters by UID and deleted `cwd` under `roots` before reading `stat` or lazily walking `ppid`. */
  const scanProc = (uids: ReadonlySet<number>, roots: readonly string[]): Proc[] => {
    if (uids.size === 0 || roots.length === 0) return [];
    let names: string[];
    try {
      names = readdirSync(procDir);
    } catch {
      return [];
    }
    const ppidCache = new Map<number, number>();
    const oursLazy = (pid: number, ppid: number): boolean => {
      if (pid === self) return true;
      const seen = new Set<number>([pid]);
      let cur = ppid;
      while (cur > 0 && !seen.has(cur)) {
        if (cur === self) return true;
        if (cur === 1) return false;
        seen.add(cur);
        let next = ppidCache.get(cur);
        if (next === undefined) {
          const st = readProcStat(procDir, cur);
          next = st ? st.ppid : 0;
          ppidCache.set(cur, next);
        }
        cur = next;
      }
      return false;
    };
    const matched: Proc[] = [];
    for (const name of names) {
      if (!/^\d+$/.test(name)) continue;
      const dir = path.join(procDir, name);
      let uid: number;
      try {
        uid = statSync(dir).uid;
      } catch {
        continue;
      }
      if (!uids.has(uid)) continue;
      let cwd: string;
      try {
        cwd = readlinkSync(path.join(dir, "cwd"));
      } catch {
        continue;
      }
      if (!cwd.endsWith(GONE) || !roots.some((root) => under(root, cwd))) continue;
      const st = readProcStat(procDir, name);
      if (!st || st.state === "Z") continue;
      const pid = Number(name);
      ppidCache.set(pid, st.ppid);
      if (oursLazy(pid, st.ppid)) continue;
      matched.push({ pid, ppid: st.ppid, uid, started: st.started, cwd });
    }
    return matched;
  };
  return (): number => {
    const uids = o.uids();
    const roots = o.roots();
    let found: Proc[];
    if (o.list) {
      const all = o.list();
      const byPid = new Map(all.map((p) => [p.pid, p]));
      const ours = (p: Proc) => {
        const seen = new Set<number>();
        for (let at: Proc | undefined = p; at && !seen.has(at.pid); at = byPid.get(at.ppid)) {
          if (at.pid === self) return true;
          seen.add(at.pid);
        }
        return false;
      };
      found = all.filter(
        (p) =>
          uids.has(p.uid) && p.cwd?.endsWith(GONE) && roots.some((root) => under(root, p.cwd as string)) && !ours(p),
      );
    } else {
      found = scanProc(uids, roots);
    }
    const keys = new Set(found.map(key));
    for (const k of since.keys()) if (!keys.has(k)) since.delete(k);
    const due = found.filter((p) => {
      const first = since.get(key(p));
      if (first === undefined) since.set(key(p), now());
      return first !== undefined && now() - first >= GONE_FOLDER_MS;
    });
    const ended = due.filter((p) => end(p, "SIGTERM"));
    if (ended.length === 0) return 0;
    o.log(`stopped ${ended.length} process(es) whose folder is gone: ${ended.map((p) => p.pid).join(", ")}`);
    const timer = setTimeout(() => {
      if (o.list) {
        const left = new Set(o.list().map(key));
        for (const p of ended) if (left.has(key(p))) end(p, "SIGKILL");
      } else {
        for (const p of ended) {
          const st = readProcStat(procDir, p.pid);
          if (st && st.state !== "Z" && st.started === p.started) end(p, "SIGKILL");
        }
      }
    }, o.killAfterMs ?? KILL_AFTER_MS);
    timer.unref?.();
    return ended.length;
  };
}

/** A cached repository is looked at once nobody has fetched into it for this long. */
export const CACHE_IDLE_MS = 90 * 24 * 3600_000;
const FIND_MS = 30 * 60_000;

/**
 * The `objects` folders that repositories under `roots` borrow from (`.git/objects/info/alternates`), each as the
 * repository wrote it; null when not every folder could be read, so nobody can say what is borrowed.
 */
export async function borrowedObjects(roots: string[], maxMs = FIND_MS): Promise<string[] | null> {
  const there = roots.filter((r) => existsSync(r));
  if (there.length === 0) return null;
  const found = await new Promise<string | null>((resolve) => {
    execFile(
      "find",
      ["-P", ...there, "-path", "*/objects/info/alternates", "-print0"],
      { encoding: "utf8", timeout: maxMs, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout) => resolve(err ? null : String(stdout)),
    );
  });
  if (found === null) return null;
  const out: string[] = [];
  for (const file of found.split("\0").filter(Boolean)) {
    try {
      out.push(...readFileSync(file, "utf8").split("\n").filter(Boolean));
    } catch {
      return null;
    }
  }
  return out;
}

/** The cached repositories, `<connection>/<owner>/<name>.git`. */
function cachedRepos(root: string): string[] {
  const dirs = (p: string) => {
    try {
      return readdirSync(p, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      return [];
    }
  };
  return dirs(root).flatMap((connection) =>
    dirs(path.join(root, connection)).flatMap((owner) =>
      dirs(path.join(root, connection, owner))
        .filter((name) => name.endsWith(".git"))
        .map((name) => `${connection}/${owner}/${name}`),
    ),
  );
}

/** When something was last fetched into a cached repository (`FETCH_HEAD`, written by every fetch). */
function lastFetch(dir: string): number {
  for (const file of ["FETCH_HEAD", "HEAD"]) {
    try {
      return statSync(path.join(dir, file)).mtimeMs;
    } catch {
      // Never fetched: when it was made.
    }
  }
  return Number.POSITIVE_INFINITY;
}

export interface PruneCacheOptions {
  /** The shared cache. */
  root: string;
  /** Everywhere an agent may keep a checkout. */
  checkouts: string[];
  /** Runs alone on one cached repository (`lockedCache`), so a fetch into it and its removal never meet. */
  locked: <T>(dir: string, fn: () => Promise<T>) => Promise<T>;
  log: (line: string) => void;
  now?: () => number;
  borrowed?: (roots: string[]) => Promise<string[] | null>;
}

/**
 * Removes the cached repositories nobody fetched into for `CACHE_IDLE_MS` and no checkout borrows from. A checkout
 * whose cache went would be broken for good, so when one folder can't be read nothing is removed. A clone always
 * fetches into the cache before it borrows, under the same lock, so one that began meanwhile keeps its repository.
 */
export async function pruneGitCache(o: PruneCacheOptions): Promise<string[]> {
  const now = o.now ?? Date.now;
  const idle = (repo: string) => now() - lastFetch(path.join(o.root, repo)) >= CACHE_IDLE_MS;
  const candidates = cachedRepos(o.root).filter(idle);
  if (candidates.length === 0) return [];
  const borrowed = await (o.borrowed ?? borrowedObjects)(o.checkouts);
  if (!borrowed) {
    o.log("the git cache stays as it is: not every checkout could be read");
    return [];
  }
  const removed: string[] = [];
  for (const repo of candidates) {
    // By its end: a link or a box may name the cache's folder another way.
    if (borrowed.some((b) => b.replace(/\/+$/, "").endsWith(`/${repo}/objects`))) continue;
    const dir = path.join(o.root, repo);
    await o.locked(dir, async () => {
      if (!idle(repo)) return;
      rmSync(dir, { recursive: true, force: true });
      removed.push(repo);
    });
  }
  if (removed.length) o.log(`removed ${removed.length} cached repositories no checkout uses: ${removed.join(", ")}`);
  return removed;
}
