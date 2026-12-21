import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  type MissionGitRequest,
  parseLocalProjects,
  parseMissionGitChanges,
  parseMissionLand,
} from "@dougbot/adapters/machine-protocol";
import { missionGit } from "../../runner/mission-git";
import { missionWorktree } from "../../runner/mission-worktree";
import { agentWorkspace } from "../../runner/paths";
import { errorCode, removeDirs, tempDir } from "./helpers";

// docs/adr/doug-0220-local-folder-and-cli.md: a project in a folder of the person's computer.

const dirs: string[] = [];
afterEach(() => removeDirs(dirs));

const can = process.platform !== "win32" && spawnSync("git", ["--version"]).status === 0;
const AGENT = { id: "0193aaaa-bbbb-7ccc-8ddd-eeeeffff0000", handle: "dev" };
const BRANCH = "agentes/000000cc/login";
const WT = ".worktrees/m-000000cc";
const run = (cwd: string, ...args: string[]) =>
  spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=Ana", ...args], { cwd, encoding: "utf8" });
const out = (cwd: string, ...args: string[]) => run(cwd, ...args).stdout.trim();
const write = (dir: string, file: string, text: string) => writeFileSync(path.join(dir, file), text);

function project(at: string, origin?: string) {
  mkdirSync(at, { recursive: true });
  run(at, "init", "-q", "-b", "main");
  if (origin) run(at, "remote", "add", "origin", origin);
  write(at, "login.ts", "export const minutos = 30;\n\n\n\n\nexport const sessao = 'a';\n");
  run(at, "add", ".");
  run(at, "commit", "-qm", "init");
}

/** The person's projects folder, allowed for the agent, and the agent's own folder somewhere else. */
async function computer() {
  const ws = tempDir("ws-");
  const home = realpathSync(tempDir("home-"));
  dirs.push(ws, home);
  const folder = await agentWorkspace(ws, AGENT);
  const grant = path.join(home, "projetos");
  project(path.join(grant, "site"), "git@github.com:acme/site.git");
  project(path.join(grant, "clientes", "loja"));
  mkdirSync(path.join(grant, "fotos"));
  mkdirSync(path.join(grant, "site", "src"));
  const grants = [grant];
  const call = (req: Record<string, unknown>) =>
    missionGit({ folder, agentId: AGENT.id, grants }, { path: WT, ...req } as MissionGitRequest);
  const start = (repo: string) => missionWorktree(folder, { action: "ensure", repo, path: WT, branch: BRANCH }, grants);
  return { home, folder, grant, grants, call, start, site: path.join(grant, "site"), copy: path.join(folder, WT) };
}

test.skipIf(!can)("lists the projects of the allowed folders, never what a link points at", async () => {
  const { call, grant, home, site } = await computer();
  project(path.join(home, "secreto"));
  symlinkSync(path.join(home, "secreto"), path.join(grant, "atalho"));
  project(path.join(grant, "node_modules", "dep"));
  const found = parseLocalProjects(await call({ action: "projects" }));
  expect(found).toEqual([
    { path: path.join(grant, "clientes", "loja"), name: "loja", branch: "main", repo: null },
    { path: site, name: "site", branch: "main", repo: "acme/site" },
  ]);

  // The folder a person is in, from anywhere inside the project, with what no commit has.
  write(site, "novo.ts", "x\n");
  expect(parseLocalProjects(await call({ action: "projects", at: path.join(site, "src") }))).toEqual([
    { path: site, name: "site", branch: "main", repo: "acme/site", loose: 1 },
  ]);
  for (const at of [path.join(home, "secreto"), path.join(grant, "fotos"), path.join(grant, "atalho"), "site"]) {
    expect(parseLocalProjects(await call({ action: "projects", at }))).toEqual([]);
  }
});

test.skipIf(!can)("the copy is made in the agent's folder and the person's stays as it was", async () => {
  const { start, site, copy, call } = await computer();
  write(site, "login.ts", "meu rascunho\n");
  const made = (await start(site)) as { baseBranch?: string; path?: string };
  expect(made).toMatchObject({ baseBranch: "main", path: WT });
  expect(readFileSync(path.join(copy, "login.ts"), "utf8")).toContain("minutos = 30");
  expect(readFileSync(path.join(site, "login.ts"), "utf8")).toBe("meu rascunho\n");
  expect(out(site, "branch", "--show-current")).toBe("main");
  expect(out(site, "status", "--porcelain")).toBe("M login.ts");
  // The work shows in their own git, and the folder goes without a trace but the branch.
  expect(out(site, "branch", "--list", BRANCH)).toContain(BRANCH);
  const read = parseMissionGitChanges(await call({ action: "changes", project: site }));
  expect(read).toMatchObject({ branch: BRANCH, repo: "acme/site", project: { branch: "main", landed: true } });
});

