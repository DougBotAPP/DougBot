import { getXReplies, setUpXReplies, turnOffXReplies } from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { createRouteCache } from "../../http/w20-route-cache";
import { type AppDeps, createAppRouter, errors, json, OrgParams, requireSession, sessionRoutes } from "./context";

const tags = ["Agents"];

const View = z
  .object({
    agent: z
      .object({ id: z.string(), name: z.string(), handle: z.string() })
      .nullable()
      .openapi({ description: "The workspace's X agent; null when replies on X aren't set up." }),
    handles: z.array(z.string()).openapi({ description: "DougBot's accounts on X that a reply mentions, without @." }),
    canSetUp: z.boolean().openapi({ description: "Whether you may set it up or turn it off (`create_agents`)." }),
  })
  .openapi("XReplies");

/**
 * Replies on X that call DougBot (docs/adr/doug-0148-x-replies.md): the workspace's X agent, which answers in the side
 * panel when a person replies to a post on X mentioning DougBot's account. The Chrome extension reads this to know
 * where to send such a reply, then posts it through the usual DM and message routes.
 */
export function xRepliesRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/organizations/*", requireSession(deps.auth));
  const cache = createRouteCache<Awaited<ReturnType<typeof getXReplies>>>({
    prefix: "xr",
    ttlMs: 30_000,
    max: 1024,
    pubsub: deps.adapters.pubsub,
    cacheTopics: ["membership", "orgs", "agents"],
    etag: (v) =>
      `W/"xr-${v.agent ? `${v.agent.id}:${v.agent.name}:${v.agent.handle}` : "0"}-${v.handles.join(",")}-${v.canSetUp ? 1 : 0}"`,
  });

  endpoints.get(
    "/organizations/{orgId}/x-replies",
    {
      summary: "Whether this workspace answers replies on X, and with which agent",
      description: "Any member.",
      request: { params: OrgParams },
      responses: { 200: json(View), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const userId = c.get("user").id;
      return cache.respond(c, `${orgId}:${userId}`, () => getXReplies(deps.db, userId, orgId));
    },
  );

  endpoints.post(
    "/organizations/{orgId}/x-replies",
    {
      summary: "Set up replies on X",
      description:
        "Makes the X agent (or keeps the one the workspace has) and answers replies on X with it. Needs `create_agents`. Recorded in the audit log.",
      request: { params: OrgParams },
      responses: { 200: json(View), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      try {
        return c.json(await setUpXReplies(deps.db, c.get("user").id, orgId, { pubsub: deps.adapters.pubsub }), 200);
      } finally {
        cache.invalidateOrg(orgId);
      }
    },
  );

  endpoints.delete(
    "/organizations/{orgId}/x-replies",
    {
      summary: "Turn replies on X off",
      description:
        "The extension stops sending replies here; the agent and its conversations stay. Needs `create_agents`.",
      request: { params: OrgParams },
      responses: { 200: json(View), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      try {
        return c.json(await turnOffXReplies(deps.db, c.get("user").id, orgId), 200);
      } finally {
        cache.invalidateOrg(orgId);
      }
    },
  );

  return app;
}
