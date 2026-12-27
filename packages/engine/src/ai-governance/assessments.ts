/**
 * Impact assessments (docs/adr/doug-0152-auditable-ai-governance.md, part 2): a fixed questionnaire per agent, scored
 * in code to a risk tier, with how often it is reviewed. Asked when an agent is made or its reach grows, and a review
 * past its date is a notice to the owners: a notice, never a block.
 */

import { createHash } from "node:crypto";
import { and, type Database, desc, eq, isNull, like, or, rowsOf, schema, sql } from "@dougbot/db";
import { agentManagerIds, managesAgent, REACH_COLUMNS } from "../audience";
import { recordAudit } from "../audit";
import { ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { type NotificationDeps, notify } from "../notifications";
import { requirePermission } from "../organizations";
import { openOrg } from "../standing";
import { requireGovernanceReader } from "./access";
import { SENSITIVE_BUILTIN_SCOPES } from "./data-classes";
import { type AiReach, loadAgentReach, reachGrew, reviewDueAt } from "./inventory";

const { agents, aiImpactAssessments, notifications, organizationMembers } = schema;

/**
 * The questionnaire: yes or no each, its weight in the score. Its words are the apps' (`aiGov.questions.<id>`); a
 * question added later is one more id here and in both languages.
 */
export const IMPACT_QUESTIONS = [
  /** It writes to people outside the team: customers, suppliers, the public. */
  { id: "external_contact", weight: 2 },
  /** It reads personal data of customers or other people. */
  { id: "personal_data", weight: 2 },
  /** It handles sensitive data: health, documents, bank or card details. */
  { id: "sensitive_data", weight: 3 },
  /** It can move money or buy things. */
  { id: "moves_money", weight: 3 },
  /** Its work decides something about a person: hiring, credit, access, a price. */
  { id: "decides_about_people", weight: 3 },
  /** It works on its own, with nobody behind the run (routines, rondas). */
  { id: "acts_unattended", weight: 1 },
  /** It changes code, production systems or deletes data. */
  { id: "changes_production", weight: 2 },
  /** It publishes in the company's name. */
  { id: "publishes_publicly", weight: 1 },
  /** What it makes reaches people without a person looking at it first. */
  { id: "no_human_review", weight: 2 },
] as const;
export type ImpactQuestionId = (typeof IMPACT_QUESTIONS)[number]["id"];
export const IMPACT_QUESTION_IDS: readonly ImpactQuestionId[] = IMPACT_QUESTIONS.map((q) => q.id);

/** How often each tier is reviewed, in days, unless the person says otherwise (within the bounds below). */
export const REVIEW_EVERY_DAYS: Record<schema.AiRiskTier, number> = { high: 90, medium: 180, low: 365 };
export const REVIEW_DAYS_MIN = 30;
export const REVIEW_DAYS_MAX = 365;

/**
 * The tier a set of answers scores to, the same every time: `high` from a score of 8 or two of the heaviest questions,
 * `medium` from 3 or any of the heaviest, else `low`.
 */
export function scoreImpactAssessment(answers: Record<string, boolean>): {
  score: number;
  riskTier: schema.AiRiskTier;
} {
  let score = 0;
  let heavy = 0;
  for (const q of IMPACT_QUESTIONS) {
    if (answers[q.id] !== true) continue;
    score += q.weight;
    if (q.weight === 3) heavy++;
  }
  const riskTier = score >= 8 || heavy >= 2 ? "high" : score >= 3 || heavy >= 1 ? "medium" : "low";
  return { score, riskTier };
}

/** Every question answered, and nothing else. */
function checkedAnswers(answers: Record<string, unknown>): Record<ImpactQuestionId, boolean> {
  const out = {} as Record<ImpactQuestionId, boolean>;
  for (const id of IMPACT_QUESTION_IDS) {
    const v = answers[id];
    if (typeof v !== "boolean") throw new ValidationError(`Answer every question: ${id}`, "aiGov.unanswered", { id });
    out[id] = v;
  }
  const extra = Object.keys(answers).filter((k) => !(IMPACT_QUESTION_IDS as readonly string[]).includes(k));
  if (extra.length) throw new ValidationError(`Unknown questions: ${extra.join(", ")}`);
  return out;
}

export interface ImpactAssessmentView {
  id: string;
  agentId: string;
  answers: Record<string, boolean>;
  riskTier: schema.AiRiskTier;
  score: number;
  reviewEveryDays: number;
  assessedBy: string;
  assessedAt: string;
}

const viewOf = (r: typeof aiImpactAssessments.$inferSelect): ImpactAssessmentView => ({
  id: r.id,
  agentId: r.agentId,
  answers: r.answers,
  riskTier: r.riskTier,
  score: scoreImpactAssessment(r.answers).score,
  reviewEveryDays: r.reviewEveryDays,
  assessedBy: r.assessedBy,
  assessedAt: r.assessedAt.toISOString(),
});

/**
 * Saves a new assessment of an agent: who manages it answers (`managesAgent`), the tier is the code's, the review
 * cadence the tier's unless given. One audit row, the person as actor.
 */
export async function saveImpactAssessment(
  db: Database,
  actorId: string,
  orgId: string,
  agentId: string,
  input: { answers: Record<string, unknown>; reviewEveryDays?: number | null },
): Promise<ImpactAssessmentView> {
  const membership = await requirePermission(db, actorId, orgId, "read");
  const [agent] = await db
    .select({ id: agents.id, name: agents.name, ...REACH_COLUMNS })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), eq(agents.id, agentId), isNull(agents.deletedAt)));
  if (!agent) throw new NotFoundError("Agent not found");
  if (!managesAgent(agent, actorId, membership)) {
    throw new ForbiddenError("Only who manages this agent assesses it", "aiGov.forbidden");
  }
  const answers = checkedAnswers(input.answers);
  const { riskTier } = scoreImpactAssessment(answers);
  const days = input.reviewEveryDays ?? REVIEW_EVERY_DAYS[riskTier];
  if (!Number.isInteger(days) || days < REVIEW_DAYS_MIN || days > REVIEW_DAYS_MAX) {
    throw new ValidationError(`reviewEveryDays must be a whole number from ${REVIEW_DAYS_MIN} to ${REVIEW_DAYS_MAX}`);
  }
  const reach = (await loadAgentReach(db, orgId, [agentId])).get(agentId)?.reach;
  const row = await db.transaction(async (tx) => {
    const [made] = await tx
      .insert(aiImpactAssessments)
      .values({
        orgId,
        agentId,
        answers,
        riskTier,
        reviewEveryDays: days,
        reach: reach ?? { hash: "", classes: [], connections: [] },
        assessedBy: actorId,
      })
      .returning();
    if (!made) throw new Error("assessment insert returned nothing");
    await recordAudit(tx, {
      orgId,
      actor: { type: "person", id: actorId },
      action: "ai.assessment_saved",
      target: { type: "agent", id: agentId },
      details: { name: agent.name, assessmentId: made.id, riskTier, reviewEveryDays: days },
    });
    return made;
  });
  return viewOf(row);
}

