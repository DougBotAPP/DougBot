import { getXReplies, setUpXReplies, turnOffXReplies } from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, described, organizationRoutes, returns, scalar } from "./context";

const tags = ["Agents"];

const View = z
  .object({
    agent: z
      .object({ id: scalar.text, name: scalar.text, handle: scalar.text })
      .nullable()
      .openapi({ description: "The workspace's X agent; null when replies on X aren't set up." }),
    handles: z.array(scalar.text).openapi({ description: "DougBot's accounts on X that a reply mentions, without @." }),
    canSetUp: described.boolean("Whether you may set it up or turn it off (`create_agents`)."),
  })
  .openapi("XReplies");

/**
 * Replies on X that call DougBot (docs/adr/doug-0148-x-replies.md): the workspace's X agent, which answers in the side
 * panel when a person replies to a post on X mentioning DougBot's account. The Chrome extension reads this to know
 * where to send such a reply, then posts it through the usual DM and message routes.
 */
export function xRepliesRoutes(deps: AppDeps) {
  const { app, workspace } = organizationRoutes(deps, tags);

  workspace.get(
    "/x-replies",
    {
      summary: "Whether this workspace answers replies on X, and with which agent",
      description: "Any member.",
      responses: returns.ok(View),
    },
    async (c, { orgId }, userId) => c.json(await getXReplies(deps.db, userId, orgId), 200),
  );

  workspace.post(
    "/x-replies",
    {
      summary: "Set up replies on X",
      description:
        "Makes the X agent (or keeps the one the workspace has) and answers replies on X with it. Needs `create_agents`. Recorded in the audit log.",
      responses: returns.ok(View),
    },
    async (c, { orgId }, userId) =>
      c.json(await setUpXReplies(deps.db, userId, orgId, { pubsub: deps.adapters.pubsub }), 200),
  );

  workspace.delete(
    "/x-replies",
    {
      summary: "Turn replies on X off",
      description:
        "The extension stops sending replies here; the agent and its conversations stay. Needs `create_agents`.",
      responses: returns.ok(View),
    },
    async (c, { orgId }, userId) => c.json(await turnOffXReplies(deps.db, userId, orgId), 200),
  );

  return app;
}
