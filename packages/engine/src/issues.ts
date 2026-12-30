import { PERMISSION_TOOL, type PubSub } from "@dougbot/adapters";
import {
  and,
  asc,
  type Database,
  desc,
  type Executor,
  eq,
  inArray,
  isNull,
  lte,
  ne,
  or,
  rowsOf,
  type SQL,
  schema,
  sql,
  textArray,
} from "@dougbot/db";
import type * as AppApi from "@dougbot/ui/app-api";
import { isTaskDay } from "@dougbot/ui/calendar-days";
import { cutWhole } from "@dougbot/ui/clip";
import { plainLine, plainLines } from "@dougbot/ui/markdown";
import { getAgent } from "./agents";
import { canTalkTo, speakerFor, talkError } from "./audience";
import { recordAudit } from "./audit";
import { runAuthorityById, runPerson } from "./authority";
import { caches, markOrgResource } from "./cache";
import { getChannelCached } from "./channel-cache";
import { requireChannelAccess } from "./channels";
import { startOrJoinRun } from "./dispatch";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors";
import {
  publishChannelEvent,
  publishListChanged,
  publishMessageCreated,
  publishOrgEvent,
  publishUserEvent,
} from "./events";
import { cutText } from "./format";
import { addToGroup, groupBy } from "./groups";
import {
  type Assignee,
  assignedSql,
  assigneeKey,
  assigneesNotIn,
  assigneesOf,
  assigneesOfIssue,
  cleanAssignees,
  dropAssignee,
  isAssigned,
  sameAssignees,
  setAssignees,
} from "./issue-assignees";
import { announceIssueColumns, boardColumns, columnForMove, columnOf, placeBefore, topRank } from "./issue-columns";
import { type IssueProjectRef, projectForTask, projectsById } from "./issue-projects";
import { type IssueWorkMeta, issueStartLine } from "./issue-work";
import { fileIdsOf, getMessage, insertMessage, type MessageView, messageView, postPersonMessage } from "./messages";
import { enqueueRunJob } from "./mission-runs";
import type { Notice } from "./notices";
import { notifyIssueChanged } from "./notification-producers";
import { hasRows } from "./org-rows";
import { can, getMembership, requireActiveMembership } from "./organizations";
import { membersWhoMaySql } from "./permissions";
import {
  autoStatusFallbackText,
  CREATION_ISSUE_STATUSES,
  derivePortalTaskTransition,
  isFinalDeliverableFilename,
  type PortalTaskSyncReason,
} from "./portal-task-sync";
import { lockList } from "./positions";
import { personLocale } from "./requester";
import { queueTaskCheck, queueTaskEnd, tellTaskEnd } from "./right-hand-follow";
import { fireRoutineEvent } from "./routines";
import { ACTIVE_RUN_STATUSES } from "./run-inbox";
import { agentOwnChannels, agentSearchChannels, enqueueIndex, enqueueIndexes, isRightHandAgent } from "./search";
import { registerTable } from "./search-sources";
import { accountInUse } from "./standing";
import {
  AUDIENCE_MAX,
  type Audience,
  admitTaskAgents,
  fileConversationReaderSql,
  taskSeenSql,
  workspaceTaskSql,
} from "./task-access";
import {
  ensureTaskConversation,
  linkTaskThread,
  type TaskConversationRef,
  type TaskConversationSummary,
  taskConversationNow,
  taskConversationSummaries,
  taskOfThread,
} from "./task-conversation";
import { queueJoin, requeueTask } from "./task-queue";
import { followRepeat } from "./task-repeat";
import { promptAnswer, promptPoll, toolDetail } from "./tool-detail";
import { UUID } from "./uuid";
import { syncWikiLinks, withWikiLinks } from "./wiki-links";
import { type WorkRow, type WorkView, workViews } from "./works";

const {
  issues,
  issueActivity,
  issueAssignees,
  issueCounters,
  issueProjects,
  channels,
  channelMembers,
  artifacts,
  agentConsultations,
  agentRuns,
  agentRunSteps,
  notifications,
  organizationMembers,
} = schema;

export type IssueStatus = "todo" | "in_progress" | "in_review" | "done" | "canceled";
export type IssuePriority = "low" | "normal" | "high";
export type WorkActor = Assignee;
export type IssueSource =
  | { type: "manual" }
  | { type: "meeting"; sessionId: string }
  | { type: "message"; channelId: string; messageId: string }
  | { type: "agent"; agentId: string; workId?: string; channelId?: string; messageId?: string }
  | { type: "webhook"; provider: string }
  /** A post of the approval portal's board (ADR 9001 §11): the card it stands for, kept in step by code. */
  | { type: "portal"; client: string; cardId: string; synced?: unknown; nudged?: string; shelved?: boolean };

/** An issue as the app shows it. */
export interface IssueView {
  id: string;
  number: number;
  title: string;
  description: string;
  status: IssueStatus;
  /** Its board column: always one of its stage. */
  columnId: string | null;
  /** Order inside the column, lowest first. */
  boardRank: number;
  priority: IssuePriority;
  /** Its one project (ADR 0171), or none. */
  project: IssueProjectRef | null;
  /** Who has it (ADR 0188), in order: people and agents. The first agent answers what names nobody in its conversation. */
  assignees: WorkActor[];
  labels: string[];
  dueDate: string | null;
  /** `doneBy`: who checked it (an agent shows its face next to it). */
  criteria: { id: string; text: string; done: boolean; doneBy?: WorkActor | null }[];
  createdBy: WorkActor;
  source: IssueSource;
  channelId: string | null;
  /** Who sees it besides administrators (ADR 0151). */
  audience: IssueAudience;
  /** The issue this one is a sub-issue of. */
  parentIssueId: string | null;
  pullRequests: { number: number; url: string; openedBy: WorkActor | null }[];
  /** The GitHub issue or pull request it is about: only a link, nothing syncs. */
  githubUrl: string | null;
  artifacts: { id: string; title: string; createdBy: WorkActor }[];
  /** An assigned agent's work on it, from its runs (null: only people have it, nobody, or it is closed). */
  work: IssueWork | null;
  /** Long work stopped on something (ADR 0121 §4): a badge, the card stays in its stage. */
  blocked: { reason: string; since: string; text?: string } | null;
  /** The agent's background work this card tracks (its plan, last update and line), newest. */
  backgroundWork: WorkView | null;
  /** Its conversation (ADR 0145), once someone wrote or opened it: replies, who took part, an agent at work. */
  conversation: TaskConversationSummary | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Who sees a task (ADR 0151): the workspace, or some people. `channelId`: those people are whoever is in that
 * conversation now, DM or private channel, so someone who joins it sees the task and someone who leaves it doesn't.
 */
export interface IssueAudience {
  mode: "everyone" | "people";
  userIds: string[];
  channelId: string | null;
}

/**
 * What an assigned agent is doing on an issue, derived from its runs (never
 * a status the agent sets): `running` / `waiting_approval` / `waiting_input`
 * while a linked run is alive; `stalled` when the issue is in progress with
 * an agent and no run is alive (it ended, failed or was stopped). With several
 * agents on it, the one whose run is alive, else the one whose run is the latest.
 */
export type IssueWork = AppApi.IssueWork;

/** One issue with its sub-issues. */
export interface IssueDetailView extends IssueView {
  subIssues: { id: string; number: number; title: string; status: IssueStatus; assignees: WorkActor[] }[];
}

export interface IssueActivityView {
  id: string;
  kind: "comment" | "event";
  author: WorkActor;
  text: string;
  event?: string;
  /** An event in the app's words (`issues.event.{textCode}`), with its params; `text` is the English fallback. */
  textCode?: string;
  textParams?: Record<string, string>;
  /** An `assigned` event: who was put on the task, or taken off it (`textCode` `unassigned`). */
  assignee?: WorkActor;
  /** The system moved it on its own (status follows the agent's runs and PRs). */
  auto?: boolean;
  /** Files attached to a comment (Drive files; they are linked to the issue too). */
  attachments?: { id: string; title: string }[];
  createdAt: string;
}

export interface IssueInput {
  title: string;
  description?: string;
  criteria?: string[];
  assignees?: WorkActor[];
  priority?: IssuePriority;
  dueDate?: string | null;
  labels?: string[];
  githubUrl?: string | null;
  projectId?: string | null;
}

export type IssuePatch = Partial<{
  title: string;
  description: string;
  status: IssueStatus;
  /** A board column: the issue takes that column's stage. */
  columnId: string;
  boardBeforeId: string | null;
  boardRank: number;
  priority: IssuePriority;
  /** The whole list, in order: whoever is left out leaves the task. */
  assignees: WorkActor[];
  dueDate: string | null;
  labels: string[];
  /** Null takes it out of its project. */
  projectId: string | null;
  /** Null removes it. */
  githubUrl: string | null;
  /**
   * The whole list of acceptance criteria, in order: an `id` keeps that criterion (and whether it is checked), one
   * without is new, and a criterion left out is removed.
   */
  criteria: { id?: string; text: string }[];
}>;

/** Who acts: a person, or an agent during a run (it sees what its channel lets it see). */
export type IssueActor = { type: "person"; userId: string } | AgentActor;
/** `runId`: the run acting (links the run to the issue it touches). */
type AgentActor = { type: "agent"; agentId: string; channelId: string; runId?: string };

type IssueRow = typeof issues.$inferSelect;
/** The columns that say who sees a task. */
type TaskScope = Pick<IssueRow, "channelId" | "restricted" | "audienceUserIds">;
const WORKSPACE_SCOPE: TaskScope = { channelId: null, restricted: false, audienceUserIds: [] };

const STATUSES: readonly IssueStatus[] = ["todo", "in_progress", "in_review", "done", "canceled"];
const PRIORITIES: readonly IssuePriority[] = ["low", "normal", "high"];
const STATUS_WORDS: Record<IssueStatus, string> = {
  todo: "To do",
  in_progress: "In progress",
  in_review: "In review",
  done: "Done",
  canceled: "Canceled",
};

const actorOf = (a: IssueActor): WorkActor =>
  a.type === "person" ? { type: "person", id: a.userId } : { type: "agent", id: a.agentId };

function checkDate(d: string | null | undefined) {
  if (d === undefined || d === null) return d;
  if (!isTaskDay(d)) throw new ValidationError("dueDate must be YYYY-MM-DD");
  return d;
}

function cleanLabels(labels: string[] | undefined) {
  if (!labels) return undefined;
  return [...new Set(labels.map((l) => cutText(l.trim().toLowerCase(), 40)).filter(Boolean))].slice(0, 20);
}

const peopleOf = (list: readonly WorkActor[]) => list.filter((a) => a.type === "person").map((a) => a.id);
const agentsOf = (list: readonly WorkActor[]) => list.filter((a) => a.type === "agent").map((a) => a.id);

/** `scope`: who sees the task, which a person assigned to it must be among. */
async function checkAssignees(
  db: Database,
  orgId: string,
  list: readonly WorkActor[],
  scope: TaskScope = WORKSPACE_SCOPE,
) {
  if (!list.length) return;
  const ids = agentsOf(list).filter((id) => UUID.test(id));
  const people = peopleOf(list);
  const { agents } = schema;
  const active = ids.length
    ? await db
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(eq(agents.orgId, orgId), inArray(agents.id, ids), isNull(agents.deletedAt), isNull(agents.archivedAt)),
        )
    : [];
  // A new task has no issues row yet. Give the same visibility predicate its proposed scope.
  const members = people.length
    ? rowsOf<{ id: string; visible: boolean }>(
        await db.execute(sql`
    select m.user_id as id, ${scope.restricted || scope.channelId ? taskSeenSql("t", sql`m.user_id`) : sql`true`} as visible
    from ${organizationMembers} m join ${schema.users} on users.id=m.user_id
    cross join (select ${orgId}::uuid as org_id, ${scope.channelId}::uuid as channel_id,
      ${scope.restricted}::boolean as restricted, ${textArray(scope.audienceUserIds)} as audience_user_ids) t
    where m.org_id=t.org_id and m.user_id=any(${textArray(people)}) and ${accountInUse}`),
      )
    : [];
  const found = new Set(active.map((a) => a.id));
  const visible = new Map(members.map((m) => [m.id, m.visible]));
  // Report the first error in the original order, independent of the order of either query.
  for (const a of list) {
    if (a.type === "agent") {
      if (!found.has(a.id)) throw new ValidationError("That agent does not exist in this organization");
    } else if (!visible.has(a.id)) throw new ValidationError("That person is not a member of this organization");
    else if (!visible.get(a.id))
      throw new ValidationError(
        "That person can't see this task. Add them to who sees it first",
        "issue.assignee_outside",
      );
  }
}

/**
 * What a task made from `channelId` is limited to: the people of a DM or a private channel (`tiedTo`); from a task's
 * own conversation (`scope`), whoever sees that task; from a live file's conversation (ADR 0199), where the file lives
 * (a file of the Drive itself, its maker: ADR 0157 amendment 2026-11-17). Nothing where the whole workspace may see
 * it: a public channel, a file shared with everyone, and a room no person reads (a routine's), whose task would
 * otherwise be nobody's.
 */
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
    // Files made in each other's conversations go a few levels at most; past them, tied to the conversation itself.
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

/**
 * The columns for a chosen audience. "Only me" is a list of one. Who chooses stays in it unless they're an
 * administrator, who sees it anyway, and the people assigned to the task stay too: taking it from them is a surprise.
 */
async function chosenScope(
  db: Database,
  actor: IssueActor,
  orgId: string,
  audience: Audience,
  assigned: string[],
): Promise<TaskScope> {
  if (audience.mode === "everyone") return WORKSPACE_SCOPE;
  const membership = actor.type === "person" ? await getMembership(db, actor.userId, orgId) : null;
  const self = actor.type === "person" && !(membership && can(membership, "administrator")) ? [actor.userId] : [];
  const wanted = [...new Set([...self, ...assigned, ...audience.userIds])].slice(0, AUDIENCE_MAX);
  const members = wanted.length
    ? await db
        .select({ id: organizationMembers.userId })
        .from(organizationMembers)
        .where(and(eq(organizationMembers.orgId, orgId), inArray(organizationMembers.userId, wanted)))
    : [];
  if (members.length === 0) throw new ValidationError("Choose who sees it", "issue.audience_empty");
  return { channelId: null, restricted: true, audienceUserIds: members.map((m) => m.id).sort() };
}

