import { type Dirent, existsSync, lstatSync } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { type LocalProject, MISSION_GIT_LIMITS, type MissionLand } from "@dougbot/adapters/machine-protocol";
import { RunnerError } from "./errors";
import { githubRepoOf } from "./git";
import { HARDENED_GIT_ARGS } from "./git-guard";
import { commonDir, git, gitWhy, repoRoot } from "./mission-worktree";
import { isInside } from "./paths";

/**
 * Projects in the folders of the computer its owner allowed for an agent
 * (docs/adr/doug-0220-local-folder-and-cli.md): which there are, and the mission's branch brought into the person's
 * own checkout when they ask. The runner's own git, as `mission.git`'s: no hook, filter or helper of a project runs.
 */

/** How far below an allowed folder a project is looked for (`~/projects/<client>/<project>`). */
const DEPTH = 3;
/** Folders looked into at most: an allowed folder can be somebody's whole disk of files. */
const LOOKED_MAX = 4000;
const SKIP = new Set(["node_modules", "vendor", "dist", "build", "target", "venv", "Library", "AppData"]);

const quiet = (dir: string, args: string[]) =>
  git(dir, [...HARDENED_GIT_ARGS, "-c", "core.quotepath=off", ...args], {
    env: { GIT_OPTIONAL_LOCKS: "0" },
    timeoutMs: 60_000,
  });
const line = async (dir: string, args: string[]) => {
  const r = await quiet(dir, args);
  return r.code === 0 ? r.stdout.trim() : "";
};

/** A folder with a `.git` folder of its own. A linked worktree's is a file: its git dir is somewhere else. */
const isProject = (dir: string) => {
  try {
    return lstatSync(path.join(dir, ".git")).isDirectory();
  } catch {
    return false;
  }
};

const BFS_CONCURRENCY = 32;
const DESCRIBE_CONCURRENCY = 32;

const isProjectAsync = (dir: string) =>
  lstat(path.join(dir, ".git")).then(
    (s) => s.isDirectory(),
    () => false,
  );

async function projectsIn(roots: string[]): Promise<string[]> {
  const found = new Set<string>();
  let looked = 0;
  let level = [...new Set(roots)];
  for (let depth = 0; depth <= DEPTH && level.length > 0; depth++) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += BFS_CONCURRENCY) {
      if (found.size >= MISSION_GIT_LIMITS.projects || looked >= LOOKED_MAX) return [...found];
      const budget = LOOKED_MAX - looked;
      const batch = level.slice(i, i + Math.min(BFS_CONCURRENCY, budget));
      const scanned = await Promise.all(
        batch.map(async (dir) => {
          if (await isProjectAsync(dir)) return { dir, project: true as const, children: [] as string[] };
          if (depth === DEPTH) return { dir, project: false as const, children: [] as string[] };
          let inside: Dirent[] = [];
          try {
            inside = await readdir(dir, { withFileTypes: true });
          } catch {}
          const children: string[] = [];
          for (const entry of inside) {
            // A link is never followed: what it points at may be outside what was allowed.
            if (!entry.isDirectory() || entry.name.startsWith(".") || SKIP.has(entry.name)) continue;
            children.push(path.join(dir, entry.name));
          }
          return { dir, project: false as const, children };
        }),
      );
      for (const item of scanned) {
        if (found.size >= MISSION_GIT_LIMITS.projects || looked >= LOOKED_MAX) return [...found];
        looked++;
        if (item.project) found.add(item.dir);
        else if (item.children.length > 0) next.push(...item.children);
      }
    }
    level = next;
  }
  return [...found];
}

const HEX_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

/** Reads `.git/HEAD` directly; returns `null` to signal fallback to `git symbolic-ref`. */
async function readBranchFast(dir: string): Promise<string | null> {
  let raw: string;
  try {
    raw = (await readFile(path.join(dir, ".git", "HEAD"), "utf8")).trim();
  } catch {
    return null;
  }
  if (raw.startsWith("ref:")) {
    const target = raw.slice(4).trim();
    if (target.startsWith("refs/heads/") && target !== "refs/heads/.invalid") {
      return target.slice("refs/heads/".length);
    }
    return null;
  }
  if (HEX_SHA.test(raw)) return "";
  return null;
}

