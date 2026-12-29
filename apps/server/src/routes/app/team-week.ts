import {
  actOnTeamWeek,
  getLodiPrefs,
  LODI_SWITCHES,
  liveLodiSwitches,
  type RoutineDeps,
  setLodiPrefs,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import {
  type AppDeps,
  body,
  described,
  hookConfig,
  OrgParams,
  organizationRoutes,
  returns,
  routineConnectorDeps,
  scalar,
} from "./context";

const tags = ["Right hand"];

const hour = z.number().int().min(0).max(23);
const legacy = "For app builds from before the day's and the week's cards were told apart.";

/** What I let the right hand do for me by itself (`right-hand-prefs.ts`). */
const TeamWeekSaved = z.object({
  weekOff: described.boolean("Semana da equipe, an administrator's weekly card, stopped."),
  day: z.number().int().min(0).max(6).openapi({ description: "The weekly card's day. 0 = Sunday." }),
  weekHour: hour.openapi({ description: "The weekly card's hour, in `timezone`." }),
  dayOff: described.boolean("Resumo do dia, everyone's daily card, stopped."),
  dayHour: hour.openapi({ description: "The daily card's hour, in `dayTimezone`." }),
  digestOff: described.boolean("The summary of approvals waiting on me, stopped."),
  remindOff: described.boolean("Reminders of what the right hand and I agreed on, stopped."),
  off: z.boolean().openapi({
    description: `${legacy} Read: nothing comes. Written true: stops both cards. Written false: starts the one card that build draws (the weekly for an administrator, the daily for anyone else).`,
  }),
  daily: z.boolean().openapi({
    description: `${legacy} Read: the daily card comes alone. Written true: the daily card in place of the weekly.`,
  }),
  hour: hour.openapi({ description: `${legacy} The hour of the card that build shows.` }),
});

const TeamWeekPrefs = TeamWeekSaved.extend({
  timezone: described.text("The workspace's time zone, which `day` and `weekHour` are in."),
  dayTimezone: described.text("My own time zone, else the workspace's: `dayHour` is in it."),
  switches: z.array(z.enum(LODI_SWITCHES)).openapi({
    description:
      "Read only: the other things the right hand does by itself on this server, each with a switch to show. `digest` and `reminders` are mine (`digestOff`, `remindOff`), `teamWatch` and `welcomePeople` the workspace's (its settings).",
  }),
}).openapi("TeamWeekPrefs");

// Each member takes its own keys and no other: a row sent with `dismiss` would otherwise be read as the whole card's.
const TeamWeekAct = z
  .union([
    z
      .object({
        rowId: z.string().min(1).max(200),
        text: z.string().max(2000).optional().openapi({
          description: "`unanswered` and `stalled`: the person's message, in their words.",
        }),
        skip: z.literal(true).optional().openapi({
          description:
            "Puts this one suggestion away and leaves the card: `retire` and `model` are refused for every administrator, `unanswered` is muted for me.",
        }),
      })
      .strict(),
    z.object({ dismiss: z.literal(true) }).strict(),
  ])
  .openapi("TeamWeekAct");

/**
 * What Lodi does for me by itself (ADR 0137 §9): my daily and weekly cards' hours, or off, its other switches of mine,
 * and a row of my card applied as me ("Criar rotina", asking Lodi for an agent, telling a task's agent to go on) or
 * "Agora não".
 */
export function teamWeekRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);
  const routines: RoutineDeps = {
    db,
    pubsub: adapters.pubsub,
    context: deps.extras?.context,
    mail: adapters.mail,
    hooks: hookConfig(deps.config),
    connectors: routineConnectorDeps(deps),
  };

  workspace.get(
    "/team-week",
    {
      summary: "When my daily and weekly cards come, or that they are off",
      responses: returns.ok(TeamWeekPrefs),
    },
    async (c, { orgId }, userId) =>
      c.json({ ...(await getLodiPrefs(db, orgId, userId)), switches: liveLodiSwitches() }, 200),
  );

  workspace.put(
    "/team-week",
    {
      summary: "Move my daily or weekly card, stop it or start it again",
      body: body(TeamWeekSaved.partial()),
      responses: returns.ok(TeamWeekPrefs),
    },
    async (c, { orgId }, userId) =>
      c.json(
        {
          ...(await setLodiPrefs(db, orgId, userId, c.req.valid("json"))),
          switches: liveLodiSwitches(),
        },
        200,
      ),
  );

  workspace.post(
    "/team-week/{messageId}",
    {
      summary: "Apply a row of my daily or weekly card, put that row away, or put the card away",
      params: OrgParams.extend({ messageId: scalar.uuid }),
      body: body(TeamWeekAct),
      responses: returns.done,
    },
    async (c, { orgId, messageId }, userId) => {
      await actOnTeamWeek(routines, userId, orgId, messageId, c.req.valid("json"));
      return c.body(null, 204);
    },
  );

  return app;
}
