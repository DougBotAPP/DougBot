import { afterDeviceAccessDecided, decideDeviceAccess, deviceWaitAction, firstNames } from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, OrgParams, objectBody, organizationRoutes, returns, scalar } from "./context";

const tags = ["Devices"];

/**
 * The agents' side of bring your own devices in the web and phone apps: a device's owner answers an agent's request
 * to use it, and whoever the agent works for presses Try now or Stop waiting on its device card.
 */
export function deviceWaitRoutes(deps: AppDeps) {
  const { db } = deps;
  const pubsub = deps.adapters.pubsub;
  const { app, workspace } = organizationRoutes(deps, tags);

  workspace.post(
    "/devices/access-requests/{requestId}/decide",
    {
      summary:
        "The device's owner answers an agent's request to use it: once (this work), always (the person joins who can use it) or no; the waiting agent goes on",
      params: OrgParams.extend({ requestId: scalar.uuid }),
      body: objectBody({ decision: z.enum(["once", "always", "no"]) }),
      responses: returns.done,
    },
    async (c, { orgId, requestId }, userId) => {
      const decided = await decideDeviceAccess({ db, pubsub }, userId, orgId, requestId, c.req.valid("json").decision);
      const owner = (await firstNames(db, [userId])).get(userId) ?? "The owner";
      await afterDeviceAccessDecided({ db, pubsub }, orgId, decided, owner);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/runs/{runId}/device-wait",
    {
      summary:
        "Try now or Stop waiting on an agent's device card (whom it works for, the agent's owner, or who manages agents)",
      params: OrgParams.extend({ runId: scalar.uuid }),
      body: objectBody({ action: z.enum(["retry", "stop"]) }),
      responses: returns.done,
    },
    async (c, { orgId, runId }, userId) => {
      await deviceWaitAction({ db, pubsub }, userId, orgId, runId, c.req.valid("json").action);
      return c.body(null, 204);
    },
  );

  return app;
}