/** Reads `remote.origin.url` from `.git/config`; returns `null` to fall back to `git config` on includes or complex syntax. */
async function readOriginFast(dir: string): Promise<string | null> {
  if (process.env.GIT_CONFIG_GLOBAL || process.env.GIT_CONFIG_PARAMETERS || process.env.GIT_CONFIG_COUNT) {
    return null;
  }
  let content: string;
  try {
    content = await readFile(path.join(dir, ".git", "config"), "utf8");
  } catch {
    return null;
  }
  let inOrigin = false;
  let found = "";
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    if (trimmed.endsWith("\\")) return null;
    if (trimmed.startsWith("[")) {
      const close = trimmed.indexOf("]");
      if (close === -1) return null;
      const header = trimmed.slice(1, close).trim();
      const lower = header.toLowerCase();
      if (
        lower === "include" ||
        lower.startsWith("include ") ||
        lower.startsWith('include"') ||
        lower.startsWith("includeif") ||
        /^url(?:\s|")/i.test(header)
      ) {
        return null;
      }
      const after = trimmed.slice(close + 1).trim();
      if (after && !after.startsWith("#") && !after.startsWith(";")) return null;
      const secMatch = /^remote\s+"([^"]*)"$/i.exec(header);
      inOrigin = secMatch !== null && secMatch[1] === "origin";
      continue;
    }
    if (!inOrigin) {
      if (/^(?:worktreeconfig|refstorage)\s*=/i.test(trimmed)) return null;
      continue;
    }
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    if (trimmed.slice(0, eq).trim().toLowerCase() !== "url") continue;
    let val = trimmed.slice(eq + 1).trim();
    if (val.includes('"') || val.includes("\\")) {
      if (val.startsWith('"') && val.endsWith('"') && !val.slice(1, -1).includes('"') && !val.includes("\\")) {
        val = val.slice(1, -1);
      } else {
        return null;
      }
    } else {
      const commentIdx = val.search(/[#;]/);
      if (commentIdx !== -1) val = val.slice(0, commentIdx).trim();
    }
    // `git config --get` returns the last value for the key.
    found = val;
  }
  return found;
}

async function describe(dir: string): Promise<LocalProject> {
  const [fastBranch, fastRemote] = await Promise.all([readBranchFast(dir), readOriginFast(dir)]);
  const [branch, remote] = await Promise.all([
    fastBranch !== null ? fastBranch : line(dir, ["symbolic-ref", "--short", "-q", "HEAD"]),
    fastRemote !== null ? fastRemote : line(dir, ["config", "--get", "remote.origin.url"]),
  ]);
  return { path: dir, name: path.basename(dir), branch, repo: githubRepoOf(remote) };
}

