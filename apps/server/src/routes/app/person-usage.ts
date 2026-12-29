import {
  attachmentDisposition,
  getPersonLimits,
  type PersonLimits,
  peopleUsage,
  peopleUsageCsv,
  personUsageDetail,
  raisePersonLimit,
  refuseMoreUsage,
  requestMoreUsage,
  setPersonLimits,
} from "@dougbot/engine";
import { nanoUsdToUsd, usdToNanoUsd } from "@dougbot/providers";
import { z } from "@hono/zod-openapi";
import {
  type AppDeps,
  body,
  described,
  errors,
  OrgParams,
  objectBody,
  organizationRoutes,
  returns,
  scalar,
} from "./context";
import { PromptCache } from "./plan-usage";

const tags = ["Usage"];

const Period = z.object({
  since: z.iso.datetime().optional().openapi({ description: "Default: the start of this month (UTC)." }),
  until: z.iso.datetime().optional().openapi({ description: "Default: now." }),
});
const periodOf = (q: z.infer<typeof Period>) => ({
  ...(q.since ? { since: new Date(q.since) } : {}),
  ...(q.until ? { until: new Date(q.until) } : {}),
});

const Place = z
  .object({
    kind: z.enum(["channel", "private", "hidden", "routine"]).openapi({
      description:
        "`private`: a DM with the agent, never its content; `hidden`: a private channel the viewer isn't in.",
    }),
    channelId: scalar.optionalUuid,
    channelName: scalar.optionalText,
    routineName: scalar.optionalText,
  })
  .openapi("UsagePlace");

const LimitState = z.object({
  percent: scalar.nullableNumber,
  state: z.enum(["none", "ok", "near", "at"]),
  requested: described.boolean("The person asked for more this month and nobody answered yet."),
  reachedAt: scalar.nullableText,
});
const LimitMoney = LimitState.extend({
  monthUsd: scalar.number,
  limitUsd: scalar.nullableNumber,
  limitFrom: z.enum(["raised", "person", "role", "default", "owner", "none"]),
  limitRoleId: scalar.nullableText,
  raiseToUsd: described.nullableNumber("What “Aumentar para US$ X este mês” offers."),
});

const LiveWork = z
  .object({
    personId: scalar.nullableText,
    agentId: scalar.uuid,
    routine: scalar.boolean,
    place: Place,
    title: scalar.nullableText,
    startedAt: scalar.text,
  })
  .openapi("LiveWork");

const PeopleUsage = z
  .object({
    month: scalar.text,
    since: scalar.text,
    until: scalar.text,
    totalUsd: scalar.number,
    plansOnly: described.boolean("Only plans were used: amounts are API equivalents."),
    limitsOn: scalar.boolean,
    cache: PromptCache,
    people: z.array(
      LimitMoney.extend({
        userId: scalar.text,
        name: scalar.text,
        image: scalar.nullableText,
        owner: scalar.boolean,
        roleIds: z.array(scalar.text),
        runs: scalar.number,
        costUsd: scalar.number,
        estimated: scalar.boolean,
        agents: z.array(z.object({ agentId: scalar.uuid, share: scalar.number })),
        caresFor: z.array(scalar.uuid),
        created: scalar.number,
        lastActiveAt: scalar.nullableText,
        cache: PromptCache,
        now: z
          .object({ agentId: scalar.uuid, place: Place, title: scalar.nullableText, startedAt: scalar.text })
          .nullable(),
      }),
    ),
    live: z.array(LiveWork),
  })
  .openapi("PeopleUsage");

const Recent = z
  .object({
    kind: z.enum(["work", "private", "hidden"]),
    agentId: scalar.uuid,
    place: Place.optional(),
    title: z.string().nullable().optional(),
    startedAt: scalar.optionalText,
    minutes: scalar.optionalNumber,
    runs: scalar.optionalNumber,
    lastAt: scalar.optionalText,
    amount: scalar.number,
  })
  .openapi("PersonUsageRecent");

const PersonUsage = z
  .object({
    userId: scalar.text,
    name: scalar.text,
    image: scalar.nullableText,
    roleIds: z.array(scalar.text),
    owner: scalar.boolean,
    money: described.boolean("Amounts are US$; false: percentages of the person's limit."),
    estimated: described.boolean(
      "Some of the period's use was on a plan: that part is priced at the API's list price, which nobody pays.",
    ),
    renewsAt: scalar.text,
    since: scalar.text,
    until: scalar.text,
    limit: z.union([LimitMoney, LimitState]),
    total: scalar.number,
    days: z.array(z.object({ date: scalar.text, agents: z.record(scalar.text, scalar.number) })),
    agents: z.array(z.object({ agentId: scalar.uuid, runs: scalar.number, amount: scalar.number })),
    cache: PromptCache,
    recent: z.array(Recent),
    created: z.array(z.object({ agentId: scalar.uuid, createdAt: scalar.text })),
  })
  .openapi("PersonUsage");

