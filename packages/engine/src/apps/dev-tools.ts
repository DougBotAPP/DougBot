import { and, eq, inArray, schema } from "@dougbot/db";
import { z } from "zod";
import type { Agent } from "../agents";
import { canTalkTo, speakerOf, talkError } from "../audience";
import { BRAIN_NAMES, type BrainKind } from "../brains/types";
import {
  commitDevChanges,
  type DevDeps,
  devLocalProject,
  devProject,
  getDevChanges,
  getDevDiff,
  getDevPull,
  landDevBranch,
  listDevProjects,
  openDevPull,
} from "../dev";
import { cachedLiveExternalSession } from "../dev/bridge";
import { devBusy } from "../dev/folder";
import { openDm } from "../dms";
import { ConflictError } from "../errors";
import { allowFolderCommand, outsideOwnFolder } from "../machine-access";
import { liveTaskWhere } from "../machine-tasks";
import { getMissionAi } from "../mission-ai";
import { MISSION_LIMITS } from "../mission-limits";
import {
  createMission,
  eligibleMissionAgents,
  getMission,
  getMissionRow,
  listMissions,
  type MissionView,
  startMission,
} from "../missions";
import { getMembership } from "../organizations";
import type { AppPrincipal } from "./grants";
import { type AppsToolDeps, cleanUntrusted, holdWait, type RegisterTool, WAIT_MAX_S } from "./tools";
import { appsUrls } from "./urls";

/**
 * The DEV area on `/mcp` (docs/adr/doug-0220-local-folder-and-cli.md): a request to an agent that programs, its plan,
 * its changes, its pull request and bringing the work into the person's folder. The `doug` command is a client of
 * these, as any AI app is. Each goes through the call the web's DEV area makes, so every permission is the person's
 * own; none answers an approval, merges, or allows a folder.
 */

/** What `tools.ts` lends these tools. */
export interface DevKit {
  fail: (message: string, extra?: Record<string, unknown>) => Error;
  resolveAgent: (ref: string) => Promise<Agent>;
  spendSend: () => Promise<void>;
}

const RECHECK_MS = 3_000;
/** What `dev_diff` returns when no size is asked, and the most it returns. */
const PATCH_CHARS = 48_000;
const PATCH_MAX_CHARS = 400_000;
const FILES_LISTED = 300;

const MISSION = z.uuid().describe("id from dev_new or dev_list");
const AGENT = z.string().min(1).max(64).describe("Agent id or handle (from dev_agents)");

/** How people name each AI, for `ai`. */
const AI_NAMES: Record<string, BrainKind> = {
  claude: "claude_code",
  claude_code: "claude_code",
  codex: "codex",
  cursor: "cursor",
  opencode: "opencode",
  grok: "grok",
  gemini: "antigravity",
  antigravity: "antigravity",
  devin: "devin",
  api: "model",
};

export type DevState =
  /** The agent reads the project and writes the plan; nothing is changed. */
  | "planning"
  /** The plan is there and waits for the person's yes. */
  | "plan_ready"
  | "preparing"
  | "working"
  /** A question, a review, a command or a delivery waits for the person in DougBot. */
  | "needs_you"
  | "paused"
  | "failed"
  /** Nothing runs: there may be changes to look at. */
  | "idle"
  | "delivered"
  | "done"
  | "canceled";

/** What a wait stops at: everything but the agent at work. */
const MOVING: readonly DevState[] = ["planning", "preparing", "working"];

export function devStateOf(m: MissionView, busy: boolean): DevState {
  if (m.status === "canceled" || m.status === "done") return m.status;
  const { decisions, reviews, commands, deliveries } = m.pending;
  if (m.status === "proposed") return m.plan.total > 0 ? "plan_ready" : busy ? "planning" : "needs_you";
  if (m.worktreeState === "failed") return "failed";
  if (deliveries > 0 && !busy) return "delivered";
  if (decisions + reviews + commands > 0) return "needs_you";
  if (m.worktreeState === "preparing") return "preparing";
  if (busy || m.runningTasks > 0) return "working";
  if (m.status === "paused") return "paused";
  return m.status === "awaiting_close" ? "delivered" : "idle";
}

