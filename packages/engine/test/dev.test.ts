import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitSyncRepo, MissionGitChanges, MissionGitRequest } from "@dougbot/adapters";
import { LOCAL_PROJECT_PROTOCOL, MISSION_GIT_PROTOCOL } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { run } from "../../cli/src/run";
import {
  type ConnectorDeps,
  commitDevChanges,
  connectorGrantValidator,
  createAgent,
  createApiKeyConnection,
  createArtifact,
  createMission,
  type DevDeps,
  devLocalProject,
  devProject,
  editDevValue,
  fixDevCheck,
  getDevChanges,
  getDevCheckLog,
  getDevPull,
  getMission,
  grantScopes,
  landDevBranch,
  listDevIssues,
  listDevProjects,
  type MachineHub,
  MachineRequestError,
  mergeDevPull,
  missionBrief,
  noteDevGitHubEvent,
  openDevPull,
  rerunDevCheck,
  setAgentRepositories,
  setAgentScopes,
  updateDevPull,
} from "../src";
import { createAppsMcpHandler } from "../src/apps";
import { checksWord, logExcerpt } from "../src/dev/pull";
import { missionCwd, missionFilesDir } from "../src/mission-worktree";
import { addMember, type Fixture, SECRET, setup } from "./fixtures";
import { missionComputerBrain, missionRunner, pairedMachine } from "./mission-helpers";

let f: Fixture;
afterEach(async () => {
  await f?.machineHub?.stop();
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const REPO = "acme/loja";
const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
const BASE = "0".repeat(40);
const TOKEN = "ghp_secret_123456";

/** GitHub's REST API as a branch, its pull request and what runs on it. */
function fakeGitHub() {
  const state = {
    tip: null as string | null,
    pull: null as Record<string, unknown> | null,
    runs: [] as Record<string, unknown>[],
    statuses: [] as Record<string, unknown>[],
    deployments: [] as Record<string, unknown>[],
    reviews: [] as Record<string, unknown>[],
    merge: { status: 200, body: { merged: true } as Record<string, unknown> },
    log: "",
  };
  const calls: { method: string; path: string; body: unknown; auth: string | null }[] = [];
  const http = {
    apiUrl: "https://api.github.test",
    fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? "GET";
      const body = init.body ? JSON.parse(String(init.body)) : null;
      calls.push({
        method,
        path: `${url.host === "api.github.test" ? "" : url.origin}${url.pathname}${url.search}`,
        body,
        auth: new Headers(init.headers).get("authorization"),
      });
      if (url.host === "logs.github.test") return new Response(state.log);
      const path = url.pathname.replace(`/repos/${REPO}`, "");
      const no = (status = 404) => Response.json({ message: "Not Found" }, { status });
      if (method === "GET") {
        if (path === "") return Response.json({ default_branch: "main", allow_rebase_merge: false });
        if (path.startsWith("/branches/")) return state.tip ? Response.json({ commit: { sha: state.tip } }) : no();
        if (path.startsWith("/compare/")) {
          return state.tip ? Response.json({ total_commits: 1, commits: [{ sha: state.tip }] }) : no();
        }
        if (path === "/pulls") return Response.json(state.pull ? [state.pull] : []);
        if (path === "/pulls/12") return state.pull ? Response.json(state.pull) : no();
        if (path === "/pulls/12/reviews") return Response.json(state.reviews);
        if (path === "/pulls/12/comments") return Response.json([]);
        if (path.endsWith("/check-runs")) return Response.json({ check_runs: state.runs });
        if (path.endsWith("/status")) return Response.json({ statuses: state.statuses });
        if (path === "/deployments") return Response.json(state.deployments);
        if (path === "/deployments/5/statuses") {
          return Response.json([{ state: "success", environment_url: "https://frete.preview.test" }]);
        }
        if (path.startsWith("/check-runs/") && !path.endsWith("/annotations")) {
          const run = state.runs.find((r) => String(r.id) === path.split("/")[2]);
          return run ? Response.json(run) : no();
        }
        if (path === "/actions/jobs/77/logs") {
          return new Response(null, { status: 302, headers: { location: "https://logs.github.test/77?sig=x" } });
        }
        if (path === "/issues") {
          return Response.json([
            {
              number: 9,
              title: "Frete errado",
              body: "No Sul",
              html_url: "https://github.com/acme/loja/issues/9",
              labels: [{ name: "bug" }],
              user: { login: "ana" },
              updated_at: "2026-12-01T00:00:00Z",
            },
            { number: 12, title: "Um pull request", pull_request: {} },
          ]);
        }
        return no();
      }
      if (path === "/pulls" && method === "POST") {
        state.pull = pullOf({ title: body.title, draft: body.draft });
        return Response.json(state.pull, { status: 201 });
      }
      if (path === "/pulls/12/merge") {
        if (state.merge.status === 200 && state.pull) state.pull = { ...state.pull, state: "closed", merged: true };
        return Response.json(state.merge.body, { status: state.merge.status });
      }
      if (path === "/pulls/12/update-branch") {
        state.tip = NEXT;
        return Response.json({}, { status: 202 });
      }
      if (path === "/actions/jobs/77/rerun") return new Response(null, { status: 201 });
      return no();
    }) as unknown as typeof fetch,
  };
  return { state, calls, http };
}

const pullOf = (o: Record<string, unknown> = {}) => ({
  number: 12,
  html_url: "https://github.com/acme/loja/pull/12",
  title: "Frete grátis",
  state: "open",
  merged: false,
  draft: false,
  user: { login: "dougbot[bot]" },
  head: { sha: HEAD },
  base: { ref: "main" },
  mergeable: true,
  mergeable_state: "clean",
  additions: 3,
  deletions: 1,
  changed_files: 1,
  commits: 1,
  ...o,
});

