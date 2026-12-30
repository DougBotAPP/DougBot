import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectAt } from "../src/git";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

const runGit = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, "-c", "user.email=t@example.com", "-c", "user.name=Test", ...args], {
    stdio: "ignore",
  });

describe("projectAt zero-spawn .git reader", () => {
  test("matches git output for nested dirs, origin remotes, and includeLoose=false", () => {
    const base = tempDir("cli-git-fast-");
    const repo = join(base, "repo");
    const sub = join(repo, "a", "b", "c");
    mkdirSync(sub, { recursive: true });
    expect(projectAt(sub, { includeLoose: false })).toBeNull();

    runGit(repo, "init", "-b", "main");
    runGit(repo, "remote", "add", "origin", "git@github.com:acme/fast-repo.git");
    writeFileSync(join(repo, "dirty.txt"), "untracked\n");

    expect(projectAt(sub, { includeLoose: false })).toEqual({
      root: repo,
      repo: "acme/fast-repo",
      loose: 0,
    });
    expect(projectAt(sub)).toEqual({
      root: repo,
      repo: "acme/fast-repo",
      loose: 1,
    });
    // Inside `.git/` itself is not a work tree.
    expect(projectAt(join(repo, ".git"), { includeLoose: false })).toBeNull();
    // A file path is not a directory.
    expect(projectAt(join(repo, "dirty.txt"), { includeLoose: false })).toBeNull();
  });

  test("resolves linked worktree (.git file + commondir) and falls back cleanly on [include]", () => {
    const base = tempDir("cli-git-wt-");
    const repo = join(base, "main");
    mkdirSync(repo, { recursive: true });
    runGit(repo, "init", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "hi\n");
    runGit(repo, "add", ".");
    runGit(repo, "commit", "-m", "init");
    runGit(repo, "remote", "add", "origin", "https://github.com/acme/worktree-app.git");

    const wt = join(base, "linked-wt");
    runGit(repo, "worktree", "add", wt, "-b", "feat");
    const sub = join(wt, "sub");
    mkdirSync(sub, { recursive: true });
    expect(projectAt(sub, { includeLoose: false })).toEqual({
      root: wt,
      repo: "acme/worktree-app",
      loose: 0,
    });

    // Config using [include] falls back to git and still finds the included origin remote.
    const incRepo = join(base, "inc-repo");
    mkdirSync(incRepo, { recursive: true });
    runGit(incRepo, "init", "-b", "main");
    const extraCfg = join(base, "extra.gitconfig");
    writeFileSync(extraCfg, '[remote "origin"]\n\turl = https://github.com/acme/included.git\n');
    appendFileSync(join(incRepo, ".git", "config"), `\n[include]\n\tpath = ${extraCfg}\n`);
    expect(projectAt(incRepo, { includeLoose: false })).toEqual({
      root: incRepo,
      repo: "acme/included",
      loose: 0,
    });
  });
});
