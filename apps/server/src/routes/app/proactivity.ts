import { actOnInitiative, getProactivity, updateProactivity } from "@dougbot/engine";
import { PROACTIVE_SOURCES, PROACTIVE_TOPICS } from "@dougbot/ui/proactivity";
import { createRoute, z } from "@hono/zod-openapi";
import { type AppDeps, body, createAppRouter, OrgParams, requireSession, returns, scalar, security } from "./context";

const Topic = z.enum(PROACTIVE_TOPICS);
const Hour = z.number().int().min(0).max(23);
const Prefs = z.strictObject({
  enabled: scalar.boolean,
  topics: z.record(Topic, z.enum(["instant", "digest", "off"])),
  sources: z
    .array(z.enum(PROACTIVE_SOURCES))
    .max(PROACTIVE_SOURCES.length)
    .refine((sources) => new Set(sources).size === sources.length),
  startHour: Hour,
  endHour: Hour,
  dailyLimit: z.number().int().min(1).max(20),
  allowUrgent: scalar.boolean,
  quietMeetings: scalar.boolean,
  learning: scalar.boolean,
});
const Patch = Prefs.partial().extend({ declineReview: scalar.optionalUuid, resetLearning: scalar.optionalBoolean });

const DateTime = z.iso.datetime({ offset: true });
const Action = z.discriminatedUnion("action", [
  z.strictObject({
    id: scalar.uuid,
    action: z.literal("snooze"),
    until: DateTime.refine((value) => Date.parse(value) > Date.now()),
  }),
  z.strictObject({
    id: scalar.uuid,
    action: z.enum(["resolve", "dismiss", "resume", "pause", "accept"]),
  }),
]);

const View = z
  .object({
    prefs: Prefs,
    declinedReviews: z.array(scalar.uuid).optional(),
    items: z.array(
      z.object({
        id: scalar.uuid,
        agentId: scalar.uuid,
        agentName: scalar.text,
        topic: Topic,
        text: scalar.text,
        channelId: scalar.nullableUuid,
        messageId: scalar.nullableUuid,
        status: z.enum(["open", "paused", "snoozed", "digest"]),
        until: DateTime.nullable(),
        createdAt: DateTime,
      }),
    ),
    stats: z.object({
      sent: scalar.integer,
      accepted: scalar.integer,
      dismissed: scalar.integer,
      ignored: scalar.integer,
      snoozed: scalar.integer,
      costUsd: scalar.number,
    }),
  })
  .openapi("ProactivityView");

const path = "/organizations/{orgId}/me/proactivity";
const common = { tags: ["Notifications"], security, responses: returns.ok(View) };

export function proactivityRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));

  app.openapi(
    createRoute({
      ...common,
      method: "get",
      path,
      summary: "Read my proactivity settings, initiatives and statistics in this workspace",
      request: { params: OrgParams },
    }),
    async (c) => c.json(await getProactivity(deps.db, c.get("user").id, c.req.valid("param").orgId), 200),
  );

  app.openapi(
    createRoute({
      ...common,
      method: "patch",
      path,
      summary: "Update my proactivity settings or reset what agents learned from my responses",
      request: { params: OrgParams, body: body(Patch) },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      return c.json(await updateProactivity(deps.db, c.get("user").id, orgId, c.req.valid("json")), 200);
    },
  );

  app.openapi(
    createRoute({
      ...common,
      method: "post",
      path: `${path}/actions`,
      summary: "Respond to one of my initiatives",
      request: { params: OrgParams, body: body(Action) },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      return c.json(await actOnInitiative(deps.db, c.get("user").id, orgId, c.req.valid("json")), 200);
    },
  );

  return app;
}