const runOf = (o: Record<string, unknown> = {}) => ({
  id: 501,
  name: "typecheck",
  status: "completed",
  conclusion: "failure",
  app: { slug: "github-actions" },
  html_url: "https://github.com/acme/loja/actions/runs/40/job/77",
  details_url: "https://github.com/acme/loja/actions/runs/40/job/77",
  ...o,
});

type Git = MissionGitRequest & { op: "mission.git" };
type GitOf<A extends Git["action"]> = Extract<MissionGitRequest, { action: A }>;

/** A member who reads the mission's channel and takes no part in the mission. */
async function reader() {
  const bia = await addMember(f.db, f.org.id, "member", "Bia");
  await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, userId: bia.id });
  return bia;
}

/** An agent with GitHub on a computer, and its mission started with one file changed and nothing committed. */
async function world(o: { scopes?: string[]; github?: boolean } = {}) {
  f = await setup({
    machines: true,
    missionTools: true,
    reply: () => ({ chunks: ["ok"] }),
    brains: missionComputerBrain().brains,
  });
  const connectors: ConnectorDeps = { db: f.db, keyWrappers: [f.keyWrapper], publicUrl: "https://dougbot.test" };
  if (o.github !== false) {
    const connection = await createApiKeyConnection(connectors, f.owner.id, f.org.id, {
      connector: "github",
      apiKey: TOKEN,
    });
    await setAgentScopes(
      f.db,
      f.owner.id,
      f.org.id,
      f.agent.id,
      (
        o.scopes ?? [
          "github:git.write",
          "github:pr.read",
          "github:pr.write",
          "github:pr.merge",
          "github:actions.run",
          "github:issues.read",
        ]
      ).map((scope) => ({ connectionId: connection.id, scope })),
      connectorGrantValidator,
    );
  }
  const paired = await pairedMachine(f);
  await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "sandbox:run" }]);
  const runner = missionRunner(f.machineHub as MachineHub);
  await runner.hello(paired.token);
  const view = await createMission(f.missionDeps, f.owner.id, f.org.id, {
    agentId: f.agent.id,
    channelId: f.general.id,
    goal: "Frete grátis acima de R$ 160",
    title: "Frete grátis",
    repoDir: "repos/acme/loja",
  });
  const branch = `agentes/${view.id.replace(/-/g, "").slice(-8)}/frete-gratis`;
  await f.db
    .update(schema.missions)
    .set({
      status: "active",
      worktreeState: "ready",
      worktreePath: ".worktrees/m-1",
      branch,
      baseBranch: "main",
      baseSha: BASE,
    })
    .where(eq(schema.missions.id, view.id));
  await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.agentId, f.agent.id));

  const changes: MissionGitChanges = {
    branch,
    head: BASE,
    repo: REPO,
    files: [{ path: "frete.ts", status: "M", additions: 1, deletions: 1, loose: true }],
    more: false,
    commits: [],
  };
  const git: Git[] = [];
  const computer = { online: true, protocol: MISSION_GIT_PROTOCOL, refuse: null as string | null };
  const sync = { asked: [] as { repo: string; dir: string }[], answer: {} as Partial<GitSyncRepo> };
  const real = f.machineHub as MachineHub;
  const gh = fakeGitHub();
  const hub = {
    status: async (id: string) => {
      const s = await real.status(id);
      return s && { ...s, online: computer.online, protocol: computer.protocol };
    },
    call: async (id: string, request: { op: string }, options: object) => {
      if (request.op === "git.sync") {
        const [repo] = (request as unknown as { repos: { repo: string; dir: string }[] }).repos;
        if (!repo) return { repos: [] };
        sync.asked.push({ repo: repo.repo, dir: repo.dir });
        return { repos: [{ repo: repo.repo, dir: repo.dir, status: "cloned", head: HEAD, ...sync.answer }] };
      }
      if (request.op !== "mission.git") return real.call(id, request as never, options);
      const req = request as Git;
      git.push(req);
      if (computer.refuse && req.action !== "changes") {
        throw new MachineRequestError(computer.refuse as "stale", "frete.ts:1 changed since it was read");
      }
      if (req.action === "changes") return { changes };
      if (req.action === "diff") return { diff: { patch: "diff --git a b\n", truncated: false } };
      if (req.action === "commit") {
        changes.head = HEAD;
        changes.commits = [
          { sha: HEAD, subject: req.message.split("\n")[0] ?? "", author: "Dev", at: "2026-12-20T00:00:00Z" },
        ];
        changes.files = changes.files.map((x) => ({ ...x, loose: false }));
      }
      if (req.action === "push") gh.state.tip = changes.head;
      if (req.action === "pull") changes.head = gh.state.tip ?? changes.head;
      return {};
    },
  } as unknown as MachineHub;
  const deps: DevDeps = {
    missions: { ...f.missionDeps, hub },
    github: { db: f.db, connectors, http: gh.http, app: null },
    git: { publicUrl: "https://dougbot.test", secret: SECRET },
  };
  const at = [f.owner.id, f.org.id, view.id] as const;
  const code = (p: Promise<unknown>) =>
    p.then(
      () => "ok",
      (e: { code?: string }) => e.code ?? String(e),
    );
  return { view, branch, changes, git, computer, sync, gh, deps, at, code };
}

