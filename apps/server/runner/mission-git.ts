import type { EventEmitter } from "node:events";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  isGitRepoName,
  isSha,
  type MachineReplies,
  MISSION_GIT_LIMITS,
  type MissionGitBase,
  type MissionGitChanges,
  type MissionGitCommit,
  type MissionGitDiff,
  type MissionGitFile,
  type MissionGitRequest,
} from "@dougbot/adapters/machine-protocol";
import { RunnerError } from "./errors";
import { checkProxy, credentialHelper, githubRepoOf, writeSecret } from "./git";
import {
  CONFIG_LIST_ARGS,
  HARDENED_GIT_ARGS,
  isGitInternalPath,
  unsafeConfigMessage,
  unsafeRepoConfig,
} from "./git-guard";
import { landBranch, localProjects, projectNow } from "./local-projects";
import { commitPathspecs, type GitResult, gitWhy } from "./mission-worktree";
import { isInside, normalizeRequestPath, resolveInWorkspace } from "./paths";
import { spawn } from "./spawn";

/**
 * `mission.git` (protocol 88, docs/adr/doug-0217-dev-area.md): the DEV area's reading of a mission's folder and what
 * a person does there. The runner's own git, hardened and with the repository's config checked first (`git-guard.ts`),
 * so no "commands" switch: no hook, filter or helper of the repository runs.
 */

export interface MissionGitContext {
  /** The agent's folder (a real path). */
  folder: string;
  agentId: string;
  /** The folders of the computer allowed for the agent (real paths). */
  grants?: string[];
  /** Where the agents' proxy credentials are kept; absent: nothing is pushed or pulled from here. */
  gitDir?: string;
  server?: string;
}

const READ_MS = 60_000;
const NETWORK_MS = 5 * 60_000;
/** A list of paths of a big change still fits; a patch asks for its own room. */
const LIST_MAX = 4_000_000;
/** The largest file a value is changed in. */
const EDIT_MAX = 2_000_000;

interface RunOptions {
  env?: Record<string, string>;
  ms?: number;
  /** Characters kept of the output; past it git is stopped and the answer is `cut`. */
  max?: number;
}

/** git with an argv (no shell), a deadline and a cap. Never throws on git's own failure. */
function run(cwd: string, args: string[], o: RunOptions = {}): Promise<GitResult & { cut: boolean }> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    const failed = (err: unknown) => ({
      code: null,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
      timedOut: false,
      cut: false,
    });
    try {
      child = spawn("git", [...HARDENED_GIT_ARGS, "-c", "core.quotepath=off", ...args], {
        cwd,
        env: {
          ...process.env,
          ...o.env,
          GIT_TERMINAL_PROMPT: "0",
          GCM_INTERACTIVE: "never",
          GIT_ASKPASS: "",
          SSH_ASKPASS: "",
          GIT_OPTIONAL_LOCKS: "0",
          LC_ALL: "C",
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      resolve(failed(err));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = "";
    let timedOut = false;
    let cut = false;
    const max = o.max ?? LIST_MAX;
    const kill = () => {
      try {
        child.kill("SIGKILL");
      } catch {}
    };
    child.stdout?.on("data", (d: Buffer) => {
      if (cut) return;
      chunks.push(d);
      size += d.length;
      if (size > max) {
        cut = true;
        kill();
      }
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString("utf8")).slice(-32_000);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, o.ms ?? READ_MS);
    let settled = false;
    const done = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(chunks).subarray(0, max).toString("utf8");
      resolve({ code: cut ? 0 : code, stdout, stderr, timedOut, cut });
    };
    const events = child as unknown as EventEmitter;
    events.on("error", (err: NodeJS.ErrnoException) => {
      stderr = err.code === "ENOENT" ? "git is not installed" : err.message;
      done(null);
    });
    events.on("close", (code: number | null) => done(code));
  });
}

async function must(cwd: string, args: string[], what: string, o?: RunOptions) {
  const r = await run(cwd, args, o);
  if (r.code !== 0) throw new RunnerError("bad_request", `${what}: ${gitWhy(r, "git failed")}`);
  return r;
}

