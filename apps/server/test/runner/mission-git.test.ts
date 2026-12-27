import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type MissionGitRequest, parseMissionGitChanges } from "@dougbot/adapters/machine-protocol";
import { githubRepoOf } from "../../runner/git";
import { missionGit } from "../../runner/mission-git";
import { missionWorktree } from "../../runner/mission-worktree";
import { agentWorkspace } from "../../runner/paths";
import { errorCode, removeDirs, tempDir } from "./helpers";

const dirs: string[] = [];
const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  removeDirs(dirs);
});

const can = process.platform !== "win32" && spawnSync("git", ["--version"]).status === 0;
const AGENT = { id: "0193aaaa-bbbb-7ccc-8ddd-eeeeffff0000", handle: "dev" };
const BRANCH = "agentes/000000bb/frete";
const WT = ".worktrees/m-000000bb";
const run = (cwd: string, ...args: string[]) =>
  spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=Ana", ...args], { cwd, encoding: "utf8" });
const out = (cwd: string, ...args: string[]) => run(cwd, ...args).stdout.trim();

/** A mission's worktree of a small shop, with a `.env` the runner copied in, and the calls on it. */
async function mission() {
  const ws = tempDir("ws-");
  dirs.push(ws);
  const folder = await agentWorkspace(ws, AGENT);
  const repo = path.join(folder, "repos", "loja");
  mkdirSync(repo, { recursive: true });
  run(repo, "init", "-q", "-b", "main");
  run(repo, "remote", "add", "origin", "https://github.com/acme/loja.git");
  writeFileSync(path.join(repo, "frete.ts"), "export const limite = 20000;\nexport const taxa = 1800;\n");
  writeFileSync(path.join(repo, "velho.ts"), "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n");
  writeFileSync(path.join(repo, ".gitignore"), ".env\n");
  run(repo, "add", ".");
  run(repo, "commit", "-qm", "init");
  writeFileSync(path.join(repo, ".env"), "KEY=1\n");
  const base = out(repo, "rev-parse", "HEAD");
  await missionWorktree(folder, { action: "ensure", repo: "repos/loja", path: WT, branch: BRANCH });
  const dir = path.join(folder, WT);
  const gitDir = path.join(ws, "runner-git");
  const call = (req: Record<string, unknown>, server?: string) =>
    missionGit({ folder, agentId: AGENT.id, gitDir, ...(server ? { server } : {}) }, {
      path: WT,
      base,
      ...req,
    } as MissionGitRequest);
  const changes = async () => {
    const read = parseMissionGitChanges(await call({ action: "changes" }));
    if (!read) throw new Error("no changes answer");
    return read;
  };
  return { folder, repo, dir, base, call, changes };
}

const write = (dir: string, file: string, text: string) => writeFileSync(path.join(dir, file), text);

test.skipIf(!can)("changes tell every file since the base: committed, loose, new, renamed and deleted", async () => {
  const { dir, changes, call, base } = await mission();
  expect(await changes()).toMatchObject({ branch: BRANCH, head: base, repo: "acme/loja", files: [], commits: [] });

  write(dir, "frete.ts", "export const limite = 16000;\nexport const taxa = 1800;\n");
  run(dir, "commit", "-qam", "Frete grátis a partir de R$ 160");
  renameSync(path.join(dir, "velho.ts"), path.join(dir, "novo nome.ts"));
  write(dir, "ação.test.ts", "test()\n");
  const index = out(dir, "diff", "--cached", "--name-only");
  const read = await changes();
  expect(read.commits).toMatchObject([{ subject: "Frete grátis a partir de R$ 160", author: "Ana" }]);
  const byPath = (a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path);
  expect([...read.files].sort(byPath)).toEqual(
    [
      { path: "ação.test.ts", status: "A" as const, additions: 1, deletions: 0, loose: true },
      { path: "frete.ts", status: "M" as const, additions: 1, deletions: 1, loose: false },
      { path: "novo nome.ts", from: "velho.ts", status: "R" as const, additions: 0, deletions: 0, loose: true },
    ].sort(byPath),
  );
  // What the agent staged stays as it was.
  expect(out(dir, "diff", "--cached", "--name-only")).toBe(index);

  const { diff } = await call({ action: "diff" });
  expect(diff?.truncated).toBe(false);
  expect(diff?.patch).toContain("+export const limite = 16000;");
  expect(diff?.patch).toContain("+test()");
  expect(diff?.patch).not.toContain("KEY=1");
  const one = await call({ action: "diff", file: "frete.ts" });
  expect(one.diff?.patch.match(/^diff --git/gm)).toHaveLength(1);
});

