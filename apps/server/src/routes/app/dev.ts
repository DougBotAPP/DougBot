import {
  activateDevOrca,
  cachesEnabled,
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
import {
  createJsonRouteCache,
  createValueCache,
  invalidateAfter,
  respondWithWeakEtag,
} from "../../http/w19-route-cache";
import { githubAccess } from "../github-app";
import {
  type AppDeps,
  body,
  createAppRouter,
  errors,
  json,
  noContent,
  OrgParams,
  requireSession,
  sessionRoutes,
} from "./context";

const tags = ["Dev"];

const File = z.object({
  path: z.string(),
  from: z.string().optional().openapi({ description: "Renamed from." }),
  status: z.enum(["A", "M", "D", "R"]),
  additions: z.number().nullable().openapi({ description: "null: a binary file." }),
  deletions: z.number().nullable(),
  loose: z.boolean().openapi({ description: "It has changes no commit has yet." }),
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
    why: z.string().nullable(),
    changes: z
      .object({
        branch: z.string(),
        head: z.string(),
        repo: z.string().nullable(),
        files: z.array(File),
        more: z.boolean(),
        commits: z.array(z.object({ sha: z.string(), subject: z.string(), author: z.string(), at: z.string() })),
        project: z.object({ branch: z.string(), landed: z.boolean() }).optional().openapi({
          description: "The project is a folder of the computer: the branch there now, and whether it has this work.",
        }),
      })
      .nullable(),
    dir: z
      .string()
      .nullable()
      .openapi({ description: "The mission's copy of the project, from the agent's folder; null until it is there." }),
    busy: z.boolean().openapi({ description: "The agent is writing in the folder now: people only read." }),
  })
  .openapi("DevChanges");

const Check = z.object({
  id: z.string(),
  name: z.string(),
  status: z.enum(["queued", "running", "passed", "failed", "skipped", "canceled"]),
  summary: z.string().nullable(),
  url: z.string().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  actions: z.boolean().openapi({ description: "It ran on GitHub Actions: its log is read and it runs again here." }),
});

const Method = z.enum(["squash", "merge", "rebase"]);

const Pull = z
  .object({
    state: z.enum(["ready", "no_branch", "no_repo", "no_github"]),
    miss: z.enum(["not_connected", "repo_not_allowed", "no_access", "not_installed", "unreachable"]).nullable(),
    repo: z.string().nullable(),
    branch: z.string().nullable(),
    baseBranch: z.string().nullable(),
    remoteSha: z.string().nullable().openapi({ description: "The branch's tip on GitHub; null until it is pushed." }),
    remoteCommits: z.array(z.string()).nullable().openapi({
      description: "The branch's commits on GitHub past its base; null when GitHub didn't list them all.",
    }),
    compareUrl: z.string().nullable(),
    pull: z
      .object({
        number: z.number(),
        url: z.string(),
        title: z.string(),
        state: z.enum(["open", "closed", "merged"]),
        draft: z.boolean(),
        author: z.string(),
        headSha: z.string(),
        baseBranch: z.string(),
        merge: z.enum(["ready", "conflict", "behind", "blocked", "checking"]),
        additions: z.number(),
        deletions: z.number(),
        files: z.number(),
        commits: z.number(),
        methods: z.array(Method),
        reviews: z.array(
          z.object({
            id: z.number(),
            login: z.string(),
            state: z.enum(["approved", "changes_requested", "commented", "dismissed"]),
            body: z.string(),
            url: z.string(),
            at: z.string(),
          }),
        ),
        comments: z.array(
          z.object({
            id: z.number(),
            login: z.string(),
            path: z.string(),
            line: z.number().nullable(),
            body: z.string(),
            url: z.string(),
            at: z.string(),
          }),
        ),
      })
      .nullable(),
    checks: z.array(Check),
    previews: z
      .array(z.object({ name: z.string(), url: z.string().nullable(), state: z.enum(["ready", "building", "failed"]) }))
      .openapi({ description: "Where the branch is published to look at (GitHub's deployments: Vercel, Netlify…)." }),
    can: z
      .object({
        read: z.boolean(),
        push: z.boolean(),
        open: z.boolean(),
        update: z.boolean(),
        merge: z.boolean(),
        rerun: z.boolean(),
        issues: z.boolean(),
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
      .object({ id: z.string(), name: z.string(), os: z.string(), kind: z.string(), system: z.boolean() })
      .nullable(),
    folders: z.array(z.string()).openapi({ description: "Allowed for this agent, on the computer itself." }),
    projects: z.array(
      z.object({
        path: z.string(),
        name: z.string(),
        branch: z.string(),
        repo: z.string().nullable(),
        loose: z.number().optional().openapi({ description: "With `at`: files no commit has." }),
      }),
    ),
  })
  .openapi("DevLocalProjects");

const Land = z.object({
  state: z.enum(["landed", "already", "conflict", "local_changes", "in_progress", "no_branch"]),
  branch: z.string().openapi({ description: "What the person has checked out in the folder." }),
  files: z.array(z.string()).openapi({ description: "The ones in conflict, or changed there and not committed." }),
});

const MissionParams = OrgParams.extend({ missionId: z.uuid() });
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
  version: z.string().optional(),
  why: z.string().optional(),
  running: z.boolean().optional(),
  syncedCount: z.number().int().min(0).optional(),
});
const BridgeOrcaAgent = z.enum(["claude", "codex", "opencode"]);
const BridgeSession = z.object({
  id: z.string(),
  tool: z.enum(["t3", "orca"]),
  kind: z.enum(["thread", "agent", "worker"]),
  title: z.string(),
  state: z.enum(["working", "waiting", "idle", "done", "failed", "unknown"]),
  model: z.string().optional(),
  agent: z.string().optional(),
  updatedAt: z.string().optional(),
  summary: z.string().optional(),
  canSend: z.boolean(),
  canStop: z.boolean(),
  pendingQuestion: z.string().optional(),
});
const BridgeComputerTools = z
  .object({
    state: z.enum(["ready", "no_computer", "offline", "outdated", "unreadable"]),
    why: z.string().nullable(),
    machineName: z.string().nullable(),
    orca: BridgeToolStatus.nullable(),
    t3: BridgeToolStatus.nullable(),
    orcaAgents: z.array(BridgeOrcaAgent),
    canDriveOrca: z.boolean(),
  })
  .openapi("DevComputerTools");
const BridgeView = z
  .object({
    state: Changes.shape.state,
    why: z.string().nullable(),
    orca: BridgeToolStatus.nullable(),
    t3: BridgeToolStatus.nullable(),
    worktree: z.object({
      linked: z.boolean(),
      branch: z.string().optional(),
      canActivate: z.boolean(),
    }),
    project: z.object({
      linked: z.boolean(),
      id: z.string().optional(),
      name: z.string().optional(),
    }),
    sessions: z.array(BridgeSession),
    orcaAgents: z.array(BridgeOrcaAgent),
    canAct: z.boolean(),
    canDriveOrca: z.boolean(),
    activeWriter: BridgeSession.nullable(),
  })
  .openapi("DevBridge");
const BridgeRead = z
  .object({
    session: BridgeSession,
    text: z.string(),
    truncated: z.boolean(),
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
    github: {
      db,
      connectors: github.connectors,
      http: github.http,
      get app() {
        return github.app;
      },
    },
    git: { publicUrl: config.PUBLIC_URL, secret: config.DOUGBOT_SECRET },
  };
}

/**
 * The DEV area (docs/adr/doug-0217-dev-area.md): what changed in a mission's folder, and its branch on GitHub. Read by
 * who may talk to the mission's agent; changed by the mission's owner or someone who can decide in it.
 */
export function devRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/organizations/*", requireSession(deps.auth));
  const dev = devDeps(deps);
  const cache = createJsonRouteCache({
    ttlMs: 10_000,
    maxEntries: 512,
    pubsub: deps.adapters.pubsub,
    invalidatedBy: { org: true },
  });
  const issuesCache = createValueCache<Awaited<ReturnType<typeof listDevIssues>>>({
    ttlMs: 30_000,
    maxEntries: 256,
    pubsub: deps.adapters.pubsub,
    invalidatedBy: { org: true },
  });
  const invalidate = (orgId: string) => {
    cache.invalidateOrg(orgId);
    issuesCache.invalidateOrg(orgId);
  };
  const mutate = <T>(orgId: string, run: () => Promise<T>) => invalidateAfter(run, () => invalidate(orgId));
  const base = "/organizations/{orgId}/dev/missions/{missionId}" as const;

  endpoints.get(
    "/organizations/{orgId}/dev/projects",
    {
      summary: "The projects in the folders of its computer allowed for an agent, or the one a folder is in",
      request: {
        params: OrgParams,
        query: z.object({ agentId: z.uuid(), at: z.string().min(1).max(1024).optional() }),
      },
      responses: { 200: json(LocalProjects), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const query = c.req.valid("query");
      const userId = c.get("user").id;
      return cache.respond(
        c,
        `${orgId}:${userId}:projects:${query.agentId}:${query.at ?? ""}`,
        () => listDevProjects(dev, userId, orgId, query),
        { ttlMs: 15_000 },
      );
    },
  );

  endpoints.post(
    `${base}/land`,
    {
      summary: "Brings the mission's work into the person's own folder, or says what is in the way",
      request: { params: MissionParams },
      responses: { 200: json(Changes.extend({ land: Land }).openapi("DevLanded")), ...errors },
    },
    async (c) => {
      const { orgId, missionId } = c.req.valid("param");
      return c.json(await mutate(orgId, () => landDevBranch(dev, c.get("user").id, orgId, missionId)), 200);
    },
  );

  endpoints.get(
    `${base}/changes`,
    {
      summary: "What changed in the mission's folder since it started: files, commits, and why there is none to read",
      request: { params: MissionParams },
      responses: { 200: json(Changes), ...errors },
    },
    async (c) => {
      const { orgId, missionId } = c.req.valid("param");
      const userId = c.get("user").id;
      return cache.respond(
        c,
        `${orgId}:${userId}:changes:${missionId}`,
        () => getDevChanges(dev, userId, orgId, missionId),
        { ttlMs: 10_000 },
      );
    },
  );

  endpoints.get(
    `${base}/diff`,
    {
      summary:
        "The patch since the mission started, new and uncommitted files included: the whole of it, or one file's",
      request: { params: MissionParams, query: z.object({ file: Path.optional() }) },
      responses: { 200: json(z.object({ patch: z.string(), truncated: z.boolean() })), ...errors },
    },
    async (c) => {
      const { orgId, missionId } = c.req.valid("param");
      const file = c.req.valid("query").file;
      const userId = c.get("user").id;
      return cache.respond(
        c,
        `${orgId}:${userId}:diff:${missionId}:${file ?? ""}`,
        () => getDevDiff(dev, userId, orgId, missionId, file),
        { ttlMs: 10_000 },
      );
    },
  );

  endpoints.post(
    `${base}/edit`,
    {
      summary: "Changes one value on one line, only while the line still holds it (409 `dev.stale` otherwise)",
      request: {
        params: MissionParams,
        body: body(
          z.object({
            file: Path,
            line: z.number().int().min(1),
            column: z.number().int().min(0),
            from: z.string().min(1).max(200),
            to: z.string().max(200),
          }),
        ),
      },
      responses: { ...noContent, ...errors },
    },
    async (c) => {
      const { orgId, missionId } = c.req.valid("param");
      await mutate(orgId, () => editDevValue(dev, c.get("user").id, orgId, missionId, c.req.valid("json")));
      return c.body(null, 204);
    },
  );

  endpoints.post(
    `${base}/discard`,
    {
      summary: "Takes files back to the mission's last commit",
      request: { params: MissionParams, body: body(z.object({ files: z.array(Path).min(1).max(300) })) },
      responses: { ...noContent, ...errors },
    },
    async (c) => {
      const { orgId, missionId } = c.req.valid("param");
      await mutate(orgId, () => discardDevFiles(dev, c.get("user").id, orgId, missionId, c.req.valid("json").files));
      return c.body(null, 204);
    },
  );

  endpoints.post(
    `${base}/commit`,
    {
      summary: "Every change in the folder as one commit; `push` also sends the branch to GitHub",
      request: {
        params: MissionParams,
        body: body(z.object({ message: z.string().max(2000).nullish(), push: z.boolean().optional() })),
      },
      responses: { 200: json(Changes.extend({ pushed: z.boolean() })), ...errors },
    },
    async (c) => {
      const { orgId, missionId } = c.req.valid("param");
      return c.json(
        await mutate(orgId, () => commitDevChanges(dev, c.get("user").id, orgId, missionId, c.req.valid("json"))),
        200,
      );
    },
  );

  endpoints.get(
    `${base}/pull`,
    {
      summary: "The mission's branch on GitHub: its pull request, reviews, checks and previews",
      request: { params: MissionParams },
      responses: { 200: json(Pull), ...errors },
    },
    async (c) => {
      const { orgId, missionId } = c.req.valid("param");
      const userId = c.get("user").id;
      return cache.respond(c, `${orgId}:${userId}:pull:${missionId}`, () => getDevPull(dev, userId, orgId, missionId), {
        ttlMs: 10_000,
      });
    },
  );

  endpoints.post(
    `${base}/pull`,
    {
      summary: "Opens the mission's pull request, pushing first what GitHub lacks",
      request: {
        params: MissionParams,
        body: body(
          z.object({
            title: z.string().max(250).nullish(),
            body: z.string().max(20_000).nullish(),
            draft: z.boolean().optional(),
          }),
        ),
      },
      responses: { 200: json(Pull), ...errors },
    },
    async (c) => {
      const { orgId, missionId } = c.req.valid("param");
      return c.json(
        await mutate(orgId, () => openDevPull(dev, c.get("user").id, orgId, missionId, c.req.valid("json"))),
        200,
      );
    },
  );

  endpoints.post(
    `${base}/pull/merge`,
    {
      summary: "Merges the pull request on the commit shown (409 `dev.stale` when the branch moved)",
      request: {
        params: MissionParams,
        body: body(z.object({ number: z.number().int().min(1), headSha: Sha, method: Method })),
      },
      responses: { 200: json(Pull), ...errors },
    },
    async (c) => {
      const { orgId, missionId } = c.req.valid("param");
      return c.json(
        await mutate(orgId, () => mergeDevPull(dev, c.get("user").id, orgId, missionId, c.req.valid("json"))),
        200,
      );
    },
  );

  endpoints.post(
    `${base}/pull/update`,
    {
      summary: "Brings the base branch into the pull request, on GitHub and in the mission's folder",
      request: {
        params: MissionParams,
        body: body(z.object({ number: z.number().int().min(1), headSha: Sha })),
      },
      responses: { 200: json(Pull), ...errors },
    },
    async (c) => {
      const { orgId, missionId } = c.req.valid("param");
      return c.json(
        await mutate(orgId, () => updateDevPull(dev, c.get("user").id, orgId, missionId, c.req.valid("json"))),
        200,
      );
    },
  );

  endpoints.get(
    `${base}/checks/{checkId}/log`,
    {
      summary: "A check's log up to its last error, or what its service said",
      request: { params: CheckParams },
      responses: { 200: json(z.object({ check: Check, log: z.string() })), ...errors },
    },
    async (c) => {
      const { orgId, missionId, checkId } = c.req.valid("param");
      return c.json(await getDevCheckLog(dev, c.get("user").id, orgId, missionId, checkId), 200);
    },
  );

  endpoints.post(
    `${base}/checks/{checkId}/rerun`,
    {
      summary: "Runs a GitHub Actions check again",
      request: { params: CheckParams, body: body(z.object({})) },
      responses: { 200: json(Pull), ...errors },
    },
    async (c) => {
      const { orgId, missionId, checkId } = c.req.valid("param");
      return c.json(await mutate(orgId, () => rerunDevCheck(dev, c.get("user").id, orgId, missionId, checkId)), 200);
    },
  );

  endpoints.post(
    `${base}/checks/{checkId}/fix`,
    {
      summary: "Asks the mission's agent to fix a failed check, with its log",
      request: { params: CheckParams, body: body(z.object({})) },
      responses: { 200: json(z.object({ delivered: z.boolean() })), ...errors },
    },
    async (c) => {
      const { orgId, missionId, checkId } = c.req.valid("param");
      const out = await mutate(orgId, () => fixDevCheck(dev, c.get("user").id, orgId, missionId, checkId));
      deps.wakeWorkers?.();
      return c.json(out, 200);
    },
  );

  endpoints.get(
    "/organizations/{orgId}/dev/issues",
    {
      summary: "A repository's open GitHub issues, to start a request from one",
      request: {
        params: OrgParams,
        query: z.object({ agentId: z.uuid(), repo: z.string().min(3).max(201), q: z.string().max(100).optional() }),
      },
      responses: {
        200: json(
          z.object({
            issues: z.array(
              z.object({
                number: z.number(),
                title: z.string(),
                body: z.string(),
                url: z.string(),
                labels: z.array(z.string()),
                login: z.string(),
                updatedAt: z.string().nullable(),
              }),
            ),
          }),
        ),
        ...errors,
      },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const query = c.req.valid("query");
      const userId = c.get("user").id;
      if (!cachesEnabled()) {
        return c.json({ issues: await listDevIssues(dev, userId, orgId, query) }, 200);
      }
      const repoKey = query.repo.trim().toLowerCase();
      const all = await issuesCache.getOrLoad(`${orgId}:${userId}:issues:${query.agentId}:${repoKey}`, () =>
        listDevIssues(dev, userId, orgId, { agentId: query.agentId, repo: query.repo }),
      );
      const q = (query.q ?? "").trim().toLowerCase();
      const issues = !q ? all : all.filter((i) => i.title.toLowerCase().includes(q) || `#${i.number}`.startsWith(q));
      return respondWithWeakEtag(c, { issues });
    },
  );

  endpoints.get(
    "/organizations/{orgId}/dev/computer-tools",
    {
      summary: "Passive Orca and T3 Code readiness on the selected lead agent's computer",
      request: { params: OrgParams, query: z.object({ agentId: z.uuid() }) },
      responses: { 200: json(BridgeComputerTools), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const { agentId } = c.req.valid("query");
      const userId = c.get("user").id;
      return cache.respond(
        c,
        `${orgId}:${userId}:tools:${agentId}`,
        () => getDevComputerTools(dev, userId, orgId, agentId),
        { ttlMs: 15_000 },
      );
    },
  );

  endpoints.get(
    `${base}/bridge`,
    {
      summary: "Passive Orca and T3 Code (MCP) inspection for the mission's worktree folder",
      request: { params: MissionParams },
      responses: { 200: json(BridgeView), ...errors },
    },
    async (c) => {
      const { orgId, missionId } = c.req.valid("param");
      const userId = c.get("user").id;
      return cache.respond(
        c,
        `${orgId}:${userId}:bridge:${missionId}`,
        () => getDevBridge(dev, userId, orgId, missionId),
        { ttlMs: 10_000 },
      );
    },
  );

  endpoints.post(
    `${base}/bridge/orca/connect`,
    {
      summary: "Registers the mission's repository in the computer pairer's local Orca runtime",
      request: { params: MissionParams, body: body(z.object({})) },
      responses: { 200: json(BridgeView), ...errors },
    },
    async (c) => {
      const { orgId, missionId } = c.req.valid("param");
      return c.json(await mutate(orgId, () => connectDevOrca(dev, c.get("user").id, orgId, missionId)), 200);
    },
  );

  endpoints.post(
    `${base}/bridge/orca/activate`,
    {
      summary: "Opens the mission's worktree in the computer pairer's Orca desktop app",
      request: { params: MissionParams, body: body(z.object({})) },
      responses: { 200: json(z.object({ ok: z.boolean() })), ...errors },
    },
    async (c) => {
      const { orgId, missionId } = c.req.valid("param");
      return c.json(await mutate(orgId, () => activateDevOrca(dev, c.get("user").id, orgId, missionId)), 200);
    },
  );

  endpoints.post(
    `${base}/bridge/t3/start`,
    {
      summary: "Launches a T3 Code thread via MCP inside the mission's worktree (with optional Orca handoff)",
      request: {
        params: MissionParams,
        body: body(
          z.object({
            prompt: z.string().min(1).max(16_000),
            title: z.string().max(200).optional(),
            fromOrcaSessionId: z.string().min(1).max(160).optional(),
            clientRequestId: z.string().min(1).max(120).optional(),
          }),
        ),
      },
      responses: { 200: json(BridgeView.extend({ session: BridgeSession.optional() })), ...errors },
    },
    async (c) => {
      const { orgId, missionId } = c.req.valid("param");
      return c.json(
        await mutate(orgId, () => startDevT3Session(dev, c.get("user").id, orgId, missionId, c.req.valid("json"))),
        200,
      );
    },
  );

  endpoints.post(
    `${base}/bridge/orca/start`,
    {
      summary: "Launches an allowlisted coding agent in the pairer's Orca runtime on this mission's worktree",
      request: {
        params: MissionParams,
        body: body(
          z.object({
            agent: BridgeOrcaAgent,
            prompt: z.string().min(1).max(16_000),
            model: z.string().max(120).optional(),
          }),
        ),
      },
      responses: { 200: json(BridgeView.extend({ session: BridgeSession.optional() })), ...errors },
    },
    async (c) => {
      const { orgId, missionId } = c.req.valid("param");
      return c.json(
        await mutate(orgId, () => startDevOrcaSession(dev, c.get("user").id, orgId, missionId, c.req.valid("json"))),
        200,
      );
    },
  );

  endpoints.get(
    `${base}/bridge/sessions/{tool}/{sessionId}`,
    {
      summary: "Reads bounded, redacted transcript for a verified Orca or T3 Code session in this mission's folder",
      request: {
        params: BridgeSessionParams,
        query: z.object({ limit: z.coerce.number().int().min(1).max(100).optional() }),
      },
      responses: { 200: json(BridgeRead), ...errors },
    },
    async (c) => {
      const { orgId, missionId, tool, sessionId } = c.req.valid("param");
      const { limit } = c.req.valid("query");
      return c.json(await readDevBridgeSession(dev, c.get("user").id, orgId, missionId, tool, sessionId, limit), 200);
    },
  );

  endpoints.post(
    `${base}/bridge/sessions/{tool}/{sessionId}/send`,
    {
      summary: "Sends a steering message to a verified T3 Code thread or Orca chat agent",
      request: {
        params: BridgeSessionParams,
        body: body(
          z.object({ message: z.string().min(1).max(8_000), clientRequestId: z.string().max(120).optional() }),
        ),
      },
      responses: { 200: json(BridgeView), ...errors },
    },
    async (c) => {
      const { orgId, missionId, tool, sessionId } = c.req.valid("param");
      return c.json(
        await mutate(orgId, () =>
          sendDevBridgeSession(dev, c.get("user").id, orgId, missionId, tool, sessionId, c.req.valid("json")),
        ),
        200,
      );
    },
  );

  endpoints.post(
    `${base}/bridge/sessions/{tool}/{sessionId}/stop`,
    {
      summary: "Interrupts a single T3 Code thread or verified Orca orchestration worker",
      request: { params: BridgeSessionParams, body: body(z.object({})) },
      responses: { 200: json(BridgeView), ...errors },
    },
    async (c) => {
      const { orgId, missionId, tool, sessionId } = c.req.valid("param");
      return c.json(
        await mutate(orgId, () => stopDevBridgeSession(dev, c.get("user").id, orgId, missionId, tool, sessionId)),
        200,
      );
    },
  );

  endpoints.post(
    `${base}/bridge/sessions/{tool}/{sessionId}/post`,
    {
      summary: "Brings a bounded summary of a T3 Code or Orca session back into the mission's conversation",
      request: {
        params: BridgeSessionParams,
        body: body(z.object({ note: z.string().max(500).optional() })),
      },
      responses: { 200: json(z.object({ delivered: z.boolean() })), ...errors },
    },
    async (c) => {
      const { orgId, missionId, tool, sessionId } = c.req.valid("param");
      const out = await mutate(orgId, () =>
        postDevBridgeSummary(dev, c.get("user").id, orgId, missionId, tool, sessionId, c.req.valid("json").note),
      );
      deps.wakeWorkers?.();
      return c.json(out, 200);
    },
  );

  return app;
}
