import { and, type Executor, eq, inArray, prepareSql, rowsOf, type SQL, schema, sql } from "@dougbot/db";
import { batchRows } from "./batch-by-id";
import { caches, cachesEnabled, preparedFor } from "./cache";
import { addToGroup } from "./groups";
import { ownTyped } from "./message-origin";
import { mayHaveRows } from "./org-rows";
import { getMembership } from "./organizations";
import { type RoutineBrief, routineBriefOf } from "./routine-brief";
import { onceInListing } from "./tools/listing-memo";
import { UUID, uuidFromText } from "./uuid";

const { agentRuns, messages, routineRuns } = schema;

/**
 * Who is behind a run (ADR 0053, addendum of 2026-10-31): the one gate every "who asked?" check goes
 * through, on every brain. Whoever woke it, a run works within the agent's own permissions: this says on
 * whose behalf, and who hears about its approvals and pauses.
 *
 * - `person`: a person asked, directly or through a chain of agents (an agent's message counts for the
 *   person behind the run that wrote it), or work came back to a run of theirs (an answer, a note's
 *   reply, the end of a wait or of a background task, a decision on a folder or on a proposed agent, a
 *   follow-up), or they wrote on GitHub with their linked account, or a background work ended after taking on what
 *   they passed on to it (a `github_event` or `work_follow_up` notice's server-set `refs.personId`). Tools act on
 *   their behalf, within their permissions and the agent's scopes.
 * - `routine`: a routine's background run. Nobody is behind it: its creator set it up and stays
 *   accountable (notifications, approvals), but the run never acts as them. What it may do comes only
 *   from the agent's own permissions, like any run (ADR 0109), within a routine's bounds (`run-policy.ts`).
 * - `unattended`: no person at the root: the conversation run a routine's report woke, an agent's own
 *   message, work either started, or an integration app's message. It works as the agent itself, with the tools a
 *   person's run has (one a routine's report or work woke keeps within that routine's `brief`, and one an
 *   integration app woke within `fromApp`: see `run-policy.ts`); what needs a person's request (their channels,
 *   their reminders) is refused, and its approvals and pauses go to the agent's owner. A person writing into such
 *   a run (`steeredBy`) puts that person behind it from then on (except a run started by an integration app or by the
 *   words of an external call).
 *
 * Message metadata alone never proves a person: only authorship and server-set links (a message's run, a
 * notice's run, the run on a task's or a folder request's line) are followed, within the workspace.
 */
export type RunAuthority =
  /** `relayed`: the person's message it roots in wasn't typed in DougBot's apps (`ownTyped`): theirs to answer, not to teach. */
  | { kind: "person"; personId: string; relayed?: true; docRequestId?: string }
  | { kind: "routine"; personId: null; brief: RoutineBrief | null }
  /**
   * `brief`: the routine whose report or work woke it (reasons `routine_report` and `routine`), whose bounds it keeps.
   * `appId`: the integration app whose message it answers (reason `app`).
   * `meetingSessionId`: the external call whose words feed it (reason `meeting`); `meetingLive` when someone in the
   * call asked for something and hears the answer, absent for the minutes written after it.
   */
  | {
      kind: "unattended";
      personId: null;
      reason: UnattendedReason;
      brief?: RoutineBrief | null;
      appId?: string;
      meetingSessionId?: string;
      meetingLive?: true;
    };

/**
 * Why nobody is behind an unattended run: a routine's report woke it (`routine_report`), its chain roots in a
 * routine's background run (`routine`: the end of a task one started), an agent's own work (`agent`), or an
 * integration app's message (`app`, ADR 0251): outside text, like what a routine reads, so it keeps the same bounds.
 * `meeting`: what was said in an external call (docs/adr/doug-0238-meeting-live-assistant.md), by people nobody here
 * vouches for: a request made aloud, or the minutes of its transcript.
 */
export type UnattendedReason = "routine_report" | "routine" | "agent" | "app" | "meeting";

/** What a message's chain roots in. */
export type MessageRoot =
  /** `relayed`: that person's message wasn't typed in DougBot's apps (`ownTyped`, ADR 0250). */
  | { kind: "person"; personId: string; relayed?: true; docRequestId?: string }
  /** `briefMessageId`: the routine's brief the chain started from, when known. */
  | { kind: "routine"; briefMessageId: string | null }
  /** `backgroundRunId`: the routine's run that handed it off (the notice's `refs.runId`). */
  | { kind: "routine_report"; backgroundRunId: string | null }
  /** An integration app's message (ADR 0251): nobody is behind it, whoever writes into the run later. */
  | { kind: "app"; appId: string }
  /** What was said in an external call: nobody is behind it either, the person who sent the bot included. */
  | { kind: "meeting"; sessionId: string; live?: true }
  | { kind: "agent" };