/** An agent's assessments, newest first: the governance hub's readers. */
export async function listImpactAssessments(
  db: Database,
  actorId: string,
  orgId: string,
  agentId: string,
): Promise<ImpactAssessmentView[]> {
  await requireGovernanceReader(db, actorId, orgId);
  const rows = await db
    .select()
    .from(aiImpactAssessments)
    .where(and(eq(aiImpactAssessments.orgId, orgId), eq(aiImpactAssessments.agentId, agentId)))
    .orderBy(desc(aiImpactAssessments.assessedAt), desc(aiImpactAssessments.id));
  return rows.map(viewOf);
}

/** Every workspace's owners. */
export async function workspaceOwnerIds(db: Database, orgId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: organizationMembers.userId })
    .from(organizationMembers)
    .where(and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.role, "owner")));
  return rows.map((r) => r.userId);
}

interface LeanAssessmentRow {
  orgId: string;
  agentId: string;
  name: string;
  assessmentId: string | null;
  assessedAt: Date | string | null;
  reviewEveryDays: number | null;
  assessedReach: Pick<AiReach, "connections"> | null;
}

const SENSITIVE_BUILTINS = [...SENSITIVE_BUILTIN_SCOPES];

/**
 * Evaluates unassessed, outgrown-reach, and overdue impact assessments in 2 lean SQL queries (all open orgs when
 * `orgId` is omitted, or one workspace when given), hydrating managers/owners/notices only for orgs with actual work.
 */
