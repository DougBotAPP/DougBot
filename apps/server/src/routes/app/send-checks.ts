import { checkLinksAsRecipient, checkPromise, ForbiddenError, getMembership, LINK_CHECK_LIMITS } from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, body, createAppRouter, errors, json, OrgParams, requireSession, sessionRoutes } from "./context";

const tags = ["Chat"];

const LinkCheck = z
  .object({
    url: z.string(),
    verdict: z.enum(["open", "asks_access", "broken", "unchecked"]),
    blocked: z.number().int().positive().optional(),
  })
  .openapi("LinkCheck");

const PromiseDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const PromiseVerdict = z
  .object({
    conflict: z
      .discriminatedUnion("kind", [
        z.object({
          kind: z.literal("busy_day"),
          day: z.string(),
          tasks: z.number().int(),
          cards: z.number().int(),
          meetings: z.number().int(),
        }),
        z.object({ kind: z.literal("meeting"), day: z.string(), title: z.string(), until: z.string() }),
      ])
      .nullable(),
    alternative: z.object({ day: z.string(), time: z.string().optional() }).nullable(),
  })
  .openapi("PromiseVerdict");

/**
 * Checks a message gets before it leaves, for the person writing it alone: its links opened as whoever reads it would
 * (`link-check.ts`, "Na pele do cliente") and a deadline being typed against their own commitments
 * (`promise-check.ts`, "Antes de você prometer"). Neither sends, stores or tells anyone anything.
 */
export function sendCheckRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/organizations/*", requireSession(deps.auth));

  endpoints.post(
    "/organizations/{orgId}/channels/{channelId}/links/check",
    {
      summary: "Open a draft's links as its recipients would",
      description:
        "Each link as the others in this conversation would open it: a file of this workspace by the app's own rules for each of them, any other https link with no cookie, session or key of the author's, through the public-address guard (never a private network). Only for someone who reads the conversation.",
      request: {
        params: OrgParams.extend({ channelId: z.uuid() }),
        body: body(z.object({ urls: z.array(z.string().max(2048)).min(1).max(LINK_CHECK_LIMITS.urls) })),
      },
      responses: { 200: json(z.object({ links: z.array(LinkCheck) })), ...errors },
    },
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      const { urls } = c.req.valid("json");
      const links = await checkLinksAsRecipient(
        { db: deps.db, publicUrl: deps.config.PUBLIC_URL },
        { orgId, userId: c.get("user").id, channelId, urls },
      );
      return c.json({ links }, 200);
    },
  );

  endpoints.post(
    "/organizations/{orgId}/promise-check",
    {
      summary: "A deadline against my own commitments",
      description:
        "Whether the day (and hour) being promised is already full of my own open tasks, board cards and calendar meetings, and one quieter moment to promise instead. Reads only the caller's own commitments.",
      request: {
        params: OrgParams,
        body: body(
          z.object({
            day: PromiseDay,
            time: z
              .string()
              .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
              .nullish(),
            timezone: z.string().min(1).max(64),
          }),
        ),
      },
      responses: { 200: json(PromiseVerdict), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const input = c.req.valid("json");
      const userId = c.get("user").id;
      const [memberRes, verdictRes] = await Promise.allSettled([
        getMembership(deps.db, userId, orgId),
        checkPromise(deps.db, { orgId, userId, ...input }),
      ]);
      if (memberRes.status === "rejected") throw memberRes.reason;
      if (!memberRes.value) throw new ForbiddenError();
      if (verdictRes.status === "rejected") throw verdictRes.reason;
      return c.json(verdictRes.value, 200);
    },
  );

  return app;
}