export function registerDevTools(deps: AppsToolDeps, p: AppPrincipal, tool: RegisterTool, kit: DevKit) {
  if (!deps.dev) return;
  const dev: DevDeps = deps.dev;
  const { missions } = dev;
  const link = (id: string) => `${appsUrls(deps.publicUrl).issuer}/org/${p.orgId}/dev?m=${id}`;
  const fenced = (text: string, max: number) => ({ untrusted_text: cleanUntrusted(text, max).text });

  const summary = (m: MissionView, state: DevState, agents: Map<string, { handle: string; name: string }>) => ({
    id: m.id,
    title: fenced(m.title, 200),
    state,
    agent: agents.get(m.agentId) ?? null,
    project: { repo: m.repo, folder: m.repoDir || null },
    computer: m.machine ? { id: m.machine.id, name: m.machine.name, online: m.machine.online } : null,
    branch: m.branch,
    plan: { done: m.plan.done, total: m.plan.total },
    pull: m.pull ? { number: m.pull.number, state: m.pull.state, checks: m.pull.checks, url: m.pull.url } : null,
    url: link(m.id),
  });

  const agentsById = async () =>
    new Map(
      (await eligibleMissionAgents(missions, p.userId, p.orgId)).map((a) => [
        a.agentId,
        { handle: a.handle, name: a.name },
      ]),
    );

  const stateNow = async (view: MissionView) => {
    if (view.status === "canceled" || view.status === "done") return view.status;
    const row = await getMissionRow(deps.db, view.id);
    return devStateOf(view, row ? await devBusy(dev, row) : false);
  };

  const statesNow = async (views: readonly MissionView[]): Promise<DevState[]> => {
    const openIds = views.filter((v) => v.status !== "canceled" && v.status !== "done").map((v) => v.id);
    if (openIds.length === 0) return views.map((v) => devStateOf(v, false));
    const rows = await deps.db
      .select({
        id: schema.missions.id,
        threadRootId: schema.missions.threadRootId,
        agentId: schema.missions.agentId,
      })
      .from(schema.missions)
      .where(inArray(schema.missions.id, openIds));
    const rowById = new Map(rows.map((r) => [r.id, r]));
    const presentIds = rows.map((r) => r.id);
    const threadIds = [...new Set(rows.map((r) => r.threadRootId))];
    const [liveTasks, liveTurns] =
      presentIds.length > 0
        ? await Promise.all([
            dev.missions.db
              .select({ missionId: schema.machineTasks.missionId })
              .from(schema.machineTasks)
              .where(
                and(
                  inArray(schema.machineTasks.missionId, presentIds),
                  eq(schema.machineTasks.mode, "write"),
                  liveTaskWhere(),
                ),
              ),
            dev.missions.db
              .select({ threadRootId: schema.agentRuns.threadRootId, agentId: schema.agentRuns.agentId })
              .from(schema.agentRuns)
              .where(and(inArray(schema.agentRuns.threadRootId, threadIds), eq(schema.agentRuns.status, "running"))),
          ])
        : [[], []];
    const liveTaskSet = new Set(liveTasks.map((t) => t.missionId));
    const liveTurnSet = new Set(liveTurns.map((r) => `${r.threadRootId}:${r.agentId}`));
    return views.map((v) => {
      if (v.status === "canceled" || v.status === "done") return v.status;
      const row = rowById.get(v.id);
      const busy = row
        ? liveTaskSet.has(row.id) ||
          liveTurnSet.has(`${row.threadRootId}:${row.agentId}`) ||
          Boolean(cachedLiveExternalSession(row.id))
        : false;
      return devStateOf(v, busy);
    });
  };

  const detail = async (id: string) => {
    const m = await getMission(missions, p.userId, p.orgId, id);
    const state = await stateNow(m);
    const folder = m.status === "proposed" ? null : await getDevChanges(dev, p.userId, p.orgId, id);
    const c = folder?.changes ?? null;
    return {
      ...summary(m, state, await agentsById()),
      base_branch: m.baseBranch,
      programs_with: m.ai?.model ?? (m.ai ? m.ai.brain : m.executor),
      plan: {
        done: m.plan.done,
        total: m.plan.total,
        ...(m.plan.items.length
          ? fenced(
              m.plan.items.map((i) => `${i.status === "done" ? "[x]" : "[ ]"} ${i.title}`).join("\n"),
              MISSION_LIMITS.goal * 4,
            )
          : {}),
      },
      ...(m.openQuestion && m.status === "proposed" ? { open_question: fenced(m.openQuestion, 1_000) } : {}),
      ...(m.worktreeState === "failed" && m.worktreeError ? { error: fenced(m.worktreeError, 1_000) } : {}),
      waiting_on_person: {
        decisions: m.pending.decisions,
        reviews: m.pending.reviews,
        commands: m.pending.commands,
        deliveries: m.pending.deliveries,
      },
      changes: c
        ? {
            files: c.files.slice(0, FILES_LISTED).map((f) => ({
              path: cleanUntrusted(f.path, 1_000).text,
              status: f.status,
              additions: f.additions,
              deletions: f.deletions,
              uncommitted: f.loose,
            })),
            more_files: c.more || c.files.length > FILES_LISTED,
            commits: c.commits.length,
            // The project is the person's own folder: what they have checked out, and whether this work is in it.
            // With nothing done yet there is nothing to be in it.
            ...(c.project && (c.files.length > 0 || c.commits.length > 0)
              ? { your_folder: { branch: c.project.branch, applied: c.project.landed } }
              : {}),
          }
        : null,
      ...(folder && !c ? { changes_unavailable: folder.state } : {}),
    };
  };

  /** Waits for the agent to stop: a rest seen twice, since between two turns nothing runs for an instant. */
  const settled = async (id: string, seconds: number, signal: AbortSignal | undefined) => {
    const release = seconds > 0 ? holdWait(p) : null;
    const until = release ? Date.now() + Math.min(seconds, WAIT_MAX_S) * 1000 : 0;
    try {
      let last: DevState | null = null;
      for (;;) {
        const state = await stateNow(await getMission(missions, p.userId, p.orgId, id));
        if (!MOVING.includes(state) && (state === last || (state !== "idle" && state !== "needs_you"))) return;
        last = state;
        const left = until - Date.now();
        if (left <= 0 || signal?.aborted) return;
        await new Promise((r) => setTimeout(r, Math.min(RECHECK_MS, left)));
      }
    } finally {
      release?.();
    }
  };

  tool(
    "dev_agents",
    {
      scope: "read",
      title: "List agents that program",
      description:
        "Lists the agents that can take a coding request from this person, with the computer each works on, and the workspace this connection is for. An agent with ready false says why in reason.",
      input: z.object({}).strict(),
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
    },
    async () => ({
      workspace: { id: p.orgId, name: p.orgName },
      person: p.personName,
      agents: (await eligibleMissionAgents(missions, p.userId, p.orgId)).map((a) => ({
        id: a.agentId,
        handle: a.handle,
        name: a.name,
        ready: a.ready,
        reason: a.reason ?? (a.ready ? null : "computer_offline"),
        computer: a.machine,
      })),
    }),
  );

  tool(
    "dev_projects",
    {
      scope: "read",
      title: "List projects in the computer's folders",
      description:
        "Lists the git projects in the folders of the agent's computer that its owner allowed for the agent, or only the one the given folder is in. Folders are allowed by a person on that computer: allow_command is what they run there.",
      input: z
        .object({
          agent: AGENT,
          folder: z.string().min(1).max(300).optional().describe("Full path on the agent's computer"),
        })
        .strict(),
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
    },
    async (args) => {
      const agent = await kit.resolveAgent(args.agent);
      const found = await listDevProjects(dev, p.userId, p.orgId, { agentId: agent.id, at: args.folder });
      const command = args.folder ? allowFolderCommand(args.folder, agent.handle) : null;
      return {
        state: found.state,
        computer: found.computer,
        allowed_folders: found.folders,
        projects: found.projects.map((x) => ({
          path: x.path,
          name: x.name,
          branch: x.branch,
          repo: x.repo,
          uncommitted: x.loose ?? null,
        })),
        ...(command && found.state === "ready" && found.projects.length === 0
          ? { allow_command: found.computer?.system ? `sudo ${command}` : command }
          : {}),
      };
    },
  );

  const aiFor = async (agent: Agent, ai: string | undefined, model: string | undefined) => {
    if (!ai) {
      if (model) throw kit.fail("Say which AI the model is of (ai).", { code: "dev.ai_needed" });
      return {};
    }
    const kind =
      AI_NAMES[
        ai
          .trim()
          .toLowerCase()
          .replace(/[\s-]+/g, "_")
      ];
    const names = () => Object.keys(AI_NAMES).join(", ");
    if (!kind) throw kit.fail(`No AI "${ai}". The names are: ${names()}.`, { code: "dev.ai_unknown", ai });
    if (kind === "model") {
      if (!model) throw kit.fail("Give the API model's id in model.", { code: "dev.model_needed" });
      return { ai: { model } };
    }
    // Claude Code and Codex alone sign in with whatever the agent already has for them.
    if (!model && (kind === "claude_code" || kind === "codex")) {
      const can = (await eligibleMissionAgents(missions, p.userId, p.orgId)).find((a) => a.agentId === agent.id);
      const executor = kind === "codex" ? ("codex" as const) : ("claude" as const);
      if (can?.executors.includes(executor)) return { executor };
    }
    const view = await getMissionAi(missions, p.userId, p.orgId, agent.id);
    if (!view.options.find((o) => o.kind === kind)?.available) {
      const have = view.options.flatMap((o) => (o.available && o.kind !== "model" ? [BRAIN_NAMES[o.kind]] : []));
      throw kit.fail(
        `${agent.name} can't program with ${BRAIN_NAMES[kind]}. It can with: ${have.join(", ") || "its own AI"}.`,
        { code: "dev.ai_unavailable", ai: BRAIN_NAMES[kind], have: have.join(", ") },
      );
    }
    const account = view.accounts.find((a) => a.kind === kind && a.status === "active")?.id ?? null;
    return { ai: { brain: { brain: kind, model: model ?? null, ...(view.fullAccess ? { account } : {}) } } };
  };

  tool(
    "dev_new",
    {
      scope: "write",
      title: "Ask for a code change",
      description:
        "Asks an agent for a code change in a project: a folder of its computer (from dev_projects) or a GitHub repository. The agent first reads the project and writes a plan, and changes nothing until dev_start. It works in its own copy, on its own branch. Shows in DougBot as asked by this person through this app.",
      input: z
        .object({
          agent: AGENT,
          goal: z.string().min(1).max(MISSION_LIMITS.goal).describe("What to change, in the person's words"),
          folder: z.string().min(1).max(300).optional().describe("Full path of a project from dev_projects"),
          repo: z
            .string()
            .regex(/^[\w.-]+\/[\w.-]+$/)
            .max(200)
            .optional()
            .describe("Or its GitHub repository, owner/name"),
          ai: z
            .string()
            .max(40)
            .optional()
            .describe(`Who programs: ${Object.keys(AI_NAMES).join(", ")}`),
          model: z.string().max(200).optional().describe("A model of that AI"),
          title: z.string().max(MISSION_LIMITS.title).optional(),
        })
        .strict(),
      readOnly: false,
      destructive: false,
      idempotent: false,
      openWorld: true,
    },
    async (args) => {
      if (args.folder && args.repo) throw kit.fail("Give folder or repo, not both.");
      await kit.spendSend();
      const agent = await kit.resolveAgent(args.agent);
      const membership = await getMembership(deps.db, p.userId, p.orgId);
      if (!canTalkTo(agent, p.userId, speakerOf(membership))) throw talkError(agent);
      const picked = await aiFor(agent, args.ai, args.model);
      const channelId = (await openDm(deps.db, p.userId, p.orgId, { agentId: agent.id })).id;
      const { folder, repo } = args;
      const mission = await createMission(missions, p.userId, p.orgId, {
        agentId: agent.id,
        channelId,
        goal: args.goal,
        title: args.title,
        repoDir: folder,
        ...picked,
        via: { kind: "app", grantId: p.grantId, name: p.app.name, brand: p.app.brand, host: p.app.host },
        ...(repo
          ? { project: () => devProject(dev, p.userId, p.orgId, { agentId: agent.id, repo }) }
          : folder && outsideOwnFolder(folder, agent.id)
            ? { project: () => devLocalProject(dev, p.userId, p.orgId, { agentId: agent.id, folder }) }
            : {}),
      });
      deps.wakeWorkers?.();
      return summary(mission, "planning", new Map([[agent.id, { handle: agent.handle, name: agent.name }]]));
    },
  );

  tool(
    "dev_list",
    {
      scope: "read",
      title: "List code changes",
      description: "Lists the coding requests this person sees, most recently changed first, with the state of each.",
      input: z
        .object({
          closed: z.boolean().optional().describe("The ones that ended instead of the open ones"),
          limit: z.number().int().min(1).max(50).optional().describe("Results, 1 to 50 (default 25)"),
        })
        .strict(),
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
    },
    async (args) => {
      const [{ missions: found }, agents] = await Promise.all([
        listMissions(missions, p.userId, p.orgId, {
          status: args.closed ? "closed" : "open",
          limit: args.limit ?? 25,
        }),
        agentsById(),
      ]);
      const states = await statesNow(found);
      return { requests: found.map((m, i) => summary(m, states[i] as DevState, agents)) };
    },
  );

  tool(
    "dev_status",
    {
      scope: "read",
      title: "Where a code change stands",
      description:
        "Returns a coding request's state, plan, changed files, branch and pull request. With wait_seconds it waits for the agent to stop (plan_ready, needs_you, idle, delivered, failed), and repeating the call goes on waiting. needs_you and delivered are answered by the person in DougBot, at url.",
      input: z
        .object({
          id: MISSION,
          wait_seconds: z.number().int().min(0).max(WAIT_MAX_S).optional().describe("Seconds to wait, 0 to 45"),
        })
        .strict(),
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
    },
    async (args, signal) => {
      await settled(args.id, args.wait_seconds ?? 0, signal);
      return detail(args.id);
    },
  );

  tool(
    "dev_diff",
    {
      scope: "read",
      title: "Read a code change",
      description:
        "Returns the patch of a coding request since it started, uncommitted work included: the whole of it or one file's.",
      input: z
        .object({
          id: MISSION,
          file: z.string().min(1).max(1000).optional().describe("Only this file"),
          max_chars: z.number().int().min(1_000).max(PATCH_MAX_CHARS).optional().describe("Default 48000"),
        })
        .strict(),
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
    },
    async (args) => {
      const diff = await getDevDiff(dev, p.userId, p.orgId, args.id, args.file);
      const { text, truncated } = cleanUntrusted(diff.patch, args.max_chars ?? PATCH_CHARS);
      return {
        id: args.id,
        patch: { untrusted_text: text },
        truncated: truncated || diff.truncated,
        url: link(args.id),
      };
    },
  );

  tool(
    "dev_start",
    {
      scope: "write",
      title: "Start a planned change",
      description:
        "Starts the work of a coding request whose plan is ready. Call it only after the person has read the plan and said yes.",
      input: z.object({ id: MISSION }).strict(),
      readOnly: false,
      destructive: true,
      idempotent: false,
      openWorld: true,
    },
    async (args) => {
      await startMission(missions, p.userId, p.orgId, args.id);
      deps.wakeWorkers?.();
      return detail(args.id);
    },
  );

  tool(
    "dev_pull_request",
    {
      scope: "write",
      title: "Open a change's pull request",
      description:
        "Commits what isn't committed, sends the branch to GitHub and opens its pull request, or updates the open one. Merging stays with the person, in DougBot or on GitHub.",
      input: z.object({ id: MISSION, draft: z.boolean().optional() }).strict(),
      readOnly: false,
      destructive: true,
      idempotent: true,
      openWorld: true,
    },
    async (args) => {
      const now = await getDevPull(dev, p.userId, p.orgId, args.id);
      const open = now.pull?.state === "open";
      const folder = await getDevChanges(dev, p.userId, p.orgId, args.id);
      const loose = folder.changes?.files.some((f) => f.loose) ?? false;
      if (loose || (open && folder.changes && folder.changes.head !== now.remoteSha)) {
        await commitDevChanges(dev, p.userId, p.orgId, args.id, { push: open });
      }
      const view = open
        ? await getDevPull(dev, p.userId, p.orgId, args.id)
        : await openDevPull(dev, p.userId, p.orgId, args.id, { draft: args.draft });
      if (!view.pull) throw new ConflictError("GitHub didn't say which pull request it is", "dev.no_pull");
      const { number, url, title, state, draft, merge } = view.pull;
      return {
        id: args.id,
        existing: open,
        pull: { number, url, title: fenced(title, 250), state, draft, merge },
        checks: view.checks.map((c) => ({ name: cleanUntrusted(c.name, 200).text, status: c.status })),
        previews: view.previews,
        url: link(args.id),
      };
    },
  );

  tool(
    "dev_apply",
    {
      scope: "write",
      title: "Bring a change into the person's folder",
      description:
        "Merges the finished work of a coding request into the branch the person has checked out in their project folder. A conflict, or uncommitted changes of theirs in the same files, leaves the folder as it was and says which files. Call it only when the person asked for it.",
      input: z.object({ id: MISSION }).strict(),
      readOnly: false,
      destructive: true,
      idempotent: true,
      openWorld: false,
    },
    async (args) => {
      const { land } = await landDevBranch(dev, p.userId, p.orgId, args.id);
      return {
        id: args.id,
        state: land.state,
        branch: land.branch,
        files: land.files.map((f) => cleanUntrusted(f, 1_000).text),
        url: link(args.id),
      };
    },
  );
}