const Limits = z
  .object({
    defaultUsd: z.number().positive().nullable(),
    roles: z
      .record(scalar.text, z.number().positive().nullable())
      .openapi({ description: "A role not here: the default." }),
    people: z.record(scalar.text, z.number().positive().nullable()),
    onLimit: z.enum(["block", "notify"]),
    warn: scalar.boolean,
  })
  .openapi("PersonLimits");

const toUsd = (v: number | null) => (v === null ? null : nanoUsdToUsd(v));
const toNano = (v: number | null) => (v === null ? null : usdToNanoUsd(v));
const mapValues = <A, B>(o: Record<string, A>, f: (v: A) => B) =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, f(v)]));
const limitsView = (l: PersonLimits): z.infer<typeof Limits> => ({
  defaultUsd: toUsd(l.default),
  roles: mapValues(l.roles, toUsd),
  people: mapValues(l.people, toUsd),
  onLimit: l.onLimit,
  warn: l.warn,
});

/**
 * Usage per person (ADR 0141): Uso › Pessoas and its CSV, a person's month, "Seu uso", the monthly limits, and
 * "Pedir mais" with its answers. Money only with `view_usage`; a member reads their own month in percentages.
 */
export function personUsageRoutes(deps: AppDeps) {
  const { db } = deps;
  const notices = { db, pubsub: deps.adapters.pubsub };
  const { app, workspace } = organizationRoutes(deps, tags);

  workspace.get(
    "/usage/people",
    {
      summary: "Each person's AI use in the period, their limit this month and what they do now (view_usage)",
      query: Period,
      responses: returns.ok(PeopleUsage),
    },
    async (c, { orgId }, userId) => c.json(await peopleUsage(db, userId, orgId, periodOf(c.req.valid("query"))), 200),
  );

  workspace.get(
    "/usage/people.csv",
    {
      summary: "One row per person per day: requests, tokens, cost, a plan's API estimate, agents (view_usage)",
      query: Period,
      responses: { 200: { description: "CSV", content: { "text/csv": { schema: scalar.text } } }, ...errors },
    },
    async (c, { orgId }, userId) => {
      const csv = await peopleUsageCsv(db, userId, orgId, periodOf(c.req.valid("query")));
      const day = new Date().toISOString().slice(0, 10);
      return c.body(csv, 200, {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": attachmentDisposition(`usage-per-person-${day}.csv`),
      });
    },
  );

  workspace.get(
    "/usage/people/{userId}",
    {
      summary: "A person's month: limit, use per day by agent, agents, recent work, agents they created",
      description:
        "Anyone's with `view_usage`, in US$; one's own, in percentages. A DM's work is a count, never a title.",
      params: OrgParams.extend({ userId: z.string().min(1) }),
      query: Period,
      responses: returns.ok(PersonUsage),
    },
    async (c, { orgId, userId }, viewerId) =>
      c.json(await personUsageDetail(db, viewerId, orgId, userId, periodOf(c.req.valid("query"))), 200),
  );

  workspace.get(
    "/usage/limits",
    {
      summary: "The monthly AI limits per person: the default, per role and per person (view_usage)",
      responses: returns.ok(Limits),
    },
    async (c, { orgId }, userId) => c.json(limitsView(await getPersonLimits(db, userId, orgId)), 200),
  );

  workspace.put(
    "/usage/limits",
    {
      summary: "Saves the monthly AI limits per person (configure and view_usage); audited",
      body: body(Limits),
      responses: returns.ok(Limits),
    },
    async (c, { orgId }, userId) => {
      const input = c.req.valid("json");
      const saved = await setPersonLimits(db, userId, orgId, {
        default: toNano(input.defaultUsd),
        roles: mapValues(input.roles, toNano),
        people: mapValues(input.people, toNano),
        onLimit: input.onLimit,
        warn: input.warn,
      });
      return c.json(limitsView(saved), 200);
    },
  );

  workspace.post(
    "/usage/limits/request",
    {
      summary: "“Pedir mais”: the caller, at their limit, asks who decides for more this month",
      responses: returns.object({ requestedAt: scalar.text }),
    },
    async (c, { orgId }, userId) => c.json(await requestMoreUsage(notices, userId, orgId), 200),
  );

  workspace.post(
    "/usage/people/{userId}/raise",
    {
      summary: "Raises a person's limit for this month only (configure and view_usage)",
      params: OrgParams.extend({ userId: z.string().min(1) }),
      body: objectBody({ limitUsd: z.number().positive().max(1_000_000) }),
      responses: returns.done,
    },
    async (c, { orgId, userId }, viewerId) => {
      await raisePersonLimit(notices, viewerId, orgId, userId, usdToNanoUsd(c.req.valid("json").limitUsd));
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/usage/people/{userId}/refuse",
    {
      summary: "Refuses a person's request for more this month (configure and view_usage)",
      params: OrgParams.extend({ userId: z.string().min(1) }),
      responses: returns.done,
    },
    async (c, { orgId, userId }, viewerId) => {
      await refuseMoreUsage(notices, viewerId, orgId, userId);
      return c.body(null, 204);
    },
  );

  return app;
}
