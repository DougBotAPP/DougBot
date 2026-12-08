/**
 * Impact assessments (docs/adr/doug-0152-auditable-ai-governance.md, part 2): a fixed questionnaire per agent, scored
 * in code to a risk tier, with how often it is reviewed. Asked when an agent is made or its reach grows, and a review
 * past its date is a notice to the owners: a notice, never a block.
 */

import { and, type Database, desc, eq, isNull, schema } from "@dougbot/db";
import { agentManagerIds, managesAgent, REACH_COLUMNS } from "../audience";
import { recordAudit } from "../audit";
import { ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { type NotificationDeps, notify } from "../notifications";
import { requirePermission } from "../organizations";
import { requireGovernanceReader } from "./access";
import { aiInventoryOf, loadAgentReach } from "./inventory";

const { agents, aiImpactAssessments, organizationMembers } = schema;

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
  const { db } = deps;
  const systems = await aiInventoryOf(db, orgId, now);
  let asked = 0;
  let overdue = 0;
  let owners: string[] | null = null;
  for (const s of systems) {
    const source = { agentId: s.agentId, label: s.name };
    if (!s.assessment || s.assessment.reachGrew) {
      const reason = s.assessment ? "assessment_reach" : "assessment_new";
      const sent = await notify(deps, {
        orgId,
        userIds: await agentManagerIds(db, orgId, s.agentId),
        kind: "ai_governance",
        groupKey: s.assessment ? `ai-gov:reach:${s.agentId}:${s.reach.hash}` : `ai-gov:new:${s.agentId}`,
        source,
        latest: { reason, title: s.name },
      });
      if (sent.length) asked++;
    }
    if (s.assessment?.overdue) {
      owners ??= await workspaceOwnerIds(db, orgId);
      const sent = await notify(deps, {
        orgId,
        userIds: owners,
        kind: "ai_governance",
        groupKey: `ai-gov:overdue:${s.assessment.id}`,
        source,
        latest: { reason: "assessment_overdue", title: s.name },
      });
      if (sent.length) overdue++;
    }
  }
  return { asked, overdue };
}