export { UUID, uuidFromText } from "./uuid";

/**
 * How many links (message → its run → that run's trigger) a chain may have before it counts as nobody's: far past
 * what agents do on their own in a stretch (ADR 0089), so a long collaboration stays the person's.
 */
export const MAX_AUTHORITY_CHAIN = 1000;

type MessageLink = {
  authorType: string;
  authorUserId: string | null;
  agentRunId: string | null;
  meta: Record<string, unknown>;
  origin: schema.MessageOrigin;
};

const noticeOf = (meta: Record<string, unknown>) =>
  meta.notice as { kind?: unknown; refs?: Record<string, unknown> } | undefined;

/**
 * The run a line brings work back to, as the server wrote it: a notice's `refs.runId` (an answer, a note's
 * reply, a wait's result, a follow-up, a decision on a proposed agent), or the run that started the task
 * (`machineTask`) or asked for the folder (`machineAccess`) the line ends. Null when it names none.
 */
function returnsTo(meta: Record<string, unknown>): string | null {
  for (const link of [noticeOf(meta)?.refs, meta.machineTask, meta.machineAccess, meta.usageWait]) {
    const runId = (link as { runId?: unknown } | undefined)?.runId;
    if (typeof runId === "string" && UUID.test(runId)) return runId;
  }
  return null;
}

/**
 * What a message's chain roots in: a person (its author, or the person behind the run that wrote it or
 * that the work comes back to), a routine (its brief, or a run that is a routine's background work), a
 * routine's report, or nothing (an agent's own message with no run, a broken or too long chain).
 *
 * Each message's root is remembered (`caches.messageRoots`): a message's links never change, so the walk
 * stops at the first link it already knows, and a long chain costs what its newest link does.
 */
export async function messageRoot(db: Executor, orgId: string, messageId: string): Promise<MessageRoot> {
  return (await knownMessageRoot(db, orgId, messageId)) ?? { kind: "agent" };
}

/** A broken chain gives no evidence that a private exchange belonged to an unattended run. */
export async function knownMessageRoot(db: Executor, orgId: string, messageId: string): Promise<MessageRoot | null> {
  if (!UUID.test(messageId)) return null;
  const org = orgId.toLowerCase();
  const id = messageId.toLowerCase();
  if (!cachesEnabled(db)) return walkRoot(db, org, id, false);
  const key = `${org}:${id}`;
  const known = cachedRoot(key);
  if (known) return known.root;
  const pending = walking(db);
  let walk = pending.get(key);
  if (!walk) {
    walk = walkRoot(db, org, id, true).finally(() => pending.delete(key));
    pending.set(key, walk);
  }
  return walk;
}

/** Immutable header fields of an `agent_runs` row, cached for authority walks (`caches.runHeaders`). */
export interface RunHeader {
  id: string;
  orgId: string;
  agentId: string;
  channelId: string;
  threadRootId: string;
  triggerMessageId: string;
  background: boolean;
}

/** Seeds the immutable header cache when a caller already loaded the run row. */
export function rememberRunHeader(run: RunHeader) {
  if (!cachesEnabled()) return;
  caches.runHeaders.set(`${run.orgId}:${run.id}`, {
    id: run.id,
    orgId: run.orgId,
    agentId: run.agentId,
    channelId: run.channelId,
    threadRootId: run.threadRootId,
    triggerMessageId: run.triggerMessageId,
    background: run.background,
  });
}

/** Reads immutable `agent_runs` header fields through the per-process cache (`orgId:runId`). */
export function getRunHeaderCached(db: Executor, orgId: string, runId: string): Promise<RunHeader | null> {
  if (!cachesEnabled(db)) return loadRunHeader(db, orgId, runId);
  return caches.runHeaders.getOrLoad(
    `${orgId}:${runId}`,
    () => loadRunHeader(db, orgId, runId),
    (v) => v !== null,
  ) as Promise<RunHeader | null>;
}

function lookup<T extends { id: string }>(name: string, query: (seeds: SQL) => SQL) {
  // Keep the seed array behind a scalar subquery so the planner can reuse the same
  // plan for a single lookup and batches of different lengths.
  const statement = preparedFor((db) =>
    prepareSql(db, name, query(sql`unnest((select ${sql.placeholder("ids")}::uuid[]))`)),
  );
  const load = async (db: Executor, orgId: string, ids: string[]) =>
    rowsOf<T>(await statement(db).execute({ orgId, ids: `{${ids.join(",")}}` }));
  return Object.assign(batchRows(load), { load });
}