describe("the project of a request", () => {
  const ask = (deps: DevDeps, giveAccess?: boolean, userId = f.owner.id) =>
    createMission(f.missionDeps, userId, f.org.id, {
      agentId: f.agent.id,
      channelId: f.general.id,
      goal: "Busca sem acento",
      project: () => devProject(deps, userId, f.org.id, { agentId: f.agent.id, repo: REPO, giveAccess }),
    });

  test("comes to the agent's folder before it plans, and is in the list from the start", async () => {
    const { deps, sync } = await world();
    expect(await ask(deps)).toMatchObject({ repo: REPO, repoDir: "repos/acme/loja", status: "proposed" });
    expect(sync.asked).toEqual([{ repo: REPO, dir: "repos/acme/loja" }]);
  });

  test("an agent without GitHub is refused with nothing posted, and who manages it gives it in the same step", async () => {
    const { deps, sync, code } = await world({ scopes: [] });
    const before = (await f.db.select().from(schema.messages)).length;
    expect(await code(ask(deps))).toBe("dev.github_no_access");
    const bia = await reader();
    expect(await code(ask(deps, true, bia.id))).not.toBe("ok");
    expect((await f.db.select().from(schema.messages)).length).toBe(before);
    expect(sync.asked).toEqual([]);
    expect(await ask(deps, true)).toMatchObject({ repo: REPO });
    const scopes = (await f.db.select().from(schema.agentScopes)).map((s) => s.scope);
    // What it had stays.
    expect(scopes).toEqual(expect.arrayContaining(["sandbox:run", "connector:*"]));
    expect((await f.db.select().from(schema.auditLog)).map((r) => r.action)).toContain("agent.access_changed");
  });

  test("a download that goes on or fails says so; one that only couldn't be updated is used as it is", async () => {
    const { deps, sync, code } = await world();
    sync.answer = { status: "cloning", head: undefined };
    expect(await code(ask(deps))).toBe("dev.downloading");
    sync.answer = { status: "failed", head: undefined, message: "No space left" };
    expect(await code(ask(deps))).toBe("dev.folder");
    sync.answer = { status: "failed", message: "Local changes" };
    expect(await code(ask(deps))).toBe("ok");
  });
});

describe("the team of a request", () => {
  type Team = NonNullable<Parameters<typeof createMission>[3]["team"]>;
  const colleague = (name: string) =>
    createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name, handle: name.toLowerCase(), role: "QA", instructions: "Test.", credentialId: null },
      { model: "claude-sonnet-5-5" },
    );
  const ask = (team: Team, attachments?: string[]) =>
    createMission(f.missionDeps, f.owner.id, f.org.id, {
      agentId: f.agent.id,
      channelId: f.general.id,
      goal: "Busca sem acento",
      team,
      attachments,
    });

  test("is kept as chosen, shown on the request, and read by the lead with what each one hands back", async () => {
    await world();
    const [qa, back] = [await colleague("Tina"), await colleague("Rui")];
    const view = await ask([
      { agentId: qa.id, job: "test", delivers: "advice", note: "  No celular\n também " },
      { agentId: back.id, job: "build", delivers: "code" },
    ]);
    expect(view.team).toEqual([
      { agentId: qa.id, job: "test", delivers: "advice", note: "No celular também" },
      { agentId: back.id, job: "build", delivers: "code" },
    ]);
    const brief = (await missionBrief(f.db, view.id)) ?? "";
    expect(brief).toContain(`@${qa.handle} (Tina) tests it and hands back its written opinion: it changes no file.`);
    expect(brief).toContain('The person asked of it: "No celular também"');
    expect(brief).toContain(`@${back.handle} (Rui) builds a part of it and hands back code for you to review`);
    expect(brief).toContain("ask_agent");
    // With no team, nothing is said of one.
    expect(await missionBrief(f.db, (await ask([])).id)).not.toContain("Your team");
  });

  test("is refused, with nothing posted, when it repeats the lead or names nobody here", async () => {
    const { code } = await world();
    const before = (await f.db.select().from(schema.messages)).length;
    const lead = { agentId: f.agent.id, job: "review", delivers: "advice" } as const;
    expect(await code(ask([lead]))).toBe("dev.team_repeated");
    expect(await code(ask([{ ...lead, agentId: crypto.randomUUID() }]))).toBe("dev.team_agent_gone");
    expect(await code(ask(Array.from({ length: 6 }, () => ({ ...lead, agentId: crypto.randomUUID() }))))).toBe(
      "dev.team_too_big",
    );
    expect((await f.db.select().from(schema.messages)).length).toBe(before);
  });

  test("files go on the message that starts it and are named to the lead; another person's are refused", async () => {
    const { code } = await world();
    const { id } = await createArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Tela da busca",
      content: { kind: "document", markdown: "# Busca" },
    });
    const view = await ask([], [id]);
    const [root] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, view.threadId));
    expect(root?.meta).toMatchObject({ missionStart: {}, artifacts: [{ id, title: "Tela da busca" }] });
    const notices = (await f.db.select().from(schema.messages)).map((m) => JSON.stringify([m.body, m.meta]));
    expect(notices.some((n) => n.includes("read_artifact") && n.includes(id))).toBe(true);
    expect(await code(ask([], [crypto.randomUUID()]))).toBe("message.attachment_not_found");
  });
});

