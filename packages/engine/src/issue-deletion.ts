import { and, eq, inArray, isNull, or, schema, sql } from "@dougbot/db";
import type { AgentDeletionDeps } from "./agent-deletion";
import { recordAudit } from "./audit";
import { actingFor } from "./audit-chain";
import { stopRun } from "./cancel";
import { CHANNEL_DELETE_JOB, endChannelWork } from "./channel-deletion";
import { ForbiddenError } from "./errors";
import { findVisible, publishToTaskReaders, taskAudienceOf, tiedPeople } from "./issues";
import { clearIssueNotifications } from "./notifications";
import { can, requireActiveMembership } from "./organizations";
import { ACTIVE_RUN_STATUSES } from "./run-inbox";
import { taskSeenSql } from "./task-access";

const { agentRuns, agentWorks, calendarEvents, channels, issues, outbox, wikiLinks } = schema;

type IssueRow = typeof issues.$inferSelect;

async function pMap<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>) {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        out[index] = await fn(items[index] as T);
      }
    }),
  );
  return out;
}

/**
 * Who may delete a task they can see: who created it, an administrator, and, as a task an agent or an integration
 * made has no person behind it, whoever may give agents work. Mirrors `canDeleteIssue` in
 * packages/client/src/lib/issues.ts.
 */
function mayDelete(membership: Parameters<typeof can>[0], issue: IssueRow, userId: string) {
  if (issue.createdByType === "person" && issue.createdById === userId) return true;
  if (issue.createdByType !== "person" && can(membership, "assign_work")) return true;
  return can(membership, "administrator");
}

/** Its steps, all the way down, that `userId` can see; a step they can't see stays, as a task of its own. */
async function visibleSteps(deps: AgentDeletionDeps, userId: string, isAdmin: boolean, root: IssueRow) {
  const found: IssueRow[] = [];
  const seen = new Set([root.id]);
  let parents = [root.id];
  const visibility = isAdmin ? undefined : taskSeenSql("issues", sql`${userId}::text`, { notAdmin: true });
  while (parents.length > 0) {
    const rows = await deps.db
      .select()
      .from(issues)
      .where(and(eq(issues.orgId, root.orgId), inArray(issues.parentIssueId, parents), visibility));
    const next: IssueRow[] = [];
    for (const r of rows) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      next.push(r);
    }
    found.push(...next);
    parents = next.map((r) => r.id);
  }
  return found;
}

/**
 * Deletes a task for good, with its steps and its conversation (`channel.delete` takes what that held). What an agent
 * is doing on it stops first, as if the person pressed stop, so the work's end still reaches where it was asked. Its
 * number is never given again. The audit log keeps who deleted it and its title.
 */
export async function deleteIssue(deps: AgentDeletionDeps, userId: string, orgId: string, issueId: string) {
  const { db } = deps;
  const membership = await requireActiveMembership(db, userId, orgId);
  const issue = await findVisible(db, { type: "person", userId }, orgId, { id: issueId });
  if (!mayDelete(membership, issue, userId))
    throw new ForbiddenError("Only who created this task or an administrator can delete it", "issue.delete_forbidden");
  const gone = [issue, ...(await visibleSteps(deps, userId, can(membership, "administrator"), issue))];
  const ids = gone.map((r) => r.id);
  const rooms = [...new Set(gone.flatMap((r) => (r.conversationChannelId ? [r.conversationChannelId] : [])))];

  const works = await db
    .select({ id: agentWorks.id })
    .from(agentWorks)
    .where(and(eq(agentWorks.orgId, orgId), inArray(agentWorks.issueId, ids), isNull(agentWorks.finishedAt)));
  const live = await db
    .select({ run: agentRuns, kind: channels.kind })
    .from(agentRuns)
    .leftJoin(channels, eq(channels.id, agentRuns.channelId))
    .where(
      and(
        eq(agentRuns.orgId, orgId),
        inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]),
        or(
          inArray(agentRuns.issueId, ids),
          inArray(agentRuns.channelId, rooms),
          inArray(
            agentRuns.workId,
            works.map((w) => w.id),
          ),
        ),
      ),
    );
  if (live.length > 0) {
    await pMap(live, 8, ({ run, kind }) =>
      stopRun(deps, orgId, run, kind, { type: "person", id: userId }, { forAll: true }).catch(() => null),
    );
  }

  await db.transaction(async (tx) => {
    const now = new Date();
    const goneRooms =
      rooms.length > 0
        ? await tx
            .update(channels)
            .set({
              archivedAt: sql`coalesce(${channels.archivedAt}, now())`,
              deletedAt: now,
              name: sql`'deleted-' || ${channels.id}::text`,
              categoryId: null,
            })
            .where(and(eq(channels.orgId, orgId), inArray(channels.id, rooms), isNull(channels.deletedAt)))
            .returning({ id: channels.id })
        : [];
    await tx
      .update(agentRuns)
      .set({ issueId: null })
      .where(and(eq(agentRuns.orgId, orgId), inArray(agentRuns.issueId, ids)));
    await tx
      .update(calendarEvents)
      .set({ issueId: null })
      .where(and(eq(calendarEvents.orgId, orgId), inArray(calendarEvents.issueId, ids)));
    await tx
      .delete(wikiLinks)
      .where(and(eq(wikiLinks.orgId, orgId), eq(wikiLinks.fromType, "issue"), inArray(wikiLinks.fromId, ids)));
    await tx.delete(issues).where(and(eq(issues.orgId, orgId), inArray(issues.id, ids)));
    const jobs = [
      ...goneRooms.map((room) => ({
        orgId,
        kind: CHANNEL_DELETE_JOB,
        payload: { channelId: room.id } as Record<string, unknown>,
        dedupeKey: `${CHANNEL_DELETE_JOB}:${room.id}` as string | null,
        nextAttemptAt: now,
        maxAttempts: 8,
      })),
      ...ids.map((id) => ({
        orgId,
        kind: "search.index",
        payload: { kind: "issue", sourceId: id } as Record<string, unknown>,
        dedupeKey: null as string | null,
        nextAttemptAt: now,
        maxAttempts: 8,
      })),
    ];
    if (jobs.length > 0) await tx.insert(outbox).values(jobs).onConflictDoNothing();
    await recordAudit(tx, {
      orgId,
      ...actingFor(userId),
      action: "issue.deleted",
      target: { type: "issue", id: issue.id },
      details: { number: issue.number, title: issue.title, steps: ids.length - 1 },
    });
  });
  if (rooms.length > 0) await pMap(rooms, 8, (room) => endChannelWork(deps, userId, orgId, room));
  await clearIssueNotifications(deps, orgId, ids);
  const tied = await tiedPeople(db, gone);
  await pMap(gone, 8, (r) =>
    publishToTaskReaders(
      deps,
      orgId,
      { channelId: r.channelId, audience: taskAudienceOf(r, tied) },
      { type: "issue.deleted", issueId: r.id, number: r.number },
    ),
  );
}
