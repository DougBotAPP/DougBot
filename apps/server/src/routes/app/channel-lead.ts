import { getChannelLeadMode, ORG_CHANNEL_LEAD_MODES, setChannelLeadMode } from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, described, objectBody, organizationRoutes, returns } from "./context";

const tags = ["Channels"];

const View = z
  .object({
    mode: z.enum(ORG_CHANNEL_LEAD_MODES).openapi({
      description:
        "Workspace channel lead rollout mode (docs/adr/doug-0097-channel-lead-and-context.md): off, explicit, or doug_default.",
    }),
    canEdit: described.boolean("Whether you may change it."),
  })
  .openapi("ChannelLeadMode");

/**
 * Workspace channel lead rollout setting (docs/adr/doug-0097-channel-lead-and-context.md §2).
 * Defaults to `off` everywhere so no workspace changes behavior until explicitly enabled.
 */
export function channelLeadRoutes(deps: AppDeps) {
  const { app, workspace } = organizationRoutes(deps, tags);

  workspace.get(
    "/channel-lead",
    {
      summary: "Workspace channel lead mode",
      description: "Needs `configure` or `manage_channels`.",
      responses: returns.ok(View),
    },
    async (c, { orgId }, userId) => c.json(await getChannelLeadMode(deps.db, userId, orgId), 200),
  );

  workspace.put(
    "/channel-lead",
    {
      summary: "Change workspace channel lead mode",
      description:
        "Requires `configure` or `manage_channels`. Takes effect on the next message. Recorded in the audit log.",
      body: objectBody({ mode: z.enum(ORG_CHANNEL_LEAD_MODES) }),
      responses: returns.ok(View),
    },
    async (c, { orgId }, userId) =>
      c.json(await setChannelLeadMode(deps.db, userId, orgId, c.req.valid("json").mode), 200),
  );

  return app;
}
