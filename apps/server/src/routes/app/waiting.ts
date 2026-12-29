import { listWaiting, NOTIFICATION_KINDS, requirePermission } from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { createRouteCache, orgEventType } from "../../http/route-cache";
import { type AppDeps, createAppRouter, errors, json, OrgParams, requireSession, security } from "./context";
import { NotificationSource } from "./notifications";

const WaitingItem = z
  .object({
    id: z.uuid().openapi({ description: "Its inbox row (`/notifications/{id}`): done, snooze and open act on it." }),
    kind: z.enum(NOTIFICATION_KINDS),
    asker: z.object({ type: z.enum(["user", "agent"]), id: z.string() }).nullable(),
    source: NotificationSource,
    question: z.string().openapi({ description: "What is asked, in one line." }),
    detail: z
      .string()
      .optional()
      .openapi({ description: "`routine_alert`: why it matters, in the agent's words (doug-0165)." }),
    dueAt: z
      .string()
      .optional()
      .openapi({ description: "`routine_alert`: when it must be dealt with, when it has a deadline." }),
    card: z
      .record(z.string(), z.unknown())
      .optional()
      .openapi({ description: "`routine_alert`: structured ready-to-decide visual card payload." }),
    reply: z
      .object({
        text: z.string(),
        at: z.string(),
        messageId: z.string(),
        channelId: z.string(),
      })
      .optional()
      .openapi({ description: "`routine_alert`: the person's latest reply sent to the agent's DM." }),
    since: z.string(),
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
  const waitingCache = createRouteCache({
    ttlMs: 10_000,
    maxEntries: 1024,
    maxBytes: 8 * 1024 * 1024,
    pubsub: deps.adapters.pubsub,
    onPubsub(topic, event, cache) {
      if (topic.startsWith("user:")) {
        const [, orgId, userId] = topic.split(":");
        if (
          orgId &&
          userId &&
          (event.type.startsWith("notification.") ||
            event.type === "channel.member_removed" ||
            event.type === "channel.member_added")
        ) {
          cache.invalidateOrgUser(orgId, userId);
        }
      } else if (topic.startsWith("org:")) {
        const orgId = topic.slice(4);
        const type = orgEventType(event);
        if (type === "channel.archived" || type === "channels.changed") {
          cache.invalidateOrg(orgId);
        }
      }
    },
  });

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
          channelId: z.uuid().optional().openapi({ description: "Only what was asked in this conversation." }),
        }),
      },
      responses: { 200: json(z.object({ items: z.array(WaitingItem), count: z.number().int() })), ...errors },
    }),
    async (c) => {
      const userId = c.get("user").id;
      const { orgId } = c.req.valid("param");
      const query = c.req.valid("query");
      return waitingCache.respond(
        c,
        `${orgId}:${userId}:${query.channelId ?? ""}`,
        () => listWaiting({ db: deps.db, pubsub: deps.adapters.pubsub }, userId, orgId, query),
        {
          orgId,
          userId,
          authorize: async () => {
            await requirePermission(deps.db, userId, orgId, "read");
          },
        },
      );
    },
  );

  return app;
}
