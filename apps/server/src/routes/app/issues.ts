import {
  askAgentToImplement,
  CLEAR_STALLED_MAX,
  canViewCost,
  clearStalled,
  commentIssue,
  consultationsForIssue,
  createIssue,
  createIssueColumn,
  createIssueProject,
  deleteIssue,
  deleteIssueColumn,
  deleteIssueProject,
  getIssueDetail,
  type IssueDeps,
  issueFromMessage,
  listIssueActivity,
  listIssueColumns,
  listIssueProjects,
  listIssues,
  moveInQueue,
  openTaskConversation,
  PROJECT_NAME_MAX,
  ROLE_COLORS,
  setCriterion,
  setIssueAudience,
  TEAM_AGENDA_DAYS_MAX,
  teamAgenda,
  updateIssue,
  updateIssueColumn,
  updateIssueProject,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { Consultation, serializeConsultation } from "./chat";
import {
  type AppDeps,
  body,
  described,
  errors,
  json,
  OrgParams,
  objectBody,
  organizationRoutes,
  returns,
  scalar,
} from "./context";
import { AudienceChoice, WorkView } from "./schemas";

const tags = ["Issues"];
const Actor = z.object({ type: z.enum(["person", "agent"]), id: scalar.text });
/** Who has a task (ADR 0188): the whole list, in order. */
const Assignees = z.array(Actor).max(20);
const Status = z.enum(["todo", "in_progress", "in_review", "done", "canceled"]);
const Priority = z.enum(["low", "normal", "high"]);
const GithubUrl = z
  .string()
  .max(500)
  .nullable()
  .openapi({ description: "The GitHub issue or pull request this task is about (`null` removes it)." });
const DueDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .nullable();

const ProjectColor = z.enum(ROLE_COLORS);
const ProjectRef = z
  .object({
    id: scalar.uuid,
    name: scalar.text,
    color: described.text("One of the roles' colors."),
    archived: described.boolean("Offered to no new task. Its tasks keep it."),
  })
  .openapi("IssueProjectRef");
const Project = ProjectRef.extend({
  open: described.integer("Open tasks in it that you see."),
}).openapi("IssueProject");
const ProjectId = described.nullableUuid(
  "The task's one project (`null`: none). An archived project takes no new task.",
);
const ProjectParams = OrgParams.extend({ projectId: scalar.uuid });

const AgendaTask = z
  .object({
    id: scalar.uuid,
    number: scalar.integer,
    title: scalar.text,
    status: z.enum(["todo", "in_progress", "in_review"]),
    priority: Priority,
    dueDate: described.nullableText(
      "`YYYY-MM-DD`; before `from` when it is late; null for one under way with no date.",
    ),
    assignee: Actor,
    project: z.object({ name: scalar.text, color: scalar.text }).nullable(),
    blocked: scalar.boolean,
  })
  .openapi("TeamAgendaTask");
const TeamAgenda = z
  .object({
    from: scalar.text,
    to: scalar.text,
    tasks: z.array(AgendaTask),
    inReview: z
      .array(AgendaTask)
      .optional()
      .openapi({ description: "Tasks already made and waiting in review, client approval, or scheduling." }),
  })
  .openapi("TeamAgenda");

const ConversationRef = z.object({
  channelId: described.uuid("The conversation's own channel (kind `task`): the chat's routes."),
  rootId: described.uuid("The thread's root: replies go to it (`threadId`)."),
});
const Conversation = ConversationRef.extend({
  count: described.integer("Messages in it."),
  lastAt: scalar.nullableText,
  participants: z.array(Actor).openapi({ description: "The first ones to write, oldest first (at most 5)." }),
  working: described.boolean("An agent's turn is live in it."),
});

const Issue = z
  .object({
    id: scalar.uuid,
    number: scalar.number,
    title: scalar.text,
    description: scalar.text,
    status: Status,
    columnId: described.nullableUuid("Its board column, always one of its stage."),
    boardRank: described.number("Order inside the column, lowest first."),
    priority: Priority,
    project: ProjectRef.nullable(),
    assignees: z.array(Actor).openapi({
      description:
        "Who has it, in order: people and agents; empty: nobody. The first agent answers what names nobody in its conversation.",
    }),
    labels: z.array(scalar.text),
    dueDate: scalar.nullableText,
    criteria: z.array(
      z.object({ id: scalar.text, text: scalar.text, done: scalar.boolean, doneBy: Actor.nullable().optional() }),
    ),
    createdBy: Actor,
    source: z.record(scalar.text, z.unknown()),
    channelId: scalar.nullableUuid,
    audience: z
      .object({
        mode: z.enum(["everyone", "people"]),
        userIds: z.array(scalar.text),
        channelId: described.nullableUuid(
          "Those people are whoever is in this conversation now, a DM or a private channel.",
        ),
      })
      .openapi({ description: "Who sees it besides administrators (ADR 0151)." }),
    parentIssueId: described.nullableUuid("The issue this one is a sub-issue of."),
    pullRequests: z.array(z.object({ number: scalar.number, url: scalar.text, openedBy: Actor.nullable() })),
    githubUrl: scalar.nullableText,
    artifacts: z.array(z.object({ id: scalar.uuid, title: scalar.text, createdBy: Actor })),
    work: z
      .object({
        agentId: scalar.uuid,
        runId: scalar.nullableUuid,
        state: z.enum(["running", "waiting_approval", "waiting_input", "stalled"]),
        since: scalar.text,
        steps: z.array(
          z.object({
            tool: scalar.text,
            detail: scalar.optionalText,
            at: scalar.text,
            outcome: z
              .enum(["refused", "waiting"])
              .optional()
              .openapi({ description: "A computer command's check: refused, or still waiting on a person." }),
          }),
        ),
        reason: z.enum(["failed", "canceled", "budget"]).optional(),
        cleared: z
          .literal(true)
          .optional()
          .openapi({ description: "Stalled, and a person cleared it from the stalled tasks." }),
      })
      .nullable()
      .openapi({
        description:
          "The assigned agent's work, from its runs: live (running, waiting) or stalled (in progress, no run alive).",
      }),
    blocked: z.object({ reason: scalar.text, since: scalar.text, text: scalar.optionalText }).nullable().openapi({
      description: "Background work stopped on something (ADR 0121): a badge, the card stays in its stage.",
    }),
    backgroundWork: WorkView.nullable().openapi({
      description: "The agent's background work this card tracks: its plan, last update and line (ADR 0121).",
    }),
    conversation: Conversation.nullable().openapi({
      description: "Its conversation (ADR 0145), once opened or written: a thread the chat's routes read and post to.",
    }),
    createdAt: scalar.text,
    updatedAt: scalar.text,
  })
  .openapi("Issue");

const IssueDetail = Issue.extend({
  subIssues: z.array(
    z.object({ id: scalar.uuid, number: scalar.number, title: scalar.text, status: Status, assignees: z.array(Actor) }),
  ),
}).openapi("IssueDetail");

const Activity = z
  .object({
    id: scalar.uuid,
    kind: z.enum(["comment", "event"]),
    author: Actor,
    text: scalar.text,
    event: scalar.optionalText,
    textCode: scalar.optionalText,
    textParams: z.record(scalar.text, scalar.text).optional(),
    assignee: Actor.optional().openapi({
      description: "An `assigned` event: who was put on the task, or taken off it (`textCode` `unassigned`).",
    }),
    auto: described.optionalBoolean("The system moved it on its own (runs and PRs)."),
    attachments: z.array(z.object({ id: scalar.uuid, title: scalar.text })).optional(),
    createdAt: scalar.text,
  })
  .openapi("IssueActivity");

const IssueParams = OrgParams.extend({ issueId: scalar.uuid });

const Column = z
  .object({
    id: scalar.uuid,
    stage: Status,
    name: described.nullableText("Null: the stage's own name, in the reader's language."),
    position: scalar.number,
  })
  .openapi("IssueColumn");
const Columns = z.object({
  columns: z.array(Column).openapi({ description: "Board order: by stage, then position." }),
});
const ColumnParams = OrgParams.extend({ columnId: scalar.uuid });

/** Native issues: numbers per org, acceptance criteria, activity, "ask an agent to implement". */
export function issueRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);
  const issues: IssueDeps = { db, pubsub: adapters.pubsub };
  const person = (userId: string) => ({ type: "person" as const, userId });

  workspace.get(
    "/issues",
    {
      summary: "Issues you can see, open ones first",
      query: z.object({
        q: z.string().max(200).optional(),
        status: Status.optional(),
        parentIssueId: scalar.optionalUuid,
        projectId: z
          .union([scalar.uuid, z.literal("none")])
          .optional()
          .openapi({ description: "Only that project's tasks. `none`: the ones with no project." }),
      }),
      responses: returns.object({ issues: z.array(Issue) }),
    },
    async (c, { orgId }, userId) => {
      const query = c.req.valid("query");
      const list = await listIssues(db, person(userId), orgId, {
        q: query.q,
        status: query.status,
        parentIssueId: query.parentIssueId,
        projectId: query.projectId,
      });
      return c.json({ issues: list }, 200);
    },
  );

  workspace.get(
    "/team-agenda",
    {
      summary: "What each person and agent has to do in the next days, and what is late (owners and admins)",
      query: z.object({
        from: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .openapi({ description: "The asker's today (their own calendar day)." }),
        days: z.coerce.number().int().min(1).max(TEAM_AGENDA_DAYS_MAX).optional(),
      }),
      responses: returns.ok(TeamAgenda),
    },
    async (c, { orgId }, userId) => {
      const query = c.req.valid("query");
      return c.json(await teamAgenda(db, userId, orgId, query), 200);
    },
  );

  workspace.put(
    "/queues/{assigneeType}/{assigneeId}",
    {
      summary: "Move a task in its assignee's queue (owners and admins)",
      description:
        "Each person's and agent's open tasks are a queue, in the order they are to be done (ADR doug-0022). The task goes right after `afterId`, or to the top with `null`. Answers the queue's task ids in their new order.",
      params: OrgParams.extend({ assigneeType: z.enum(["person", "agent"]), assigneeId: z.string().min(1) }),
      body: objectBody({
        taskId: scalar.uuid,
        afterId: described.nullableUuid("The task it goes right after; null: the top."),
      }),
      responses: returns.ok(z.object({ order: z.array(scalar.uuid) }).openapi("TaskQueue")),
    },
    async (c, { orgId, assigneeType, assigneeId }, userId) => {
      const move = c.req.valid("json");
      const order = await moveInQueue(issues, userId, orgId, { type: assigneeType, id: assigneeId }, move);
      return c.json({ order }, 200);
    },
  );

  workspace.get(
    "/issues/by-number/{number}",
    {
      summary: "An issue by its number (#131)",
      params: OrgParams.extend({ number: z.coerce.number().int().min(1) }),
      responses: returns.ok(IssueDetail),
    },
    async (c, { orgId, number }, userId) => c.json(await getIssueDetail(db, person(userId), orgId, { number }), 200),
  );

  workspace.get(
    "/issues/{issueId}",
    {
      summary: "An issue, with its sub-issues",
      params: IssueParams,
      responses: returns.ok(IssueDetail),
    },
    async (c, { orgId, issueId }, userId) =>
      c.json(await getIssueDetail(db, person(userId), orgId, { id: issueId }), 200),
  );

  workspace.post(
    "/issues",
    {
      summary: "Create an issue",
      body: objectBody({
        title: z.string().min(1).max(300),
        description: z.string().max(50_000).optional(),
        criteria: z.array(z.string().max(500)).max(50).optional(),
        assignees: Assignees.optional(),
        priority: Priority.optional(),
        dueDate: DueDate.optional(),
        labels: z.array(z.string().max(40)).max(20).optional(),
        projectId: ProjectId.optional(),
        githubUrl: GithubUrl.optional(),
        parentIssueId: z.uuid().nullable().optional(),
        attachmentIds: z
          .array(scalar.uuid)
          .max(10)
          .optional()
          .openapi({ description: "Drive files uploaded from the new-issue box (linked to the issue)." }),
        audience: AudienceChoice.optional().openapi({
          description: "Who sees it. A sub-issue follows its parent. Left out: the whole workspace.",
        }),
      }),
      responses: returns.created(Issue),
    },
    async (c, { orgId }, userId) => {
      const created = await createIssue(issues, person(userId), orgId, c.req.valid("json"));
      return c.json(created, 201);
    },
  );

  workspace.patch(
    "/issues/{issueId}",
    {
      summary: "Change an issue (each change goes to its activity)",
      params: IssueParams,
      body: objectBody({
        title: z.string().min(1).max(300).optional(),
        description: z.string().max(50_000).optional(),
        status: Status.optional(),
        columnId: described.optionalUuid("Move to a board column; the issue takes that column's stage."),
        boardRank: described.optionalNumber("Its order inside the column (lowest first)."),
        boardBeforeId: z.uuid().nullable().optional().openapi({
          description: "Insert before this visible task in columnId or append for null.",
        }),
        priority: Priority.optional(),
        assignees: Assignees.optional().openapi({
          description: "The whole new list, in order: whoever is left out leaves the task.",
        }),
        dueDate: DueDate.optional(),
        labels: z.array(z.string().max(40)).max(20).optional(),
        projectId: ProjectId.optional(),
        githubUrl: GithubUrl.optional(),
        criteria: z
          .array(z.object({ id: scalar.optionalText, text: z.string().max(500) }))
          .max(50)
          .optional()
          .openapi({
            description:
              "The whole list of acceptance criteria, in order: an `id` keeps that criterion (and its check), one without is new, one left out is removed.",
          }),
        removeFiles: z.array(z.string().max(64)).max(50).optional().openapi({
          description:
            "Files to take off the task's attachments: they stay in the Drive, and the activity says who took them off.",
        }),
      }),
      responses: returns.ok(Issue),
    },
    async (c, { orgId, issueId }, userId) =>
      c.json(await updateIssue(issues, person(userId), orgId, issueId, c.req.valid("json")), 200),
  );

  workspace.post(
    "/issues/clear-stalled",
    {
      summary: "Clear stalled tasks from the list above the board (Limpar), or bring them back",
      description:
        "For the whole workspace. The tasks stay in their column, with whoever has them; one that stops again shows again. Tasks the person can't see are skipped. Answers the ones changed.",
      body: objectBody({ issueIds: z.array(scalar.uuid).min(1).max(CLEAR_STALLED_MAX), cleared: scalar.boolean }),
      responses: returns.object({ issues: z.array(Issue) }),
    },
    async (c, { orgId }, userId) => {
      const { issueIds, cleared } = c.req.valid("json");
      return c.json({ issues: await clearStalled(issues, userId, orgId, issueIds, cleared) }, 200);
    },
  );

  workspace.delete(
    "/issues/{issueId}",
    {
      summary: "Delete a task for good (who created it, an administrator; on an agent's task, whoever may assign work)",
      description:
        "Its steps and its conversation go with it, and what an agent is doing on it stops. The audit log keeps who deleted it and its title; its number isn't given again.",
      params: IssueParams,
      responses: returns.done,
    },
    async (c, { orgId, issueId }, userId) => {
      await deleteIssue(
        { db, pubsub: adapters.pubsub, hub: deps.extras?.sandbox?.machines?.hub ?? null, mail: adapters.mail },
        userId,
        orgId,
        issueId,
      );
      return c.body(null, 204);
    },
  );

  workspace.get(
    "/issue-columns",
    {
      summary: "The board's columns, each in a fixed stage",
      responses: returns.ok(Columns),
    },
    async (c, { orgId }, userId) => c.json({ columns: await listIssueColumns(db, userId, orgId) }, 200),
  );

  workspace.post(
    "/issue-columns",
    {
      summary: "Add a column to a stage (after `afterId` when it is in the same stage, else at the stage's end)",
      body: objectBody({ name: z.string().min(1).max(40), stage: Status, afterId: z.uuid().nullable().optional() }),
      responses: returns.created(Columns),
    },
    async (c, { orgId }, userId) =>
      c.json({ columns: await createIssueColumn(issues, userId, orgId, c.req.valid("json")) }, 201),
  );

  workspace.patch(
    "/issue-columns/{columnId}",
    {
      summary: "Rename a column, or move it inside its stage (`index`)",
      params: ColumnParams,
      body: objectBody({ name: z.string().min(1).max(40).optional(), index: z.number().int().min(0).optional() }),
      responses: returns.ok(Columns),
    },
    async (c, { orgId, columnId }, userId) => {
      const columns = await updateIssueColumn(issues, userId, orgId, columnId, c.req.valid("json"));
      return c.json({ columns }, 200);
    },
  );

  workspace.delete(
    "/issue-columns/{columnId}",
    {
      summary: "Delete a column; its issues go to `moveTo` (a stage keeps at least one column)",
      params: ColumnParams,
      query: z.object({ moveTo: scalar.uuid }),
      responses: returns.ok(Columns),
    },
    async (c, { orgId, columnId }, userId) => {
      const { moveTo } = c.req.valid("query");
      return c.json({ columns: await deleteIssueColumn(issues, userId, orgId, columnId, moveTo) }, 200);
    },
  );

  workspace.get(
    "/issue-projects",
    {
      summary: "The tasks' projects by name, archived ones last, with your open tasks in each",
      responses: returns.object({
        projects: z.array(Project),
        unfiled: described.integer("Open tasks you see that have no project."),
      }),
    },
    async (c, { orgId }, userId) => c.json(await listIssueProjects(db, userId, orgId), 200),
  );

  workspace.post(
    "/issue-projects",
    {
      summary: "Create a project (whoever may create tasks)",
      description: "`issue_project.name_taken`: another project has that name, whatever its capitals.",
      body: objectBody({ name: z.string().min(1).max(PROJECT_NAME_MAX), color: ProjectColor.optional() }),
      responses: returns.created(Project),
    },
    async (c, { orgId }, userId) => c.json(await createIssueProject(issues, userId, orgId, c.req.valid("json")), 201),
  );

  workspace.patch(
    "/issue-projects/{projectId}",
    {
      summary: "Rename, recolour, archive or bring back a project",
      params: ProjectParams,
      body: objectBody({
        name: z.string().min(1).max(PROJECT_NAME_MAX).optional(),
        color: ProjectColor.optional(),
        archived: scalar.optionalBoolean,
      }),
      responses: returns.ok(ProjectRef),
    },
    async (c, { orgId, projectId }, userId) => {
      const project = await updateIssueProject(issues, userId, orgId, projectId, c.req.valid("json"));
      return c.json(project, 200);
    },
  );

  workspace.delete(
    "/issue-projects/{projectId}",
    {
      summary: "Delete a project. Its tasks stay, with no project",
      params: ProjectParams,
      responses: returns.done,
    },
    async (c, { orgId, projectId }, userId) => {
      await deleteIssueProject(issues, userId, orgId, projectId);
      return c.body(null, 204);
    },
  );

  workspace.put(
    "/issues/{issueId}/criteria/{criterionId}",
    {
      summary: "Check or uncheck an acceptance criterion",
      params: IssueParams.extend({ criterionId: scalar.text }),
      body: objectBody({ done: scalar.boolean }),
      responses: returns.ok(Issue),
    },
    async (c, { orgId, issueId, criterionId }, userId) => {
      const issue = await setCriterion(issues, person(userId), orgId, issueId, criterionId, c.req.valid("json").done);
      return c.json(issue, 200);
    },
  );

  workspace.post(
    "/issues/{issueId}/share",
    {
      summary: "Show a card to the whole workspace (Mostrar para todos)",
      description: "`PUT …/audience` with `everyone`, for apps from before it.",
      params: IssueParams,
      responses: returns.ok(Issue),
    },
    async (c, { orgId, issueId }, userId) => {
      const everyone = { mode: "everyone" as const };
      return c.json(await setIssueAudience(issues, person(userId), orgId, issueId, everyone), 200);
    },
  );

  workspace.put(
    "/issues/{issueId}/audience",
    {
      summary: "Change who sees a task",
      description:
        "Anyone who sees the task. Limited, its sub-issues go with it; to everyone, they stay as they are. Whoever changes it stays in the list unless they're an administrator, and so does a person assigned to it. `issue.audience_empty`: nobody chosen.",
      params: IssueParams,
      body: body(AudienceChoice),
      responses: returns.ok(Issue),
    },
    async (c, { orgId, issueId }, userId) => {
      const audience = c.req.valid("json");
      return c.json(await setIssueAudience(issues, person(userId), orgId, issueId, audience), 200);
    },
  );

  workspace.get(
    "/issues/{issueId}/activity",
    {
      summary: "Comments and events, oldest first",
      params: IssueParams,
      responses: returns.object({ activity: z.array(Activity) }),
    },
    async (c, { orgId, issueId }, userId) =>
      c.json({ activity: await listIssueActivity(db, person(userId), orgId, issueId) }, 200),
  );

  workspace.get(
    "/issues/{issueId}/consultations",
    {
      summary: "Agent-to-agent handoffs executed for this task, including nested delegations, timing and token usage",
      params: IssueParams,
      responses: returns.object({ consultations: z.array(Consultation) }),
    },
    async (c, { orgId, issueId }, userId) => {
      await getIssueDetail(db, person(userId), orgId, { id: issueId });
      const seesCost = await canViewCost(db, userId, orgId);
      const list = await consultationsForIssue(db, orgId, issueId, { canViewCost: seesCost });
      return c.json({ consultations: list.map(serializeConsultation) }, 200);
    },
  );

  workspace.post(
    "/issues/{issueId}/conversation",
    {
      summary: "Open the task's conversation (made on first use): its channel and thread root, for the chat's routes",
      params: IssueParams,
      responses: returns.ok(ConversationRef),
    },
    async (c, { orgId, issueId }, userId) =>
      c.json(await openTaskConversation(db, person(userId), orgId, issueId), 200),
  );

  workspace.post(
    "/issues/{issueId}/comments",
    {
      summary: "Comment on an issue: a reply in its conversation, as the chat's send",
      params: IssueParams,
      body: objectBody({
        text: z.string().max(20_000),
        attachmentIds: z
          .array(scalar.uuid)
          .max(10)
          .optional()
          .openapi({ description: "Drive files uploaded from the comment box (also linked to the issue)." }),
        final: described.optionalBoolean(
          "True when the attached files are the final deliverable (moves creation work to review).",
        ),
      }),
      responses: returns.created(Activity),
    },
    async (c, { orgId, issueId }, userId) => {
      const { text, attachmentIds, final } = c.req.valid("json");
      const comment = await commentIssue(issues, person(userId), orgId, issueId, text, {
        attachmentIds,
        final,
      });
      return c.json(comment, 201);
    },
  );

  workspace.post(
    "/issues/{issueId}/ask-agent",
    {
      summary:
        '"Ask Ada to implement": puts the agent first among the assignees and starts its work in the task\'s conversation',
      params: IssueParams,
      body: objectBody({ agentId: scalar.uuid }),
      responses: returns.ok(Issue),
    },
    async (c, { orgId, issueId }, userId) => {
      const issue = await askAgentToImplement(issues, userId, orgId, issueId, c.req.valid("json").agentId);
      deps.wakeWorkers?.();
      return c.json(issue, 200);
    },
  );

  workspace.post(
    "/messages/{messageId}/issue",
    {
      summary: '"Criar tarefa": a message becomes a task that holds its thread',
      description:
        "The task's conversation is the thread the message replies in, else the one it starts (ADR doug-0018). A thread that already is a task's gives that task back: `created` false, 200.",
      params: OrgParams.extend({ messageId: scalar.uuid }),
      body: objectBody({ title: z.string().max(300).optional() }),
      responses: {
        201: json(Issue.extend({ created: z.literal(true) }), "Created"),
        200: json(Issue.extend({ created: z.literal(false) }), "The task that already holds this thread"),
        ...errors,
      },
    },
    async (c, { orgId, messageId }, userId) => {
      const task = await issueFromMessage(issues, userId, orgId, messageId, c.req.valid("json"));
      return task.created
        ? c.json({ ...task, created: true as const }, 201)
        : c.json({ ...task, created: false as const }, 200);
    },
  );

  return app;
}
