import { type FixedIpView, ForbiddenError, getMembership, ValidationError } from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { type AppDeps, described, OrgParams, objectBody, organizationRoutes, returns, security } from "./context";

const tags = ["Fixed IP"];

const View = z
  .object({
    available: described.boolean("Whether this server offers the fixed IP (the credit wallet)."),
    on: described.boolean("Whether the workspace turned it on."),
    status: z.enum(["off", "on", "no_credit", "none_available"]).openapi({
      description:
        "What the wallet said last: `on` (the agents' web traffic uses it), `no_credit` (not enough credits for the month), `none_available` (no address free now), `off`.",
    }),
    monthlyCredits: described.nullableInteger("The month's price in credits."),
    renewsAt: described.nullableText("When the next month is charged, while on."),
    country: z.literal("BR").nullable().openapi({ description: "The address's country, while on." }),
    editable: described.boolean("Whether the person may turn it on or off (`configure`)."),
  })
  .openapi("FixedIp");

/**
 * The fixed Brazilian IP (docs/adr/doug-0075-ip-fixo.md): a residential address the workspace rents from the credit
 * wallet, paid monthly in credits, that its agents' web traffic leaves through when no person's computer lends its
 * internet. These routes never answer the proxy's address or credentials.
 */
export function fixedIpRoutes(deps: AppDeps) {
  const { app, workspace } = organizationRoutes(deps, tags);
  const fixed = () => deps.extras?.fixedIp ?? null;
  /** A server built without it: off, for anyone in the workspace. */
  const unavailable = async (userId: string, orgId: string): Promise<FixedIpView> => {
    if (!(await getMembership(deps.db, userId, orgId))) throw new ForbiddenError();
    return {
      available: false,
      on: false,
      status: "off",
      monthlyCredits: null,
      renewsAt: null,
      country: null,
      editable: false,
    };
  };

  workspace.get(
    "/fixed-ip",
    {
      summary: "Whether the workspace's fixed Brazilian IP is on, and what the wallet said",
      responses: returns.ok(View),
    },
    async (c, params, userId) => {
      const { orgId } = params;
      const f = fixed();
      return c.json(f ? await f.view(userId, orgId) : await unavailable(userId, orgId), 200);
    },
  );

  const change = (on: boolean) =>
    createRoute({
      method: on ? "put" : "delete",
      path: "/organizations/{orgId}/fixed-ip",
      tags,
      security,
      summary: on ? "Turn the fixed Brazilian IP on (charges the first month)" : "Turn the fixed Brazilian IP off",
      description: on
        ? "Needs `configure`. Not enough credits answers 200 with `status: no_credit`; no address free, `none_available`. Where the server has none, 400 `fixed_ip.unavailable`. Recorded in the audit log."
        : "Needs `configure`. Recorded in the audit log.",
      request: on
        ? { params: OrgParams, body: objectBody({ monthlyCredits: z.number().int().positive().optional() }) }
        : { params: OrgParams },
      responses: returns.ok(View),
    });

  for (const on of [true, false]) {
    app.openapi(change(on), async (c) => {
      const f = fixed();
      const userId = c.get("user").id;
      const { orgId } = c.req.valid("param");
      if (!f) throw new ValidationError("This server has no fixed IP", "fixed_ip.unavailable");
      // Older clients always displayed 500 credits and sent an empty object.
      const quote = on ? ((await c.req.json<{ monthlyCredits?: number }>()).monthlyCredits ?? 500) : undefined;
      return c.json(await f.set(userId, orgId, on, quote), 200);
    });
  }

  return app;
}
