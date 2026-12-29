import { actOnInitiative, getProactivity, updateProactivity } from "@dougbot/engine";
import { PROACTIVE_SOURCES, PROACTIVE_TOPICS } from "@dougbot/ui/proactivity";
import { createRoute, z } from "@hono/zod-openapi";
import { createRouteCache } from "../../http/w20-route-cache";
import { type AppDeps, body, createAppRouter, errors, json, OrgParams, requireSession, security } from "./context";

const Topic = z.enum(PROACTIVE_TOPICS);
const Hour = z.number().int().min(0).max(23);
const Prefs = z.strictObject({
  enabled: z.boolean(),
  topics: z.record(Topic, z.enum(["instant", "digest", "off"])),
  sources: z
    .array(z.enum(PROACTIVE_SOURCES))
    .max(PROACTIVE_SOURCES.length)
    .refine((sources) => new Set(sources).size === sources.length),
  startHour: Hour,
  endHour: Hour,
  dailyLimit: z.number().int().min(1).max(20),
  allowUrgent: z.boolean(),
  quietMeetings: z.boolean(),
  learning: z.boolean(),
});
const Patch = Prefs.partial().extend({ declineReview: z.uuid().optional(), resetLearning: z.boolean().optional() });

const DateTime = z.iso.datetime({ offset: true });
const Action = z.discriminatedUnion("action", [
  z.strictObject({
    id: z.uuid(),
    action: z.literal("snooze"),
    until: DateTime.refine((value) => Date.parse(value) > Date.now()),
  }),
  z.strictObject({
    id: z.uuid(),
    action: z.enum(["resolve", "dismiss", "resume", "pause", "accept"]),
  }),
]);

const View = z
  .object({
    prefs: Prefs,
    declinedReviews: z.array(z.uuid()).optional(),
    items: z.array(
      z.object({
        id: z.uuid(),
        agentId: z.uuid(),
        agentName: z.string(),
        topic: Topic,
        text: z.string(),
        channelId: z.uuid().nullable(),
        messageId: z.uuid().nullable(),
        status: z.enum(["open", "paused", "snoozed", "digest"]),
        until: DateTime.nullable(),
        createdAt: DateTime,
      }),
    ),
    stats: z.object({
      sent: z.number().int(),
      accepted: z.number().int(),
      dismissed: z.number().int(),
      ignored: z.number().int(),
      snoozed: z.number().int(),
      costUsd: z.number(),
    }),
  })
  .openapi("ProactivityView");

const path = "/organizations/{orgId}/me/proactivity";
const common = { tags: ["Notifications"], security, responses: { 200: json(View), ...errors } };

export function proactivityRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));
  const cache = createRouteCache<Awaited<ReturnType<typeof getProactivity>>>({
    prefix: "pro",
    ttlMs: 15_000,
    max: 1024,
    pubsub: deps.adapters.pubsub,
    onPublish: (topic, event, target) => {
      if (!topic.startsWith("user:")) return;
      const type = typeof event.type === "string" ? event.type : "";
      if (/(?:^|[._])(?:delta|draft|typing|pointer|frame)$/.test(type)) return;
      const [, orgId, userId] = topic.split(":");
      if (orgId && userId) target.invalidate(`${orgId}:${userId}`);
    },
  });

  app.openapi(
    createRoute({
      ...common,
      method: "get",
      path,
      summary: "Read my proactivity settings, initiatives and statistics in this workspace",
      request: { params: OrgParams },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const userId = c.get("user").id;
      return cache.respond(c, `${orgId}:${userId}`, () => getProactivity(deps.db, userId, orgId));
    },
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
      const userId = c.get("user").id;
      try {
        return c.json(await updateProactivity(deps.db, userId, orgId, c.req.valid("json")), 200);
      } finally {
        cache.invalidate(`${orgId}:${userId}`);
      }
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
      const userId = c.get("user").id;
      try {
        return c.json(await actOnInitiative(deps.db, userId, orgId, c.req.valid("json")), 200);
      } finally {
        cache.invalidate(`${orgId}:${userId}`);
      }
    },
  );

  return app;
}
