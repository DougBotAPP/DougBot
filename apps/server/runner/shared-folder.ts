import { lstatSync, mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { ALL_AGENTS, type RunnerAccess } from "@dougbot/adapters/machine-protocol";
import { RUNNER_PRODUCT } from "./names";
import { type RunCommand, runSync } from "./service";
import { execFile } from "./spawn";

/**
 * The computer's shared folder (ADR 0115): one folder every agent on it reads and writes, for what several of them
 * need (a cloned repository, a downloaded dataset, a CLI in `bin/`) so each doesn't fetch it again.
 *
 * System mode: `/srv/agentes/shared`, root's, of the group `agentes-shared` every agent's user joins (setgid, so
 * what is made inside keeps the group), with default ACLs so files made there stay writable by the group whatever
 * the agent's umask. Root makes the folder and `bin/` once and never changes anything inside it: an agent may
 * have put a link anywhere there. On the server's own computer every organization's runner has a folder and a
 * group of its own, so nothing crosses between organizations.
 *
 * Single-user mode (every agent as the person's own user): `<workspace>/shared`, nothing more to it.
 */
export const SHARED_ROOT = `/srv/${RUNNER_PRODUCT}`;
export const SHARED_DIR = `${SHARED_ROOT}/shared`;
export const SHARED_GROUP = `${RUNNER_PRODUCT}-shared`;
/** Each agent's link to it, in its home (system mode): the shell, the desktop and its `bin/` go through it. */
export const SHARED_LINK = "shared";
/**
 * System mode: the env var holding the agent's shared `bin/`, which is never on its PATH. The runner's own launches
 * (`resolveCommand`) never look there either: a `claude` another agent put there would run with this agent's sign-in.
 */
export const SHARED_BIN_ENV = "DOUGBOT_SHARED_BIN";

export interface SharedSpec {
  path: string;
  /** System mode: the group of the agents' users. */
  group?: string;
}

/** On the server's own computer, each organization's runner's group: this and its `id8`. */
const ORG_SHARED_GROUP = `${RUNNER_PRODUCT}-sh-`;

/** System mode's folder and group; `id8` on the server's own computer (one per organization's runner). */
export const systemShared = (id8?: string): Required<SharedSpec> =>
  id8
    ? { path: `${SHARED_ROOT}/shared-${id8}`, group: `${ORG_SHARED_GROUP}${id8}` }
    : { path: SHARED_DIR, group: SHARED_GROUP };

/** Whether a group is one organization's runner's on the server's own computer (`systemShared` with an `id8`). */
export const isOrgSharedGroup = (name: string) => name.startsWith(ORG_SHARED_GROUP);

const ACL = "g:%g:rwx,d:g:%g:rwX,d:m::rwX,d:o::-";

/**
 * Makes system mode's folder as root: the group, the folder (2770, root and the group) with its ACLs, and `bin/`
 * where there is none (with a umask that leaves it the group's, never a chmod inside the folder). Without
 * `setfacl` (the `acl` package) it still works, but what an agent makes there is the group's to read only, until
 * it says otherwise (`chmod g+w`). Returns what went wrong, for the log; nothing when all is set.
 */
export function ensureSystemShared(spec: Required<SharedSpec>, run: RunCommand = runSync): string[] {
  const problems: string[] = [];
  const step = (file: string, args: string[]) => {
    const r = run(file, args);
    if (r.code !== 0) problems.push(`${file} failed (${r.code}): ${r.output.slice(0, 200)}`);
    return r.code === 0;
  };
  if (!step("groupadd", ["--system", "-f", spec.group])) return problems;
  if (!step("install", ["-d", "-m", "0755", "-o", "root", "-g", "root", path.dirname(spec.path)])) return problems;
  if (!step("install", ["-d", "-m", "2770", "-o", "root", "-g", spec.group, spec.path])) return problems;
  step("setfacl", ["-m", ACL.replaceAll("%g", spec.group), spec.path]);
  step("sh", ["-c", 'umask 007 && mkdir -p -- "$1"', "sh", path.join(spec.path, "bin")]);
  return problems;
}

/** How often what agents brought into system mode's folder is handed to the group (`shareAgentFiles`). */
export const SHARED_FIX_MS = 60_000;

/**
 * Entries the other agents can't change, emitted as NUL-delimited `<uid>\t<path>\0`: an entry not of the group,
 * a folder made elsewhere and moved in (no setgid bit, so no default ACL either), a file the group can't read
 * and write. The default ACL only covers what is created in place: `mv` keeps a file's mode and group, `cp`,
 * `tar` and `unzip` give it the source's mode. `-P` follows no link.
 */
const OWNERS_TO_FIX = [
  "d=$1 g=$2",
  'find -P "$d" \\( ! -group "$g" -o -type d ! -perm -2070 -o -type f ! -perm -060 \\) -printf "%U\\t%p\\0" 2>/dev/null; r=$?; [ "$r" -le 1 ]',
].join("\n");

/**
 * Run as the agent itself (whole-folder fallback): only the owner may chmod or chgrp a file, and as the agent a link
 * another agent swapped in can only reach what this agent could change anyway. `-h`: a link's own group, never its target's.
 */
export const OWN_FILES_FIX = [
  "d=$1 g=$2 a=$3 u=$(id -u)",
  'find -P "$d" -user "$u" ! -group "$g" -exec chgrp -h "$g" {} + 2>/dev/null',
  'find -P "$d" -user "$u" -type d ! -perm -2070 -exec chmod g+rwxs {} + -exec setfacl -m "$a" {} + 2>/dev/null',
  'find -P "$d" -user "$u" -type f ! -perm -060 -exec chmod g+rwX {} + 2>/dev/null',
  "exit 0",
].join("\n");

/**
 * Targeted owner fix reading NUL-delimited offending paths on stdin (`-P` + `-maxdepth 0` + `-user "$u"`), so each
 * agent touches only its own offending paths without re-walking the entire shared tree. Preserves symlink & UID TOCTOU safety.
 */
export const OWN_PATHS_FIX = [
  "g=$2 a=$3 u=$(id -u)",
  'xargs -0 -r sh -c \'g=$1 a=$2 u=$3; shift 3; find -P "$@" -maxdepth 0 -user "$u" ! -group "$g" -exec chgrp -h "$g" {} + 2>/dev/null; find -P "$@" -maxdepth 0 -user "$u" -type d ! -perm -2070 -exec chmod g+rwxs {} + -exec setfacl -m "$a" {} + 2>/dev/null; find -P "$@" -maxdepth 0 -user "$u" -type f ! -perm -060 -exec chmod g+rwX {} + 2>/dev/null; exit 0\' sh "$g" "$a" "$u"',
  "exit 0",
].join("\n");

const SHARE_CONCURRENCY = 4;

export type ExecAsync = (file: string, args: string[], input?: string) => Promise<{ stdout: string }>;

/**
 * System mode: every agent's files in the folder that the others couldn't change become the group's, read and
 * write, by the agent that owns them. Root lists the offending `(uid, path)` entries in a single pass; each owning
 * agent fixes only its own paths with bounded concurrency. Returns what went wrong, for the log.
 */
export async function shareAgentFiles(
  spec: Required<SharedSpec>,
  users: { user: string; uid: number }[],
  exec: ExecAsync = execFileAsync,
): Promise<string[]> {
  let raw: string;
  try {
    const { stdout } = await exec("nice", ["-n", "19", "sh", "-c", OWNERS_TO_FIX, "sh", spec.path, spec.group]);
    raw = stdout;
  } catch (err) {
    return [`couldn't list the shared folder: ${err instanceof Error ? err.message : String(err)}`];
  }
  const hasTargeted = raw.includes("\0") || raw.includes("\t");
  const pathsByUid = new Map<number, string[]>();
  const ownersOnly = new Set<number>();
  if (hasTargeted) {
    const prefix = spec.path.endsWith("/") ? spec.path : `${spec.path}/`;
    for (const rec of raw.split("\0")) {
      if (!rec) continue;
      const tab = rec.indexOf("\t");
      if (tab < 0) continue;
      const uid = Number(rec.slice(0, tab));
      const p = rec.slice(tab + 1);
      if (!Number.isInteger(uid) || (p !== spec.path && !p.startsWith(prefix))) continue;
      let list = pathsByUid.get(uid);
      if (!list) {
        list = [];
        pathsByUid.set(uid, list);
      }
      list.push(p);
    }
  } else {
    for (const line of raw.split("\n")) {
      if (!line) continue;
      ownersOnly.add(Number(line));
    }
  }

  const todo = users.filter((u) => (hasTargeted ? pathsByUid.has(u.uid) : ownersOnly.has(u.uid)));
  if (todo.length === 0) return [];

  const acl = ACL.replaceAll("%g", spec.group);
  const results: Array<string | null> = new Array(todo.length).fill(null);
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const i = cursor++;
      if (i >= todo.length) return;
      const u = todo[i] as { user: string; uid: number };
      const paths = hasTargeted ? pathsByUid.get(u.uid) : undefined;
      const script = paths ? OWN_PATHS_FIX : OWN_FILES_FIX;
      const fix = ["-n", "19", "/usr/sbin/runuser", "-u", u.user, "--", "sh", "-c", script, "sh"];
      try {
        await exec("nice", [...fix, spec.path, spec.group, acl], paths ? `${paths.join("\0")}\0` : undefined);
      } catch (err) {
        results[i] = `${u.user} couldn't share its files: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SHARE_CONCURRENCY, todo.length) }, () => worker()));
  return results.filter((p): p is string => p !== null);
}

/** Single-user mode's folder, made where missing. */
export function ensureSingleShared(workspaceReal: string): string {
  const dir = path.join(workspaceReal, "shared");
  mkdirSync(path.join(dir, "bin"), { recursive: true });
  return dir;
}

const groupFileCache = new Map<string, { stamp: string; groups: Map<string, Set<string>> }>();

function readGroupMembers(group: string, etc: string): Set<string> | null {
  const file = path.join(etc, "group");
  let stamp: string;
  try {
    const st = statSync(file);
    stamp = `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
  } catch {
    groupFileCache.delete(file);
    return null;
  }
  let cached = groupFileCache.get(file);
  if (!cached || cached.stamp !== stamp) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      groupFileCache.delete(file);
      return null;
    }
    const groups = new Map<string, Set<string>>();
    for (const line of text.split("\n")) {
      if (!line) continue;
      const fields = line.split(":");
      const name = fields[0];
      if (!name) continue;
      const raw = fields[3]?.trim() ?? "";
      groups.set(name, new Set(raw ? raw.split(",").filter(Boolean) : []));
    }
    cached = { stamp, groups };
    groupFileCache.set(file, cached);
  }
  return cached.groups.get(group) ?? null;
}