async function askAssessmentsLean(
  deps: NotificationDeps,
  now: Date,
  orgId?: string,
): Promise<{ asked: number; overdue: number }> {
  const { db } = deps;
  const rows = rowsOf<LeanAssessmentRow>(
    await db.execute(sql`
      select
        a.org_id as "orgId",
        a.id as "agentId",
        a.name,
        la.id as "assessmentId",
        la.assessed_at as "assessedAt",
        la.review_every_days as "reviewEveryDays",
        la.reach as "assessedReach"
      from agents a
      ${orgId ? sql`` : sql`join organizations on organizations.id = a.org_id`}
      left join lateral (
        select ia.id, ia.assessed_at, ia.review_every_days, ia.reach
        from ai_impact_assessments ia
        where ia.org_id = a.org_id and ia.agent_id = a.id
        order by ia.assessed_at desc, ia.id desc
        limit 1
      ) la on true
      where a.deleted_at is null and a.archived_at is null
        ${orgId ? sql`and a.org_id = ${orgId}` : sql`and ${openOrg}`}
      order by a.org_id, a.name`),
  );
  if (rows.length === 0) return { asked: 0, overdue: 0 };

  const assessedIds = rows.filter((r) => r.assessmentId !== null).map((r) => r.agentId);
  const reachByAgent = new Map<string, string[]>();
  if (assessedIds.length > 0) {
    const scopeRows = rowsOf<{ orgId: string; agentId: string; reachKey: string }>(
      await db.execute(sql`
        select distinct s.org_id as "orgId", s.agent_id as "agentId",
          case when s.connection_id is null then 'scope:' || s.scope else s.connection_id::text end as "reachKey"
        from agent_scopes s
        where s.agent_id in (${sql.join(
          assessedIds.map((id) => sql`${id}::uuid`),
          sql`,`,
        )})
          and (
            ${
              SENSITIVE_BUILTINS.length > 0
                ? sql`(s.connection_id is null and s.scope in (${sql.join(
                    SENSITIVE_BUILTINS.map((sc) => sql`${sc}`),
                    sql`,`,
                  )})) or`
                : sql``
            }
            (s.connection_id is not null and (
              exists (select 1 from connector_connections c where c.org_id = s.org_id and c.id = s.connection_id and c.revoked_at is null)
              or exists (select 1 from mail_accounts m where m.org_id = s.org_id and m.id = s.connection_id)
              or exists (select 1 from db_connections d where d.org_id = s.org_id and d.id = s.connection_id)
            ))
          )`),
    );
    for (const r of scopeRows) {
      const k = `${r.orgId}:${r.agentId}`;
      const list = reachByAgent.get(k);
      if (list) list.push(r.reachKey);
      else reachByAgent.set(k, [r.reachKey]);
    }
  }

  let asked = 0;
  let overdue = 0;
  const byOrg = new Map<string, LeanAssessmentRow[]>();
  for (const r of rows) {
    const list = byOrg.get(r.orgId);
    if (list) list.push(r);
    else byOrg.set(r.orgId, [r]);
  }

  for (const [currentOrgId, orgRows] of byOrg) {
    let owners: string[] | null = null;
    const unassessed = new Map<string, { agentId: string; name: string }[]>();
    for (const r of orgRows) {
      const source = { agentId: r.agentId, label: r.name };
      if (!r.assessmentId || !r.assessedAt || r.reviewEveryDays === null) {
        for (const userId of await agentManagerIds(db, currentOrgId, r.agentId)) {
          const list = unassessed.get(userId) ?? [];
          list.push({ agentId: r.agentId, name: r.name });
          unassessed.set(userId, list);
        }
        continue;
      }
      const keys = (reachByAgent.get(`${currentOrgId}:${r.agentId}`) ?? []).sort();
      const assessedReach = r.assessedReach ?? { connections: [] };
      if (reachGrew(assessedReach, { connections: keys })) {
        const hash = createHash("sha256").update(JSON.stringify(keys)).digest("hex").slice(0, 32);
        const sent = await notify(deps, {
          orgId: currentOrgId,
          userIds: await agentManagerIds(db, currentOrgId, r.agentId),
          kind: "ai_governance",
          groupKey: `ai-gov:reach:${r.agentId}:${hash}`,
          source,
          latest: { reason: "assessment_reach", title: r.name },
        });
        if (sent.length) asked++;
      }
      if (reviewDueAt({ assessedAt: new Date(r.assessedAt), reviewEveryDays: r.reviewEveryDays }) <= now) {
        owners ??= await workspaceOwnerIds(db, currentOrgId);
        const sent = await notify(deps, {
          orgId: currentOrgId,
          userIds: owners,
          kind: "ai_governance",
          groupKey: `ai-gov:overdue:${r.assessmentId}`,
          source,
          latest: { reason: "assessment_overdue", title: r.name },
        });
        if (sent.length) overdue++;
      }
    }
    for (const [userId, agentsOf] of unassessed) asked += await askForNew(deps, currentOrgId, userId, agentsOf);
  }
  return { asked, overdue };
}

