import { and, type Executor, eq, gte, inArray, lte, schema, sql } from "@dougbot/db";
import { batchById } from "./batch-by-id";
import { caches, cachesEnabled, hasOrgResource, memoizedRunRead } from "./cache";
import { ownTyped } from "./message-origin";
import { getMembership } from "./organizations";
import { type RoutineBrief, routineBriefOf } from "./routine-brief";
import { onceInListing } from "./tools/listing-memo";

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

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  if (!cachesEnabled()) return (await walkAndRemember(db, orgId, messageId)) ?? { kind: "agent" };
  // A run's parallel reads ask for the same root at once: one walk answers them all.
  const key = `${orgId}:${messageId}`;
  let walk = walking.get(key);
  if (!walk) {
    walk = walkAndRemember(db, orgId, messageId).finally(() => walking.delete(key));
    walking.set(key, walk);
  }
  return (await walk) ?? { kind: "agent" };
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
  if (!cachesEnabled() || "rollback" in db) return loadRunHeader(db, orgId, runId);
  return caches.runHeaders.getOrLoad(
    `${orgId}:${runId}`,
    () => loadRunHeader(db, orgId, runId),
    (v) => v !== null,
  ) as Promise<RunHeader | null>;
}

// A page in an agents' DM walks many chains in parallel. Fetch their missing links together
// at each depth. Only the reads share a statement: every walk still checks every notice,
// background run, return address and depth limit. batchById isolates transactions and orgs.
const runHeaders = batchById(async (db, orgId, _key, ids: string[]) => {
  const rows = await db
    .select({
      id: agentRuns.id,
      orgId: agentRuns.orgId,
      agentId: agentRuns.agentId,
      channelId: agentRuns.channelId,
      threadRootId: agentRuns.threadRootId,
      triggerMessageId: agentRuns.triggerMessageId,
      background: agentRuns.background,
    })
    .from(agentRuns)
    .where(and(eq(agentRuns.orgId, orgId), inArray(agentRuns.id, [...new Set(ids)])));
  return new Map(rows.map((row) => [row.id, row]));
});

async function loadRunHeader(db: Executor, orgId: string, runId: string): Promise<RunHeader | null> {
  const rows = await runHeaders(db, orgId, "runs", runId);
  return rows.get(runId.toLowerCase()) ?? null;
}

const messageLinks = batchById(async (db, orgId, _key, ids: string[]) => {
  const rows = await db
    .select({
      id: messages.id,
      authorType: messages.authorType,
      authorUserId: messages.authorUserId,
      agentRunId: messages.agentRunId,
      meta: messages.meta,
      origin: messages.origin,
    })
    .from(messages)
    .where(and(eq(messages.orgId, orgId), inArray(messages.id, [...new Set(ids)])));
  return new Map(rows.map((row) => [row.id, row]));
});

const walking = new Map<string, Promise<MessageRoot | null>>();

async function walkAndRemember(db: Executor, orgId: string, messageId: string): Promise<MessageRoot | null> {
  const walked: string[] = [];
  const found = await walkRoot(db, orgId, messageId, walked);
  if (found)
    for (const id of walked) await caches.messageRoots.getOrLoad(`${orgId}:${id}`, () => Promise.resolve(found));
  return found;
}

/** The walk, collecting the ids it passed in `walked`; null when the chain is broken or too long (never remembered). */
async function walkRoot(db: Executor, orgId: string, messageId: string, walked: string[]): Promise<MessageRoot | null> {
  let id = messageId;
  for (let depth = 0; depth <= MAX_AUTHORITY_CHAIN; depth++) {
    const known = caches.messageRoots.get(`${orgId}:${id}`) as MessageRoot | undefined;
    if (known) return known;
    walked.push(id);
    const cachedMsg =
      cachesEnabled() && !("rollback" in db)
        ? (caches.recentMessages.get(`${orgId}:${id}`) as MessageLink | undefined)
        : undefined;
    const m: MessageLink | undefined =
      cachedMsg ?? (await messageLinks(db, orgId, "messages", id)).get(id.toLowerCase());
    if (!m) return null;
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
    if (
      notice?.kind === "github_event" ||
      notice?.kind === "work_follow_up" ||
      notice?.kind === "review_decision" ||
      notice?.kind === "portal_watch"
    ) {
      const personId = notice.refs?.personId;
      if (typeof personId !== "string" || !personId) return { kind: "agent" };
      return notice.refs?.relayed === "1" ? { kind: "person", personId, relayed: true } : { kind: "person", personId };
    }
    // Work that comes back to the agent continues the run it came back to, for whoever is behind that run; a
    // routine's own message roots in the routine's run that posted it.
    const runId = returnsTo(m.meta) ?? m.agentRunId ?? (await routinePostRun(db, { orgId, ...m }));
    if (!runId) return { kind: "agent" };
    const run = await getRunHeaderCached(db, orgId, runId);
    if (!run) return null;
    if (run.background) return { kind: "routine", briefMessageId: run.triggerMessageId };
    id = run.triggerMessageId;
  }
  return null;
}

