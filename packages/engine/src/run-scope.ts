import { and, type Executor, eq, type SQL, schema, sql } from "@dougbot/db";
import { cachesEnabled, hasOrgResource } from "./cache";
import type { AgentRun } from "./runs";

/**
 * SQL: the run `r` answers in the channel itself (it was asked there), not in
 * a thread, a range thread, a mission's thread or the thread under its trigger
 * (`reply_in_thread`, ADR 0214). A new message in the channel
 * for that agent joins such a run (ADR 0029) instead of starting a second one
 * beside it. Same rule as `replyThreadOf`.
 */
export const inChannelRun = (r: SQL) =>
  sql`(${r}.thread_root_id = ${r}.trigger_message_id and not ${r}.reply_in_thread)`;

/**
 * SQL: a run asked by a message in `channelId` (in the thread `threadId`, null for the main timeline) answers in the
 * thread under that message (`agent_runs.reply_in_thread`, ADR 0214): asked in a regular channel's main timeline
 * while the channel replies in threads. Read once, when the run is created.
 */
export const repliesInThreadSql = (channelId: string, threadId: string | null, panelSession = false) =>
  panelSession && !threadId
    ? sql<boolean>`true`
    : sql<boolean>`(${threadId}::uuid is null and exists (select 1 from channels rc where rc.id = ${channelId}::uuid
    and rc.kind = 'channel' and rc.reply_in_threads))`;

/**
 * A session of the DougBot panel (docs/adr/doug-0079-person-browser.md, addendum 2026-12-11) is a conversation of its
 * own: the first message typed in it (`meta.panelSession`) is the root of a thread the agent answers in, later ones are
 * its replies. Its runs answer in that thread, never join a run of the conversation or of another session, read only
 * the thread, and never resume the conversation's CLI session.
 */
export const isPanelSession = (meta: Record<string, unknown> | null | undefined): boolean =>
  meta?.panelSession === true;

/**
 * Whether `orgId` has any DougBot panel session root (`meta.panelSession = true`).
 * Cached per org via `hasOrgResource(orgId, "panelSessions")` when caches are enabled, and invalidated
 * by `markOrgResource(orgId, "panelSessions")` whenever a panel session message is inserted.
 * When caches are disabled (or inside an open transaction), returns `true` so `panelSessionRootSql` always runs.
 */
export async function orgHasPanelSessions(db: Executor, orgId: string): Promise<boolean> {
  if (!cachesEnabled() || "rollback" in db) return true;
  return hasOrgResource(orgId, "panelSessions", async () => {
    const [row] = await db
      .select({ id: schema.messages.id })
      .from(schema.messages)
      .where(and(eq(schema.messages.orgId, orgId), sql`${schema.messages.meta}->>'panelSession' = 'true'`))
      .limit(1);
    return Boolean(row);
  });
}

/** SQL: the message `id` starts a panel session. Passing `channelId` lets Postgres use `(org_id, channel_id, id)` / channel-scoped probes when panel sessions exist. */
export const panelSessionRootSql = (orgId: string | SQL, id: string | SQL, channelId?: string | SQL) =>
  sql`exists (select 1 from messages psr where psr.org_id = ${orgId}::uuid
    ${channelId ? sql`and psr.channel_id = ${channelId}::uuid` : sql``}
    and psr.id = ${id}::uuid
    and psr.thread_id is null
    and psr.meta->>'panelSession' = 'true')`;

/** The main timeline excludes the roots of browser panels. Prompt context may also include ordinary replies. */
export function mainTimelineSql(includeReplies = false, options: { hasPanelSessions?: boolean } = {}): SQL {
  const m = schema.messages;
  if (options.hasPanelSessions === false) {
    return includeReplies ? sql`true` : sql`${m.threadId} is null`;
  }
  const root = sql`${m.meta}->>'panelSession' is distinct from 'true'`;
  return includeReplies
    ? sql`(${root} and (${m.threadId} is null or not ${panelSessionRootSql(sql`${m.orgId}`, sql`${m.threadId}`, sql`${m.channelId}`)}))`
    : sql`(${m.threadId} is null and ${root})`;
}

/**
 * Where a run that goes on from `from` answers, `message` being its trigger (the place rule, ADR 0214: Continuar, a
 * restart after "Parar e mandar", a hand-on of what `from` didn't read, "Tentar de novo", Continuar on a stretch's pause
 * card, asks let go while it waits, work that comes back after it ended): in the thread under the message that asked
 * `from` when that one answers there, whatever its channel says now; otherwise where `message` is, as before.
 */