test.skipIf(!can)("a value changes on its line alone, and never over a line that moved", async () => {
  const { dir, call } = await mission();
  const edit = (o: Record<string, unknown> = {}) =>
    call({ action: "edit", file: "frete.ts", line: 1, column: 22, from: "20000", to: "15000", ...o });
  await edit();
  expect(readFileSync(path.join(dir, "frete.ts"), "utf8")).toBe(
    "export const limite = 15000;\nexport const taxa = 1800;\n",
  );
  expect(await errorCode(() => edit())).toBe("stale");
  expect(await errorCode(() => edit({ from: "15000", to: "1\n2" }))).toBe("bad_request");
  expect(await errorCode(() => edit({ file: ".env", column: 4, from: "1", to: "2" }))).toBe("bad_request");
  expect(await errorCode(() => edit({ file: "../../../x" }))).toBe("outside_workspace");
  expect(await errorCode(() => edit({ file: ".git/config" }))).toBe("bad_request");
  symlinkSync("/etc/hosts", path.join(dir, "fora.ts"));
  expect(await errorCode(() => edit({ file: "fora.ts" }))).toBe("not_found");
});

test.skipIf(!can)("discard takes back only loose files, and a commit leaves the copied .env out", async () => {
  const { dir, call, changes } = await mission();
  write(dir, "frete.ts", "x\n");
  write(dir, "novo.ts", "y\n");
  write(dir, "fica.ts", "z\n");
  await call({ action: "discard", files: ["frete.ts", "novo.ts"] });
  expect(readFileSync(path.join(dir, "frete.ts"), "utf8")).toContain("20000");
  expect(existsSync(path.join(dir, "novo.ts"))).toBe(false);
  expect(await errorCode(() => call({ action: "discard", files: ["frete.ts"] }))).toBe("stale");
  expect(await errorCode(() => call({ action: "discard", files: [".env"] }))).toBe("stale");
  expect(existsSync(path.join(dir, ".env"))).toBe(true);

  const author = { name: "Junin (DougBot)", email: "junin@agents.test" };
  await call({ action: "commit", message: "Arquivo novo", author });
  const after = await changes();
  expect(after.files).toMatchObject([{ path: "fica.ts", loose: false }]);
  expect(after.commits).toMatchObject([{ subject: "Arquivo novo", author: "Junin (DougBot)" }]);
  expect(await errorCode(() => call({ action: "commit", message: "de novo", author }))).toBe("stale");
});

test.skipIf(!can)("a repository whose config runs a program is refused, and its hooks never run", async () => {
  const { dir, repo, call } = await mission();
  mkdirSync(path.join(repo, ".git", "hooks"), { recursive: true });
  writeFileSync(path.join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\ntouch ran\n", { mode: 0o755 });
  write(dir, "a.ts", "1\n");
  await call({ action: "commit", message: "sem hook", author: { name: "a", email: "a@a" } });
  expect(existsSync(path.join(dir, "ran"))).toBe(false);
  run(repo, "config", "filter.x.clean", "touch ran");
  expect(await errorCode(() => call({ action: "changes" }))).toBe("bad_request");
});

/** GitHub behind our proxy's path: git's own HTTP server over a bare repository. */
function proxy(root: string) {
  const seen: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const auth = req.headers.get("authorization") ?? "";
      if (!auth) return new Response("who", { status: 401, headers: { "www-authenticate": "Basic realm=x" } });
      seen.push(Buffer.from(auth.slice(6), "base64").toString());
      const body = new Uint8Array(await req.arrayBuffer());
      const cgi = Bun.spawnSync(["git", "http-backend"], {
        stdin: body,
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: "1",
          REMOTE_USER: "x",
          PATH_INFO: url.pathname.replace("/api/git/org/con", ""),
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: req.method,
          CONTENT_TYPE: req.headers.get("content-type") ?? "",
          CONTENT_LENGTH: String(body.length),
        },
      });
      const raw = Buffer.from(cgi.stdout);
      const end = raw.indexOf("\r\n\r\n");
      const headers = new Headers();
      let status = 200;
      for (const h of raw.subarray(0, end).toString().split("\r\n")) {
        const [k = "", ...v] = h.split(": ");
        if (k.toLowerCase() === "status") status = Number.parseInt(v.join(": "), 10);
        else if (k) headers.set(k, v.join(": "));
      }
      return new Response(raw.subarray(end + 4), { status, headers });
    },
  });
  closers.push(() => server.stop(true));
  return { seen, base: `http://127.0.0.1:${server.port}/api/git/org/con/` };
}

