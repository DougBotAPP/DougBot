import { askCookingIntern, TooManyError } from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { type AppDeps, body, createAppRouter, errors, json, OrgParams, requireSession, security } from "./context";

export function cookingInternRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));
  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/missions/{missionId}/cooking-interns",
      tags: ["Missions"],
      security,
      summary: "Request a single tool-free project review",
      request: {
        params: OrgParams.extend({ missionId: z.uuid() }),
        body: body(
          z.strictObject({
            question: z.string().trim().min(1).max(2000),
            specialty: z.enum(["frontend", "backend", "qa", "tests", "review", "risks"]),
          }),
        ),
      },
      responses: {
        200: json(z.object({ name: z.string(), answer: z.string(), dismissed: z.literal(true) }), "Review complete"),
        ...errors,
      },
    }),
    async (c) => {
      const { orgId, missionId } = c.req.valid("param");
      const user = c.get("user").id;
      if (
        !(await deps.adapters.rateLimiter.consume(`cooking-review:${orgId}:${user}`, { limit: 6, windowMs: 60_000 }))
          .allowed
      )
        throw new TooManyError("Review limit reached");
      const result = await askCookingIntern(
        { db: deps.db, hub: deps.extras?.sandbox?.machines?.hub, pubsub: deps.adapters.pubsub },
        user,
        orgId,
        missionId,
        c.req.valid("json"),
        c.req.raw.signal,
      );
      c.header("Cache-Control", "private, no-store");
      return c.json(result, 200);
    },
  );
  return app;
}
