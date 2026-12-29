import { and, type Database, eq, inArray, isNull, rowsOf, schema, sql } from "@dougbot/db";
import { lineInEnglish, loadAgentStatuses } from "./agent-status";
import { listApprovals } from "./approvals";
import { ACCESS_COLUMNS, seesAgentDetails } from "./audience";
import { MAX_AUTHORITY_CHAIN, UUID } from "./authority";
import { publicChannelIds, readsOrMayJoin } from "./channels";
import { proposalsWaitingFor } from "./context/proposals";
import { listIssues, nameableIdsIn } from "./issues";
import { oneLine } from "./mail/text";
import { appPageLink } from "./message-links";
import { getMembership } from "./organizations";
import { personBehindCall } from "./requester";
import { isRightHandId, readsAlone, rightHandReader } from "./right-hand";
import { routineBriefOf } from "./routine-brief";
import { loadTeam } from "./team";
import { incidentReader } from "./team-incident-reader";
import type { ToolDefinition, ToolSource } from "./tools/types";
import { cleanOutside } from "./untrusted";
import { liveWorksByAgent } from "./works";
import { isPersonalWorkspace } from "./workspace-mode";

const { agentGroups, agentQuestions, agentRuns, agents, channels, messages, routineRuns } = schema;

export const TEAM_STATUS_TOOL = "team_status";

/** "Lately": what the report looks back on. */
const LATELY_MS = 24 * 3_600_000;
/** An agent's task that hasn't moved for this long is stuck. */
const STUCK_MS = 4 * 3_600_000;
const TEAM_MAX = 40;
const TASKS_LISTED = 12;
const TITLE_CHARS = 100;

/**
 * Titles and lines as plain text, never in the `<external_data>` envelope: "what's going on" must not mark the run as
 * outside (`readsOutside`), or what it hands on next is treated as outside too. With no angle brackets they can't
 * open one, and `read_conversation` keeps its mark for when the person asks for detail.
 */
const clean = (text: string) => oneLine(cleanOutside(text).replace(/[<>]/g, " "), TITLE_CHARS);

/**
 * A supervisor's view (ADR 0148 addendum): its reports only, and their tasks only. In a conversation others read too
 * (`shared`), only places anyone may read and tasks this conversation may name: the person's own reach stays out of a
 * reply others read, as the right hand keeps it to their DM.
 */
export interface SupervisorScope {
  agentIds: ReadonlySet<string>;
  channelId: string;
  shared: boolean;
}

/**
 * Batched `readerOfRun(db, orgId, runId) === personId` over a set of run ids: walks trigger chains via
 * `LEFT JOIN messages` and `LEFT JOIN routine_runs` (1 query per hop) and checks `steeredBy` in 1 batch only for
 * runs that ended unattended (never detoasting transcripts for person/routine/outside runs).
 */