/**
 * Asked to implement an issue, an agent works on it in the requester's DM (`dmId`): from there it sees the
 * issue when that person can see its channel (`channelId`, an SQL expression).
 */
const seenFromDmSql = (orgId: string, dmId: string, channelId: SQL, restricted?: SQL) => {
  const member = sql`exists (select 1 from ${channelMembers} cm where cm.channel_id=${channelId}
    and cm.org_id=dm_m.org_id and cm.user_id=dm_m.user_id)`;
  return sql`exists (select 1
    from ${channelMembers} dm_m join ${channels} dm on dm.id=dm_m.channel_id and dm.kind='dm'
    where dm_m.channel_id=${dmId}::uuid and dm_m.org_id=${orgId}::uuid and dm_m.user_id is not null
      and ${restricted ? sql`case when ${restricted} then dm_m.user_id=any(issues.audience_user_ids) else ${member} end` : member})`;
};

/** Whether a person is in a conversation, which for a public channel is everyone. */
async function inConversation(db: Database, userId: string, orgId: string, channelId: string) {
  const [row] = await db
    .select({ visibility: channels.visibility, kind: channels.kind, memberId: channelMembers.id })
    .from(channels)
    .leftJoin(
      channelMembers,
      and(
        eq(channelMembers.channelId, channels.id),
        eq(channelMembers.userId, userId),
        eq(channelMembers.orgId, orgId),
      ),
    )
    .where(and(eq(channels.id, channelId), eq(channels.orgId, orgId)));
  return !!row && (row.memberId !== null || (row.visibility === "public" && row.kind === "channel"));
}

/** Whether a person sees a task (ADR 0151). Mirrors `taskSeenSql`. */
export async function personSees(db: Database, userId: string, orgId: string, t: TaskScope) {
  if (t.restricted ? t.audienceUserIds.includes(userId) : !t.channelId) return true;
  const membership = await getMembership(db, userId, orgId);
  if (membership && can(membership, "administrator")) return true;
  return !t.restricted && !!t.channelId && inConversation(db, userId, orgId, t.channelId);
}

/** A conversation may hear a task only when every reader sees it, including a live file's readers (ADR 0199). */
function sharedIn(channelId: string) {
  return sql`exists (select 1 from ${channels} c where c.id = ${channelId}::uuid and c.org_id = issues.org_id
    and c.kind <> 'task' and not (c.kind = 'channel' and c.visibility = 'public')
    and not exists (select 1 from ${channelMembers} h where h.channel_id = c.id and h.user_id is not null
      and not ${taskSeenSql("issues", sql`h.user_id`)})
    and not (c.kind = 'file' and exists (select 1 from organization_members fh where fh.org_id = c.org_id
      and ${fileConversationReaderSql(sql`c.id`, sql`fh.user_id`)} and not ${taskSeenSql("issues", sql`fh.user_id`)})))`;
}

// A held thread still has the channel's readers. Only a dedicated task room inherits the task's audience.
const mayNameTask = (channelId: string) =>
  or(workspaceTaskSql("issues"), eq(issues.conversationChannelId, channelId), sharedIn(channelId));

export async function nameableIn(db: Database, channelId: string, task: IssueView) {
  if (task.audience.mode === "everyone") return true;
  const [row] = await db
    .select({ id: issues.id })
    .from(issues)
    .where(and(eq(issues.id, task.id), mayNameTask(channelId)));
  return !!row;
}

/** A direct lookup follows the requester. A list follows them only where the whole conversation may hear it.
 * A new step inherits the parent's scope, never an exception for assignment or the parent's own room. */
async function agentTasks(db: Database, actor: AgentActor, orgId: string, mode: "list" | "direct" | "parent") {
  const { agentId, channelId } = actor;
  if (await isRightHandAgent(db, orgId, agentId)) return undefined;
  const [visible, person] = await Promise.all([
    agentOwnChannels(db, orgId, agentId, channelId),
    runPerson(db, orgId, actor.runId),
  ]);
  // In a task room only a member of its original channel reaches siblings there.
  const sibling = sql`${issues.channelId} in (select t.channel_id from ${issues} t
    join ${channelMembers} cm on cm.channel_id=t.channel_id and cm.org_id=t.org_id and cm.agent_id=${agentId}::uuid
    where t.org_id=${orgId}::uuid and t.conversation_channel_id=${channelId}::uuid)`;
  const assigned = and(
    assignedSql("issues", "agent", sql`${agentId}`),
    seenFromDmSql(orgId, channelId, sql`${issues.channelId}`, sql`${issues.restricted}`),
  );
  return or(
    and(eq(issues.restricted, false), or(isNull(issues.channelId), inArray(issues.channelId, visible), sibling)),
    mode === "parent" ? undefined : or(eq(issues.conversationChannelId, channelId), assigned),
    person
      ? and(taskSeenSql("issues", sql`${person}::text`), mode === "list" ? sharedIn(channelId) : undefined)
      : undefined,
  );
}

function memberTasks(userId: string, member: Parameters<typeof can>[0]) {
  return can(member, "administrator") ? undefined : taskSeenSql("issues", sql`${userId}::text`, { notAdmin: true });
}

async function taskFilter(db: Database, actor: IssueActor, orgId: string, mode: "list" | "direct") {
  return actor.type === "agent"
    ? agentTasks(db, actor, orgId, mode)
    : memberTasks(actor.userId, await requireActiveMembership(db, actor.userId, orgId));
}

const LIVE_RUN = new Set(["queued", "running", "waiting_approval", "waiting_input"]);
const OPEN_FOR_WORK = new Set<IssueStatus>(["todo", "in_progress", "in_review"]);
const STEPS_SHOWN = 8;
/** How many of a run's last calls and permission answers the list reads to show its last `STEPS_SHOWN`. */
const STEPS_READ = 64;

/**
 * The assigned agents' work on these issues: the linked run among them that is alive, else their latest, and its last
 * tool calls. One agent's finished run never hides another's that is still going.
 */
export async function agentWorkOnIssues(
  db: Database,
  rows: IssueRow[],
  assignees: Map<string, WorkActor[]>,
): Promise<Map<string, IssueWork>> {
  const out = new Map<string, IssueWork>();
  const firstAgent = (r: IssueRow) => assignees.get(r.id)?.find((a) => a.type === "agent")?.id;
  const withAgent = rows.filter((r) => firstAgent(r) && OPEN_FOR_WORK.has(r.status));
  if (withAgent.length === 0) return out;
  const latest = await db
    .selectDistinctOn([agentRuns.issueId], {
      id: agentRuns.id,
      issueId: agentRuns.issueId,
      agentId: agentRuns.agentId,
      status: agentRuns.status,
      error: agentRuns.error,
      createdAt: agentRuns.createdAt,
      startedAt: agentRuns.startedAt,
      finishedAt: agentRuns.finishedAt,
      updatedAt: agentRuns.updatedAt,
    })
    .from(agentRuns)
    // A run of an agent that no longer has the issue (it changed hands) is nobody's work on it.
    .innerJoin(
      issueAssignees,
      and(
        eq(issueAssignees.issueId, agentRuns.issueId),
        eq(issueAssignees.assigneeType, "agent"),
        sql`${issueAssignees.assigneeId} = ${agentRuns.agentId}::text`,
      ),
    )
    .where(
      inArray(
        agentRuns.issueId,
        withAgent.map((r) => r.id),
      ),
    )
    .orderBy(
      agentRuns.issueId,
      desc(inArray(agentRuns.status, ["queued", "running", "waiting_approval", "waiting_input"])),
      desc(agentRuns.createdAt),
    );
  const runOf = new Map(latest.map((r) => [r.issueId ?? "", r]));
  const runIds = latest.map((r) => r.id);
  // Only each run's tail: the card shows its last `STEPS_SHOWN` calls, and a long run has thousands of steps whose
  // inputs and outputs are large. The tail leaves room for permission polls, which are not shown, and their answers;
  // of each step only what the card reads (`unique (run_id, seq)` walks each run backwards).
  const steps = runIds.length
    ? rowsOf<{
        run_id: string;
        kind: string;
        data: Record<string, unknown> | string;
        created_at: Date | string;
        seq: number;
      }>(
        await db.execute(sql`select r.id as run_id, s.kind, s.data, s.created_at, s.seq
          from unnest(${`{${runIds.join(",")}}`}::uuid[]) as r(id)
          cross join lateral (
            select st.kind, st.created_at, st.seq,
              jsonb_build_object('name', st.data->'name', 'input', st.data->'input', 'personal', st.data->'personal',
                'toolUseId', st.data->'toolUseId',
                'content', case when st.kind = 'tool_result' then st.data->'content' end) as data
            from ${agentRunSteps} st
            where st.run_id = r.id
              and (st.kind = 'tool_call' or (st.kind = 'tool_result' and st.data->>'name' = ${PERMISSION_TOOL}))
            order by st.seq desc
            limit ${STEPS_READ}
          ) s
          order by r.id, s.seq`),
      ).map((st) => {
        const raw = (typeof st.data === "string" ? JSON.parse(st.data) : st.data) as Record<string, unknown>;
        // Absent keys come back as JSON null: drop them, so the step reads as the stored one did.
        const data = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== null));
        return { runId: st.run_id, kind: st.kind, data, createdAt: new Date(st.created_at) };
      })
    : [];
  // Tool and request IDs are local to a run. Repeated asks share a decision within that run.
  const stepsOf = new Map<string, IssueWork["steps"]>();
  for (const [runId, trail] of groupBy(steps, (st) => st.runId)) {
    const answers = new Map<unknown, ReturnType<typeof promptAnswer>>();
    for (const st of trail)
      if (st.kind === "tool_result") answers.set(st.data.toolUseId, promptAnswer(String(st.data.content ?? "")));
    const waiting = new Map<string, IssueWork["steps"]>();
    const list: IssueWork["steps"] = [];
    for (const st of trail) {
      const name = st.kind === "tool_call" && typeof st.data.name === "string" ? st.data.name : "";
      const input = st.data.input as Record<string, unknown> | undefined;
      // A call in a person's own connection is theirs alone, and one task view goes to every reader of the task.
      if (!name || st.data.personal === true) continue;
      const answer = name === PERMISSION_TOOL ? answers.get(st.data.toolUseId) : undefined;
      if (promptPoll(name, input)) {
        for (const asked of answer?.behavior ? (waiting.get(String(input?.request_id)) ?? []) : []) {
          if (answer?.behavior === "deny") asked.outcome = "refused";
          else delete asked.outcome;
        }
        continue;
      }
      const detail = toolDetail(name, input);
      const outcome = answer?.behavior === "deny" ? "refused" : answer?.status === "pending" ? "waiting" : null;
      const step: IssueWork["steps"][number] = {
        tool: name,
        ...(detail ? { detail } : {}),
        at: st.createdAt.toISOString(),
        ...(outcome ? { outcome } : {}),
      };
      if (outcome === "waiting" && answer?.request_id) addToGroup(waiting, answer.request_id, step);
      list.push(step);
    }
    stepsOf.set(runId, list.slice(-STEPS_SHOWN));
  }
  for (const r of withAgent) {
    const mine = runOf.get(r.id);
    const agentId = mine?.agentId ?? (firstAgent(r) as string);
    const runSteps = mine ? (stepsOf.get(mine.id) ?? []) : [];
    if (mine && LIVE_RUN.has(mine.status)) {
      out.set(r.id, {
        agentId,
        runId: mine.id,
        state: mine.status === "waiting_approval" || mine.status === "waiting_input" ? mine.status : "running",
        since: (mine.startedAt ?? mine.createdAt).toISOString(),
        steps: runSteps,
      });
      continue;
    }
    // Committed but not running: in progress with an agent, nothing alive.
    if (r.status !== "in_progress") continue;
    const reason =
      mine?.status === "canceled"
        ? ("canceled" as const)
        : mine?.status === "failed"
          ? mine.error === "budget_exceeded"
            ? ("budget" as const)
            : ("failed" as const)
          : undefined;
    const stoppedAt = mine ? (mine.finishedAt ?? mine.updatedAt) : null;
    // With no run to date the stop, an edit of the task would read as a new one: cleared, it stays cleared.
    const cleared = r.stallClearedAt !== null && (!stoppedAt || r.stallClearedAt >= stoppedAt);
    out.set(r.id, {
      agentId,
      runId: mine?.id ?? null,
      state: "stalled",
      since: (stoppedAt ?? r.updatedAt).toISOString(),
      steps: runSteps,
      ...(reason ? { reason } : {}),
      ...(cleared ? { cleared } : {}),
    });
  }
  return out;
}

/** `reader`: who reads them, for what only they may get (`backgroundWorksOf`). */
async function views(db: Database, rows: IssueRow[], reader?: string): Promise<IssueView[]> {
  if (rows.length === 0) return [];
  const ids = [...new Set(rows.flatMap((r) => r.artifactIds))];
  const orgId = rows[0]?.orgId;
  // Every read at once: only the agents' work waits, for the assignees.
  const assigneesRead = assigneesOf(
    db,
    rows.map((r) => r.id),
  );
  const [assignees, work, works, conversations, files, columns, tied, projects] = await Promise.all([
    assigneesRead,
    assigneesRead.then((a) => agentWorkOnIssues(db, rows, a)),
    backgroundWorksOf(db, rows, reader),
    taskConversationSummaries(db, rows),
    ids.length
      ? db
          .select({
            id: artifacts.id,
            title: artifacts.title,
            type: artifacts.createdByType,
            by: artifacts.createdById,
          })
          .from(artifacts)
          .where(and(inArray(artifacts.id, ids), isNull(artifacts.deletedAt)))
      : [],
    orgId ? boardColumns(db, orgId) : [],
    tiedPeople(db, rows),
    projectsById(
      db,
      rows.map((r) => r.projectId),
    ),
  ]);
  const byId = new Map(files.map((f) => [f.id, f]));
  return rows.map((r) => ({
    id: r.id,
    number: r.number,
    title: r.title,
    description: r.description,
    status: r.status,
    columnId: columnOf(columns, r)?.id ?? null,
    boardRank: r.boardRank,
    priority: r.priority,
    project: (r.projectId && projects.get(r.projectId)) || null,
    assignees: assignees.get(r.id) ?? [],
    labels: r.labels,
    dueDate: r.dueDate,
    criteria: r.criteria,
    createdBy: { type: r.createdByType as WorkActor["type"], id: r.createdById },
    source: r.source as unknown as IssueSource,
    channelId: r.channelId,
    audience: taskAudienceOf(r, tied),
    parentIssueId: r.parentIssueId,
    pullRequests: r.pullRequests as unknown as IssueView["pullRequests"],
    githubUrl: r.githubUrl,
    artifacts: r.artifactIds.flatMap((id) => {
      const f = byId.get(id);
      return f ? [{ id: f.id, title: f.title, createdBy: { type: f.type as WorkActor["type"], id: f.by } }] : [];
    }),
    work: work.get(r.id) ?? null,
    blocked: r.blocked ?? null,
    backgroundWork: works.get(r.id) ?? null,
    conversation: conversations.get(r.id) ?? null,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }));
}

