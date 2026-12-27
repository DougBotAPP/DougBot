import {
  getAgentUsageCapsView,
  getUsageCapsView,
  MAX_CAP_TOKENS,
  MAX_CAP_USD,
  MAX_USAGE_CAP_ALERT_PERCENTS,
  setAgentUsageCaps,
  setUsageCaps,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { createJsonRouteCache, invalidateAfter } from "../../http/w19-route-cache";
import { type AppDeps, body, createAppRouter, errors, json, OrgParams, requireSession, sessionRoutes } from "./context";

const tags = ["Usage"];

const CapLimitsSchema = z
  .object({
    dailyUsd: z.number().finite().min(0).max(MAX_CAP_USD).nullish(),
    monthlyUsd: z.number().finite().min(0).max(MAX_CAP_USD).nullish(),
    dailyTokens: z.number().int().min(0).max(MAX_CAP_TOKENS).nullish(),
    monthlyTokens: z.number().int().min(0).max(MAX_CAP_TOKENS).nullish(),
  })
  .strict()
  .openapi("UsageCapLimits");

const CapLimitsOutput = z.object({
  dailyUsd: z.number().optional(),
  monthlyUsd: z.number().optional(),
  dailyTokens: z.number().optional(),
  monthlyTokens: z.number().optional(),
});

const CapStateSchema = z
  .object({
    id: z.string(),
    scope: z.enum(["workspace", "agent"]),
    agentId: z.string().nullable(),
    period: z.enum(["day", "month"]),
    periodKey: z.string(),
    unit: z.enum(["usd", "tokens"]),
    used: z.number(),
    limit: z.number(),
    percent: z.number(),
    warn: z.boolean(),
    reached: z.boolean(),
    resetsAt: z.string(),
  })
  .openapi("UsageCapState");

const BucketSchema = z.object({
  today: z.object({ usd: z.number().optional(), tokens: z.number() }),
  month: z.object({ usd: z.number().optional(), tokens: z.number() }),
});

const AlertPercentsSchema = z
  .array(z.number().int().min(1).max(99))
  .max(MAX_USAGE_CAP_ALERT_PERCENTS)
  .openapi({ description: "Sorted unique alert percentage thresholds in 1..99 (max 5)." });

const UsageCapsViewSchema = z
  .object({
    stops: z.enum(["unattended", "everything"]),
    money: z.boolean(),
    canEdit: z.boolean(),
    alertPercents: z.array(z.number().int().min(1).max(99)),
    workspace: CapLimitsOutput,
    agents: z.record(z.string(), CapLimitsOutput),
    totals: BucketSchema,
    agentTotals: z.record(z.string(), BucketSchema),
    states: z.array(CapStateSchema),
    blockedUnattended: CapStateSchema.nullable(),
    blockedEverything: CapStateSchema.nullable(),
  })
  .openapi("UsageCapsView");

const AgentUsageCapsViewSchema = z
  .object({
    agentId: z.uuid(),
    stops: z.enum(["unattended", "everything"]),
    money: z.boolean(),
    canEdit: z.boolean(),
    alertPercents: z.array(z.number().int().min(1).max(99)),
    limits: CapLimitsOutput,
    totals: BucketSchema,
    states: z.array(CapStateSchema),
    workspaceBlocking: CapStateSchema.nullable(),
    blockedUnattended: CapStateSchema.nullable(),
    blockedEverything: CapStateSchema.nullable(),
  })
  .openapi("AgentUsageCapsView");

const SetUsageCapsBody = z
  .object({
    stops: z.enum(["unattended", "everything"]).optional(),
    workspace: CapLimitsSchema.optional(),
    agents: z.record(z.string(), CapLimitsSchema).optional(),
    alertPercents: AlertPercentsSchema.nullish(),
  })
  .strict();

const AgentParams = OrgParams.extend({ agentId: z.uuid() });

/**
 * Daily and monthly usage caps in USD or tokens, per workspace and per agent (docs/adr/doug-0134-usage-caps.md).
 * Any member may read non-monetary token caps; USD values and editing require `configure` + `view_usage`.
 */
export function usageCapsRoutes(deps: AppDeps) {
  const { db } = deps;
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/organizations/*", requireSession(deps.auth));
  const cache = createJsonRouteCache({
    ttlMs: 15_000,
    maxEntries: 512,
    etag: false,
    pubsub: deps.adapters.pubsub,
    invalidatedBy: { org: true },
  });
  const mutate = <T>(orgId: string, run: () => Promise<T>) => invalidateAfter(run, () => cache.invalidateOrg(orgId));

  endpoints.get(
    "/organizations/{orgId}/usage/caps",
    {
      summary: "Workspace and agent daily/monthly usage caps and current UTC progress",
      request: { params: OrgParams },
      responses: { 200: json(UsageCapsViewSchema), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const userId = c.get("user").id;
      return cache.respond(c, `${orgId}:${userId}:usage-caps`, () => getUsageCapsView(db, userId, orgId));
    },
  );

  endpoints.put(
    "/organizations/{orgId}/usage/caps",
    {
      summary: "Configure workspace daily/monthly usage caps and enforcement mode",
      request: { params: OrgParams, body: body(SetUsageCapsBody) },
      responses: { 200: json(UsageCapsViewSchema), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      return c.json(await mutate(orgId, () => setUsageCaps(db, c.get("user").id, orgId, c.req.valid("json"))), 200);
    },
  );

  endpoints.get(
    "/organizations/{orgId}/agents/{agentId}/usage/caps",
    {
      summary: "One agent's daily/monthly usage caps and current UTC progress",
      request: { params: AgentParams },
      responses: { 200: json(AgentUsageCapsViewSchema), ...errors },
    },
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      const userId = c.get("user").id;
      return cache.respond(c, `${orgId}:${userId}:agent-usage-caps:${agentId}`, () =>
        getAgentUsageCapsView(db, userId, orgId, agentId),
      );
    },
  );

  endpoints.put(
    "/organizations/{orgId}/agents/{agentId}/usage/caps",
    {
      summary: "Configure an agent's daily/monthly usage caps",
      request: { params: AgentParams, body: body(CapLimitsSchema) },
      responses: { 200: json(AgentUsageCapsViewSchema), ...errors },
    },
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      return c.json(
        await mutate(orgId, () => setAgentUsageCaps(db, c.get("user").id, orgId, agentId, c.req.valid("json"))),
        200,
      );
    },
  );

  return app;
}