const runHeaders = lookup<RunHeader>(
  "authority_header",
  (seeds) => sql`
  select seed.id, org_id as "orgId", agent_id as "agentId", channel_id as "channelId",
    thread_root_id as "threadRootId", trigger_message_id as "triggerMessageId", background
  from ${seeds} seed(id) cross join lateral (
    select * from ${agentRuns} where org_id=${sql.placeholder("orgId")} and id=seed.id limit 1
  ) found`,
);

const messageLinks = lookup<MessageLink & { id: string }>(
  "authority_message",
  (seeds) => sql`
  select seed.id, author_type as "authorType", author_user_id as "authorUserId", agent_run_id as "agentRunId", meta, origin
  from ${seeds} seed(id) cross join lateral (
    select * from ${messages} where org_id=${sql.placeholder("orgId")} and id=seed.id limit 2
  ) found`,
);

export function loadRunHeader(db: Executor, orgId: string, runId: string): Promise<RunHeader | null> {
  return UUID.test(runId) ? runHeaders(db, orgId, runId.toLowerCase()) : Promise.resolve(null);
}

const walking = preparedFor(() => new Map<string, Promise<MessageRoot | null>>());
type CachedRoot = { root: MessageRoot; distance: number };
const cachedRoot = (key: string) => caches.messageRoots.get(key) as CachedRoot | undefined;
const personNotices = ["github_event", "work_follow_up", "review_decision", "portal_watch"];

/** A null result here means to follow the server's return link, if any. */
function directRoot(id: string, m: Omit<MessageLink, "agentRunId">): MessageRoot | null {
  if (m.authorType === "app") {
    const appId = (m.meta.app as { id?: unknown } | undefined)?.id;
    return typeof appId === "string" ? { kind: "app", appId } : { kind: "agent" };
  }
  if (m.authorType === "person") {
    // A routine's brief is written by its creator, but nobody is behind the work it starts.
    if (routineBriefOf(m.meta) || m.meta.background === true) return { kind: "routine", briefMessageId: id };
    if (!m.authorUserId) return { kind: "agent" };
    return ownTyped(m)
      ? { kind: "person", personId: m.authorUserId, ...(m.meta.googleDoc ? { docRequestId: id } : {}) }
      : { kind: "person", personId: m.authorUserId, relayed: true };
  }
  const notice = noticeOf(m.meta);
  if (notice?.kind === "routine_handoff") {
    const runId = notice.refs?.runId;
    return { kind: "routine_report", backgroundRunId: typeof runId === "string" ? runId : null };
  }
  if (notice?.kind === "team_incident" && m.meta.incidentRetry !== true) {
    return { kind: "agent" };
  }
  // Words of an external call (doug-0238): asked aloud, or the transcript the minutes are made of. Never the person
  // who sent the bot, whose request the transcript isn't.
  const meetingSessionId = notice?.refs?.meetingSessionId;
  if (
    notice?.kind === "meeting_request" ||
    (notice?.kind === "wait_result" && typeof meetingSessionId === "string" && meetingSessionId)
  ) {
    const sessionId = typeof meetingSessionId === "string" ? meetingSessionId : "";
    return notice.kind === "meeting_request"
      ? { kind: "meeting", sessionId, live: true }
      : { kind: "meeting", sessionId };
  }
  // What happened on GitHub (`git/github-events.ts`): the member whose linked account wrote it, or who asked the
  // agent to answer it; nobody for anyone else. What a person passed on to a work that ended (`followUpWork`): that
  // person, not who asked for the work. A review's decision (`reachReviewAuthor`): the person who decided. What the
  // server found watching Gestão de projetos (`portal_watch`): the person it watches for, who typed none of it.
  if (typeof notice?.kind === "string" && personNotices.includes(notice.kind)) {
    const personId = notice.refs?.personId;
    if (typeof personId !== "string" || !personId) return { kind: "agent" };
    return notice.refs?.relayed === "1" ? { kind: "person", personId, relayed: true } : { kind: "person", personId };
  }
  return null;
}

