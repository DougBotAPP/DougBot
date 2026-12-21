import { type Dirent, existsSync, lstatSync } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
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

async function projectsIn(roots: string[]): Promise<string[]> {
  const found = new Set<string>();
  let looked = 0;
  let level = [...new Set(roots)];
  for (let depth = 0; depth <= DEPTH && level.length > 0; depth++) {
    const next: string[] = [];
    for (const dir of level) {
      if (found.size >= MISSION_GIT_LIMITS.projects || looked >= LOOKED_MAX) return [...found];
      looked++;
      if (isProject(dir)) {
        found.add(dir);
        continue;
      }
      if (depth === DEPTH) continue;
      let inside: Dirent[] = [];
      try {
        inside = await readdir(dir, { withFileTypes: true });
      } catch {}
      for (const entry of inside) {
        // A link is never followed: what it points at may be outside what was allowed.
        if (!entry.isDirectory() || entry.name.startsWith(".") || SKIP.has(entry.name)) continue;
        next.push(path.join(dir, entry.name));
      }
    }
    level = next;
  }
  return [...found];
}

async function describe(dir: string): Promise<LocalProject> {
  const [branch, remote] = await Promise.all([
    line(dir, ["symbolic-ref", "--short", "-q", "HEAD"]),
    line(dir, ["config", "--get", "remote.origin.url"]),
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
  // A handful at a time: a folder with a hundred projects doesn't start two hundred programs at once.
  for (let i = 0; i < dirs.length; i += 8) out.push(...(await Promise.all(dirs.slice(i, i + 8).map(describe))));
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
