import { listWaiting, NOTIFICATION_KINDS } from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import {
  type AppDeps,
  createAppRouter,
  described,
  OrgParams,
  requireSession,
  returns,
  scalar,
  security,
} from "./context";
import { NotificationSource } from "./notifications";

const WaitingItem = z
  .object({
    id: described.uuid("Its inbox row (`/notifications/{id}`): done, snooze and open act on it."),
    kind: z.enum(NOTIFICATION_KINDS),
    asker: z.object({ type: z.enum(["user", "agent"]), id: scalar.text }).nullable(),
    source: NotificationSource,
    question: described.text("What is asked, in one line."),
    detail: described.optionalText("`routine_alert`: why it matters, in the agent's words (doug-0165)."),
    dueAt: described.optionalText("`routine_alert`: when it must be dealt with, when it has a deadline."),
    card: z
      .record(scalar.text, z.unknown())
      .optional()
      .openapi({ description: "`routine_alert`: structured ready-to-decide visual card payload." }),
    reply: z
      .object({
        text: scalar.text,
        at: scalar.text,
        messageId: scalar.text,
        channelId: scalar.text,
      })
      .optional()
      .openapi({ description: "`routine_alert`: the person's latest reply sent to the agent's DM." }),
    since: scalar.text,
  })
  .openapi("WaitingItem");

/**
 * "Esperando você" (ADR 0172): what waits on the person in a workspace, oldest first. A view of the inbox's waiting
 * rows, so it changes with the same user events (`notification.upserted`, `notification.removed`,
 * `notification.counts`).
 */
export function waitingRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/waiting",
      tags: ["Notifications"],
      security,
      summary: "Everything waiting on me: questions, approvals and requests, oldest first (at most 100)",
      request: {
        params: OrgParams,
        query: z.object({
          channelId: described.optionalUuid("Only what was asked in this conversation."),
        }),
      },
      responses: returns.object({ items: z.array(WaitingItem), count: scalar.integer }),
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const waiting = await listWaiting(
        { db: deps.db, pubsub: deps.adapters.pubsub },
        c.get("user").id,
        orgId,
        c.req.valid("query"),
      );
      return c.json(waiting, 200);
    },
  );

  return app;
}