/** The routine's background run behind a routine's own message (`hand_off`, `meta.routine`, posted with no run). */
export async function routinePostRun(
  db: Executor,
  message: { orgId: string; agentRunId: string | null; meta: Record<string, unknown> },
) {
  const routine = message.meta.routine as { runId?: unknown } | undefined;
  if (message.agentRunId || message.meta.reminder || typeof routine?.runId !== "string" || !UUID.test(routine.runId))
    return null;
  const [row] = await db
    .select({ agentRunId: routineRuns.agentRunId })
    .from(routineRuns)
    .where(and(eq(routineRuns.orgId, message.orgId), eq(routineRuns.id, routine.runId)));
  return row?.agentRunId ?? null;
}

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
  const seen = new Set<string>();
  const runIds: string[] = [];
  let id: string | null = runId;
  for (let depth = 0; id && depth <= MAX_AUTHORITY_CHAIN; depth++) {
    const run = await getRunHeaderCached(db, orgId, id);
    if (!run) return null;
    seen.add(run.agentId);
    runIds.push(id);
    if (run.background) return { agentIds: [...seen], runIds, rootMessageId: null };
    const [m] = await db
      .select({
        authorType: messages.authorType,
        authorAgentId: messages.authorAgentId,
        agentRunId: messages.agentRunId,
        meta: messages.meta,
      })
      .from(messages)
      .where(and(eq(messages.orgId, orgId), eq(messages.id, run.triggerMessageId)));
    if (!m) return null;
    if (m.authorType === "person") return { agentIds: [...seen], runIds, rootMessageId: run.triggerMessageId };
    if (m.authorAgentId) seen.add(m.authorAgentId);
    id = returnsTo(m.meta) ?? m.agentRunId ?? (await routinePostRun(db, { orgId, ...m }));
  }
  return id ? null : { agentIds: [...seen], runIds, rootMessageId: null };
}

/**
 * Whether someone else wrote into a run of the chain while it worked (`meta.steeredRunIds`): a person other than
 * `forUserId`, or an agent whose message isn't theirs. Their words reached the run outside the request it roots in.
 */
export async function steeredByOthers(db: Executor, orgId: string, forUserId: string, runIds: string[]) {
  if (cachesEnabled() && !("rollback" in db)) {
    const anySteered = await hasOrgResource(orgId, "steeredMessages", async () => {
      const [row] = await db
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.orgId, orgId), sql`${messages.meta} ? 'steeredRunIds'`))
        .limit(1);
      return Boolean(row);
    });
    if (!anySteered) return false;
  }
  const runs = await db
    .select({ channelId: agentRuns.channelId, createdAt: agentRuns.createdAt, triggerId: agentRuns.triggerMessageId })
    .from(agentRuns)
    .where(and(eq(agentRuns.orgId, orgId), inArray(agentRuns.id, runIds)));
  if (runs.length === 0) return false;
  const since = new Date(Math.min(...runs.map((r) => r.createdAt.getTime())));
  // Where they were asked too: a run sent on elsewhere (`moveRun`) keeps what reached it there.
  const asked = await db
    .select({ channelId: messages.channelId })
    .from(messages)
    .where(
      and(
        eq(messages.orgId, orgId),
        inArray(
          messages.id,
          runs.map((r) => r.triggerId),
        ),
      ),
    );
  const channels = [...new Set([...runs, ...asked].map((r) => r.channelId))];
  return steeredInChannels(db, orgId, forUserId, runIds, channels, since);
}