/** One workspace per page. Only a confirmed public channel makes a tied task public.
 * An absent or foreign channel has no recipients besides the workspace administrators. */
export async function tiedPeople(db: Database, rows: IssueRow[]) {
  const orgId = rows[0]?.orgId;
  const out = new Map<string, IssueAudience>();
  for (const r of rows)
    if (r.channelId && !out.has(r.channelId)) out.set(r.channelId, { mode: "people", userIds: [], channelId: null });
  if (!orgId || !out.size) return out;
  const found = await db
    .select({ id: channels.id, userId: channelMembers.userId, kind: channels.kind, visibility: channels.visibility })
    .from(channels)
    .leftJoin(
      channelMembers,
      and(
        eq(channelMembers.channelId, channels.id),
        eq(channelMembers.orgId, orgId),
        sql`not (${channels.kind} = 'channel' and ${channels.visibility} = 'public')`,
      ),
    )
    .where(and(eq(channels.orgId, orgId), inArray(channels.id, [...out.keys()])));
  for (const f of found) {
    if (f.kind === "channel" && f.visibility === "public") {
      out.delete(f.id);
      continue;
    }
    const audience = out.get(f.id);
    if (!audience) continue;
    audience.channelId = f.id;
    if (f.userId) audience.userIds.push(f.userId);
  }
  return out;
}

export function taskAudienceOf(r: IssueRow, tied: Map<string, IssueAudience>): IssueAudience {
  if (r.restricted) return { mode: "people", userIds: r.audienceUserIds, channelId: null };
  return (r.channelId && tied.get(r.channelId)) || { mode: "everyone", userIds: [], channelId: null };
}

/** The newest background work each card tracks (ADR 0121 §4). */
async function backgroundWorksOf(db: Database, rows: IssueRow[], reader?: string): Promise<Map<string, WorkView>> {
  const ids = rows.map((r) => r.id);
  const out = new Map<string, WorkView>();
  if (ids.length === 0) return out;
  const w = schema.agentWorks;
  const latest = await db
    .selectDistinctOn([w.issueId], { id: w.id, issueId: w.issueId, orgId: w.orgId })
    .from(w)
    .where(inArray(w.issueId, ids))
    .orderBy(w.issueId, desc(w.createdAt));
  const orgId = rows[0]?.orgId;
  if (!orgId || latest.length === 0) return out;
  const views = await workViews(
    db,
    orgId,
    latest.map((l) => l.id),
  );
  const channelOf = new Map(rows.map((r) => [r.id, r.channelId]));
  const closed = await dmsClosedTo(
    db,
    reader,
    [...views.values()].map((v) => v.channelId),
  );
  for (const l of latest) {
    const v = views.get(l.id);
    if (!v || !l.issueId) continue;
    // A card shown to everyone reaches past its work's conversation: what the work asks in there stays in there. So
    // does a DM's for an administrator, who sees the task and never the DM.
    const asks = channelOf.get(l.issueId) === v.channelId && !closed.has(v.channelId);
    out.set(l.issueId, asks ? v : { ...v, question: null });
  }
  return out;
}

/** Of `channelIds`, the DMs `reader` isn't in; with no reader, every DM. */
async function dmsClosedTo(db: Database, reader: string | undefined, channelIds: string[]) {
  if (channelIds.length === 0) return new Set<string>();
  const found = await db
    .select({ id: channels.id })
    .from(channels)
    .leftJoin(channelMembers, and(eq(channelMembers.channelId, channels.id), eq(channelMembers.userId, reader ?? "")))
    .where(and(inArray(channels.id, channelIds), eq(channels.kind, "dm"), isNull(channelMembers.id)));
  return new Set(found.map((c) => c.id));
}

async function one(db: Database, row: IssueRow, reader?: string) {
  const [v] = await views(db, [row], reader);
  if (!v) throw new Error("issue view missing");
  return v;
}

type IssueEvent = { text: string; event: string; data?: Record<string, unknown> };

async function addEvents(
  tx: Executor,
  issue: Pick<IssueRow, "orgId" | "id">,
  author: WorkActor,
  ...events: IssueEvent[]
) {
  if (!events.length) return;
  const common = { orgId: issue.orgId, issueId: issue.id, kind: "event", authorType: author.type, authorId: author.id };
  await tx.insert(issueActivity).values(events.map((e) => ({ ...common, ...e })));
}

const activityView = (a: typeof issueActivity.$inferSelect): IssueActivityView => ({
  id: a.id,
  kind: a.kind as IssueActivityView["kind"],
  author: { type: a.authorType as WorkActor["type"], id: a.authorId },
  text: a.text,
  ...(a.event ? { event: a.event } : {}),
  ...(a.kind === "event" ? eventDetail(a.event, a.data as Record<string, unknown>) : {}),
  ...(a.event === "assigned" && assignedIn(a.data) ? { assignee: assignedIn(a.data) as WorkActor } : {}),
  ...((a.data as Record<string, unknown>).auto === true ? { auto: true } : {}),
  ...(Array.isArray((a.data as Record<string, unknown>).attachments)
    ? { attachments: (a.data as { attachments: { id: string; title: string }[] }).attachments }
    : {}),
  createdAt: a.createdAt.toISOString(),
});

/** Who an `assigned` event is about. */
function assignedIn(data: unknown): WorkActor | null {
  const a = (data as { assignee?: { type?: unknown; id?: unknown } | null }).assignee;
  return a && (a.type === "person" || a.type === "agent") && typeof a.id === "string"
    ? { type: a.type, id: a.id }
    : null;
}

/** The code and params of an activity event, from its `event` and `data` (older rows lacking a param keep `text`). */
function eventDetail(event: string | null, data: Record<string, unknown>) {
  const s = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : null);
  const out = (textCode: string, textParams: Record<string, string> = {}) => ({ textCode, textParams });
  const titles = (list: unknown) =>
    (Array.isArray(list) ? (list as { title?: unknown }[]) : [])
      .flatMap((f) => (typeof f?.title === "string" ? [f.title] : []))
      .join(", ");
  switch (event) {
    case "created":
    case "renamed":
    case "description_changed":
    case "criteria_changed":
      return out(event);
    // By name; an older row says "attached a file".
    case "artifact_linked":
      return titles(data.attachments) ? out("files_attached", { names: titles(data.attachments) }) : out(event);
    case "artifact_unlinked":
      return titles(data.files) ? out("files_removed", { names: titles(data.files) }) : {};
    case "status_changed": {
      const to = s(data.to);
      if (!to) return {};
      const reason = s(data.autoReason);
      return reason ? out("status_changed_auto", { status: to, reason }) : out(event, { status: to });
    }
    case "priority_changed":
      return s(data.to) ? out(event, { priority: s(data.to) as string }) : {};
    case "assigned":
      return "assignee" in data ? out(data.assignee && data.removed !== true ? "assigned" : "unassigned") : {};
    case "due_date":
      if (!("dueDate" in data)) return {};
      return s(data.dueDate) ? out("due_date_set", { date: s(data.dueDate) as string }) : out("due_date_removed");
    case "pr_linked":
      return s(data.number) ? out(event, { number: s(data.number) as string }) : {};
    case "github_link":
      return out(s(data.url) ? "github_linked" : "github_unlinked");
    case "project_changed":
      return s(data.project) ? out("project_set", { project: s(data.project) as string }) : out("project_removed");
    case "criterion_checked":
      return s(data.text)
        ? out(data.done ? "criterion_checked" : "criterion_unchecked", { text: s(data.text) as string })
        : {};
    case "agent_asked":
      // `threadId`: the requester's DM thread where the work lives (only they can open it).
      return s(data.agentName)
        ? out(event, {
            name: s(data.agentName) as string,
            ...(s(data.threadId) ? { threadId: s(data.threadId) as string } : {}),
          })
        : {};
    case "work_update":
      return s(data.text) ? out(event, { text: s(data.text) as string }) : {};
    case "work_stopped":
      return out(event, s(data.byUserId) ? { byUserId: s(data.byUserId) as string } : {});
    case "shared_everyone":
      return out(event, {});
    case "audience_changed":
      return out(data.mode === "everyone" ? "audience_everyone" : "audience_people");
    default:
      return {};
  }
}

export interface IssueDeps {
  db: Database;
  pubsub?: PubSub;
}

/** Tells whoever can see the task: the whole org, or its conversation, the people it names and administrators. */
export async function publishToTaskReaders(
  deps: IssueDeps,
  orgId: string,
  audience: IssueAudience,
  event:
    | { type: "issue.created" | "issue.updated"; issue: IssueView }
    | { type: "issue.deleted"; issueId: string; number: number },
) {
  if (audience.mode === "everyone") {
    await publishOrgEvent(deps.pubsub, { type: "org.broadcast", orgId, event });
    return;
  }
  if (!deps.pubsub) return;
  if (audience.channelId) await publishChannelEvent(deps.pubsub, { ...event, channelId: audience.channelId });
  const admins = rowsOf<{ user_id: string }>(
    await deps.db.execute(membersWhoMaySql(sql`${orgId}::uuid`, "administrator")),
  ).map((r) => r.user_id);
  // The board hears no conversation: a task tied to a DM or a private channel reaches its people on their own topics.
  const named = audience.userIds;
  await Promise.all(
    [...new Set([...admins, ...named])].map((userId) => publishUserEvent(deps.pubsub, orgId, userId, event)),
  );
}

const announce = (deps: IssueDeps, orgId: string, issue: IssueView, type: "issue.created" | "issue.updated") =>
  publishToTaskReaders(deps, orgId, issue.audience, { type, issue });

/**
 * A task's place on its board column, set by the code that owns its order (a portal card's task follows the client's
 * schedule, ADR 9001 addendum 2026-11-18): only `board_rank`, so it leaves no activity and doesn't count as a change
 * (`updatedAt` stays). Whoever reads the board hears it.
 */
export async function rankIssue(deps: IssueDeps, orgId: string, issueId: string, boardRank: number) {
  const [row] = await deps.db
    .update(issues)
    .set({ boardRank })
    .where(and(eq(issues.orgId, orgId), eq(issues.id, issueId)))
    .returning();
  if (row && deps.pubsub) await announce(deps, orgId, await one(deps.db, row), "issue.updated");
}

/** How many tasks one "Limpar" takes: as many as the board reads. */
export const CLEAR_STALLED_MAX = 500;

/**
 * "Limpar" on stalled tasks: the ones among `issueIds` this person sees leave the stalled list for the whole
 * workspace, in their column and with whoever has them; `cleared: false` (Desfazer) brings them back. It's no change
 * to the task: no activity, no notice, and `updatedAt` stays.
 */
export async function clearStalled(
  deps: IssueDeps,
  userId: string,
  orgId: string,
  issueIds: string[],
  cleared: boolean,
): Promise<IssueView[]> {
  const { db } = deps;
  await requireActiveMembership(db, userId, orgId);
  if (issueIds.length === 0) return [];
  const rows = await db
    .update(issues)
    .set({ stallClearedAt: cleared ? new Date() : null })
    .where(
      and(
        eq(issues.orgId, orgId),
        inArray(issues.id, issueIds.slice(0, CLEAR_STALLED_MAX)),
        taskSeenSql("issues", sql`${userId}::text`),
      ),
    )
    .returning();
  for (const issue of deps.pubsub ? await views(db, rows) : []) await announce(deps, orgId, issue, "issue.updated");
  return views(db, rows, userId);
}

function issueTitle(text: string) {
  const title = cutWhole(text.trim(), 300);
  if (!title) throw new ValidationError("title is required");
  return title;
}

