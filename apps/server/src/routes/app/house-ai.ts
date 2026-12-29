import { houseAiView, setHouseAi } from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, described, objectBody, organizationRoutes, returns, scalar } from "./context";

const tags = ["House AI"];

const View = z
  .object({
    available: described.boolean("Whether this server has the house AI (its key and the wallet)."),
    on: described.boolean("Whether the workspace turned it on."),
    monthlyCredits: described.nullableInteger(
      "The most credits it may spend in a month here; null: no limit but the wallet.",
    ),
    spentThisMonth: described.integer("Credits it took here this month."),
    balance: described.nullableNumber("The wallet's credits now; null when the wallet didn't answer or there is none."),
    state: z.enum(["unconfigured", "off", "limit", "empty", "ready"]).openapi({
      description:
        "Whether it may answer now: `unconfigured` (no house AI on this server), `off`, `limit` (the month's limit reached), `empty` (no credits), `ready`.",
    }),
    editable: described.boolean("Whether the person may change it (`configure`)."),
  })
  .openapi("HouseAi");

/**
 * The house AI (docs/adr/doug-0047-house-ai.md): DeepSeek on this server's key, the last stand-in of the Doug and the
 * WhatsApp agent when every AI of the workspace fails, paid in the Mídia credits by the token.
 */
export function houseAiRoutes(deps: AppDeps) {
  const { app, workspace } = organizationRoutes(deps, tags);
  const house = () => deps.extras?.house ?? null;

  workspace.get(
    "/house-ai",
    {
      summary: "Whether the house AI stands in here, its limit and what it spent this month",
      responses: returns.ok(View),
    },
    async (c, { orgId }, userId) => c.json(await houseAiView(deps.db, house(), userId, orgId), 200),
  );

  workspace.put(
    "/house-ai",
    {
      summary: "Turn the house AI on or off here, or set its monthly limit",
      description:
        "Needs `configure`. Turning it on where the server has none is 400 `house_ai.unavailable`. Recorded in the audit log.",
      body: objectBody({
        on: scalar.optionalBoolean,
        monthlyCredits: z.number().int().min(0).max(100_000_000).nullable().optional(),
      }),
      responses: returns.ok(View),
    },
    async (c, { orgId }, userId) => c.json(await setHouseAi(deps.db, house(), userId, orgId, c.req.valid("json")), 200),
  );

  return app;
}