/** `mission.git` `projects`: all of them, or the one `at` is in (none when no allowed folder holds it). */
export async function localProjects(grants: string[], at?: unknown): Promise<LocalProject[]> {
  if (typeof at === "string" && at) {
    const real = path.isAbsolute(at) ? await realpath(at).catch(() => null) : null;
    const root = real && grants.find((g) => isInside(g, real));
    if (!real || !root) return [];
    for (let dir = real; isInside(root, dir); dir = path.dirname(dir)) {
      if (isProject(dir)) {
        const status = await quiet(dir, ["status", "--porcelain", "--untracked-files=normal"]);
        const loose = status.stdout.split("\n").filter(Boolean).length;
        return [{ ...(await describe(dir)), ...(status.code === 0 ? { loose } : {}) }];
      }
      if (dir === root || dir === path.dirname(dir)) break;
    }
    return [];
  }
  const dirs = await projectsIn(grants);
  const out: LocalProject[] = [];
  for (let i = 0; i < dirs.length; i += DESCRIBE_CONCURRENCY) {
    out.push(...(await Promise.all(dirs.slice(i, i + DESCRIBE_CONCURRENCY).map(describe))));
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** `changes`' `project`: the branch the person has there now, and whether it holds the mission's commits. */
export async function projectNow(folder: string, grants: string[] | undefined, project: string, dir: string) {
  const root = await repoRoot(folder, project, grants).catch(() => null);
  if (!root) return { branch: "", landed: false };
  const [branch, tip] = await Promise.all([
    line(root, ["symbolic-ref", "--short", "-q", "HEAD"]),
    line(dir, ["rev-parse", "HEAD"]),
  ]);
  const landed = tip !== "" && (await quiet(root, ["merge-base", "--is-ancestor", tip, "HEAD"])).code === 0;
  return { branch, landed };
}

/** What git leaves in a checkout in the middle of something of the person's. */
const IN_PROGRESS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "BISECT_LOG"];

/**
 * `mission.git` `land`: the mission's branch merged into what the person has checked out, by a person's press. Their
 * own changes are never written over (git refuses, and says which files), nothing of theirs in the middle is
 * touched, and a conflict is taken back whole.
 */
export async function landBranch(
  folder: string,
  grants: string[] | undefined,
  dir: string | null,
  req: { project: string; branch: string },
): Promise<MissionLand> {
  const root = await repoRoot(folder, req.project, grants);
  if (dir) {
    if ((await commonDir(root)) !== (await commonDir(dir))) {
      throw new RunnerError("bad_request", "The mission's folder is not a copy of this project");
    }
    const on = await line(dir, ["symbolic-ref", "--short", "-q", "HEAD"]);
    if (!on || on !== req.branch) throw new RunnerError("stale", `The mission's folder is on ${on || "no branch"}`);
  }
  // Only a mission's own branch, whoever asks.
  const ref = `refs/heads/${req.branch}`;
  if (!/^agentes\/[0-9a-z]+\/\S+$/.test(req.branch) || !(await line(root, ["rev-parse", "--verify", "-q", ref]))) {
    throw new RunnerError("not_found", `The branch ${req.branch} isn't in this project`);
  }
  const branch = await line(root, ["symbolic-ref", "--short", "-q", "HEAD"]);
  if (!branch) return { state: "no_branch", branch: "", files: [] };
  const gitDir = path.resolve(root, (await line(root, ["rev-parse", "--git-dir"])) || ".git");
  if (IN_PROGRESS.some((name) => existsSync(path.join(gitDir, name)))) {
    return { state: "in_progress", branch, files: [] };
  }
  if ((await quiet(root, ["merge-base", "--is-ancestor", ref, "HEAD"])).code === 0) {
    return { state: "already", branch, files: [] };
  }
  // The person's own name on a merge commit; a computer with none still merges.
  const known = await line(root, ["config", "--get", "user.email"]);
  const who = known ? [] : ["-c", "user.name=DougBot", "-c", "user.email=dougbot@localhost"];
  const merge = await quiet(root, [
    ...who,
    "merge",
    "--ff",
    "--no-edit",
    "--no-verify",
    "--no-gpg-sign",
    "--no-autostash",
    "--no-stat",
    ref,
  ]);
  if (merge.code === 0) return { state: "landed", branch, files: [] };
  const unmerged = (await quiet(root, ["diff", "--name-only", "--diff-filter=U", "-z"])).stdout
    .split("\0")
    .filter(Boolean);
  if (existsSync(path.join(gitDir, "MERGE_HEAD"))) {
    const back = await quiet(root, ["merge", "--abort"]);
    if (back.code !== 0) throw new RunnerError("bad_request", gitWhy(back, "git couldn't take the merge back"));
    if (unmerged.length > 0) return { state: "conflict", branch, files: unmerged };
  }
  const said = `${merge.stderr}\n${merge.stdout}`;
  if (/would be overwritten by merge/.test(said)) {
    // git names them, one per line, after a tab.
    const files = said.split("\n").flatMap((l) => (l.startsWith("\t") ? [l.trim()] : []));
    return { state: "local_changes", branch, files };
  }
  throw new RunnerError("bad_request", gitWhy(merge, "git couldn't bring the work into the folder"));
}
