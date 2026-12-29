import { holdEvents } from "@dougbot/adapters";
import { and, type Database, eq, inArray, isNotNull, lte, schema, sql } from "@dougbot/db";
import type { MeetingStructuredSummary } from "@dougbot/ui/meeting-insights";
import { recordAudit } from "./audit";
import { actingFor, runAutomatically } from "./audit-chain";
import { requireChannelAccess } from "./channels";
import { ForbiddenError, NotFoundError } from "./errors";
import { checkGuardrailPause } from "./guardrails";
import { assigneesOf } from "./issue-assignees";
import { createIssue } from "./issues";
import type { MeetingDeps } from "./meetings";
import { meetingSummaryOf, writeMeetingStructuredSummary } from "./meetings-insights";
import { notify } from "./notifications";
import { can } from "./organizations";
import { normalOf } from "./search-normalization";
import { workRefusal } from "./standing";
import { taskReadersAmong, taskSeenSql } from "./task-access";

const {
  meetingSessions: sessions,
  meetingCalendarRules: rules,
  meetingSegments,
  organizationMembers,
  users,
  issues,
} = schema;
type Session = typeof sessions.$inferSelect;
type Deps = Pick<MeetingDeps, "db" | "pubsub" | "now" | "log">;
const DAY = 86_400_000;

async function access(db: Database, row: Session, userId: string) {
  try {
    return await requireChannelAccess(db, userId, row.orgId, row.channelId);
  } catch (error) {
    if (error instanceof ForbiddenError || error instanceof NotFoundError) return null;
    throw error;
  }
}

