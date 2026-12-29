import {
  acceptDelivery,
  approveProvisionalDecisions,
  checkDeliveryItem,
  chooseDecision,
  closeMission,
  createMission,
  DEV_DELIVERIES,
  DEV_JOBS,
  DEV_TEAM_MAX,
  decideCommand,
  decideJoinRequest,
  decideReview,
  decideSuggestion,
  devLocalProject,
  devProject,
  eligibleMissionAgents,
  getMission,
  getMissionAi,
  getMissionBrain,
  getMissionByThread,
  getMissionFiles,
  getMissionPlan,
  getMissionSettings,
  getTaskOutput,
  listDecisions,
  listDeliveries,
  listJoinRequests,
  listMissionCommands,
  listMissions,
  listParticipants,
  listReviews,
  listThreadMachineTasks,
  type MissionDeps,
  machineTaskView,
  missionSummary,
  opineDecision,
  outsideOwnFolder,
  pauseMission,
  removeCommandRule,
  removeParticipant,
  requestDeliveryChanges,
  requestToJoin,
  resumeMission,
  retryBlockedCommand,
  retryMissionWorktree,
  sendMissionMessage,
  setAgentMissionApproval,
  setCommandApproval,
  setMissionBrain,
  setMissionExecutor,
  setMissionMachine,
  setMissionResumeTasks,
  setParticipant,
  startMission,
  stopMission,
  transferMission,
} from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import {
  type AppDeps,
  aiCheckOf,
  body,
  described,
  OrgParams,
  objectBody,
  organizationRoutes,
  returns,
  scalar,
  security,
} from "./context";
import { devDeps } from "./dev";
import { AgentBrain, BrainKind, CommandApproval, MissionBrain, RoutineBrainInputSchema } from "./schemas";

const tags = ["Missions"];
const Status = z.enum(["proposed", "active", "paused", "done", "canceled", "awaiting_close"]).openapi({
  description: "awaiting_close: every plan item is done and nothing runs; it waits for its owner to conclude it.",
});
const Executor = z
  .enum(["claude", "codex", "agent"])
  .openapi({ description: "Who programs: Claude Code, Codex or the agent itself with its own tools." });
const Role = z.enum(["owner", "decide", "comment", "none"]);
const WorktreeState = z.enum(["none", "preparing", "ready", "failed", "removed"]).openapi({
  description:
    "The mission's copy of the project (ADR 0044): none (not made yet), preparing (made, setup running: work waits), ready, failed (the mission paused; retry with …/worktree/retry), removed (closed).",
});
const PlanItem = z.object({
  id: scalar.text,
  title: scalar.text,
  status: z.enum(["todo", "doing", "waiting_you", "done", "dropped"]),
  note: scalar.optionalText,
});

const Teammate = z.object({
  agentId: scalar.uuid,
  job: z.enum(DEV_JOBS),
  delivers: z.enum(DEV_DELIVERIES).openapi({
    description: "`advice`: a written opinion. `code`: a patch or a branch the lead reviews and applies.",
  }),
  note: z.string().max(300).optional().openapi({ description: "What the person asked of it in particular." }),
});

const MissionAi = AgentBrain.extend({
  apiModel: described.text("The API model the picker marks."),
  fullAccess: described.boolean("The caller owns or manages the agent: every plan and account is theirs to pick."),
}).openapi("MissionAi");

const Mission = z
  .object({
    id: scalar.uuid,
    threadId: described.uuid("The home thread (root message id)."),
    channelId: scalar.uuid,
    agentId: scalar.uuid,
    ownerId: scalar.nullableText,
    executor: scalar.text,
    ai: z.object({ brain: BrainKind, model: scalar.nullableText, provider: scalar.nullableText }).nullable().openapi({
      description:
        "The AI the person picked to program, whose `model` and `provider` (the API model's maker, or the coding plan's) name it; null: the executor alone says it.",
    }),
    title: scalar.text,
    goal: scalar.text,
    findings: z
      .array(
        z.object({
          kind: z.enum(["read", "data", "decision"]),
          text: scalar.text,
          refs: z.array(scalar.text).optional(),
        }),
      )
      .openapi({
        description:
          "What the agent found before proposing it (read only): `read` = code or files it read, `data` = numbers from analytics, logs, errors, `decision` = the one open question for the person. `refs`: files with lines, links, ids. Empty when a person started it and the planning hasn't recorded any yet.",
      }),
    openQuestion: described.nullableText(
      "The `decision` finding's text: the one question left for the person (null: none).",
    ),
    status: Status,
    repoDir: scalar.text,
    branch: described.nullableText(
      "The mission's own branch (`agentes/<id>/<slug>`), its copy of the project works on it; null before Start and for a folder without git.",
    ),
    baseBranch: described.nullableText('The branch it started from ("a partir de main").'),
    baseSha: described.nullableText("That branch's tip at Start: the whole change is baseSha..branch."),
    worktreeState: WorktreeState,
    worktreeError: described.nullableText("The last lines of a failed setup, or why the copy couldn't be made."),
    worktreeFailReason: z.enum(["setup", "ensure", "branch_missing"]).nullable().openapi({
      description:
        "Why the copy is `failed`: setup (the install failed), ensure (it couldn't be made), branch_missing (the mission's branch is gone: trying again starts over); null otherwise.",
    }),
    repo: described.nullableText("The GitHub repository of its folder (`owner/name`), once read."),
    pull: z
      .object({
        number: scalar.number,
        title: scalar.text,
        url: scalar.text,
        state: z.enum(["open", "closed", "merged"]),
        draft: scalar.boolean,
        checks: z.enum(["none", "running", "passed", "failed"]),
        merge: z.enum(["ready", "conflict", "behind", "blocked", "checking"]).optional(),
      })
      .nullable()
      .openapi({ description: "Its branch's pull request, as last read from GitHub (the DEV area)." }),
    team: z.array(Teammate).openapi({ description: "The agents who help the lead, as the person chose them." }),
    resumeTasks: scalar.boolean,
    commandApproval: CommandApproval,
    plan: z.object({
      version: scalar.number,
      done: scalar.number,
      total: scalar.number,
      waiting: scalar.number,
      doing: scalar.number,
      items: z
        .array(PlanItem.omit({ note: true }))
        .openapi({ description: "The latest plan in order (at most 40), for the strip." }),
    }),
    pending: z.object({
      decisions: scalar.number,
      provisional: scalar.number,
      reviews: scalar.number,
      suggestions: scalar.number,
      joinRequests: described.number("Requests to join (0 unless you can answer them)."),
      commands: described.number("Command cards waiting for an answer (0 unless you can answer them)."),
      deliveries: described.number("Delivery cards waiting to be concluded (0 unless you can answer them)."),
    }),
    joinRequested: described.boolean("You asked to join and nobody answered yet."),
    runningTasks: scalar.number,
    machine: z
      .object({
        id: scalar.uuid,
        name: scalar.text,
        online: scalar.boolean,
        lentBy: scalar.nullableText,
        executors: z.array(Executor).openapi({ description: "Who can program on that computer." }),
      })
      .nullable(),
    needsComputer: described.boolean("Handed over without a computer: the owner sets one."),
    role: Role.openapi({ description: "Your role in it." }),
    canAct: described.boolean("You may start work, decide, review, pause and stop."),
    canManage: described.boolean("You may close it and change who takes part."),
    createdAt: scalar.text,
    startedAt: scalar.nullableText,
    pausedAt: scalar.nullableText,
    closedAt: scalar.nullableText,
    closeReason: scalar.nullableText,
    wikiPageId: scalar.nullableText,
  })
  .openapi("Mission");

