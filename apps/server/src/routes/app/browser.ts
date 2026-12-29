import { SCREEN_KINDS } from "@dougbot/adapters";
import {
  ANNOTATION_FRAMEWORKS,
  cancelHandoff,
  claimHandoff,
  finishHandoff,
  getHandoff,
  type HandoffDeps,
  handoffViewFor,
  MAX_MESSAGE_LENGTH,
  openHandoffOf,
  openPageInControl,
  PAGE_MOVES,
  requireBrowserAccess,
  requireBrowserControl,
  SHARED_SEAT,
  startTakeover,
  stopAgentBrowser,
  ValidationError,
  viewerSeat,
} from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import {
  type AppDeps,
  body,
  errors,
  OrgParams,
  objectBody,
  organizationRoutes,
  returns,
  scalar,
  security,
} from "./context";

const tags = ["Agent browser"];

export const BrowserHandoff = z
  .object({
    id: scalar.uuid,
    agentId: scalar.uuid,
    runId: scalar.nullableUuid,
    machineId: scalar.uuid,
    screen: z.enum(SCREEN_KINDS).openapi({ description: "Which of the agent's screens: one open handoff per screen." }),
    kind: z.enum(["ask", "takeover"]),
    instructions: scalar.text,
    status: z.enum(["pending", "active", "done", "failed", "expired", "cancelled", "withdrawn"]),
    requestedForUserId: scalar.nullableText,
    controllerUserId: scalar.nullableText,
    seat: z.literal(SHARED_SEAT).optional().openapi({
      description: "On the workspace's built-in agent: the handoff is of its shared place, not of a person's own.",
    }),
    note: scalar.nullableText,
    expiresAt: scalar.nullableText,
    createdAt: scalar.text,
    resolvedAt: scalar.nullableText,
  })
  .openapi("BrowserHandoff");

const HandoffParams = OrgParams.extend({ handoffId: scalar.uuid });
const AgentParams = OrgParams.extend({ agentId: scalar.uuid });

/** `?seat=shared`: on the right hand, its shared seat (ADR 0175) instead of the asker's own. */
export const SeatQuery = z.object({ seat: z.literal(SHARED_SEAT).optional() });
export const SEAT_NOTE =
  "`seat=shared`: on the workspace's built-in agent, its shared place on the workspace's computer instead of this person's own, for whoever may reach an agent's computer. It means nothing for any other agent.";

/** Where the person in control sends the page: an address they typed, or the address bar's arrows and reload. */
export const PageTarget = z.union([
  z.object({ url: z.string().min(1).max(2048) }),
  z.object({ go: z.enum(PAGE_MOVES) }),
]);
export const pageTarget = (b: z.infer<typeof PageTarget>) => ("go" in b ? { go: b.go } : b.url);

/**
 * A person's turn on one of an agent's screens (ADR 0040 §6). The agent asks
 * (`browser_ask_person`: a card, "Waiting for you", a push); the person
 * takes control on the live view, then presses Done or Couldn't and the
 * agent goes on. Someone watching can also take over and hand back. The
 * browser's live view itself is on `/api/ws` (`browser.watch`). A handoff's
 * own routes (`…/browser/handoffs/{handoffId}/…`) serve every screen.
 */
