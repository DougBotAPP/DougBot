import {
  askWidgetChange,
  confirmWidget,
  createDashboard,
  createWidget,
  type DashboardDeps,
  decideDashboardProposal,
  deleteDashboard,
  estimateWidgetCost,
  getDashboard,
  getOrCreateHome,
  getWidget,
  listDashboards,
  listPinnableBlocks,
  pinMessageAsWidget,
  refreshWidgetNow,
  removeWidget,
  requireActiveMembership,
  saveDashboardLayout,
  setHomeDashboard,
  shareDashboard,
  testWidget,
  updateDashboard,
  updateWidget,
  widgetSuggestions,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { createRouteCache, orgEventType } from "../../http/route-cache";
import {
  type AppDeps,
  aiCheckOf,
  body,
  createAppRouter,
  errors,
  json,
  noContent,
  OrgParams,
  requireSession,
  sessionRoutes,
} from "./context";
import {
  ConfirmWidgetBody,
  CreateDashboardBody,
  CreateWidgetBody,
  Dashboard,
  DashboardLayoutBody,
  DashboardList,
  DashboardParams,
  DashboardProposalBody,
  HomeChoice,
  PinnableBlock,
  PinnableQuery,
  PinWidgetBody,
  ShareDashboardBody,
  UpdateDashboardBody,
  UpdateWidgetBody,
  Widget,
  WidgetAgentParams,
  WidgetChangeBody,
  WidgetCostEstimate,
  WidgetCostQuery,
  WidgetDetail,
  WidgetParams,
  WidgetRefreshBody,
  WidgetSuggestions,
} from "./dashboard-schemas";

const tags = ["Dashboards"];

/**
 * Dashboards and widgets (ADR 0135): boards of widgets agents keep up to date, who sees and edits them, "My Home",
 * an agent's request to show a board to more people, and what "+ Widget" needs (cost, suggestions, charts to pin).
 * Every check is the engine's (`packages/engine/src/dashboards/*`): a board the caller can't see is 404, one they see
 * but may not change is 403. Anything that queues a widget's run wakes the workers so it starts without waiting for
 * their poll.
 */
export function dashboardRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/organizations/*", requireSession(deps.auth));
  const boards: DashboardDeps = {
    db: deps.db,
    pubsub: deps.adapters.pubsub,
    context: deps.extras?.context,
    ai: aiCheckOf(deps),
  };
  const wake = () => deps.wakeWorkers?.();
  const dashboardCache = createRouteCache({
    ttlMs: 15_000,
    maxEntries: 512,
    maxBytes: 8 * 1024 * 1024,
    pubsub: deps.adapters.pubsub,
    onPubsub(topic, event, cache) {
      if (topic.startsWith("org:")) {
        const orgId = topic.slice(4);
        const type = orgEventType(event);
        if (type.startsWith("dashboard.") || type.startsWith("widget.") || type === "agents.changed") {
          cache.invalidateOrg(orgId);
        }
      } else if (topic.startsWith("user:")) {
        const [, orgId, userId] = topic.split(":");
        if (orgId && userId && (event.type.startsWith("dashboard.") || event.type.startsWith("widget."))) {
          cache.invalidateOrgUser(orgId, userId);
        }
      }
    },
  });

  // ── Boards ──────────────────────────────────────────────────────────────────

  endpoints.get(
    "/organizations/{orgId}/dashboards",
    {
      summary: "The boards I see (pinned first), and my home board once it exists",
      request: { params: OrgParams },
      responses: { 200: json(DashboardList), ...errors },
    },
    async (c) => {
      const userId = c.get("user").id;
      const { orgId } = c.req.valid("param");
      return dashboardCache.respond(c, `list:${orgId}:${userId}`, () => listDashboards(boards, userId, orgId), {
        orgId,
        userId,
        authorize: async () => {
          await requireActiveMembership(deps.db, userId, orgId);
        },
      });
    },
  );

  endpoints.post(
    "/organizations/{orgId}/dashboards",
    {
      summary: "New dashboard, empty (an agent builds one when asked in a chat)",
      description:
        "Showing it to others (`workspace`, `roles`) needs `post`. Whoever sees a board sees what its agents fetched with their own connections (ADR 0135 §12).",
      request: { params: OrgParams, body: body(CreateDashboardBody) },
      responses: { 201: json(Dashboard, "Created"), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      try {
        return c.json(await createDashboard(boards, c.get("user").id, orgId, c.req.valid("json")), 201);
      } finally {
        dashboardCache.invalidateOrg(orgId);
      }
    },
  );

  // Before `/dashboards/{dashboardId}`: `home` is not a board's id.
  endpoints.get(
    "/organizations/{orgId}/dashboards/home",
    {
      summary: "My home board (the widgets of Início), made the first time it is read",
      request: { params: OrgParams },
      responses: { 200: json(Dashboard), ...errors },
    },
    async (c) => {
      const userId = c.get("user").id;
      const { orgId } = c.req.valid("param");
      return dashboardCache.respond(c, `home:${orgId}:${userId}`, () => getOrCreateHome(boards, userId, orgId), {
        orgId,
        userId,
        authorize: async () => {
          await requireActiveMembership(deps.db, userId, orgId);
        },
      });
    },
  );

  endpoints.put(
    "/organizations/{orgId}/dashboards/home-choice",
    {
      summary: "Use a board on Início instead of my own home board (null: my own again), for me only",
      request: { params: OrgParams, body: body(HomeChoice) },
      responses: { 200: json(HomeChoice), ...errors },
    },
    async (c) => {
      const userId = c.get("user").id;
      const { orgId } = c.req.valid("param");
      try {
        return c.json(await setHomeDashboard(boards, userId, orgId, c.req.valid("json").homeDashboardId), 200);
      } finally {
        dashboardCache.invalidateOrgUser(orgId, userId);
      }
    },
  );

  endpoints.get(
    "/organizations/{orgId}/dashboards/{dashboardId}",
    {
      summary: "A board with its widgets",
      request: { params: DashboardParams },
      responses: { 200: json(Dashboard), ...errors },
    },
    async (c) => {
      const userId = c.get("user").id;
      const { orgId, dashboardId } = c.req.valid("param");
      return dashboardCache.respond(
        c,
        `board:${orgId}:${userId}:${dashboardId}`,
        () => getDashboard(boards, userId, orgId, dashboardId),
        {
          orgId,
          userId,
          authorize: async () => {
            await requireActiveMembership(deps.db, userId, orgId);
          },
        },
      );
    },
  );

  endpoints.patch(
    "/organizations/{orgId}/dashboards/{dashboardId}",
    {
      summary: "Rename it or change its description (its editors); pin it first (its owner and admins)",
      request: { params: DashboardParams, body: body(UpdateDashboardBody) },
      responses: { 200: json(Dashboard), ...errors },
    },
    async (c) => {
      const { orgId, dashboardId } = c.req.valid("param");
      try {
        return c.json(await updateDashboard(boards, c.get("user").id, orgId, dashboardId, c.req.valid("json")), 200);
      } finally {
        dashboardCache.invalidateOrg(orgId);
      }
    },
  );

  endpoints.delete(
    "/organizations/{orgId}/dashboards/{dashboardId}",
    {
      summary: "Delete a board and stop its widgets' routines (its owner and admins; never a home board)",
      request: { params: DashboardParams },
      responses: { 204: noContent[204], ...errors },
    },
    async (c) => {
      const { orgId, dashboardId } = c.req.valid("param");
      try {
        await deleteDashboard(boards, c.get("user").id, orgId, dashboardId);
        return c.body(null, 204);
      } finally {
        dashboardCache.invalidateOrg(orgId);
      }
    },
  );

  endpoints.put(
    "/organizations/{orgId}/dashboards/{dashboardId}/share",
    {
      summary: "Who sees it and who edits it (its owner and admins)",
      description:
        "Showing it to more people needs `post`; `roles` names 1 to 100 of the workspace's roles. Clears an agent's pending request.",
      request: { params: DashboardParams, body: body(ShareDashboardBody) },
      responses: { 200: json(Dashboard), ...errors },
    },
    async (c) => {
      const { orgId, dashboardId } = c.req.valid("param");
      try {
        return c.json(await shareDashboard(boards, c.get("user").id, orgId, dashboardId, c.req.valid("json")), 200);
      } finally {
        dashboardCache.invalidateOrg(orgId);
      }
    },
  );

  endpoints.put(
    "/organizations/{orgId}/dashboards/{dashboardId}/layout",
    {
      summary: "Organize: the widgets' order and sizes (and a home board's fixed tiles)",
      request: { params: DashboardParams, body: body(DashboardLayoutBody) },
      responses: { 200: json(Dashboard), ...errors },
    },
    async (c) => {
      const { orgId, dashboardId } = c.req.valid("param");
      try {
        return c.json(
          await saveDashboardLayout(boards, c.get("user").id, orgId, dashboardId, c.req.valid("json")),
          200,
        );
      } finally {
        dashboardCache.invalidateOrg(orgId);
      }
    },
  );

  endpoints.post(
    "/organizations/{orgId}/dashboards/{dashboardId}/proposal",
    {
      summary: "An agent's request to show the board to more people: Publish or Keep only for me",
      description: "Only the person it asks decides (ADR 0135 §11); publishing needs `post`.",
      request: { params: DashboardParams, body: body(DashboardProposalBody) },
      responses: { 200: json(Dashboard), ...errors },
    },
    async (c) => {
      const { orgId, dashboardId } = c.req.valid("param");
      const { decision } = c.req.valid("json");
      try {
        return c.json(await decideDashboardProposal(boards, c.get("user").id, orgId, dashboardId, decision), 200);
      } finally {
        dashboardCache.invalidateOrg(orgId);
      }
    },
  );

  // ── Widgets ─────────────────────────────────────────────────────────────────

  endpoints.post(
    "/organizations/{orgId}/dashboards/{dashboardId}/widgets",
    {
      summary: "+ Widget: an agent I can talk to builds it and keeps it up to date",
      description:
        "It starts `building`; at most 24 widgets a board and 60 updating on a schedule a workspace (`widget.scheduled_cap`, `params.max`). An agent with no AI to build it starts no run: it comes back `failed` with `missing_credential` and builds once one is connected (Update now).",
      request: { params: DashboardParams, body: body(CreateWidgetBody) },
      responses: { 201: json(Widget, "Created"), ...errors },
    },
    async (c) => {
      const { orgId, dashboardId } = c.req.valid("param");
      try {
        const widget = await createWidget(boards, c.get("user").id, orgId, dashboardId, c.req.valid("json"));
        wake();
        return c.json(widget, 201);
      } finally {
        dashboardCache.invalidateOrg(orgId);
      }
    },
  );

  endpoints.post(
    "/organizations/{orgId}/dashboards/{dashboardId}/widgets/test",
    {
      summary: "Test: a draft of the widget, built at once with real data by its agent, seen only by me",
      description:
        "The same checks as + Widget (I edit the board, I may talk to the agent). The draft (`draft: true`) is on no board and under no cap; it starts `building` (`failed` with `missing_credential` while its agent has no AI, as on + Widget) and its events go to me alone. I keep at most 5 drafts (the oldest go); unconfirmed ones go after a day. Confirm it with `POST …/widgets/{widgetId}/confirm` once it is `ok`; `DELETE …/widgets/{widgetId}` drops it and stops its run (ADR 0135 §16).",
      request: { params: DashboardParams, body: body(CreateWidgetBody) },
      responses: { 202: json(Widget, "Accepted: its test build started"), ...errors },
    },
    async (c) => {
      const userId = c.get("user").id;
      const { orgId, dashboardId } = c.req.valid("param");
      try {
        const widget = await testWidget(boards, userId, orgId, dashboardId, c.req.valid("json"));
        wake();
        return c.json(widget, 202);
      } finally {
        dashboardCache.invalidateOrgUser(orgId, userId);
      }
    },
  );

  endpoints.post(
    "/organizations/{orgId}/widgets/{widgetId}/confirm",
    {
      summary: "Create widget after a test: the draft goes first on the board, keeping its data and history",
      description:
        "Only my own draft (`widget.not_found` otherwise), only once its test worked (`widget.not_tested`, 409); the board's room and the scheduled cap hold as on + Widget. A title that differs from its agent's is mine from then on.",
      request: { params: WidgetParams, body: body(ConfirmWidgetBody) },
      responses: { 200: json(Widget), ...errors },
    },
    async (c) => {
      const { orgId, widgetId } = c.req.valid("param");
      const input = c.req.valid("json");
      try {
        const widget = await confirmWidget(boards, c.get("user").id, orgId, widgetId, input);
        if (input.schedule !== "manual") wake();
        return c.json(widget, 200);
      } finally {
        dashboardCache.invalidateOrg(orgId);
      }
    },
  );

  endpoints.post(
    "/organizations/{orgId}/dashboards/{dashboardId}/widgets/pin",
    {
      summary: "Pin a chart an agent sent in a conversation I read; it keeps its data, updating is optional",
      request: { params: DashboardParams, body: body(PinWidgetBody) },
      responses: { 201: json(Widget, "Created"), ...errors },
    },
    async (c) => {
      const { orgId, dashboardId } = c.req.valid("param");
      const input = c.req.valid("json");
      try {
        const widget = await pinMessageAsWidget(boards, c.get("user").id, orgId, dashboardId, input);
        if (input.schedule !== "manual") wake();
        return c.json(widget, 201);
      } finally {
        dashboardCache.invalidateOrg(orgId);
      }
    },
  );

  endpoints.get(
    "/organizations/{orgId}/widgets/{widgetId}",
    {
      summary: "A widget with its board and its latest updates",
      request: { params: WidgetParams },
      responses: { 200: json(WidgetDetail), ...errors },
    },
    async (c) => {
      const { orgId, widgetId } = c.req.valid("param");
      return c.json(await getWidget(boards, c.get("user").id, orgId, widgetId), 200);
    },
  );

  endpoints.patch(
    "/organizations/{orgId}/widgets/{widgetId}",
    {
      summary: "Change a widget: its title, instructions, schedule, alert, size, or the board it is on",
      request: { params: WidgetParams, body: body(UpdateWidgetBody) },
      responses: { 200: json(Widget), ...errors },
    },
    async (c) => {
      const { orgId, widgetId } = c.req.valid("param");
      const patch = c.req.valid("json");
      try {
        const widget = await updateWidget(boards, c.get("user").id, orgId, widgetId, patch);
        if (patch.schedule !== undefined || patch.prompt !== undefined) wake();
        return c.json(widget, 200);
      } finally {
        dashboardCache.invalidateOrg(orgId);
      }
    },
  );

  endpoints.delete(
    "/organizations/{orgId}/widgets/{widgetId}",
    {
      summary: "Remove a widget and its routine (a draft too: only its creator, and its test run stops)",
      request: { params: WidgetParams },
      responses: { 204: noContent[204], ...errors },
    },
    async (c) => {
      const { orgId, widgetId } = c.req.valid("param");
      try {
        await removeWidget(boards, c.get("user").id, orgId, widgetId);
        return c.body(null, 204);
      } finally {
        dashboardCache.invalidateOrg(orgId);
      }
    },
  );

  endpoints.post(
    "/organizations/{orgId}/widgets/{widgetId}/refresh",
    {
      summary: "Update now, or Resolve a failed widget: its agent redoes it",
      description:
        "Its agent with no AI starts no run: 409 `widget.needs_ai` (`params.agentName`), and the widget says it waits for one (`failed`, `missing_credential`, the reason in `failure.detail`: `no_key`, `not_signed_in`, `no_computer`, `cli_missing`, or for the right hand `plan_not_shared` (a plan that serves only its owner takes no build) or its plan line, such as `computer_away`). While its run waits: one paused near its plan's or budget's limit goes on now, for who may continue it (`run.continue_forbidden`, 403, for anyone else; `routine.continue_*` when that would pass the plan with extra usage off). One at the limit, or waiting for its computer or its AI provider, is refused with `widget.waiting` (409, `params`: the wait's `code`, `source`, `resetsAt`, `scope` and `model`, and `agentName`).",
      request: { params: WidgetParams, body: body(WidgetRefreshBody) },
      responses: { 200: json(Widget), ...errors },
    },
    async (c) => {
      const { orgId, widgetId } = c.req.valid("param");
      const { auto } = c.req.valid("json");
      try {
        const widget = await refreshWidgetNow(boards, c.get("user").id, orgId, widgetId, { auto: auto === true });
        wake();
        return c.json(widget, 200);
      } finally {
        dashboardCache.invalidateOrg(orgId);
      }
    },
  );

  endpoints.post(
    "/organizations/{orgId}/widgets/{widgetId}/change",
    {
      summary: "Ask its agent for a change: it redoes the widget with these words",
      description: "Its agent with no AI starts no run: 409 `widget.needs_ai` (`params.agentName`), as Update now.",
      request: { params: WidgetParams, body: body(WidgetChangeBody) },
      responses: { 200: json(Widget), ...errors },
    },
    async (c) => {
      const { orgId, widgetId } = c.req.valid("param");
      try {
        const widget = await askWidgetChange(boards, c.get("user").id, orgId, widgetId, c.req.valid("json").text);
        wake();
        return c.json(widget, 200);
      } finally {
        dashboardCache.invalidateOrg(orgId);
      }
    },
  );

  // ── What "+ Widget" needs ───────────────────────────────────────────────────

  endpoints.get(
    "/organizations/{orgId}/widget-cost",
    {
      summary: "What a widget's updates would cost the agent's budget a day (a week for weekly ones)",
      request: { params: OrgParams, query: WidgetCostQuery },
      responses: { 200: json(WidgetCostEstimate), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const { agentId, schedule } = c.req.valid("query");
      return c.json(await estimateWidgetCost(boards, c.get("user").id, orgId, agentId, schedule), 200);
    },
  );

  endpoints.get(
    "/organizations/{orgId}/widget-suggestions/{agentId}",
    {
      summary: "What an agent reads and three things it could keep up to date",
      request: { params: WidgetAgentParams },
      responses: { 200: json(WidgetSuggestions), ...errors },
    },
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      return c.json(await widgetSuggestions(boards, c.get("user").id, orgId, agentId), 200);
    },
  );

  endpoints.get(
    "/organizations/{orgId}/widget-pinnable",
    {
      summary: "Pin from chat: charts agents sent where I read, newest first",
      request: { params: OrgParams, query: PinnableQuery },
      responses: { 200: json(z.object({ blocks: z.array(PinnableBlock) }).openapi("PinnableBlocks")), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const { limit } = c.req.valid("query");
      return c.json({ blocks: await listPinnableBlocks(boards, c.get("user").id, orgId, limit) }, 200);
    },
  );

  return app;
}