/** Creates an issue with the next number of the org. */
export async function createIssue(
  deps: IssueDeps,
  actor: IssueActor,
  orgId: string,
  input: IssueInput & {
    source?: IssueSource;
    channelId?: string | null;
    parentIssueId?: string | null;
    /** Drive files uploaded from the new-issue box: linked to the issue and kept on its "created" event. */
    attachmentIds?: string[];
    /**
     * Files the caller checked and placed where whoever sees the task reads them: an agent's, brought by its tool
     * (`bringFiles` in `issue-tools.ts`), or the message's own turned into the task. Linked and kept on its "created"
     * event like a box's, but never moved: one in the shared Drive stays everyone's.
     */
    linkFileIds?: string[];
    /** Who sees it (ADR 0151); left out, where it's made decides. A step always follows its parent. */
    audience?: Audience;
  },
): Promise<IssueView> {
  const { db } = deps;
  const membership = actor.type === "person" ? await requireActiveMembership(db, actor.userId, orgId) : null;
  if (membership && !can(membership, "post")) throw new ForbiddenError();
  const title = issueTitle(input.title);
  const uploaded = await ownFiles(db, actor, orgId, input.attachmentIds);
  const files = await withLinked(db, orgId, uploaded, input.linkFileIds);
  if (input.priority && !PRIORITIES.includes(input.priority)) throw new ValidationError("invalid priority");
  const criteria = (input.criteria ?? [])
    .map((text) => cutText(text.trim(), 500))
    .filter(Boolean)
    .slice(0, 50)
    .map((text) => ({ id: Bun.randomUUIDv7(), text, done: false }));
  const [parent] = input.parentIssueId
    ? await db
        .select({ channelId: issues.channelId, restricted: issues.restricted, audienceUserIds: issues.audienceUserIds })
        .from(issues)
        .where(
          and(
            eq(issues.id, input.parentIssueId),
            eq(issues.orgId, orgId),
            actor.type === "agent"
              ? await agentTasks(db, actor, orgId, "parent")
              : memberTasks(actor.userId, membership),
          ),
        )
    : [];
  if (input.parentIssueId && !parent) {
    throw new ValidationError("The parent issue does not exist");
  }
  // A task never reaches further than where it was made, unless someone chose: an agent's, its run's conversation. A
  // step, its parent's.
  const madeIn = input.channelId ?? (actor.type === "agent" ? actor.channelId : null);
  const made = madeIn ? await conversationOf(db, orgId, madeIn) : null;
  const assignees = cleanAssignees(input.assignees ?? []);
  const scope: TaskScope = parent?.restricted
    ? parent
    : parent?.channelId
      ? { ...WORKSPACE_SCOPE, channelId: parent.channelId }
      : input.audience
        ? await chosenScope(db, actor, orgId, input.audience, peopleOf(assignees))
        : (made?.scope ?? { ...WORKSPACE_SCOPE, channelId: made?.tiedTo ?? input.channelId ?? null });
  await checkAssignees(db, orgId, assignees, scope);
  const project = input.projectId ? await projectForTask(db, orgId, input.projectId) : null;
  const author = actorOf(actor);
  const source: IssueSource =
    input.source ?? (actor.type === "agent" ? { type: "agent", agentId: actor.agentId } : { type: "manual" });
  const row = await db.transaction(async (tx) => {
    const [counter] = await tx
      .insert(issueCounters)
      .values({ orgId, last: 1 })
      .onConflictDoUpdate({ target: issueCounters.orgId, set: { last: sql`${issueCounters.last} + 1` } })
      .returning();
    const [issue] = await tx
      .insert(issues)
      .values({
        orgId,
        number: counter?.last ?? 1,
        title,
        description: cutText(input.description ?? "", 50_000),
        priority: input.priority ?? "normal",
        boardRank: topRank(),
        projectId: project?.id ?? null,
        labels: cleanLabels(input.labels) ?? [],
        dueDate: checkDate(input.dueDate) ?? null,
        githubUrl: checkGithubUrl(input.githubUrl),
        criteria,
        source: source as unknown as Record<string, unknown>,
        channelId: scope.channelId,
        restricted: scope.restricted,
        audienceUserIds: scope.audienceUserIds,
        parentIssueId: input.parentIssueId ?? null,
        ...(files.length ? { artifactIds: files.map((f) => f.id) } : {}),
        createdByType: author.type,
        createdById: author.id,
      })
      .returning();
    markOrgResource(orgId, "issues");
    if (!issue) throw new Error("issue insert returned nothing");
    if (assignees.length) await setAssignees(tx, issue, assignees, true);
    await addEvents(tx, issue, author, {
      text: "created the issue",
      event: "created",
      ...(files.length ? { data: { attachments: files } } : {}),
    });
    await enqueueIndex(tx, { orgId, kind: "issue", sourceId: issue.id });
    if (issue.description.includes("[[")) {
      await syncWikiLinks(tx, orgId, { type: "issue", id: issue.id, channelId: issue.channelId }, issue.description);
    }
    return issue;
  });
  await keepFilesWithTask(
    deps,
    actor,
    row,
    uploaded.map((f) => f.id),
  );
  const view = await one(db, (await reload(db, row)) ?? row);
  await announce(deps, orgId, view, "issue.created");
  if (peopleOf(assignees).length > 0) {
    await notifyIssueChanged(deps, author, null, row, { added: assignees, removed: [] }).catch(() => {});
  }
  if (source.type !== "meeting") await issueRoutines(deps, actor, row, assignees);
  return view;
}

// Human requests only (ADR 0053). A routine must never wake itself or learn a private title.
async function issueRoutines(
  deps: IssueDeps,
  actor: IssueActor,
  row: IssueRow,
  assignees: WorkActor[],
  previous?: IssueStatus,
) {
  const { orgId, id, number, status, updatedAt } = row;
  if (
    actor.type === "agent" &&
    (!actor.runId || (await runAuthorityById(deps.db, orgId, actor.runId).catch(() => null))?.kind !== "person")
  )
    return;
  const visibleTo = (userId: string) => personSees(deps.db, userId, orgId, row);
  const base = { issueId: id, number, origin: "person" };
  const time = updatedAt.getTime();
  if (!previous) {
    await fireRoutineEvent(
      deps,
      orgId,
      "issue.created",
      { ...base, summary: `New issue #${number} (id ${id})` },
      { dedupeKey: `issue:${id}`, visibleTo },
    ).catch(() => 0);
  } else if (previous !== status) {
    const summary = `Issue #${number} status changed from ${previous} to ${status} (id ${id})`;
    await fireRoutineEvent(
      deps,
      orgId,
      "issue.status_changed",
      { ...base, summary, fromStatus: previous, toStatus: status },
      { dedupeKey: `issue.status_changed:${id}:${status}:${time}`, visibleTo },
    ).catch(() => 0);
  }
  if (assignees.length) {
    const dedupeKey = `issue.assigned:${id}:${assignees.map(assigneeKey).join(",")}${previous ? `:${time}` : ""}`;
    await fireRoutineEvent(
      deps,
      orgId,
      "issue.assigned",
      { ...base, summary: `Issue #${number} assigned (id ${id})`, assignees },
      { dedupeKey, visibleTo },
    ).catch(() => 0);
  }
}

export async function findVisible(
  db: Database,
  actor: IssueActor,
  orgId: string,
  where: { id?: string; number?: number; lock?: boolean },
) {
  const lookup = (seen?: SQL) => {
    const query = db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.orgId, orgId),
          where.id ? eq(issues.id, where.id) : undefined,
          where.number !== undefined ? eq(issues.number, where.number) : undefined,
          seen,
        ),
      )
      .limit(1);
    return where.lock ? query.for("update") : query;
  };
  // Resolve the run's person and channels only for a protected row, then read it under that predicate.
  if (actor.type === "agent") {
    const [row] = await lookup();
    if (!row) throw new NotFoundError("Issue not found");
    if ((!row.restricted && !row.channelId) || row.conversationChannelId === actor.channelId) return row;
  }
  const [row] = await lookup(await taskFilter(db, actor, orgId, "direct"));
  if (!row) throw new NotFoundError("Issue not found");
  return row;
}

const readerOf = (actor: IssueActor) => (actor.type === "person" ? actor.userId : undefined);

export async function getIssue(
  db: Database,
  actor: IssueActor,
  orgId: string,
  ref: { id?: string; number?: number; lock?: boolean },
) {
  return one(db, await findVisible(db, actor, orgId, ref), readerOf(actor));
}

/** An issue with its sub-issues (the ones the actor can see). */
export async function getIssueDetail(
  db: Database,
  actor: IssueActor,
  orgId: string,
  ref: { id?: string; number?: number },
): Promise<IssueDetailView> {
  const row = await findVisible(db, actor, orgId, ref);
  const [view, children] = await Promise.all([
    one(db, row, readerOf(actor)),
    taskFilter(db, actor, orgId, "direct").then((seen) =>
      db
        .select({ id: issues.id, number: issues.number, title: issues.title, status: issues.status })
        .from(issues)
        .where(and(eq(issues.orgId, orgId), eq(issues.parentIssueId, row.id), seen))
        .orderBy(asc(issues.number)),
    ),
  ]);
  const assignees = await assigneesOf(
    db,
    children.map((c) => c.id),
  );
  const subIssues = children.map((c) => ({ ...c, assignees: assignees.get(c.id) ?? [] }));
  return { ...view, subIssues };
}

const issueOrder = [sql`${issues.status} in ('done', 'canceled')`, desc(issues.updatedAt)];

// A status needs no card details. Apply the supervisor's scope before the page limit (ADR 0148).
export function teamTasks(
  db: Database,
  orgId: string,
  userId: string,
  member: Parameters<typeof can>[0],
  only?: { agentIds: ReadonlySet<string>; channelId: string; shared: boolean },
) {
  const agentIds = sql<string[]>`array(select ia.assignee_id from ${issueAssignees} ia
    where ia.org_id = issues.org_id and ia.issue_id = issues.id and ia.assignee_type = 'agent'
    order by ia.position, ia.created_at)`;
  return db
    .select({
      number: issues.number,
      title: issues.title,
      status: issues.status,
      updatedAt: issues.updatedAt,
      agentIds,
    })
    .from(issues)
    .where(
      and(
        eq(issues.orgId, orgId),
        memberTasks(userId, member),
        only
          ? sql`issues.id in (select ia.issue_id from ${issueAssignees} ia where ia.org_id = ${orgId}::uuid
          and ia.assignee_type = 'agent' and ia.assignee_id = any(${textArray([...only.agentIds])}))`
          : undefined,
        only?.shared ? mayNameTask(only.channelId) : undefined,
      ),
    )
    .orderBy(...issueOrder)
    .limit(200);
}

/** Issues the actor can see, open first then by most recent update. */
export async function listIssues(
  db: Database,
  actor: IssueActor,
  orgId: string,
  filters: {
    q?: string;
    status?: IssueStatus;
    /** Only the tasks this person or agent is on, alone or with others. */
    assignee?: WorkActor;
    parentIssueId?: string;
    /** Only that project's tasks; `none`: the ones with no project. */
    projectId?: string;
    limit?: number;
  } = {},
): Promise<IssueView[]> {
  const seen = await taskFilter(db, actor, orgId, "list");
  const q = filters.q?.trim();
  const rows = await db
    .select()
    .from(issues)
    .where(
      and(
        eq(issues.orgId, orgId),
        seen,
        filters.status ? eq(issues.status, filters.status) : undefined,
        filters.parentIssueId ? eq(issues.parentIssueId, filters.parentIssueId) : undefined,
        filters.projectId === "none"
          ? isNull(issues.projectId)
          : filters.projectId
            ? eq(issues.projectId, filters.projectId)
            : undefined,
        filters.assignee ? assignedSql("issues", filters.assignee.type, sql`${filters.assignee.id}`) : undefined,
        q
          ? or(
              sql`${issues.title} ilike ${`%${q}%`}`,
              sql`${issues.description} ilike ${`%${q}%`}`,
              /^#?\d+$/.test(q) ? eq(issues.number, Number(q.replace("#", ""))) : undefined,
            )
          : undefined,
      ),
    )
    .orderBy(...issueOrder)
    .limit(Math.min(500, filters.limit ?? 200));
  return views(db, rows, readerOf(actor));
}