export const placeAfter = (
  from: Pick<AgentRun, "threadRootId" | "replyInThread">,
  message: { id: string; threadId: string | null },
): Pick<AgentRun, "threadRootId" | "replyInThread"> =>
  from.replyInThread
    ? { threadRootId: from.threadRootId, replyInThread: true }
    : { threadRootId: message.threadId ?? message.id, replyInThread: false };

/**
 * SQL: `userId` asked the run `r`: they wrote the message its conversation started from (`thread_root_id`). For a run
 * that answers in the channel itself that is its trigger; for one that answers under a message of the main timeline
 * (ADR 0214) it is that message, however the run went on from it. Under the agent's own first message (ADR 0261) it is
 * who asked for that turn, kept on the message.
 */
export const askedBy = (r: SQL, userId: string | null) =>
  sql`exists (select 1 from messages ja where ja.org_id = ${r}.org_id and ja.id = ${r}.thread_root_id
    and coalesce(ja.author_user_id, ja.meta->'turnThread'->>'askedBy') = ${userId})`;

/** Where a message reaches an agent's runs from (`joinsRun`). */
export type Arrival =
  /** In the thread under `thread`: a reply there, or a message a run hands on into it (`placeAfter`). */
  | { thread: string | SQL }
  /**
   * New in the main timeline, from `userId`. `several`: it calls other agents too. `tabLink`: typed in the DougBot
   * panel on that tab (`meta.tabLink`, docs/adr/doug-0079-person-browser.md, addendum 2026-12-11).
   */
  | { main: { userId: string | null; several: boolean | SQL; tabLink?: string | null; panelSession?: boolean } }
  /** In the main timeline, handed on from a run that answered there (`placeAfter`). */
  | { main: "handed" };

/**
 * SQL: run `r` wasn't asked from another tab's panel. Two panels on two tabs are two sessions working side by side
 * (doug-0079, addendum 2026-12-11): a message typed in one never joins the run the other's message started, even with
 * the same agent, so each tab's work stays its own. A run asked from the app (no tab) still takes it, as before.
 */
/**
 * SQL: run `r` answers a panel session (doug-0079, addendum 2026-12-11). A session's follow-ups arrive in its thread, so
 * a new message of the main timeline (typed in the app) never joins one: it would be done in that tab and answered there.
 */
const notPanelSession = (r: SQL) => sql`not ${panelSessionRootSql(sql`${r}.org_id`, sql`${r}.thread_root_id`)}`;

const sameTab = (r: SQL, tabLink: string) =>
  sql`not exists (select 1 from messages jt where jt.org_id = ${r}.org_id and jt.id = ${r}.trigger_message_id
    and jt.meta->>'tabLink' <> ${tabLink})`;

/**
 * SQL: the join rule (ADR 0214 §5). A message that arrives `at` may join the run `r`; each caller adds which states of
 * a run take it. In a thread, the runs of that thread. Handed on in the main timeline, only the runs that answer there
 * (`inChannelRun`). New in the main timeline, those runs too, and a run that answers under a message of the main
 * timeline when `userId` asked it (`askedBy`), however it went on; anyone else's call starts a run under their own.
 * `several`, in a channel that replies in threads: the message joins no run, so every agent it calls answers under it.
 */
export const joinsRun = (r: SQL, at: Arrival): SQL => {
  if ("thread" in at) return sql`(${r}.thread_root_id = ${at.thread}::uuid)`;
  if (at.main === "handed") return inChannelRun(r);
  const { userId, several, tabLink, panelSession } = at.main;
  // A new panel session joins nothing: it is a conversation of its own from its first message.
  if (panelSession) return sql`false`;
  const asked = sql`(${inChannelRun(r)} or (${r}.reply_in_thread and ${askedBy(r, userId)} and ${notPanelSession(r)}))`;
  const joins = tabLink ? sql`(${asked} and ${sameTab(r, tabLink)})` : asked;
  if (several === false) return joins;
  return sql`(${joins} and not (${several === true ? sql`true` : several} and exists (select 1 from channels jc
    where jc.id = ${r}.channel_id and jc.kind = 'channel' and jc.reply_in_threads)))`;
};

