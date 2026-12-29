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
import { type AppDeps, body, OrgParams, organizationRoutes, returns, scalar } from "./context";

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
  dailyUsd: scalar.optionalNumber,
  monthlyUsd: scalar.optionalNumber,
  dailyTokens: scalar.optionalNumber,
  monthlyTokens: scalar.optionalNumber,
});

const CapStateSchema = z
  .object({
    id: scalar.text,
    scope: z.enum(["workspace", "agent"]),
    agentId: scalar.nullableText,
    period: z.enum(["day", "month"]),
    periodKey: scalar.text,
    unit: z.enum(["usd", "tokens"]),
    used: scalar.number,
    limit: scalar.number,
    percent: scalar.number,
    warn: scalar.boolean,
    reached: scalar.boolean,
    resetsAt: scalar.text,
  })
  .openapi("UsageCapState");

const BucketSchema = z.object({
  today: z.object({ usd: scalar.optionalNumber, tokens: scalar.number }),
  month: z.object({ usd: scalar.optionalNumber, tokens: scalar.number }),
});

const AlertPercentsSchema = z
  .array(z.number().int().min(1).max(99))
  .max(MAX_USAGE_CAP_ALERT_PERCENTS)
  .openapi({ description: "Sorted unique alert percentage thresholds in 1..99 (max 5)." });

const UsageCapsViewSchema = z
  .object({
    stops: z.enum(["unattended", "everything"]),
    money: scalar.boolean,
    canEdit: scalar.boolean,
    alertPercents: z.array(z.number().int().min(1).max(99)),
    workspace: CapLimitsOutput,
    agents: z.record(scalar.text, CapLimitsOutput),
    totals: BucketSchema,
    agentTotals: z.record(scalar.text, BucketSchema),
    states: z.array(CapStateSchema),
    blockedUnattended: CapStateSchema.nullable(),
    blockedEverything: CapStateSchema.nullable(),
  })
  .openapi("UsageCapsView");

const AgentUsageCapsViewSchema = z
  .object({
    agentId: scalar.uuid,
    stops: z.enum(["unattended", "everything"]),
    money: scalar.boolean,
    canEdit: scalar.boolean,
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
    agents: z.record(scalar.text, CapLimitsSchema).optional(),
    alertPercents: AlertPercentsSchema.nullish(),
  })
  .strict();

const AgentParams = OrgParams.extend({ agentId: scalar.uuid });

/**
 * Daily and monthly usage caps in USD or tokens, per workspace and per agent (docs/adr/doug-0134-usage-caps.md).
 * Any member may read non-monetary token caps; USD values and editing require `configure` + `view_usage`.
 */
export function usageCapsRoutes(deps: AppDeps) {
  const { db } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);

  workspace.get(
    "/usage/caps",
    {
      summary: "Workspace and agent daily/monthly usage caps and current UTC progress",
      responses: returns.ok(UsageCapsViewSchema),
    },
    async (c, { orgId }, userId) => c.json(await getUsageCapsView(db, userId, orgId), 200),
  );

  workspace.put(
    "/usage/caps",
    {
      summary: "Configure workspace daily/monthly usage caps and enforcement mode",
      body: body(SetUsageCapsBody),
      responses: returns.ok(UsageCapsViewSchema),
    },
    async (c, { orgId }, userId) => c.json(await setUsageCaps(db, userId, orgId, c.req.valid("json")), 200),
  );

  workspace.get(
    "/agents/{agentId}/usage/caps",
    {
      summary: "One agent's daily/monthly usage caps and current UTC progress",
      params: AgentParams,
      responses: returns.ok(AgentUsageCapsViewSchema),
    },
    async (c, { orgId, agentId }, userId) => c.json(await getAgentUsageCapsView(db, userId, orgId, agentId), 200),
  );

  workspace.put(
    "/agents/{agentId}/usage/caps",
    {
      summary: "Configure an agent's daily/monthly usage caps",
      params: AgentParams,
      body: body(CapLimitsSchema),
      responses: returns.ok(AgentUsageCapsViewSchema),
    },
    async (c, { orgId, agentId }, userId) =>
      c.json(await setAgentUsageCaps(db, userId, orgId, agentId, c.req.valid("json")), 200),
  );

  return app;
}