/** Keep direct and one-link lookups cheap. Beyond that prefix, read the remaining links together. */
async function walkRoot(db: Executor, orgId: string, messageId: string, cache: boolean): Promise<MessageRoot | null> {
  const walked = [messageId];
  function finish(root: MessageRoot, distance = walked.length - 1) {
    if (distance > MAX_AUTHORITY_CHAIN) return null;
    if (cache) {
      for (const id of walked)
        caches.messageRoots.set(`${orgId}:${id}`, { root, distance: distance-- } satisfies CachedRoot);
    }
    return root;
  }
  let id = messageId;
  for (;;) {
    const cachedMsg = cache ? (caches.recentMessages.get(`${orgId}:${id}`) as MessageLink | undefined) : undefined;
    const m = cachedMsg ?? (await messageLinks(db, orgId, id));
    if (!m) return null;
    const root = directRoot(id, m);
    if (root) return finish(root);
    const runId = returnsTo(m.meta) ?? m.agentRunId ?? (await routinePostRun(db, { orgId, ...m }));
    if (!runId) return finish({ kind: "agent" });
    if (walked.length === 2) {
      const path = await rootPaths(db, orgId, runId.toLowerCase());
      if (!path) return null;
      walked.push(...path.messages);
      return finish(pathRoot(path.end));
    }
    const run = await getRunHeaderCached(db, orgId, runId);
    if (!run) return null;
    if (run.background) return finish({ kind: "routine", briefMessageId: run.triggerMessageId });
    const known = cache && cachedRoot(`${orgId}:${run.triggerMessageId}`);
    if (known) return finish(known.root, walked.length + known.distance);
    if (run.triggerMessageId === id) return null;
    id = run.triggerMessageId;
    walked.push(id);
  }
}

function postedByRoutine(message: Pick<MessageLink, "agentRunId" | "meta">) {
  const routine = message.meta.routine as { runId?: unknown } | undefined;
  if (message.agentRunId || message.meta.reminder || typeof routine?.runId !== "string" || !UUID.test(routine.runId))
    return null;
  return routine.runId.toLowerCase();
}

const routineParents = lookup<{ id: string; agentRunId: string | null }>(
  "authority_routine_parents",
  (seeds) => sql`select id, agent_run_id as "agentRunId" from ${routineRuns}
    where org_id=${sql.placeholder("orgId")} and id in (select ${seeds})`,
);

/** The routine's background run behind a routine's own message (`hand_off`, `meta.routine`, posted with no run). */
export async function routinePostRun(
  db: Executor,
  message: { orgId: string; agentRunId: string | null; meta: Record<string, unknown> },
) {
  const id = postedByRoutine(message);
  return id ? ((await routineParents(db, message.orgId, id))?.agentRunId ?? null) : null;
}

