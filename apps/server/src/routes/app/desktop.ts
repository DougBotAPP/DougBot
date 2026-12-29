import {
  agentHoldsFor,
  type DesktopPictureView,
  desktopPicture,
  desktopStatus,
  SHARED_SEAT,
  stopAgentHold,
  TooManyError,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { BrowserHandoff, SEAT_NOTE, SeatQuery } from "./browser";
import { type AppDeps, createAppRouter, errors, json, OrgParams, requireSession, sessionRoutes } from "./context";

const tags = ["Agent desktop"];

const AgentParams = OrgParams.extend({ agentId: z.uuid() });

const PeekQuery = SeatQuery.extend({
  peek: z.literal("1").optional().openapi({
    description: "Said on a card, a header or a profile: a computer in standby isn't woken for it.",
  }),
});

const DesktopStatus = z
  .object({
    available: z.boolean(),
    reason: z.string().nullable().openapi({
      description:
        "Why it can't be shown now: `no_desktop`, `no_computer`, `offline`, `runner_outdated`, `not_allowed` (its switch is off), `desktop_unavailable`, `browser_only` (this person's roles give them its browser, not its whole computer).",
    }),
    detail: z.string().nullable().openapi({ description: "What the computer says it lacks (what to install)." }),
    running: z.boolean().openapi({
      description: "Whether it runs now. One that doesn't starts when a stream opens, and then stays on.",
    }),
    startedAt: z.string().nullable(),
    controllerUserId: z.string().nullable(),
    handoff: BrowserHandoff.nullable().openapi({
      description:
        "The open handoff holding the desktop: its own, or the browser's when the agent's browser runs on its desktop (`screen`).",
    }),
    viewers: z.number().int(),
    canControl: z.boolean().openapi({ description: "This person may take control of the desktop." }),
    controlRefusal: z.enum(["pairer", "owner_plan", "role", "not_allowed"]).nullable().openapi({
      description:
        "Why not: `pairer` (only the person who connected the computer), `owner_plan` (only the agent's owner and admins who manage agents while it thinks with the owner's plan), `role` (their roles give them the agents' browsers, not the whole computer), `not_allowed` (neither an admin nor its owner).",
    }),
    held: z.boolean().openapi({
      description: "The agent is held, or its workspace is on hold: people may watch, nobody takes control.",
    }),
    browserOnDesktop: z.boolean().openapi({ description: "The agent's browser runs on this desktop (ADR 0058 §7)." }),
  })
  .openapi("DesktopStatus");

const DesktopPicture = z
  .object({
    picture: z
      .object({
        data: z.string().openapi({ description: "A JPEG, base64." }),
        width: z.number().int(),
        height: z.number().int(),
        capturedAt: z.string(),
      })
      .nullable(),
    reason: z.enum(["stopped", "hidden", "unavailable"]).nullable().openapi({
      description:
        "Why there is none: `stopped` (its screen isn't running, and this never starts it), `hidden` (someone else is in control), `unavailable`.",
    }),
  })
  .openapi("DesktopPicture");

const Hold = z
  .object({
    id: z.uuid(),
    agentId: z.uuid(),
    machineId: z.uuid(),
    what: z.string().openapi({ description: "What is kept, in the agent's words for people." }),
    why: z.string(),
    kind: z.enum(["program", "browser", "time"]).openapi({
      description: "What it is bound to: one of the agent's programs (it ends with it), its browser, or a time alone.",
    }),
    since: z.string(),
    until: z.string().nullable().openapi({ description: "When it ends at the latest; null: when its program stops." }),
  })
  .openapi("Hold");

const AgentHolds = z
  .object({
    holds: z.array(Hold),
    canStop: z.boolean().openapi({
      description: "This person may stop them: who may use the agent's computer, and the admins of computers.",
    }),
  })
  .openapi("AgentHolds");

/** A person's refreshes, every agent together: a few tabs on the slowest computers stay under it. */
const PICTURES_PER_MINUTE = { limit: 120, windowMs: 60_000 };

/** Cached JSON serialization per immutable `DesktopPictureView` reference held in the engine's capture cache. */
const serializedPictures = new WeakMap<DesktopPictureView, string>();

/** Weak ETag comparison for `If-None-Match` (RFC 9110 §13.1.2). */
function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header === etag) return true;
  const target = etag.startsWith("W/") ? etag.slice(2) : etag;
  for (const raw of header.split(",")) {
    const part = raw.trim();
    if (part === "*" || part === etag || (part.startsWith("W/") ? part.slice(2) : part) === target) return true;
  }
  return false;
}