/** Mirrors `GITHUB_LINK`, packages/client/src/lib/github-link.ts. */
const GITHUB_LINK = /^https:\/\/(?:www\.)?github\.com\/[^/\s]+\/[^/\s]+\/(?:issues|pull)\/\d+(?:[/?#]\S*)?$/;

/** A task's GitHub link as stored: people open it from the task, so nothing but that address goes in. */
function checkGithubUrl(value: string | null | undefined) {
  const url = value?.trim();
  if (!url) return null;
  if (url.length > 500 || !GITHUB_LINK.test(url))
    throw new ValidationError("That isn't the link of a GitHub issue or pull request");
  return url;
}

const isHttpsUrl = (value: string) => {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
};

/** Changes fields; each change is an event in the activity ("changed the status to In review"). */
export async function updateIssue(
  deps: IssueDeps,
  actor: IssueActor,
  orgId: string,
  issueId: string,
  patch: IssuePatch & {
    /** A single checkbox click or the set of changes in a tool call or receipt. */
    checks?: CriterionCheck | CriterionCheck[];
    addPullRequest?: { number: number; url: string };
    /** Files to link, checked by the caller like `createIssue`'s `linkFileIds` (an agent's; Refazer). */
    addFiles?: string[];
    /** Files to unlink: Desfazer on an agent's attach. */
    removeFiles?: string[];
    /** True when the files in `addFiles` are explicitly marked as a final deliverable. */
    finalFiles?: boolean;
    /** Marks a status change as automatic (portal/review/deliverable sync) and records an org-scoped audit row. */
    autoStatus?: {
      reason: PortalTaskSyncReason;
      details?: Record<string, unknown>;
      auditActor?: { type: "person" | "agent" | "system"; id: string | null };
    };
  },
): Promise<IssueView> {
  const { db } = deps;
  const current = await findVisible(db, actor, orgId, { id: issueId });
  if (patch.status && !STATUSES.includes(patch.status)) throw new ValidationError("invalid status");
  if (patch.priority && !PRIORITIES.includes(patch.priority)) throw new ValidationError("invalid priority");
  const had = patch.assignees !== undefined ? await assigneesOfIssue(db, current.id) : [];
  const assignees = patch.assignees !== undefined ? cleanAssignees(patch.assignees) : null;
  const joined = assignees ? assigneesNotIn(assignees, had) : [];
  const left = assignees ? assigneesNotIn(had, assignees) : [];
  // Whoever is on it already stays as they are: only someone new is checked.
  await checkAssignees(db, orgId, joined, current);
  const author = actorOf(actor);
  const set: Partial<typeof issues.$inferInsert> = { updatedAt: new Date() };
  const events: IssueEvent[] = [];
  if (patch.title?.trim() && patch.title.trim() !== current.title) {
    set.title = issueTitle(patch.title);
    events.push({ text: "renamed the issue", event: "renamed" });
  }
  if (patch.description !== undefined && patch.description !== current.description) {
    set.description = cutText(patch.description, 50_000);
    events.push({ text: "edited the description", event: "description_changed" });
  }
  let autoAudit: typeof patch.autoStatus;
  // A board column carries its stage; a bare status lands on top of the stage's first column.
  const column = patch.columnId ? await columnForMove(db, orgId, patch.columnId) : null;
  if (patch.boardBeforeId !== undefined && !column) throw new ValidationError("An ordered move needs a column");
  const status = column?.stage ?? patch.status;
  if (column) set.columnId = column.id;
  if (status && status !== current.status) {
    set.status = status;
    if (!column) set.columnId = null;
    if (patch.autoStatus) {
      autoAudit = patch.autoStatus;
      events.push({
        text: autoStatusFallbackText(status, patch.autoStatus.reason),
        event: "status_changed",
        data: { from: current.status, to: status, auto: true, autoReason: patch.autoStatus.reason },
      });
    } else {
      events.push({
        text: `changed the status to ${STATUS_WORDS[status]}`,
        event: "status_changed",
        data: { from: current.status, to: status },
      });
    }
  }
  if (patch.boardRank !== undefined && Number.isFinite(patch.boardRank)) set.boardRank = patch.boardRank;
  else if (set.columnId !== undefined) set.boardRank = topRank();
  if (patch.priority && patch.priority !== current.priority) {
    set.priority = patch.priority;
    events.push({ text: "changed the priority", event: "priority_changed", data: { to: patch.priority } });
  }
  // One event for each person or agent put on the task or taken off it; a new order alone is no event.
  for (const assignee of joined) events.push({ text: "assigned the issue", event: "assigned", data: { assignee } });
  for (const assignee of left) {
    events.push({ text: "removed an assignee", event: "assigned", data: { assignee, removed: true } });
  }
  if (patch.dueDate !== undefined) {
    set.dueDate = checkDate(patch.dueDate) ?? null;
    events.push({
      text: patch.dueDate ? `set the due date to ${patch.dueDate}` : "removed the due date",
      event: "due_date",
      data: { dueDate: patch.dueDate || null },
    });
  }
  if (patch.labels !== undefined) set.labels = cleanLabels(patch.labels) ?? [];
  if (patch.projectId !== undefined && patch.projectId !== current.projectId) {
    const project = patch.projectId ? await projectForTask(db, orgId, patch.projectId) : null;
    set.projectId = project?.id ?? null;
    events.push({
      text: project ? `moved it to the project ${project.name}` : "took it out of its project",
      event: "project_changed",
      data: { project: project?.name ?? null },
    });
  }
  if (patch.githubUrl !== undefined) {
    const url = checkGithubUrl(patch.githubUrl);
    if (url !== current.githubUrl) {
      set.githubUrl = url;
      events.push({
        text: url ? "linked it to GitHub" : "removed the GitHub link",
        event: "github_link",
        data: { url },
      });
    }
  }
  const criteriaAt = events.length;
  if (patch.addPullRequest) {
    // People open this link from the issue page: only an https address, never javascript:, data: or the like.
    if (!isHttpsUrl(patch.addPullRequest.url))
      throw new ValidationError("The pull request URL must be an https:// address");
    const prs = (current.pullRequests as unknown as IssueView["pullRequests"]).filter(
      (p) => p.url !== patch.addPullRequest?.url,
    );
    const pr = { number: patch.addPullRequest.number, url: patch.addPullRequest.url, openedBy: author };
    set.pullRequests = [...prs, pr] as unknown as Record<string, unknown>[];
    events.push({ text: `linked PR #${pr.number}`, event: "pr_linked", data: { url: pr.url, number: pr.number } });
  }
  // A linked PR moves open work to review on its own (unless the status is being set now).
  if (
    patch.addPullRequest &&
    !patch.status &&
    !patch.columnId &&
    (current.status === "todo" || current.status === "in_progress")
  ) {
    set.status = "in_review";
    set.columnId = null;
    set.boardRank = topRank();
    events.push({
      text: `changed the status to ${STATUS_WORDS.in_review} (automatic: a PR was linked)`,
      event: "status_changed",
      data: { from: current.status, to: "in_review", auto: true },
    });
  }
  const existing = new Set(patch.addFiles?.length || patch.removeFiles?.length ? current.artifactIds : []);
  const added = await liveFiles(
    db,
    orgId,
    [...new Set(patch.addFiles)].filter((id) => !existing.has(id)),
  );
  const removed = (patch.removeFiles ?? []).filter((id) => existing.has(id));
  if (added.length || removed.length) {
    set.artifactIds = [...current.artifactIds.filter((id) => !removed.includes(id)), ...added.map((f) => f.id)];
    // Kept apart from `attachments`, which the task's Anexos list.
    const files = removed.length ? await liveFiles(db, orgId, removed) : [];
    if (added.length)
      events.push({
        text: added.length === 1 ? "attached a file" : `attached ${added.length} files`,
        event: "artifact_linked",
        data: { attachments: added },
      });
    if (removed.length)
      events.push({
        text: removed.length === 1 ? "removed a file" : `removed ${removed.length} files`,
        event: "artifact_unlinked",
        data: { artifactIds: removed, files },
      });
  }
  // An assignee (or explicit `finalFiles`) attaching a final deliverable moves creation work to review automatically.
  if (added.length > 0 && !patch.status && !patch.columnId && !set.status) {
    const move = await finalDelivery(db, current, author, added, patch.finalFiles);
    if (move) {
      autoAudit = move.autoStatus;
      set.status = move.status;
      set.columnId = null;
      set.boardRank = topRank();
      events.push({
        text: autoStatusFallbackText(move.status, autoAudit.reason),
        event: "status_changed",
        data: { from: current.status, to: move.status, auto: true, autoReason: autoAudit.reason },
      });
    }
  }
  // Put in progress again after it was cleared from the stalled tasks: it may be said stalled again.
  if (set.status) set.stallClearedAt = null;
  // Each assignee's queue (ADR doug-0022): someone new gets it at the end of theirs (`setAssignees`), and a closed
  // task opened again arrives again at the end of every assignee's.
  const reopened = !!set.status && OPEN_FOR_WORK.has(set.status) && !OPEN_FOR_WORK.has(current.status);
  const { row, ended } = await db.transaction(async (tx) => {
    if (column) {
      // Repairs can touch both source and destination rows. Take the same list lock as deletion first.
      const repair = patch.boardBeforeId !== undefined;
      if (repair) await lockList(tx, orgId, "issue_columns");
      await columnForMove(tx, orgId, column.id, repair ? "update" : "key share");
      if (patch.boardBeforeId !== undefined)
        set.boardRank = await placeBefore(
          tx,
          column,
          current.id,
          patch.boardBeforeId,
          await taskFilter(tx, actor, orgId, "list"),
        );
    }
    if (patch.criteria || patch.checks) {
      // The whole list is one JSON column. Read it under the write lock so unrelated edits compose.
      const [locked] = await tx
        .select({ criteria: issues.criteria })
        .from(issues)
        .where(eq(issues.id, current.id))
        .for("update");
      if (!locked) throw new NotFoundError("Issue not found");
      const old = locked.criteria;
      const criteria = patch.criteria ? editedCriteria(old, patch.criteria) : old;
      if (
        patch.criteria &&
        (criteria.length !== old.length || criteria.some((c, k) => c.id !== old[k]?.id || c.text !== old[k]?.text))
      ) {
        set.criteria = criteria;
        events.splice(criteriaAt, 0, { text: "edited the acceptance criteria", event: "criteria_changed" });
      }
      if (patch.checks) {
        const byId = new Map(criteria.map((c) => [c.id, c]));
        const batch = Array.isArray(patch.checks);
        for (const check of Array.isArray(patch.checks) ? patch.checks : [patch.checks]) {
          const c = byId.get(check.id);
          if (!c) throw new NotFoundError("Criterion not found");
          if (batch && c.done === check.done) continue;
          c.done = check.done;
          c.doneBy = check.done ? author : null;
          set.criteria = criteria;
          const text = cutText(c.text, 80);
          events.push({
            text: `${c.done ? "checked" : "unchecked"} the criterion "${text}"`,
            event: "criterion_checked",
            data: { criterionId: c.id, done: c.done, text },
          });
        }
      }
    }
    const [updated] = await tx.update(issues).set(set).where(eq(issues.id, current.id)).returning();
    if (!updated) throw new NotFoundError("Issue not found");
    if (assignees && !sameAssignees(assignees, had)) await setAssignees(tx, updated, assignees);
    if (reopened) await requeueTask(tx, updated);
    await addEvents(tx, updated, author, ...events);
    if (autoAudit) {
      await recordAudit(tx, {
        orgId,
        actor: autoAudit.auditActor ?? { type: "system", id: null },
        action: "issue.status_auto_changed",
        target: { type: "issue", id: updated.id },
        details: {
          number: updated.number,
          from: current.status,
          to: updated.status,
          reason: autoAudit.reason,
          ...(autoAudit.details ?? {}),
        },
      });
    }
    // A standalone checkbox changes no indexed text.
    if (!patch.checks || Object.keys(patch).length > 1)
      await enqueueIndex(tx, { orgId, kind: "issue", sourceId: updated.id });
    if (set.description !== undefined && (set.description.includes("[[") || current.description.includes("[["))) {
      await syncWikiLinks(tx, orgId, { type: "issue", id: updated.id, channelId: updated.channelId }, set.description);
    }
    // A task the right hand handed over that ends here: it tells the person it was for (`right-hand-follow.ts`).
    const ended =
      updated.status !== current.status
        ? await queueTaskEnd(tx, updated, { ...author, ...(actor.type === "agent" ? { runId: actor.runId } : {}) })
        : null;
    return { row: updated, ended };
  });
  await linkRun(deps, actor, row);
  // A new agent assignee joins the task's conversation (ADR 0145): a mention there reaches it.
  if (agentsOf(joined).length > 0 && row.conversationChannelId) {
    await admitTaskAgents(db, orgId, row.conversationChannelId, { ids: agentsOf(joined) });
  }
  const view = await one(db, (await reload(db, row)) ?? row);
  await announce(deps, orgId, view, "issue.updated");
  if (patch.boardBeforeId !== undefined && deps.pubsub) await announceIssueColumns(deps, orgId);
  // The inbox: a new assignee, a status change for whoever follows it.
  if (joined.length > 0 || left.length > 0 || row.status !== current.status) {
    await notifyIssueChanged(deps, author, current, row, { added: joined, removed: left }).catch(() => {});
  }
  // One that repeats: done, the next one is made; opened again, the untouched next one goes (`task-repeat.ts`).
  if (row.status !== current.status && row.repeat) await followRepeat(deps, current, row).catch(() => null);
  // After the inbox, so the row of this change is there to be done for them. Its job tells it if this fails.
  if (ended) await tellTaskEnd(deps, orgId, ended).catch(() => {});
  if (row.status !== current.status || joined.length) await issueRoutines(deps, actor, row, joined, current.status);
  return view;
}

const reload = async (db: Database, row: IssueRow) => (await db.select().from(issues).where(eq(issues.id, row.id)))[0];

/**
 * The criteria a person edited in place: a kept one keeps its id and its check (and who checked it), a new one
 * starts unchecked; the same limits as at creation (500 characters each, 50 in all, empty lines dropped).
 */
function editedCriteria(current: IssueRow["criteria"], next: { id?: string; text: string }[]): IssueRow["criteria"] {
  const byId = new Map(current.map((c) => [c.id, c]));
  const seen = new Set<string>();
  return next
    .map((c) => ({ id: c.id, text: cutText(c.text.trim(), 500) }))
    .filter((c) => c.text)
    .slice(0, 50)
    .map((c) => {
      const kept = c.id && !seen.has(c.id) ? byId.get(c.id) : undefined;
      if (kept) {
        seen.add(kept.id);
        return { ...kept, text: c.text };
      }
      return { id: Bun.randomUUIDv7(), text: c.text, done: false };
    });
}

/**
 * An agent's run touched this issue (an issue tool, or "implement" asked):
 * the run is linked to it, and an issue the agent has that is still "to do"
 * moves to "in progress" on its own.
 */
async function linkRun(deps: IssueDeps, actor: IssueActor, issue: IssueRow) {
  if (actor.type !== "agent" || !actor.runId) return;
  await startedWork(deps, issue.orgId, issue.id, actor.agentId, actor.runId);
}

async function startedWork(
  { db }: IssueDeps,
  orgId: string,
  issueId: string,
  agentId: string,
  runId: string,
  thread = false,
) {
  // A tool may touch several tasks. A thread can start only the task its run actually claims.
  const task = and(eq(issues.orgId, orgId), eq(issues.id, issueId));
  await db.transaction(async (tx) => {
    const link = () =>
      tx
        .update(agentRuns)
        .set({ issueId })
        .where(
          and(
            eq(agentRuns.id, runId),
            eq(agentRuns.orgId, orgId),
            eq(agentRuns.agentId, agentId),
            isNull(agentRuns.issueId),
          ),
        )
        .returning({ id: agentRuns.id });
    if (thread) {
      // Lock the assignment too. It may have been removed while we waited for the task.
      const [open] = await tx
        .select({ id: issues.id })
        .from(issues)
        .innerJoin(
          issueAssignees,
          and(
            eq(issueAssignees.issueId, issues.id),
            eq(issueAssignees.assigneeType, "agent"),
            eq(issueAssignees.assigneeId, agentId),
          ),
        )
        .where(and(task, inArray(issues.status, [...OPEN_FOR_WORK])))
        .for("update");
      if (!open || !(await link()).length) return;
    }
    const [updated] = await tx
      .update(issues)
      .set({ status: "in_progress", columnId: null, boardRank: topRank(), updatedAt: new Date() })
      .where(and(task, eq(issues.status, "todo"), assignedSql("issues", "agent", sql`${agentId}`)))
      .returning({ id: issues.id, orgId: issues.orgId });
    // Tools can edit more than one issue. Always take the issue lock before the run lock.
    if (!thread) await link();
    if (updated)
      await addEvents(
        tx,
        updated,
        { type: "agent", id: agentId },
        {
          text: `changed the status to ${STATUS_WORDS.in_progress} (automatic: the agent started)`,
          event: "status_changed",
          data: { from: "todo", to: "in_progress", auto: true },
        },
      );
  });
}

type CriterionCheck = { id: string; done: boolean };

/** Checks or unchecks one acceptance criterion. */
export async function setCriterion(
  deps: IssueDeps,
  actor: IssueActor,
  orgId: string,
  issueId: string,
  criterionId: string,
  done: boolean,
): Promise<IssueView> {
  return updateIssue(deps, actor, orgId, issueId, { checks: { id: criterionId, done } });
}

export async function listIssueActivity(db: Database, actor: IssueActor, orgId: string, issueId: string) {
  const issue = await findVisible(db, actor, orgId, { id: issueId });
  const rows = await db
    .select()
    .from(issueActivity)
    .where(eq(issueActivity.issueId, issue.id))
    .orderBy(issueActivity.createdAt, issueActivity.id);
  return rows.map(activityView);
}

/**
 * Files attached from a box (new issue, comment): at most 10, in the org, not in the trash and uploaded by
 * this author, so an id alone can't pull someone else's file into an issue.
 */
async function ownFiles(db: Database, actor: IssueActor, orgId: string, attachmentIds: string[] | undefined) {
  const ids = [...new Set(attachmentIds ?? [])].slice(0, 10);
  const files = await liveFiles(db, orgId, ids, actorOf(actor));
  if (files.length !== ids.length) throw new ValidationError("An attached file does not exist");
  return files;
}

/** `files` and, after them, the live ones of `linkFileIds` (checked by the caller), each once. */
async function withLinked(db: Executor, orgId: string, files: { id: string; title: string }[], linkFileIds?: string[]) {
  const present = new Set(files.map((f) => f.id));
  const ids = [...new Set(linkFileIds ?? [])].filter((id) => !present.has(id));
  return [...files, ...(await liveFiles(db, orgId, ids))];
}

/** These files of the org not in the trash, in the order given; `by`: only the ones it uploaded. */
function inFileOrder<T extends { id: string }>(rows: T[], ids: string[]) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

async function liveFiles(db: Executor, orgId: string, ids: string[], by: WorkActor | null = null) {
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: artifacts.id, title: artifacts.title })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.orgId, orgId),
        inArray(artifacts.id, ids),
        isNull(artifacts.deletedAt),
        ...(by ? [eq(artifacts.createdByType, by.type), eq(artifacts.createdById, by.id)] : []),
      ),
    );
  return inFileOrder(rows, ids);
}

