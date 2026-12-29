import { and, asc, type Executor, eq, inArray, type SQL, schema, sql, textArray } from "@dougbot/db";
import { ValidationError } from "./errors";
import { addToGroup } from "./groups";
import { finishQueueAppends, queueEndSql } from "./task-queue";

const { issueAssignees } = schema;

/** One of the people and agents who have a task (ADR 0188). */
export interface Assignee {
  type: "person" | "agent";
  id: string;
}

export const ASSIGNEES_MAX = 20;

export const assigneeKey = (a: Assignee) => `${a.type}:${a.id}`;

const storedId = (actor: Assignee) => (actor.type === "agent" ? actor.id.toLowerCase() : actor.id);

/** The list as stored: each once, in the order given. */
export function cleanAssignees(list: readonly Assignee[]): Assignee[] {
  // UUIDs have one spelling in text columns. People keep their case-sensitive IDs.
  const unique = new Map<string, Assignee>();
  for (const value of list) {
    const actor = { type: value.type, id: storedId(value) };
    unique.set(assigneeKey(actor), actor);
  }
  const out = [...unique.values()];
  if (out.length > ASSIGNEES_MAX) throw new ValidationError(`A task has at most ${ASSIGNEES_MAX} assignees`);
  return out;
}

export const sameAssignees = (a: readonly Assignee[], b: readonly Assignee[]) =>
  a.length === b.length && a.every((x, k) => assigneeKey(x) === assigneeKey(b[k] as Assignee));

/** Those of `list` that `other` doesn't have. */
export const assigneesNotIn = (list: readonly Assignee[], other: readonly Assignee[]) => {
  const have = new Set(other.map(assigneeKey));
  return list.filter((a) => !have.has(assigneeKey(a)));
};

/** Who has each of these tasks, in order; a task with nobody isn't in the map. */
export async function assigneesOf(db: Executor, issueIds: string[]): Promise<Map<string, Assignee[]>> {
  const out = new Map<string, Assignee[]>();
  if (issueIds.length === 0) return out;
  const rows = await db
    .select({ issueId: issueAssignees.issueId, type: issueAssignees.assigneeType, id: issueAssignees.assigneeId })
    .from(issueAssignees)
    .where(inArray(issueAssignees.issueId, issueIds))
    .orderBy(asc(issueAssignees.position), asc(issueAssignees.createdAt));
  for (const { issueId, type, id } of rows) addToGroup(out, issueId, { type: type as Assignee["type"], id });
  return out;
}

export const assigneesOfIssue = async (db: Executor, issueId: string) =>
  (await assigneesOf(db, [issueId])).get(issueId) ?? [];

/**
 * Replaces who has the task with `list`, in its order. Whoever stays keeps their place in their queue and their plan; someone new
 * gets the task at the end of theirs (ADR doug-0022, addendum 2026-11-20).
 */
export async function setAssignees(
  tx: Executor,
  issue: { id: string; orgId: string },
  list: readonly Assignee[],
  fresh = false,
) {
  const { orgId, id: issueId } = issue;
  if (!fresh)
    await tx
      .delete(issueAssignees)
      .where(
        and(
          eq(issueAssignees.issueId, issueId),
          sql`not ((assignee_type || ':' || assignee_id) = any(${textArray(list.map(assigneeKey))}))`,
        ),
      );
  if (!list.length) return;
  // Update only display order for retained assignments. Concurrent agenda edits stay on the same row.
  const rows = await tx
    .insert(issueAssignees)
    .values(
      list.map((a, position) => ({
        orgId,
        issueId,
        assigneeType: a.type,
        assigneeId: a.id,
        position,
        queuePosition: queueEndSql(orgId, a),
      })),
    )
    .onConflictDoUpdate({
      target: [issueAssignees.issueId, issueAssignees.assigneeType, issueAssignees.assigneeId],
      set: { position: sql`excluded.position` },
    })
    .returning({ id: issueAssignees.id, position: issueAssignees.queuePosition });
  await finishQueueAppends(tx, rows);
}

const matches = (actor: Assignee) =>
  and(eq(issueAssignees.assigneeType, actor.type), eq(issueAssignees.assigneeId, storedId(actor)));

export async function isAssigned(db: Executor, issueId: string, a: Assignee, orgId?: string) {
  const [row] = await db
    .select({ id: issueAssignees.id })
    .from(issueAssignees)
    .where(
      and(
        eq(issueAssignees.issueId, issueId),
        matches(a),
        orgId === undefined ? undefined : eq(issueAssignees.orgId, orgId),
      ),
    );
  return Boolean(row);
}

/**
 * Whether someone has the task, as a condition over the `issues` rows named `alias`. `id` is text: a person's id, or an
 * agent's cast to text.
 */
export const assignedSql = (alias: string, type: Assignee["type"], id: SQL) =>
  sql`exists (select 1 from ${issueAssignees} ia where ia.issue_id = ${sql.raw(alias)}.id
    and ia.assignee_type = ${type} and ia.assignee_id = ${id})`;

/**
 * Takes someone off every task of the workspace: a person who left it, an agent archived or deleted (ADR 0188).
 * Returns the tasks they were on.
 */
export async function dropAssignee(tx: Executor, orgId: string, a: Assignee): Promise<string[]> {
  const rows = await tx
    .delete(issueAssignees)
    .where(and(eq(issueAssignees.orgId, orgId), matches(a)))
    .returning({ issueId: issueAssignees.issueId });
  return rows.map((r) => r.issueId);
}