const Decision = z
  .object({
    id: scalar.uuid,
    missionId: scalar.uuid,
    taskId: scalar.nullableText,
    messageId: scalar.nullableText,
    question: scalar.text,
    options: z.array(scalar.text),
    recommendation: scalar.nullableText,
    why: scalar.nullableText,
    impact: scalar.nullableText,
    blocking: scalar.boolean,
    status: z.enum(["pending", "provisional", "taken"]),
    chosen: scalar.nullableText,
    chosenBy: scalar.nullableText,
    chosenAt: scalar.nullableText,
    opinions: z.array(z.object({ userId: scalar.text, option: scalar.text, at: scalar.text })),
    createdAt: scalar.text,
  })
  .openapi("MissionDecision");

const Review = z
  .object({
    id: scalar.uuid,
    missionId: scalar.uuid,
    taskId: scalar.nullableText,
    messageId: scalar.nullableText,
    title: scalar.text,
    summary: scalar.text,
    prUrl: scalar.nullableText,
    artifactIds: z.array(scalar.text),
    status: z.enum(["pending", "approved", "changes_requested"]),
    note: scalar.nullableText,
    decidedBy: scalar.nullableText,
    decidedAt: scalar.nullableText,
    createdAt: scalar.text,
  })
  .openapi("MissionReview");

const Delivery = z
  .object({
    id: scalar.uuid,
    missionId: scalar.uuid,
    taskId: scalar.nullableText,
    messageId: scalar.nullableText,
    auto: described.boolean("Made by us: every plan item done and no complete_mission call."),
    summary: scalar.text,
    artifactIds: z.array(scalar.text),
    paths: z.array(scalar.text),
    checklist: z.array(z.object({ id: scalar.text, text: scalar.text, checkedBy: z.array(scalar.text) })).openapi({
      description: '"O que conferir": each item with the people who checked it (each person checks alone).',
    }),
    status: z.enum(["pending", "accepted", "changes_requested", "superseded"]),
    note: scalar.nullableText,
    saveToWiki: scalar.boolean,
    decidedBy: scalar.nullableText,
    decidedAt: scalar.nullableText,
    createdAt: scalar.text,
  })
  .openapi("MissionDelivery");

const Participants = z.object({
  owner: z.object({ userId: scalar.text, name: scalar.text }).nullable(),
  participants: z.array(
    z.object({
      userId: scalar.text,
      name: scalar.text,
      role: z.enum(["decide", "comment"]),
      addedBy: scalar.nullableText,
      createdAt: scalar.text,
    }),
  ),
});

const Task = z
  .object({
    id: scalar.uuid,
    agentId: scalar.uuid,
    machineId: scalar.uuid,
    channelId: scalar.uuid,
    threadId: scalar.nullableText,
    missionId: scalar.nullableText,
    title: scalar.text,
    executor: scalar.text,
    status: z.enum(["queued", "running", "interrupted", "done", "failed", "canceled"]),
    exitCode: scalar.nullableNumber,
    seconds: scalar.nullableNumber,
    lastLine: scalar.nullableText,
    files: z.array(scalar.text),
    prUrl: described.nullableText("A pull request it opened."),
    branch: scalar.nullableText,
    cwd: scalar.nullableText,
    mode: z.enum(["write", "read", "setup"]).nullable().openapi({
      description:
        "A mission task's kind: write (one at a time, ends in a commit), read (in parallel, read only), setup (prepares the copy of the project); null for other tasks. status queued = waiting its turn or a free slot.",
    }),
    startSha: described.nullableText("A write item's HEAD when it started."),
    endSha: described.nullableText("Its HEAD after its commit at the end (equal to startSha: nothing changed)."),
    resumedFromId: scalar.nullableText,
    resumedTaskId: scalar.nullableText,
    startedAt: scalar.nullableText,
    endedAt: scalar.nullableText,
    lastEventAt: scalar.nullableText,
    createdAt: scalar.text,
  })
  .openapi("MachineTask");

