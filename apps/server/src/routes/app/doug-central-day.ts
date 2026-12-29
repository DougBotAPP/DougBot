import {
  bugReportDesk,
  completeDougCentralTask,
  type DougCentralDeps,
  getDougCentralDay,
  hidesBugDesk,
  QUEUE_STATUSES,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { createRouteCache, orgEventType } from "../../http/route-cache";
import { type AppDeps, body, createAppRouter, errors, json, requireSession, sessionRoutes } from "./context";

const tags = ["Doug Central"];
const TaskRef = z.object({ orgId: z.uuid(), id: z.uuid() });
const Day = z
  .object({
    tasks: z.array(
      TaskRef.extend({
        number: z.number().int(),
        title: z.string(),
        status: z.enum(QUEUE_STATUSES),
        priority: z.enum(["low", "normal", "high"]),
        dueDate: z.iso.date().nullable(),
        canComplete: z.boolean(),
      }),
    ),
    events: z.array(
      z.object({
        orgId: z.uuid(),
        id: z.uuid(),
        title: z.string(),
        start: z.iso.datetime(),
        end: z.iso.datetime(),
        allDay: z.boolean(),
      }),
    ),
    unavailable: z.array(z.uuid()),
  })
  .openapi("DougCentralDay");

export function dougCentralDayRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/doug-central/*", requireSession(deps.auth));
  const day: DougCentralDeps = {
    db: deps.db,
    pubsub: deps.adapters.pubsub,
    hidden: (m) => hidesBugDesk(bugReportDesk(deps.config), m),
  };
  const dayCache = createRouteCache({
    ttlMs: 10_000,
    maxEntries: 512,
    maxBytes: 4 * 1024 * 1024,
    pubsub: deps.adapters.pubsub,
    onPubsub(topic, event, cache) {
      if (topic.startsWith("user:")) {
        const [, , userId] = topic.split(":");
        if (userId && (event.type.startsWith("calendar.") || event.type.startsWith("issue."))) {
          cache.invalidateUser(userId);
        }
      } else if (topic.startsWith("org:")) {
        const type = orgEventType(event);
        if (
          type.startsWith("issue.") ||
          type === "issues.changed" ||
          type === "calendar.changed" ||
          type === "membership.revoked" ||
          type === "members.changed" ||
          type === "roles.changed" ||
          type === "org.standing" ||
          type === "org.deleting" ||
          type === "org.reset"
        ) {
          if (typeof event.userId === "string") cache.invalidateUser(event.userId);
          else cache.clear();
        }
      }
    },
  });
  endpoints.get(
    "/doug-central/day",
    {
      summary: "All your open tasks and your events overlapping the local day [from, to)",
      request: { query: z.object({ from: z.iso.datetime(), to: z.iso.datetime() }) },
      responses: { 200: json(Day), ...errors },
    },
    async (c) => {
      const userId = c.get("user").id;
      const { from, to } = c.req.valid("query");
      return dayCache.respond(c, `${userId}:${from}:${to}`, () => getDougCentralDay(day, userId, from, to), {
        userId,
        shouldCache: (v) => v.unavailable.length === 0,
      });
    },
  );
  endpoints.post(
    "/doug-central/tasks/complete",
    {
      summary: "Complete one open task still assigned to you in its workspace",
      request: { body: body(TaskRef) },
      responses: { 200: json(TaskRef), ...errors },
    },
    async (c) => {
      const userId = c.get("user").id;
      try {
        return c.json(await completeDougCentralTask(day, userId, c.req.valid("json")), 200);
      } finally {
        dayCache.invalidateUser(userId);
      }
    },
  );
  return app;
}