describe("a mission's folder", () => {
  test("says what changed, keeps its repository for the list, and why there is nothing to read", async () => {
    const { deps, at, computer, view } = await world();
    const read = await getDevChanges(deps, ...at);
    expect(read).toMatchObject({ state: "ready", busy: false, changes: { files: [{ path: "frete.ts" }] } });
    expect((await getMission(f.missionDeps, f.owner.id, f.org.id, view.id)).repo).toBe(REPO);
    computer.protocol = MISSION_GIT_PROTOCOL - 1;
    expect((await getDevChanges(deps, ...at)).state).toBe("outdated");
    computer.online = false;
    expect((await getDevChanges(deps, ...at)).state).toBe("offline");
    await f.db.update(schema.missions).set({ worktreeState: "removed" });
    expect((await getDevChanges(deps, ...at)).state).toBe("removed");
  });

  test("someone outside the mission reads and never writes, and nobody writes while the agent does", async () => {
    const { deps, at, git, computer, code } = await world();
    const edit = { file: "frete.ts", line: 1, column: 22, from: "20000", to: "16000" };
    const other = await reader();
    expect((await getDevChanges(deps, other.id, f.org.id, at[2])).state).toBe("ready");
    expect(await code(editDevValue(deps, other.id, f.org.id, at[2], edit))).toBe("mission.not_allowed");
    await editDevValue(deps, ...at, edit);
    expect(git.at(-1)).toMatchObject({ action: "edit", path: ".worktrees/m-1", ...edit });
    computer.refuse = "stale";
    expect(await code(editDevValue(deps, ...at, edit))).toBe("dev.stale");
    computer.refuse = null;
    const [mission] = await f.db.select().from(schema.missions);
    const [message] = await f.db.select().from(schema.messages);
    await f.db.insert(schema.agentRuns).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: mission?.channelId as string,
      threadRootId: mission?.threadRootId as string,
      triggerMessageId: message?.id as string,
      trigger: "mention",
      hop: 1,
      status: "running",
      startedAt: new Date(),
    });
    expect((await getDevChanges(deps, ...at)).busy).toBe(true);
    expect(await code(editDevValue(deps, ...at, edit))).toBe("dev.busy");
    expect(await code(commitDevChanges(deps, ...at, { push: true }))).toBe("dev.busy");
  });

  test("a commit is the agent's, with the branch pushed through our proxy under its own credential", async () => {
    const { deps, at, git, branch, gh } = await world();
    const done = await commitDevChanges(deps, ...at, { message: "  Frete a partir de 160 ", push: true });
    expect(done).toMatchObject({ pushed: true, changes: { commits: [{ subject: "Frete a partir de 160" }] } });
    const commit = git.find((g) => g.action === "commit") as unknown as GitOf<"commit">;
    expect(commit.author.email).not.toContain(f.owner.email);
    const push = git.find((g) => g.action === "push") as unknown as { proxy: { base: string } };
    expect(push).toMatchObject({ branch, repo: REPO });
    expect(push.proxy.base).toStartWith("https://dougbot.test/api/git/");
    expect(JSON.stringify(push)).not.toContain(TOKEN);
    expect(gh.state.tip).toBe(HEAD);
    const actions = (await f.db.select().from(schema.auditLog)).map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(["dev.committed", "dev.pushed"]));
  });
});