// Take one snapshot of every delegation. The seed contains only the requested id.
// Each step emits one run and its next id, stopping at a person or a background run.
// A message id can occur twice under the partitioned primary key. Reject an
// ambiguous link instead of choosing one author or branching into both paths.
function chainQuery<T extends { id: string }>(name: string, root: boolean) {
  // A delegation records all agents. Attribution stops earlier at an app or a server notice.
  const follow = root
    ? sql`and m.author_type <> 'app' and not (m.meta ? 'notice' and coalesce(
    m.meta #>> '{notice,kind}' in ('routine_handoff','meeting_request',${sql.join(
      personNotices.map((k) => sql`${k}`),
      sql`,`,
    )})
    or (m.meta #>> '{notice,kind}'='team_incident' and m.meta->'incidentRetry' is distinct from 'true'::jsonb)
    or (m.meta #>> '{notice,kind}'='wait_result' and jsonb_typeof(m.meta #> '{notice,refs,meetingSessionId}')='string'
        and m.meta #>> '{notice,refs,meetingSessionId}' <> ''), false))`
    : sql``;
  return lookup<T>(
    name,
    (seeds) => sql`
  with recursive path(seed,depth,checkpoint,parent,${root ? sql`trigger,background,kind,person,origin,meta` : sql`id,agent,author,root`}) as (
    select id, 0, null::uuid, id, ${root ? sql`null::uuid,null::bool,null::text,null::text,null::text,null::jsonb` : sql`null::uuid,null::uuid,null::uuid,null::uuid`}
    from ${seeds} seed(id)
    union all
    select p.seed, p.depth+1,
      -- Keep the run at depths 1, 2, 4, 8, ... to stop short cycles without copying the path each step.
      case when (p.depth & (p.depth+1))=0 then r.id else p.checkpoint end,
      case when not r.background and m.author_type <> 'person' ${follow} then coalesce(
        ${uuidFromText(sql`(m.meta #>> '{notice,refs,runId}')`)},
        ${uuidFromText(sql`(m.meta #>> '{machineTask,runId}')`)},
        ${uuidFromText(sql`(m.meta #>> '{machineAccess,runId}')`)},
        ${uuidFromText(sql`(m.meta #>> '{usageWait,runId}')`)},
        m.agent_run_id,
        case when m.meta ? 'routine' and coalesce(m.meta->'reminder','null') in ('null','false','0','""')
          then (select agent_run_id from ${routineRuns} where org_id=r.org_id
            and id=${uuidFromText(sql`(m.meta #>> '{routine,runId}')`)}) end
      ) end,
      ${
        root
          ? sql`r.trigger_message_id,r.background,m.author_type::text,m.author_user_id,m.origin,m.meta`
          : sql`r.id,r.agent_id,m.author_agent_id,case when m.author_type='person' then r.trigger_message_id end`
      }
    from path p
    join lateral (
      select id, org_id, agent_id, trigger_message_id, background from ${agentRuns}
      where org_id=${sql.placeholder("orgId")} and id=p.parent limit 1
    ) r on r.id is distinct from p.checkpoint
    left join lateral (
      select *, count(*) over () as matches from (
        select author_type, author_agent_id, author_user_id, origin, meta, agent_run_id from ${messages}
        where org_id=r.org_id and id=r.trigger_message_id and not r.background limit 2
      ) candidates limit 1
    ) m on true
    where p.depth<=${MAX_AUTHORITY_CHAIN} and (r.background or m.matches=1)
  )
  select seed as id, ${
    root
      ? sql`
    coalesce(json_agg(trigger order by depth) filter (where not background), '[]') as messages,
    (json_agg(json_build_object('id',trigger,'background',background,'authorType',kind,
      'authorUserId',person,'origin',origin,'meta',meta)) filter (where parent is null))->0 as "end"`
      : sql`json_agg(id order by depth) as runs, json_agg(array[agent,author] order by depth) as agents,
    max(root::text) as root`
  }
    from path where depth>0 group by seed having count(*) filter (where parent is null) = 1`,
  );
}

type Chain = { id: string; runs: string[]; agents: [string, string | null][]; root: string | null };
const chains = chainQuery<Chain>("authority_chain", false);
type RootPath = {
  id: string;
  messages: string[];
  end: Omit<MessageLink, "agentRunId"> & { id: string; background: boolean };
};
function pathRoot(end: RootPath["end"]): MessageRoot {
  return end.background ? { kind: "routine", briefMessageId: end.id } : (directRoot(end.id, end) ?? { kind: "agent" });
}
const rootPaths = chainQuery<RootPath>("authority_root", true);

/**
 * The agents a run's chain passed through, from `runId` back to its root (the run's agent, then each agent whose
 * message or run woke the one after it), the runs themselves, and the person's message it started from, if one did. The
 * right hand never decides a card its own run is part of (ADR 0139 §2). Null when the chain is broken or too long.
 */
export async function runChain(
  db: Executor,
  orgId: string,
  runId: string,
): Promise<{ agentIds: string[]; runIds: string[]; rootMessageId: string | null } | null> {
  if (!UUID.test(runId)) return null;
  const chain = await chains(db, orgId.toLowerCase(), runId.toLowerCase());
  // Only a complete chain reaches a null parent before the depth bound.
  if (!chain) return null;
  const seen = new Set<string>();
  for (const [agent, author] of chain.agents) {
    seen.add(agent);
    if (author) seen.add(author);
  }
  return { agentIds: [...seen], runIds: [...chain.runs], rootMessageId: chain.root };
}

/**
 * Whether someone else wrote into a run of the chain while it worked (`meta.steeredRunIds`): a person other than
 * `forUserId`, or an agent whose message isn't theirs. Their words reached the run outside the request it roots in.
 */
export async function steeredByOthers(db: Executor, orgId: string, forUserId: string, runIds: string[]) {
  return steeringFrom(db, orgId, forUserId, runIds);
}

export async function steeredInChannels(
  db: Executor,
  orgId: string,
  forUserId: string,
  runIds: string[],
  channels: string[],
  since: Date,
) {
  return steeringFrom(db, orgId, forUserId, runIds, { channels, since });
}

async function steeringFrom(
  db: Executor,
  orgId: string,
  forUserId: string,
  runIds: string[],
  scope?: { channels: string[]; since: Date },
) {
  if (!runIds.length || !(await mayHaveRows(db, orgId, "steeredMessages"))) return false;
  const ids = `{${runIds.join(",").toLowerCase()}}`;
  // A moved run keeps messages from the channel where it was asked. Match
  // the millisecond precision of the dates exposed by both drivers.
  const runs = scope
    ? sql``
    : sql`with runs as (
    select channel_id, trigger_message_id, created_at from ${agentRuns}
    where org_id=${orgId} and id=any(${ids}::uuid[])
  )`;
  const within = scope
    ? sql`created_at>=${scope.since.toISOString()}::timestamptz and ${inArray(messages.channelId, scope.channels)}`
    : sql`created_at >= (select date_trunc('milliseconds',min(created_at)) from runs)
      and channel_id in (select channel_id from runs union all
        select t.channel_id from ${messages} t join runs r on r.trigger_message_id=t.id where t.org_id=${orgId})`;
  const written = rowsOf<Pick<MessageLink, "authorType" | "authorUserId"> & { id: string }>(
    await db.execute(sql`${runs} select id, author_type as "authorType", author_user_id as "authorUserId"
      from ${messages} where org_id=${orgId} and ${within}
      and meta -> 'steeredRunIds' ?| ${ids}::text[]`),
  );
  for (const m of written) {
    if (m.authorType === "person") {
      if (m.authorUserId !== forUserId) return true;
      continue;
    }
    const root = await messageRoot(db, orgId, m.id);
    if (root.kind !== "person" || root.personId !== forUserId) return true;
  }
  return false;
}

/** The person behind a message (see `messageRoot`), or null. */
export async function personOfMessage(db: Executor, orgId: string, messageId: string): Promise<string | null> {
  const root = await messageRoot(db, orgId, messageId);
  return root.kind === "person" ? root.personId : null;
}

/**
 * The person an agent's run works for, while they still belong to the workspace (a run stays its message's author's for
 * good): an agent working for someone reaches what they reach (ADR 0151).
 */
export async function runPerson(db: Executor, orgId: string, runId: string | undefined) {
  const person = runId ? (await runAuthorityById(db, orgId, runId)).personId : null;
  return person && (await getMembership(db, person, orgId)) ? person : null;
}

/** The run fields the gate reads. */
export type AuthorityRun = {
  id: string;
  orgId: string;
  triggerMessageId: string;
  background: boolean;
  transcript?: Record<string, unknown> | null;
};

/**
 * Only these keys of a run's transcript, in its place in a select: a transcript holds the whole conversation (tens of
 * KB), and the lookups that read a key or two would otherwise ship and parse all of it.
 */
export function transcriptKeys(...keys: string[]) {
  const direct = sql<Record<string, unknown> | null>`jsonb_build_object(${sql.join(
    keys.map((k) => sql`${k}::text, ${agentRuns.transcript}->${k}::text`),
    sql`, `,
  )})`;
  // Each -> can fetch and decompress the same TOAST value again. For a large
  // transcript project several jsonb fields in one pass. Inline values are
  // faster with ->. PostgreSQL identifiers must be distinct and fit in 63 bytes.
  if (
    keys.length < 2 ||
    keys.some((k) => !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(k)) ||
    new Set(keys).size !== keys.length
  )
    return direct;
  const fields = sql.join(
    keys.map((k) => sql`${sql.identifier(k)} jsonb`),
    sql`, `,
  );
  return sql<Record<string, unknown> | null>`case when pg_column_size(${agentRuns.transcript}) >= 2000
    then (select to_jsonb(picked_fields) from jsonb_to_record(${agentRuns.transcript}) as picked_fields(${fields}))
    else ${direct} end`;
}

/** The person who wrote into an unattended run while it worked (`Transcript.steeredBy`), if any. */
export const steeredByOf = (transcript: Record<string, unknown> | null | undefined) =>
  typeof transcript?.steeredBy === "string" ? transcript.steeredBy : null;

/**
 * The person behind a run they wrote into (`steeredBy`), `relayed` when what they wrote wasn't typed in DougBot's apps
 * (`Transcript.steeredRelayed`, ADR 0250): a token's or a bridge's words steered in teach and grant nothing either.
 * When `transcript` wasn't loaded in full (`!Array.isArray(transcript?.messages)`), read `steeredRelayed` alone.
 */
async function steeredAuthority(
  db: Executor,
  run: Pick<AuthorityRun, "id" | "orgId">,
  personId: string,
  transcript: Record<string, unknown> | null | undefined,
): Promise<RunAuthority> {
  let relayed = transcript?.steeredRelayed === true;
  if (!relayed && !Array.isArray(transcript?.messages)) {
    const [row] = await db
      .select({ relayed: sql<boolean | null>`(${agentRuns.transcript}->>'steeredRelayed')::boolean` })
      .from(agentRuns)
      .where(and(eq(agentRuns.orgId, run.orgId), eq(agentRuns.id, run.id)));
    relayed = row?.relayed === true;
  }
  return relayed ? { kind: "person", personId, relayed: true } : { kind: "person", personId };
}

/** Who is behind a run (see `RunAuthority`). */
export async function runAuthority(db: Executor, run: AuthorityRun): Promise<RunAuthority> {
  if (run.background) {
    const trigger = UUID.test(run.triggerMessageId)
      ? await messageLinks(db, run.orgId, run.triggerMessageId.toLowerCase())
      : null;
    return { kind: "routine", personId: null, brief: routineBriefOf(trigger?.meta) };
  }
  return authorityFromRoot(db, run, await messageRoot(db, run.orgId, run.triggerMessageId));
}

// The outside mark needs the source, without fetching a routine brief or a person's relay flag.
function sourceOf(run: AuthorityRun, root: MessageRoot): RunAuthority {
  if (root.kind === "person") return root;
  // A person writing into it never puts them behind what an app's outside text started (`steeredBy`).
  if (root.kind === "app") return { kind: "unattended", personId: null, reason: "app", appId: root.appId };
  // Nor behind what an external call's words started.
  if (root.kind === "meeting") {
    return {
      kind: "unattended",
      personId: null,
      reason: "meeting",
      meetingSessionId: root.sessionId,
      ...(root.live ? { meetingLive: true as const } : {}),
    };
  }
  const personId = steeredByOf(run.transcript);
  return personId ? { kind: "person", personId } : { kind: "unattended", personId: null, reason: root.kind };
}

async function authorityFromRoot(db: Executor, run: AuthorityRun, root: MessageRoot): Promise<RunAuthority> {
  const source = sourceOf(run, root);
  if (source.kind === "person" && root.kind !== "person")
    return steeredAuthority(db, run, source.personId, run.transcript);
  if (source.kind === "unattended" && (root.kind === "routine" || root.kind === "routine_report"))
    return { ...source, brief: await feedingBrief(db, run.orgId, root) };
  return source;
}

/** Handoffs under one transaction share parent walks, never the final steering decision. */
export async function runsFedByRoutine(db: Executor, orgId: string, runs: (AuthorityRun & { trigger: MessageLink })[]) {
  const found = new Set<string>();
  const children = new Map<string, AuthorityRun[]>();
  const posts = new Map<string, AuthorityRun[]>();
  const check = (run: AuthorityRun, root: MessageRoot) => {
    if (fedByRoutine(sourceOf(run, root))) found.add(run.id);
  };
  for (const run of runs) {
    const m = run.trigger;
    const root = directRoot(run.triggerMessageId, m);
    if (run.background) found.add(run.id);
    else if (root) check(run, root);
    else {
      const parent = returnsTo(m.meta) ?? m.agentRunId;
      if (parent) addToGroup(children, parent.toLowerCase(), run);
      else {
        const post = postedByRoutine(m);
        if (post) addToGroup(posts, post, run);
      }
    }
  }
  if (posts.size)
    for (const { id, agentRunId } of await routineParents.load(db, orgId, [...posts.keys()]))
      if (agentRunId) for (const run of posts.get(id) ?? []) addToGroup(children, agentRunId, run);
  if (children.size)
    for (const path of await rootPaths.load(db, orgId, [...children.keys()])) {
      if (path.messages.length > MAX_AUTHORITY_CHAIN) continue;
      const root = pathRoot(path.end);
      for (const child of children.get(path.id) ?? []) check(child, root);
    }
  return found;
}

const reportTriggers = batchRows((db, orgId, ids) =>
  db
    .select({ id: agentRuns.id, meta: messages.meta })
    .from(agentRuns)
    .innerJoin(messages, and(eq(messages.orgId, agentRuns.orgId), eq(messages.id, agentRuns.triggerMessageId)))
    .where(and(eq(agentRuns.orgId, orgId), inArray(agentRuns.id, ids), eq(agentRuns.background, true))),
);

/** The brief of the routine a chain roots in (its own, or the one whose run handed off the report); null when gone. */
export async function feedingBrief(
  db: Executor,
  orgId: string,
  root: Extract<MessageRoot, { kind: "routine" | "routine_report" }>,
): Promise<RoutineBrief | null> {
  const id = root.kind === "routine" ? root.briefMessageId : root.backgroundRunId;
  if (!id || !UUID.test(id)) return null;
  const read = root.kind === "routine" ? messageLinks : reportTriggers;
  return routineBriefOf((await read(db, orgId, id.toLowerCase()))?.meta);
}

/**
 * Whether what a routine read feeds this run: a routine's own run, or a run nobody is behind that its report or its
 * work woke. Such text may come from outside (inbound mail, a webhook, the web) through the routine, so the run
 * never sends a credential, its writes to connected apps and its mail sends always ask a person (ADR 0038, 0053 §3),
 * except the routine's own actions on its own run and on the runs its report or a teammate's answer woke (`onOwnJob`).
 * A run an integration app's message woke (reason `app`, ADR 0251) is fed the same way: by someone outside. So is one
 * an external call's words woke (reason `meeting`).
 */
export const fedByRoutine = (authority: RunAuthority | null): boolean =>
  authority?.kind === "routine" || (authority?.kind === "unattended" && authority.reason !== "agent");

/**
 * A run an integration app's message started (ADR 0251): someone outside wrote what feeds it and reads its reply, so
 * it also keeps the workspace's own data out of reach unless a person approves (ADR 0252).
 */
export const fromApp = (authority: RunAuthority | null): authority is Extract<RunAuthority, { kind: "unattended" }> =>
  authority?.kind === "unattended" && authority.reason === "app";

/**
 * A run fed by what was said in an external call (docs/adr/doug-0238-meeting-live-assistant.md): whoever spoke there
 * is nobody here, so its tools are an allowlist (`meetingPolicy` in `run-policy.ts`).
 */
export const fromMeeting = (
  authority: RunAuthority | null,
): authority is Extract<RunAuthority, { kind: "unattended" }> & { reason: "meeting" } =>
  authority?.kind === "unattended" && authority.reason === "meeting";

/** Someone outside the workspace wrote or said what feeds the run, and reads or hears what it answers. */
export const fromOutside = (
  authority: RunAuthority | null,
): authority is Extract<RunAuthority, { kind: "unattended" }> => fromApp(authority) || fromMeeting(authority);

// Read both fields from the same transcript snapshot. Keep the JSON type check on steeredBy.
const steering = batchRows((db, orgId, ids) =>
  db
    .select({
      id: agentRuns.id,
      transcript: transcriptKeys("steeredBy", "steeredRelayed"),
    })
    .from(agentRuns)
    .where(and(eq(agentRuns.orgId, orgId), inArray(agentRuns.id, ids))),
);

/** Who is behind a run, by its id (the tool context's `runId`); unattended when the run is gone. */
export function runAuthorityById(db: Executor, orgId: string, runId: string): Promise<RunAuthority> {
  return onceInListing(`authority:${orgId}:${runId}`, () => readRunAuthorityById(db, orgId, runId));
}

async function readRunAuthorityById(db: Executor, orgId: string, runId: string): Promise<RunAuthority> {
  if (!UUID.test(runId)) return { kind: "unattended", personId: null, reason: "agent" };
  const run = await getRunHeaderCached(db, orgId, runId);
  if (!run) return { kind: "unattended", personId: null, reason: "agent" };
  return runAuthorityForHeader(db, run);
}

export async function runAuthorityForHeader(db: Executor, run: RunHeader): Promise<RunAuthority> {
  return withSteering(db, run, await runAuthority(db, run));
}

/** Explicit DM reads require an existing run, even for an unattended caller. */
export async function knownRunAuthority(db: Executor, run: RunHeader | null): Promise<RunAuthority | null> {
  if (!run) return null;
  if (run.background) return runAuthority(db, run);
  const root = await knownMessageRoot(db, run.orgId, run.triggerMessageId);
  return root ? withSteering(db, run, await authorityFromRoot(db, run, root)) : null;
}

async function withSteering(db: Executor, run: RunHeader, authority: RunAuthority): Promise<RunAuthority> {
  if (authority.kind !== "unattended" || fromOutside(authority)) return authority;
  // Any key read detoasts the whole transcript (a large jsonb): `steeredBy` only for a run no person is behind yet.
  const transcript = (await steering(db, run.orgId, run.id))?.transcript;
  const personId = steeredByOf(transcript);
  if (!personId) return authority;
  const relayed = transcript?.steeredRelayed;
  // Keep the database's legacy coercion local to the malformed row.
  if (relayed != null && typeof relayed !== "boolean") return steeredAuthority(db, run, personId, transcript);
  return relayed ? { kind: "person", personId, relayed: true } : { kind: "person", personId };
}

/**
 * Who answers for a run's requests (approvals, questions, failures): the person behind it, else the
 * routine's creator. Null for an unattended run: the caller falls back to the agent's owner.
 */
export const accountablePerson = (authority: RunAuthority): string | null =>
  authority.kind === "person"
    ? authority.personId
    : authority.kind === "routine"
      ? (authority.brief?.creatorUserId ?? null)
      : null;
