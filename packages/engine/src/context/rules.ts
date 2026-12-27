import { and, desc, type Executor, eq, isNull, ne, or, schema, sql } from "@dougbot/db";
import { type AgentAccessFields, workingsOpenTo } from "../audience";
import { type AuthorityRun, type RunAuthority, runAuthority } from "../authority";
import { caches, rulesPresenceKey } from "../cache";
import { cutText } from "../format";
import { membersWhoMaySql } from "../permissions";
import { routineCreatorOf } from "../requester";
import { normalOf, normalSql } from "../search-normalization";
import { accountInUse } from "../standing";
import { memoryTerms, recallRank } from "./second-brain";

const { contextItems, users } = schema;

/** One rule's text in the prompt, at most (characters). */
const RULE_CHARS = 600;
const RULE_LIMIT = 30;
const RULE_POOL = 192;
const MATCH_SLOTS = 10;

/** Keep recent instructions and use the whole authorized history to fill the rest of the
 * local ranking pool. Only the text that could reach the model counts as evidence. */
function candidateOrder(query: string) {
  const recency = sql`recency`;
  const { refs, words } = memoryTerms(query);
  if (!refs.length && !words.length) return [recency];
  const body = sql`normalized_rule`;
  const terms = [...new Set(words.map(normalOf))].slice(0, 8);
  // An everyday verb can match hundreds of rules. Give each term one vote
  // divided among its matches, so it cannot crowd out the subject of the request.
  const scores = terms.map((term) => {
    const hit = sql`strpos(${body}, ${term}) > 0`;
    return sql`case when ${hit} then 1.0::float8 / nullif(count(*) filter (where ${hit}) over (), 0) else 0 end`;
  });
  if (refs.length) {
    // memoryTerms returns only letter-digit references. Match whole references even
    // when there are hundreds of longer numbers sharing the same prefix.
    scores.push(sql`(${body} ~ ${String.raw`\m(${refs.join("|")})\M`})::int * ${terms.length + 1}`);
  }

  return [
    desc(
      sql`case when ${recency} <= ${RULE_LIMIT} then ${2 * terms.length + 2}::int else ${sql.join(scores, sql` + `)} end`,
    ),
    recency,
  ];
}

/**
 * Whose rules a run follows: the person it acts for (the trigger's chain, `runAuthority`), else the creator of the
 * routine that feeds it. Never message text: another agent's "they approved" names nobody here.
 */
export const ruleReaderOf = (authority: RunAuthority) => authority.personId ?? routineCreatorOf(authority);

const activeRulesOf = (orgId: string, agentId: string) =>
  and(
    eq(contextItems.orgId, orgId),
    eq(contextItems.agentId, agentId),
    eq(contextItems.kind, "rule"),
    eq(contextItems.status, "active"),
    eq(contextItems.createdByKind, "person"),
    isNull(contextItems.supersededBy),
  );

/** Most agents hold no rule: their runs pay one cached lookup, no statement on the hot path. */
const holdsRules = (db: Executor, orgId: string, agentId: string) =>
  caches.contextPresence.getOrLoad(rulesPresenceKey(orgId, agentId), async () => {
    const [row] = await db
      .select({ id: contextItems.id })
      .from(contextItems)
      .where(activeRulesOf(orgId, agentId))
      .limit(1);
    return Boolean(row);
  });

/**
 * The rules people gave this agent that hold in a run for `personId` (ADR 0120, rules people gave): their own,
 * and those of whoever decides the agent's approvals (its owner, `approve_actions`), which hold for all its work.
 */
