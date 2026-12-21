import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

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

export function projectAt(folder: string): Project | null {
  if (!existsSync(folder)) return null;
  const root = git(folder, "rev-parse", "--show-toplevel")?.trim();
  if (!root) return null;
  const remote = git(root, "remote", "get-url", "origin");
  const status = git(root, "status", "--porcelain", "-z") ?? "";
  return {
    root: real(root),
    repo: remote ? githubRepo(remote) : null,
    loose: status.split("\0").filter((line) => /^[ MADRCUT?!]{2} /.test(line)).length,
  };
}
