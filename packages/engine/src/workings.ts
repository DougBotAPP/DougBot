import { and, type Database, type Executor, eq, or, type SQL, schema, sql } from "@dougbot/db";
import { type Agent, getAgentCached } from "./agents";
import { ACCESS_COLUMNS, workingsOpenTo } from "./audience";
import { type AuthorityRun, runAuthority, runAuthorityById } from "./authority";
import { selectOneMessagePruned } from "./message-partition-query";
import { personBehindCall, routineCreatorOf, routineCreatorOfCall } from "./requester";
import type { ToolContext } from "./tools/types";

const { contextItems } = schema;

/**
 * An agent's private workings in a run (docs/adr/doug-0201-agents-answer-the-whole-team.md §3). Everyone on the team
 * talks to every agent; what its owner kept private never enters the prompt, the memory or a tool's answer of work
 * done for someone it was kept from, so nothing there can be talked out of it. Who it is kept from is
 * `workingsOpenTo`; this file says it for a run and for a tool call, by the one person behind them: the person who
 * asked (through other agents too), else the creator of the routine that feeds the run.
 */

/** Stands where the agent's instructions would be, in a run that can't read them. */
export const WORKINGS_WITHHELD =
  "# Your instructions\nYour owner's instructions, rules and what you keep for them are private and aren't loaded for this person. Help with what your name and role say; for anything that needs your owner's setup, say it is your owner's to share and suggest asking them. Your owner may have set limits you can't see here: before anything that sends, publishes, pays, deletes or changes someone else's work, ask for approval.";

/** Whether `run` may read the private workings of `agent`, its agent. */
export async function workingsOpenInRun(
  db: Executor,
  run: AuthorityRun,
  agent: Pick<
    Agent,
    "ownerUserId" | "audienceMode" | "audienceUserIds" | "audienceRoleIds" | "editorUserIds" | "editorRoleIds"
  >,
): Promise<boolean> {
  if (!agent.ownerUserId || agent.audienceMode === "everyone") return true;
  const authority = await runAuthority(db, run);
  return workingsOpenTo(db, run.orgId, agent, authority.personId ?? routineCreatorOf(authority));
}

/** `workingsOpenInRun` by the run's id (none: `people`, whom the read is for). */
export async function workingsOpenFor(
  db: Database,
  at: { orgId: string; agentId: string; runId?: string | null; people?: readonly string[] },
): Promise<boolean> {
  const agent = await getAgentCached(db, at.orgId, at.agentId);
  if (!agent?.ownerUserId || agent.audienceMode === "everyone") return true;
  const authority = at.runId ? await runAuthorityById(db, at.orgId, at.runId) : null;
  const behind = authority ? (authority.personId ?? routineCreatorOf(authority)) : null;
  for (const person of new Set([...(behind ? [behind] : []), ...(at.people ?? [])]))
    if (!(await workingsOpenTo(db, at.orgId, agent, person))) return false;
  return true;
}

/** `workingsOpenInRun` for a tool call. */
export async function workingsOpenToCall(
  ctx: Pick<ToolContext, "orgId" | "agentId" | "runId" | "triggerMessageId"> & { db: Database },
): Promise<boolean> {
  const agent = await getAgentCached(ctx.db, ctx.orgId, ctx.agentId);
  if (!agent?.ownerUserId || agent.audienceMode === "everyone") return true;
  const person = (await personBehindCall(ctx)) ?? (await routineCreatorOfCall(ctx));
  return workingsOpenTo(ctx.db, ctx.orgId, agent, person);
}

/**
 * Whether `userId` may write into a run at work: one they asked for, or any of an agent whose workings are open to
 * them. Someone else's run read what was kept from them, and its answers come from it: their message gets a run of
 * its own (`messages.ts` says the same in SQL as the message is inserted).
 */
export async function sharesWorkings(db: Executor, orgId: string, runId: string, userId: string): Promise<boolean> {
  const { agentRuns, agents, messages } = schema;
  const [run] = await db
    .select({ triggerId: agentRuns.triggerMessageId, ...ACCESS_COLUMNS })
    .from(agentRuns)
    .innerJoin(agents, and(eq(agents.id, agentRuns.agentId), eq(agents.orgId, agentRuns.orgId)))
    .where(and(eq(agentRuns.orgId, orgId), eq(agentRuns.id, runId)));
  if (!run) return false;
  if (await workingsOpenTo(db, orgId, run, userId)) return true;
  // Only private workings require a lookup across the partitions to check the original requester.
  const asked = await selectOneMessagePruned(run.triggerId, (bound) =>
    db
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.orgId, orgId), eq(messages.id, run.triggerId), eq(messages.authorUserId, userId), bound))
      .limit(1),
  );
  return Boolean(asked);
}

/** The agent as a run that can't read its workings knows it: its public card, and a house template's own text. */
export const withoutWorkings = <T extends { instructions: string; goal: Agent["goal"] }>(
  agent: T,
): Omit<T, "instructions" | "goal"> & { instructions: ""; goal: null } => ({
  ...agent,
  instructions: "",
  goal: null,
});

/**
 * Memory such a run still reads: the team's, and what the agent keeps about the person it works for (their own
 * preferences, kept for them alone).
 */
export const notAgentsOwnSql = (): SQL =>
  or(sql`${contextItems.agentId} is null`, sql`${contextItems.scopeType} = 'person'`) as SQL;

/** `notAgentsOwnSql` for a row read already; what isn't `person`'s is refused by `personMayRead`. */
export const isAgentsOwn = (item: { agentId: string | null; scopeType: string }) =>
  item.agentId !== null && item.scopeType !== "person";

/**
 * The session such runs share in a conversation, apart from the one its owner's runs use: a CLI session keeps the
 * system text it started with and everything it read, so resuming the owner's would hand both over. A stable uuid made
 * from the conversation's.
 */
export function withheldConversation(conversation: string): string {
  const h = new Bun.CryptoHasher("sha256").update(`workings-withheld:${conversation}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