/**
 * An agent's user joins the shared folder (system mode, at its first request after the runner starts): the group,
 * for its next processes, and the link in its home, made as the agent itself (root never writes where the agent
 * may have put a link). A home that already has something by that name keeps it. Errors are the caller's to log.
 */
export function joinShared(
  user: string,
  home: string,
  spec: Required<SharedSpec>,
  run: RunCommand = runSync,
  etc = "/etc",
) {
  const problems: string[] = [];
  const members = readGroupMembers(spec.group, etc);
  if (!members?.has(user)) {
    const g = run("usermod", ["-aG", spec.group, user]);
    if (g.code !== 0) problems.push(`usermod failed (${g.code}): ${g.output.slice(0, 200)}`);
  }
  let hasLink = false;
  try {
    lstatSync(path.join(home, SHARED_LINK));
    hasLink = true;
  } catch {
    // Missing or unreadable parent: let runuser create the link as the agent.
  }
  if (!hasLink) {
    run("/usr/sbin/runuser", ["-u", user, "--", "ln", "-s", spec.path, path.join(home, SHARED_LINK)]);
  }
  return problems;
}

/**
 * `access` with the shared folder granted to every agent (ADR 0115), unless it already is. First, since the server
 * keeps only the first `ACCESS_LIMITS.folders` of a report.
 */