/**
 * Cross-workspace assessment notices for the workers' hourly `aiGovernance` tick: every open workspace with a live
 * agent evaluated in 2 lean queries, touching managers/notifications only where action is needed.
 */
export async function askForAssessmentsAll(
  deps: NotificationDeps,
  now = new Date(),
): Promise<{ asked: number; overdue: number }> {
  return askAssessmentsLean(deps, now);
}

/**
 * One workspace's assessment notices: an agent with none (`assessment_new`) or whose reach grew past its last one
 * (`assessment_reach`) to who manages it; a review past its date (`assessment_overdue`) to the owners. Each once (its
 * group key): the same reach, or the same overdue assessment, never twice.
 */
export async function askForAssessments(
  deps: NotificationDeps,
  orgId: string,
  now = new Date(),
): Promise<{ asked: number; overdue: number }> {
  return askAssessmentsLean(deps, now, orgId);
}

/** The group key of one agent's `assessment_new`, and the prefix of a batch's. */
const NEW_KEY = "ai-gov:new:";
const NEW_MANY_KEY = "ai-gov:new-many:";

/**
 * Tells one person of the agents they manage that have no impact assessment and haven't been told of: one at a
 * time as each is made (`assessment_new`, the agent's own key), several at once as one notice (`assessment_new_many`,
 * "N agentes sem avaliação de impacto", keyed by the agents it names). The first tick after deploy, or a team made at
 * once, is one line per person and workspace, never one per agent (docs/adr/doug-0152-auditable-ai-governance.md).
 * Returns how many notices it sent.
 */
async function askForNew(
  deps: NotificationDeps,
  orgId: string,
  userId: string,
  agentsOf: { agentId: string; name: string }[],
): Promise<number> {
  const { db } = deps;
  const told = new Set<string>();
  const before = await db
    .select({ groupKey: notifications.groupKey, latest: notifications.latest })
    .from(notifications)
    .where(
      and(
        eq(notifications.orgId, orgId),
        eq(notifications.userId, userId),
        eq(notifications.kind, "ai_governance"),
        or(like(notifications.groupKey, `${NEW_KEY}%`), like(notifications.groupKey, `${NEW_MANY_KEY}%`)),
      ),
    );
  for (const n of before) {
    if (n.groupKey.startsWith(NEW_KEY)) told.add(n.groupKey.slice(NEW_KEY.length));
    const ids = (n.latest as { agentIds?: unknown }).agentIds;
    if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") told.add(id);
  }
  const pending = agentsOf.filter((a) => !told.has(a.agentId));
  if (pending.length === 0) return 0;
  const [first] = pending;
  if (pending.length === 1 && first) {
    const sent = await notify(deps, {
      orgId,
      userIds: [userId],
      kind: "ai_governance",
      groupKey: `${NEW_KEY}${first.agentId}`,
      source: { agentId: first.agentId, label: first.name },
      latest: { reason: "assessment_new", title: first.name },
    });
    return sent.length ? 1 : 0;
  }
  const agentIds = pending.map((a) => a.agentId).sort();
  const key = createHash("sha256").update(agentIds.join(",")).digest("hex").slice(0, 32);
  const sent = await notify(deps, {
    orgId,
    userIds: [userId],
    kind: "ai_governance",
    groupKey: `${NEW_MANY_KEY}${key}`,
    source: {},
    // `names` says how many ("N agentes"); `agentIds` what it told of, so none of them is told again.
    latest: { reason: "assessment_new_many", title: first?.name ?? "", names: pending.map((a) => a.name), agentIds },
  });
  return sent.length ? 1 : 0;
}