/**
 * SQL: the run `r` belongs to its conversation's current session, so a new message there may join it
 * (docs/adr/doug-0056-conversation-sessions.md). A run that answers the conversation itself and began before its latest
 * "Nova sessão" is the session before's: it may finish, its reply stays there, and a message sent after the pencil
 * starts a run of its own in the new session instead of reading the old one's context. A run in a thread is that
 * thread's (the pencil is the conversation's), so it keeps taking the thread's replies. The one rule for every way a
 * message reaches a run: the insert (`insertMessageWithRuns`), joining one (`startOrJoinRun`, the steering's
 * hand-ons) and the run inbox (`queueOnRun`).
 */
export const inCurrentSession = (r: SQL) =>
  sql`(not ${inChannelRun(r)} or not exists (select 1 from conversation_sessions cs
    where cs.org_id = ${r}.org_id and cs.channel_id = ${r}.channel_id
      and (cs.started_at > ${r}.created_at or cs.held_run_ids @> jsonb_build_array(${r}.id::text))))`;

/** The last boundary that did not hold this run back, as in `sessionIndexOf`. Null is the first session. */
const sessionIdAt = (r: SQL, at: SQL, id?: SQL) =>
  sql`(select cs.id from conversation_sessions cs
    where cs.org_id = ${r}.org_id and cs.channel_id = ${r}.channel_id and cs.started_at <= ${at}
      ${id ? sql`and not (cs.held_run_ids @> jsonb_build_array(${id}::text))` : sql``}
    order by cs.started_at desc, cs.id desc limit 1)`;

/** Keep PostgreSQL's microseconds. A run not yet persisted only has its client timestamp. */
export function runInstant(at: Date, id: string | undefined, orgId: string | SQL, channelId: string | SQL) {
  const when = sql`${at.toISOString()}::timestamptz`;
  return id
    ? sql`coalesce((select ref.created_at from agent_runs ref where ref.id = ${id}::uuid
    and ref.org_id = ${orgId}::uuid and ref.channel_id = ${channelId}::uuid), ${when})`
    : when;
}

/**
 * SQL: a thread belongs to itself. For the main timeline compare the actual sessions: two runs held back
 * at the same time may belong to different tabs, and one may be a late continuation of the other.
 */
export function inSessionOf(r: SQL, at: Date | SQL, ofRunId?: string) {
  const ref = at instanceof Date ? runInstant(at, ofRunId, sql`${r}.org_id`, sql`${r}.channel_id`) : at;
  return sql`(not ${inChannelRun(r)} or ${sessionIdAt(r, sql`${r}.created_at`, sql`${r}.id`)}
    is not distinct from ${sessionIdAt(r, ref, ofRunId ? sql`${ofRunId}` : undefined)})`;
}

/**
 * SQL: the run `r` may take a new message where it is. Background work (ADR 0121) stepped out of the conversation it
 * was asked in: only a work with its own thread (the anchor's) still takes replies there; one asked inside a thread
 * leaves that thread to the agent's other runs.
 */
export const workKeepsThread = (r: SQL) =>
  sql`(${r}.work_id is null or exists (select 1 from agent_works w where w.id = ${r}.work_id and w.own_thread))`;

/**
 * SQL: the run `r` may take a new message of `userId`'s where it is. A person who writes to an agent while it works in
 * the background gets an answer now: a running work never takes their message, a reply turn of its own answers it and
 * passes a change on with `steer_work` (ADR 0121 addendum 2026-11-06). Only a work waiting on something a person's
 * message moves (browser help, another agent's answer), never on its computer, line or plan, still takes it, and only
 * from who asked for it: anyone else's runs after the work, as them, so it never acts on the asker's access.
 */
export const workTakesPersonMessage = (r: SQL, userId: string | null) =>
  sql`(${r}.work_id is null or (${r}.status = 'waiting_input' and ${r}.transcript->'waitingForBrain' is null and ${workKeepsThread(r)}
    and exists (select 1 from agent_works w where w.id = ${r}.work_id and w.requested_by_user_id = ${userId})))`;

/**
 * SQL: the run `r` waits on its plan's limit or its budget (a conversation's catch-up): like a run waiting for its
 * computer, it takes every new message of its conversation instead of a second run beside it.
 */
export const waitsOnUsage = (r: SQL) =>
  sql`(${r}.status = 'waiting_input' and ${r}.transcript->'waitingForBrain'->>'code' in ('plan_limit', 'budget'))`;