// An unverified name can only suggest a human already reading the meeting. Never accept ids, addresses,
// agents, partial or ambiguous names, or an owner invented by the model without a supporting speech line.
async function owners(db: Database, row: Session, summary: MeetingStructuredSummary) {
  const orgId = row.orgId;
  const quotes = summary.actionItems.flatMap((a) => (a.quoteSeq == null ? [] : [a.quoteSeq]));
  const result = new Map<string, string>();
  if (!quotes.length) return result;
  const speech = await db
    .select({ seq: meetingSegments.seq, speaker: meetingSegments.speakerName, text: meetingSegments.text })
    .from(meetingSegments)
    .where(
      and(
        eq(meetingSegments.orgId, orgId),
        eq(meetingSegments.sessionId, row.id),
        eq(meetingSegments.kind, "speech"),
        inArray(meetingSegments.seq, quotes),
      ),
    );
  const members = await db
    .select({ id: users.id, name: users.name })
    .from(organizationMembers)
    .innerJoin(users, eq(users.id, organizationMembers.userId))
    .where(eq(organizationMembers.orgId, orgId));
  const names = new Map<string, string | null>();
  for (const m of members) {
    const name = normalOf(m.name.trim());
    names.set(name, names.has(name) ? null : m.id);
  }
  for (const item of summary.actionItems) {
    const hint = normalOf(item.ownerHint?.trim() ?? "");
    if (!/^[a-z][a-z '-]{1,79}$/.test(hint)) continue;
    const person = names.get(hint);
    const quote = speech.find((q) => q.seq === item.quoteSeq);
    if (!person || !quote) continue;
    const words = normalOf(quote.text);
    const spoke = normalOf(quote.speaker.trim()) === hint && /\b(vou|preciso|i will|i'll)\b/.test(words);
    if (!spoke && !new RegExp(`\\b${hint} (vai|fica com|ficou com|will)\\b`).test(words)) continue;
    if (await access(db, row, person)) result.set(item.id, person);
  }
  return result;
}

async function makeTasks(deps: Deps, row: Session, userId: string, summary: MeetingStructuredSummary) {
  const byItem = await owners(deps.db, row, summary);
  const day = (row.startedAt ?? row.createdAt).toLocaleDateString("pt-BR", { timeZone: "UTC" });
  for (const [index, item] of summary.actionItems.entries()) {
    if (item.issueId) continue;
    const person = byItem.get(item.id);
    // Administrators see every task, including those from DMs. The app reads the words from the
    // protected meeting when the task opens. No transcript text can enter an agent's work queue.
    const issue = await createIssue(deps, { type: "person", userId }, row.orgId, {
      title: `Reunião de ${day} · Próximo passo ${index + 1}`,
      channelId: row.channelId,
      source: { type: "meeting", sessionId: row.id },
      assignees: person ? [{ type: "person", id: person }] : [],
    });
    item.issueId = issue.id;
    item.issueNumber = issue.number;
  }
}

async function remind(deps: Deps, row: Session, userId: string, summary: MeetingStructuredSummary) {
  const ids = summary.actionItems.flatMap((a) => (a.issueId ? [a.issueId] : []));
  if (!ids.length) return 0;
  const open = await deps.db
    .select({ id: issues.id, number: issues.number })
    .from(issues)
    .where(
      and(
        eq(issues.orgId, row.orgId),
        inArray(issues.id, ids),
        inArray(issues.status, ["todo", "in_progress", "in_review"]),
        taskSeenSql("issues", sql`${userId}::text`),
      ),
    )
    .orderBy(issues.id)
    .for("update");
  const assigned = await assigneesOf(
    deps.db,
    open.map((t) => t.id),
  );
  let sent = 0;
  for (const issue of open) {
    const people = assigned.get(issue.id);
    const recipients = people ? people.filter((p) => p.type === "person").map((p) => p.id) : [userId];
    for (const id of await taskReadersAmong(deps.db, issue.id, recipients)) {
      if (!(await access(deps.db, row, id))) continue;
      const notices = await notify(deps, {
        orgId: row.orgId,
        userIds: [id],
        kind: "task_reminder",
        actor: id === userId ? null : { type: "user", id: userId },
        groupKey: `meeting_action:${row.id}:${issue.id}`,
        source: { issueId: issue.id, issueNumber: issue.number },
        latest: {
          reason: "meeting_action",
          title: people ? "Como ficou o combinado da reunião?" : "Quem vai cuidar deste combinado da reunião?",
        },
      });
      sent += notices.length;
    }
  }
  return sent;
}

/** One locked transition, shared by finalization and crash recovery. Manual sends lock this same row. */
export async function followMeetingActions(deps: Deps, orgId: string, sessionId: string, afterMinutes = false) {
  const now = deps.now?.() ?? new Date();
  const here = and(eq(sessions.orgId, orgId), eq(sessions.id, sessionId));
  const events = holdEvents(deps.pubsub);
  const result = await runAutomatically({ cause: { type: "sync", id: sessionId } }, () =>
    deps.db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(sessions)
        .where(
          and(
            here,
            isNotNull(sessions.actionCheckAt),
            afterMinutes ? eq(sessions.actionTasksCreated, false) : lte(sessions.actionCheckAt, now),
          ),
        )
        .for("update");
      if (!row?.finalizedAt) return null;
      const userId = row.requestedByUserId;
      const [rule] = userId
        ? await tx
            .select({ days: rules.followUpDays })
            .from(rules)
            .where(and(eq(rules.orgId, orgId), eq(rules.userId, userId)))
        : [];
      const reader = userId && rule?.days ? await access(tx, row, userId) : null;
      if (
        !userId ||
        !rule?.days ||
        !reader ||
        !can(reader.membership, "post") ||
        !can(reader.workspace, "post") ||
        workRefusal(reader.workspace.standing) ||
        (await checkGuardrailPause(tx, orgId, { agentId: row.agentId, personWaiting: false }))
      ) {
        await tx.update(sessions).set({ actionCheckAt: null }).where(here);
        return null;
      }
      const local = { ...deps, db: tx, pubsub: events.pubsub };
      // A restart between ending the session and saving the minutes: rebuild from speech, with no network in the lock.
      const summary =
        meetingSummaryOf(row.summaryJson) ??
        meetingSummaryOf((await writeMeetingStructuredSummary(local, row, "executive")).summaryJson);
      if (!summary) throw new Error("Missing meeting summary");
      const creating = !row.actionTasksCreated;
      if (creating) await makeTasks(local, row, userId, summary);
      const reminders = creating ? 0 : await remind(local, row, userId, summary);
      const [updated] = await tx
        .update(sessions)
        .set({
          summaryJson: { ...summary },
          actionTasksCreated: summary.actionItems.some((item) => item.issueId !== null),
          actionCheckAt: creating && summary.actionItems.length ? new Date(now.getTime() + rule.days * DAY) : null,
          updatedAt: now,
        })
        .where(here)
        .returning();
      await recordAudit(tx, {
        orgId,
        ...actingFor(userId),
        action: creating ? "meeting.actions_tracked" : "meeting.actions_reminded",
        channelId: row.channelId,
        target: { type: "meeting_session", id: sessionId },
        details: { items: summary.actionItems.length, reminders },
      });
      return updated;
    }),
  );
  await events.flush();
  return result;
}

export async function sweepMeetingActions(deps: Deps): Promise<number> {
  const due = await deps.db
    .select({ orgId: sessions.orgId, id: sessions.id })
    .from(sessions)
    .where(lte(sessions.actionCheckAt, deps.now?.() ?? new Date()))
    .orderBy(sessions.actionCheckAt)
    .limit(25);
  for (const row of due) {
    try {
      await followMeetingActions(deps, row.orgId, row.id);
    } catch {
      deps.log?.warn("meeting action check failed", { sessionId: row.id });
    }
  }
  return due.length;
}