export async function steeredInChannels(
  db: Executor,
  orgId: string,
  forUserId: string,
  runIds: string[],
  channels: string[],
  since: Date,
) {
  if (cachesEnabled() && !("rollback" in db)) {
    const anySteered = await hasOrgResource(orgId, "steeredMessages", async () => {
      const [row] = await db
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.orgId, orgId), sql`${messages.meta} ? 'steeredRunIds'`))
        .limit(1);
      return Boolean(row);
    });
    if (!anySteered) return false;
  }
  const written = await db
    .select({ id: messages.id, authorType: messages.authorType, authorUserId: messages.authorUserId })
    .from(messages)
    .where(
      and(
        eq(messages.orgId, orgId),
        inArray(messages.channelId, channels),
        gte(messages.createdAt, since),
        sql`${messages.meta} -> 'steeredRunIds' ?| ${`{${runIds.join(",")}}`}::text[]`,
      ),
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
  if (!relayed && !Array.isArray(transcript?.messages) && transcript?.steeredRelayed === undefined) {
    const [row] = await db
      .select({ relayed: sql<boolean | null>`(${agentRuns.transcript}->>'steeredRelayed')::boolean` })
      .from(agentRuns)
      .where(and(eq(agentRuns.orgId, run.orgId), eq(agentRuns.id, run.id)));
    relayed = row?.relayed === true;
  }
  return relayed ? { kind: "person", personId, relayed: true } : { kind: "person", personId };
}

const UUIDV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUIDV7_MIN_MS = Date.UTC(2020, 0, 1);
const UUIDV7_MAX_MS = Date.UTC(2100, 0, 1);
/** Partition-pruning window around a UUIDv7's timestamp (covers `PLACE_KEPT_MS` and clock skew). */
const MESSAGE_PARTITION_WINDOW_MS = 60 * 60_000;

/** Extracts the Unix millisecond timestamp from a UUIDv7, or null for other UUID versions / synthetic ids. */
function uuidv7TimestampMs(id: string): number | null {
  if (!UUIDV7.test(id)) return null;
  const ms = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
  return ms >= UUIDV7_MIN_MS && ms <= UUIDV7_MAX_MS ? ms : null;
}

/**
 * Reads a single message's `meta`, bounding `created_at` around its UUIDv7 timestamp so PostgreSQL prunes monthly
 * partitions (ADR 0009), with an unpruned fallback when the row was stored outside that window.
 */
async function selectMessageMeta(
  db: Executor,
  orgId: string,
  messageId: string,
): Promise<Record<string, unknown> | undefined> {
  const ts = uuidv7TimestampMs(messageId);
  if (ts !== null) {
    const [pruned] = await db
      .select({ meta: messages.meta })
      .from(messages)
      .where(
        and(
          eq(messages.orgId, orgId),
          eq(messages.id, messageId),
          gte(messages.createdAt, new Date(ts - MESSAGE_PARTITION_WINDOW_MS)),
          lte(messages.createdAt, new Date(ts + MESSAGE_PARTITION_WINDOW_MS)),
        ),
      );
    if (pruned) return pruned.meta;
  }
  const [row] = await db
    .select({ meta: messages.meta })
    .from(messages)
    .where(and(eq(messages.orgId, orgId), eq(messages.id, messageId)));
  return row?.meta;
}

/** Reads a routine trigger's brief via `caches.recentMessages`, then `caches.orgResources`, then partition-pruned SQL. */
async function loadTriggerBrief(db: Executor, orgId: string, messageId: string): Promise<RoutineBrief | null> {
  if (cachesEnabled() && !("rollback" in db)) {
    const cached = caches.recentMessages.get(`${orgId}:${messageId}`) as
      | { meta?: Record<string, unknown> | null }
      | undefined;
    if (cached) return routineBriefOf(cached.meta);
    const loaded = (await caches.orgResources.getOrLoad(
      `${orgId}:routineBrief:${messageId}`,
      async () => {
        const meta = await selectMessageMeta(db, orgId, messageId);
        return meta === undefined ? undefined : routineBriefOf(meta);
      },
      (v) => v !== undefined,
    )) as RoutineBrief | null | undefined;
    return loaded ?? null;
  }
  return routineBriefOf(await selectMessageMeta(db, orgId, messageId));
}

const executorIds = new WeakMap<object, number>();
let nextExecutorId = 0;

function executorTag(db: Executor): number {
  let id = executorIds.get(db);
  if (id === undefined) {
    id = ++nextExecutorId;
    executorIds.set(db, id);
  }
  return id;
}

/**
 * Memo key covering every input `runAuthority` depends on: executor identity, org, run, trigger, background mode, and
 * steering provenance (`steeredBy` + whether `steeredRelayed` is already known). Changing `steeredBy` or
 * `steeredRelayed` produces a distinct key and invalidates prior entries automatically.
 */