const JoinRequest = z
  .object({
    id: scalar.uuid,
    missionId: scalar.uuid,
    userId: scalar.text,
    name: scalar.text,
    status: z.enum(["pending", "accepted", "declined"]),
    role: z.enum(["decide", "comment"]).nullable(),
    decidedBy: scalar.nullableText,
    decidedAt: scalar.nullableText,
    createdAt: scalar.text,
  })
  .openapi("MissionJoinRequest");

const EligibleAgent = z
  .object({
    agentId: scalar.uuid,
    handle: scalar.text,
    name: scalar.text,
    eligible: described.boolean("It can run a mission for you."),
    reason: z.enum(["no_computer", "exec_off", "runner_outdated", "not_in_audience"]).nullable().openapi({
      description: "Why not: no computer, commands off, an old runner, or it doesn't answer you.",
    }),
    canManage: described.boolean("You can choose its computer (an admin or its owner)."),
    machine: z.object({ id: scalar.uuid, name: scalar.text, online: scalar.boolean }).nullable(),
    ready: scalar.boolean,
    executors: z.array(Executor).openapi({ description: 'Who can program on its computer ("Quem programa").' }),
    defaultExecutor: Executor.nullable(),
    commandApproval: CommandApproval.openapi({
      description: 'The autonomy its new missions start with ("Usar como padrão"; default low_risk_auto).',
    }),
  })
  .openapi("MissionEligibleAgent");

const Counts = z.object({ active: scalar.number, waitingYou: scalar.number, closed: scalar.number });

const MissionParams = OrgParams.extend({ missionId: scalar.uuid });
const ThreadParams = OrgParams.extend({ threadId: scalar.uuid });
const Empty = body(z.object({}).openapi({ description: "Send `{}`." }));

/**
 * Missions (ADR 0029): long work driven by the executor on a connected
 * computer, in one thread. Everyone who reads the home conversation sees a
 * mission; its owner and those who can decide act (start, pause, stop,
 * decide, review, accept suggestions); its owner and admins close it and
 * change who takes part. The web composer's commands call these: `/mission`
 * (create), `/stop`, `/pause` (and resume), `/summary`, `/plan`.
 */
