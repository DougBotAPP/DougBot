import { agentPlanUsage, orgPlanUsage, returnRatesSchema, setReturnRates, workResults } from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, body, described, OrgParams, organizationRoutes, returns, scalar } from "./context";
import { AccountKind, PlanUsage, PlanWindow } from "./schemas";

const tags = ["Usage"];

const PlanAccountInfo = z.object({
  key: described.text("`machineId:kind:accountId`, or `…:computer` for the computer's own sign-in."),
  machineId: scalar.uuid,
  machineName: scalar.text,
  kind: AccountKind,
  accountId: described.nullableUuid("Null: the computer's own sign-in."),
  label: described.nullableText("Null for the computer's own sign-in."),
  plan: scalar.nullableText,
  provider: described.nullableText("A key account's coding plan (`zai`, `kimi`…)."),
  ownerName: described.nullableText(
    "Whose it is: its owner, or the person who connected the computer for its own sign-in.",
  ),
  mine: described.boolean("The caller owns it."),
  email: described.nullableText("Only for its owner."),
  signedOut: scalar.boolean,
});

const PlanAccountUsage = PlanAccountInfo.extend({
  usage: PlanUsage.extend({
    windows: z.array(
      PlanWindow.extend({
        agents: z
          .array(z.object({ agentId: scalar.uuid, name: scalar.text, percent: scalar.number }))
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
  agents: z.array(z.object({ agentId: scalar.uuid, name: scalar.text, tokens: scalar.number, now: scalar.boolean })),
  monthTokens: scalar.number,
  kinds: z
    .array(
      z.object({
        kind: z.enum(["handoffs", "people", "routines"]),
        tokens: scalar.number,
        percent: scalar.nullableNumber,
      }),
    )
    .openapi({
      description:
        "This month's tokens by what they were for: work one agent handed another, people's conversations, routines. `percent`: the kind's estimated part of the window the agents' list splits (the week, else the first with parts); null: none has parts.",
    }),
  hint: z
    .object({ kind: z.literal("handoffs"), agentId: scalar.uuid })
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
    inputTokens: described.number("Fresh input tokens, outside the cache."),
    cacheReadTokens: scalar.number,
    cacheWriteTokens: scalar.number,
    totalPromptTokens: described.number("`inputTokens + cacheReadTokens + cacheWriteTokens`."),
    cacheHitRate: described.nullableNumber("`cacheReadTokens / totalPromptTokens`, 0–1; null without prompt tokens."),
  })
  .openapi("PromptCache");

const OrgCostBreakdown = z
  .object({
    apiEquivalentUsd: described.nullableNumber(
      "Estimated API-equivalent USD value of subscription (`billedTo = plan`) usage this month.",
    ),
    subscriptionTokens: scalar.number,
    subscriptionCalls: scalar.number,
    paidActualUsd: described.number("Actual workspace spend (`paidApiUsd + paidCreditsUsd`)."),
    paidApiUsd: described.number("Actual spend on the workspace's own API keys (`billedTo = org`)."),
    paidCreditsUsd: described.number("Actual spend on credits/wallet and house AI (`billedTo = wallet | house`)."),
    platformUsd: described.optionalNumber("Platform-billed USD (`billedTo = platform`), when > 0."),
    paidTokens: scalar.number,
    paidCalls: scalar.number,
    freeModelsTokens: described.number("Tokens on zero-cost / free-tier models (`costNanoUsd = 0`)."),
    freeModelsCalls: scalar.number,
  })
  .openapi("OrgCostBreakdown");

const OrgPlanUsage = z
  .object({
    month: described.text("`YYYY-MM` (UTC)."),
    money: described.boolean("The caller sees money (`view_usage`)."),
    accounts: z.array(PlanAccountUsage),
    api: z.array(
      z.object({
        agentId: scalar.uuid,
        name: scalar.text,
        tokens: scalar.number,
        budgetPercent: scalar.number,
        costUsd: scalar.optionalNumber,
        budgetUsd: scalar.optionalNumber,
        budgetIsDefault: scalar.optionalBoolean,
      }),
    ),
    cache: PromptCache.openapi({ description: "The month's prompt cache across every agent." }),
    cacheByAgent: z.array(PromptCache.extend({ agentId: scalar.uuid, name: scalar.text })),
    cacheByModel: z.array(PromptCache.extend({ model: scalar.text })),
    costBreakdown: OrgCostBreakdown.optional().openapi({
      description:
        "`view_usage` only: 4-way separation of API-equivalent, subscriptions, paid actual, and free models.",
    }),
  })
  .openapi("OrgPlanUsage");

const AgentPlanUsage = z
  .object({
    month: scalar.text,
    money: scalar.boolean,
    tokens: scalar.number,
    equivalentUsd: z.number().nullable().optional(),
    sources: z.array(
      z.object({
        key: described.text("An account's key, `plan:<kind>` (before accounts were recorded) or `api`."),
        type: z.enum(["plan", "api"]),
        kind: AccountKind.nullable(),
        account: PlanAccountInfo.nullable(),
        removed: described.boolean("A plan account that is no longer there."),
        tokens: scalar.number,
        share: described.number("Share of the agent's month, 0–100."),
        lastDay: scalar.nullableText,
        now: scalar.boolean,
        equivalentUsd: z.number().nullable().optional(),
        costUsd: scalar.optionalNumber,
        budgetPercent: scalar.optionalNumber,
      }),
    ),
    days: z.array(z.object({ date: scalar.text, tokens: z.record(scalar.text, scalar.number) })),
    current: PlanAccountUsage.nullable(),
    cache: PromptCache,
    cacheByModel: z.array(PromptCache.extend({ model: scalar.text })),
  })
  .openapi("AgentPlanUsage");

/**
 * The usage views (ADR 0063): every plan account by computer with the API per
 * agent, and an agent's month by account. Any member; money only with
 * `view_usage`, an account's email only for its owner.
 */
export function planUsageRoutes(deps: AppDeps) {
  const { db } = deps;
  const { app, endpoints, workspace } = organizationRoutes(deps, tags);

  const path = "/organizations/{orgId}/usage/results";
  const rates = z.strictObject(returnRatesSchema.shape).openapi("ReturnRates");
  const results = z
    .object({
      month: scalar.text,
      rates: rates.nullable(),
      agents: z.array(
        z.object({
          id: scalar.nullableUuid,
          name: scalar.nullableText,
          tasks: scalar.number,
          autonomous: scalar.number,
          usd: scalar.number,
        }),
      ),
      continuity: z.object({
        resumed: scalar.number,
        attention: scalar.number,
        events: z.array(
          z.object({
            runId: scalar.uuid,
            agent: scalar.text,
            at: scalar.text,
            state: z.enum(["resumed", "failed", "approval", "waiting", "running"]),
            model: scalar.nullableText,
            channelId: scalar.nullableUuid,
            messageId: scalar.uuid,
            durationSeconds: scalar.nullableNumber,
            task: z.object({ number: scalar.number, title: scalar.text }).nullable(),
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
      responses: returns.ok(results),
    },
    async (c) => c.json(await workResults(db, c.get("user").id, c.req.valid("param").orgId), 200),
  );
  endpoints.put(
    path,
    {
      summary: "Set the assumptions used for ROI, with both configure and view_usage",
      request: { params: OrgParams, body: body(rates) },
      responses: returns.ok(rates),
    },
    async (c) =>
      c.json(await setReturnRates(db, c.get("user").id, c.req.valid("param").orgId, c.req.valid("json")), 200),
  );

  workspace.get(
    "/usage/plans",
    {
      summary: "Plan accounts by computer, each window split by agent, and the API per agent this month",
      responses: returns.ok(OrgPlanUsage),
    },
    async (c, { orgId }, userId) => c.json(await orgPlanUsage(db, userId, orgId), 200),
  );

  workspace.get(
    "/agents/{agentId}/usage",
    {
      summary: "An agent's month by account and day, and the account it thinks with now",
      params: OrgParams.extend({ agentId: scalar.uuid }),
      responses: returns.ok(AgentPlanUsage),
    },
    async (c, { orgId, agentId }, userId) => c.json(await agentPlanUsage(db, userId, orgId, agentId), 200),
  );

  return app;
}
