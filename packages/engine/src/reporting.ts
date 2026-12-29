import type { PubSub } from "@dougbot/adapters";
import { and, type Database, type Executor, eq, isNull, schema, sql } from "@dougbot/db";
import { MAX_LINE_DEPTH, reportingLines } from "@dougbot/tokens/reporting";
import { managesAgent, REACH_COLUMNS } from "./audience";
import { recordAuditBatch } from "./audit";
import { actingFor } from "./audit-chain";
import { invalidateOrg } from "./cache";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishAgentsChanged } from "./events";
import { requirePermission } from "./organizations";
import { forgetTeam } from "./team";

const { agents } = schema;

/**
 * "Responde a" (ADR 0148 addendum): an agent's line to the agent it reports to. It says where news goes by default and
 * who may always call whom (`inLine`); it grants nothing. Lodi stays out of it at either end: it reaches what each
 * person reaches already.
 */

/** Agents in one line, top to bottom: Lodi, then this many, then a specialist fit `MAX_CONSULTATION_CHAIN`. */
export { MAX_LINE_DEPTH };

export interface ReportsToChange {
  agentId: string;
  reportsToAgentId: string | null;
}

interface LineRow {
  id: string;
  builtin: string | null;
  reportsToAgentId: string | null;
}

/**
 * Why `agentId` can't report to `to` given the lines in `rows` (null: it can). Refused: itself, Lodi at either end, an
 * agent not here, a loop, or a line deeper than `MAX_LINE_DEPTH` agents.
 */
export function lineRefusal(
  rows: ReadonlyMap<string, LineRow>,
  agentId: string,
  to: string | null,
  lines = reportingLines(rows.values()),
): string | null {
  const agent = rows.get(agentId);
  if (!agent) return "That agent isn't in this workspace.";
  if (agent.builtin) return "The right hand reports to nobody: it works with each person directly.";
  if (to === null) return null;
  if (to === agentId) return "An agent can't report to itself.";
  const sup = rows.get(to);
  if (!sup) return "That supervisor isn't an agent of this workspace.";
  if (sup.builtin) return "Nobody reports to the right hand: it already reaches everyone each person reaches.";
  const reason = lines.check(agentId)(to);
  if (reason === "loop") return "That would make a loop: the supervisor already reports to this agent.";
  if (reason === "depth") return `A line holds at most ${MAX_LINE_DEPTH} agents, top to bottom.`;
  return null;
}

async function lineRows(db: Executor, orgId: string, lock = false) {
  const query = db
    .select({ id: agents.id, ...REACH_COLUMNS, builtin: agents.builtin, reportsToAgentId: agents.reportsToAgentId })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), isNull(agents.archivedAt)));
  // Lock in a consistent order before checking edges. Concurrent batches must see each other’s changes.
  const rows = await (lock ? query.orderBy(agents.id).for("no key update") : query);
  return new Map(rows.map((r) => [r.id, r]));
}

/** Why a line can't be set now, read from the database (the settings card's check). */
export async function reportsToRefusal(db: Executor, orgId: string, agentId: string, to: string | null) {
  return lineRefusal(await lineRows(db, orgId), agentId, to);
}

/**
 * Sets who each agent reports to, in order, as `actorId` (who manages each of them and each agent they put one under,
 * `managesAgent`), at once: each change is checked against the lines as the ones before it left them, and all apply
 * or none. Returns what they were, for Desfazer (the same call with `previous`). A setor's "Supervisor" is one call
 * with its agents.
 */
export async function setReportsTo(
  deps: { db: Database; pubsub?: PubSub },
  actorId: string,
  orgId: string,
  changes: ReportsToChange[],
): Promise<{ previous: ReportsToChange[] }> {
  const membership = await requirePermission(deps.db, actorId, orgId, "manage_agents");
  if (changes.length === 0) return { previous: [] };
  const previous = await deps.db.transaction(async (tx) => {
    const rows = await lineRows(tx, orgId, true);
    const lines = reportingLines(rows.values());
    const before = new Map<string, string | null>();
    const steps: { agentId: string; from: string | null; to: string | null }[] = [];
    for (const { agentId, reportsToAgentId: to } of changes) {
      const row = rows.get(agentId);
      if (!row) throw new NotFoundError("Agent not found");
      if (!managesAgent(row, actorId, membership))
        throw new ForbiddenError("Only who manages the agent changes its line");
      const why = lineRefusal(rows, agentId, to, lines);
      if (why) throw new ValidationError(why, "agent.reports_to");
      const from = row.reportsToAgentId;
      if (from === to) continue;
      // The supervisor gains calls to its new report and team_status (ADR 0085).
      const supervisor = to && rows.get(to);
      if (supervisor && !managesAgent(supervisor, actorId, membership))
        throw new ForbiddenError("Only who manages an agent puts others under it");
      if (!before.has(agentId)) before.set(agentId, from);
      steps.push({ agentId, from, to });
      row.reportsToAgentId = to;
      lines.move(agentId, to);
    }
    if (!steps.length) return [];
    // A row may move more than once. Write each final edge once and audit every transition in order.
    const values = Array.from(before.keys(), (id) => sql`(${id}::uuid, ${rows.get(id)?.reportsToAgentId}::uuid)`);
    await tx.execute(sql`update ${agents} as a set reports_to_agent_id = line.supervisor, updated_at = now()
      from (values ${sql.join(values, sql`,`)}) as line(id,supervisor) where a.org_id = ${orgId}::uuid and a.id = line.id`);
    await recordAuditBatch(
      tx,
      orgId,
      steps.map(({ agentId, from, to }) => ({
        ...actingFor(actorId),
        action: "agent.reports_to_changed",
        target: { type: "agent", id: agentId },
        details: { from, to },
      })),
    );
    // Keep first-touch order where possible. If it creates a temporary loop or excessive depth,
    // undo the individual moves backwards, retracing only states that already passed validation.
    for (const [id, to] of before) {
      if (to && lines.check(id)(to))
        return steps.reverse().map(({ agentId, from }) => ({ agentId, reportsToAgentId: from }));
      lines.move(id, to);
    }
    return Array.from(before, ([agentId, reportsToAgentId]) => ({ agentId, reportsToAgentId }));
  });
  if (previous.length > 0) {
    forgetTeam(orgId);
    invalidateOrg(orgId);
    await publishAgentsChanged(deps.pubsub, orgId);
  }
  return { previous };
}

/**
 * "# Your line" for an agent's context: who it reports to and who reports to it, always, past the team's cut
 * (`TEAM_IN_PROMPT`). Empty for an agent in no line, so most prompts don't grow.
 */
export function linePrompt(
  team: readonly { id: string; handle: string; role: string; reportsToAgentId?: string | null }[],
  selfId: string,
) {
  const self = team.find((a) => a.id === selfId);
  if (!self) return "";
  const up = self.reportsToAgentId ? team.find((a) => a.id === self.reportsToAgentId) : undefined;
  const reports = team.filter((a) => a.reportsToAgentId === selfId);
  if (!up && reports.length === 0) return "";
  const who = (a: { handle: string; role: string }) => `@${a.handle}${a.role ? ` (${a.role})` : ""}`;
  return [
    "# Your line",
    up
      ? `You report to ${who(up)}: tell it what it should know of your work, and when work stalls with nobody to ask (a routine), ask it with ask_agent.`
      : "",
    reports.length
      ? `These agents report to you: ${reports.map(who).join(", ")}. You may always ask them or hand them work; team_status shows what they are doing.`
      : "",
    "It says who to tell, never what anyone may do: approvals stay with people.",
  ]
    .filter(Boolean)
    .join("\n");
}
