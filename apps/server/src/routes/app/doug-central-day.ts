import {
  bugReportDesk,
  completeDougCentralTask,
  type DougCentralDeps,
  getDougCentralDay,
  hidesBugDesk,
  QUEUE_STATUSES,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, body, createAppRouter, requireSession, returns, scalar, sessionRoutes } from "./context";

const tags = ["Doug Central"];
const TaskRef = z.object({ orgId: scalar.uuid, id: scalar.uuid });
const Day = z
  .object({
    tasks: z.array(
      TaskRef.extend({
        number: scalar.integer,
        title: scalar.text,
        status: z.enum(QUEUE_STATUSES),
        priority: z.enum(["low", "normal", "high"]),
        dueDate: z.iso.date().nullable(),
        canComplete: scalar.boolean,
      }),
    ),
    events: z.array(
      z.object({
        orgId: scalar.uuid,
        id: scalar.uuid,
        title: scalar.text,
        start: z.iso.datetime(),
        end: z.iso.datetime(),
        allDay: scalar.boolean,
      }),
    ),
    unavailable: z.array(scalar.uuid),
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
  endpoints.get(
    "/doug-central/day",
    {
      summary: "All your open tasks and your events overlapping the local day [from, to)",
      request: { query: z.object({ from: z.iso.datetime(), to: z.iso.datetime() }) },
      responses: returns.ok(Day),
    },
    async (c) => {
      const { from, to } = c.req.valid("query");
      return c.json(await getDougCentralDay(day, c.get("user").id, from, to), 200);
    },
  );
  endpoints.post(
    "/doug-central/tasks/complete",
    {
      summary: "Complete one open task still assigned to you in its workspace",
      request: { body: body(TaskRef) },
      responses: returns.ok(TaskRef),
    },
    async (c) => c.json(await completeDougCentralTask(day, c.get("user").id, c.req.valid("json")), 200),
  );
  return app;
}