const line = (r: GitResult) => (r.code === 0 ? r.stdout.trim() : "");

const CONFIG_LIST_VALUES_ARGS = CONFIG_LIST_ARGS.filter((a) => a !== "--name-only");

interface InspectedFolder {
  dir: string;
  indexPath: string;
  remoteOriginUrl: string;
  head?: string;
  given?: string;
}

/** Validates local/worktree config keys via `unsafeRepoConfig` and extracts `remote.origin.url` in one pass. */
function inspectRepoConfig(listing: string): { unsafeKey: string | null; remoteOriginUrl: string } {
  const parts = listing.split("\0");
  const scopedNames: string[] = [];
  let remoteOriginUrl = "";
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const scope = parts[i] ?? "";
    const entry = parts[i + 1] ?? "";
    const nl = entry.indexOf("\n");
    const key = nl >= 0 ? entry.slice(0, nl) : entry;
    if (key === "remote.origin.url" && nl >= 0) remoteOriginUrl = entry.slice(nl + 1).trim();
    if (scope === "local" || scope === "worktree") scopedNames.push(scope, key);
  }
  return {
    unsafeKey: scopedNames.length > 0 ? unsafeRepoConfig(scopedNames.join("\0")) : null,
    remoteOriginUrl,
  };
}

async function inspectMissionFolder(folder: string, requested: unknown, baseSha?: unknown): Promise<InspectedFolder> {
  const at = await resolveInWorkspace(folder, typeof requested === "string" ? requested : "");
  if (!at.exists) throw new RunnerError("not_found", "The mission's folder is gone");
  const wantGiven = isSha(baseSha);
  const revArgs = [
    "rev-parse",
    "--show-toplevel",
    "--git-path",
    "index",
    ...(baseSha !== undefined ? ["HEAD^{commit}", ...(wantGiven ? [`${baseSha}^{commit}`] : [])] : []),
  ];
  const [rp, listed] = await Promise.all([run(at.abs, revArgs), run(at.abs, CONFIG_LIST_VALUES_ARGS)]);
  let top = rp;
  let head: string | undefined;
  let given: string | undefined;
  let indexRel = "";
  let topLine = "";
  if (rp.code === 0) {
    const lines = rp.stdout.replace(/\r\n/g, "\n").trimEnd().split("\n");
    topLine = lines[0] ?? "";
    indexRel = lines[1] ?? "";
    if (baseSha !== undefined) {
      if (isSha(lines[2])) head = lines[2];
      if (wantGiven && isSha(lines[3])) given = lines[3];
    }
  } else if (baseSha !== undefined) {
    // Missing HEAD or unknown base SHA: fall back to bare top-level + index probe to preserve exact error codes.
    top = await run(at.abs, ["rev-parse", "--show-toplevel", "--git-path", "index"]);
    if (top.code === 0) {
      const lines = top.stdout.replace(/\r\n/g, "\n").trimEnd().split("\n");
      topLine = lines[0] ?? "";
      indexRel = lines[1] ?? "";
    }
  }
  if (top.code !== 0) {
    if (/not a git repository/i.test(top.stderr)) throw new RunnerError("not_git", "not a git repository");
    throw new RunnerError("bad_request", gitWhy(top, "git couldn't read the folder"));
  }
  let real = "";
  try {
    real = realpathSync.native(topLine.trim());
  } catch {}
  if (!real || !isInside(folder, real)) {
    throw new RunnerError(
      "outside_workspace",
      "The folder is inside a repository that starts outside the agent's folder",
    );
  }
  if (listed.code !== 0) throw new RunnerError("bad_request", gitWhy(listed, "git couldn't read the config"));
  const { unsafeKey, remoteOriginUrl } = inspectRepoConfig(listed.stdout);
  if (unsafeKey) throw new RunnerError("bad_request", unsafeConfigMessage(unsafeKey));
  return {
    dir: real,
    indexPath: path.resolve(at.abs, indexRel.trim() || ".git/index"),
    remoteOriginUrl,
    ...(head ? { head } : {}),
    ...(given ? { given } : {}),
  };
}