/**
 * An agent's desktop (ADR 0058): its state. The live screen is a WebSocket (`/api/desktop`), which starts the
 * desktop when it isn't running; it then stays on. Taking control and handing back are the screens' routes
 * (`…/desktop/takeover`, `browser/handoffs/{id}/…`).
 */
export function desktopRoutes(deps: AppDeps) {
  const { db } = deps;
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/organizations/*", requireSession(deps.auth));
  const desktopDeps = () => ({ db, hub: deps.extras?.sandbox?.machines?.hub, streams: deps.extras?.streams });

  endpoints.get(
    "/organizations/{orgId}/agents/{agentId}/desktop",
    {
      summary: "An agent's desktop: whether it can be shown and runs, who is in control, what this person may do",
      description: SEAT_NOTE,
      request: { params: AgentParams, query: PeekQuery },
      responses: { 200: json(DesktopStatus), ...errors },
    },
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      const { seat, peek } = c.req.valid("query");
      const shared = seat === SHARED_SEAT;
      return c.json(await desktopStatus(desktopDeps(), c.get("user").id, orgId, agentId, shared, peek === "1"), 200);
    },
  );

  endpoints.get(
    "/organizations/{orgId}/agents/{agentId}/desktop/picture",
    {
      summary: "A recent picture of an agent's screen, for whoever may watch it; never starts a stopped one",
      description: SEAT_NOTE,
      request: { params: AgentParams, query: SeatQuery },
      responses: { 200: json(DesktopPicture), ...errors },
    },
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      const userId = c.get("user").id;
      const limit = await deps.adapters.rateLimiter.consume(`desktop-picture:${userId}`, PICTURES_PER_MINUTE);
      if (!limit.allowed) throw new TooManyError("Slow down");
      const shared = c.req.valid("query").seat === SHARED_SEAT;
      const view = await desktopPicture(desktopDeps(), userId, orgId, agentId, shared);
      const etag = view.picture
        ? `W/"${view.picture.capturedAt}:${view.picture.data.length}"`
        : `W/"none:${view.reason ?? ""}"`;
      if (etagMatches(c.req.header("if-none-match"), etag)) {
        return c.body(null, 304, { etag, "cache-control": "private, no-cache" }) as never;
      }
      let body = serializedPictures.get(view);
      if (body === undefined) {
        body = JSON.stringify(view);
        serializedPictures.set(view, body);
      }
      return c.body(body, 200, {
        etag,
        "cache-control": "private, no-cache",
        "content-type": "application/json; charset=UTF-8",
      }) as never;
    },
  );

  endpoints.get(
    "/organizations/{orgId}/agents/{agentId}/holds",
    {
      summary: "What the agent keeps running on its computer (keep_running, ADR 0176), for whoever may watch it",
      request: { params: AgentParams },
      responses: { 200: json(AgentHolds), ...errors },
    },
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      return c.json(await agentHoldsFor({ db, pubsub: deps.adapters.pubsub }, c.get("user").id, orgId, agentId), 200);
    },
  );

  endpoints.delete(
    "/organizations/{orgId}/agents/{agentId}/holds/{holdId}",
    {
      summary: "Stop what the agent keeps running: the hold ends, and its program stops (or its browser closes)",
      request: { params: AgentParams.extend({ holdId: z.uuid() }) },
      responses: { 204: { description: "Stopped" }, ...errors },
    },
    async (c) => {
      const { orgId, agentId, holdId } = c.req.valid("param");
      await stopAgentHold(
        { db, pubsub: deps.adapters.pubsub, hub: deps.extras?.sandbox?.machines?.hub },
        c.get("user").id,
        orgId,
        agentId,
        holdId,
      );
      return c.body(null, 204);
    },
  );

  return app;
}
