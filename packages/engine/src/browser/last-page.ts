import { BROWSER_NOT_OPEN } from "@dougbot/adapters";
import { and, desc, eq, gt, or, schema, sql } from "@dougbot/db";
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
  const since = new Date(now - LAST_PAGE_MS);
  const [last] = await ctx.db
    .select({ url: sql<string>`${steps.data}->'data'->>'url'` })
    .from(runs)
    .innerJoin(steps, eq(steps.runId, runs.id))
    .where(
      and(
        eq(runs.orgId, ctx.orgId),
        eq(runs.agentId, ctx.agentId),
        eq(runs.channelId, ctx.channelId),
        or(gt(runs.createdAt, since), eq(runs.id, ctx.runId)),
        eq(steps.kind, "tool_result"),
        gt(steps.createdAt, since),
        sql`starts_with(${steps.data}->>'name', 'browser_')`,
        sql`${steps.data}->'data'->>'url' ~* '^https?://'`,
        sql`${steps.data}->'data'->>'code' is null`,
        profileId
          ? sql`${steps.data}->'data'->'browserProfile'->>'id' = ${profileId}`
          : sql`${steps.data}->'data'->'browserProfile' is null`,
        sql`not exists (
          select 1 from ${steps} c
          where c.run_id = ${steps.runId} and c.kind = 'tool_call'
            and c.data->>'toolUseId' = ${steps.data}->>'toolUseId'
            and coalesce(c.data->'input'->>'computer', '') <> ''
        )`,
      ),
    )
    .orderBy(desc(steps.createdAt), desc(steps.seq))
    .limit(1);
  if (!last || (await outboundRefusal(ctx, last.url))) return null;
  const { domains } = await getGuardrailsConfig(ctx.db, ctx.orgId);
  return checkDomainPolicy([last.url], domains).allowed ? last.url : null;
}
