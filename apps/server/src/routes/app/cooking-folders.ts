import { bindCookingFolder, TooManyError } from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { type AppDeps, body, createAppRouter, errors, json, OrgParams, requireSession, security } from "./context";

export function cookingFolderRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));
  const binding = z.strictObject({ projectId: z.uuid(), folderId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/) });
  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/missions/cooking/folder",
      tags: ["Missions"],
      security,
      summary: "Link a project to a private runner snapshot",
      request: {
        params: OrgParams,
        body: body(z.union([binding, z.strictObject({ projectId: z.uuid(), create: z.literal(true) })])),
      },
      responses: { 200: json(binding, "Linked folder"), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param"),
        userId = c.get("user").id;
      if (
        !(await deps.adapters.rateLimiter.consume(`cooking-folder:${orgId}:${userId}`, { limit: 12, windowMs: 60000 }))
          .allowed
      )
        throw new TooManyError("Folder change limit reached");
      return c.json(await bindCookingFolder(deps.db, orgId, userId, c.req.valid("json")), 200);
    },
  );
  return app;
}