describe("the branch on GitHub", () => {
  test("opens the pull request with what was asked, pushing first, and GitHub's news go to the mission", async () => {
    const { deps, at, git, gh, branch, view } = await world();
    expect(await getDevPull(deps, ...at)).toMatchObject({ state: "ready", pull: null, remoteSha: null });
    await commitDevChanges(deps, ...at, {});
    const opened = await openDevPull(deps, ...at, {});
    expect(git.map((g) => g.action)).toContain("push");
    const post = gh.calls.find((c) => c.method === "POST" && c.path.endsWith("/pulls"));
    expect(post?.body).toMatchObject({ title: "Frete grátis", head: branch, base: "main", draft: false });
    expect(JSON.stringify(post?.body)).toContain("Frete grátis acima de R$ 160");
    expect(opened.pull).toMatchObject({ number: 12, merge: "ready", methods: ["squash", "merge"] });
    expect((await getDevPull(deps, ...at)).remoteCommits).toEqual([HEAD]);
    expect(await f.db.select().from(schema.githubItems)).toMatchObject([
      { repo: REPO, number: 12, authored: true, agentId: f.agent.id, threadId: view.threadId },
    ]);
    expect((await getMission(f.missionDeps, f.owner.id, f.org.id, view.id)).pull).toMatchObject({
      number: 12,
      state: "open",
      checks: "none",
    });
  });

  test("shows checks of every kind, reviews and where the branch is published", async () => {
    const { deps, at, gh, view } = await world();
    gh.state.tip = HEAD;
    gh.state.pull = pullOf({ mergeable_state: "blocked" });
    gh.state.runs = [runOf(), runOf({ id: 502, name: "lint", conclusion: "success" })];
    gh.state.statuses = [{ context: "ci/deploy", state: "pending", target_url: "javascript:alert(1)" }];
    gh.state.deployments = [
      { id: 5, environment: "Preview" },
      { id: 4, environment: "Preview" },
    ];
    gh.state.reviews = [
      {
        id: 1,
        user: { login: "bia" },
        state: "CHANGES_REQUESTED",
        body: "Falta o Sul",
        html_url: "https://github.com/r",
      },
      { id: 2, user: { login: "bia" }, state: "COMMENTED", body: "" },
    ];
    const read = await getDevPull(deps, ...at);
    expect(read.checks.map((c) => [c.name, c.status, c.actions, c.url !== null])).toEqual([
      ["typecheck", "failed", true, true],
      ["lint", "passed", true, true],
      ["ci/deploy", "running", false, false],
    ]);
    expect(read.previews).toEqual([{ name: "Preview", url: "https://frete.preview.test", state: "ready" }]);
    expect(read.pull).toMatchObject({ merge: "blocked", reviews: [{ login: "bia", state: "changes_requested" }] });
    // The list says the same from what was kept: what failed, and that GitHub holds the merge.
    expect((await getMission(f.missionDeps, f.owner.id, f.org.id, view.id)).pull).toMatchObject({
      checks: "failed",
      merge: "blocked",
    });
    expect(gh.calls.every((c) => c.auth === `Bearer ${TOKEN}`)).toBe(true);
  });

  test("merges only this mission's pull request, on the commit that was shown", async () => {
    const { deps, at, gh, code } = await world();
    gh.state.tip = HEAD;
    gh.state.pull = pullOf();
    const merge = { number: 12, headSha: HEAD, method: "squash" as const };
    expect(await code(mergeDevPull(deps, ...at, { ...merge, number: 13 }))).toBe("dev.stale");
    gh.state.merge = { status: 409, body: { message: "Head branch was modified" } };
    expect(await code(mergeDevPull(deps, ...at, merge))).toBe("dev.stale");
    gh.state.merge = { status: 405, body: { message: "Review required" } };
    expect(await code(mergeDevPull(deps, ...at, merge))).toBe("dev.github_refused");
    gh.state.merge = { status: 200, body: { merged: true } };
    expect((await mergeDevPull(deps, ...at, merge)).pull?.state).toBe("merged");
    expect(gh.calls.filter((c) => c.method === "PUT").at(-1)?.body).toEqual({ sha: HEAD, merge_method: "squash" });
    const outside = await reader();
    expect(await code(mergeDevPull(deps, outside.id, f.org.id, at[2], merge))).toBe("mission.not_allowed");
  });

  test("bringing main in moves the branch on GitHub and the folder follows", async () => {
    const { deps, at, gh, git, changes } = await world();
    gh.state.tip = HEAD;
    gh.state.pull = pullOf({ mergeable_state: "behind" });
    await updateDevPull(deps, ...at, { number: 12, headSha: HEAD }, 1);
    expect(git.at(-1)?.action).toBe("pull");
    expect(changes.head).toBe(NEXT);
  });

  test("a failed check shows its log, runs again and goes to the agent as outside text", async () => {
    const { deps, at, gh } = await world();
    gh.state.tip = HEAD;
    gh.state.pull = pullOf();
    gh.state.runs = [runOf()];
    gh.state.log = [
      "2026-12-20T10:00:00.0000000Z ##[group]Run bun run typecheck",
      "2026-12-20T10:00:01.0000000Z \u001b[31mfrete.ts(3,1): error TS2322\u001b[0m",
      "2026-12-20T10:00:02.0000000Z ##[error]Process completed with exit code 1.",
      ...Array.from({ length: 300 }, (_, i) => `2026-12-20T10:00:03.0000000Z cleanup ${i}`),
    ].join("\n");
    const { log } = await getDevCheckLog(deps, ...at, "501");
    expect(log.split("\n").slice(0, 3)).toEqual([
      "Run bun run typecheck",
      "frete.ts(3,1): error TS2322",
      "Process completed with exit code 1.",
    ]);
    // GitHub's signed address never gets our token.
    expect(gh.calls.find((c) => c.path.startsWith("https://logs.github.test"))?.auth).toBeNull();
    await rerunDevCheck(deps, ...at, "501");
    expect(gh.calls.some((c) => c.method === "POST" && c.path.endsWith("/actions/jobs/77/rerun"))).toBe(true);
    await fixDevCheck(deps, ...at, "501");
    const said = await f.db.select().from(schema.messages);
    expect(said.some((m) => m.meta.bodyCode === "dev_check_fix")).toBe(true);
    const toAgent = JSON.stringify(said.map((m) => m.meta.missionInbox ?? m.meta.notice ?? null));
    expect(toAgent).toContain("<external_data");
    expect(toAgent).toContain("TS2322");
  });

  test("before the agent fixes a check, its folder takes the commits GitHub has", async () => {
    const { deps, at, gh, git, changes, computer } = await world();
    gh.state.tip = NEXT;
    gh.state.pull = pullOf();
    gh.state.runs = [runOf()];
    gh.state.log = "##[error]Process completed with exit code 1.";
    await fixDevCheck(deps, ...at, "501");
    expect(git.some((g) => g.action === "pull")).toBe(true);
    expect(changes.head).toBe(NEXT);
    const inbox = async () =>
      JSON.stringify((await f.db.select().from(schema.messages)).map((m) => m.meta.missionInbox ?? null));
    expect(await inbox()).not.toContain("changes of its own");
    // A folder with its own changes can't follow by itself: the agent is told to bring them in.
    computer.refuse = "stale";
    await fixDevCheck(deps, ...at, "501");
    expect(await inbox()).toContain("changes of its own: bring them in first");
  });

  test("says which way GitHub is missing, and never lends what the agent wasn't given", async () => {
    const { deps, at, gh, code } = await world({ scopes: ["github:git.write", "github:pr.read"] });
    gh.state.tip = HEAD;
    gh.state.pull = pullOf();
    expect((await getDevPull(deps, ...at)).can).toMatchObject({ read: true, push: true, open: false, merge: false });
    expect(await code(mergeDevPull(deps, ...at, { number: 12, headSha: HEAD, method: "squash" }))).toBe(
      "dev.github_no_access",
    );
    await setAgentRepositories(f.db, f.owner.id, f.org.id, f.agent.id, ["acme/outro"]);
    expect(await getDevPull(deps, ...at)).toMatchObject({ state: "no_github", miss: "repo_not_allowed", pull: null });
  });

  test("with no GitHub in the workspace the folder still works and the branch says so", async () => {
    const { deps, at, code } = await world({ github: false });
    expect(await getDevPull(deps, ...at)).toMatchObject({ state: "no_github", miss: "not_connected", repo: REPO });
    expect((await commitDevChanges(deps, ...at, {})).changes?.commits).toHaveLength(1);
    expect(await code(commitDevChanges(deps, ...at, { push: true }))).toBe("dev.github_not_connected");
  });

  test("a repository's open issues start a request; pull requests aren't issues", async () => {
    const { deps } = await world();
    const ask = { agentId: f.agent.id, repo: REPO };
    expect(await listDevIssues(deps, f.owner.id, f.org.id, ask)).toMatchObject([
      { number: 9, title: "Frete errado", labels: ["bug"] },
    ]);
    expect(await listDevIssues(deps, f.owner.id, f.org.id, { ...ask, q: "nada" })).toEqual([]);
  });

  test("GitHub's webhook tells the mission of its branch, and only in the workspace that installed the app", async () => {
    const { branch, view } = await world();
    const payload = (o: Record<string, unknown>) => ({
      installation: { id: 7 },
      repository: { full_name: REPO },
      ...o,
    });
    const merged = payload({ pull_request: { ...pullOf({ merged: true, state: "closed" }), head: { ref: branch } } });
    const deps = { db: f.db, pubsub: f.pubsub };
    expect(await noteDevGitHubEvent(deps, "pull_request", merged)).toBe(0);
    await f.db.insert(schema.githubAppInstallations).values({
      orgId: f.org.id,
      installationId: 7,
      accountLogin: "acme",
      accountType: "Organization",
      repositorySelection: "all",
      createdByUserId: f.owner.id,
    });
    expect(await noteDevGitHubEvent(deps, "pull_request", merged)).toBe(1);
    expect(await getMission(f.missionDeps, f.owner.id, f.org.id, view.id)).toMatchObject({
      repo: REPO,
      pull: { number: 12, state: "merged" },
    });
    expect(await noteDevGitHubEvent(deps, "push", payload({ ref: `refs/heads/${branch}` }))).toBe(1);
    expect(await noteDevGitHubEvent(deps, "push", payload({ ref: "refs/heads/main" }))).toBe(0);
    expect(await noteDevGitHubEvent(deps, "star", payload({}))).toBe(0);
  });
});

