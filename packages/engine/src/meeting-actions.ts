import { holdEvents } from "@dougbot/adapters";
import { and, type Database, eq, inArray, isNotNull, lte, rowsOf, schema, sql } from "@dougbot/db";
import type { MeetingStructuredSummary } from "@dougbot/ui/meeting-insights";
import { recordAudit } from "./audit";
import { actingFor, runAutomatically } from "./audit-chain";
import { markOrgResource } from "./cache";
import { requireChannelAccess } from "./channels";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishChannelEvent, publishOrgEvent, publishUserEvent } from "./events";
import { checkGuardrailPause } from "./guardrails";
import { assigneesOf } from "./issue-assignees";
import { boardColumns, columnOf, topRank } from "./issue-columns";
import { type IssueView, taskAudienceOf, tiedPeople } from "./issues";
import type { MeetingDeps } from "./meetings";
import { meetingSummaryOf, writeMeetingStructuredSummary } from "./meetings-insights";
import { type BatchNotificationItem, insertNotificationsBatch } from "./notify-batch";
import { can, getMembership } from "./organizations";
import { membersWhoMaySql } from "./permissions";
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
  issueAssignees,
  issueActivity,
  issueCounters,
  channels,
  channelMembers,
  outbox,
} = schema;
type Session = typeof sessions.$inferSelect;
type Deps = Pick<MeetingDeps, "db" | "pubsub" | "now" | "log">;
type ChannelReader = NonNullable<Awaited<ReturnType<typeof access>>>;
type TaskScope = { channelId: string | null; restricted: boolean; audienceUserIds: string[] };
const DAY = 86_400_000;

async function access(db: Database, row: Session, userId: string) {
  try {
    return await requireChannelAccess(db, userId, row.orgId, row.channelId);
  } catch (error) {
    if (error instanceof ForbiddenError || error instanceof NotFoundError) return null;
    throw error;
  }
}

/** Mirrors `conversationOf` in `issues.ts` for non-standard (`task`/`file`) meeting channels. */
async function conversationOf(
  db: Database,
  orgId: string,
  channelId: string,
  depth = 0,
): Promise<{ tiedTo: string | null; scope: TaskScope | null }> {
  const [file] = await db
    .select({
      channelId: schema.artifacts.channelId,
      share: schema.artifacts.share,
      createdByType: schema.artifacts.createdByType,
      createdById: schema.artifacts.createdById,
    })
    .from(schema.artifacts)
    .where(and(eq(schema.artifacts.orgId, orgId), eq(schema.artifacts.conversationChannelId, channelId)));
  if (file) {
    if (file.share === "everyone") return { tiedTo: null, scope: null };
    if (!file.channelId) {
      const maker = file.createdByType === "person" ? [file.createdById] : [];
      return { tiedTo: null, scope: { channelId: null, restricted: true, audienceUserIds: maker } };
    }
    return depth < 4 ? conversationOf(db, orgId, file.channelId, depth + 1) : { tiedTo: channelId, scope: null };
  }
  const [row] = await db
    .select({
      kind: channels.kind,
      visibility: channels.visibility,
      taskChannelId: issues.channelId,
      restricted: issues.restricted,
      audienceUserIds: issues.audienceUserIds,
      people: sql<boolean>`exists (select 1 from ${channelMembers} cm
        where cm.channel_id = ${channels.id} and cm.user_id is not null)`,
    })
    .from(channels)
    .leftJoin(issues, eq(issues.conversationChannelId, channels.id))
    .where(and(eq(channels.id, channelId), eq(channels.orgId, orgId)));
  if (row?.kind === "task")
    return {
      tiedTo: row.taskChannelId,
      scope: {
        channelId: row.taskChannelId,
        restricted: row.restricted === true,
        audienceUserIds: row.audienceUserIds ?? [],
      },
    };
  const open = !row?.people || (row.kind === "channel" && row.visibility === "public");
  return { tiedTo: open ? null : channelId, scope: null };
}