/**
 * A limited task's files stay with it: a file its author brings that isn't in any conversation would be the whole
 * workspace's in the Drive, so it moves to the task's conversation, read by who sees the task (ADR 0151). One shared
 * with everyone there is then its conversation's alone; a list it was shared with stays (ADR 0157, amendment
 * 2026-11-17).
 */
async function keepFilesWithTask(
  deps: IssueDeps,
  actor: IssueActor,
  task: Pick<IssueRow, "id" | "orgId" | "restricted">,
  fileIds: string[],
) {
  if (!task.restricted || fileIds.length === 0) return;
  const { db } = deps;
  const { channelId } = await ensureTaskConversation(db, task.id);
  const by = actorOf(actor);
  const moved = await db
    .update(artifacts)
    .set({
      channelId,
      share: sql`(case when ${artifacts.share} = 'everyone' then 'conversation' else ${artifacts.share} end)`,
    })
    .where(
      and(
        eq(artifacts.orgId, task.orgId),
        inArray(artifacts.id, fileIds),
        isNull(artifacts.channelId),
        eq(artifacts.createdByType, by.type),
        eq(artifacts.createdById, by.id),
      ),
    )
    .returning({ id: artifacts.id });
  if (!moved.length) return;
  for (const f of moved) caches.artifacts.delete(`${task.orgId}:${f.id}`);
  await enqueueIndexes(
    db,
    task.orgId,
    "file",
    moved.map((f) => f.id),
  );
  await publishListChanged(deps.pubsub, task.orgId, "artifacts");
}

/** Attachments in an edit, comment or chat message follow the same transition and audit rules. */
async function finalDelivery(
  db: Database,
  task: IssueRow,
  author: WorkActor,
  files: { title: string }[],
  explicit = false,
  messageId?: string,
) {
  const titles = files.filter((f) => explicit || isFinalDeliverableFilename(f.title)).map((f) => f.title);
  if (!titles.length || (!explicit && !(await isAssigned(db, task.id, author, task.orgId)))) return null;
  const move = derivePortalTaskTransition({ currentStatus: task.status, trigger: { kind: "final_deliverable" } });
  if (!move.changed) return null;
  return {
    status: move.nextStatus,
    autoStatus: {
      reason: move.reason,
      details: { files: titles, ...(messageId ? { messageId } : {}) },
      auditActor: author,
    },
  };
}

// Two comments can arrive together. Append to the locked row instead of replacing its earlier snapshot.
const appendFiles = (
  ids: string[],
) => sql`${issues.artifactIds} || array(select x from unnest(${textArray([...new Set(ids)])}::uuid[]) x
  where not x=any(${issues.artifactIds}))`;

/**
 * A comment: a reply in the task's conversation (ADR 0145), on the chat's own path. A person's goes like any
 * message there (a mention wakes the agent, receipts, the working line); an agent's (`comment_issue`, a reply
 * mirrored from elsewhere) is its own message there. Drive files uploaded for it show on it and are linked to
 * the issue. Notifications come from the message (`notifications.message`).
 */
export async function commentIssue(
  deps: IssueDeps,
  actor: IssueActor,
  orgId: string,
  issueId: string,
  text: string,
  /** `linkFileIds`: as `createIssue`'s. `final`: explicitly marks attached files as a final deliverable. */
  options: { attachmentIds?: string[]; linkFileIds?: string[]; final?: boolean } = {},
): Promise<IssueActivityView> {
  const body = cutText(text.trim(), 20_000);
  if (!body && (options.attachmentIds ?? []).length + (options.linkFileIds ?? []).length === 0)
    throw new ValidationError("Comment is empty");
  const issue = await findVisible(deps.db, actor, orgId, { id: issueId });
  const uploaded = await ownFiles(deps.db, actor, orgId, options.attachmentIds);
  const files = await withLinked(deps.db, orgId, uploaded, options.linkFileIds);
  const conversation = await conversationFor(
    deps.db,
    issue,
    actor.type === "person" ? actor : { type: "agent", agentId: actor.agentId },
  );
  const message = await postInConversation(
    deps,
    actor,
    orgId,
    conversation,
    body,
    files.map((f) => f.id),
  );
  await keepFilesWithTask(
    deps,
    actor,
    issue,
    uploaded.map((f) => f.id),
  );

  await deps.db
    .update(issues)
    .set({ updatedAt: new Date(), ...(files.length ? { artifactIds: appendFiles(files.map((f) => f.id)) } : {}) })
    .where(eq(issues.id, issue.id));
  await linkRun(deps, actor, issue);
  if (files.length) {
    const fresh = (await reload(deps.db, issue)) ?? issue;
    const move = await finalDelivery(deps.db, fresh, actorOf(actor), files, options.final);
    if (move) await updateIssue(deps, actor, orgId, issue.id, move);
  }
  return {
    id: message.id,
    kind: "comment",
    author: actorOf(actor),
    text: message.body,
    ...(files.length ? { attachments: files } : {}),
    createdAt: message.createdAt,
  };
}

/** A reply in the task's conversation by a person (the chat's send) or an agent (its own message). */
async function postInConversation(
  deps: IssueDeps,
  actor: IssueActor | { type: "agent"; agentId: string; runId?: string },
  orgId: string,
  at: TaskConversationRef,
  body: string,
  fileIds: string[] = [],
): Promise<MessageView> {
  if (!deps.pubsub) throw new Error("posting in a task's conversation needs pub/sub");
  if (actor.type === "person") {
    return postPersonMessage({ db: deps.db, pubsub: deps.pubsub }, actor.userId, orgId, at.channelId, {
      body,
      threadId: at.rootId,
      ...(fileIds.length ? { attachments: fileIds } : {}),
    });
  }
  const refs = fileIds.length
    ? await deps.db
        .select({ id: artifacts.id, version: artifacts.currentVersion, title: artifacts.title })
        .from(artifacts)
        .where(and(eq(artifacts.orgId, orgId), inArray(artifacts.id, fileIds)))
    : [];
  // It saw the task (the caller's check): later mentions of it there reach it.
  await admitTaskAgents(deps.db, orgId, at.channelId, { ids: [actor.agentId] });
  const message = await insertMessage(deps.db, {
    orgId,
    channelId: at.channelId,
    threadId: at.rootId,
    author: actor.runId
      ? { type: "agent", agentId: actor.agentId, runId: actor.runId, hop: 1 }
      : { type: "agent", agentId: actor.agentId, runId: null, hop: 1, stretchId: null },
    body,
    ...(refs.length ? { meta: { artifacts: inFileOrder(refs, fileIds) } } : {}),
  });
  const [view] = (await withWikiLinks(deps.db, orgId, [messageView(message)])) as [MessageView];
  await publishMessageCreated(deps.pubsub, view);
  return view;
}

/**
 * After a reply in a task's conversation (ADR 0145): its files are linked to the task (its Anexos), and whoever sees
 * the task gets its card with the new count.
 */
export async function announceTaskConversation(deps: IssueDeps, orgId: string, messageId: string) {
  const message = await getMessage(deps.db, orgId, messageId);
  if (!message?.threadId) return;
  const channel = await getChannelCached(deps.db, orgId, message.channelId);
  if (channel?.kind !== "task") return;
  const [issue] = await deps.db
    .select()
    .from(issues)
    .where(and(eq(issues.orgId, orgId), eq(issues.conversationChannelId, message.channelId)));
  if (!issue) return;
  const linked = new Set(issue.artifactIds);
  const files = fileIdsOf(message.meta).filter((id) => !linked.has(id));
  const row = files.length
    ? ((
        await deps.db
          .update(issues)
          .set({ artifactIds: appendFiles(files) })
          .where(eq(issues.id, issue.id))
          .returning()
      )[0] ?? issue)
    : issue;
  if (files.length) {
    const actor: IssueActor | null = message.authorUserId
      ? { type: "person", userId: message.authorUserId }
      : message.authorAgentId
        ? { type: "agent", agentId: message.authorAgentId, channelId: message.channelId }
        : null;
    if (actor) {
      const attached = await liveFiles(deps.db, orgId, files);
      const move = await finalDelivery(deps.db, row, actorOf(actor), attached, false, message.id);
      if (move) {
        await updateIssue(deps, actor, orgId, row.id, move);
        return;
      }
    }
  }
  await announce(deps, orgId, await one(deps.db, row), "issue.updated");
}

/** The task's conversation for whoever sees the task, made on first use (opening it, ADR 0145). */
export async function openTaskConversation(
  db: Database,
  actor: IssueActor,
  orgId: string,
  issueId: string,
): Promise<TaskConversationRef> {
  const issue = await findVisible(db, actor, orgId, { id: issueId });
  // The thread it holds is its conversation while it has no room (ADR doug-0018): opening it makes nothing.
  return taskConversationNow(issue) ?? ensureTaskConversation(db, issue.id);
}

/**
 * Where a task's talk goes for whoever writes it (ADR doug-0018): the thread it holds, while it has no room of its own,
 * when they may write there (a member of that conversation, or a person in a public channel); else its room, made on
 * first use (ADR 0145). An agent is never let into a channel for a task: one outside it works in the task's room.
 */
async function conversationFor(
  db: Database,
  issue: IssueRow,
  writer: { type: "person"; userId: string } | { type: "agent"; agentId: string },
): Promise<TaskConversationRef> {
  if (issue.conversationRootId || !issue.threadChannelId || !issue.threadRootId)
    return ensureTaskConversation(db, issue.id);
  const thread = { channelId: issue.threadChannelId, rootId: issue.threadRootId };
  const member =
    writer.type === "person" ? eq(channelMembers.userId, writer.userId) : eq(channelMembers.agentId, writer.agentId);
  const [row] = await db
    .select({
      kind: channels.kind,
      visibility: channels.visibility,
      archivedAt: channels.archivedAt,
      member: channelMembers.channelId,
    })
    .from(channels)
    .leftJoin(channelMembers, and(eq(channelMembers.channelId, channels.id), member))
    .where(and(eq(channels.id, thread.channelId), eq(channels.orgId, issue.orgId)));
  const open = writer.type === "person" && row?.kind === "channel" && row.visibility === "public";
  return row && !row.archivedAt && (row.member || open) ? thread : ensureTaskConversation(db, issue.id);
}

/**
 * "Turn into issue": a message becomes an issue that keeps its channel's visibility, with the message's files (they
 * live where it was said, which the task's readers read). Its thread (the one it replies in, else the one it starts)
 * is the task's conversation from then on (ADR doug-0018): the talk stays where it is and the task holds it. A thread
 * that already is a task's gives that task back, so one subject never becomes two tasks.
 */
export async function issueFromMessage(
  deps: IssueDeps,
  userId: string,
  orgId: string,
  messageId: string,
  input: { title?: string } = {},
): Promise<IssueView & { created: boolean }> {
  const message = await getMessage(deps.db, orgId, messageId);
  if (!message) throw new NotFoundError("Message not found");
  const actor: IssueActor = { type: "person", userId };
  const made = await conversationOf(deps.db, orgId, message.channelId);
  // Reading the message, not the task: an administrator reads a private channel, never someone's DM.
  if (!(await inConversation(deps.db, userId, orgId, message.channelId)))
    await requireChannelAccess(deps.db, userId, orgId, message.channelId).catch(() => {
      throw new NotFoundError("Message not found");
    });
  const thread = { channelId: message.channelId, rootId: message.threadId ?? message.id };
  const existing = await taskOfThread(deps.db, orgId, thread.rootId);
  if (existing) {
    const found = await findVisible(deps.db, actor, orgId, { id: existing.id }).catch(() => null);
    if (found) return { ...(await one(deps.db, found, userId)), created: false };
  }
  const title = input.title?.trim() || cutWhole(plainLines(message.body, 1)[0] ?? plainLine(message.body), 120);
  const created = await createIssue(deps, actor, orgId, {
    title: title || "New issue",
    description: message.body,
    source: { type: "message", channelId: message.channelId, messageId: message.id },
    channelId: made.tiedTo,
    ...(made.scope?.restricted ? { audience: { mode: "people", userIds: made.scope.audienceUserIds } } : {}),
    linkFileIds: fileIdsOf(message.meta),
  });
  // A task's room already is a task's conversation (its root found above); any other thread is held here.
  if (!existing && (await linkTaskThread(deps.db, created.id, thread)))
    return { ...(await getIssue(deps.db, actor, orgId, { id: created.id })), created: true };
  return { ...created, created: true };
}

/** `startOrJoinRun`'s answer as `enqueueRunJob`'s: a new run, the run it joined, or neither (parked in the agent's queue). */
const queuedStart = (out: Awaited<ReturnType<typeof startOrJoinRun>>) => ({
  run: out && "created" in out ? out.created : null,
  steered: out && "joined" in out ? out.joined : null,
});