describe("a project in a folder of the computer", () => {
  const SITE = "/home/ana/projetos/site";
  const project = { path: SITE, name: "site", branch: "main", repo: null };

  /** The world with a folder allowed for the agent and a runner that lists and lands. */
  async function local() {
    const w = await world();
    const [machine] = await f.db.select().from(schema.machines);
    if (!machine) throw new Error("no machine");
    const tools = { commands: true, files: true, browser: true } as unknown as Record<string, boolean>;
    await f.db
      .update(schema.machines)
      .set({
        protocol: LOCAL_PROJECT_PROTOCOL,
        os: "linux",
        access: { folders: [{ path: "/home/ana/projetos", agents: [f.agent.id] }], tools } as never,
      })
      .where(eq(schema.machines.id, machine.id));
    w.computer.protocol = LOCAL_PROJECT_PROTOCOL;
    const asked: Git[] = [];
    const land = { state: "landed", branch: "main", files: [] as string[] };
    const inner = w.deps.missions.hub as MachineHub;
    const hub = {
      status: inner.status,
      call: async (id: string, request: Git, options: object) => {
        if (request.op !== "mission.git") return inner.call(id, request as never, options as never);
        if (request.action === "projects") {
          asked.push(request);
          return { projects: request.at === undefined || request.at.startsWith(SITE) ? [project] : [] };
        }
        if (request.action === "land") {
          asked.push(request);
          return { land };
        }
        return inner.call(id, request as never, options as never);
      },
    } as unknown as MachineHub;
    const deps: DevDeps = { ...w.deps, missions: { ...w.deps.missions, hub } };
    const ask = (folder: string, userId = f.owner.id) =>
      createMission(deps.missions, userId, f.org.id, {
        agentId: f.agent.id,
        channelId: f.general.id,
        goal: "Arruma o login",
        project: () => devLocalProject(deps, userId, f.org.id, { agentId: f.agent.id, folder }),
      });
    return { ...w, deps, asked, land, ask, machine };
  }

  test("is listed to who connected the computer, and says why there is none", async () => {
    const w = await local();
    const list = (userId = f.owner.id, at?: string) =>
      listDevProjects(w.deps, userId, f.org.id, { agentId: f.agent.id, at });
    expect(await list()).toMatchObject({ state: "ready", folders: ["/home/ana/projetos"], projects: [project] });
    await list(f.owner.id, `${SITE}/src`);
    expect(w.asked.at(-1)).toMatchObject({ action: "projects", at: `${SITE}/src` });

    const other = (await addMember(f.db, f.org.id, "member")).id;
    expect(await list(other)).toEqual({ state: "not_yours", computer: null, folders: [], projects: [] });
    w.computer.protocol = LOCAL_PROJECT_PROTOCOL - 1;
    expect(await list()).toMatchObject({ state: "outdated", projects: [] });
    w.computer.online = false;
    expect(await list()).toMatchObject({ state: "offline", projects: [] });
  });

  test("starts a request there, and one that wasn't allowed is refused with nothing posted", async () => {
    const w = await local();
    const posted = async () => (await f.db.select().from(schema.messages)).length;
    const before = await posted();
    expect(await w.code(w.ask("/home/ana/secreto"))).toBe("mission.folder_not_allowed");
    const other = (await addMember(f.db, f.org.id, "member")).id;
    const theirs = devLocalProject(w.deps, other, f.org.id, { agentId: f.agent.id, folder: SITE });
    expect(await w.code(theirs)).toBe("dev.not_your_computer");
    expect(await posted()).toBe(before);

    const view = await w.ask(`${SITE}/src`);
    expect(view.repoDir).toBe(SITE);
    // Nothing of ours is written in the person's folder while there is no copy.
    const [row] = await f.db.select().from(schema.missions).where(eq(schema.missions.id, view.id));
    if (!row) throw new Error("no mission");
    expect(missionFilesDir(row)).toBeNull();
    expect(missionCwd(row)).toBe(SITE);
    // Asked for in full by the agent too: the server refuses what the computer didn't allow.
    for (const [repoDir, code] of [
      ["/home/ana/projetosecreto", "mission.folder_not_allowed"],
      ["/home/ana/projetos/../secreto", "mission.bad_folder"],
      [`/home/ana/projetos/${"a".repeat(300)}`, "mission.bad_folder"],
    ] as const) {
      const again = createMission(w.deps.missions, f.owner.id, f.org.id, {
        agentId: f.agent.id,
        channelId: f.general.id,
        goal: "Outra",
        repoDir,
      });
      expect(await w.code(again)).toBe(code);
    }
  });

  test("the work goes into the folder by a press of who owns it, committed first", async () => {
    const w = await local();
    expect(await w.code(landDevBranch(w.deps, ...w.at))).toBe("dev.not_local");
    await f.db.update(schema.missions).set({ repoDir: SITE }).where(eq(schema.missions.id, w.view.id));

    const got = await landDevBranch(w.deps, ...w.at);
    expect(got.land).toEqual({ state: "landed", branch: "main", files: [] });
    expect(w.git.map((r) => r.action)).toContain("commit");
    expect(w.asked.at(-1)).toMatchObject({ action: "land", project: SITE, branch: w.branch });
    expect(w.git.filter((r) => r.action === "changes").at(-1)).toMatchObject({ project: SITE });
    const rows = async () =>
      (await f.db.select().from(schema.auditLog)).filter((r) => r.action === "dev.landed").length;
    expect(await rows()).toBe(1);

    // In the way of something of theirs: said, and nothing recorded as done.
    w.land.state = "conflict";
    w.land.files = ["frete.ts"];
    expect((await landDevBranch(w.deps, ...w.at)).land).toMatchObject({ state: "conflict", files: ["frete.ts"] });
    expect(await rows()).toBe(1);

    // The mission ended and its copy is gone: the branch is still in the project.
    await f.db
      .update(schema.missions)
      .set({ status: "done", worktreeState: "removed" })
      .where(eq(schema.missions.id, w.view.id));
    w.land.state = "landed";
    expect(await landDevBranch(w.deps, ...w.at)).toMatchObject({ state: "removed", land: { state: "landed" } });
  });

  test("the agent is told whose folder it is", async () => {
    const w = await local();
    await f.db.update(schema.missions).set({ repoDir: SITE }).where(eq(schema.missions.id, w.view.id));
    const brief = await missionBrief(f.db, w.view.id);
    expect(brief).toContain("the person's own folder");
    // Where it is stays unsaid: nothing for the agent to go to.
    expect(brief).not.toContain(SITE);
  });
});

