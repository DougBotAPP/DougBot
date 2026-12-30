import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/** The project a folder is in, as git says it. */
export interface Project {
  /** Its root, links resolved: what the agent's computer calls it when it is this one. */
  root: string;
  /** `owner/name` on GitHub, from the `origin` remote. */
  repo: string | null;
  /** Files with changes in no commit, which a copy of the project starts without. */
  loose: number;
}

const git = (cwd: string, ...args: string[]): string | null => {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch {
    return null;
  }
};

/** `owner/name` of a GitHub remote in any of its spellings; null for any other host. */
export function githubRepo(remote: string): string | null {
  const m =
    /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/git@|git@)(?:ssh\.)?github\.com(?::\d+)?[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(
      remote.trim(),
    );
  return m ? `${m[1]}/${m[2]}` : null;
}

export const real = (path: string): string => {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
};

const GIT_ENV_OVERRIDES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_CEILING_DIRECTORIES",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
];

function hasGitEnvOverride(): boolean {
  for (const k of GIT_ENV_OVERRIDES) {
    if (process.env[k]) return true;
  }
  return false;
}

/** Walks up from `start` to locate `.git` (directory or linked worktree file) without spawning `git`. */
function findGitRootFast(
  start: string,
): { kind: "found"; root: string; commonDir: string } | { kind: "none" } | { kind: "fallback" } {
  let dir = start;
  for (;;) {
    if (basename(dir) === ".git") return { kind: "fallback" };
    const dotGit = join(dir, ".git");
    try {
      const st = lstatSync(dotGit);
      if (st.isDirectory()) {
        if (!existsSync(join(dotGit, "HEAD"))) return { kind: "fallback" };
        return { kind: "found", root: dir, commonDir: dotGit };
      }
      if (st.isFile()) {
        const text = readFileSync(dotGit, "utf8");
        const m = /^gitdir:\s*(.+)$/m.exec(text);
        if (!m?.[1]) return { kind: "fallback" };
        const gitDir = resolve(dir, m[1].trim());
        if (!existsSync(join(gitDir, "HEAD"))) return { kind: "fallback" };
        let commonDir = gitDir;
        const commonFile = join(gitDir, "commondir");
        if (existsSync(commonFile)) {
          commonDir = resolve(gitDir, readFileSync(commonFile, "utf8").trim());
        }
        return { kind: "found", root: dir, commonDir };
      }
      return { kind: "fallback" };
    } catch {
      // No `.git` at this level.
    }
    const parent = dirname(dir);
    if (parent === dir) return { kind: "none" };
    dir = parent;
  }
}

/**
 * Reads the first `url` under `[remote "origin"]` from `.git/config`.
 * Returns `null` when `[include]`/`[includeIf]`, `[url ...]`, `worktreeConfig`, complex escapes,
 * or no `origin` remote is present so the caller falls back to `git remote get-url origin`.
 */
function readOriginUrlFast(commonDir: string): string | null {
  let content: string;
  try {
    content = readFileSync(join(commonDir, "config"), "utf8");
  } catch {
    return null;
  }
  let inOrigin = false;
  let found: string | null = null;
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
      if (/^worktreeconfig\s*=/i.test(trimmed)) return null;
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
    if (found === null) found = val;
  }
  return found;
}

export function projectAt(folder: string, opts: { includeLoose?: boolean } = {}): Project | null {
  if (!existsSync(folder)) return null;
  try {
    if (!statSync(folder).isDirectory()) return null;
  } catch {
    return null;
  }
  const includeLoose = opts.includeLoose ?? true;
  let root: string;
  let remote: string | null;
  if (!hasGitEnvOverride()) {
    const walked = findGitRootFast(real(folder));
    if (walked.kind === "none") return null;
    if (walked.kind === "found") {
      root = walked.root;
      remote = readOriginUrlFast(walked.commonDir) ?? git(root, "remote", "get-url", "origin");
    } else {
      const gitRoot = git(folder, "rev-parse", "--show-toplevel")?.trim();
      if (!gitRoot) return null;
      root = real(gitRoot);
      remote = git(root, "remote", "get-url", "origin");
    }
  } else {
    const gitRoot = git(folder, "rev-parse", "--show-toplevel")?.trim();
    if (!gitRoot) return null;
    root = real(gitRoot);
    remote = git(root, "remote", "get-url", "origin");
  }
  const loose = includeLoose
    ? (git(root, "status", "--porcelain", "-z") ?? "").split("\0").filter((line) => /^[ MADRCUT?!]{2} /.test(line))
        .length
    : 0;
  return {
    root,
    repo: remote ? githubRepo(remote) : null,
    loose,
  };
}
