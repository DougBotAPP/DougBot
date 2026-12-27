import { BROWSER_NOT_OPEN } from "@dougbot/adapters";
import { rowsOf, schema, sql } from "@dougbot/db";
import { getGuardrailsConfig } from "../guardrails";
import { checkDomainPolicy } from "../guardrails-dlp";
import { outboundRefusal } from "../outbound";
import type { ToolContext } from "../tools/types";

/**
 * A page read that would come back with nothing, answered in the same call (docs/adr/0040-agent-browser.md, addendum
 * of 2026-12-24): a part of the page that isn't there gives the page, and a browser that closed since (idle, Stop, a
 * restart) goes back to the page this agent had open in this conversation. Without it each cost the agent a turn, and
 * the first one more: after a selector that matched nothing `agent-browser` knows none of the numbers it had given,
 * until the page is read again.
 */

/** How long the page an agent had open is still the one it means by "the page" (a routine's next round, hours later). */
const LAST_PAGE_MS = 24 * 3600_000;

/** The computer's answer that the agent's browser isn't running. */
export const saysNotOpen = (text: string) => text.includes(BROWSER_NOT_OPEN);

/** `agent-browser`'s answer that nothing on the page matches the selector asked, or that it isn't one. */
export const saysNoSuchPart = (text: string) =>
  /Selector '[\s\S]*' did not match any element|Invalid selector '/.test(text);

/**
 * The page this agent last had open in this conversation, within a day, or null: from its own browser tools' results
 * here, in the browser it uses now (`profileId`, or its own), never one it only asked for (a refusal's address), nor
 * one on another computer. Only an address it may still go to: the workspace's domain rules and the outbound check
 * are asked again.
 */
export async function lastPageHere(
  ctx: Pick<ToolContext, "db" | "orgId" | "agentId" | "runId" | "channelId" | "threadRootId" | "triggerMessageId">,
  profileId: string | null,
  now = Date.now(),
): Promise<string | null> {
  const { agentRuns: runs, agentRunSteps: steps } = schema;
  const sinceIso = new Date(now - LAST_PAGE_MS).toISOString();
  const profileCond = profileId
    ? sql`s.data->'data'->'browserProfile'->>'id' = ${profileId}`
    : sql`s.data->'data'->'browserProfile' is null`;
  // Split the OR on agent_runs into a UNION CTE so Postgres uses the (org_id, channel_id, created_at)
  // index and primary key, and drive from tiny inline tool_call steps instead of de-TOASTing tool_result
  // payloads for non-browser tools.
  const candRuns = ctx.runId
    ? sql`
        select id from ${runs}
        where id = ${ctx.runId}::uuid
          and org_id = ${ctx.orgId}::uuid
          and agent_id = ${ctx.agentId}::uuid
          and channel_id = ${ctx.channelId}::uuid
        union
        select id from ${runs}
        where org_id = ${ctx.orgId}::uuid
          and agent_id = ${ctx.agentId}::uuid
          and channel_id = ${ctx.channelId}::uuid
          and created_at > ${sinceIso}::timestamptz
      `
    : sql`
        select id from ${runs}
        where org_id = ${ctx.orgId}::uuid
          and agent_id = ${ctx.agentId}::uuid
          and channel_id = ${ctx.channelId}::uuid
          and created_at > ${sinceIso}::timestamptz
      `;
  const [last] = rowsOf<{ url: string }>(
    await ctx.db.execute(sql`
      with cand_runs as (${candRuns}),
      browser_calls as (
        select c.run_id, c.seq as call_seq, c.data->>'toolUseId' as tool_use_id
        from cand_runs r
        inner join ${steps} c on c.run_id = r.id and c.kind = 'tool_call'
        where starts_with(c.data->>'name', 'browser_')
          and coalesce(c.data->'input'->>'computer', '') = ''
      )
      select s.data->'data'->>'url' as url
      from browser_calls bc
      inner join ${steps} s
        on s.run_id = bc.run_id
       and s.kind = 'tool_result'
       and s.seq > bc.call_seq
      where s.created_at > ${sinceIso}::timestamptz
        and s.data->>'toolUseId' = bc.tool_use_id
        and starts_with(s.data->>'name', 'browser_')
        and s.data->'data'->>'url' ~* '^https?://'
        and s.data->'data'->>'code' is null
        and ${profileCond}
      order by s.created_at desc, s.seq desc
      limit 1
    `),
  );
  if (!last) return null;
  const [refused, { domains }] = await Promise.all([
    outboundRefusal(ctx, last.url),
    getGuardrailsConfig(ctx.db, ctx.orgId),
  ]);
  if (refused) return null;
  return checkDomainPolicy([last.url], domains).allowed ? last.url : null;
}