export function missionRoutes(deps: AppDeps) {
  const { db, adapters, config } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);
  const missions = (): MissionDeps => ({
    db,
    pubsub: adapters.pubsub,
    hub: deps.extras?.sandbox?.machines?.hub ?? null,
    artifacts: deps.extras?.artifacts,
    search: deps.extras?.context,
    publicUrl: config.PUBLIC_URL,
    judge: deps.extras?.context?.judge,
    gateway: aiCheckOf(deps)?.gateway,
  });
  const after = <T>(value: T) => {
    deps.wakeWorkers?.();
    return value;
  };

  workspace.get(
    "/missions",
    {
      summary:
        "Missions you can see (the Threads page's Missions tab), most recently changed first; `counts` (same filters, any status) for the tabs and the sidebar",
      query: z.object({
        status: z
          .enum(["open", "closed", "waiting_you", "proposed", "active", "paused", "done", "canceled", "awaiting_close"])
          .optional(),
        channelId: scalar.optionalUuid,
        agentId: scalar.optionalUuid,
        q: z.string().max(200).optional().openapi({ description: "Words of the title or the goal." }),
        limit: z.coerce.number().int().min(1).max(200).optional(),
      }),
      responses: returns.object({ missions: z.array(Mission), counts: Counts }),
    },
    async (c, { orgId }, userId) => c.json(await listMissions(missions(), userId, orgId, c.req.valid("query")), 200),
  );

  workspace.get(
    "/missions/eligible-agents",
    {
      summary:
        '"Nova missão": every agent, eligible ones first, each saying whether it can run a mission for you (a connected computer with commands on and a recent runner; you can talk to it) and why not',
      responses: returns.object({ agents: z.array(EligibleAgent) }),
    },
    async (c, { orgId }, userId) => c.json({ agents: await eligibleMissionAgents(missions(), userId, orgId) }, 200),
  );

  workspace.get(
    "/missions/ai",
    {
      summary:
        '"Quem programa": every AI the agent can program with (plans, accounts, models, API keys), scoped to who asks, and the one that would',
      query: z.object({ agentId: scalar.uuid, missionId: scalar.optionalUuid }),
      responses: returns.ok(MissionAi),
    },
    async (c, { orgId }, userId) => {
      const { agentId, missionId } = c.req.valid("query");
      return c.json(await getMissionAi(missions(), userId, orgId, agentId, missionId), 200);
    },
  );

  workspace.post(
    "/missions",
    {
      summary: "`/mission <goal>`: the agent's executor plans it on its computer; a plan card with Start follows",
      body: objectBody({
        agentId: scalar.uuid,
        goal: z.string().min(1).max(2000),
        title: z.string().max(120).optional(),
        channelId: described.optionalUuid("Where it starts (a new thread there)."),
        threadId: described.optionalUuid("Or the thread that becomes its home."),
        folder: z.string().max(300).optional().openapi({
          description:
            "The repository on the computer: relative to the agent's folder, or in full in a folder allowed for it.",
        }),
        repo: z.string().max(200).optional().openapi({
          description: "Its GitHub repository (`owner/name`): downloaded or updated on the computer first.",
        }),
        giveAccess: described.optionalBoolean(
          "With `repo`: gives the agent the workspace's GitHub when it lacks it (who manages it).",
        ),
        executor: Executor.optional().openapi({
          description: "Default: Claude Code when it has a sign-in for the agent, else the agent's own AI.",
        }),
        ai: RoutineBrainInputSchema.nullable().optional().openapi({
          description: "Who programs, any AI the agent can use, for this mission alone (in place of `executor`).",
        }),
        commandApproval: CommandApproval.optional().openapi({ description: "Default: low_risk_auto." }),
        team: z.array(Teammate).max(DEV_TEAM_MAX).optional().openapi({
          description: "The agents who help the lead, what each does and hands back (docs/adr/doug-0217-dev-area.md).",
        }),
        attachments: z.array(scalar.uuid).max(10).optional().openapi({
          description: "Drive files that go with the request: your uploads or files of that conversation.",
        }),
      }),
      responses: returns.created(Mission),
    },
    async (c, { orgId }, userId) => {
      const { folder, repo, giveAccess, ...input } = c.req.valid("json");

      const mission = await createMission(missions(), userId, orgId, {
        ...input,
        repoDir: folder,
        ...(repo
          ? { project: () => devProject(devDeps(deps), userId, orgId, { agentId: input.agentId, repo, giveAccess }) }
          : folder && outsideOwnFolder(folder, input.agentId)
            ? { project: () => devLocalProject(devDeps(deps), userId, orgId, { agentId: input.agentId, folder }) }
            : {}),
      });
      return c.json(after(mission), 201);
    },
  );

  workspace.get(
    "/missions/{missionId}",
    {
      summary: "One mission",
      params: MissionParams,
      responses: returns.ok(Mission),
    },
    async (c, { orgId, missionId }, userId) => c.json(await getMission(missions(), userId, orgId, missionId), 200),
  );

  workspace.get(
    "/threads/{threadId}/mission",
    {
      summary: "The mission of a thread (404 `mission.not_found` when it has none)",
      params: ThreadParams,
      responses: returns.ok(Mission),
    },
    async (c, { orgId, threadId }, userId) =>
      c.json(await getMissionByThread(missions(), userId, orgId, threadId), 200),
  );

  workspace.get(
    "/threads/{threadId}/tasks",
    {
      summary: "The background tasks of a thread (newest first); live changes come as `machine.task` events",
      params: ThreadParams,
      responses: returns.object({ tasks: z.array(Task) }),
    },
    async (c, { orgId, threadId }, userId) => {
      const rows = await listThreadMachineTasks(missions(), userId, orgId, threadId);
      return c.json({ tasks: rows.map(machineTaskView) }, 200);
    },
  );

  workspace.get(
    "/tasks/{taskId}/output",
    {
      summary:
        '"Ver saída": the last lines of a background task (from the computer when it is online, else the lines we kept); anyone who reads its conversation',
      params: OrgParams.extend({ taskId: scalar.uuid }),
      query: z.object({ tail: z.coerce.number().int().min(1).max(200).optional() }),
      responses: returns.object({
        taskId: scalar.uuid,
        status: Task.shape.status,
        source: z.enum(["computer", "saved"]),
        lines: z.array(scalar.text),
        truncated: scalar.boolean,
      }),
    },
    async (c, { orgId, taskId }, userId) =>
      c.json(await getTaskOutput(missions(), userId, orgId, taskId, c.req.valid("query")), 200),
  );

  const controls = [
    ["start", startMission, "Start (only its owner): the plan is approved and the work begins"],
    ["pause", pauseMission, "`/pause`: no new work starts for it"],
    ["resume", resumeMission, "Resume a paused mission (queued messages go out)"],
  ] as const;
  for (const [action, run, summary] of controls) {
    app.openapi(
      createRoute({
        method: "post",
        path: `/organizations/{orgId}/missions/{missionId}/${action}`,
        tags,
        security,
        summary,
        request: { params: MissionParams, body: Empty },
        responses: returns.ok(Mission),
      }),
      async (c) => {
        const { orgId, missionId } = c.req.valid("param");
        return c.json(after(await run(missions(), c.get("user").id, orgId, missionId)), 200);
      },
    );
  }

  workspace.post(
    "/missions/{missionId}/stop",
    {
      summary: "`/stop`: its running tasks are canceled and it pauses",
      params: MissionParams,
      body: Empty,
      responses: returns.ok(Mission.extend({ canceledTasks: scalar.number })),
    },
    async (c, { orgId, missionId }, userId) =>
      c.json(after(await stopMission(missions(), userId, orgId, missionId)), 200),
  );

  workspace.post(
    "/missions/{missionId}/close",
    {
      summary: "Close as done or canceled (its owner or an admin); optionally save decisions and lessons to the wiki",
      params: MissionParams,
      body: objectBody({
        outcome: z.enum(["done", "canceled"]),
        saveToWiki: scalar.optionalBoolean,
        note: z.string().max(500).optional(),
        deleteBranch: described.optionalBoolean(
          'Canceled only: also delete the mission\'s branch ("apagar tudo"); by default the branch stays and only its copy of the project goes away.',
        ),
      }),
      responses: returns.ok(Mission),
    },
    async (c, { orgId, missionId }, userId) =>
      c.json(after(await closeMission(missions(), userId, orgId, missionId, c.req.valid("json"))), 200),
  );

  workspace.post(
    "/missions/{missionId}/worktree/retry",
    {
      summary:
        '"Tentar de novo" (owner or deciders): the copy of the project is made or prepared again after a failure, and the mission resumes (mission.worktree_not_failed unless it failed)',
      params: MissionParams,
      body: Empty,
      responses: returns.ok(Mission),
    },
    async (c, { orgId, missionId }, userId) =>
      c.json(after(await retryMissionWorktree(missions(), userId, orgId, missionId)), 200),
  );

  workspace.post(
    "/missions/{missionId}/messages",
    {
      summary: "Send something to the executor's main session (\"Mudar algo\"); queued when it can't hear now",
      params: MissionParams,
      body: objectBody({ text: z.string().min(1).max(8000) }),
      responses: returns.object({ delivered: scalar.boolean, taskId: scalar.optionalText }),
    },
    async (c, { orgId, missionId }, userId) => {
      const out = await sendMissionMessage(missions(), userId, orgId, missionId, c.req.valid("json").text);
      return c.json(after(out), 200);
    },
  );

  // ── Participants and ownership ─────────────────────────────────────────────

  workspace.get(
    "/missions/{missionId}/participants",
    {
      summary: "Its owner and who can decide or comment",
      params: MissionParams,
      responses: returns.ok(Participants),
    },
    async (c, { orgId, missionId }, userId) =>
      c.json(await listParticipants(missions(), userId, orgId, missionId), 200),
  );

  workspace.post(
    "/missions/{missionId}/participants",
    {
      summary: '"Compartilhar missão": add someone who reads its conversation, with a role',
      params: MissionParams,
      body: objectBody({ userId: z.string().min(1).max(200), role: z.enum(["decide", "comment"]) }),
      responses: returns.ok(Participants),
    },
    async (c, { orgId, missionId }, userId) =>
      c.json(await setParticipant(missions(), userId, orgId, missionId, c.req.valid("json")), 200),
  );

  const ParticipantParams = MissionParams.extend({ userId: z.string().min(1).max(200) });
  workspace.patch(
    "/missions/{missionId}/participants/{userId}",
    {
      summary: "Change someone's role",
      params: ParticipantParams,
      body: objectBody({ role: z.enum(["decide", "comment"]) }),
      responses: returns.ok(Participants),
    },
    async (c, { orgId, missionId, userId }, viewerId) => {
      const out = await setParticipant(missions(), viewerId, orgId, missionId, {
        userId,
        role: c.req.valid("json").role,
      });
      return c.json(out, 200);
    },
  );

  workspace.delete(
    "/missions/{missionId}/participants/{userId}",
    {
      summary: "Remove someone (or leave it yourself)",
      params: ParticipantParams,
      responses: returns.done,
    },
    async (c, { orgId, missionId, userId }, viewerId) => {
      await removeParticipant(missions(), viewerId, orgId, missionId, userId);
      return c.body(null, 204);
    },
  );

  workspace.get(
    "/missions/{missionId}/join-requests",
    {
      summary: "Requests to join waiting for an answer (the owner and deciders see all; others their own)",
      params: MissionParams,
      responses: returns.object({ requests: z.array(JoinRequest) }),
    },
    async (c, { orgId, missionId }, userId) =>
      c.json({ requests: await listJoinRequests(missions(), userId, orgId, missionId) }, 200),
  );

  workspace.post(
    "/missions/{missionId}/join-requests",
    {
      summary:
        '"Pedir para participar": someone who sees it and takes no part asks to join (the owner and deciders are told; nothing is posted)',
      params: MissionParams,
      body: Empty,
      responses: returns.ok(JoinRequest),
    },
    async (c, { orgId, missionId }, userId) => c.json(await requestToJoin(missions(), userId, orgId, missionId), 200),
  );

  const JoinParams = MissionParams.extend({ userId: z.string().min(1).max(200) });
  workspace.post(
    "/missions/{missionId}/join-requests/{userId}/accept",
    {
      summary: "Accept a request to join with a role (owner or deciders)",
      params: JoinParams,
      body: objectBody({ role: z.enum(["decide", "comment"]) }),
      responses: returns.ok(JoinRequest),
    },
    async (c, { orgId, missionId, userId }, viewerId) => {
      const out = await decideJoinRequest(missions(), viewerId, orgId, missionId, userId, {
        outcome: "accepted",
        role: c.req.valid("json").role,
      });
      return c.json(out, 200);
    },
  );

  workspace.post(
    "/missions/{missionId}/join-requests/{userId}/decline",
    {
      summary: "Decline a request to join (owner or deciders)",
      params: JoinParams,
      body: Empty,
      responses: returns.ok(JoinRequest),
    },
    async (c, { orgId, missionId, userId }, viewerId) => {
      const out = await decideJoinRequest(missions(), viewerId, orgId, missionId, userId, {
        outcome: "declined",
      });
      return c.json(out, 200);
    },
  );

  workspace.post(
    "/missions/{missionId}/transfer",
    {
      summary:
        "Hand it over. The computer doesn't move: the new owner's own machine, the previous owner lending theirs (`lendMachine`), or it pauses with `code: mission.needs_computer`",
      params: MissionParams,
      body: objectBody({ userId: z.string().min(1).max(200), lendMachine: scalar.optionalBoolean }),
      responses: returns.ok(Mission.extend({ code: scalar.optionalText })),
    },
    async (c, { orgId, missionId }, userId) =>
      c.json(await transferMission(missions(), userId, orgId, missionId, c.req.valid("json")), 200),
  );

  workspace.put(
    "/missions/{missionId}/machine",
    {
      summary:
        "Its owner points it at a computer they paired (new sessions start from the mission files). Refused (409 `mission.tasks_live`) while any of its tasks is running or queued: stop them first. The old computer's copy is removed in the background; when it is away, `code: mission.old_copy_left` and `oldComputer` say the copy stays there",
      params: MissionParams,
      body: objectBody({ machineId: scalar.uuid, repoDir: z.string().max(300).optional() }),
      responses: returns.ok(Mission.extend({ code: scalar.optionalText, oldComputer: scalar.optionalText })),
    },
    async (c, { orgId, missionId }, userId) =>
      c.json(await setMissionMachine(missions(), userId, orgId, missionId, c.req.valid("json")), 200),
  );

  workspace.put(
    "/missions/{missionId}/executor",
    {
      summary:
        "Before Start, its owner switches who programs: an executor, or any AI (the planning starts again with it)",
      params: MissionParams,
      body: body(
        z
          .object({ executor: Executor.optional(), ai: RoutineBrainInputSchema.optional() })
          .refine((b) => b.executor || b.ai, "Say who programs"),
      ),
      responses: returns.ok(Mission),
    },
    async (c, { orgId, missionId }, userId) => {
      const { executor, ai } = c.req.valid("json");
      const view = await setMissionExecutor(missions(), userId, orgId, missionId, executor, ai as never);
      return c.json(after(view), 200);
    },
  );

  // ── Decisions, reviews, suggestions ─────────────────────────────────────────

  workspace.get(
    "/missions/{missionId}/decisions",
    {
      summary: "Its decisions, newest first",
      params: MissionParams,
      responses: returns.object({ decisions: z.array(Decision) }),
    },
    async (c, { orgId, missionId }, userId) =>
      c.json({ decisions: await listDecisions(missions(), userId, orgId, missionId) }, 200),
  );

  workspace.post(
    "/missions/{missionId}/decisions/approve-provisional",
    {
      summary: "Take every provisional decision as the executor went with it",
      params: MissionParams,
      body: Empty,
      responses: returns.object({ decisions: z.array(Decision) }),
    },
    async (c, { orgId, missionId }, userId) => {
      const decisions = await approveProvisionalDecisions(missions(), userId, orgId, missionId);
      return c.json({ decisions }, 200);
    },
  );

  const Command = z
    .object({
      id: scalar.uuid,
      missionId: scalar.uuid,
      taskId: scalar.text,
      tool: scalar.text,
      command: scalar.text,
      state: z.enum(["pending", "allowed", "denied", "expired"]),
      rules: z.array(scalar.text).openapi({ description: '"Aprovar sempre": the rules it adds (`Bash(swift *)`).' }),
      decidedBy: scalar.nullableText,
      decidedAt: scalar.nullableText,
      always: scalar.boolean,
      agentKind: described.nullableText(
        '"Aprovar sempre para o agente" is offered: the kind of command it keeps (`gh issue create`).',
      ),
      forAgent: scalar.boolean,
      createdAt: scalar.text,
      expiresAt: scalar.text,
    })
    .openapi("MissionCommand");

  workspace.get(
    "/missions/{missionId}/commands",
    {
      summary:
        "Commands the executor asked to run (Claude Code's permission prompts), newest first, and the commands allowed for the whole mission",
      params: MissionParams,
      responses: returns.object({ commands: z.array(Command), rules: z.array(scalar.text) }),
    },
    async (c, { orgId, missionId }, userId) =>
      c.json(await listMissionCommands(missions(), userId, orgId, missionId), 200),
  );

  const CommandParams = MissionParams.extend({ commandId: scalar.uuid });
  workspace.post(
    "/missions/{missionId}/commands/{commandId}/decide",
    {
      summary:
        "Aprovar / Recusar / Aprovar sempre nesta missão (owner or deciders) / Aprovar sempre para o agente (`agent`: its owner or an admin); the waiting executor gets the answer within seconds",
      params: CommandParams,
      body: objectBody({ decision: z.enum(["allow", "deny", "always", "agent"]) }),
      responses: returns.ok(Command),
    },
    async (c, { orgId, missionId, commandId }, userId) => {
      const out = await decideCommand(missions(), userId, orgId, missionId, commandId, c.req.valid("json").decision);
      return c.json(out, 200);
    },
  );

  workspace.post(
    "/missions/{missionId}/commands/retry",
    {
      summary:
        '"Liberar e repetir": commands a task was refused become allowed for the mission and its session is resumed once to retry them (mission.paused while paused, mission.closed once closed)',
      params: MissionParams,
      body: body(
        z
          .object({
            taskId: scalar.uuid,
            command: z.string().min(1).max(1000).optional(),
            commands: z
              .array(z.string().min(1).max(1000))
              .min(1)
              .max(20)
              .optional()
              .openapi({ description: "Several blocked commands of the task at once (one resume)." }),
          })
          .refine((v) => Boolean(v.command || v.commands?.length), { message: "command or commands" }),
      ),
      responses: returns.object({ rules: z.array(scalar.text), delivered: scalar.boolean }),
    },
    async (c, { orgId, missionId }, userId) => {
      const out = await retryBlockedCommand(missions(), userId, orgId, missionId, c.req.valid("json"));
      return c.json(after(out), 200);
    },
  );

  workspace.put(
    "/missions/{missionId}/command-approval",
    {
      summary:
        '"Pedir aprovação de comandos" (owner or deciders; Revogar on an automatic approval sets always). Audited.',
      params: MissionParams,
      body: objectBody({ commandApproval: CommandApproval }),
      responses: returns.object({ commandApproval: CommandApproval }),
    },
    async (c, { orgId, missionId }, userId) => {
      const out = await setCommandApproval(missions(), userId, orgId, missionId, c.req.valid("json").commandApproval);
      return c.json(after(out), 200);
    },
  );

  // ── Configurações da missão ─────────────────────────────────────────────────

  const Rule = z
    .object({
      id: described.uuid("The rule's id (remove it with DELETE …/command-rules/{ruleId})."),
      rule: described.text("`Bash(swift build *)`."),
      by: described.nullableText("Who allowed it (user id)."),
      createdAt: scalar.text,
    })
    .openapi("MissionCommandRule");

  workspace.get(
    "/missions/{missionId}/settings",
    {
      summary:
        '"Configurações da missão": the rules allowed for the whole mission, what happened to its commands (allowed automatically, asked, blocked) and the agent\'s default autonomy for new missions',
      params: MissionParams,
      responses: returns.ok(
        z
          .object({
            missionId: scalar.uuid,
            rules: z.array(Rule),
            stats: z.object({ auto: scalar.number, asked: scalar.number, blocked: scalar.number }),
            agentDefault: z.object({
              commandApproval: CommandApproval,
              canSet: described.boolean("You can change it (an admin or the agent's owner)."),
              ownerId: scalar.nullableText,
            }),
          })
          .openapi("MissionSettings"),
      ),
    },
    async (c, { orgId, missionId }, userId) =>
      c.json(await getMissionSettings(missions(), userId, orgId, missionId), 200),
  );

  workspace.get(
    "/missions/{missionId}/brain",
    {
      summary:
        "Who does the work (ADR 0032): the mission's brain and model (its override, or what its executor and the agent use) and what its computer offers",
      params: MissionParams,
      responses: returns.ok(MissionBrain),
    },
    async (c, { orgId, missionId }, userId) => c.json(await getMissionBrain(missions(), userId, orgId, missionId), 200),
  );

  workspace.put(
    "/missions/{missionId}/brain",
    {
      summary:
        "Override the brain (before Start) or its model (any time while open); the owner or someone who decides; audited",
      params: MissionParams,
      body: objectBody({
        brain: BrainKind.nullable().optional().openapi({ description: "Null = from the executor." }),
        model: z.string().max(80).nullable().optional().openapi({ description: "Null = the default." }),
      }),
      responses: returns.ok(MissionBrain),
    },
    async (c, { orgId, missionId }, userId) =>
      c.json(await setMissionBrain(missions(), userId, orgId, missionId, c.req.valid("json")), 200),
  );

  workspace.delete(
    "/missions/{missionId}/command-rules/{ruleId}",
    {
      summary:
        "Take back a command allowed for the whole mission (owner or deciders): it asks again; the computer gets the new list with its next task. Audited.",
      params: MissionParams.extend({ ruleId: scalar.uuid }),
      responses: returns.object({ rules: z.array(Rule) }),
    },
    async (c, { orgId, missionId, ruleId }, userId) =>
      c.json(await removeCommandRule(missions(), userId, orgId, missionId, ruleId), 200),
  );

  workspace.patch(
    "/missions/{missionId}",
    {
      summary:
        '"Se o computador desligar": resumeTasks (interrupted tasks start again by themselves when it comes back). Owner or deciders; audited.',
      params: MissionParams,
      body: objectBody({ resumeTasks: scalar.boolean }),
      responses: returns.ok(Mission),
    },
    async (c, { orgId, missionId }, userId) => {
      const view = await setMissionResumeTasks(missions(), userId, orgId, missionId, c.req.valid("json").resumeTasks);
      return c.json(view, 200);
    },
  );

  workspace.put(
    "/agents/{agentId}/mission-command-approval",
    {
      summary:
        "\"Usar como padrão\": the autonomy the agent's next missions start with (current ones don't change). An admin or the agent's owner; audited.",
      params: OrgParams.extend({ agentId: scalar.uuid }),
      body: objectBody({ commandApproval: CommandApproval }),
      responses: returns.object({ commandApproval: CommandApproval }),
    },
    async (c, { orgId, agentId }, userId) => {
      const out = await setAgentMissionApproval(
        missions(),
        userId,
        orgId,
        agentId,
        c.req.valid("json").commandApproval,
      );
      return c.json(out, 200);
    },
  );

  const DecisionParams = MissionParams.extend({ decisionId: scalar.uuid });
  workspace.post(
    "/missions/{missionId}/decisions/{decisionId}/choose",
    {
      summary: "Choose (owner or deciders): the session that asked is resumed with it",
      params: DecisionParams,
      body: objectBody({ option: z.string().min(1).max(200) }),
      responses: returns.ok(Decision),
    },
    async (c, { orgId, missionId, decisionId }, userId) => {
      const out = await chooseDecision(missions(), userId, orgId, missionId, decisionId, c.req.valid("json").option);
      return c.json(after(out), 200);
    },
  );

  workspace.post(
    "/missions/{missionId}/decisions/{decisionId}/opinion",
    {
      summary: 'Give an opinion ("Ana prefere tabs"): anyone taking part, comment included; never decides',
      params: DecisionParams,
      body: objectBody({ option: z.string().min(1).max(200) }),
      responses: returns.ok(Decision),
    },
    async (c, { orgId, missionId, decisionId }, userId) => {
      const out = await opineDecision(missions(), userId, orgId, missionId, decisionId, c.req.valid("json").option);
      return c.json(out, 200);
    },
  );

  workspace.get(
    "/missions/{missionId}/reviews",
    {
      summary: "Its reviews, newest first",
      params: MissionParams,
      responses: returns.object({ reviews: z.array(Review) }),
    },
    async (c, { orgId, missionId }, userId) =>
      c.json({ reviews: await listReviews(missions(), userId, orgId, missionId) }, 200),
  );

  const ReviewParams = MissionParams.extend({ reviewId: scalar.uuid });
  const reviewActions = [
    ["approve", "approved", z.object({ note: z.string().max(4000).optional() }), "Approve: the session goes on"],
    [
      "changes",
      "changes_requested",
      z.object({ note: z.string().min(1).max(4000) }),
      "Ask for changes (with a note): the session is resumed with it",
    ],
  ] as const;
  for (const [action, outcome, schema, summary] of reviewActions) {
    app.openapi(
      createRoute({
        method: "post",
        path: `/organizations/{orgId}/missions/{missionId}/reviews/{reviewId}/${action}`,
        tags,
        security,
        summary,
        request: { params: ReviewParams, body: body(schema) },
        responses: returns.ok(Review),
      }),
      async (c) => {
        const { orgId, missionId, reviewId } = c.req.valid("param");
        const { note } = c.req.valid("json") as { note?: string };
        const out = await decideReview(missions(), c.get("user").id, orgId, missionId, reviewId, { outcome, note });
        return c.json(after(out), 200);
      },
    );
  }

  workspace.get(
    "/missions/{missionId}/deliveries",
    {
      summary: "Its delivery cards (complete_mission, or the automatic one when every item is done), newest first",
      params: MissionParams,
      responses: returns.ok(z.array(Delivery)),
    },
    async (c, { orgId, missionId }, userId) => c.json(await listDeliveries(missions(), userId, orgId, missionId), 200),
  );

  const DeliveryParams = MissionParams.extend({ deliveryId: scalar.uuid });
  workspace.put(
    "/missions/{missionId}/deliveries/{deliveryId}/checks/{itemId}",
    {
      summary: '"O que conferir": check or uncheck one item for yourself (owner or deciders)',
      params: DeliveryParams.extend({ itemId: z.string().min(1).max(40) }),
      body: objectBody({ checked: scalar.boolean }),
      responses: returns.ok(Delivery),
    },
    async (c, { orgId, missionId, deliveryId, itemId }, userId) => {
      const out = await checkDeliveryItem(
        missions(),
        userId,
        orgId,
        missionId,
        deliveryId,
        itemId,
        c.req.valid("json").checked,
      );
      return c.json(out, 200);
    },
  );

  workspace.post(
    "/missions/{missionId}/deliveries/{deliveryId}/accept",
    {
      summary: '"Concluir missão" (owner or deciders): the mission closes as done, optionally its lessons in the wiki',
      params: DeliveryParams,
      body: objectBody({ saveToWiki: scalar.optionalBoolean }),
      responses: returns.ok(Mission),
    },
    async (c, { orgId, missionId, deliveryId }, userId) => {
      const out = await acceptDelivery(missions(), userId, orgId, missionId, deliveryId, c.req.valid("json"));
      return c.json(after(out), 200);
    },
  );

  workspace.post(
    "/missions/{missionId}/deliveries/{deliveryId}/changes",
    {
      summary: '"Pedir ajustes" (owner or deciders): the mission is active again and the note goes to its main session',
      params: DeliveryParams,
      body: objectBody({ note: z.string().min(1).max(4000) }),
      responses: returns.ok(Mission),
    },
    async (c, { orgId, missionId, deliveryId }, userId) => {
      const out = await requestDeliveryChanges(missions(), userId, orgId, missionId, deliveryId, c.req.valid("json"));
      return c.json(after(out), 200);
    },
  );

  const SuggestionParams = MissionParams.extend({ messageId: scalar.uuid });
  for (const [action, outcome] of [
    ["accept", "accepted"],
    ["decline", "declined"],
  ] as const) {
    app.openapi(
      createRoute({
        method: "post",
        path: `/organizations/{orgId}/missions/{missionId}/suggestions/{messageId}/${action}`,
        tags,
        security,
        summary:
          action === "accept"
            ? "Accept a suggestion (owner or deciders): forwarded to the main session"
            : "Decline a suggestion",
        request: { params: SuggestionParams, body: Empty },
        responses: returns.object({ messageId: scalar.uuid, status: z.enum(["accepted", "declined"]) }),
      }),
      async (c) => {
        const { orgId, missionId, messageId } = c.req.valid("param");
        const out = await decideSuggestion(missions(), c.get("user").id, orgId, missionId, messageId, outcome);
        return c.json(after(out), 200);
      },
    );
  }

  // ── Reading: files, summary, plan ───────────────────────────────────────────

  workspace.get(
    "/missions/{missionId}/files",
    {
      summary: "The `.dougbot/` files (latest content) and the edits found on the machine",
      params: MissionParams,
      responses: returns.object({
        files: z.array(
          z.object({
            name: scalar.text,
            content: scalar.nullableText,
            source: scalar.nullableText,
            writtenAt: scalar.nullableText,
            updatedAt: scalar.nullableText,
          }),
        ),
        editedOnMachine: z.array(z.record(scalar.text, z.unknown())),
      }),
    },
    async (c, { orgId, missionId }, userId) => c.json(await getMissionFiles(missions(), userId, orgId, missionId), 200),
  );

  workspace.get(
    "/missions/{missionId}/summary",
    {
      summary: "`/summary`: where it stands, from the database (no model)",
      params: MissionParams,
      responses: returns.object({
        missionId: scalar.uuid,
        text: scalar.text,
        plan: z.object({ done: scalar.number, total: scalar.number, doing: scalar.number, waiting: scalar.number }),
        running: scalar.number,
        pendingDecisions: scalar.number,
        provisionalDecisions: scalar.number,
        pendingReviews: scalar.number,
      }),
    },
    async (c, { orgId, missionId }, userId) => c.json(await missionSummary(missions(), userId, orgId, missionId), 200),
  );

  const PlanVersion = z.object({
    version: scalar.number,
    items: z.array(PlanItem),
    source: scalar.text,
    taskId: scalar.nullableText,
    createdAt: scalar.text,
  });
  workspace.get(
    "/missions/{missionId}/plan",
    {
      summary: "`/plan`: the latest version and the history",
      params: MissionParams,
      responses: returns.object({
        missionId: scalar.uuid,
        current: PlanVersion.nullable(),
        history: z.array(PlanVersion),
      }),
    },
    async (c, { orgId, missionId }, userId) => c.json(await getMissionPlan(missions(), userId, orgId, missionId), 200),
  );

  return app;
}