function runAuthorityKey(db: Executor, run: AuthorityRun): string {
  const steeredBy = steeredByOf(run.transcript);
  const steeredKey = steeredBy
    ? `${steeredBy}:${
        run.transcript?.steeredRelayed === true
          ? "1"
          : Array.isArray(run.transcript?.messages) || run.transcript?.steeredRelayed !== undefined
            ? "0"
            : "?"
      }`
    : "";
  return `runAuthority:${executorTag(db)}:${run.orgId}:${run.id}:${run.triggerMessageId}:${run.background ? "1" : "0"}:${steeredKey}`;
}

/** In-flight single-flight map scoped per executor so concurrent callers outside `withRunReadMemo` share one read. */
const inflightAuthority = new WeakMap<object, Map<string, Promise<RunAuthority>>>();

function singleFlightAuthority(db: Executor, key: string, load: () => Promise<RunAuthority>): Promise<RunAuthority> {
  let map = inflightAuthority.get(db);
  if (!map) {
    map = new Map();
    inflightAuthority.set(db, map);
  }
  const existing = map.get(key);
  if (existing) return existing;
  const pending = load().finally(() => {
    if (map.get(key) === pending) map.delete(key);
  });
  map.set(key, pending);
  return pending;
}

/** Who is behind a run (see `RunAuthority`). */
export function runAuthority(db: Executor, run: AuthorityRun): Promise<RunAuthority> {
  if ("rollback" in db) return resolveRunAuthority(db, run);
  const key = runAuthorityKey(db, run);
  return memoizedRunRead(key, () =>
    onceInListing(key, () => singleFlightAuthority(db, key, () => resolveRunAuthority(db, run))),
  );
}

async function resolveRunAuthority(db: Executor, run: AuthorityRun): Promise<RunAuthority> {
  if (run.background) {
    return { kind: "routine", personId: null, brief: await loadTriggerBrief(db, run.orgId, run.triggerMessageId) };
  }
  const root = await messageRoot(db, run.orgId, run.triggerMessageId);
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
  const steeredBy = steeredByOf(run.transcript);
  if (steeredBy) return steeredAuthority(db, run, steeredBy, run.transcript);
  if (root.kind === "agent") return { kind: "unattended", personId: null, reason: "agent" };
  return { kind: "unattended", personId: null, reason: root.kind, brief: await feedingBrief(db, run.orgId, root) };
}

/** The brief of the routine a chain roots in (its own, or the one whose run handed off the report); null when gone. */
export async function feedingBrief(
  db: Executor,
  orgId: string,
  root: Extract<MessageRoot, { kind: "routine" | "routine_report" }>,
): Promise<RoutineBrief | null> {
  if (root.kind === "routine") {
    if (!root.briefMessageId) return null;
    return loadTriggerBrief(db, orgId, root.briefMessageId);
  }
  if (!root.backgroundRunId || !UUID.test(root.backgroundRunId)) return null;
  if (cachesEnabled() && !("rollback" in db)) {
    const header = await getRunHeaderCached(db, orgId, root.backgroundRunId);
    return header?.background ? loadTriggerBrief(db, orgId, header.triggerMessageId) : null;
  }
  const [row] = await db
    .select({ meta: messages.meta })
    .from(agentRuns)
    .innerJoin(messages, and(eq(messages.orgId, agentRuns.orgId), eq(messages.id, agentRuns.triggerMessageId)))
    .where(and(eq(agentRuns.orgId, orgId), eq(agentRuns.id, root.backgroundRunId), eq(agentRuns.background, true)));
  return routineBriefOf(row?.meta);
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

/** Same live steering check as runAuthorityById when a scoped read already obtained the run header. */
export async function runAuthorityForHeader(db: Executor, run: RunHeader): Promise<RunAuthority> {
  const { orgId, id: runId } = run;
  const authority = await runAuthority(db, run);
  if (authority.kind !== "unattended" || fromOutside(authority)) return authority;
  // Any key read detoasts the whole transcript (a large jsonb): `steeredBy` only for a run no person is behind yet.
  const [steered] = await db
    .select({ transcript: transcriptKeys("steeredBy", "steeredRelayed") })
    .from(agentRuns)
    .where(and(eq(agentRuns.orgId, orgId), eq(agentRuns.id, runId)));
  const steeredBy = steeredByOf(steered?.transcript);
  return steeredBy ? steeredAuthority(db, { id: runId, orgId }, steeredBy, steered?.transcript) : authority;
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
