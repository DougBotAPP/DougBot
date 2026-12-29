import { getInstinctMode, PURCHASE_LIMIT_MAX_CENTS, setInstinctMode } from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, described, objectBody, organizationRoutes, returns, scalar } from "./context";

const tags = ["Agents"];

const View = z
  .object({
    on: described.boolean("Whether the workspace is in instinct mode (on by default)."),
    purchaseLimitCents: described.nullableInteger(
      "The owner's purchase rule: the most one purchase an agent makes without a card may cost, in cents, for an item a person already approved at a price no higher. Null: every purchase asks.",
    ),
    canEdit: described.boolean("Whether you may change it: owners and administrators."),
  })
  .openapi("InstinctMode");

/**
 * Instinct mode (docs/adr/doug-0080-instinct-mode.md): the workspace's agents settle what can be undone themselves, a
 * reply that only asks leave goes back to work, and an unanswered question gets one check-in in the day.
 */
export function instinctRoutes(deps: AppDeps) {
  const { app, workspace } = organizationRoutes(deps, tags);

  workspace.get(
    "/instinct",
    {
      summary: "Whether this workspace is in instinct mode",
      description: "Needs `configure`.",
      responses: returns.ok(View),
    },
    async (c, { orgId }, userId) => c.json(await getInstinctMode(deps.db, userId, orgId), 200),
  );

  workspace.put(
    "/instinct",
    {
      summary: "Turn instinct mode on or off",
      description:
        "Owners and administrators (`administrator`). Takes effect on each agent's next run, with no restart. Approval cards are never lifted by it, but for the owner's purchase rule (`purchaseLimitCents`). Recorded in the audit log.",
      body: objectBody({
        on: scalar.optionalBoolean,
        purchaseLimitCents: z.number().int().min(0).max(PURCHASE_LIMIT_MAX_CENTS).nullable().optional(),
      }),
      responses: returns.ok(View),
    },
    async (c, { orgId }, userId) => c.json(await setInstinctMode(deps.db, userId, orgId, c.req.valid("json")), 200),
  );

  return app;
}
