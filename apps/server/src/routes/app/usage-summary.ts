import {
  botsUsage,
  conversationUsage,
  RUN_USAGE_DEFAULT,
  RUN_USAGE_MAX,
  runsUsage,
  runsUsageCsv,
  runUsageDetail,
  sectionsUsage,
  sidebarUsage,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import {
  type AppDeps,
  createAppRouter,
  described,
  errors,
  OrgParams,
  objectBody,
  returns,
  scalar,
  workspaceRoutes,
} from "./context";

const tags = ["Usage"];

export const UsageModel = z
  .object({
    model: scalar.text,
    provider: scalar.text,
    plan: described.boolean("Its tokens came from a plan; money, when shown, is list price."),
    tokens: scalar.integer,
    inputTokens: scalar.integer,
    outputTokens: scalar.integer,
    cacheReadTokens: scalar.integer,
    cacheWriteTokens: scalar.integer,
    costUsd: described.nullableNumber("Null: not shown to this viewer, or the model has no known price."),
    price: z
      .object({ input: scalar.number, output: scalar.number })
      .nullable()
      .openapi({ description: "US$ per million tokens, when known and money is shown." }),
  })
  .openapi("UsageModel");

export const UsageSummary = z
  .object({
    tokens: scalar.integer,
    inputTokens: scalar.integer,
    outputTokens: scalar.integer,
    cacheReadTokens: scalar.integer,
    cacheWriteTokens: scalar.integer,
    costUsd: described.nullableNumber(
      "Null: no money for this viewer, no model had a price, or one model had none (the apps show tokens only).",
    ),
    estimated: described.boolean("The amount is list price, not a charge: a plan paid the tokens."),
    calls: scalar.integer,
    models: z.array(UsageModel),
  })
  .openapi("UsageSummary");

const RunUsage = z
  .object({
    runId: scalar.uuid,
    agentId: scalar.uuid,
    agentName: scalar.text,
    agentHandle: scalar.text,
    status: scalar.text,
    background: scalar.boolean,
    createdAt: scalar.text,
    finishedAt: scalar.nullableText,
    place: z
      .object({ channelId: scalar.uuid, kind: scalar.text, name: scalar.nullableText })
      .nullable()
      .openapi({ description: "Where it ran; null when the reader may see only its numbers." }),
    task: z
      .object({ id: scalar.uuid, number: scalar.integer, title: scalar.text })
      .nullable()
      .openapi({ description: "The task it worked on, directly or via a handoff chain, when the reader sees it." }),
    handoff: z
      .object({
        fromRunId: scalar.uuid,
        fromAgentId: scalar.uuid,
        fromAgentName: scalar.text,
        kind: z.enum(["question", "note"]),
      })
      .nullable()
      .openapi({ description: "Set when this run was spawned by an agent-to-agent consultation or handoff." }),
    hidden: described.boolean("The reader sees only its agent, its time and its numbers."),
    toolCalls: scalar.integer,
    usage: UsageSummary,
  })
  .openapi("RunUsage");

const RunUsageQuery = z.object({
  from: z.iso.datetime({ offset: true }).openapi({ description: "Runs created at or after this instant." }),
  to: z.iso.datetime({ offset: true }).openapi({ description: "Runs created before this instant." }),
  agentId: scalar.optionalUuid,
  limit: z.coerce.number().int().min(1).max(RUN_USAGE_MAX).default(RUN_USAGE_DEFAULT),
});

const RunUsageList = z
  .object({
    from: scalar.text,
    to: scalar.text,
    truncated: described.boolean("More runs matched than `limit`: the newest are listed."),
    money: described.boolean("Amounts are shown to this reader."),
    runs: z.array(RunUsage),
  })
  .openapi("RunUsageList");

const ConversationQuery = z.object({
  channelId: scalar.uuid,
  threadId: described.optionalUuid("A thread's usage; absent: the channel's top-level conversation."),
});

export function usageSummaryRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  const endpoints = workspaceRoutes(app, tags);

  endpoints.get(
    "/usage/conversation",
    {
      summary: "What a conversation's model calls used: tokens, and the cost for who may see money",
      description:
        "A thread's runs (`threadId`), or a channel's top-level ones. Tokens of every model call, and their cost: an API call's real cost, or a plan's tokens at list prices (`estimated`). Nothing for a conversation with no call.",
      query: ConversationQuery,
      responses: returns.ok(UsageSummary),
    },
    async (c, { orgId }, actorId) => {
      const { channelId, threadId } = c.req.valid("query");
      return c.json(
        await conversationUsage(deps.db, actorId, orgId, {
          channelId,
          ...(threadId ? { threadId } : {}),
        }),
        200,
      );
    },
  );

  endpoints.get(
    "/usage/bots",
    {
      summary: "Each bot in a conversation and what it used in the last 7 days",
      description:
        "One entry per agent in the conversation, with the model calls of all its conversations over the last seven days: an API call's real cost, or a plan's tokens at list prices (`estimated`). Money only for who may see it.",
      query: z.object({ channelId: described.uuid("The conversation whose agents are listed.") }),
      responses: returns.object({
        from: described.text("The start of the seven days, UTC instant."),
        bots: z.array(
          z.object({
            agentId: scalar.uuid,
            name: scalar.text,
            usage: UsageSummary,
          }),
        ),
      }),
    },
    async (c, { orgId }, actorId) =>
      c.json(await botsUsage(deps.db, actorId, orgId, c.req.valid("query").channelId), 200),
  );

  endpoints.get(
    "/usage/sections",
    {
      summary: "Each sidebar section's use today: tokens, and the cost for who may see money",
      description:
        "The channels this viewer may read, grouped by their sidebar category (`null`: the ones with none). Only today, in the workspace's own time zone. A DM is never in a section, and a private channel's use never counts for a section its reader can't read.",
      responses: returns.object({
        from: described.text("The start of today, UTC instant."),
        sections: z.array(
          z.object({
            categoryId: scalar.nullableUuid,
            usage: UsageSummary,
          }),
        ),
      }),
    },
    async (c, { orgId }, actorId) => c.json(await sectionsUsage(deps.db, actorId, orgId), 200),
  );

  endpoints.post(
    "/usage/sidebar",
    {
      summary: "Each sidebar section's use today, for the conversations the client puts in it",
      description:
        "The lab sidebar's sections (a folder, a sector): each key with its conversations' channels. The server keeps only the channels the reader may read, so a private channel never counts. Only today, in the workspace's own time zone.",
      body: objectBody({
        sections: z
          .array(
            z.object({
              key: z.string().min(1).max(80).openapi({ description: "The client's own section key." }),
              channelIds: z.array(scalar.uuid).max(200),
            }),
          )
          .max(30),
      }),
      responses: returns.object({
        from: described.text("The start of today, UTC instant."),
        sections: z.array(
          z.object({
            key: scalar.text,
            usage: UsageSummary,
          }),
        ),
      }),
    },
    async (c, { orgId }, actorId) =>
      c.json(await sidebarUsage(deps.db, actorId, orgId, c.req.valid("json").sections), 200),
  );

  endpoints.get(
    "/usage/runs",
    {
      summary: "Usage run by run: each agent run of a period with its tokens by kind, its task and its tool calls",
      description:
        "Newest first, only runs with a model call. A run whose place the reader can't read is listed only to who may see the workspace's usage, with no place or task. Money only for who may see it.",
      query: RunUsageQuery,
      responses: returns.ok(RunUsageList),
    },
    async (c, { orgId }, actorId) => {
      const q = c.req.valid("query");
      return c.json(
        await runsUsage(deps.db, actorId, orgId, {
          from: new Date(q.from),
          to: new Date(q.to),
          agentId: q.agentId ?? null,
          limit: q.limit,
        }),
        200,
      );
    },
  );

  endpoints.get(
    "/usage/runs/export",
    {
      summary: "Usage run by run as a CSV file, the four kinds of token apart",
      query: RunUsageQuery.extend({
        limit: z.coerce.number().int().min(1).max(RUN_USAGE_MAX).default(RUN_USAGE_MAX),
      }),
      responses: {
        200: {
          description:
            "The file (`Content-Disposition: attachment`); a cell that would read as a formula starts with `'`.",
          content: { "text/csv": { schema: scalar.text } },
        },
        ...errors,
      },
    },
    async (c, { orgId }, actorId) => {
      const q = c.req.valid("query");
      const list = await runsUsage(deps.db, actorId, orgId, {
        from: new Date(q.from),
        to: new Date(q.to),
        agentId: q.agentId ?? null,
        limit: q.limit,
      });
      const day = (iso: string) => iso.slice(0, 10);
      return c.body(runsUsageCsv(list), 200, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="usage-by-run-${day(list.from)}-${day(list.to)}.csv"`,
        "Cache-Control": "no-store",
      });
    },
  );

  endpoints.get(
    "/usage/runs/{runId}",
    {
      summary: "One run's usage step by step: each model call's tokens and each tool it called",
      description:
        "Its model calls in order (a computer's AI records one per turn), and its tools with how many calls, failures, pictures and characters their results put before the model.",
      params: OrgParams.extend({ runId: scalar.uuid }),
      responses: returns.ok(
        z
          .object({
            run: RunUsage,
            calls: z.array(
              z.object({
                at: scalar.text,
                turn: scalar.nullableInteger,
                model: scalar.nullableText,
                provider: scalar.optionalText,
                account: z
                  .object({ label: scalar.text, plan: scalar.nullableText, workspace: scalar.nullableText })
                  .optional(),
                resumed: scalar.optionalBoolean,
                route: z
                  .enum(["limit", "ceiling", "near", "extra", "provider", "reserve", "restart", "afterWait"])
                  .optional(),
                inputTokens: scalar.integer,
                outputTokens: scalar.integer,
                cacheReadTokens: scalar.integer,
                cacheWriteTokens: scalar.integer,
              }),
            ),
            tools: z.array(
              z.object({
                name: scalar.text,
                calls: scalar.integer,
                errors: scalar.integer,
                images: scalar.integer,
                resultChars: scalar.integer,
              }),
            ),
          })
          .openapi("RunUsageDetail"),
      ),
    },
    async (c, { orgId, runId }, actorId) => c.json(await runUsageDetail(deps.db, actorId, orgId, runId), 200),
  );

  return app;
}
