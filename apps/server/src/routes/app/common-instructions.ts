import { COMMON_INSTRUCTIONS_MAX, getCommonInstructions, setCommonInstructions } from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, described, objectBody, organizationRoutes, returns } from "./context";

const tags = ["Agents"];

const View = z
  .object({
    instructions: described.text(
      "Standing instructions shared across every agent in the workspace (unless `skipCommonInstructions` is set).",
    ),
    canEdit: described.boolean(
      "Whether the current person can edit common instructions (`configure` or `manage_agents`).",
    ),
  })
  .openapi("CommonInstructions");

/**
 * Workspace-wide standing instructions for all agents (docs/adr/doug-0086-common-agent-instructions.md).
 */
export function commonInstructionsRoutes(deps: AppDeps) {
  const { app, workspace } = organizationRoutes(deps, tags);

  workspace.get(
    "/common-instructions",
    {
      summary: "Workspace-wide common instructions inherited by all agents",
      responses: returns.ok(View),
    },
    async (c, { orgId }, userId) => c.json(await getCommonInstructions(deps.db, userId, orgId), 200),
  );

  workspace.put(
    "/common-instructions",
    {
      summary: "Update workspace-wide common instructions",
      description:
        "Requires `configure` or `manage_agents`. Applies to the next run of every agent that does not opt out (`skipCommonInstructions`). Recorded in the audit log.",
      body: objectBody({ instructions: z.string().max(COMMON_INSTRUCTIONS_MAX) }),
      responses: returns.ok(View),
    },
    async (c, { orgId }, userId) => {
      const { instructions } = c.req.valid("json");
      return c.json(await setCommonInstructions(deps.db, userId, orgId, instructions), 200);
    },
  );

  return app;
}
