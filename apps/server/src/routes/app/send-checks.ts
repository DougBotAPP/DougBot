import { checkLinksAsRecipient, checkPromise, ForbiddenError, getMembership, LINK_CHECK_LIMITS } from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, OrgParams, objectBody, organizationRoutes, returns, scalar } from "./context";

const tags = ["Chat"];

const LinkCheck = z
  .object({
    url: scalar.text,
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
          day: scalar.text,
          tasks: scalar.integer,
          cards: scalar.integer,
          meetings: scalar.integer,
        }),
        z.object({ kind: z.literal("meeting"), day: scalar.text, title: scalar.text, until: scalar.text }),
      ])
      .nullable(),
    alternative: z.object({ day: scalar.text, time: scalar.optionalText }).nullable(),
  })
  .openapi("PromiseVerdict");

/**
 * Checks a message gets before it leaves, for the person writing it alone: its links opened as whoever reads it would
 * (`link-check.ts`, "Na pele do cliente") and a deadline being typed against their own commitments
 * (`promise-check.ts`, "Antes de você prometer"). Neither sends, stores or tells anyone anything.
 */
export function sendCheckRoutes(deps: AppDeps) {
  const { app, workspace } = organizationRoutes(deps, tags);

  workspace.post(
    "/channels/{channelId}/links/check",
    {
      summary: "Open a draft's links as its recipients would",
      description:
        "Each link as the others in this conversation would open it: a file of this workspace by the app's own rules for each of them, any other https link with no cookie, session or key of the author's, through the public-address guard (never a private network). Only for someone who reads the conversation.",
      params: OrgParams.extend({ channelId: scalar.uuid }),
      body: objectBody({ urls: z.array(z.string().max(2048)).min(1).max(LINK_CHECK_LIMITS.urls) }),
      responses: returns.object({ links: z.array(LinkCheck) }),
    },
    async (c, { orgId, channelId }, viewerId) => {
      const { urls } = c.req.valid("json");
      const links = await checkLinksAsRecipient(
        { db: deps.db, publicUrl: deps.config.PUBLIC_URL },
        { orgId, userId: viewerId, channelId, urls },
      );
      return c.json({ links }, 200);
    },
  );

  workspace.post(
    "/promise-check",
    {
      summary: "A deadline against my own commitments",
      description:
        "Whether the day (and hour) being promised is already full of my own open tasks, board cards and calendar meetings, and one quieter moment to promise instead. Reads only the caller's own commitments.",
      body: objectBody({
        day: PromiseDay,
        time: z
          .string()
          .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
          .nullish(),
        timezone: z.string().min(1).max(64),
      }),
      responses: returns.ok(PromiseVerdict),
    },
    async (c, { orgId }, userId) => {
      const input = c.req.valid("json");

      if (!(await getMembership(deps.db, userId, orgId))) throw new ForbiddenError();
      return c.json(await checkPromise(deps.db, { orgId, userId, ...input }), 200);
    },
  );

  return app;
}