export function withShared(access: RunnerAccess, shared: string | null): RunnerAccess {
  if (!shared || (access.folders[0]?.path === shared && access.folders[0].agents.includes(ALL_AGENTS))) return access;
  return {
    ...access,
    folders: [{ path: shared, agents: [ALL_AGENTS] }, ...access.folders.filter((f) => f.path !== shared)],
  };
}

function execFileAsync(
  file: string,
  args: string[],
  input?: string,
  opts?: { timeout?: number },
): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    const cp = execFile(
      file,
      args,
      { maxBuffer: 64 * 1024 * 1024, ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
      (err, stdout) => {
        if (err) {
          if (stdout) (err as { stdout?: unknown }).stdout = String(stdout);
          reject(err);
        } else {
          resolve({ stdout: String(stdout) });
        }
      },
    );
    if (input !== undefined) {
      cp.stdin?.on("error", () => {});
      cp.stdin?.end(input);
    }
  });
}

/** How often the shared folder's size is measured: `du` walks every file there. */
export const SHARED_SIZE_MS = 3600_000;

/** `du -sk`'s total in GB (one decimal); null when it printed none. */
export function duGb(stdout: string): number | null {
  const kb = Number.parseInt(stdout.trim(), 10);
  return Number.isFinite(kb) ? Math.round((kb / 2 ** 20) * 10) / 10 : null;
}

/** The folder's size in GB, measured at the lowest priority; null where it can't be (Windows). */
export async function sharedSizeGb(dir: string): Promise<number | null> {
  if (process.platform === "win32") return null;
  try {
    const { stdout } = await execFileAsync("nice", ["-n", "19", "du", "-sk", dir], undefined, {
      timeout: 10 * 60_000,
    });
    return duGb(stdout);
  } catch (err) {
    // du exits 1 for what it couldn't read (another agent's private file) and still prints the total of the rest.
    const out = (err as { stdout?: unknown }).stdout;
    return typeof out === "string" ? duGb(out) : null;
  }
}
