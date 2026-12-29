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
  saveDashboardLayout,
  setHomeDashboard,
  shareDashboard,
  testWidget,
  updateDashboard,
  updateWidget,
  widgetSuggestions,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, aiCheckOf, body, errors, json, organizationRoutes, returns } from "./context";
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
  const { app, workspace } = organizationRoutes(deps, tags);
  const boards: DashboardDeps = {
    db: deps.db,
    pubsub: deps.adapters.pubsub,
    context: deps.extras?.context,
    ai: aiCheckOf(deps),
  };
  const wake = () => deps.wakeWorkers?.();

  // ── Boards ──────────────────────────────────────────────────────────────────

  workspace.get(
    "/dashboards",
    {
      summary: "The boards I see (pinned first), and my home board once it exists",
      responses: returns.ok(DashboardList),
    },
    async (c, { orgId }, userId) => c.json(await listDashboards(boards, userId, orgId), 200),
  );

  workspace.post(
    "/dashboards",
    {
      summary: "New dashboard, empty (an agent builds one when asked in a chat)",
      description:
        "Showing it to others (`workspace`, `roles`) needs `post`. Whoever sees a board sees what its agents fetched with their own connections (ADR 0135 §12).",
      body: body(CreateDashboardBody),
      responses: returns.created(Dashboard),
    },
    async (c, { orgId }, userId) => c.json(await createDashboard(boards, userId, orgId, c.req.valid("json")), 201),
  );

  // Before `/dashboards/{dashboardId}`: `home` is not a board's id.
  workspace.get(
    "/dashboards/home",
    {
      summary: "My home board (the widgets of Início), made the first time it is read",
      responses: returns.ok(Dashboard),
    },
    async (c, { orgId }, userId) => c.json(await getOrCreateHome(boards, userId, orgId), 200),
  );

  workspace.put(
    "/dashboards/home-choice",
    {
      summary: "Use a board on Início instead of my own home board (null: my own again), for me only",
      body: body(HomeChoice),
      responses: returns.ok(HomeChoice),
    },
    async (c, { orgId }, userId) =>
      c.json(await setHomeDashboard(boards, userId, orgId, c.req.valid("json").homeDashboardId), 200),
  );

  workspace.get(
    "/dashboards/{dashboardId}",
    {
      summary: "A board with its widgets",
      params: DashboardParams,
      responses: returns.ok(Dashboard),
    },
    async (c, { orgId, dashboardId }, userId) => c.json(await getDashboard(boards, userId, orgId, dashboardId), 200),
  );

  workspace.patch(
    "/dashboards/{dashboardId}",
    {
      summary: "Rename it or change its description (its editors); pin it first (its owner and admins)",
      params: DashboardParams,
      body: body(UpdateDashboardBody),
      responses: returns.ok(Dashboard),
    },
    async (c, { orgId, dashboardId }, userId) =>
      c.json(await updateDashboard(boards, userId, orgId, dashboardId, c.req.valid("json")), 200),
  );

  workspace.delete(
    "/dashboards/{dashboardId}",
    {
      summary: "Delete a board and stop its widgets' routines (its owner and admins; never a home board)",
      params: DashboardParams,
      responses: returns.done,
    },
    async (c, { orgId, dashboardId }, userId) => {
      await deleteDashboard(boards, userId, orgId, dashboardId);
      return c.body(null, 204);
    },
  );

  workspace.put(
    "/dashboards/{dashboardId}/share",
    {
      summary: "Who sees it and who edits it (its owner and admins)",
      description:
        "Showing it to more people needs `post`; `roles` names 1 to 100 of the workspace's roles. Clears an agent's pending request.",
      params: DashboardParams,
      body: body(ShareDashboardBody),
      responses: returns.ok(Dashboard),
    },
    async (c, { orgId, dashboardId }, userId) =>
      c.json(await shareDashboard(boards, userId, orgId, dashboardId, c.req.valid("json")), 200),
  );

  workspace.put(
    "/dashboards/{dashboardId}/layout",
    {
      summary: "Organize: the widgets' order and sizes (and a home board's fixed tiles)",
      params: DashboardParams,
      body: body(DashboardLayoutBody),
      responses: returns.ok(Dashboard),
    },
    async (c, { orgId, dashboardId }, userId) =>
      c.json(await saveDashboardLayout(boards, userId, orgId, dashboardId, c.req.valid("json")), 200),
  );

  workspace.post(
    "/dashboards/{dashboardId}/proposal",
    {
      summary: "An agent's request to show the board to more people: Publish or Keep only for me",
      description: "Only the person it asks decides (ADR 0135 §11); publishing needs `post`.",
      params: DashboardParams,
      body: body(DashboardProposalBody),
      responses: returns.ok(Dashboard),
    },
    async (c, { orgId, dashboardId }, userId) => {
      const { decision } = c.req.valid("json");
      return c.json(await decideDashboardProposal(boards, userId, orgId, dashboardId, decision), 200);
    },
  );

  // ── Widgets ─────────────────────────────────────────────────────────────────

  workspace.post(
    "/dashboards/{dashboardId}/widgets",
    {
      summary: "+ Widget: an agent I can talk to builds it and keeps it up to date",
      description:
        "It starts `building`; at most 24 widgets a board and 60 updating on a schedule a workspace (`widget.scheduled_cap`, `params.max`). An agent with no AI to build it starts no run: it comes back `failed` with `missing_credential` and builds once one is connected (Update now).",
      params: DashboardParams,
      body: body(CreateWidgetBody),
      responses: returns.created(Widget),
    },
    async (c, { orgId, dashboardId }, userId) => {
      const widget = await createWidget(boards, userId, orgId, dashboardId, c.req.valid("json"));
      wake();
      return c.json(widget, 201);
    },
  );

  workspace.post(
    "/dashboards/{dashboardId}/widgets/test",
    {
      summary: "Test: a draft of the widget, built at once with real data by its agent, seen only by me",
      description:
        "The same checks as + Widget (I edit the board, I may talk to the agent). The draft (`draft: true`) is on no board and under no cap; it starts `building` (`failed` with `missing_credential` while its agent has no AI, as on + Widget) and its events go to me alone. I keep at most 5 drafts (the oldest go); unconfirmed ones go after a day. Confirm it with `POST …/widgets/{widgetId}/confirm` once it is `ok`; `DELETE …/widgets/{widgetId}` drops it and stops its run (ADR 0135 §16).",
      params: DashboardParams,
      body: body(CreateWidgetBody),
      responses: { 202: json(Widget, "Accepted: its test build started"), ...errors },
    },
    async (c, { orgId, dashboardId }, userId) => {
      const widget = await testWidget(boards, userId, orgId, dashboardId, c.req.valid("json"));
      wake();
      return c.json(widget, 202);
    },
  );

  workspace.post(
    "/widgets/{widgetId}/confirm",
    {
      summary: "Create widget after a test: the draft goes first on the board, keeping its data and history",
      description:
        "Only my own draft (`widget.not_found` otherwise), only once its test worked (`widget.not_tested`, 409); the board's room and the scheduled cap hold as on + Widget. A title that differs from its agent's is mine from then on.",
      params: WidgetParams,
      body: body(ConfirmWidgetBody),
      responses: returns.ok(Widget),
    },
    async (c, { orgId, widgetId }, userId) => {
      const input = c.req.valid("json");
      const widget = await confirmWidget(boards, userId, orgId, widgetId, input);
      if (input.schedule !== "manual") wake();
      return c.json(widget, 200);
    },
  );

  workspace.post(
    "/dashboards/{dashboardId}/widgets/pin",
    {
      summary: "Pin a chart an agent sent in a conversation I read; it keeps its data, updating is optional",
      params: DashboardParams,
      body: body(PinWidgetBody),
      responses: returns.created(Widget),
    },
    async (c, { orgId, dashboardId }, userId) => {
      const input = c.req.valid("json");
      const widget = await pinMessageAsWidget(boards, userId, orgId, dashboardId, input);
      if (input.schedule !== "manual") wake();
      return c.json(widget, 201);
    },
  );

  workspace.get(
    "/widgets/{widgetId}",
    {
      summary: "A widget with its board and its latest updates",
      params: WidgetParams,
      responses: returns.ok(WidgetDetail),
    },
    async (c, { orgId, widgetId }, userId) => c.json(await getWidget(boards, userId, orgId, widgetId), 200),
  );

  workspace.patch(
    "/widgets/{widgetId}",
    {
      summary: "Change a widget: its title, instructions, schedule, alert, size, or the board it is on",
      params: WidgetParams,
      body: body(UpdateWidgetBody),
      responses: returns.ok(Widget),
    },
    async (c, { orgId, widgetId }, userId) => {
      const patch = c.req.valid("json");
      const widget = await updateWidget(boards, userId, orgId, widgetId, patch);
      if (patch.schedule !== undefined || patch.prompt !== undefined) wake();
      return c.json(widget, 200);
    },
  );

  workspace.delete(
    "/widgets/{widgetId}",
    {
      summary: "Remove a widget and its routine (a draft too: only its creator, and its test run stops)",
      params: WidgetParams,
      responses: returns.done,
    },
    async (c, { orgId, widgetId }, userId) => {
      await removeWidget(boards, userId, orgId, widgetId);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/widgets/{widgetId}/refresh",
    {
      summary: "Update now, or Resolve a failed widget: its agent redoes it",
      description:
        "Its agent with no AI starts no run: 409 `widget.needs_ai` (`params.agentName`), and the widget says it waits for one (`failed`, `missing_credential`, the reason in `failure.detail`: `no_key`, `not_signed_in`, `no_computer`, `cli_missing`, or for the right hand `plan_not_shared` (a plan that serves only its owner takes no build) or its plan line, such as `computer_away`). While its run waits: one paused near its plan's or budget's limit goes on now, for who may continue it (`run.continue_forbidden`, 403, for anyone else; `routine.continue_*` when that would pass the plan with extra usage off). One at the limit, or waiting for its computer or its AI provider, is refused with `widget.waiting` (409, `params`: the wait's `code`, `source`, `resetsAt`, `scope` and `model`, and `agentName`).",
      params: WidgetParams,
      body: body(WidgetRefreshBody),
      responses: returns.ok(Widget),
    },
    async (c, { orgId, widgetId }, userId) => {
      const { auto } = c.req.valid("json");
      const widget = await refreshWidgetNow(boards, userId, orgId, widgetId, { auto: auto === true });
      wake();
      return c.json(widget, 200);
    },
  );

  workspace.post(
    "/widgets/{widgetId}/change",
    {
      summary: "Ask its agent for a change: it redoes the widget with these words",
      description: "Its agent with no AI starts no run: 409 `widget.needs_ai` (`params.agentName`), as Update now.",
      params: WidgetParams,
      body: body(WidgetChangeBody),
      responses: returns.ok(Widget),
    },
    async (c, { orgId, widgetId }, userId) => {
      const widget = await askWidgetChange(boards, userId, orgId, widgetId, c.req.valid("json").text);
      wake();
      return c.json(widget, 200);
    },
  );

  // ── What "+ Widget" needs ───────────────────────────────────────────────────

  workspace.get(
    "/widget-cost",
    {
      summary: "What a widget's updates would cost the agent's budget a day (a week for weekly ones)",
      query: WidgetCostQuery,
      responses: returns.ok(WidgetCostEstimate),
    },
    async (c, { orgId }, userId) => {
      const { agentId, schedule } = c.req.valid("query");
      return c.json(await estimateWidgetCost(boards, userId, orgId, agentId, schedule), 200);
    },
  );

  workspace.get(
    "/widget-suggestions/{agentId}",
    {
      summary: "What an agent reads and three things it could keep up to date",
      params: WidgetAgentParams,
      responses: returns.ok(WidgetSuggestions),
    },
    async (c, { orgId, agentId }, userId) => c.json(await widgetSuggestions(boards, userId, orgId, agentId), 200),
  );

  workspace.get(
    "/widget-pinnable",
    {
      summary: "Pin from chat: charts agents sent where I read, newest first",
      query: PinnableQuery,
      responses: returns.ok(z.object({ blocks: z.array(PinnableBlock) }).openapi("PinnableBlocks")),
    },
    async (c, { orgId }, userId) => {
      const { limit } = c.req.valid("query");
      return c.json({ blocks: await listPinnableBlocks(boards, userId, orgId, limit) }, 200);
    },
  );

  return app;
}