test.skipIf(!can)(
  "push sends the mission's branch with our credential, and pull brings what GitHub added",
  async () => {
    const { dir, call } = await mission();
    const root = tempDir("hub-");
    dirs.push(root);
    const bare = path.join(root, "acme", "loja.git");
    mkdirSync(bare, { recursive: true });
    run(bare, "init", "-q", "--bare", "-b", "main");
    const { base, seen } = proxy(root);
    const token = `agtgit1.${"a".repeat(20)}.${"b".repeat(30)}`;
    const remote = { repo: "acme/loja", proxy: { base, token }, branch: BRANCH };
    write(dir, "a.ts", "1\n");
    run(dir, "add", "-A");
    run(dir, "commit", "-qm", "um");
    await call({ action: "push", ...remote });
    expect(out(bare, "rev-parse", BRANCH)).toBe(out(dir, "rev-parse", "HEAD"));
    expect(seen).toContain(`agentes:${token}`);
    // Nothing of the credential stays in the repository.
    expect(out(dir, "config", "--list")).not.toContain("agtgit1");

    // GitHub's "Update branch": a commit the folder doesn't have.
    const other = tempDir("outro-");
    dirs.push(other);
    run(other, "clone", "-q", "-b", BRANCH, bare, "x");
    write(path.join(other, "x"), "b.ts", "2\n");
    run(path.join(other, "x"), "add", "-A");
    run(path.join(other, "x"), "commit", "-qm", "dois");
    run(path.join(other, "x"), "push", "-q");
    await call({ action: "pull", ...remote });
    expect(existsSync(path.join(dir, "b.ts"))).toBe(true);
    expect(await errorCode(() => call({ action: "push", ...remote, branch: "main" }))).toBe("stale");
  },
);

test("the GitHub repository is read from any form of the address, never its credentials", () => {
  for (const url of [
    "https://github.com/acme/loja.git",
    "https://x-access-token:segredo@github.com/acme/loja",
    "git@github.com:acme/loja.git",
    "ssh://git@github.com/acme/loja.git",
    "https://dougbot.test/api/git/0193/0194/acme/loja.git",
  ]) {
    expect(githubRepoOf(url)).toBe("acme/loja");
  }
  for (const url of ["", "https://gitlab.com/acme/loja.git", "https://github.com.evil.test/acme/loja", "/srv/loja"]) {
    expect(githubRepoOf(url)).toBeNull();
  }
});

test.skipIf(!can)(
  "changes handles detached HEAD, tracked upstream branch headers, baseBranch advancement, unknown base SHA, unborn repos, and non-git folders",
  async () => {
    const { folder, dir, call, base } = await mission();

    // 1. Upstream tracking with [ahead 1] in status -b header still yields clean short branch name.
    run(dir, "update-ref", "refs/remotes/origin/main", base);
    run(dir, "branch", "--set-upstream-to=origin/main", BRANCH);
    write(dir, "frete.ts", "export const limite = 15000;\n");
    run(dir, "commit", "-qam", "c1");
    const c1 = out(dir, "rev-parse", "HEAD");
    const withUpstream = parseMissionGitChanges(await call({ action: "changes", baseBranch: "main" }));
    expect(withUpstream?.branch).toBe(BRANCH);
    expect(withUpstream?.head).toBe(c1);
    expect(withUpstream?.repo).toBe("acme/loja");
    expect(withUpstream?.commits).toHaveLength(1);

    // 2. When origin/main advances past `base`, baseBranch merge-base wins.
    run(dir, "update-ref", "refs/remotes/origin/main", c1);
    write(dir, "frete.ts", "export const limite = 14000;\n");
    run(dir, "commit", "-qam", "c2");
    const advanced = parseMissionGitChanges(await call({ action: "changes", base, baseBranch: "main" }));
    expect(advanced?.commits.map((c) => c.subject)).toEqual(["c2"]);

    // 3. Unknown base SHA falls back cleanly instead of failing.
    const unknownBase = parseMissionGitChanges(
      await call({ action: "changes", base: "0".repeat(40), baseBranch: "main" }),
    );
    expect(unknownBase?.commits.map((c) => c.subject)).toEqual(["c2"]);

    // 4. Detached HEAD yields empty branch string.
    run(dir, "checkout", "-q", "--detach", "HEAD");
    const detached = parseMissionGitChanges(await call({ action: "changes", base }));
    expect(detached?.branch).toBe("");
    expect(detached?.head).toBe(out(dir, "rev-parse", "HEAD"));

    // 5. Unborn repo (no commits yet) returns bad_request; non-git folder returns not_git.
    const unborn = path.join(folder, "unborn");
    mkdirSync(unborn, { recursive: true });
    run(unborn, "init", "-q", "-b", "main");
    expect(
      await errorCode(() =>
        missionGit({ folder, agentId: AGENT.id }, { action: "changes", path: "unborn", base } as MissionGitRequest),
      ),
    ).toBe("bad_request");

    const plain = path.join(folder, "plain");
    mkdirSync(plain, { recursive: true });
    expect(
      await errorCode(() =>
        missionGit({ folder, agentId: AGENT.id }, { action: "changes", path: "plain", base } as MissionGitRequest),
      ),
    ).toBe("not_git");
  },
);