/**
 * "Ask Ada to implement": puts the agent first among the task's assignees and starts its work in the task's own conversation (ADR 0145), where
 * everyone who sees the task follows it and talks to it, on a short line from the person ("Please implement issue
 * #N", in their language, `meta.issueWorkStart`). The instructions never show in the chat: the run's context builds them from the
 * issue (`issueWorkBrief`). Criteria, PR and status stay on the issue. An issue made from a channel message gets one
 * discreet line there (`meta.issueTaken`); nothing else is posted in channels.
 */
export async function askAgentToImplement(
  deps: IssueDeps,
  userId: string,
  orgId: string,
  issueId: string,
  agentId: string,
  /**
   * The right hand handing it on for `userId` from its run (ADR 0137 §13): the start is written as it, never in the
   * person's name, and is a `note` row of that run, so what comes of it goes back to their DM (`reportHandOffs`).
   */
  by?: { agentId: string; runId: string; hop: number },
  /**
   * The task waits its turn when the agent is at its limit of work at once (`agents.task_limit`), as a mention does,
   * instead of starting beside it: a portal card's (docs/adr/doug-0104-portal-agent-queue.md).
   */
  options: {
    queue?: boolean;
    /**
     * Nobody asked: the server starts it on its own (the client asked for a change at the portal). The start is a
     * notice only the agent reads, never a line in the person's name, and the task's history says this actor did it.
     */
    automatic?: WorkActor;
  } = {},
): Promise<IssueView> {
  const { db } = deps;
  if (!deps.pubsub) throw new Error("askAgentToImplement needs pub/sub");
  const pubsub = deps.pubsub;
  const actor: IssueActor = { type: "person", userId };
  const issue = await findVisible(db, actor, orgId, { id: issueId });
  agentId = agentId.toLowerCase();
  const agent = await getAgent(db, orgId, agentId);
  if (!agent || agent.archivedAt) throw new NotFoundError("Agent not found");
  if (!canTalkTo(agent, userId, await speakerFor(db, orgId, userId))) throw talkError(agent);
  // It goes first among whoever has the task, everyone else staying: the first agent is the one the task's
  // conversation answers with (ADR 0188).
  const had = await assigneesOfIssue(db, issue.id);
  const asked: WorkActor = { type: "agent", id: agentId };
  const first = [asked, ...assigneesNotIn(had, [asked])];
  const updated = sameAssignees(had, first)
    ? await one(db, issue, userId)
    : await updateIssue(deps, actor, orgId, issue.id, { assignees: first });
  // In the thread the task holds when the agent is in that conversation (ADR doug-0018), else in its room.
  const conversation = await conversationFor(db, issue, { type: "agent", agentId });
  await admitTaskAgents(db, orgId, conversation.channelId, { ids: [agentId] });
  const card: IssueWorkMeta = { issueId: issue.id, number: issue.number, title: issue.title, agentId };
  const automatic = by ? undefined : options.automatic;
  const author: WorkActor = by ? { type: "agent", id: by.agentId } : (automatic ?? { type: "person", id: userId });
  // The line is written in the language of the person it is for (`meta.bodyCode` words it again for each reader).
  const startLine = issueStartLine(await personLocale(db, userId), issue.number);
  const { start, runId } = await db.transaction(async (tx) => {
    const consultationId = Bun.randomUUIDv7();
    // What starts the run, in the conversation: short and human (shown in the person's language).
    const start = await insertMessage(tx, {
      orgId,
      channelId: conversation.channelId,
      threadId: conversation.rootId,
      author: by
        ? { type: "agent", agentId: by.agentId, runId: by.runId, hop: by.hop }
        : automatic
          ? { type: "agent", agentId, runId: null, hop: 0, stretchId: null }
          : { type: "person", userId },
      body: startLine,
      origin: by || automatic ? "agent" : "system",
      meta: {
        issueId: issue.id,
        issueWorkStart: true,
        bodyCode: "issue_work_start",
        bodyParams: { number: issue.number },
        ...(by ? { agentNote: { runId: by.runId }, consultation: { id: consultationId } } : {}),
        ...(automatic
          ? {
              notice: {
                kind: "portal_watch",
                text: startLine,
                refs: { personId: userId, relayed: "1", issueId: issue.id },
              } satisfies Notice,
            }
          : {}),
      },
    });
    const { run, steered } = options.queue
      ? queuedStart(await startOrJoinRun(tx, start, agentId, "mention"))
      : await enqueueRunJob(tx, start, agentId);
    const targetRunId = run?.id ?? steered;
    if (by) {
      await tx.insert(agentConsultations).values({
        id: consultationId,
        orgId,
        kind: "note",
        askerRunId: by.runId,
        askerAgentId: by.agentId,
        targetAgentId: agentId,
        channelId: conversation.channelId,
        messageId: start.id,
        targetRunId,
        waitId: `async:${Bun.randomUUIDv7()}`,
        question: `Work on task #${issue.number}: ${issue.title}`.slice(0, 2_000),
        chain: [by.agentId],
        expiresAt: new Date(Date.now() + TASK_HAND_OFF_TTL_MS),
      });
      // The right hand looks at it again a day later, for the person it handed it over for.
      await queueTaskCheck(tx, orgId, consultationId);
      markOrgResource(orgId, "consultations");
    }
    return { start, runId: run?.id ?? null };
  });
  await publishMessageCreated(pubsub, messageView(start));
  if (runId) {
    await publishChannelEvent(pubsub, {
      type: "agent.thinking",
      channelId: conversation.channelId,
      threadId: conversation.rootId,
      agentId,
      runId,
    });
  }
  await db.transaction(async (tx) => {
    await addEvents(tx, issue, author, {
      text: `asked ${agent.name} to implement`,
      event: "agent_asked",
      data: {
        agentId,
        agentName: agent.name,
        channelId: conversation.channelId,
        messageId: start.id,
        threadId: conversation.rootId,
        inConversation: true,
      },
    });
    await recordAudit(tx, {
      orgId,
      actor: author,
      action: "issue.agent_asked",
      target: { type: "issue", id: issue.id },
      details: { agentId },
      ...(by ? { runId: by.runId, onBehalfOfUserId: userId } : automatic ? { onBehalfOfUserId: userId } : {}),
    });
  });
  // Working in the thread it came from, the start line there already says it (ADR doug-0018).
  if (conversation.rootId !== issue.threadRootId) await announceTaken(deps, issue, card);
  if (runId) await startedWork(deps, issue.orgId, issue.id, agentId, runId);
  const fresh = await reload(db, issue);
  if (!fresh) return updated;
  const view = await one(db, fresh);
  await announce(deps, orgId, view, "issue.updated");
  return view;
}

/** How long a hand-off of a task waits before it counts as hung while its agent hasn't started (the work extends it). */
const TASK_HAND_OFF_TTL_MS = 15 * 60_000;

/** An issue made from a channel message: one discreet line there ("Ada took issue #24"), never a thread. */
async function announceTaken(deps: IssueDeps, issue: IssueRow, card: IssueWorkMeta) {
  const source = issue.source as IssueSource;
  // Limited since it was made: the people of the message's channel may not see it.
  if (source.type !== "message" || !deps.pubsub || issue.restricted) return;
  const origin = await getMessage(deps.db, issue.orgId, source.messageId);
  if (!origin || origin.channelId !== source.channelId) return;
  const [channel] = await deps.db
    .select({ kind: channels.kind, archivedAt: channels.archivedAt })
    .from(channels)
    .where(eq(channels.id, origin.channelId));
  if (!channel || channel.archivedAt) return;
  const line = await insertMessage(deps.db, {
    orgId: issue.orgId,
    channelId: origin.channelId,
    threadId: origin.threadId,
    author: { type: "agent", agentId: card.agentId, runId: null, hop: 0, stretchId: null },
    body: `Took issue #${card.number}: ${card.title}`.slice(0, 2_000),
    meta: { issueTaken: card, bodyCode: "issue_taken", bodyParams: { number: card.number } },
  });
  await publishMessageCreated(deps.pubsub, messageView(line));
}

/**
 * An agent's reply to a task it was asked to implement (trigger `meta.issueId`) goes to the task's conversation,
 * unless it was written there already (ADR 0145: where "Pedir ao" works now; older work threads lived in a DM).
 */
export async function mirrorReplyToIssue(
  deps: IssueDeps,
  run: { orgId: string; agentId: string; channelId: string; threadRootId?: string | null },
  issueId: string,
  text: string,
) {
  const [issue] = await deps.db
    .select({
      conversationChannelId: issues.conversationChannelId,
      conversationRootId: issues.conversationRootId,
      threadChannelId: issues.threadChannelId,
      threadRootId: issues.threadRootId,
    })
    .from(issues)
    .where(and(eq(issues.id, issueId), eq(issues.orgId, run.orgId)));
  if (!issue) return;
  // In the conversation already: its room, or the thread it holds, one of a channel's several (ADR doug-0018).
  const at = taskConversationNow(issue);
  if (issue.conversationChannelId === run.channelId) return;
  if (at && run.threadRootId && at.rootId === run.threadRootId) return;
  await commentIssue(deps, { type: "agent", agentId: run.agentId, channelId: run.channelId }, run.orgId, issueId, text);
}

/**
 * A run started in an issue's work thread (or on its start message) works on that issue, as if it had
 * touched it with a tool: the issue shows it working instead of stalled. Only while the issue is open and
 * still this agent's.
 */
export async function linkRunToIssue(
  deps: IssueDeps,
  run: { id: string; orgId: string; agentId: string },
  issueId: string,
) {
  await startedWork(deps, run.orgId, issueId, run.agentId, run.id, true);
}

const OPEN_TASKS_SHOWN = 5;

/** What a run reads under the tasks another session of it is already on (docs/adr/doug-0107-portal-task-starts-producing.md). */
const SESSION_ELSEWHERE =
  "A session of yours is already on the tasks marked so and will deliver them there: don't start one of them again and don't touch its files from here. If what you were asked here is about one of them, tell the person it is on, and that what they write in the task's own conversation reaches that session at once.";

/**
 * The tasks, of those given, that another live session of the agent works on from a conversation other than
 * `channelId`: `own` when that is the task's own conversation, `other` for any other. A run working on a task is linked to
 * it (`agent_runs.issue_id`, `startedWork`, `linkRun`).
 */
async function sessionsElsewhere(
  db: Database,
  orgId: string,
  agentId: string,
  channelId: string,
  tasks: { id: string; conversationChannelId: string | null }[],
) {
  const out = new Map<string, "own" | "other">();
  if (tasks.length === 0) return out;
  const runs = await db
    .select({ issueId: agentRuns.issueId, channelId: agentRuns.channelId })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.orgId, orgId),
        eq(agentRuns.agentId, agentId),
        eq(agentRuns.background, false),
        inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]),
        inArray(
          agentRuns.issueId,
          tasks.map((t) => t.id),
        ),
        ne(agentRuns.channelId, channelId),
      ),
    );
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  for (const run of runs) {
    const task = run.issueId ? taskById.get(run.issueId) : undefined;
    if (!task) continue;
    // One session in the task's own conversation is the one that will deliver: it wins over any other.
    if (run.channelId === task.conversationChannelId) out.set(task.id, "own");
    else if (!out.has(task.id)) out.set(task.id, "other");
  }
  return out;
}

/**
 * A run's reminder of the agent's open tasks: issues assigned to it, not done or canceled, that it can see
 * from the run's channel, newest activity first. `updates`: it has the tools to keep them updated. Null when
 * there are none.
 */
export async function openTasksBrief(
  db: Database,
  orgId: string,
  agentId: string,
  channelId: string,
  updates: boolean,
  /** A personal workspace (ADR 0159): the person, not a team, sees the work. */
  personal = false,
) {
  if (!(await hasRows(db, orgId, "issues"))) return null;
  const visible = await agentSearchChannels(db, orgId, agentId, channelId);
  const visibilityWhere = or(
    and(eq(issues.restricted, false), isNull(issues.channelId)),
    inArray(issues.channelId, visible),
    seenFromDmSql(orgId, channelId, sql`${issues.channelId}`),
    // From a task's own conversation: that task (ADR 0145), and what's tied to the same place.
    eq(issues.conversationChannelId, channelId),
    sql`${issues.channelId} = (select t.channel_id from ${issues} t where t.conversation_channel_id = ${channelId}::uuid)`,
    // Limited to people: in a DM of someone it names.
    sql`${issues.restricted} and exists (select 1
      from ${channelMembers} dm_m join ${channels} dm on dm.id = dm_m.channel_id and dm.kind = 'dm'
      where dm_m.channel_id = ${channelId}::uuid and dm_m.user_id = any(${issues.audienceUserIds}))`,
  );
  // One statement for both lists: the first OPEN_TASKS_SHOWN of each (the to-do ones and the ones in review), each in
  // its queue's order (ADR doug-0022: the team's priority, which an administrator may have moved).
  const inReview = sql`${issues.status} = 'in_review'`;
  const ranked = db
    .select({
      id: issues.id,
      number: issues.number,
      title: issues.title,
      status: issues.status,
      criteria: issues.criteria,
      project: issueProjects.name,
      conversationChannelId: issues.conversationChannelId,
      place: schema.issueAssignees.queuePosition,
      rank: sql<number>`row_number() over (partition by ${inReview} order by ${schema.issueAssignees.queuePosition} asc nulls last, ${issues.number} asc)`.as(
        "rank",
      ),
    })
    .from(issues)
    // Its own row of each task: the agent's place in that task's queue (ADR doug-0022).
    .innerJoin(
      schema.issueAssignees,
      and(queueJoin, eq(schema.issueAssignees.assigneeType, "agent"), eq(schema.issueAssignees.assigneeId, agentId)),
    )
    .leftJoin(issueProjects, eq(issueProjects.id, issues.projectId))
    .where(
      and(eq(issues.orgId, orgId), inArray(issues.status, [...CREATION_ISSUE_STATUSES, "in_review"]), visibilityWhere),
    )
    .as("open_tasks");
  const both = await db
    .select()
    .from(ranked)
    .where(lte(ranked.rank, OPEN_TASKS_SHOWN))
    .orderBy(sql`${ranked.place} asc nulls last`, asc(ranked.number));
  const rows = both.filter((r) => r.status !== "in_review");
  const reviewing = both.filter((r) => r.status === "in_review");
  if (rows.length === 0 && reviewing.length === 0) return null;
  // Another session of the agent already on a task, in a conversation other than this one (an agent put on a portal
  // card works in the card's own conversation while its person writes to it in a channel).
  const live = await sessionsElsewhere(db, orgId, agentId, channelId, [...rows, ...reviewing]);
  const formatRow = (r: (typeof rows)[number]) => {
    const done = r.criteria.filter((c) => c.done).length;
    const where = live.get(r.id);
    const facts = [
      r.status,
      ...(r.project ? [`project ${r.project}`] : []),
      ...(r.criteria.length ? [`criteria ${done}/${r.criteria.length}`] : []),
      ...(where ? [`a session of yours is on it now, in ${where === "own" ? "its own" : "another"} conversation`] : []),
    ];
    return `- #${r.number} ${r.title} (${facts.join(", ")})`;
  };
  const sections: string[] = [];
  let noted = false;
  /** The note after a list that has a task a session of the agent is already on, said once. */
  const liveNote = (list: typeof rows) => {
    if (noted || !list.some((r) => live.has(r.id))) return [];
    noted = true;
    return [SESSION_ELSEWHERE];
  };
  if (rows.length > 0) {
    sections.push(
      [
        "# Your open tasks",
        "Issues assigned to you, in the order the team wants them done (take the first one first, unless told otherwise):",
        ...rows.map(formatRow),
        ...liveNote(rows),
        ...(updates
          ? [
              `When what you're doing belongs to one of them, keep that task updated as you go: a short progress comment (\`comment_issue\`) and each criterion as you meet it (\`update_issue\`); its status moves on its own. Portal, review, and final-file transitions also move statuses automatically (do not override them by hand unless asked). That also ties your run to it, so ${personal ? "the person" : "the team"} sees you working on it.`,
            ]
          : []),
      ].join("\n"),
    );
  }
  if (reviewing.length > 0) {
    sections.push(
      [
        "# Already in review (not to-do)",
        "These tasks are already made and waiting in internal review or client approval — do not count them as work to create today unless changes are requested:",
        ...reviewing.map(formatRow),
        ...liveNote(reviewing),
      ].join("\n"),
    );
  }
  return sections.join("\n\n");
}

