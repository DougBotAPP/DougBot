import { type FixedIpView, ForbiddenError, getMembership, ValidationError } from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { createRouteCache } from "../../http/w20-route-cache";
import {
  type AppDeps,
  body,
  createAppRouter,
  errors,
  json,
  OrgParams,
  requireSession,
  security,
  sessionRoutes,
} from "./context";

const tags = ["Fixed IP"];

const View = z
  .object({
    available: z.boolean().openapi({ description: "Whether this server offers the fixed IP (the credit wallet)." }),
    on: z.boolean().openapi({ description: "Whether the workspace turned it on." }),
    status: z.enum(["off", "on", "no_credit", "none_available"]).openapi({
      description:
        "What the wallet said last: `on` (the agents' web traffic uses it), `no_credit` (not enough credits for the month), `none_available` (no address free now), `off`.",
    }),
    monthlyCredits: z.number().int().nullable().openapi({ description: "The month's price in credits." }),
    renewsAt: z.string().nullable().openapi({ description: "When the next month is charged, while on." }),
    country: z.literal("BR").nullable().openapi({ description: "The address's country, while on." }),
    editable: z.boolean().openapi({ description: "Whether the person may turn it on or off (`configure`)." }),
  })
  .openapi("FixedIp");

/**
 * The fixed Brazilian IP (docs/adr/doug-0075-ip-fixo.md): a residential address the workspace rents from the credit
 * wallet, paid monthly in credits, that its agents' web traffic leaves through when no person's computer lends its
 * internet. These routes never answer the proxy's address or credentials.
 */
export function fixedIpRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/organizations/*", requireSession(deps.auth));
  const fixed = () => deps.extras?.fixedIp ?? null;
  const cache = createRouteCache<FixedIpView>({
    prefix: "fip",
    ttlMs: 15_000,
    max: 512,
    pubsub: deps.adapters.pubsub,
    cacheTopics: ["membership", "orgs", "orgSettings"],
    etag: (v) =>
      `W/"fip-${v.available ? 1 : 0}-${v.on ? 1 : 0}-${v.status}-${v.monthlyCredits ?? "n"}-${v.renewsAt ?? "n"}-${v.country ?? "n"}-${v.editable ? 1 : 0}"`,
  });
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

  endpoints.get(
    "/organizations/{orgId}/fixed-ip",
    {
      summary: "Whether the workspace's fixed Brazilian IP is on, and what the wallet said",
      request: { params: OrgParams },
      responses: { 200: json(View), ...errors },
    },
    async (c) => {
      const userId = c.get("user").id;
      const { orgId } = c.req.valid("param");
      return cache.respond(c, `${orgId}:${userId}`, () => {
        const f = fixed();
        return f ? f.view(userId, orgId) : unavailable(userId, orgId);
      });
    },
  );

  const apply = async (userId: string, orgId: string, on: boolean, quote?: number) => {
    const f = fixed();
    if (!f) throw new ValidationError("This server has no fixed IP", "fixed_ip.unavailable");
    try {
      return await f.set(userId, orgId, on, quote);
    } finally {
      cache.invalidateOrg(orgId);
    }
  };

  app.openapi(
    createRoute({
      method: "put",
      path: "/organizations/{orgId}/fixed-ip",
      tags,
      security,
      summary: "Turn the fixed Brazilian IP on (charges the first month)",
      description:
        "Needs `configure`. Not enough credits answers 200 with `status: no_credit`; no address free, `none_available`. Where the server has none, 400 `fixed_ip.unavailable`. Recorded in the audit log.",
      request: { params: OrgParams, body: body(z.object({ monthlyCredits: z.number().int().positive().optional() })) },
      responses: { 200: json(View), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      // Older clients always displayed 500 credits and sent an empty object.
      const quote = c.req.valid("json").monthlyCredits ?? 500;
      return c.json(await apply(c.get("user").id, orgId, true, quote), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/fixed-ip",
      tags,
      security,
      summary: "Turn the fixed Brazilian IP off",
      description: "Needs `configure`. Recorded in the audit log.",
      request: { params: OrgParams },
      responses: { 200: json(View), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      return c.json(await apply(c.get("user").id, orgId, false), 200);
    },
  );

  return app;
}
