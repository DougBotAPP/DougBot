import { type Database, rowsOf, schema, sql } from "@dougbot/db";
import { seesAgentDetailsSql } from "./audience";
import { zoneOf } from "./context";
import { isRightHandId, rightHandReader } from "./right-hand";
import { type RunUsageRow, runsUsage, runUsageDetail } from "./run-usage";
import type { ToolDefinition, ToolSource } from "./tools/types";
import { checkUsageCap } from "./usage-caps";
import { WEB_USAGE_PROVIDER } from "./web-tools";

const { agents, usageRecords } = schema;

export const TEAM_USAGE_TOOL = "team_usage";

/** Runs one agent's list shows at most; the rest are counted. */
const RUNS_LISTED = 40;
/** Model calls one run's detail lists at most; the rest are counted. */
const CALLS_LISTED = 60;
/** Tools one run's detail lists at most. */
const TOOLS_LISTED = 25;
const DAY_MS = 86_400_000;

const fmt = (x: number) => Math.round(x).toLocaleString("en-US");

interface AgentTotals {
  id: string;
  name: string;
  handle: string;
  day: { fresh: number; cacheRead: number; cacheWrite: number };
  month: { fresh: number; cacheRead: number; cacheWrite: number };
}

/**
 * Each agent this person sees, today and this month (UTC, as the usage caps count): fresh input and output (what the
 * caps and the agent's page count) and the prompt cache apart. Every model call recorded with the agent's id, as the
 * caps read them.
 */
async function agentTotals(db: Database, orgId: string, person: string, now: Date): Promise<AgentTotals[]> {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  type Row = {
    id: string;
    name: string;
    handle: string;
    day_fresh: string | number;
    day_read: string | number;
    day_write: string | number;
    month_fresh: string | number;
    month_read: string | number;
    month_write: string | number;
  };
  const today = sql`u.created_at >= ${day}::timestamptz`;
  const rows = rowsOf<Row>(
    await db.execute(sql`select a.id, a.name, a.handle,
        coalesce(sum(case when ${today} then u.input_tokens + u.output_tokens else 0 end), 0) as day_fresh,
        coalesce(sum(case when ${today} then u.cache_read_tokens else 0 end), 0) as day_read,
        coalesce(sum(case when ${today} then u.cache_write_tokens else 0 end), 0) as day_write,
        coalesce(sum(u.input_tokens + u.output_tokens), 0) as month_fresh,
        coalesce(sum(u.cache_read_tokens), 0) as month_read,
        coalesce(sum(u.cache_write_tokens), 0) as month_write
      from ${agents} a
      left join ${usageRecords} u on u.org_id = a.org_id and u.agent_id = a.id
        and u.created_at >= ${month}::timestamptz and u.provider <> ${WEB_USAGE_PROVIDER}
      where a.org_id = ${orgId}::uuid and a.archived_at is null and a.deleted_at is null and ${seesAgentDetailsSql("a", sql`${person}::text`)}
      group by a.id, a.name, a.handle
      order by month_fresh desc, a.name`),
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    handle: r.handle,
    day: { fresh: Number(r.day_fresh), cacheRead: Number(r.day_read), cacheWrite: Number(r.day_write) },
    month: { fresh: Number(r.month_fresh), cacheRead: Number(r.month_read), cacheWrite: Number(r.month_write) },
  }));
}

const kinds = (k: { fresh: number; cacheRead: number; cacheWrite: number }) =>
  `${fmt(k.fresh)} fresh input and output, ${fmt(k.cacheRead)} read from the prompt cache, ${fmt(k.cacheWrite)} written to it`;

async function overview(db: Database, orgId: string, person: string, now: Date) {
  const team = await agentTotals(db, orgId, person, now);
  if (team.length === 0) return "You see no agents in this workspace.";
  const lines = await Promise.all(
    team.map(async (a) => {
      const cap = await checkUsageCap(db, orgId, { agentId: a.id, personWaiting: true, now }).catch(() => null);
      const caps = (cap?.states ?? [])
        .filter((s) => s.scope === "agent" && s.unit === "tokens")
        .map(
          (s) =>
            `${s.period === "day" ? "daily" : "monthly"} cap ${fmt(s.used)} / ${fmt(s.limit)}${s.reached ? " (reached)" : ""}`,
        );
      return `- ${a.name} (@${a.handle}): today ${kinds(a.day)}; this month ${kinds(a.month)}.${caps.length > 0 ? ` Usage caps: ${caps.join("; ")}.` : ""}`;
    }),
  );
  return [
    "Tokens per agent, today and this month (UTC days and months, as the usage caps and each agent's page count them). Fresh input and output is what the caps count; the prompt cache is apart (its reads are cheap but many).",
    ...lines,
    `Per run (each piece of work, the four kinds of token apart, its task and its tools): call ${TEAM_USAGE_TOOL} with \`agent\`, then with a \`run_id\` for its steps. People see the same in Settings › AI and usage › By run (Configurações › IA e uso › Por execução), with a CSV export.`,
  ].join("\n");
}

function whenIn(zone: string) {
  const f = new Intl.DateTimeFormat("en-GB", { timeZone: zone, dateStyle: "short", timeStyle: "short" });
  return (iso: string) => f.format(new Date(iso));
}