async function runsForPerson(
  db: Database,
  orgId: string,
  personId: string,
  runIds: readonly (string | null)[],
): Promise<Set<string>> {
  const uniqueIds = [...new Set(runIds.filter((id): id is string => Boolean(id) && UUID.test(id as string)))];
  const matched = new Set<string>();
  if (uniqueIds.length === 0) return matched;

  type Verdict =
    | { kind: "person"; personId: string }
    | { kind: "outside" }
    | { kind: "unattended" }
    | { kind: "next"; runId: string };

  const inspect = (row: {
    authorType: string | null;
    authorUserId: string | null;
    agentRunId: string | null;
    meta: Record<string, unknown> | null;
    routineAgentRunId: string | null;
  }): Verdict => {
    if (!row.authorType) return { kind: "unattended" };
    const meta = row.meta ?? {};
    if (row.authorType === "app") {
      const appId = (meta.app as { id?: unknown } | undefined)?.id;
      return typeof appId === "string" ? { kind: "outside" } : { kind: "unattended" };
    }
    if (row.authorType === "person") {
      if (routineBriefOf(meta) || meta.background === true) return { kind: "unattended" };
      return row.authorUserId ? { kind: "person", personId: row.authorUserId } : { kind: "unattended" };
    }
    const notice = meta.notice as { kind?: unknown; refs?: Record<string, unknown> } | undefined;
    if (notice?.kind === "routine_handoff") return { kind: "unattended" };
    if (notice?.kind === "team_incident" && meta.incidentRetry !== true) return { kind: "unattended" };
    const meetingSessionId = notice?.refs?.meetingSessionId;
    if (
      notice?.kind === "meeting_request" ||
      (notice?.kind === "wait_result" && typeof meetingSessionId === "string" && meetingSessionId)
    ) {
      return { kind: "outside" };
    }
    if (
      notice?.kind === "github_event" ||
      notice?.kind === "work_follow_up" ||
      notice?.kind === "review_decision" ||
      notice?.kind === "portal_watch"
    ) {
      const pid = notice.refs?.personId;
      return typeof pid === "string" && pid ? { kind: "person", personId: pid } : { kind: "unattended" };
    }
    for (const link of [notice?.refs, meta.machineTask, meta.machineAccess, meta.usageWait]) {
      const id = (link as { runId?: unknown } | undefined)?.runId;
      if (typeof id === "string" && UUID.test(id)) return { kind: "next", runId: id };
    }
    const nextRunId = row.agentRunId ?? row.routineAgentRunId;
    return nextRunId ? { kind: "next", runId: nextRunId } : { kind: "unattended" };
  };

  // originRunId -> current runId being inspected
  const pending = new Map<string, string>(uniqueIds.map((id) => [id, id]));
  const needSteeredCheck: string[] = [];

  for (let depth = 0; pending.size > 0 && depth <= MAX_AUTHORITY_CHAIN; depth++) {
    const batchIds = [...new Set(pending.values())];
    const rows = await db
      .select({
        id: agentRuns.id,
        background: agentRuns.background,
        authorType: messages.authorType,
        authorUserId: messages.authorUserId,
        agentRunId: messages.agentRunId,
        meta: messages.meta,
        routineAgentRunId: routineRuns.agentRunId,
      })
      .from(agentRuns)
      .leftJoin(messages, and(eq(messages.id, agentRuns.triggerMessageId), eq(messages.orgId, agentRuns.orgId)))
      .leftJoin(
        routineRuns,
        and(
          eq(routineRuns.orgId, agentRuns.orgId),
          sql`${messages.agentRunId} is null`,
          sql`(${messages.meta}->'reminder' is null or ${messages.meta}->'reminder' in ('false'::jsonb, 'null'::jsonb, '""'::jsonb, '0'::jsonb))`,
          sql`${routineRuns.id}::text = ${messages.meta}->'routine'->>'runId'`,
        ),
      )
      .where(and(eq(agentRuns.orgId, orgId), inArray(agentRuns.id, batchIds)));
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const [originId, curId] of [...pending.entries()]) {
      const row = byId.get(curId);
      if (!row) {
        pending.delete(originId);
        // Only check steeredBy if the origin run itself existed (depth > 0 means broken parent chain).
        if (depth > 0) needSteeredCheck.push(originId);
        continue;
      }
      if (row.background) {
        pending.delete(originId);
        // Depth 0 background run is a routine run (never steered); depth > 0 roots an unattended run in a routine.
        if (depth > 0) needSteeredCheck.push(originId);
        continue;
      }
      const verdict = inspect(row);
      if (verdict.kind === "person") {
        if (verdict.personId === personId) matched.add(originId);
        pending.delete(originId);
      } else if (verdict.kind === "outside") {
        pending.delete(originId);
      } else if (verdict.kind === "unattended") {
        pending.delete(originId);
        needSteeredCheck.push(originId);
      } else {
        pending.set(originId, verdict.runId);
      }
    }
  }

  if (needSteeredCheck.length > 0) {
    const steeredRows = await db
      .select({
        id: agentRuns.id,
        steeredBy: sql<string | null>`case when jsonb_typeof(${agentRuns.transcript}->'steeredBy') = 'string'
          then ${agentRuns.transcript}->>'steeredBy' end`,
      })
      .from(agentRuns)
      .where(and(eq(agentRuns.orgId, orgId), inArray(agentRuns.id, needSteeredCheck)));
    for (const r of steeredRows) {
      if (r.steeredBy === personId) matched.add(r.id);
    }
  }
  return matched;
}

/**
 * What the team is doing, for this person, from stored data with no model call (ADR 0137 §13): only agents they see
 * (the rest a count), and work in a place they can't read says so, with no subject. `only`: a supervisor's reports,
 * still as this person sees them.
 */