/** The mission's folder: a worktree (or checkout) whose top level is that folder, inside the agent's. */
export async function missionFolder(folder: string, requested: unknown): Promise<string> {
  return (await inspectMissionFolder(folder, requested)).dir;
}

/** The commit the changes are counted from, together with HEAD. */
async function baseOf(
  dir: string,
  at: MissionGitBase,
  pre?: Pick<InspectedFolder, "head" | "given">,
): Promise<{ base: string; head: string }> {
  const wantGiven = isSha(at.base) && !pre?.given;
  const branch = typeof at.baseBranch === "string" && /^[\w][\w./-]{0,199}$/.test(at.baseBranch) ? at.baseBranch : "";
  const [headRes, givenRes, metRes] = await Promise.all([
    pre?.head ? null : run(dir, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]),
    wantGiven ? run(dir, ["rev-parse", "--verify", "-q", `${at.base}^{commit}`]) : null,
    branch ? run(dir, ["merge-base", `refs/remotes/origin/${branch}`, "HEAD"]) : null,
  ]);
  const head = pre?.head ?? (headRes ? line(headRes) : "");
  if (!head) throw new RunnerError("bad_request", "The repository has no commits yet");
  const given = pre?.given ?? (givenRes ? line(givenRes) : "");
  const met = metRes ? line(metRes) : "";
  if (!given) return { base: met || head, head };
  if (!met || met === given) return { base: given, head };
  const base = (await run(dir, ["merge-base", "--is-ancestor", given, met])).code === 0 ? met : given;
  return { base, head };
}

const nul = (text: string) => text.split("\0").filter(Boolean);

/** Extracts the short branch name from `git status --porcelain=v1 -z -b`'s first `## …` record; empty when detached. */
function branchFromStatusHeader(header: string): string {
  const rest = header.startsWith("## ") ? header.slice(3) : "";
  if (!rest || rest.startsWith("HEAD (no branch)")) return "";
  const clean = rest.replace(/^(?:No commits yet|Initial commit) on /, "");
  const dots = clean.indexOf("...");
  return dots >= 0 ? clean.slice(0, dots) : clean;
}

/** The paths with changes no commit has, as `git status` names them (a rename is its two paths). */
async function loosePaths(dir: string, specs: string[]) {
  const r = await must(
    dir,
    [
      "status",
      "--porcelain=v1",
      "-z",
      "--no-renames",
      "--untracked-files=all",
      "--",
      ...(specs.length ? specs : [":/"]),
    ],
    "git status",
  );
  return new Set(nul(r.stdout).map((l) => l.slice(3)));
}

/** Like `loosePaths`, plus the current branch name from `-b` without a separate `symbolic-ref` spawn. */
async function loosePathsAndBranch(dir: string, specs: string[]): Promise<{ loose: Set<string>; branch: string }> {
  const r = await must(
    dir,
    [
      "status",
      "--porcelain=v1",
      "-z",
      "-b",
      "--no-renames",
      "--untracked-files=all",
      "--",
      ...(specs.length ? specs : [":/"]),
    ],
    "git status",
  );
  const items = nul(r.stdout);
  const first = items[0] ?? "";
  const hasHeader = first.startsWith("## ");
  const branch = hasHeader ? branchFromStatusHeader(first) : "";
  const loose = new Set<string>();
  for (let i = hasHeader ? 1 : 0; i < items.length; i++) {
    loose.add((items[i] as string).slice(3));
  }
  return { loose, branch };
}

/**
 * `work` with an index of its own that holds the folder as it is now, new files included, so a diff sees everything
 * and the real index (what the agent staged) stays as it was.
 */
