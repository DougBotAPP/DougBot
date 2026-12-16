import { setAppSuspended } from "@dougbot/engine";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { apiError, errorResponse } from "../http/errors";
import { iso, json, OrgParams } from "../routes/app/context";
import type { OperatorDeps } from "./app";

const tags = ["Operator"];
const errors = {
  400: errorResponse("Invalid request"),
  401: errorResponse("Missing or wrong token"),
  404: errorResponse("Not found"),
};

const AppParams = OrgParams.extend({
  appId: z
    .string()
    .regex(/^la_[A-Za-z0-9_-]{16}$/)
    .openapi({ param: { name: "appId", in: "path" } }),
});
const AppSuspension = z
  .object({ suspended: z.boolean(), suspendedAt: z.string().nullable() })
  .openapi("OperatorAppSuspension");

/** One published app taken down on its own (docs/adr/doug-0191-published-apps.md), its workspace left as it is. */
export function registerOperatorApps(api: OpenAPIHono, { db }: OperatorDeps) {
  const change = (verb: "suspend" | "unsuspend", summary: string, description: string) =>
    api.openapi(
      createRoute({
        method: "post",
        path: `/orgs/{orgId}/apps/{appId}/${verb}`,
        tags,
        summary,
        description,
        request: { params: AppParams },
        responses: { 200: json(AppSuspension), ...errors },
      }),
      async (c) => {
        const { orgId, appId } = c.req.valid("param");
        const site = await setAppSuspended(db, orgId, appId, verb === "suspend");
        if (!site) return apiError(c, 404, "not_found", "No published app with this id");
        return c.json({ suspended: site.suspendedAt !== null, suspendedAt: iso(site.suspendedAt) }, 200);
      },
    );
  change(
    "suspend",
    "Take a published app down",
    "Its address answers that the app isn't available, to everyone, and every session it had ends at once. Its records stay, and the workspace can neither resume nor publish it until it is put back. Suspending again changes nothing.",
  );
  change(
    "unsuspend",
    "Put a published app back",
    "Opens the address again, unless the workspace paused it itself. People sign in again: the sessions from before don't come back.",
  );
}