export async function teamStatus(
  db: Database,
  orgId: string,
  personId: string,
  now = new Date(),
  only?: SupervisorScope,
) {
  // Wave 1: membership + 9 agent metadata columns (omitting multi-KB instructions/personality).
  const [membership, rawTeam] = await Promise.all([
    getMembership(db, personId, orgId),
    db
      .select({
        id: agents.id,
        handle: agents.handle,
        ...ACCESS_COLUMNS,
        groupName: agentGroups.name,
      })
      .from(agents)
      .leftJoin(agentGroups, eq(agentGroups.id, agents.groupId))
      .where(and(eq(agents.orgId, orgId), isNull(agents.archivedAt), isNull(agents.builtin)))
      .orderBy(agents.createdAt),
  ]);
  const team = rawTeam.filter((a) => !only || only.agentIds.has(a.id));
  const visible = team.filter((a) => seesAgentDetails(a, personId, membership));
  const seen = visible.slice(0, TEAM_MAX);
  const ids = seen.map((a) => a.id);
  const since = new Date(now.getTime() - LATELY_MS).toISOString();
  // Wave 2: all independent activity, tasks, approvals, proposals and questions in parallel.
  const [statuses, works, runsNow, ended, allTasks, approvals, proposals, questions] = await Promise.all([
    loadAgentStatuses(db, orgId, now, ids),
    liveWorksByAgent(db, orgId, ids),
    ids.length
      ? db
          .select({ id: agentRuns.id, agentId: agentRuns.agentId, channelId: agentRuns.channelId })
          .from(agentRuns)
          .where(
            and(
              eq(agentRuns.orgId, orgId),
              inArray(agentRuns.agentId, ids),
              inArray(agentRuns.status, ["queued", "running", "waiting_approval", "waiting_input"]),
            ),
          )
      : [],
    ids.length
      ? rowsOf<{ agent_id: string; channel_id: string; done: number | string; failed: number | string }>(
          await db.execute(sql`select r.agent_id, r.channel_id, count(*) filter (where r.status = 'done') as done,
              count(*) filter (where r.status = 'failed') as failed from agent_runs r
            where r.org_id = ${orgId}::uuid and r.created_at >= ${since}::timestamptz
              and r.agent_id = any(${`{${ids.join(",")}}`}::uuid[]) and r.status in ('done', 'failed')
            group by r.agent_id, r.channel_id`),
        )
      : [],
    listIssues(db, { type: "person", userId: personId }, orgId, { limit: 200 }),
    only ? [] : listApprovals(db, personId, orgId, { status: "pending", limit: 200 }),
    only ? 0 : proposalsWaitingFor(db, personId, orgId),
    ids.length && !only
      ? db
          .select({ runId: agentQuestions.runId })
          .from(agentQuestions)
          .where(
            and(
              eq(agentQuestions.orgId, orgId),
              inArray(agentQuestions.agentId, ids),
              eq(agentQuestions.status, "open"),
            ),
          )
      : [],
  ]);
  const reportsTask = (t: (typeof allTasks)[number]) =>
    t.assignees.some((a) => a.type === "agent" && !!only?.agentIds.has(a.id));
  let tasks = only ? allTasks.filter(reportsTask) : allTasks;
  const places = [
    ...runsNow.map((r) => r.channelId),
    ...[...works.values()].flat().map((w) => w.channelId),
    ...ended.map((r) => r.channel_id),
  ];
  // Wave 3: batched task nameability, readable channels, and public channel filter in parallel.
  const [nameableIds, initialReads, openChannels] = await Promise.all([
    only?.shared ? nameableIdsIn(db, only.channelId, tasks) : null,
    readsOrMayJoin(db, orgId, personId, places),
    only?.shared ? publicChannelIds(db, orgId, places) : null,
  ]);
  if (nameableIds) tasks = tasks.filter((t) => nameableIds.has(t.id));
  const reads =
    only?.shared && openChannels
      ? new Set([...initialReads].filter((id) => openChannels.has(id) || id === only.channelId))
      : initialReads;

  const hiddenRunIds = only?.shared
    ? []
    : [...runsNow.map((r) => ({ runId: r.id, channelId: r.channelId })), ...[...works.values()].flat()]
        .filter((r) => !reads.has(r.channelId))
        .map((r) => r.runId);
  const questionRunIds = questions.map((q) => q.runId);
  // Wave 4: channel names and combined batched readerOfRun check for both hidden runs and open questions.
  const [named, personRuns] = await Promise.all([
    reads.size
      ? db
          .select({ id: channels.id, name: channels.name, kind: channels.kind })
          .from(channels)
          .where(and(eq(channels.orgId, orgId), inArray(channels.id, [...reads])))
      : [],
    runsForPerson(db, orgId, personId, [...hiddenRunIds, ...questionRunIds]),
  ]);
  const theirs = new Set(hiddenRunIds.filter((id): id is string => Boolean(id) && personRuns.has(id as string)));
  const asked = new Set(questionRunIds.filter((id) => personRuns.has(id)));
  const shows = (place: { channelId: string; runId: string | null }) =>
    reads.has(place.channelId) || (!!place.runId && theirs.has(place.runId));
  const namedById = new Map(named.map((n) => [n.id, n]));
  const where = (id: string) => {
    const c = namedById.get(id);
    return c?.kind === "channel" ? ` in #${c.name}` : "";
  };
  const handle = new Map(seen.map((a) => [a.id, a.handle]));
  const statusOf = new Map(statuses.map((s) => [s.agentId, s]));
  const runsByAgent = new Map<string, (typeof runsNow)[number][]>();
  for (const r of runsNow) {
    let list = runsByAgent.get(r.agentId);
    if (!list) {
      list = [];
      runsByAgent.set(r.agentId, list);
    }
    list.push(r);
  }

  const working: string[] = [];
  const quiet: string[] = [];
  for (const a of seen) {
    const status = statusOf.get(a.id);
    const line = status?.status ?? null;
    const mine = works.get(a.id) ?? [];
    const here = [...(runsByAgent.get(a.id) ?? []).map((r) => ({ ...r, runId: r.id })), ...mine];
    const unseen = here.some((p) => !shows(p));
    const shown = mine.find(shows);
    const plain = line && !line.text && !line.subject && !line.second;
    if (shown) {
      const link = shown.issue ? ` ${appPageLink(orgId, `/issues/${shown.issue.number}`)}` : "";
      working.push(`- @${a.handle}: on "${clean(shown.title)}"${where(shown.channelId)}${link}`);
    } else if (unseen && !plain) working.push(`- @${a.handle}: busy with something this person can't see`);
    else if (line) working.push(`- @${a.handle}: ${clean(lineInEnglish(line) ?? "working")}`);
    else if (status?.presence === "busy") working.push(`- @${a.handle}: working`);
    else quiet.push(`@${a.handle}`);
  }

  const agentsOn = (t: (typeof tasks)[number]) => t.assignees.filter((a) => a.type === "agent");
  const owner = (t: (typeof tasks)[number]) =>
    agentsOn(t).length
      ? ` (${agentsOn(t)
          .map((a) => `@${handle.get(a.id) ?? "an agent"}`)
          .join(", ")})`
      : "";
  const task = (t: (typeof tasks)[number]) =>
    `- #${t.number} ${clean(t.title)}${owner(t)} ${appPageLink(orgId, `/issues/${t.number}`)}`;
  const open = tasks.filter((t) => t.status === "todo" || t.status === "in_progress");
  const inReview = tasks.filter((t) => t.status === "in_review");
  const moved = (t: (typeof tasks)[number]) => new Date(t.updatedAt).getTime();
  const stuck = open.filter(
    (t) => agentsOn(t).length > 0 && t.status === "in_progress" && now.getTime() - moved(t) > STUCK_MS,
  );
  const done = tasks.filter((t) => t.status === "done" && now.getTime() - moved(t) < LATELY_MS);

  const counts = (key: "done" | "failed") =>
    ended
      .filter((r) => Number(r[key]) > 0)
      .map((r) => {
        const seenHere = reads.has(r.channel_id);
        return `- @${handle.get(r.agent_id)}: ${r[key]}${seenHere ? where(r.channel_id) : " somewhere this person can't see"}`;
      });
  const waiting = approvals.filter((a) => a.canDecide);
  const needs = [
    waiting.length ? `- ${waiting.length} approvals: offer_approvals shows them` : "",
    proposals ? `- ${proposals} proposed changes on Aprovações` : "",
    asked.size ? `- ${asked.size} questions from agents, unanswered` : "",
  ].filter(Boolean);
  const hidden = team.length - visible.length;

  // Which department each listed agent is in, so the report can route work to the right one (ADR 0083).
  const departments = new Map<string, string[]>();
  for (const a of seen)
    if (a.groupName) departments.set(a.groupName, [...(departments.get(a.groupName) ?? []), `@${a.handle}`]);

  const section = (title: string, lines: string[]) => (lines.length ? `${title}\n${lines.join("\n")}` : "");
  return [
    "Tell it in one message with three short parts, in the person's language: done, in progress, needs you. Each line starts with the agent's name and links to the work. Leave out what has nothing.",
    section("Working now:", working),
    quiet.length ? `Quiet: ${quiet.join(", ")}.` : "",
    section(
      "Departments:",
      [...departments].map(([name, handles]) => `- ${name}: ${handles.join(", ")}`),
    ),
    section(`Open tasks (${open.length}):`, open.slice(0, TASKS_LISTED).map(task)),
    section(`In review, already made (${inReview.length}):`, inReview.slice(0, TASKS_LISTED).map(task)),
    section("Stuck for hours:", stuck.slice(0, TASKS_LISTED).map(task)),
    section("Tasks done today:", done.slice(0, TASKS_LISTED).map(task)),
    section("Runs finished today:", counts("done")),
    section("Runs that failed today:", counts("failed")),
    section("Waiting for this person:", needs),
    visible.length > seen.length ? `(${visible.length - seen.length} more agents not listed.)` : "",
    hidden > 0 ? `(${hidden} more agent${hidden > 1 ? "s" : ""} this person can't see.)` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The agents under `supervisorId`, all the way down its line (ADR 0148 addendum). */
export function reportsUnder(team: readonly { id: string; reportsToAgentId: string | null }[], supervisorId: string) {
  const out = new Set<string>();
  let level = [supervisorId];
  while (level.length > 0) {
    level = team
      .filter((a) => a.reportsToAgentId && level.includes(a.reportsToAgentId) && !out.has(a.id))
      .map((a) => a.id);
    for (const id of level) out.add(id);
  }
  return out;
}

/**
 * `team_status` as a personal workspace's right hand reads it (ADR 0159): its description, and its title in the audit
 * (the call's own words, as every other call's), speak of the person's agents instead of a team.
 */
const TEAM_STATUS_PERSONAL = {
  description:
    "What this person's agents are doing now: each agent's work, open and stuck tasks, what finished or failed today, what waits for them.",
  title: "Check on your agents",
};

/**
 * `team_status`: the tool of "what's going on". The right hand's, in the core group so it is there on the first turn
 * of any brain, and only in the person's own DM with it: in a channel, others read the reply. A supervisor's (an agent
 * others report to) covers its reports, as the person behind the run sees them; with nobody behind it, none.
 */
export function createTeamStatusToolSource(): ToolSource {
  const tool: ToolDefinition = {
    name: TEAM_STATUS_TOOL,
    description:
      "What the team is doing now, for this person: each agent's work, open and stuck tasks, what finished or failed today, what waits for them.",
    scope: "",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    describe: () => ({ title: "Check on the team" }),
    async execute(_input, ctx) {
      const person = (await rightHandReader(ctx)) ?? (await incidentReader(ctx));
      if (!person) return { content: "Only in your private conversation with a person.", isError: true };
      return { content: await teamStatus(ctx.db, ctx.orgId, person) };
    },
  };
  const supervisorTool: ToolDefinition = {
    ...tool,
    description:
      "What the agents who report to you are doing now, as the person you are helping sees it: each one's work, open and stuck tasks, what finished or failed today.",
    async execute(_input, ctx) {
      const person = await personBehindCall(ctx);
      if (!person)
        return {
          content: "Only when a person asked: with nobody behind this run, ask your reports with ask_agent.",
          isError: true,
        };
      const team = await loadTeam(ctx.db as Database, ctx.orgId);
      const scope = {
        agentIds: reportsUnder(team, ctx.agentId),
        channelId: ctx.channelId,
        shared: !(await readsAlone(ctx.db, ctx.channelId, person)),
      };
      return { content: await teamStatus(ctx.db, ctx.orgId, person, new Date(), scope) };
    },
  };
  const personalTool: ToolDefinition = {
    ...tool,
    description: TEAM_STATUS_PERSONAL.description,
    describe: () => ({ title: TEAM_STATUS_PERSONAL.title }),
  };
  return {
    name: "team-status",
    tools: async (ctx) => {
      // A personal workspace (ADR 0159): the person's agents, not a team. Only words: a read that fails keeps a team's.
      if (await isRightHandId(ctx.db, ctx.orgId, ctx.agentId)) {
        return [(await isPersonalWorkspace(ctx.db, ctx.orgId).catch(() => false)) ? personalTool : tool];
      }
      const team = await loadTeam(ctx.db as Database, ctx.orgId);
      return team.some((a) => a.reportsToAgentId === ctx.agentId) ? [supervisorTool] : [];
    },
  };
}