registerTable("issue", issues, (i) => ({
  // A limited task is its own scope: only who sees it searches it.
  channelIds: i.restricted ? [i.id] : i.channelId ? [i.channelId] : [],
  title: `#${i.number} ${i.title}`,
  body: cutText([i.description, ...i.criteria.map((c) => c.text)].join("\n"), 20_000),
}));

/**
 * Links a background work to its card (ADR 0121 §4): issue `number` when the agent named one it can see, else the issue
 * the run already works on, else a new card assigned to the agent in the conversation's channel (who reads the
 * conversation sees it). An existing card's criteria are never touched. Returns the issue's id.
 */
export async function linkIssueToWork(
  deps: IssueDeps,
  work: WorkRow,
  run: { id: string; orgId: string; agentId: string; channelId: string; issueId: string | null },
  input: { number?: number; description: string },
): Promise<string | null> {
  const actor: IssueActor = { type: "agent", agentId: run.agentId, channelId: run.channelId, runId: run.id };
  let issueId: string | null = null;
  if (input.number !== undefined) {
    // Only a card the person behind the work can read, in this conversation or workspace-wide: its updates must not
    // carry the conversation to readers it doesn't have.
    const found = work.requestedByUserId
      ? await findVisible(deps.db, { type: "person", userId: work.requestedByUserId }, run.orgId, {
          number: input.number,
        }).catch(() => null)
      : null;
    issueId =
      found && !found.restricted && (found.channelId === null || found.channelId === work.channelId) ? found.id : null;
  }
  issueId ??= run.issueId;
  if (!issueId) {
    const created = await createIssue(deps, actor, run.orgId, {
      title: work.title,
      description: input.description,
      assignees: [{ type: "agent", id: run.agentId }],
      source: {
        type: "agent",
        agentId: run.agentId,
        workId: work.id,
        channelId: work.channelId,
        messageId: work.anchorMessageId,
      },
      channelId: work.channelId,
    });
    issueId = created.id;
    // The card talks where the work does (ADR doug-0018): its conversation is the work's thread, not a second one.
    const thread = work.ownThread ? work.anchorMessageId : work.homeThreadId;
    if (thread) await linkTaskThread(deps.db, issueId, { channelId: work.channelId, rootId: thread });
  }
  await deps.db.update(schema.agentWorks).set({ issueId }).where(eq(schema.agentWorks.id, work.id));
  await deps.db
    .update(agentRuns)
    .set({ issueId })
    .where(and(eq(agentRuns.workId, work.id), isNull(agentRuns.issueId)));
  await setWorkIssueState(deps, { ...work, issueId }, {});
  return issueId;
}

/**
 * A card follows its work (ADR 0121 §4): queued → A fazer, working → Em andamento, waiting on a person, paused or
 * failed → the blocked badge in its stage, done → Feito (left in review when the agent moved it there), stopped →
 * back to A fazer. An update is an activity event on it.
 */
export async function setWorkIssueState(
  deps: IssueDeps,
  work: Pick<WorkRow, "id" | "orgId" | "agentId" | "issueId">,
  input: { update?: string; plan?: boolean; ended?: "done" | "failed" | "canceled" },
) {
  if (!work.issueId) return;
  const view = (await workViews(deps.db, work.orgId, [work.id])).get(work.id);
  const [current] = await deps.db.select().from(issues).where(eq(issues.id, work.issueId));
  if (!view || !current || current.status === "canceled") return;
  const now = new Date();
  let status: IssueStatus = current.status;
  let blocked: IssueRow["blocked"] = null;
  const ended = input.ended ?? (view.status === "live" || view.status === "queued" ? null : view.status);
  if (ended === "done") status = current.status === "in_review" ? "in_review" : "done";
  else if (ended === "canceled") status = "todo";
  else if (ended === "failed") blocked = { reason: "failed", since: now.toISOString(), text: view.errorCode ?? "" };
  else if (view.state === "queued") status = current.status === "done" ? current.status : "todo";
  else {
    if (current.status === "todo" || current.status === "done") status = "in_progress";
    if (view.state && view.state !== "working")
      blocked = { reason: view.state, since: current.blocked?.since ?? now.toISOString() };
  }
  const author: WorkActor = { type: "agent", id: work.agentId };
  const row = await deps.db.transaction(async (tx) => {
    const [updated] = await tx
      .update(issues)
      .set({
        blocked,
        updatedAt: now,
        ...(status !== current.status ? { status, columnId: null, boardRank: topRank() } : {}),
      })
      .where(eq(issues.id, current.id))
      .returning();
    if (!updated) return null;
    const events: IssueEvent[] = [];
    if (status !== current.status)
      events.push({
        text: `changed the status to ${STATUS_WORDS[status]} (automatic: background work)`,
        event: "status_changed",
        data: { from: current.status, to: status, auto: true },
      });
    const data = { workId: work.id, auto: true };
    if (input.update) events.push({ text: input.update, event: "work_update", data: { ...data, text: input.update } });
    if (ended === "canceled" && view.canceledByUserId)
      events.push({ text: "stopped", event: "work_stopped", data: { ...data, byUserId: view.canceledByUserId } });
    await addEvents(tx, updated, author, ...events);
    if (status !== current.status) await queueTaskEnd(tx, updated, author);
    return updated;
  });
  if (!row) return;
  await announce(deps, work.orgId, await one(deps.db, row), "issue.updated");
}

/** Stay inside the workspace at every edge. UNION visits each id once, including
 * the seed if a cycle leads back to it. When deleting, stop at each unreadable step. */
export function stepsOf(db: Database, task: Pick<IssueRow, "id" | "orgId">, reader?: string) {
  const allowed = reader === undefined ? sql`` : sql`and ${taskSeenSql("s", sql`${reader}::text`)}`;
  return db
    .select()
    .from(issues)
    .where(
      and(
        eq(issues.orgId, task.orgId),
        ne(issues.id, task.id),
        sql`${issues.id} in (with recursive tree(id) as (
      select ${task.id}::uuid union
      select s.id from ${issues} s join tree on s.parent_issue_id=tree.id
      where s.org_id=${task.orgId}::uuid ${allowed}
    ) select id from tree)`,
      ),
    );
}

function sameList(a: readonly string[], b: readonly string[]) {
  if (a.length !== b.length) return false;
  const sorted = [...b].sort();
  return [...a].sort().every((id, i) => id === sorted[i]);
}

/** Who reads each of these tasks' conversations now, as `channelId userId`. */
async function conversationReaders(db: Database, orgId: string, ids: string[]) {
  const rows = rowsOf<{ channel_id: string; user_id: string }>(
    await db.execute(sql`select t.conversation_channel_id as channel_id, om.user_id
      from ${issues} t join ${organizationMembers} om on om.org_id = t.org_id
      where t.org_id = ${orgId}::uuid and t.id = any(${`{${ids.join(",")}}`}::uuid[])
        and t.conversation_channel_id is not null and ${taskSeenSql("t", sql`om.user_id`)}`),
  );
  return new Set(rows.map((r) => `${r.channel_id} ${r.user_id}`));
}

/**
 * Changes who sees a task (ADR 0151), by anyone who can edit it. Limited, its steps go with it at every depth: a step
 * left open would show what the task keeps. A step with a list of its own keeps it, so nobody new reads it, and a
 * person assigned to a step stays on it. To everyone, steps stay as they are, so a step someone kept back isn't shown.
 * Who loses it loses its notifications and, at once, the conversation they have open; everyone's boards read again from
 * an event that says nothing about it.
 */
export async function setIssueAudience(
  deps: IssueDeps,
  actor: IssueActor,
  orgId: string,
  issueId: string,
  audience: Audience,
) {
  const { db } = deps;
  const current = await findVisible(db, actor, orgId, { id: issueId });
  const [currentAssignees, tiedMap] = await Promise.all([
    audience.mode === "everyone" ? Promise.resolve([]) : assigneesOfIssue(db, current.id),
    tiedPeople(db, [current]),
  ]);
  const scope = await chosenScope(db, actor, orgId, audience, peopleOf(currentAssignees));
  const tied = tiedMap.has(current.channelId ?? "");
  const unchanged = current.restricted
    ? scope.restricted && sameList(scope.audienceUserIds, current.audienceUserIds)
    : !scope.restricted && !tied;
  if (unchanged) return one(db, current, readerOf(actor));
  const steps = scope.restricted
    ? (await stepsOf(db, current)).filter(
        (s) => !s.restricted || (current.restricted && sameList(s.audienceUserIds, current.audienceUserIds)),
      )
    : [];
  const changed = [current.id, ...steps.map((s) => s.id)];
  const [stepAssignees, readers] = await Promise.all([
    assigneesOf(
      db,
      steps.map((s) => s.id),
    ),
    conversationReaders(db, orgId, changed),
  ]);
  const row = await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(issues)
      .set({ ...scope, updatedAt: new Date() })
      .where(eq(issues.id, current.id))
      .returning();
    if (!updated) throw new NotFoundError("Issue not found");
    if (steps.length) {
      const inherited = steps.map((s) => ({
        id: s.id,
        readers: [...new Set([...scope.audienceUserIds, ...peopleOf(stepAssignees.get(s.id) ?? [])])].sort(),
      }));
      await tx.execute(sql`update ${issues} t set channel_id=null, restricted=true, audience_user_ids=v.readers
        from jsonb_to_recordset(${JSON.stringify(inherited)}::jsonb) v(id uuid, readers text[])
        where t.org_id=${orgId}::uuid and t.id=v.id`);
    }
    await addEvents(tx, updated, actorOf(actor), {
      text: audience.mode === "everyone" ? "showed the task to everyone" : "changed who sees the task",
      event: "audience_changed",
      data: { mode: audience.mode, from: current.channelId },
    });
    await recordAudit(tx, {
      orgId,
      actor: actor.type === "person" ? { type: "person", id: actor.userId } : { type: "agent", id: actor.agentId },
      action: "issue.audience_changed",
      target: { type: "issue", id: current.id },
      details: { mode: audience.mode, userIds: scope.audienceUserIds },
    });
    await enqueueIndexes(tx, orgId, "issue", changed);
    await tx.execute(sql`delete from ${notifications} n using ${issues} t
      where n.org_id = ${orgId}::uuid and t.id = any(${`{${changed.join(",")}}`}::uuid[])
        and n.source->>'issueId' = t.id::text and not ${taskSeenSql("t", sql`n.user_id`)}`);
    return updated;
  });
  await keepFilesWithTask(deps, actor, row, row.artifactIds);
  const still = await conversationReaders(db, orgId, changed);
  const revoked: Promise<void>[] = [];
  for (const reader of readers) {
    if (still.has(reader)) continue;
    const [channelId, userId] = reader.split(" ") as [string, string];
    revoked.push(publishOrgEvent(deps.pubsub, { type: "membership.revoked", orgId, userId, channelId }));
  }
  if (revoked.length > 0) await Promise.all(revoked);
  await publishOrgEvent(deps.pubsub, {
    type: "org.broadcast",
    orgId,
    event: { type: "issue.audience", issueId: current.id },
  });
  return one(db, (await reload(db, row)) ?? row, readerOf(actor));
}

/**
 * Someone is gone from the workspace, a person who left it or an agent archived or deleted: they leave every task they
 * were on (ADR 0188), and whoever sees those tasks hears it. `taken`: the tasks, when the caller took them off already
 * (`dropAssignee`, inside its own transaction).
 */
export async function unassignGone(deps: IssueDeps, orgId: string, who: WorkActor, taken?: string[]) {
  const ids = taken ?? (await dropAssignee(deps.db, orgId, who));
  if (ids.length === 0) return;
  const rows = await deps.db.select().from(issues).where(inArray(issues.id, ids));
  for (const view of await views(deps.db, rows)) await announce(deps, orgId, view, "issue.updated").catch(() => {});
}