async function withWholeIndex<T>(
  dir: string,
  specs: string[],
  work: (env: Record<string, string>) => Promise<T>,
  indexPath?: string,
) {
  const tmp = mkdtempSync(path.join(tmpdir(), "dougbot-index-"));
  try {
    const index = path.join(tmp, "index");
    const real =
      indexPath ?? path.resolve(dir, line(await run(dir, ["rev-parse", "--git-path", "index"])) || ".git/index");
    if (existsSync(real)) copyFileSync(real, index);
    const env = { GIT_INDEX_FILE: index };
    await must(dir, ["add", "-A", "--", ...(specs.length ? specs : [":/"])], "git add", { env });
    return await work(env);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const DIFF = ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--find-renames", "--no-color"];

/** `--raw` and `--numstat` together, NUL separated: each file's letter, names and counts. */
export function parseFiles(raw: string, loose: ReadonlySet<string>): MissionGitFile[] {
  const parts = raw.split("\0");
  const found = new Map<string, MissionGitFile>();
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? "";
    if (part.startsWith(":")) {
      const letter = part.split(" ").at(-1)?.[0] ?? "M";
      const renamed = letter === "R" || letter === "C";
      const from = renamed ? parts[++i] : undefined;
      const name = parts[++i] ?? "";
      if (!name) continue;
      const status = letter === "A" || letter === "C" ? "A" : letter === "D" ? "D" : letter === "R" ? "R" : "M";
      found.set(name, {
        path: name,
        ...(from && letter === "R" ? { from } : {}),
        status,
        additions: null,
        deletions: null,
        loose: loose.has(name) || (from !== undefined && loose.has(from)),
      });
      continue;
    }
    const counts = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(part);
    if (!counts) continue;
    // A rename's names come as two more parts.
    let name = counts[3] ?? "";
    if (!name) {
      name = parts[i + 2] ?? "";
      i += 2;
    }
    const file = found.get(name);
    if (!file) continue;
    file.additions = counts[1] === "-" ? null : Number(counts[1]);
    file.deletions = counts[2] === "-" ? null : Number(counts[2]);
  }
  return [...found.values()];
}

async function commitsSince(dir: string, base: string): Promise<MissionGitCommit[]> {
  const r = await run(dir, [
    "log",
    "--first-parent",
    `--max-count=${MISSION_GIT_LIMITS.commits}`,
    "--format=%H%x1f%s%x1f%an%x1f%aI%x1e",
    `${base}..HEAD`,
    "--",
  ]);
  return r.stdout.split("\x1e").flatMap((row) => {
    const [sha = "", subject = "", author = "", at = ""] = row.trim().split("\x1f");
    return isSha(sha) ? [{ sha, subject, author, at }] : [];
  });
}

async function readChanges(info: InspectedFolder, at: MissionGitBase): Promise<MissionGitChanges> {
  const { dir, indexPath, remoteOriginUrl } = info;
  const [{ base, head }, specs] = await Promise.all([baseOf(dir, at, info), commitPathspecs(dir)]);
  const [{ loose, branch }, raw, commits] = await Promise.all([
    loosePathsAndBranch(dir, specs),
    withWholeIndex(
      dir,
      specs,
      (env) => must(dir, [...DIFF, "--raw", "--numstat", "-z", base], "git diff", { env }),
      indexPath,
    ),
    commitsSince(dir, base),
  ]);
  const files = parseFiles(raw.stdout, loose);
  return {
    branch,
    head,
    repo: githubRepoOf(remoteOriginUrl),
    files: files.slice(0, MISSION_GIT_LIMITS.files),
    more: files.length > MISSION_GIT_LIMITS.files,
    commits,
  };
}

async function readDiff(
  info: InspectedFolder,
  req: Extract<MissionGitRequest, { action: "diff" }>,
): Promise<MissionGitDiff> {
  const { dir, indexPath } = info;
  const [{ base }, specs] = await Promise.all([baseOf(dir, req, info), commitPathspecs(dir)]);
  const only = req.file === undefined ? [] : ["--", `:(top,literal)${normalizeRequestPath(req.file)}`];
  const max = req.file === undefined ? MISSION_GIT_LIMITS.patch : MISSION_GIT_LIMITS.filePatch;
  const r = await withWholeIndex(
    dir,
    specs,
    (env) =>
      must(dir, [...DIFF, "--unified=3", "--src-prefix=a/", "--dst-prefix=b/", base, ...only], "git diff", {
        env,
        max,
      }),
    indexPath,
  );
  // Cut at a whole line, so the last one isn't half a line of code.
  const patch = r.cut ? r.stdout.slice(0, r.stdout.lastIndexOf("\n") + 1) : r.stdout;
  return { patch, truncated: r.cut };
}

/** A file of the mission's folder a person may change from here: a regular one, no link, nothing git ignores. */
async function ownFile(dir: string, requested: unknown): Promise<{ rel: string; abs: string }> {
  const rel = normalizeRequestPath(typeof requested === "string" ? requested : "");
  if (!rel || isGitInternalPath(rel)) throw new RunnerError("bad_request", "Not a file of the project");
  const abs = path.join(dir, ...rel.split("/"));
  try {
    if (!lstatSync(abs).isFile() || realpathSync.native(abs) !== abs) throw new Error("link");
  } catch {
    throw new RunnerError("not_found", `${rel} isn't there any more`);
  }
  const copied = (await commitPathspecs(dir)).includes(`:(top,exclude,literal)${rel}`);
  if (copied || (await run(dir, ["check-ignore", "-q", "--", rel])).code === 0) {
    throw new RunnerError("bad_request", `${rel} is left out of git`);
  }
  return { rel, abs };
}

async function editValue(dir: string, req: Extract<MissionGitRequest, { action: "edit" }>) {
  const { rel, abs } = await ownFile(dir, req.file);
  const { from, to } = req;
  const short = (v: unknown): v is string => typeof v === "string" && v.length <= MISSION_GIT_LIMITS.value;
  if (!short(from) || !from || !short(to) || /[\r\n\0]/.test(from + to)) {
    throw new RunnerError("bad_request", "A value is a short piece of one line");
  }
  if (lstatSync(abs).size > EDIT_MAX) throw new RunnerError("bad_request", `${rel} is too large to change here`);
  const bytes = readFileSync(abs);
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) throw new RunnerError("bad_request", `${rel} isn't UTF-8 text`);
  const lines = text.split("\n");
  const at = lines[req.line - 1];
  // The line moved or someone changed it meanwhile: nothing is written over what nobody saw.
  if (at === undefined || !Number.isInteger(req.column) || req.column < 0 || !at.startsWith(from, req.column)) {
    throw new RunnerError("stale", `${rel}:${req.line} changed since it was read`);
  }
  lines[req.line - 1] = at.slice(0, req.column) + to + at.slice(req.column + from.length);
  writeFileSync(abs, lines.join("\n"));
}