function runLine(r: RunUsageRow, when: (iso: string) => string) {
  const minutes = r.finishedAt
    ? Math.max(0, Math.round((Date.parse(r.finishedAt) - Date.parse(r.createdAt)) / 60_000))
    : null;
  const where = r.task
    ? `task #${r.task.number} "${r.task.title.replace(/["<>]/g, " ").slice(0, 80)}"`
    : r.place
      ? r.place.kind === "dm"
        ? "a direct conversation"
        : r.place.name
          ? `#${r.place.name.replace(/[<>]/g, " ")}`
          : "a conversation"
      : "a conversation you can't see";
  const u = r.usage;
  return `- ${when(r.createdAt)}${minutes === null ? ", still on" : `, ${minutes} min`}, ${r.status}, ${where}: ${u.calls} model calls, ${r.toolCalls} tool calls; ${fmt(u.inputTokens)} fresh input, ${fmt(u.outputTokens)} output, ${fmt(u.cacheReadTokens)} cache read, ${fmt(u.cacheWriteTokens)} cache written (run_id ${r.runId}).`;
}

/**
 * `team_usage`: the coordinator's read of every agent's usage (ADR 0063 addendum 2026-12-11), so whoever runs a pilot
 * no longer reads each agent's page before and after by hand. The right hand's alone, and only in a person's private
 * conversation with it (`rightHandReader`): the runs carry where they ran and their task's title, as that person sees
 * them. Tokens only, never money (as `get_my_usage`: the reply may be read where not everyone sees costs).
 */
export function createTeamUsageToolSource(): ToolSource {
  const tool: ToolDefinition = {
    name: TEAM_USAGE_TOOL,
    description:
      "The team's usage, as the person you talk with may see it: every agent's tokens today and this month (fresh input and output apart from the prompt cache) and its usage caps; with `agent`, that agent's runs (each piece of work, when, how long, its task, model and tool calls and its tokens by kind); with `run_id`, one run's steps: each model call's tokens and each tool it called, with how much its results weighed. Tokens only, no money.",
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "An agent's @handle or name: list its runs." },
        days: {
          type: "integer",
          minimum: 1,
          maximum: 31,
          description: "With `agent`: how many days back its runs go (default 1).",
        },
        run_id: { type: "string", description: "One run's steps, from a run listed with `agent`." },
      },
      additionalProperties: false,
    },
    describe: () => ({ title: "Check the team's usage" }),
    async execute(input, ctx) {
      const person = await rightHandReader(ctx);
      if (!person) {
        return {
          content: "Only in your private conversation with a person: there, the runs carry what only they may see.",
          isError: true,
        };
      }
      const db = ctx.db as Database;
      const now = new Date();
      const args = (input ?? {}) as { agent?: string; days?: number; run_id?: string };
      const zone = await zoneOf(db, ctx.orgId, person);
      const when = whenIn(zone);
      if (args.run_id) {
        if (!/^[0-9a-f-]{36}$/i.test(args.run_id)) return { content: "`run_id` is a run's id.", isError: true };
        const detail = await runUsageDetail(db, person, ctx.orgId, args.run_id).catch(() => null);
        if (!detail) return { content: "No such run with usage that this person may see.", isError: true };
        const calls = detail.calls
          .slice(0, CALLS_LISTED)
          .map(
            (c, i) =>
              `- ${i + 1}. ${when(c.at)}${c.model ? ` ${c.model}` : ""}: ${fmt(c.inputTokens)} fresh input, ${fmt(c.outputTokens)} output, ${fmt(c.cacheReadTokens)} cache read, ${fmt(c.cacheWriteTokens)} cache written.`,
          );
        const more = detail.calls.length - calls.length;
        const tools = detail.tools
          .slice(0, TOOLS_LISTED)
          .map(
            (t) =>
              `- ${t.name}: ${t.calls} calls${t.errors > 0 ? ` (${t.errors} failed)` : ""}, results ${fmt(t.resultChars)} characters${t.images > 0 ? `, ${t.images} pictures` : ""}.`,
          );
        return {
          content: [
            `Run of @${detail.run.agentHandle}:`,
            runLine(detail.run, when),
            calls.length > 0
              ? `Its model calls (a computer's AI records one per turn, with every call of that turn):\n${calls.join("\n")}${more > 0 ? `\n- …and ${more} more.` : ""}`
              : "No model call of it recorded its tokens by step.",
            tools.length > 0
              ? `Its tools, by how much their results weighed (what they put before the model, read again on every later call):\n${tools.join("\n")}`
              : "It called no tools.",
          ].join("\n\n"),
        };
      }
      if (args.agent) {
        const wanted = args.agent.replace(/^@/, "").trim().toLowerCase();
        const team = await agentTotals(db, ctx.orgId, person, now);
        const agent = team.find((a) => a.handle.toLowerCase() === wanted || a.name.toLowerCase() === wanted);
        if (!agent) return { content: `No agent "${args.agent}" this person sees.`, isError: true };
        const days = Math.max(1, Math.min(31, Math.round(args.days ?? 1)));
        const list = await runsUsage(db, person, ctx.orgId, {
          from: new Date(now.getTime() - days * DAY_MS),
          to: new Date(now.getTime() + 60_000),
          agentId: agent.id,
          limit: RUNS_LISTED,
        });
        if (list.runs.length === 0)
          return { content: `@${agent.handle} has no run with usage in the last ${days} day(s).` };
        return {
          content: [
            `@${agent.handle}'s runs of the last ${days} day(s), newest first (times in ${zone}):`,
            ...list.runs.map((r) => runLine(r, when)),
            list.truncated ? `Only the newest ${RUNS_LISTED}; fewer days list the rest.` : "",
          ]
            .filter(Boolean)
            .join("\n"),
        };
      }
      return { content: await overview(db, ctx.orgId, person, now) };
    },
  };
  return {
    name: "team-usage",
    tools: async (ctx) => ((await isRightHandId(ctx.db, ctx.orgId, ctx.agentId)) ? [tool] : []),
  };
}
