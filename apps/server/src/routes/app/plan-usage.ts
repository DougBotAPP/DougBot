import {
  agentPlanUsage,
  orgPlanUsage,
  requirePermission,
  returnRatesSchema,
  setReturnRates,
  workResults,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { createRouteCache, orgEventType } from "../../http/route-cache";
import { type AppDeps, body, createAppRouter, errors, json, OrgParams, requireSession, sessionRoutes } from "./context";
import { AccountKind, PlanUsage, PlanWindow } from "./schemas";

const tags = ["Usage"];

const PlanAccountInfo = z.object({
  key: z
    .string()
    .openapi({ description: "`machineId:kind:accountId`, or `…:computer` for the computer's own sign-in." }),
  machineId: z.uuid(),
  machineName: z.string(),
  kind: AccountKind,
  accountId: z.uuid().nullable().openapi({ description: "Null: the computer's own sign-in." }),
  label: z.string().nullable().openapi({ description: "Null for the computer's own sign-in." }),
  plan: z.string().nullable(),
  provider: z.string().nullable().openapi({ description: "A key account's coding plan (`zai`, `kimi`…)." }),
  ownerName: z.string().nullable().openapi({
    description: "Whose it is: its owner, or the person who connected the computer for its own sign-in.",
  }),
  mine: z.boolean().openapi({ description: "The caller owns it." }),
  email: z.string().nullable().openapi({ description: "Only for its owner." }),
  signedOut: z.boolean(),
});

const PlanAccountUsage = PlanAccountInfo.extend({
  usage: PlanUsage.extend({
    windows: z.array(
      PlanWindow.extend({
        agents: z
          .array(z.object({ agentId: z.uuid(), name: z.string(), percent: z.number() }))
          .nullable()
          .openapi({
            description:
              "Each agent's estimated part of `usedPercent`: the percent × its API-priced share of the account's use since the window started. Null: a window of unknown length (no estimate).",
          }),
      }),
    ),
  })
    .nullable()
    .openapi({ description: "The plan's windows as last reported; null: not known yet." }),
  agents: z.array(z.object({ agentId: z.uuid(), name: z.string(), tokens: z.number(), now: z.boolean() })),
  monthTokens: z.number(),
  kinds: z
    .array(
      z.object({
        kind: z.enum(["handoffs", "people", "routines"]),
        tokens: z.number(),
        percent: z.number().nullable(),
      }),
    )
    .openapi({
      description:
        "This month's tokens by what they were for: work one agent handed another, people's conversations, routines. `percent`: the kind's estimated part of the window the agents' list splits (the week, else the first with parts); null: none has parts.",
    }),
  hint: z
    .object({ kind: z.literal("handoffs"), agentId: z.uuid() })
    .nullable()
    .openapi({
      description:
        "Handoffs between agents led the week with at least 30 points: the agent that took most of the handed work, which the caller may message.",
    }),
  equivalentUsd: z
    .number()
    .nullable()
    .optional()
    .openapi({ description: "`view_usage` only: what the month's tokens would cost through the API." }),
}).openapi("PlanAccountUsage");

/** How much of the prompts came from the provider's cache (`input` excludes the cache's reads and writes). */
export const PromptCache = z
  .object({
    inputTokens: z.number().openapi({ description: "Fresh input tokens, outside the cache." }),
    cacheReadTokens: z.number(),
    cacheWriteTokens: z.number(),
    totalPromptTokens: z.number().openapi({ description: "`inputTokens + cacheReadTokens + cacheWriteTokens`." }),
    cacheHitRate: z
      .number()
      .nullable()
      .openapi({ description: "`cacheReadTokens / totalPromptTokens`, 0–1; null without prompt tokens." }),
  })
  .openapi("PromptCache");

const OrgCostBreakdown = z
  .object({
    apiEquivalentUsd: z.number().nullable().openapi({
      description: "Estimated API-equivalent USD value of subscription (`billedTo = plan`) usage this month.",
    }),
    subscriptionTokens: z.number(),
    subscriptionCalls: z.number(),
    paidActualUsd: z.number().openapi({ description: "Actual workspace spend (`paidApiUsd + paidCreditsUsd`)." }),
    paidApiUsd: z.number().openapi({ description: "Actual spend on the workspace's own API keys (`billedTo = org`)." }),
    paidCreditsUsd: z
      .number()
      .openapi({ description: "Actual spend on credits/wallet and house AI (`billedTo = wallet | house`)." }),
    platformUsd: z
      .number()
      .optional()
      .openapi({ description: "Platform-billed USD (`billedTo = platform`), when > 0." }),
    paidTokens: z.number(),
    paidCalls: z.number(),
    freeModelsTokens: z
      .number()
      .openapi({ description: "Tokens on zero-cost / free-tier models (`costNanoUsd = 0`)." }),
    freeModelsCalls: z.number(),
  })
  .openapi("OrgCostBreakdown");

const OrgPlanUsage = z
  .object({
    month: z.string().openapi({ description: "`YYYY-MM` (UTC)." }),
    money: z.boolean().openapi({ description: "The caller sees money (`view_usage`)." }),
    accounts: z.array(PlanAccountUsage),
    api: z.array(
      z.object({
        agentId: z.uuid(),
        name: z.string(),
        tokens: z.number(),
        budgetPercent: z.number(),
        costUsd: z.number().optional(),
        budgetUsd: z.number().optional(),
        budgetIsDefault: z.boolean().optional(),
      }),
    ),
    cache: PromptCache.openapi({ description: "The month's prompt cache across every agent." }),
    cacheByAgent: z.array(PromptCache.extend({ agentId: z.uuid(), name: z.string() })),
    cacheByModel: z.array(PromptCache.extend({ model: z.string() })),
    costBreakdown: OrgCostBreakdown.optional().openapi({
      description:
        "`view_usage` only: 4-way separation of API-equivalent, subscriptions, paid actual, and free models.",
    }),
  })
  .openapi("OrgPlanUsage");

const AgentPlanUsage = z
  .object({
    month: z.string(),
    money: z.boolean(),
    tokens: z.number(),
    equivalentUsd: z.number().nullable().optional(),
    sources: z.array(
      z.object({
        key: z
          .string()
          .openapi({ description: "An account's key, `plan:<kind>` (before accounts were recorded) or `api`." }),
        type: z.enum(["plan", "api"]),
        kind: AccountKind.nullable(),
        account: PlanAccountInfo.nullable(),
        removed: z.boolean().openapi({ description: "A plan account that is no longer there." }),
        tokens: z.number(),
        share: z.number().openapi({ description: "Share of the agent's month, 0–100." }),
        lastDay: z.string().nullable(),
        now: z.boolean(),
        equivalentUsd: z.number().nullable().optional(),
        costUsd: z.number().optional(),
        budgetPercent: z.number().optional(),
      }),
    ),
    days: z.array(z.object({ date: z.string(), tokens: z.record(z.string(), z.number()) })),
    current: PlanAccountUsage.nullable(),
    cache: PromptCache,
    cacheByModel: z.array(PromptCache.extend({ model: z.string() })),
  })
  .openapi("AgentPlanUsage");

/**
 * The usage views (ADR 0063): every plan account by computer with the API per
 * agent, and an agent's month by account. Any member; money only with
 * `view_usage`, an account's email only for its owner.
 */
export function planUsageRoutes(deps: AppDeps) {
  const { db } = deps;
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/organizations/*", requireSession(deps.auth));
  const usageCache = createRouteCache({
    ttlMs: 15_000,
    maxEntries: 512,
    maxBytes: 8 * 1024 * 1024,
    pubsub: deps.adapters.pubsub,
    onPubsub(topic, event, cache) {
      if (topic.startsWith("org:")) {
        const orgId = topic.slice(4);
        const type = orgEventType(event);
        if (
          type.startsWith("run.") ||
          type === "agent.status" ||
          type === "agents.changed" ||
          type.startsWith("account.") ||
          type.includes("account") ||
          type.startsWith("machine.") ||
          type === "machines.changed" ||
          type === "credentials.changed" ||
          type === "usage.changed" ||
          type === "issues.changed" ||
          type.startsWith("issue.")
        ) {
          cache.invalidateOrg(orgId);
        }
      } else if (topic.startsWith("user:")) {
        const [, orgId] = topic.split(":");
        if (orgId && (event.type === "ai.limit" || event.type.startsWith("account."))) {
          cache.invalidateOrg(orgId);
        }
      }
    },
  });

  const path = "/organizations/{orgId}/usage/results";
  const rates = z.strictObject(returnRatesSchema.shape).openapi("ReturnRates");
  const results = z
    .object({
      month: z.string(),
      rates: rates.nullable(),
      agents: z.array(
        z.object({
          id: z.uuid().nullable(),
          name: z.string().nullable(),
          tasks: z.number(),
          autonomous: z.number(),
          usd: z.number(),
        }),
      ),
      continuity: z.object({
        resumed: z.number(),
        attention: z.number(),
        events: z.array(
          z.object({
            runId: z.uuid(),
            agent: z.string(),
            at: z.string(),
            state: z.enum(["resumed", "failed", "approval", "waiting", "running"]),
            model: z.string().nullable(),
            channelId: z.uuid().nullable(),
            messageId: z.uuid(),
            durationSeconds: z.number().nullable(),
            task: z.object({ number: z.number(), title: z.string() }).nullable(),
          }),
        ),
      }),
    })
    .openapi("WorkResults");
  endpoints.get(
    path,
    {
      summary: "Current UTC month, tasks by agent, recorded spend and recoveries in conversations the reader can open",
      request: { params: OrgParams },
      responses: { 200: json(results), ...errors },
    },
    async (c) => {
      const userId = c.get("user").id;
      const { orgId } = c.req.valid("param");
      return usageCache.respond(c, `results:${orgId}:${userId}`, () => workResults(db, userId, orgId), {
        orgId,
        userId,
        authorize: async () => {
          await requirePermission(db, userId, orgId, "view_usage");
        },
      });
    },
  );
  endpoints.put(
    path,
    {
      summary: "Set the assumptions used for ROI, with both configure and view_usage",
      request: { params: OrgParams, body: body(rates) },
      responses: { 200: json(rates), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      try {
        return c.json(await setReturnRates(db, c.get("user").id, orgId, c.req.valid("json")), 200);
      } finally {
        usageCache.invalidateOrg(orgId);
      }
    },
  );

  endpoints.get(
    "/organizations/{orgId}/usage/plans",
    {
      summary: "Plan accounts by computer, each window split by agent, and the API per agent this month",
      request: { params: OrgParams },
      responses: { 200: json(OrgPlanUsage), ...errors },
    },
    async (c) => {
      const userId = c.get("user").id;
      const { orgId } = c.req.valid("param");
      return usageCache.respond(c, `plans:${orgId}:${userId}`, () => orgPlanUsage(db, userId, orgId), {
        orgId,
        userId,
        authorize: async () => {
          await requirePermission(db, userId, orgId, "read");
        },
      });
    },
  );

  endpoints.get(
    "/organizations/{orgId}/agents/{agentId}/usage",
    {
      summary: "An agent's month by account and day, and the account it thinks with now",
      request: { params: OrgParams.extend({ agentId: z.uuid() }) },
      responses: { 200: json(AgentPlanUsage), ...errors },
    },
    async (c) => {
      const userId = c.get("user").id;
      const { orgId, agentId } = c.req.valid("param");
      return usageCache.respond(
        c,
        `agent:${orgId}:${userId}:${agentId}`,
        () => agentPlanUsage(db, userId, orgId, agentId),
        {
          orgId,
          userId,
          authorize: async () => {
            await requirePermission(db, userId, orgId, "read");
          },
        },
      );
    },
  );

  return app;
}
