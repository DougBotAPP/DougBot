import {
  bugReportDesk,
  completeDougCentralTask,
  type DougCentralDeps,
  getDougCentralDay,
  hidesBugDesk,
  QUEUE_STATUSES,
} from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { type AppDeps, body, createAppRouter, errors, json, requireSession, security } from "./context";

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
  app.use("/doug-central/*", requireSession(deps.auth));
  const day: DougCentralDeps = {
    db: deps.db,
    pubsub: deps.adapters.pubsub,
    hidden: (m) => hidesBugDesk(bugReportDesk(deps.config), m),
  };
  app.openapi(
    createRoute({
      method: "get",
      path: "/doug-central/day",
      tags,
      security,
      summary: "All your open tasks and your events overlapping the local day [from, to)",
      request: { query: z.object({ from: z.iso.datetime(), to: z.iso.datetime() }) },
      responses: { 200: json(Day), ...errors },
    }),
    async (c) => {
      const { from, to } = c.req.valid("query");
      return c.json(await getDougCentralDay(day, c.get("user").id, from, to), 200);
    },
  );
  app.openapi(
    createRoute({
      method: "post",
      path: "/doug-central/tasks/complete",
      tags,
      security,
      summary: "Complete one open task still assigned to you in its workspace",
      request: { body: body(TaskRef) },
      responses: { 200: json(TaskRef), ...errors },
    }),
    async (c) => c.json(await completeDougCentralTask(day, c.get("user").id, c.req.valid("json")), 200),
  );
  return app;
}