// An unverified name can only suggest a human already reading the meeting. Never accept ids, addresses,
// agents, partial or ambiguous names, or an owner invented by the model without a supporting speech line.
async function owners(
  db: Database,
  row: Session,
  summary: MeetingStructuredSummary,
  knownAccess: Map<string, boolean>,
) {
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
  const speechBySeq = new Map(speech.map((q) => [q.seq, q]));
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
    const quote = item.quoteSeq != null ? speechBySeq.get(item.quoteSeq) : undefined;
    if (!person || !quote) continue;
    const words = normalOf(quote.text);
    const spoke = normalOf(quote.speaker.trim()) === hint && /\b(vou|preciso|i will|i'll)\b/.test(words);
    if (!spoke && !new RegExp(`\\b${hint} (vai|fica com|ficou com|will)\\b`).test(words)) continue;
    let allowed = knownAccess.get(person);
    if (allowed === undefined) {
      allowed = Boolean(await access(db, row, person));
      knownAccess.set(person, allowed);
    }
    if (allowed) result.set(item.id, person);
  }
  return result;
}

async function makeTasks(
  deps: Deps,
  row: Session,
  userId: string,
  reader: ChannelReader,
  summary: MeetingStructuredSummary,
) {
  const pending = summary.actionItems.map((item, index) => ({ item, index })).filter(({ item }) => !item.issueId);
  if (pending.length === 0) return;

  const { db } = deps;
  const knownAccess = new Map<string, boolean>([[userId, true]]);
  const byItem = await owners(db, row, summary, knownAccess);
  const day = (row.startedAt ?? row.createdAt).toLocaleDateString("pt-BR", { timeZone: "UTC" });

  // Resolve task visibility scope once for the session's channel (mirrors `createIssue`).
  const isStandardChannel = reader.channel.kind === "channel" || reader.channel.kind === "dm";
  const made = isStandardChannel ? null : await conversationOf(db, row.orgId, row.channelId);
  const scope: TaskScope = made?.scope ?? {
    channelId: made?.tiedTo ?? row.channelId,
    restricted: false,
    audienceUserIds: [],
  };

  if (scope.restricted) {
    const uniquePeople = [
      ...new Set(
        pending.flatMap(({ item }) => {
          const p = byItem.get(item.id);
          return p ? [p] : [];
        }),
      ),
    ];
    for (const person of uniquePeople) {
      if (scope.audienceUserIds.includes(person)) continue;
      const m = await getMembership(db, person, row.orgId);
      if (!m || !can(m, "administrator")) {
        throw new ValidationError(
          "That person can't see this task. Add them to who sees it first",
          "issue.assignee_outside",
        );
      }
    }
  }

  // Reserve all issue numbers atomically in one `issue_counters` upsert.
  const [counter] = await db
    .insert(issueCounters)
    .values({ orgId: row.orgId, last: pending.length })
    .onConflictDoUpdate({
      target: issueCounters.orgId,
      set: { last: sql`${issueCounters.last} + ${pending.length}` },
    })
    .returning();
  const firstNumber = (counter?.last ?? pending.length) - pending.length + 1;
  const source: Record<string, unknown> = { type: "meeting", sessionId: row.id };
  const rank = topRank();

  // Administrators see every task, including those from DMs. The app reads the words from the
  // protected meeting when the task opens. No transcript text can enter an agent's work queue.
  const createdRows = await db
    .insert(issues)
    .values(
      pending.map(({ index }, i) => ({
        orgId: row.orgId,
        number: firstNumber + i,
        title: `Reunião de ${day} · Próximo passo ${index + 1}`.trim().slice(0, 300),
        description: "",
        priority: "normal" as const,
        boardRank: rank,
        projectId: null,
        labels: [],
        dueDate: null,
        githubUrl: null,
        criteria: [],
        source,
        channelId: scope.channelId,
        restricted: scope.restricted,
        audienceUserIds: scope.audienceUserIds,
        parentIssueId: null,
        createdByType: "person",
        createdById: userId,
      })),
    )
    .returning();
  markOrgResource(row.orgId, "issues");
  if (createdRows.length !== pending.length) throw new Error("issue insert returned unexpected count");

  const assignments: { issue: (typeof createdRows)[number]; person: string }[] = [];
  for (let i = 0; i < pending.length; i++) {
    const entry = pending[i] as (typeof pending)[number];
    const created = createdRows[i] as (typeof createdRows)[number];
    entry.item.issueId = created.id;
    entry.item.issueNumber = created.number;
    const person = byItem.get(entry.item.id);
    if (person) assignments.push({ issue: created, person });
  }

  // Bulk insert assignees with exact sequential queue positions per person.
  if (assignments.length > 0) {
    const uniquePeople = [...new Set(assignments.map((a) => a.person))];
    const maxRows = await db
      .select({
        assigneeId: issueAssignees.assigneeId,
        max: sql<number>`coalesce(max(${issueAssignees.queuePosition}), 0)`,
      })
      .from(issueAssignees)
      .innerJoin(issues, eq(issues.id, issueAssignees.issueId))
      .where(
        and(
          eq(issueAssignees.orgId, row.orgId),
          eq(issueAssignees.assigneeType, "person"),
          inArray(issueAssignees.assigneeId, uniquePeople),
          inArray(issues.status, ["todo", "in_progress", "in_review"]),
        ),
      )
      .groupBy(issueAssignees.assigneeId);
    const nextPos = new Map(maxRows.map((r) => [r.assigneeId, Number(r.max)]));
    await db.insert(issueAssignees).values(
      assignments.map(({ issue, person }) => {
        const pos = (nextPos.get(person) ?? 0) + 1;
        nextPos.set(person, pos);
        return {
          orgId: issue.orgId,
          issueId: issue.id,
          assigneeType: "person",
          assigneeId: person,
          position: 0,
          queuePosition: pos,
          planDay: null,
          planAt: null,
          planMinutes: null,
          planRemindedAt: null,
        };
      }),
    );
  }

  // Bulk insert "created" activity rows and `search.index` outbox jobs.
  await db.insert(issueActivity).values(
    createdRows.map((issue) => ({
      orgId: issue.orgId,
      issueId: issue.id,
      kind: "event",
      authorType: "person",
      authorId: userId,
      text: "created the issue",
      event: "created",
      data: {},
    })),
  );
  const indexAt = new Date();
  await db
    .insert(outbox)
    .values(
      createdRows.map((issue) => ({
        orgId: issue.orgId,
        kind: "search.index",
        payload: { kind: "issue", sourceId: issue.id },
        nextAttemptAt: indexAt,
        maxAttempts: 8,
      })),
    )
    .onConflictDoNothing();

  // Publish `issue.created` realtime events once per created task when pubsub is present.
  if (deps.pubsub) {
    const first = createdRows[0] as (typeof createdRows)[number];
    const columns = await boardColumns(db, row.orgId);
    const isPublicChannel =
      !scope.restricted &&
      scope.channelId === row.channelId &&
      reader.channel.kind === "channel" &&
      reader.channel.visibility === "public";
    const tied = isPublicChannel ? new Map<string, string[]>() : await tiedPeople(db, [first]);
    const audience = taskAudienceOf(first, tied);
    const assigneeByIssue = new Map(assignments.map((a) => [a.issue.id, [{ type: "person" as const, id: a.person }]]));
    const admins =
      audience.mode === "everyone"
        ? []
        : rowsOf<{ user_id: string }>(await db.execute(membersWhoMaySql(sql`${row.orgId}::uuid`, "administrator"))).map(
            (r) => r.user_id,
          );
    const recipients = audience.mode === "everyone" ? [] : [...new Set([...admins, ...audience.userIds])];
    const todoColumnId = columnOf(columns, first)?.id ?? null;

    for (const r of createdRows) {
      const view: IssueView = {
        id: r.id,
        number: r.number,
        title: r.title,
        description: r.description,
        status: r.status,
        columnId: todoColumnId,
        boardRank: r.boardRank,
        priority: r.priority,
        project: null,
        assignees: assigneeByIssue.get(r.id) ?? [],
        labels: r.labels,
        dueDate: r.dueDate,
        criteria: r.criteria,
        createdBy: { type: "person", id: userId },
        source: { type: "meeting", sessionId: row.id },
        channelId: r.channelId,
        audience,
        parentIssueId: r.parentIssueId,
        pullRequests: [],
        githubUrl: r.githubUrl,
        artifacts: [],
        work: null,
        blocked: null,
        backgroundWork: null,
        conversation: null,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      };
      if (audience.mode === "everyone") {
        await publishOrgEvent(deps.pubsub, {
          type: "org.broadcast",
          orgId: row.orgId,
          event: { type: "issue.created", issue: view },
        });
      } else {
        if (view.channelId) {
          await publishChannelEvent(deps.pubsub, { type: "issue.created", issue: view, channelId: view.channelId });
        }
        for (const uid of recipients) {
          await publishUserEvent(deps.pubsub, row.orgId, uid, { type: "issue.created", issue: view });
        }
      }
    }
  }

  // Batch `issue_assigned` notifications for assignees other than the creator (mirrors `notifyIssueChanged`).
  const notifyAssignments = assignments.filter((a) => a.person !== userId);
  if (notifyAssignments.length > 0) {
    const first = createdRows[0] as (typeof createdRows)[number];
    const readers = new Set(
      await taskReadersAmong(
        db,
        first.id,
        notifyAssignments.map((a) => a.person),
      ),
    );
    const items: BatchNotificationItem[] = notifyAssignments
      .filter((a) => readers.has(a.person))
      .map(({ issue, person }) => ({
        orgId: issue.orgId,
        userId: person,
        kind: "issue_assigned",
        groupKey: `issue_assigned:${issue.id}:${issue.updatedAt.getTime()}`,
        actor: { type: "user", id: userId },
        source: {
          issueId: issue.id,
          issueNumber: issue.number,
          ...(issue.channelId ? { channelId: issue.channelId } : {}),
          label: issue.title,
        },
        latest: { title: issue.title },
      }));
    await insertNotificationsBatch(deps, items).catch(() => []);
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
  if (!open.length) return 0;

  const assigned = await assigneesOf(
    deps.db,
    open.map((t) => t.id),
  );
  const entries = open.map((issue) => {
    const people = assigned.get(issue.id);
    const recipients = [...new Set(people ? people.filter((p) => p.type === "person").map((p) => p.id) : [userId])];
    return { issue, people, recipients };
  });

  // Check channel access once per unique candidate recipient (`userId` was already verified by `followMeetingActions`).
  const uniqueRecipients = [...new Set(entries.flatMap((e) => e.recipients))];
  const accessible = new Set<string>([userId]);
  for (const id of uniqueRecipients) {
    if (id === userId) continue;
    if (await access(deps.db, row, id)) accessible.add(id);
  }
  const accessibleRecipients = uniqueRecipients.filter((id) => accessible.has(id));
  if (accessibleRecipients.length === 0) return 0;

  // Batch `taskReadersAmong` across all open issues and accessible recipients in one query.
  const openIds = open.map((t) => t.id);
  const seenRows = await deps.db
    .select({ issueId: issues.id, userId: users.id })
    .from(issues)
    .innerJoin(users, inArray(users.id, accessibleRecipients))
    .where(and(inArray(issues.id, openIds), taskSeenSql("issues", sql`${users.id}`)));
  const canRead = new Set(seenRows.map((r) => `${r.issueId}\0${r.userId}`));

  const items: BatchNotificationItem[] = [];
  for (const { issue, people, recipients } of entries) {
    const title = people ? "Como ficou o combinado da reunião?" : "Quem vai cuidar deste combinado da reunião?";
    for (const id of recipients) {
      if (!canRead.has(`${issue.id}\0${id}`)) continue;
      items.push({
        orgId: row.orgId,
        userId: id,
        kind: "task_reminder",
        actor: id === userId ? null : { type: "user", id: userId },
        groupKey: `meeting_action:${row.id}:${issue.id}`,
        source: { issueId: issue.id, issueNumber: issue.number },
        latest: { reason: "meeting_action", title },
      });
    }
  }
  return (await insertNotificationsBatch(deps, items)).length;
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
      if (creating) await makeTasks(local, row, userId, reader, summary);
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

export async function sweepMeetingActions(deps: Deps) {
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
}