test("the checks' word says a failure first, and a log with no error is its end", () => {
  const of = (...s: ("passed" | "failed" | "running" | "skipped")[]) => checksWord(s.map((status) => ({ status })));
  expect([of(), of("skipped"), of("passed", "skipped"), of("passed", "running"), of("running", "failed")]).toEqual([
    "none",
    "none",
    "passed",
    "running",
    "failed",
  ]);
  expect(logExcerpt("a\nb\nc\n\n", 2)).toBe("b\nc");
});

/**
 * The `doug` command against the server's own tools (docs/adr/doug-0219-local-folder-and-cli.md): what each side says
 * is held here, by running the one with the other.
 */
describe("the doug command", () => {
  /** A project of the person's, a config folder of its own, and `doug …` run there with its answer read. */
  async function terminal(o: { allowed?: boolean; origin?: string } = {}) {
    const w = await world();
    const [machine] = await f.db.select().from(schema.machines);
    if (!machine) throw new Error("no machine");
    const home = realpathSync(mkdtempSync(join(tmpdir(), "doug-cli-")));
    const site = join(home, "site");
    mkdirSync(site);
    const git = (...args: string[]) => execFileSync("git", ["-C", site, ...args], { stdio: "ignore" });
    git("init", "-b", "main");
    if (o.origin) git("remote", "add", "origin", o.origin);
    writeFileSync(join(site, "solto.ts"), "1\n");
    // This computer is the agent's: the runner's home here has its id.
    mkdirSync(join(home, ".dougbot-runner"));
    writeFileSync(join(home, ".dougbot-runner", "config.json"), JSON.stringify({ machineId: machine.id }));
    const tools = { commands: true, files: true, browser: true };
    const folders = o.allowed === false ? [] : [{ path: home, agents: [f.agent.id] }];
    await f.db
      .update(schema.machines)
      .set({ protocol: LOCAL_PROJECT_PROTOCOL, os: "linux", access: { folders, tools } as never })
      .where(eq(schema.machines.id, machine.id));
    w.computer.protocol = LOCAL_PROJECT_PROTOCOL;
    const land = { state: "landed", branch: "main", files: [] as string[] };
    const inner = w.deps.missions.hub as MachineHub;
    const hub = {
      status: inner.status,
      call: async (id: string, request: Git, options: object) => {
        if (request.op === "mission.git" && request.action === "projects")
          return {
            projects: folders.length ? [{ path: site, name: "site", branch: "main", repo: null, loose: 1 }] : [],
          };
        if (request.op === "mission.git" && request.action === "land") return { land };
        return inner.call(id, request as never, options as never);
      },
    } as unknown as MachineHub;
    const handler = createAppsMcpHandler(
      {
        db: f.db,
        pubsub: f.pubsub,
        rateLimiter: { consume: async () => ({ allowed: true, remaining: 1, resetAt: new Date() }) } as never,
        publicUrl: "https://dougbot.test",
        dev: { ...w.deps, missions: { ...w.deps.missions, hub } },
      },
      { version: "test", maxBodyBytes: 1_000_000 },
    );
    const principal = {
      grantId: crypto.randomUUID(),
      orgId: f.org.id,
      orgName: "Acme",
      userId: f.owner.id,
      personName: "Ana",
      scopes: ["read", "write"] as ("read" | "write")[],
      app: { name: "doug", brand: null, host: null, kind: "dcr" },
      refusal: null,
    };
    const doug = async (...argv: string[]) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const into = (said: string[]) => ({ write: (text: string) => said.push(text), isTTY: false }) as never;
      const exit = await run({
        argv,
        cwd: site,
        env: {
          HOME: home,
          DOUG_TOKEN: "agp_test",
          DOUG_SERVER: "https://dougbot.test",
          DOUGBOT_LANG: "pt",
          DOUGBOT_RUNNER_HOME: join(home, ".dougbot-runner"),
        },
        stdin: { isTTY: false } as never,
        stdout: into(stdout),
        stderr: into(stderr),
        fetch: async (url, init) => handler(new Request(url, init), principal),
      });
      const out = stdout.join("");
      return { exit, stdout: out, stderr: stderr.join(""), json: () => JSON.parse(out) };
    };
    const rest = async (id: string, change: Partial<typeof schema.missions.$inferInsert>) => {
      await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.agentId, f.agent.id));
      await f.db.update(schema.missions).set(change).where(eq(schema.missions.id, id));
    };
    return { ...w, home, site, land, doug, rest, handle: f.agent.handle };
  }

  test("asks in this folder, waits for the yes, and works on this folder's latest request with no id", async () => {
    const w = await terminal();
    const asked = await w.doug("dev", "arruma", "o", "login", "--sem-esperar", "--json");
    expect({ exit: asked.exit, err: asked.exit ? asked.stdout : "" }).toEqual({ exit: 0, err: "" });
    const made = asked.json();
    expect(made).toMatchObject({ state: "planning", project: { repo: null, folder: w.site }, settled: false });
    expect(asked.stderr).toContain("1 arquivo alterado sem commit fica fora da cópia.");
    // In the conversation it says it came through the command, as this person.
    const [message] = await f.db.select().from(schema.messages).where(eq(schema.messages.body, "arruma o login"));
    expect(message).toMatchObject({ origin: "mcp", authorUserId: f.owner.id });
    expect(message?.meta).toMatchObject({ via: { name: "doug" } });

    await f.db.insert(schema.missionPlanVersions).values({
      orgId: f.org.id,
      missionId: made.id,
      version: 1,
      items: [{ id: "i1", title: "Trocar a rota \u001b[2Jdo login", status: "todo" }],
    });
    await w.rest(made.id, { planVersion: 1, planTotal: 1 });
    const ready = await w.doug("status", "--json");
    expect(ready.json()).toMatchObject({ id: made.id, state: "plan_ready", settled: true });
    // On a terminal: words, the plan, and nothing an agent wrote that the screen would obey.
    const said = await w.doug("status");
    expect(said.stderr).toContain("plano pronto, esperando o seu sim");
    expect(said.stderr).toContain("1. Trocar a rota [2Jdo login");
    expect(said.stderr).not.toContain("\u001b[2J");
    expect(said.stdout).toBe("");

    await w.rest(made.id, {
      status: "active",
      worktreeState: "ready",
      worktreePath: ".worktrees/m-2",
      branch: w.branch,
      baseBranch: "main",
      baseSha: BASE,
    });
    const status = await w.doug("status", made.id.slice(-8), "--json");
    expect(status.json()).toMatchObject({ state: "idle", changes: { files: [{ path: "frete.ts" }] } });
    const patch = await w.doug("diff");
    expect({ exit: patch.exit, out: patch.stdout }).toEqual({ exit: 0, out: "diff --git a b\n" });

    const landed = await w.doug("apply");
    expect({ exit: landed.exit, said: landed.stderr }).toEqual({
      exit: 0,
      said: expect.stringContaining("O trabalho está na sua pasta, em main"),
    });
    w.land.state = "conflict";
    w.land.files = ["frete.ts"];
    const held = await w.doug("apply");
    expect(held.exit).toBe(1);
    expect(held.stderr).toContain("main mudou nos mesmos lugares. Sua pasta ficou como estava.");
    const pr = await w.doug("pr", "--json");
    expect(pr.json()).toMatchObject({ pull: { url: "https://github.com/acme/loja/pull/12", state: "open" } });
  });

  test("a folder nobody allowed is refused with what the person runs, and nothing is asked", async () => {
    const w = await terminal({ allowed: false });
    const count = async () => (await f.db.select().from(schema.missions)).length;
    const before = await count();
    const got = await w.doug("dev", "arruma o login", "--json");
    expect(got.exit).toBe(1);
    expect(got.json().error).toEqual({
      code: "cli.folder_not_allowed",
      message: `${w.site} não está liberada para este agente neste computador.`,
      fix: `Libere com: dougbot-runner folders allow ${w.site} --agent ${w.handle}`,
    });
    expect(await count()).toBe(before);
  });

  test("an AI that isn't there, a request that isn't, and who there is", async () => {
    const w = await terminal();
    const ai = await w.doug("dev", "x", "--ia", "hal", "--json");
    expect(ai.json().error).toMatchObject({ code: "dev.ai_unknown", message: expect.stringContaining("hal") });
    expect((await w.doug("status", "ffffffff", "--json")).json().error.code).toBe("cli.unknown_id");
    expect((await w.doug("agents", "--json")).json()).toMatchObject({
      workspace: { id: f.org.id, name: "Acme" },
      person: "Ana",
      agents: [{ handle: w.handle, ready: true, here: true }],
    });
    expect((await w.doug("projects", "--json")).json()).toMatchObject({ projects: [{ path: w.site }] });
  });
});
