import { SCREEN_KINDS } from "@dougbot/adapters";
import {
  askAdmins,
  listNotifications,
  markAllNotificationsDone,
  markAllNotificationsRead,
  markNotificationDone,
  markNotificationRead,
  NOTICE_CATEGORIES,
  NOTIFICATION_FILTERS,
  NOTIFICATION_KINDS,
  noticePrefsView,
  notificationCounts,
  replyRoutineAlert,
  setNoticePref,
  snoozeNotification,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { ApprovalOrigin } from "./approvals";
import { type AppDeps, body, described, OrgParams, objectBody, organizationRoutes, returns, scalar } from "./context";

const tags = ["Notifications"];

const Actor = z.object({ type: z.enum(["user", "agent"]), id: scalar.text });

/** Where a notification is from and what it opens. */
export const NotificationSource = z.object({
  channelId: scalar.optionalText,
  threadId: scalar.optionalText,
  messageId: scalar.optionalText,
  dmId: scalar.optionalText,
  issueId: scalar.optionalText,
  issueNumber: scalar.optionalInteger,
  boardId: scalar.optionalText,
  cardId: scalar.optionalText,
  topicId: scalar.optionalText,
  approvalId: scalar.optionalText,
  questionId: scalar.optionalText,
  missionId: scalar.optionalText,
  routineId: scalar.optionalText,
  runId: scalar.optionalText,
  machineId: scalar.optionalText,
  handoffId: scalar.optionalText,
  proposalId: described.optionalText("`change_request`: the proposal to decide (`POST …/proposals/{id}/accept`)."),
  action: described.optionalText(
    "`change_request` of a right hand's card (`messageId`, `GET …/action-cards/{messageId}`): its action.",
  ),
  screen: z.enum(SCREEN_KINDS).optional(),
  agentId: described.optionalText("`org_standing` to `agent_hold`: the agent held (its name in `label`)."),
  userId: described.optionalText("`agent_unreached`: the routine's creator, whom the agent's owner may let in."),
  dashboardId: described.optionalText("`widget_alert`, `widget_failed`, `dashboard_proposal`: the board (ADR 0135)."),
  widgetId: described.optionalText("`widget_alert`, `widget_failed`: the widget."),
  artifactId: described.optionalText(
    "A message in a live file's conversation (ADR 0199): the file, opened with it at `messageId`.",
  ),
  accountId: described.optionalText("`plan_lent`: the plan's account (`POST …/ai-accounts/{id}/take-back`)."),
  companyRequestId: described.optionalText("`company_request`: the company's request on the installation's page."),
  url: described.optionalText("`routine_alert`: validated external https URL."),
  refLabel: described.optionalText("`routine_alert`: label of the referenced destination."),
  label: scalar.optionalText,
});

const Notification = z
  .object({
    id: scalar.uuid,
    kind: z.enum(NOTIFICATION_KINDS),
    waiting: scalar.boolean,
    actors: z.array(Actor),
    count: scalar.integer,
    source: NotificationSource,
    latest: z.object({
      text: scalar.optionalText,
      title: scalar.optionalText,
      dueAt: described.optionalText(
        "`routine_alert`: when what the routine found must be dealt with, when it has a deadline.",
      ),
      card: z
        .record(scalar.text, z.unknown())
        .optional()
        .openapi({ description: "`routine_alert`: structured ready-to-decide visual card payload." }),
      reply: z
        .object({
          text: scalar.text,
          at: scalar.text,
          messageId: scalar.text,
          channelId: scalar.text,
        })
        .optional()
        .openapi({ description: "`routine_alert`: the person's latest reply sent to the agent's DM." }),
      executorAgentId: described.optionalText("`routine_alert`: optional specialist agent executing the decision."),
      emojis: z.array(scalar.text).optional(),
      quote: scalar.optionalText,
      statusFrom: scalar.optionalText,
      statusTo: scalar.optionalText,
      billingHold: described.optionalText(
        "`org_standing`: the billing hold put on (`payment`, `unpaid`, `ended`), said in the person's words.",
      ),
      steps: z.object({ done: scalar.integer, total: scalar.integer, failedAt: scalar.optionalInteger }).optional(),
      suggestions: z.array(scalar.text).optional(),
      expiresAt: scalar.optionalText,
      round: scalar.optionalInteger,
      rounds: scalar.optionalInteger,
      reason: described.optionalText("`routine_paused`: why it paused; `routine_failed`: its run's code (both coded)."),
      detail: described.optionalText(
        "`widget_failed` with `missing_credential`: why its agent has no AI (`no_key`, `not_signed_in`, `plan_not_shared`…, coded).",
      ),
      origin: ApprovalOrigin.optional().openapi({
        description: "`approval`: asked while nobody watched, by a routine or by unattended work.",
      }),
      names: z
        .array(scalar.text)
        .optional()
        .openapi({ description: "`join_request`: the first two people who asked, in the order they asked." }),
      diskUse: described.optionalNumber("`computer_disk_full`: the share of the disk in use."),
      diskFreeGb: described.optionalNumber("`computer_disk_full`: the GB left on it."),
      credits: described.optionalNumber("`wallet_credits`: the credits the wallet had left."),
      failures: z
        .array(
          z.object({
            key: scalar.text,
            agentId: scalar.text,
            channelId: scalar.text,
            threadId: scalar.optionalText,
            messageId: scalar.text,
            label: scalar.optionalText,
          }),
        )
        .optional()
        .openapi({ description: "`run_failed`: every run the row stands for, failed for one cause close together." }),
      plan: described.optionalText(
        "`run_failed` on a computer brain: the plan's name its cause names; `plan_lent`, `plan_model_dropped`: the plan's.",
      ),
      nowModel: described.optionalText(
        "`plan_model_dropped`: the model the agent's turns run now (`title`: the one that left).",
      ),
      holdKind: described.optionalText(
        "`org_standing` to `agent_hold`: `network` or `operator`, never the hold's reason.",
      ),
      cloud: described.optionalBoolean(
        "`org_standing` on DougBot Cloud: the apps read `text` as the restriction, with how to contest it.",
      ),
      still: described.optionalNumber(
        "A reminder of what the person left unread in the waiting inbox: how many things still wait, this one included.",
      ),
      percent: scalar.optionalNumber,
      limitUsd: scalar.optionalNumber,
      limitTokens: described.optionalNumber("`usage_cap`: the token limit reached."),
    }),
    readAt: scalar.nullableText,
    doneAt: scalar.nullableText,
    snoozedUntil: scalar.nullableText,
    createdAt: scalar.text,
    updatedAt: scalar.text,
  })
  .openapi("Notification");

const Filter = z.enum(NOTIFICATION_FILTERS);
const Counts = z.object({
  all: scalar.integer,
  mentions: scalar.integer,
  waiting: scalar.integer,
  unread: scalar.integer,
  reactions: scalar.integer,
});
const NotificationParams = OrgParams.extend({ notificationId: scalar.uuid });

const NoticeCategory = z.enum(NOTICE_CATEGORIES).openapi({
  description:
    "`waiting` (approvals, questions, help in the browser, anything waiting on you), `replies` (an agent's answer to you), `mentions` (mentions and DMs), `threads`, `tasks`, `routines` (missions and routines that stopped or failed), `computers`, `reactions`.",
});
const NoticePrefs = z.object({
  categories: z.array(z.object({ id: NoticeCategory, on: scalar.boolean })),
  phones: described.integer("Your phones that get pushes (the phone app)."),
});

/**
 * The person's inbox: mentions, thread replies, DMs, agents' questions,
 * issues, approvals, missions, routines, reactions. Live
 * updates arrive on the WebSocket as user events (`notification.upserted`,
 * `notification.removed`, `notification.counts`).
 */
export function notificationRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);
  const nd = { db, pubsub: adapters.pubsub };

  workspace.get(
    "/notifications",
    {
      summary: "The inbox: waiting first, then newest; counts per filter (done and snoozed left out)",
      query: z.object({
        filter: Filter.optional(),
        cursor: z.string().max(400).optional(),
        limit: z.coerce.number().int().min(1).max(100).optional(),
      }),
      responses: returns.object({ items: z.array(Notification), counts: Counts, nextCursor: scalar.nullableText }),
    },
    async (c, { orgId }, userId) => {
      const q = c.req.valid("query");
      return c.json(await listNotifications(nd, userId, orgId, q), 200);
    },
  );

  workspace.get(
    "/notifications/count",
    {
      summary: "Unread and waiting (the sidebar badge)",
      responses: returns.object({ unread: scalar.integer, waiting: scalar.integer }),
    },
    async (c, { orgId }, userId) => c.json(await notificationCounts(nd, userId, orgId), 200),
  );

  workspace.post(
    "/notifications/read-all",
    {
      summary: "Mark everything (in a filter) read; returns the ids changed, for the undo",
      body: objectBody({ filter: Filter.optional() }),
      responses: returns.object({ ids: z.array(scalar.uuid) }),
    },
    async (c, { orgId }, userId) => {
      const { filter } = c.req.valid("json");
      return c.json(await markAllNotificationsRead(nd, userId, orgId, filter), 200);
    },
  );

  workspace.post(
    "/notifications/done-all",
    {
      summary: "Done for everything (in a filter) but what waits on you; returns the ids changed, for the undo",
      description:
        "Each leaves the inbox as with `POST …/{notificationId}/done` (undo it there with `done: false`). Approvals and questions waiting on you stay until answered; `waiting` and `done` change nothing.",
      body: objectBody({ filter: Filter.optional() }),
      responses: returns.object({ ids: z.array(scalar.uuid) }),
    },
    async (c, { orgId }, userId) => {
      const { filter } = c.req.valid("json");
      return c.json(await markAllNotificationsDone(nd, userId, orgId, filter), 200);
    },
  );

  workspace.post(
    "/notifications/{notificationId}/read",
    {
      summary: "Mark one read or unread",
      params: NotificationParams,
      body: objectBody({ read: scalar.boolean }),
      responses: returns.ok(Notification),
    },
    async (c, { orgId, notificationId }, userId) => {
      const { read } = c.req.valid("json");
      return c.json(await markNotificationRead(nd, userId, orgId, notificationId, read), 200);
    },
  );

  workspace.post(
    "/notifications/{notificationId}/done",
    {
      summary: "Done (out of the inbox), or undo it",
      params: NotificationParams,
      body: objectBody({ done: scalar.boolean }),
      responses: returns.ok(Notification),
    },
    async (c, { orgId, notificationId }, userId) => {
      const { done } = c.req.valid("json");
      return c.json(await markNotificationDone(nd, userId, orgId, notificationId, done), 200);
    },
  );

  workspace.post(
    "/notifications/{notificationId}/snooze",
    {
      summary: "Hide it until a time (it comes back on top); `until: null` undoes it",
      params: NotificationParams,
      body: objectBody({ until: z.iso.datetime({ offset: true }).nullable() }),
      responses: returns.ok(Notification),
    },
    async (c, { orgId, notificationId }, userId) => {
      const { until } = c.req.valid("json");
      return c.json(
        await snoozeNotification(nd, userId, orgId, notificationId, until === null ? null : new Date(until)),
        200,
      );
    },
  );

  workspace.post(
    "/notifications/{notificationId}/reply",
    {
      summary: "Reply to a routine alert in the agent's DM, preserving the alert open until resolved",
      params: NotificationParams,
      body: objectBody({ text: z.string().min(1).max(4000) }),
      responses: returns.object({
        notification: Notification,
        messageId: scalar.uuid,
        channelId: scalar.uuid,
      }),
    },
    async (c, { orgId, notificationId }, userId) => {
      const { text } = c.req.valid("json");
      return c.json(
        await replyRoutineAlert(
          { db, pubsub: deps.adapters.pubsub, judge: deps.extras?.context?.judge },
          userId,
          orgId,
          notificationId,
          { text },
        ),
        200,
      );
    },
  );

  workspace.get(
    "/notification-prefs",
    {
      summary: "What reaches my devices as a notification in this workspace",
      description:
        "Per category, on or off (ADR 0071 §8): pushes to the phone app and browsers, and the desktop app's banners. The inbox keeps everything either way.",
      responses: returns.ok(NoticePrefs),
    },
    async (c, { orgId }, userId) => c.json(await noticePrefsView(db, orgId, userId), 200),
  );

  workspace.put(
    "/notification-prefs",
    {
      summary: "Turn one category of notifications on or off for me in this workspace",
      body: objectBody({ category: NoticeCategory, on: scalar.boolean }),
      responses: returns.ok(NoticePrefs),
    },
    async (c, { orgId }, userId) => {
      const { category, on } = c.req.valid("json");
      return c.json(await setNoticePref(db, orgId, userId, category, on), 200);
    },
  );

  workspace.post(
    "/admin-asks",
    {
      summary: '"Pedir a um admin": an inbox row for whoever may do it, which does it or opens where it is done',
      description:
        "`channel_agent` (`channelId`, `agentId`): who manages channels, an Adicionar on the row, done once the agent is added. `create_agents`: who gives roles. `webhook` (`provider`): who sets up connectors. Refused: `admin_ask.self` (409) to someone who may do it.",
      body: body(
        z.discriminatedUnion("what", [
          z.object({ what: z.literal("channel_agent"), channelId: scalar.uuid, agentId: scalar.uuid }),
          z.object({ what: z.literal("create_agents") }),
          z.object({ what: z.literal("webhook"), provider: z.enum(["github", "sentry", "frameio"]) }),
        ]),
      ),
      responses: returns.object({ sent: scalar.integer }),
    },
    async (c, { orgId }, userId) => c.json(await askAdmins(nd, userId, orgId, c.req.valid("json")), 200),
  );

  return app;
}