test.skipIf(!can)("only a folder that was allowed, with its git inside it", async () => {
  const { folder, home, grant, grants, start } = await computer();
  const secret = path.join(home, "secreto");
  project(secret);
  expect(await errorCode(() => start(secret))).toBe("not_allowed");
  expect(await errorCode(() => start(`${grant}/../secreto`))).toBe("not_allowed");
  symlinkSync(secret, path.join(grant, "atalho"));
  expect(await errorCode(() => start(path.join(grant, "atalho")))).toBe("not_allowed");
  expect(await errorCode(() => start(path.join(grant, "fotos")))).toBe("not_git");
  // Without grants (a locked-down turn, an older server) an absolute path is refused as before.
  const req = { action: "ensure", repo: path.join(grant, "site"), path: WT, branch: BRANCH } as const;
  expect(await errorCode(() => missionWorktree(folder, req))).toBe("outside_workspace");
  // A subfolder allowed of a bigger project isn't the project.
  const inside = [path.join(grant, "site", "src")];
  expect(await errorCode(() => missionWorktree(folder, { ...req, repo: inside[0] as string }, inside))).toBe(
    "outside_workspace",
  );
  // A worktree of a project that wasn't allowed: its git is outside.
  run(secret, "worktree", "add", "-q", path.join(grant, "copia"), "-b", "outra");
  expect(await errorCode(() => missionWorktree(folder, { ...req, repo: path.join(grant, "copia") }, grants))).toBe(
    "outside_workspace",
  );
});

test.skipIf(!can)("the work goes into the person's branch, their own changes kept", async () => {
  const { start, site, copy, call } = await computer();
  await start(site);
  write(copy, "login.ts", "export const minutos = 60;\n\n\n\n\nexport const sessao = 'a';\n");
  run(copy, "commit", "-qam", "Sessão dura uma hora");
  write(site, "rascunho.md", "meu\n");
  const land = async () => parseMissionLand(await call({ action: "land", project: site, branch: BRANCH }));
  const landed = async () => parseMissionGitChanges(await call({ action: "changes", project: site }))?.project?.landed;
  expect(await landed()).toBe(false);
  expect(await land()).toEqual({ state: "landed", branch: "main", files: [] });
  expect(readFileSync(path.join(site, "login.ts"), "utf8")).toContain("minutos = 60");
  expect(readFileSync(path.join(site, "rascunho.md"), "utf8")).toBe("meu\n");
  expect(await landed()).toBe(true);
  expect(await land()).toEqual({ state: "already", branch: "main", files: [] });
});

test.skipIf(!can)("a mission that ended left its branch: it still comes in", async () => {
  const { start, site, copy, call, folder, grants } = await computer();
  await start(site);
  write(copy, "novo.ts", "export {};\n");
  run(copy, "add", ".");
  run(copy, "commit", "-qm", "Novo");
  await missionWorktree(folder, { action: "remove", repo: site, path: WT, branch: BRANCH }, grants);
  expect(existsSync(copy)).toBe(false);
  const land = (branch: string) => call({ action: "land", project: site, branch });
  expect(await errorCode(() => land("main"))).toBe("not_found");
  expect(await errorCode(() => land("agentes/000000cc/outra"))).toBe("not_found");
  expect(parseMissionLand(await land(BRANCH))).toMatchObject({ state: "landed" });
  expect(existsSync(path.join(site, "novo.ts"))).toBe(true);
});

test.skipIf(!can)("what would write over the person's work is left to them", async () => {
  const { start, site, copy, call } = await computer();
  await start(site);
  write(copy, "login.ts", "export const minutos = 60;\n");
  run(copy, "commit", "-qam", "Sessão dura uma hora");
  const land = async (branch = BRANCH) => parseMissionLand(await call({ action: "land", project: site, branch }));

  write(site, "login.ts", "meu rascunho\n");
  expect(await land()).toEqual({ state: "local_changes", branch: "main", files: ["login.ts"] });
  expect(readFileSync(path.join(site, "login.ts"), "utf8")).toBe("meu rascunho\n");

  run(site, "commit", "-qam", "meu");
  const head = out(site, "rev-parse", "HEAD");
  expect(await land()).toEqual({ state: "conflict", branch: "main", files: ["login.ts"] });
  expect(out(site, "rev-parse", "HEAD")).toBe(head);
  expect(out(site, "status", "--porcelain")).toBe("");

  // A merge of their own, left halfway: not ours to finish nor to take back.
  run(site, "merge", BRANCH);
  expect(existsSync(path.join(site, ".git", "MERGE_HEAD"))).toBe(true);
  expect(await land()).toMatchObject({ state: "in_progress" });
  expect(existsSync(path.join(site, ".git", "MERGE_HEAD"))).toBe(true);
  run(site, "merge", "--abort");

  expect(await errorCode(() => land("main"))).toBe("stale");
  run(site, "checkout", "-q", "--detach");
  expect(await land()).toMatchObject({ state: "no_branch" });
});