async function discard(dir: string, files: unknown) {
  if (!Array.isArray(files) || files.length === 0 || files.length > MISSION_GIT_LIMITS.discard) {
    throw new RunnerError("bad_request", "Say which files to take back");
  }
  // Only what shows as a change with no commit: never a file git ignores or one copied from the person's folder.
  const loose = await loosePaths(dir, await commitPathspecs(dir));
  const wanted = files.map((f) => normalizeRequestPath(String(f)));
  for (const rel of wanted) if (!loose.has(rel)) throw new RunnerError("stale", `${rel} has no change to take back`);
  const inHead = new Set(
    nul(
      (await must(dir, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", "HEAD", "--", ...wanted], "git")).stdout,
    ),
  );
  const back = wanted.filter((f) => inHead.has(f));
  const fresh = wanted.filter((f) => !inHead.has(f));
  const literal = (list: string[]) => list.map((f) => `:(top,literal)${f}`);
  if (back.length) {
    await must(dir, ["restore", "--source=HEAD", "--staged", "--worktree", "--", ...literal(back)], "git restore");
  }
  if (fresh.length) {
    await run(dir, ["rm", "--cached", "--quiet", "--ignore-unmatch", "--force", "--", ...literal(fresh)]);
    await must(dir, ["clean", "-f", "-q", "--", ...literal(fresh)], "git clean");
  }
}

async function commit(dir: string, req: Extract<MissionGitRequest, { action: "commit" }>) {
  const message = typeof req.message === "string" ? req.message.trim().slice(0, MISSION_GIT_LIMITS.message) : "";
  if (!message) throw new RunnerError("bad_request", "A commit needs a message");
  const one = (v: unknown, max: number) =>
    typeof v === "string"
      ? v
          .replace(/[\r\n<>]/g, " ")
          .trim()
          .slice(0, max)
      : "";
  const name = one(req.author?.name, 100);
  const email = one(req.author?.email, 200);
  if (!name || !email) throw new RunnerError("bad_request", "A commit needs its author");
  const specs = await commitPathspecs(dir);
  await must(dir, ["add", "-A", "--", ...(specs.length ? specs : [":/"])], "git add");
  if ((await run(dir, ["diff", "--cached", "--quiet"])).code === 0) {
    throw new RunnerError("stale", "There is nothing to commit");
  }
  await must(
    dir,
    [
      "-c",
      `user.name=${name}`,
      "-c",
      `user.email=${email}`,
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "-m",
      message,
    ],
    "git commit",
  );
}

async function network(
  ctx: MissionGitContext,
  dir: string,
  req: Extract<MissionGitRequest, { action: "push" | "pull" }>,
) {
  if (!ctx.gitDir) throw new RunnerError("bad_request", "This runner keeps no git credentials");
  if (!isGitRepoName(req.repo)) throw new RunnerError("bad_request", "repo must be owner/name");
  const branch = line(await run(dir, ["symbolic-ref", "--short", "-q", "HEAD"]));
  // Only the branch the folder is on: the server names it, and a folder moved to another one isn't pushed blind.
  if (!branch || branch !== req.branch) throw new RunnerError("stale", `The folder is on ${branch || "no branch"}`);
  const proxy = checkProxy(req.proxy, ctx.server);
  const helper = credentialHelper(writeSecret(path.join(ctx.gitDir, `${ctx.agentId}.token`), proxy.token));
  const auth = ["-c", "credential.helper=", "-c", `credential.helper=${helper}`];
  const url = `${proxy.base}${req.repo}.git`;
  const ref = `refs/heads/${branch}`;
  const tracking = `refs/remotes/origin/${branch}`;
  if (req.action === "push") {
    await must(dir, [...auth, "push", "--quiet", "--no-verify", url, `${ref}:${ref}`], "git push", { ms: NETWORK_MS });
    await run(dir, ["update-ref", tracking, "HEAD"]);
    return;
  }
  await must(dir, [...auth, "fetch", "--quiet", "--no-tags", url, `+${ref}:${tracking}`], "git fetch", {
    ms: NETWORK_MS,
  });
  const ff = await run(dir, ["merge", "--ff-only", "--quiet", tracking]);
  if (ff.code !== 0) throw new RunnerError("stale", gitWhy(ff, "The folder has changes of its own"));
}

/** `op: "mission.git"` for the agent's folder (a real path). */
export async function missionGit(
  ctx: MissionGitContext,
  req: MissionGitRequest,
): Promise<MachineReplies["mission.git"]> {
  if (req.action === "projects") return { projects: await localProjects(ctx.grants ?? [], req.at) };
  if (req.action === "land") {
    // A mission that ended has no folder any more: its branch stays in the person's project.
    const dir = await missionFolder(ctx.folder, req.path).catch((e) => {
      if (e instanceof RunnerError && e.code === "not_found") return null;
      throw e;
    });
    return { land: await landBranch(ctx.folder, ctx.grants, dir, req) };
  }
  if (req.action === "changes") {
    const info = await inspectMissionFolder(ctx.folder, req.path, req.base ?? null);
    const [changes, project] = await Promise.all([
      readChanges(info, req),
      req.project ? projectNow(ctx.folder, ctx.grants, req.project, info.dir) : null,
    ]);
    return {
      changes: {
        ...changes,
        ...(project ? { project } : {}),
      },
    };
  }
  if (req.action === "diff") {
    const info = await inspectMissionFolder(ctx.folder, req.path, req.base ?? null);
    return { diff: await readDiff(info, req) };
  }
  const dir = await missionFolder(ctx.folder, req.path);
  switch (req.action) {
    case "edit":
      await editValue(dir, req);
      return {};
    case "discard":
      await discard(dir, req.files);
      return {};
    case "commit":
      await commit(dir, req);
      return {};
    case "push":
    case "pull":
      await network(ctx, dir, req);
      return {};
    default:
      throw new RunnerError(
        "bad_request",
        `Unknown mission.git action ${String((req as { action?: unknown }).action)}`,
      );
  }
}
