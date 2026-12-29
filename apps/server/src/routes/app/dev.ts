import {
  activateDevOrca,
  commitDevChanges,
  connectDevOrca,
  type DevDeps,
  discardDevFiles,
  editDevValue,
  fixDevCheck,
  getDevBridge,
  getDevChanges,
  getDevCheckLog,
  getDevComputerTools,
  getDevDiff,
  getDevPull,
  landDevBranch,
  listDevIssues,
  listDevProjects,
  mergeDevPull,
  openDevPull,
  postDevBridgeSummary,
  readDevBridgeSession,
  rerunDevCheck,
  sendDevBridgeSession,
  startDevOrcaSession,
  startDevT3Session,
  stopDevBridgeSession,
  updateDevPull,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { githubAccess } from "../github-app";
import { type AppDeps, described, OrgParams, objectBody, organizationRoutes, returns, scalar } from "./context";

const tags = ["Dev"];

const File = z.object({
  path: scalar.text,
  from: described.optionalText("Renamed from."),
  status: z.enum(["A", "M", "D", "R"]),
  additions: described.nullableNumber("null: a binary file."),
  deletions: scalar.nullableNumber,
  loose: described.boolean("It has changes no commit has yet."),
});

const Changes = z
  .object({
    state: z
      .enum([
        "ready",
        "not_started",
        "preparing",
        "failed",
        "removed",
        "no_git",
        "no_computer",
        "offline",
        "outdated",
        "unreadable",
      ])
      .openapi({ description: "Why there is no folder to read now; `ready` when there is." }),
    why: scalar.nullableText,
    changes: z
      .object({
        branch: scalar.text,
        head: scalar.text,
        repo: scalar.nullableText,
        files: z.array(File),
        more: scalar.boolean,
        commits: z.array(z.object({ sha: scalar.text, subject: scalar.text, author: scalar.text, at: scalar.text })),
        project: z.object({ branch: scalar.text, landed: scalar.boolean }).optional().openapi({
          description: "The project is a folder of the computer: the branch there now, and whether it has this work.",
        }),
      })
      .nullable(),
    dir: described.nullableText("The mission's copy of the project, from the agent's folder; null until it is there."),
    busy: described.boolean("The agent is writing in the folder now: people only read."),
  })
  .openapi("DevChanges");

const Check = z.object({
  id: scalar.text,
  name: scalar.text,
  status: z.enum(["queued", "running", "passed", "failed", "skipped", "canceled"]),
  summary: scalar.nullableText,
  url: scalar.nullableText,
  startedAt: scalar.nullableText,
  completedAt: scalar.nullableText,
  actions: described.boolean("It ran on GitHub Actions: its log is read and it runs again here."),
});

const Method = z.enum(["squash", "merge", "rebase"]);

const Pull = z
  .object({
    state: z.enum(["ready", "no_branch", "no_repo", "no_github"]),
    miss: z.enum(["not_connected", "repo_not_allowed", "no_access", "not_installed", "unreachable"]).nullable(),
    repo: scalar.nullableText,
    branch: scalar.nullableText,
    baseBranch: scalar.nullableText,
    remoteSha: described.nullableText("The branch's tip on GitHub; null until it is pushed."),
    remoteCommits: z.array(scalar.text).nullable().openapi({
      description: "The branch's commits on GitHub past its base; null when GitHub didn't list them all.",
    }),
    compareUrl: scalar.nullableText,
    pull: z
      .object({
        number: scalar.number,
        url: scalar.text,
        title: scalar.text,
        state: z.enum(["open", "closed", "merged"]),
        draft: scalar.boolean,
        author: scalar.text,
        headSha: scalar.text,
        baseBranch: scalar.text,
        merge: z.enum(["ready", "conflict", "behind", "blocked", "checking"]),
        additions: scalar.number,
        deletions: scalar.number,
        files: scalar.number,
        commits: scalar.number,
        methods: z.array(Method),
        reviews: z.array(
          z.object({
            id: scalar.number,
            login: scalar.text,
            state: z.enum(["approved", "changes_requested", "commented", "dismissed"]),
            body: scalar.text,
            url: scalar.text,
            at: scalar.text,
          }),
        ),
        comments: z.array(
          z.object({
            id: scalar.number,
            login: scalar.text,
            path: scalar.text,
            line: scalar.nullableNumber,
            body: scalar.text,
            url: scalar.text,
            at: scalar.text,
          }),
        ),
      })
      .nullable(),
    checks: z.array(Check),
    previews: z
      .array(z.object({ name: scalar.text, url: scalar.nullableText, state: z.enum(["ready", "building", "failed"]) }))
      .openapi({ description: "Where the branch is published to look at (GitHub's deployments: Vercel, Netlify…)." }),
    can: z
      .object({
        read: scalar.boolean,
        push: scalar.boolean,
        open: scalar.boolean,
        update: scalar.boolean,
        merge: scalar.boolean,
        rerun: scalar.boolean,
        issues: scalar.boolean,
      })
      .openapi({ description: "What the mission's agent holds on GitHub." }),
  })
  .openapi("DevPull");

const LocalProjects = z
  .object({
    state: z
      .enum(["ready", "no_computer", "not_yours", "offline", "outdated"])
      .openapi({ description: "Why there is no folder to list; `ready` when they were read." }),
    computer: z
      .object({ id: scalar.text, name: scalar.text, os: scalar.text, kind: scalar.text, system: scalar.boolean })
      .nullable(),
    folders: z.array(scalar.text).openapi({ description: "Allowed for this agent, on the computer itself." }),
    projects: z.array(
      z.object({
        path: scalar.text,
        name: scalar.text,
        branch: scalar.text,
        repo: scalar.nullableText,
        loose: described.optionalNumber("With `at`: files no commit has."),
      }),
    ),
  })
  .openapi("DevLocalProjects");

const Land = z.object({
  state: z.enum(["landed", "already", "conflict", "local_changes", "in_progress", "no_branch"]),
  branch: described.text("What the person has checked out in the folder."),
  files: z.array(scalar.text).openapi({ description: "The ones in conflict, or changed there and not committed." }),
});

const MissionParams = OrgParams.extend({ missionId: scalar.uuid });
const CheckParams = MissionParams.extend({ checkId: z.string().min(1).max(200) });
const BridgeSessionParams = MissionParams.extend({
  tool: z.enum(["t3", "orca"]),
  sessionId: z.string().min(1).max(160),
});
const Path = z.string().min(1).max(1000);
const Sha = z.string().regex(/^[0-9a-f]{40,64}$/);

const BridgeToolState = z.enum(["ready", "not_installed", "not_running", "unreachable_boxed", "system_mode", "error"]);
const BridgeToolStatus = z.object({
  state: BridgeToolState,
  version: scalar.optionalText,
  why: scalar.optionalText,
  running: scalar.optionalBoolean,
  syncedCount: z.number().int().min(0).optional(),
});
const BridgeOrcaAgent = z.enum(["claude", "codex", "opencode"]);
const BridgeSession = z.object({
  id: scalar.text,
  tool: z.enum(["t3", "orca"]),
  kind: z.enum(["thread", "agent", "worker"]),
  title: scalar.text,
  state: z.enum(["working", "waiting", "idle", "done", "failed", "unknown"]),
  model: scalar.optionalText,
  agent: scalar.optionalText,
  updatedAt: scalar.optionalText,
  summary: scalar.optionalText,
  canSend: scalar.boolean,
  canStop: scalar.boolean,
  pendingQuestion: scalar.optionalText,
});
const BridgeComputerTools = z
  .object({
    state: z.enum(["ready", "no_computer", "offline", "outdated", "unreadable"]),
    why: scalar.nullableText,
    machineName: scalar.nullableText,
    orca: BridgeToolStatus.nullable(),
    t3: BridgeToolStatus.nullable(),
    orcaAgents: z.array(BridgeOrcaAgent),
    canDriveOrca: scalar.boolean,
  })
  .openapi("DevComputerTools");
const BridgeView = z
  .object({
    state: Changes.shape.state,
    why: scalar.nullableText,
    orca: BridgeToolStatus.nullable(),
    t3: BridgeToolStatus.nullable(),
    worktree: z.object({
      linked: scalar.boolean,
      branch: scalar.optionalText,
      canActivate: scalar.boolean,
    }),
    project: z.object({
      linked: scalar.boolean,
      id: scalar.optionalText,
      name: scalar.optionalText,
    }),
    sessions: z.array(BridgeSession),
    orcaAgents: z.array(BridgeOrcaAgent),
    canAct: scalar.boolean,
    canDriveOrca: scalar.boolean,
    activeWriter: BridgeSession.nullable(),
  })
  .openapi("DevBridge");
const BridgeRead = z
  .object({
    session: BridgeSession,
    text: scalar.text,
    truncated: scalar.boolean,
  })
  .openapi("DevBridgeRead");

/** What the DEV area works with: missions, the workspace's GitHub and our git proxy. */
export function devDeps(deps: AppDeps): DevDeps {
  const { db, adapters, config } = deps;
  const github = githubAccess(deps);
  return {
    missions: {
      db,
      pubsub: adapters.pubsub,
      hub: deps.extras?.sandbox?.machines?.hub ?? null,
      artifacts: deps.extras?.artifacts,
      search: deps.extras?.context,
      publicUrl: config.PUBLIC_URL,
      judge: deps.extras?.context?.judge,
    },
    github: { db, connectors: github.connectors, http: github.http, app: github.app },
    git: { publicUrl: config.PUBLIC_URL, secret: config.DOUGBOT_SECRET },
  };
}

/**
 * The DEV area (docs/adr/doug-0217-dev-area.md): what changed in a mission's folder, and its branch on GitHub. Read by
 * who may talk to the mission's agent; changed by the mission's owner or someone who can decide in it.
 */
export function devRoutes(deps: AppDeps) {
  const { app, workspace } = organizationRoutes(deps, tags);
  const dev = () => devDeps(deps);
  const base = "/dev/missions/{missionId}" as const;

  workspace.get(
    "/dev/projects",
    {
      summary: "The projects in the folders of its computer allowed for an agent, or the one a folder is in",
      query: z.object({ agentId: scalar.uuid, at: z.string().min(1).max(1024).optional() }),
      responses: returns.ok(LocalProjects),
    },
    async (c, { orgId }, userId) => c.json(await listDevProjects(dev(), userId, orgId, c.req.valid("query")), 200),
  );

  workspace.post(
    `${base}/land`,
    {
      summary: "Brings the mission's work into the person's own folder, or says what is in the way",
      params: MissionParams,
      responses: returns.ok(Changes.extend({ land: Land }).openapi("DevLanded")),
    },
    async (c, { orgId, missionId }, actorId) => c.json(await landDevBranch(dev(), actorId, orgId, missionId), 200),
  );

  workspace.get(
    `${base}/changes`,
    {
      summary: "What changed in the mission's folder since it started: files, commits, and why there is none to read",
      params: MissionParams,
      responses: returns.ok(Changes),
    },
    async (c, { orgId, missionId }, actorId) => c.json(await getDevChanges(dev(), actorId, orgId, missionId), 200),
  );

  workspace.get(
    `${base}/diff`,
    {
      summary:
        "The patch since the mission started, new and uncommitted files included: the whole of it, or one file's",
      params: MissionParams,
      query: z.object({ file: Path.optional() }),
      responses: returns.object({ patch: scalar.text, truncated: scalar.boolean }),
    },
    async (c, { orgId, missionId }, actorId) =>
      c.json(await getDevDiff(dev(), actorId, orgId, missionId, c.req.valid("query").file), 200),
  );

  workspace.post(
    `${base}/edit`,
    {
      summary: "Changes one value on one line, only while the line still holds it (409 `dev.stale` otherwise)",
      params: MissionParams,
      body: objectBody({
        file: Path,
        line: z.number().int().min(1),
        column: z.number().int().min(0),
        from: z.string().min(1).max(200),
        to: z.string().max(200),
      }),
      responses: returns.done,
    },
    async (c, { orgId, missionId }, actorId) => {
      await editDevValue(dev(), actorId, orgId, missionId, c.req.valid("json"));
      return c.body(null, 204);
    },
  );

  workspace.post(
    `${base}/discard`,
    {
      summary: "Takes files back to the mission's last commit",
      params: MissionParams,
      body: objectBody({ files: z.array(Path).min(1).max(300) }),
      responses: returns.done,
    },
    async (c, { orgId, missionId }, actorId) => {
      await discardDevFiles(dev(), actorId, orgId, missionId, c.req.valid("json").files);
      return c.body(null, 204);
    },
  );

  workspace.post(
    `${base}/commit`,
    {
      summary: "Every change in the folder as one commit; `push` also sends the branch to GitHub",
      params: MissionParams,
      body: objectBody({ message: z.string().max(2000).nullish(), push: scalar.optionalBoolean }),
      responses: returns.ok(Changes.extend({ pushed: scalar.boolean })),
    },
    async (c, { orgId, missionId }, actorId) =>
      c.json(await commitDevChanges(dev(), actorId, orgId, missionId, c.req.valid("json")), 200),
  );

  workspace.get(
    `${base}/pull`,
    {
      summary: "The mission's branch on GitHub: its pull request, reviews, checks and previews",
      params: MissionParams,
      responses: returns.ok(Pull),
    },
    async (c, { orgId, missionId }, actorId) => c.json(await getDevPull(dev(), actorId, orgId, missionId), 200),
  );

  workspace.post(
    `${base}/pull`,
    {
      summary: "Opens the mission's pull request, pushing first what GitHub lacks",
      params: MissionParams,
      body: objectBody({
        title: z.string().max(250).nullish(),
        body: z.string().max(20_000).nullish(),
        draft: scalar.optionalBoolean,
      }),
      responses: returns.ok(Pull),
    },
    async (c, { orgId, missionId }, actorId) =>
      c.json(await openDevPull(dev(), actorId, orgId, missionId, c.req.valid("json")), 200),
  );

  workspace.post(
    `${base}/pull/merge`,
    {
      summary: "Merges the pull request on the commit shown (409 `dev.stale` when the branch moved)",
      params: MissionParams,
      body: objectBody({ number: z.number().int().min(1), headSha: Sha, method: Method }),
      responses: returns.ok(Pull),
    },
    async (c, { orgId, missionId }, actorId) =>
      c.json(await mergeDevPull(dev(), actorId, orgId, missionId, c.req.valid("json")), 200),
  );

  workspace.post(
    `${base}/pull/update`,
    {
      summary: "Brings the base branch into the pull request, on GitHub and in the mission's folder",
      params: MissionParams,
      body: objectBody({ number: z.number().int().min(1), headSha: Sha }),
      responses: returns.ok(Pull),
    },
    async (c, { orgId, missionId }, actorId) =>
      c.json(await updateDevPull(dev(), actorId, orgId, missionId, c.req.valid("json")), 200),
  );

  workspace.get(
    `${base}/checks/{checkId}/log`,
    {
      summary: "A check's log up to its last error, or what its service said",
      params: CheckParams,
      responses: returns.object({ check: Check, log: scalar.text }),
    },
    async (c, { orgId, missionId, checkId }, actorId) =>
      c.json(await getDevCheckLog(dev(), actorId, orgId, missionId, checkId), 200),
  );

  workspace.post(
    `${base}/checks/{checkId}/rerun`,
    {
      summary: "Runs a GitHub Actions check again",
      params: CheckParams,
      body: objectBody({}),
      responses: returns.ok(Pull),
    },
    async (c, { orgId, missionId, checkId }, actorId) =>
      c.json(await rerunDevCheck(dev(), actorId, orgId, missionId, checkId), 200),
  );

  workspace.post(
    `${base}/checks/{checkId}/fix`,
    {
      summary: "Asks the mission's agent to fix a failed check, with its log",
      params: CheckParams,
      body: objectBody({}),
      responses: returns.object({ delivered: scalar.boolean }),
    },
    async (c, { orgId, missionId, checkId }, actorId) => {
      const out = await fixDevCheck(dev(), actorId, orgId, missionId, checkId);
      deps.wakeWorkers?.();
      return c.json(out, 200);
    },
  );

  workspace.get(
    "/dev/issues",
    {
      summary: "A repository's open GitHub issues, to start a request from one",
      query: z.object({ agentId: scalar.uuid, repo: z.string().min(3).max(201), q: z.string().max(100).optional() }),
      responses: returns.object({
        issues: z.array(
          z.object({
            number: scalar.number,
            title: scalar.text,
            body: scalar.text,
            url: scalar.text,
            labels: z.array(scalar.text),
            login: scalar.text,
            updatedAt: scalar.nullableText,
          }),
        ),
      }),
    },
    async (c, { orgId }, userId) =>
      c.json({ issues: await listDevIssues(dev(), userId, orgId, c.req.valid("query")) }, 200),
  );

  workspace.get(
    "/dev/computer-tools",
    {
      summary: "Passive Orca and T3 Code readiness on the selected lead agent's computer",
      query: z.object({ agentId: scalar.uuid }),
      responses: returns.ok(BridgeComputerTools),
    },
    async (c, { orgId }, userId) => {
      const { agentId } = c.req.valid("query");
      return c.json(await getDevComputerTools(dev(), userId, orgId, agentId), 200);
    },
  );

  workspace.get(
    `${base}/bridge`,
    {
      summary: "Passive Orca and T3 Code (MCP) inspection for the mission's worktree folder",
      params: MissionParams,
      responses: returns.ok(BridgeView),
    },
    async (c, { orgId, missionId }, actorId) => c.json(await getDevBridge(dev(), actorId, orgId, missionId), 200),
  );

  workspace.post(
    `${base}/bridge/orca/connect`,
    {
      summary: "Registers the mission's repository in the computer pairer's local Orca runtime",
      params: MissionParams,
      body: objectBody({}),
      responses: returns.ok(BridgeView),
    },
    async (c, { orgId, missionId }, actorId) => c.json(await connectDevOrca(dev(), actorId, orgId, missionId), 200),
  );

  workspace.post(
    `${base}/bridge/orca/activate`,
    {
      summary: "Opens the mission's worktree in the computer pairer's Orca desktop app",
      params: MissionParams,
      body: objectBody({}),
      responses: returns.object({ ok: scalar.boolean }),
    },
    async (c, { orgId, missionId }, actorId) => c.json(await activateDevOrca(dev(), actorId, orgId, missionId), 200),
  );

  workspace.post(
    `${base}/bridge/t3/start`,
    {
      summary: "Launches a T3 Code thread via MCP inside the mission's worktree (with optional Orca handoff)",
      params: MissionParams,
      body: objectBody({
        prompt: z.string().min(1).max(16_000),
        title: z.string().max(200).optional(),
        fromOrcaSessionId: z.string().min(1).max(160).optional(),
        clientRequestId: z.string().min(1).max(120).optional(),
      }),
      responses: returns.ok(BridgeView.extend({ session: BridgeSession.optional() })),
    },
    async (c, { orgId, missionId }, actorId) =>
      c.json(await startDevT3Session(dev(), actorId, orgId, missionId, c.req.valid("json")), 200),
  );

  workspace.post(
    `${base}/bridge/orca/start`,
    {
      summary: "Launches an allowlisted coding agent in the pairer's Orca runtime on this mission's worktree",
      params: MissionParams,
      body: objectBody({
        agent: BridgeOrcaAgent,
        prompt: z.string().min(1).max(16_000),
        model: z.string().max(120).optional(),
      }),
      responses: returns.ok(BridgeView.extend({ session: BridgeSession.optional() })),
    },
    async (c, { orgId, missionId }, actorId) =>
      c.json(await startDevOrcaSession(dev(), actorId, orgId, missionId, c.req.valid("json")), 200),
  );

  workspace.get(
    `${base}/bridge/sessions/{tool}/{sessionId}`,
    {
      summary: "Reads bounded, redacted transcript for a verified Orca or T3 Code session in this mission's folder",
      params: BridgeSessionParams,
      query: z.object({ limit: z.coerce.number().int().min(1).max(100).optional() }),
      responses: returns.ok(BridgeRead),
    },
    async (c, { orgId, missionId, tool, sessionId }, actorId) => {
      const { limit } = c.req.valid("query");
      return c.json(await readDevBridgeSession(dev(), actorId, orgId, missionId, tool, sessionId, limit), 200);
    },
  );

  workspace.post(
    `${base}/bridge/sessions/{tool}/{sessionId}/send`,
    {
      summary: "Sends a steering message to a verified T3 Code thread or Orca chat agent",
      params: BridgeSessionParams,
      body: objectBody({ message: z.string().min(1).max(8_000), clientRequestId: z.string().max(120).optional() }),
      responses: returns.ok(BridgeView),
    },
    async (c, { orgId, missionId, tool, sessionId }, actorId) =>
      c.json(await sendDevBridgeSession(dev(), actorId, orgId, missionId, tool, sessionId, c.req.valid("json")), 200),
  );

  workspace.post(
    `${base}/bridge/sessions/{tool}/{sessionId}/stop`,
    {
      summary: "Interrupts a single T3 Code thread or verified Orca orchestration worker",
      params: BridgeSessionParams,
      body: objectBody({}),
      responses: returns.ok(BridgeView),
    },
    async (c, { orgId, missionId, tool, sessionId }, actorId) =>
      c.json(await stopDevBridgeSession(dev(), actorId, orgId, missionId, tool, sessionId), 200),
  );

  workspace.post(
    `${base}/bridge/sessions/{tool}/{sessionId}/post`,
    {
      summary: "Brings a bounded summary of a T3 Code or Orca session back into the mission's conversation",
      params: BridgeSessionParams,
      body: objectBody({ note: z.string().max(500).optional() }),
      responses: returns.object({ delivered: scalar.boolean }),
    },
    async (c, { orgId, missionId, tool, sessionId }, actorId) => {
      const out = await postDevBridgeSummary(
        dev(),
        actorId,
        orgId,
        missionId,
        tool,
        sessionId,
        c.req.valid("json").note,
      );
      deps.wakeWorkers?.();
      return c.json(out, 200);
    },
  );

  return app;
}