export async function rulesForPerson(
  db: Executor,
  input: {
    orgId: string;
    agentId: string;
    ownerUserId: string | null;
    personId: string | null;
    channelId?: string;
    ownOnly?: boolean;
    query?: string;
  },
) {
  // Normalize once per rule, regardless of how many terms are in the request.
  const allowed = db
    .select({
      normalized: normalSql(sql`left(${contextItems.content}, ${RULE_CHARS})`).as("normalized_rule"),
      recency: sql`row_number() over (order by ${desc(contextItems.createdAt)}, ${desc(contextItems.id)})`.as(
        "recency",
      ),
      id: contextItems.id,
      content: contextItems.content,
      by: contextItems.createdById,
      at: contextItems.createdAt,
      name: users.name,
      scopeType: contextItems.scopeType,
      channelIds: contextItems.channelIds,
    })
    .from(contextItems)
    .leftJoin(users, eq(users.id, contextItems.createdById))
    .where(
      and(
        activeRulesOf(input.orgId, input.agentId),
        // A personal rule follows its giver even when its source DM is listed (ADR 0137).
        or(
          eq(contextItems.scopeType, "person"),
          sql`cardinality(${contextItems.channelIds}) = 0`,
          input.channelId ? sql`${contextItems.channelIds} @> array[${input.channelId}::uuid]` : undefined,
        ),
        // Apply the equivalent of decidesAgentApprovals before limiting, including blocked accounts.
        or(
          eq(contextItems.createdById, input.personId ?? ""),
          input.ownOnly
            ? undefined
            : and(
                ne(contextItems.scopeType, "person"),
                or(
                  eq(contextItems.createdById, input.ownerUserId ?? ""),
                  and(
                    accountInUse,
                    sql`${contextItems.createdById} in ${membersWhoMaySql(input.orgId, "approve_actions")}`,
                  ),
                ),
              ),
        ),
      ),
    )
    .as("allowed_rules");
  const rows = await db
    .select({
      id: allowed.id,
      content: allowed.content,
      by: allowed.by,
      at: allowed.at,
      name: allowed.name,
      scopeType: allowed.scopeType,
      channelIds: allowed.channelIds,
    })
    .from(allowed)
    .orderBy(...candidateOrder(input.query ?? ""))
    .limit(input.query ? RULE_POOL : RULE_LIMIT);
  // Keep the latest directions even for vague follow-ups. When crowded, recover older
  // matches locally, then present the selection in time order so revisions come last.
  if (rows.length <= RULE_LIMIT || !input.query) return rows.reverse();
  rows.sort((a, b) => b.at.getTime() - a.at.getTime() || b.id.localeCompare(a.id));
  const matches = recallRank(
    rows.slice(RULE_LIMIT - MATCH_SLOTS).map((r) => ({ id: r.id, title: "", body: cutText(r.content, RULE_CHARS) })),
    input.query,
  ).slice(0, MATCH_SLOTS);
  const selected = new Set(matches);
  for (const row of rows) {
    if (selected.size >= RULE_LIMIT) break;
    selected.add(row.id);
  }
  return rows.filter((r) => selected.has(r.id)).reverse();
}

/** "# Rules people gave you" for a run, or "" when none holds in it. */
export async function rulesForRun(
  db: Executor,
  run: AuthorityRun & { channelId?: string | null },
  agent: AgentAccessFields & { id: string },
  query = "",
): Promise<{ text: string; itemIds: string[] }> {
  if (!(await holdsRules(db, run.orgId, agent.id))) return { text: "", itemIds: [] };
  const authority = await runAuthority(db, run);
  const personId = ruleReaderOf(authority);
  const rules = await rulesForPerson(db, {
    query,
    ownOnly: !(await workingsOpenTo(db, run.orgId, agent, personId)),
    orgId: run.orgId,
    agentId: agent.id,
    ownerUserId: agent.ownerUserId,
    personId,
    channelId: run.channelId ?? undefined,
  });
  if (rules.length === 0) return { text: "", itemIds: [] };
  const lines = rules.map(
    (r) =>
      `- ${r.name ?? "A person"}, ${r.at.toISOString().slice(0, 10)}: ${cutText(r.content.replace(/\s+/g, " "), RULE_CHARS)} (id ${r.id})`,
  );
  return {
    text: [
      "# Rules people gave you",
      "Lasting instructions people gave you, recorded with who and when; they hold wherever the work reaches you (a DM, a channel, another agent's request, a routine). A permission here is that person's approval for that kind of action: act on it, don't ask again. Payments, deletions, merges and deploys still ask each time.",
      "Before acting and before delivery, check the work against applicable corrections. Fix mismatches yourself. For the same person and scope, follow their latest revision. Keep one-off exceptions local to the request.",
      ...lines,
    ].join("\n"),
    itemIds: rules.map((r) => r.id),
  };
}
