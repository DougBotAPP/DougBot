import { houseAiView, setHouseAi } from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { createRouteCache } from "../../http/w20-route-cache";
import { type AppDeps, body, createAppRouter, errors, json, OrgParams, requireSession, sessionRoutes } from "./context";

const tags = ["House AI"];

const View = z
  .object({
    available: z.boolean().openapi({ description: "Whether this server has the house AI (its key and the wallet)." }),
    on: z.boolean().openapi({ description: "Whether the workspace turned it on." }),
    monthlyCredits: z
      .number()
      .int()
      .nullable()
      .openapi({ description: "The most credits it may spend in a month here; null: no limit but the wallet." }),
    spentThisMonth: z.number().int().openapi({ description: "Credits it took here this month." }),
    balance: z
      .number()
      .nullable()
      .openapi({ description: "The wallet's credits now; null when the wallet didn't answer or there is none." }),
    state: z.enum(["unconfigured", "off", "limit", "empty", "ready"]).openapi({
      description:
        "Whether it may answer now: `unconfigured` (no house AI on this server), `off`, `limit` (the month's limit reached), `empty` (no credits), `ready`.",
    }),
    editable: z.boolean().openapi({ description: "Whether the person may change it (`configure`)." }),
  })
  .openapi("HouseAi");

/**
 * The house AI (docs/adr/doug-0047-house-ai.md): DeepSeek on this server's key, the last stand-in of the Doug and the
 * WhatsApp agent when every AI of the workspace fails, paid in the Mídia credits by the token.
 */
export function houseAiRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/organizations/*", requireSession(deps.auth));
  const house = () => deps.extras?.house ?? null;
  const cache = createRouteCache<Awaited<ReturnType<typeof houseAiView>>>({
    prefix: "hai",
    ttlMs: 15_000,
    max: 512,
    pubsub: deps.adapters.pubsub,
    cacheTopics: ["membership", "orgs", "orgSettings"],
    etag: (v) =>
      `W/"hai-${v.available ? 1 : 0}-${v.on ? 1 : 0}-${v.monthlyCredits ?? "n"}-${v.spentThisMonth}-${v.balance ?? "n"}-${v.state}-${v.editable ? 1 : 0}"`,
  });

  endpoints.get(
    "/organizations/{orgId}/house-ai",
    {
      summary: "Whether the house AI stands in here, its limit and what it spent this month",
      request: { params: OrgParams },
      responses: { 200: json(View), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const userId = c.get("user").id;
      return cache.respond(c, `${orgId}:${userId}`, () => houseAiView(deps.db, house(), userId, orgId));
    },
  );

  endpoints.put(
    "/organizations/{orgId}/house-ai",
    {
      summary: "Turn the house AI on or off here, or set its monthly limit",
      description:
        "Needs `configure`. Turning it on where the server has none is 400 `house_ai.unavailable`. Recorded in the audit log.",
      request: {
        params: OrgParams,
        body: body(
          z.object({
            on: z.boolean().optional(),
            monthlyCredits: z.number().int().min(0).max(100_000_000).nullable().optional(),
          }),
        ),
      },
      responses: { 200: json(View), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      try {
        return c.json(await setHouseAi(deps.db, house(), c.get("user").id, orgId, c.req.valid("json")), 200);
      } finally {
        cache.invalidateOrg(orgId);
      }
    },
  );

  return app;
}