export function browserRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const handoffDeps: HandoffDeps = deps.extras?.browserLive?.handoffDeps ?? { db, pubsub: adapters.pubsub };
  const { app, workspace } = organizationRoutes(deps, tags);

  workspace.get(
    "/browser/handoffs/{handoffId}",
    {
      summary: "A person's turn in an agent's browser",
      params: HandoffParams,
      responses: returns.ok(BrowserHandoff),
    },
    async (c, { orgId, handoffId }, userId) => c.json(await getHandoff(db, userId, orgId, handoffId), 200),
  );

  for (const screen of SCREEN_KINDS) {
    app.openapi(
      createRoute({
        method: "get",
        path: `/organizations/{orgId}/agents/{agentId}/${screen}/handoff`,
        tags,
        security,
        summary: `The open handoff of an agent's ${screen} (who is in control), if any`,
        description: SEAT_NOTE,
        request: { params: AgentParams, query: SeatQuery },
        responses: returns.object({ handoff: BrowserHandoff.nullable() }),
      }),
      async (c) => {
        const { orgId, agentId } = c.req.valid("param");
        const userId = c.get("user").id;
        const shared = c.req.valid("query").seat === SHARED_SEAT;
        await requireBrowserAccess(db, userId, orgId, agentId, undefined, screen, shared);
        // Whoever asks: on the right hand each person reads only their own seat's, or the shared one's (ADR 0175).
        const open = await openHandoffOf(db, orgId, agentId, screen, viewerSeat({ userId, shared }));
        return c.json({ handoff: open ? await handoffViewFor(db, open) : null }, 200);
      },
    );

    app.openapi(
      createRoute({
        method: "get",
        path: `/organizations/{orgId}/agents/{agentId}/${screen}/control`,
        tags,
        security,
        summary: `Whether this person may drive the agent's ${screen} (take over, open, type); watching needs less`,
        description: SEAT_NOTE,
        request: { params: AgentParams, query: SeatQuery },
        responses: returns.object({ canControl: scalar.boolean }),
      }),
      async (c) => {
        const { orgId, agentId } = c.req.valid("param");
        const userId = c.get("user").id;
        const shared = c.req.valid("query").seat === SHARED_SEAT;
        await requireBrowserAccess(db, userId, orgId, agentId, undefined, screen, shared);
        const canControl = await requireBrowserControl(db, userId, orgId, agentId, undefined, screen, shared).then(
          () => true,
          () => false,
        );
        return c.json({ canControl }, 200);
      },
    );

    app.openapi(
      createRoute({
        method: "post",
        path: `/organizations/{orgId}/agents/{agentId}/${screen}/takeover`,
        tags,
        security,
        summary: `Take over an agent's ${screen} while watching; it waits until handed back`,
        description:
          "`runId`: the agent's run whose card it was taken from; the take over is bound to it (its card stays in that conversation). `seat: \"shared\"`: on the workspace's built-in agent, its shared place instead of this person's own.",
        request: {
          params: AgentParams,
          body: objectBody({ runId: scalar.optionalUuid, seat: z.literal(SHARED_SEAT).optional() }),
        },
        responses: returns.ok(BrowserHandoff),
      }),
      async (c) => {
        const { orgId, agentId } = c.req.valid("param");
        const { runId, seat } = c.req.valid("json");
        const userId = c.get("user").id;
        const shared = seat === SHARED_SEAT;
        return c.json(await startTakeover(handoffDeps, userId, orgId, agentId, runId ?? null, screen, shared), 200);
      },
    );
  }

  // Only the browser stops: the agent's screen stays on (ADR 0058 §1).
  workspace.post(
    "/agents/{agentId}/browser/stop",
    {
      summary: "Close the agent's browser now (its logins stay); its next browser call opens a fresh one",
      description: SEAT_NOTE,
      params: AgentParams,
      query: SeatQuery,
      responses: { 204: { description: "Stopped" }, ...errors },
    },
    async (c, { orgId, agentId }, userId) => {
      const hub = deps.extras?.sandbox?.machines?.hub;
      const shared = c.req.valid("query").seat === SHARED_SEAT;
      await stopAgentBrowser(db, hub, userId, orgId, agentId, adapters.pubsub, shared);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/agents/{agentId}/browser/restart",
    {
      summary: "Restart the agent's browser on the page it showed (its logins stay); every live view gets it again",
      description:
        "Try again on a view whose page never came. Only who may drive the agent's browser (403 otherwise): someone who only watches watches again instead. Answers once the browser closed; it opens again in the background.",
      params: AgentParams,
      responses: { 204: { description: "Closed, opening again" }, ...errors },
    },
    async (c, { orgId, agentId }, userId) => {
      const live = deps.extras?.browserLive;
      if (!live) throw new ValidationError("Connected computers are not available on this server");
      await live.restart(userId, orgId, agentId);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/browser/handoffs/{handoffId}/control",
    {
      summary: "Take control of an agent's request (one person at a time)",
      params: HandoffParams,
      responses: returns.ok(BrowserHandoff),
    },
    async (c, { orgId, handoffId }, userId) => c.json(await claimHandoff(handoffDeps, userId, orgId, handoffId), 200),
  );

  workspace.post(
    "/browser/handoffs/{handoffId}/done",
    {
      summary: "Done (or hand back a take over): the agent reads the page again and goes on",
      description: "`note`: what the person wants the agent to know; it reads it as their own words.",
      params: HandoffParams,
      body: objectBody({ note: z.string().max(MAX_MESSAGE_LENGTH).optional() }),
      responses: returns.ok(BrowserHandoff),
    },
    async (c, { orgId, handoffId }, userId) => {
      const { note } = c.req.valid("json");
      return c.json(await finishHandoff(handoffDeps, userId, orgId, handoffId, { result: "done", note }), 200);
    },
  );

  workspace.post(
    "/browser/handoffs/{handoffId}/failed",
    {
      summary: "Couldn't do it, with an optional note the agent reads",
      params: HandoffParams,
      body: objectBody({ note: z.string().max(MAX_MESSAGE_LENGTH).optional() }),
      responses: returns.ok(BrowserHandoff),
    },
    async (c, { orgId, handoffId }, userId) => {
      const { note } = c.req.valid("json");
      return c.json(await finishHandoff(handoffDeps, userId, orgId, handoffId, { result: "failed", note }), 200);
    },
  );

  workspace.post(
    "/browser/handoffs/{handoffId}/cancel",
    {
      summary: "Cancel an agent's request; it goes on without it",
      params: HandoffParams,
      responses: returns.ok(BrowserHandoff),
    },
    async (c, { orgId, handoffId }, userId) => c.json(await cancelHandoff(handoffDeps, userId, orgId, handoffId), 200),
  );

  workspace.post(
    "/agents/{agentId}/browser/open",
    {
      summary:
        "Open a site in the agent's browser (the person in control), or go back, forward or reload; a closed browser opens",
      description:
        "Only the person in control (409 `browser.not_in_control` otherwise), and only while the agent may use its browser (`browser:use`) and its computer serves it (403 otherwise). `url`: http(s), a bare host gets https (anything else is 400 `browser.bad_address`); or `go`: the address bar's arrows and reload. A site outside the agent's list is 403 `browser.not_allowed`; a page that fails to load is 400 `browser.open_failed`.",
      params: AgentParams,
      body: body(PageTarget),
      responses: { 204: { description: "Opened" }, ...errors },
    },
    async (c, { orgId, agentId }, userId) => {
      const to = pageTarget(c.req.valid("json"));
      await openPageInControl(handoffDeps, deps.extras?.sandbox?.machines?.hub, userId, orgId, agentId, to);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/agents/{agentId}/browser/inspect",
    {
      summary: "Inspect the DOM element at viewport coordinates (x, y) in the agent's browser for visual annotation",
      description:
        "Read-only CDP inspection outside the daemon lock (docs/adr/doug-0087-browser-annotation-mode.md). Refuses while another person holds private control (`browser.hidden`). Never returns password or sensitive input values.",
      params: AgentParams,
      query: SeatQuery,
      body: objectBody({
        x: z.number().finite().min(0).max(100_000),
        y: z.number().finite().min(0).max(100_000),
      }),
      responses: returns.object({
        found: scalar.boolean,
        url: scalar.optionalText,
        title: scalar.optionalText,
        viewport: z
          .object({
            width: scalar.number,
            height: scalar.number,
            dpr: scalar.optionalNumber,
          })
          .optional(),
        element: z
          .object({
            tag: scalar.text,
            id: scalar.optionalText,
            classes: z.array(scalar.text).optional(),
            role: scalar.optionalText,
            accessibleName: scalar.optionalText,
            dataTestId: scalar.optionalText,
            selector: scalar.text,
            ancestorChain: z.array(scalar.text).optional(),
            text: scalar.optionalText,
            outerHtmlSnippet: scalar.optionalText,
            rect: z.object({ x: scalar.number, y: scalar.number, width: scalar.number, height: scalar.number }),
            styles: z.record(scalar.text, scalar.text).optional(),
            framework: z
              .object({
                kind: z.enum(ANNOTATION_FRAMEWORKS).optional(),
                component: scalar.optionalText,
                ancestors: z.array(scalar.text).optional(),
                source: z
                  .object({
                    file: scalar.text,
                    line: scalar.optionalNumber,
                    col: scalar.optionalNumber,
                  })
                  .optional(),
              })
              .optional(),
          })
          .optional(),
      }),
    },
    async (c, { orgId, agentId }, userId) => {
      const { x, y } = c.req.valid("json");
      const shared = c.req.valid("query").seat === SHARED_SEAT;
      const live = deps.extras?.browserLive;
      if (!live) throw new ValidationError("Connected computers are not available on this server");
      const result = await live.inspect(userId, orgId, agentId, { x, y }, shared);
      return c.json(result, 200);
    },
  );

  return app;
}
