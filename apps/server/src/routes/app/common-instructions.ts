import { COMMON_INSTRUCTIONS_MAX, getCommonInstructions, setCommonInstructions } from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { createRouteCache } from "../../http/w20-route-cache";
import { type AppDeps, body, createAppRouter, errors, json, OrgParams, requireSession, sessionRoutes } from "./context";

const tags = ["Agents"];

const View = z
  .object({
    instructions: z.string().openapi({
      description:
        "Standing instructions shared across every agent in the workspace (unless `skipCommonInstructions` is set).",
    }),
    canEdit: z.boolean().openapi({
      description: "Whether the current person can edit common instructions (`configure` or `manage_agents`).",
    }),
  })
  .openapi("CommonInstructions");

/**
 * Workspace-wide standing instructions for all agents (docs/adr/doug-0086-common-agent-instructions.md).
 */
export function commonInstructionsRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/organizations/*", requireSession(deps.auth));
  const cache = createRouteCache<Awaited<ReturnType<typeof getCommonInstructions>>>({
    prefix: "ci",
    ttlMs: 30_000,
    max: 1024,
    pubsub: deps.adapters.pubsub,
    cacheTopics: ["membership", "orgs", "orgSettings"],
  });

  endpoints.get(
    "/organizations/{orgId}/common-instructions",
    {
      summary: "Workspace-wide common instructions inherited by all agents",
      request: { params: OrgParams },
      responses: { 200: json(View), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const userId = c.get("user").id;
      return cache.respond(c, `${orgId}:${userId}`, () => getCommonInstructions(deps.db, userId, orgId));
    },
  );

  endpoints.put(
    "/organizations/{orgId}/common-instructions",
    {
      summary: "Update workspace-wide common instructions",
      description:
        "Requires `configure` or `manage_agents`. Applies to the next run of every agent that does not opt out (`skipCommonInstructions`). Recorded in the audit log.",
      request: {
        params: OrgParams,
        body: body(z.object({ instructions: z.string().max(COMMON_INSTRUCTIONS_MAX) })),
      },
      responses: { 200: json(View), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const { instructions } = c.req.valid("json");
      try {
        return c.json(await setCommonInstructions(deps.db, c.get("user").id, orgId, instructions), 200);
      } finally {
        cache.invalidateOrg(orgId);
      }
    },
  );

  return app;
}
