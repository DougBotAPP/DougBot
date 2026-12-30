import type { PubSub, ScreenKind } from "@dougbot/adapters";
import {
  ANSWER_THREAD_MASK,
  and,
  type Database,
  desc,
  type Executor,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  like,
  lte,
  NOTIFICATION_ANSWER_THREAD,
  NOTIFICATION_READ_KEY,
  ne,
  notInArray,
  or,
  rowsOf,
  type SQL,
  schema,
  sql,
  textArray,
} from "@dougbot/db";
import {
  MENTION_KINDS,
  NOTIFICATION_FILTERS,
  type NotificationFilter,
  type NotificationKind,
  UNLISTED_KINDS,
} from "@dougbot/tokens/notifications";
import type * as AppApi from "@dougbot/ui/app-api";
import { plainExcerpt } from "@dougbot/ui/markdown";
import { UUID } from "./authority";
import { caches, cachesEnabled, markOrgResource, preparedFor } from "./cache";
import type { ChannelLeaver } from "./channels";
import { isUniqueViolation, NotFoundError, ValidationError } from "./errors";
import { publishUserEvent } from "./events";
import type { PreviewMediaKind, PreviewMeta } from "./message-preview";
import { noticeOn, noticePrefsOf } from "./notice-prefs";
import {
  activeRecipient,
  type ConversationRecipients,
  leftChannel,
  notificationMember,
  readsConversation,
  stillDecides,
} from "./notification-access";
import { mayHaveRows } from "./org-rows";
import { listMemberships, requirePermission } from "./organizations";
import { enqueuePushes, type PushCandidate } from "./push";
import { workspaceReaderSql } from "./standing";
import type { ApprovalOrigin } from "./tools/run-policy";

const { notifications, organizationMembers } = schema;

/**
 * In-app notifications: one inbox per person per organization.
 *
 * - People only: agents are never recipients, and nobody is notified of
 *   their own action.
 * - Grouping: while an unread, not-done row of the same `(user, groupKey)`
 *   exists, a new event of a merging kind (thread replies, issue comments,
 *   reactions) merges into it. Other kinds are one row per event, and the
 *   same `groupKey` twice is a no-op (jobs may run more than once).
 * - Realtime goes to the recipient only (`userTopic`, cross-replica):
 *   `notification.upserted`, `notification.removed`, `notification.counts`.
 * - Auto-resolve: the source closed (question answered, approval decided,
 *   issue unassigned) sets `done_at` and emits `removed`.
 * - Push (ADR 0035): the first event of a group of a pushing kind enqueues
 *   `push.send` for the person's phones (`push.ts`).
 */

export {
  NOTIFICATION_FILTERS,
  NOTIFICATION_KINDS,
  type NotificationFilter,
  type NotificationKind,
} from "@dougbot/tokens/notifications";

export interface NotificationActor extends AppApi.NotificationActor {}

export interface NotificationSource extends AppApi.NotificationSource<ScreenKind> {}

export interface NotificationLatest extends AppApi.NotificationLatest<PreviewMeta, PreviewMediaKind, ApprovalOrigin> {
  round?: number;
  rounds?: number;
  /** `composio_limit`: the calls a month allows. */
  calls?: number;
  /** `device.join_request`: the computer's system (`darwin`, `windows`, `linux`), address and rough place. */
  os?: string;
  ip?: string;
  location?: string;
  /** `browser_handoff` still unanswered an hour later (`remindNotifications`): its push says the agent still needs them. */
  reminder?: boolean;
  /** `whatsapp_message`: when it last rang the person's devices (`RING_AGAIN_MS`). */
  rangAt?: string;
}

/** A run that failed, as its `run_failed` row lists it: `key` its agent and conversation, the rest its source. */
export type RunFailure = AppApi.RunFailure;

export interface NotificationView
  extends AppApi.NotificationView<NotificationKind, NotificationSource, NotificationLatest> {}

export interface NotificationCounts {
  all: number;
  mentions: number;
  waiting: number;
  unread: number;
  reactions: number;
}

export interface NotificationDeps {
  db: Database;
  pubsub?: PubSub;
  now?: () => Date;
}

type Row = typeof notifications.$inferSelect;

/** Kinds whose events merge into one open row of their group. */
const MERGING: ReadonlySet<NotificationKind> = new Set([
  "thread_reply",
  "agent_reply",
  "issue_comment",
  "reaction",
  "join_request",
  // One per approval card: requests joining it update it, read or not (`notifyApproval`).
  "approval",
  "app_created",
  // A widget's alerts while one is open: the latest words replace the older ones.
  "widget_alert",
  // A routine's alert found again: the same row, read or not, with its latest words (`notifyRoutineAlerts`).
  "routine_alert",
  // An agent's changes to a skill gather in one row while unread (`notifySkillUpdate` `edited`); its other notices
  // have a key of their own each.
  "skill_update",
  // An agent's skipped catch-ups of one line gather in one row while unread, counting them.
  "catch_up_closed",
  // The day's decisions the right hand made for the person, one row while unread.
  "right_hand_decided",
  // One per person, read or not, until nothing waits on them.
  "proposal_waiting",
  // A conversation's messages gather in one row while unread, ringing again as they keep coming (`RING_AGAIN_MS`).
  "whatsapp_message",
]);
/** A WhatsApp conversation still unread rings the person's devices again at most this often. */
export const RING_AGAIN_MS = 60_000;

/** The `rangAt` of a WhatsApp conversation's row: now when this message rings, else when the last one did. */
function rangAt(before: Record<string, unknown> | null, now: Date): string {
  const last = typeof before?.rangAt === "string" ? before.rangAt : null;
  return last && now.getTime() - Date.parse(last) < RING_AGAIN_MS ? last : now.toISOString();
}

/**
 * Group key prefix of what the right hand wrote in a DM by itself (`notifyMessage`): reading the conversation
 * resolves these rows (`markChannelRead`), as it does an agent's replies there.
 */
export const unaskedGroup = (channelId: string) => `unasked:${channelId}:`;
/** A read reaction row still takes new reactions for this long (the "9 min" span on the card). */
export const REACTION_MERGE_MS = 30 * 60_000;
export const MAX_ACTORS = 10;
export const SNIPPET_LENGTH = 280;
export const MAX_PAGE = 100;
/** How far ahead a notification can be snoozed. */
export const MAX_SNOOZE_MS = 365 * 24 * 3600_000;
/** How far back "Concluídas" lists. */
export const DONE_KEPT_MS = 30 * 24 * 3600_000;

const nowOf = (deps: { now?: () => Date }) => deps.now?.() ?? new Date();

/** How many people a merged row names (`latest.names`); the rest are counted. */
const MAX_NAMES = 2;

/** Plain text for a card (`plainLine`), at most `max` chars. `@mentions` stay. */
export function notificationSnippet(text: string | null | undefined, max = SNIPPET_LENGTH): string {
  return text ? plainExcerpt(text, max) : "";
}

export function notificationView(r: Row): NotificationView {
  return {
    id: r.id,
    kind: r.kind as NotificationKind,
    waiting: r.waiting,
    actors: r.actors,
    count: r.count,
    source: r.source as NotificationSource,
    latest: r.latest as NotificationLatest,
    readAt: r.readAt?.toISOString() ?? null,
    doneAt: r.doneAt?.toISOString() ?? null,
    snoozedUntil: r.snoozedUntil?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

const sameActor = (a: NotificationActor, b: NotificationActor) => a.type === b.type && a.id === b.id;

/** The newest actor first, no duplicates, at most `MAX_ACTORS`. */
export function mergeActors(newest: NotificationActor | null | undefined, before: NotificationActor[]) {
  const list = newest ? [newest, ...before.filter((a) => !sameActor(a, newest))] : before;
  return list.slice(0, MAX_ACTORS);
}

/** A merge's `latest`: the newest event's, the names the row had kept first (each once, `MAX_NAMES`). */
function mergeLatest(next: Record<string, unknown>, before: Record<string, unknown>): Record<string, unknown> {
  if (next.created && before.created) {
    const sum = { ...(before.created as Record<string, number>) };
    for (const [kind, n] of Object.entries(next.created as Record<string, number>)) sum[kind] = (sum[kind] ?? 0) + n;
    return { ...next, created: sum };
  }
  const base = before.reply && !next.reply ? { ...next, reply: before.reply } : next;
  if (!Array.isArray(base.names) || !Array.isArray(before.names)) return base;
  return { ...base, names: [...new Set([...before.names, ...base.names])].slice(0, MAX_NAMES) };
}

/** Drops empty values so the stored JSON holds only what is set. */
function compact<T extends object>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined || v === null || v === "") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    out[k] = v;
  }
  return out as T;
}

// ── Writing ───────────────────────────────────────────────────────────────────

export interface NotifyInput {
  /** Persist in the inbox without ringing a second time for the same proactive report. */
  silent?: boolean;
  orgId: string;
  /** Recipients (people). Empty values, the actor and non-members are dropped. */
  userIds: Iterable<string | null | undefined> | ConversationRecipients;
  kind: NotificationKind;
  groupKey: string;
  waiting?: boolean;
  /** Who did it (newest actor); a person is never notified of their own action. */
  actor?: NotificationActor | null;
  source: NotificationSource;
  latest?: NotificationLatest;
}

// A set of rows lets a generic plan join a large audience without scanning
// the same array of IDs for every candidate in the workspace.
function addressedTo(column: typeof organizationMembers.userId | typeof notifications.userId, people: string[]) {
  return people.length < 32 ? inArray(column, people) : sql`${column} in (select unnest(${textArray(people)}))`;
}

/**
 * Creates or merges a notification for each recipient and tells them. Best
 * effort for callers: wrap in `.catch` where a failure must not undo the
 * action that caused it.
 */
export async function notify(deps: NotificationDeps, input: NotifyInput): Promise<NotificationView[]> {
  if (input.kind === "run_failed") caches.orgResources.delete(`${input.orgId}:runFailed`);
  const actorUser = input.actor?.type === "user" ? input.actor.id : null;
  const recipients = input.userIds;
  let readers: SQL | undefined;
  let ids: Iterable<string | null | undefined> | null;
  if (typeof recipients === "object" && "channelId" in recipients) {
    ids = recipients.among;
    readers = readsConversation(
      input.orgId,
      recipients.channelId,
      recipients.kind,
      "publicOwner" in recipients && recipients.publicOwner,
    );
  } else ids = recipients;
  const asked = ids && [...new Set([...ids].filter((u): u is string => !!u && u !== actorUser))];
  const { userBlocks } = schema;
  const merging = MERGING.has(input.kind);
  const out: NotificationView[] = [];
  // Bound both the previous payloads and the writes. Only a DM can omit the list.
  for (let i = 0; i < (asked?.length ?? 1); i += 1000) {
    const people = asked?.slice(i, i + 1000);
    const filter = and(
      eq(organizationMembers.orgId, input.orgId),
      people
        ? addressedTo(organizationMembers.userId, people)
        : actorUser
          ? ne(organizationMembers.userId, actorUser)
          : undefined,
      readers,
      activeRecipient(),
      actorUser
        ? sql`${organizationMembers.userId} not in (select ${userBlocks.blockerUserId} from ${userBlocks}
          where ${userBlocks.orgId}=${input.orgId} and ${userBlocks.blockedUserId}=${actorUser})`
        : undefined,
      // A handoff key names a chat, so only an open row blocks the next request.
      // One-off event keys stay consumed after resolution.
      merging
        ? undefined
        : sql`${organizationMembers.userId} not in (select ${notifications.userId} from ${notifications}
          where ${notifications.orgId}=${input.orgId} and ${notifications.groupKey}=${input.groupKey}
          ${input.kind === "whatsapp_needs_person" ? sql`and ${notifications.doneAt} is null` : undefined})`,
    );
    const now = nowOf(deps);
    // A one-off addressed to one person checks membership in the insert itself.
    const singleFilter = !merging && asked?.length === 1 ? filter : undefined;
    const previous = merging ? openGroup(input, now, sql`${organizationMembers.userId}`) : undefined;
    const batch: (Delivery & { prefs?: unknown })[] =
      singleFilter && people
        ? people.map((userId) => ({ userId }))
        : rowsOf(
            await deps.db.execute(sql`
              select ${organizationMembers.userId} as "userId", ${organizationMembers.noticePrefs} as prefs
                ${previous ? sql`, prior.*` : undefined}
              from ${organizationMembers}
              ${previous ? sql`left join lateral (${previous}) prior on true` : undefined}
              where ${filter}`),
          );
    if (!batch.length) continue;
    const { saved, quiet } = await upsertGroup(deps.db, input, batch, now, singleFilter);
    if ([...saved.values()].some((row) => row.waiting)) markOrgResource(input.orgId, "waitingNotifications");
    const pushes: PushCandidate[] = [];
    for (const member of batch) {
      const row = saved.get(member.userId);
      if (!row) continue;
      const view = notificationView(row);
      out.push(view);
      const prefs = noticePrefsOf(singleFilter ? row.prefs : member.prefs);
      const rang = row.kind === "whatsapp_message" ? String(row.latest.rangAt) : null;
      const rings = !input.silent && !quiet.has(row.userId);
      if (!row.snoozedUntil || row.snoozedUntil <= now)
        await publishUserEvent(deps.pubsub, input.orgId, row.userId, {
          type: "notification.upserted",
          notification: view,
          alert: rings && noticeOn(prefs, row.kind, row.waiting),
        });
      // One push per unread group. WhatsApp rings again after a delay and changed routine alerts ring anew.
      if (!rings) continue;
      if (rang !== null) pushes.push({ row, prefs, dedupeKey: `push.send:${row.id}:${rang}` });
      else if (row.count === 1) pushes.push({ row, prefs });
      else if (row.kind === "routine_alert")
        pushes.push({ row, prefs, dedupeKey: `push.send:${row.id}:${row.updatedAt.getTime()}` });
    }
    await publishBadges(deps, [...saved.values()]);
    await enqueuePushes(deps.db, pushes, now).catch(() => false);
  }
  return out;
}

type Prior = Pick<Row, "id" | "actors" | "source" | "latest" | "count"> & { version: string };
type Delivery = { userId: string } & (Prior | { id?: null });

// The same winner for the initial snapshot and a locked retry. Only the kinds
// that may reuse read rows can have multiple candidates.
function openGroup({ orgId, groupKey, kind }: NotifyInput, now: Date, userId: string | SQL) {
  const reaction = kind === "reaction";
  const reuse = kind === "approval" || kind === "proposal_waiting" || kind === "routine_alert";
  const recent = reaction
    ? sql`or updated_at > ${new Date(+now - REACTION_MERGE_MS).toISOString()}::timestamptz`
    : undefined;
  return sql`select id,actors,latest,source,count,xmin::text as version from ${notifications}
    where org_id=${orgId} and group_key=${groupKey} and user_id=${userId} and done_at is null
    ${reuse ? undefined : sql`and (read_at is null ${recent})`}
    ${reuse || reaction ? sql`order by read_at is not null, updated_at desc, id desc limit 1` : undefined}`;
}

async function upsertGroup(db: Database, input: NotifyInput, members: Delivery[], now: Date, singleFilter?: SQL) {
  const { kind, orgId, groupKey } = input;
  const source = compact(input.source) as Record<string, unknown>;
  const latest = compact(input.latest ?? {}) as Record<string, unknown>;
  const whatsapp = kind === "whatsapp_message";
  if (whatsapp) latest.rangAt = rangAt(null, now);
  const merging = MERGING.has(kind);
  const saved = new Map<string, Row & { prefs?: unknown }>();
  const quiet = new Set<string>();
  const write = async (executor: Executor, pending: Delivery[], lock = false) => {
    const fresh: string[] = [];
    const open: (Prior & { userId: string })[] = [];
    for (const member of pending) {
      if (member.id) open.push(member);
      else fresh.push(member.userId);
    }
    if (fresh.length) {
      // Bind the shared payload once. Pair each recipient with a distinct UUIDv7 in input order.
      const ids = fresh.map(() => Bun.randomUUIDv7());
      const audience = singleFilter
        ? sql`with audience as (select user_id,notice_prefs from ${organizationMembers} where ${singleFilter}) `
        : sql``;
      const recipients = singleFilter
        ? sql`(select ${ids[0]}::uuid id, user_id person from audience)`
        : sql`unnest(${textArray(ids)}, ${textArray(fresh)})`;
      const rows = rowsOf<Omit<Row, "createdAt" | "updatedAt"> & { prefs?: unknown }>(
        await executor.execute(sql`${audience}insert into ${notifications}
          (id,org_id,user_id,kind,waiting,group_key,actors,source,latest,created_at,updated_at)
          select v.id::uuid,${orgId},v.person,${kind},${input.waiting ?? false},${groupKey},
            ${JSON.stringify(mergeActors(input.actor, []))}::jsonb,${JSON.stringify(source)}::jsonb,
            ${JSON.stringify(latest)}::jsonb,${now.toISOString()},${now.toISOString()}
          from ${recipients} as v(id,person) on conflict do nothing
          returning id,org_id as "orgId",user_id as "userId",kind,waiting,group_key as "groupKey",actors,count,source,latest,
            read_at as "readAt",done_at as "doneAt",done_by_user as "doneByUser",snoozed_until as "snoozedUntil"
          ${singleFilter ? sql`,(select notice_prefs from audience) as prefs` : undefined}`),
      );
      for (const row of rows) saved.set(row.userId, { ...row, createdAt: now, updatedAt: now });
    }
    if (open.length) {
      // A timestamp can repeat. Match the PostgreSQL row version and count before overwriting a merge.
      // A shared preview can dwarf the identifiers for a large thread. Send it once,
      // with overrides only for groups retaining older names, replies or counts.
      const hasLatest = Object.keys(latest).length > 0;
      const changes = open.map((r) => {
        const news = whatsapp
          ? { ...latest, rangAt: rangAt(r.latest, now) }
          : hasLatest
            ? mergeLatest(latest, r.latest)
            : r.latest;
        return {
          target: r.id,
          version: r.version,
          prior: r.count,
          people: mergeActors(input.actor, r.actors),
          news: news === latest ? undefined : news,
          origin: kind === "routine_alert" ? source : { ...r.source, ...source },
        };
      });
      try {
        const rows = await executor
          .update(notifications)
          .set({
            actors: sql`v.people`,
            latest: sql`coalesce(v.news, ${JSON.stringify(latest)}::jsonb)`,
            source: sql`v.origin`,
            count: sql`${notifications.count}+1`,
            readAt: null,
            updatedAt: now,
          })
          .from(
            sql`jsonb_to_recordset(${JSON.stringify(changes)}::jsonb) v(target uuid,version text,prior int,people jsonb,news jsonb,origin jsonb)`,
          )
          .where(
            sql`${notifications.id}=v.target and ${notifications}.xmin::text=v.version and ${notifications.count}=v.prior and ${notifications.doneAt} is null`,
          )
          .returning({ row: notifications });
        for (const { row } of rows) saved.set(row.userId, row);
        // Equal timestamps alone cannot tell a fresh ring from a second message at the same instant.
        if (whatsapp)
          for (const r of open) {
            const updated = saved.get(r.userId);
            if (updated && r.latest.rangAt === updated.latest.rangAt) quiet.add(r.userId);
          }
      } catch (error) {
        // A newly unread row in the same group may have won the unique slot.
        const cause = error as { cause?: { code?: string }; code?: string };
        if (lock || (cause.cause?.code ?? cause.code) !== "23505") throw error;
      }
    }
  };
  await write(db, members);
  if (merging) {
    const contested = members.map((m) => m.userId).filter((id) => !saved.has(id));
    // Keep the common case lock-free. A busy group can defeat any fixed number of optimistic retries.
    // Lock just that person's winning row. A concurrent insert can still win an empty slot.
    for (const id of contested.sort()) {
      await db.transaction(async (tx) => {
        for (let attempt = 0; attempt < 2 && !saved.has(id); attempt++) {
          const [row] = rowsOf<Prior>(await tx.execute(sql`${openGroup(input, now, id)} for update`));
          await write(tx, [row ? { userId: id, ...row } : { userId: id }], true);
        }
        if (!saved.has(id)) throw new Error("Notification group changed during delivery");
      });
    }
  }
  return { saved, quiet };
}

/**
 * Auto-resolve: the open notifications of a group (or of every group with
 * this prefix) are done, for everyone or for some people. Emits `removed`.
 */
export async function resolveNotifications(
  deps: NotificationDeps,
  orgId: string,
  match: {
    /** One group, or several in one go. */
    groupKey?: string | string[];
    groupKeyPrefix?: string | string[];
    ids?: string[];
    userIds?: string[];
    kind?: NotificationKind;
    /** Rows about this conversation (`source.channelId`, and `source.threadId` when given), whatever their group. */
    place?: { channelId: string; threadId?: string; threadIds?: string[] };
    through?: Date;
  },
): Promise<number> {
  if (!match.groupKey && !match.groupKeyPrefix && !match.ids?.length && !match.place) return 0;
  if (match.userIds && match.userIds.length === 0) return 0;
  const prefixes = match.groupKeyPrefix === undefined ? undefined : [match.groupKeyPrefix].flat();
  if (prefixes && (!prefixes.length || prefixes.includes(""))) return 0;
  const rows = await deps.db
    .update(notifications)
    .set({ doneAt: nowOf(deps) })
    .where(
      and(
        eq(notifications.orgId, orgId),
        isNull(notifications.doneAt),
        match.groupKey ? inArray(notifications.groupKey, [match.groupKey].flat()) : undefined,
        prefixes ? or(...prefixes.map((prefix) => like(notifications.groupKey, `${escapeLike(prefix)}%`))) : undefined,
        match.ids ? inArray(notifications.id, match.ids) : undefined,
        match.userIds ? inArray(notifications.userId, match.userIds) : undefined,
        match.kind ? eq(notifications.kind, match.kind) : undefined,
        match.through ? lte(notifications.updatedAt, match.through) : undefined,
        match.place ? sql`${notifications.source}->>'channelId' = ${match.place.channelId}` : undefined,
        match.place?.threadId ? sql`${notifications.source}->>'threadId' = ${match.place.threadId}` : undefined,
        match.place?.threadIds ? inArray(sql`${notifications.source}->>'threadId'`, match.place.threadIds) : undefined,
      ),
    )
    .returning(recipientColumns);
  await publishRemoved(deps, rows);
  return rows.length;
}

// These are candidate keys only. Exact channel, thread and group checks below
// decide which rows change, even if different IDs land in the same bucket.
const readKey = sql.raw(NOTIFICATION_READ_KEY);
const answerThread = sql.raw(NOTIFICATION_ANSWER_THREAD);
const answerMask = sql.raw(String(ANSWER_THREAD_MASK));
const bucket = (id: string | SQL) => sql`hashtext(${id})`;
function inConversation(channelId: string | SQL, ids: (string | SQL)[] | null) {
  const targets = (ids ?? [channelId]).map(bucket);
  return and(
    sql`${notifications.source}->>'channelId' = ${channelId}`,
    inArray(readKey, [
      bucket(typeof channelId === "string" ? `a:${channelId}` : sql`'a:' || ${channelId}`),
      ...targets,
    ]),
    ids ? inArray(answerThread, [sql`0`, ...targets.map((t) => sql`(${t} & ${answerMask})`)]) : undefined,
  );
}

/** What people (or an agent on its own) said to me in a conversation, read there like in the inbox. */
const SAID_HERE: NotificationKind[] = ["dm", "mention", "reaction"];

const instant = (t: Date | SQL) => (t instanceof Date ? sql`${t.toISOString()}::timestamptz` : t);

function readChanges(close: SQL, at: Date | SQL, now: Date | SQL) {
  return {
    doneAtExpr: sql`case when ${close} then ${instant(now)} else done_at end`,
    readAtExpr: sql`case when ${close} then read_at else ${instant(at)} end`,
  };
}

/** A task's mention may point to its home channel. Read it only in the conversation itself. */
function saidBy(at: Date | SQL, ids: (string | SQL)[] | null) {
  const thread = sql`${notifications.source}->>'threadId'`;
  const said = and(inArray(notifications.kind, SAID_HERE), ids ? inArray(thread, ids) : sql`${thread} is null`);
  const reply =
    ids &&
    and(
      eq(notifications.kind, "thread_reply"),
      inArray(
        sql`${notifications.groupKey}`,
        ids.map((id) => (typeof id === "string" ? `thread:${id}` : sql`'thread:' || ${id}`)),
      ),
    );
  return and(
    isNull(notifications.readAt),
    lte(notifications.updatedAt, at),
    sql`${notifications.source}->>'issueId' is null`,
    or(said, reply ?? undefined),
  );
}

// A removal only needs the ID and its delivery phase. Keep the full card for an upsert.
export type ReadEvent = NotificationView | { id: string; answer: boolean };

function readEvents(channelId: string | SQL) {
  return sql`returning case when done_at is null then json_build_object(
    'id', id, 'kind', kind, 'waiting', waiting, 'actors', actors, 'count', count, 'source', source, 'latest', latest,
    'readAt', read_at, 'doneAt', done_at, 'snoozedUntil', snoozed_until, 'createdAt', created_at, 'updatedAt', updated_at)
    else json_build_object('id', id, 'answer', kind = 'agent_reply' and (source->>'channelId' = ${channelId}) is true)
    end as event`;
}

/** Apply the inbox changes only if the read mark was authorized in this statement. */
export function markedInboxSql(
  channelId: string | SQL,
  change: ReturnType<typeof readWholeConversationSql>,
  events?: PubSub | boolean,
) {
  const { where, doneAtExpr, readAtExpr } = change;
  return sql`notif as (
    update ${notifications} set done_at = ${doneAtExpr}, read_at = ${readAtExpr}
    where exists (select 1 from mark) and (${where})
    ${events ? readEvents(channelId) : sql``}
  )`;
}

export const markedEventsSql = (events?: PubSub | boolean) =>
  events ? sql`, (select json_agg(event) from notif) as notifs` : sql``;

type ReadPlace<T = string> = { channelId: T; threadId?: T; threadIds?: string[]; closeAnswers?: boolean };

/** A batch comes from an earlier list, so even answers must have arrived by its cutoff. */
export function conversationReadSql(
  orgId: string | SQL,
  userId: string | SQL,
  place: ReadPlace<string | SQL>,
  at: Date | SQL,
  now: Date | SQL,
) {
  const ids = place.threadIds ?? (place.threadId ? [place.threadId] : null);
  const close =
    place.closeAnswers && ids
      ? and(
          sql`${notifications.kind} = 'agent_reply'`,
          inArray(sql`${notifications.source}->>'threadId'`, ids),
          place.threadIds ? lte(notifications.updatedAt, at) : undefined,
        )
      : undefined;
  const where = sql`org_id = ${orgId} and user_id = ${userId} and done_at is null and
    (${inConversation(place.channelId, ids)}) and (${or(close, saidBy(at, ids))})`;
  return { where, ...readChanges(sql`kind = 'agent_reply'`, at, now) };
}

export async function readConversationNotifications(
  deps: NotificationDeps,
  orgId: string,
  userId: string,
  place: ReadPlace,
  at: Date,
): Promise<number> {
  const { where, doneAtExpr, readAtExpr } = conversationReadSql(orgId, userId, place, at, nowOf(deps));
  const update = sql`update ${notifications} set done_at = ${doneAtExpr}, read_at = ${readAtExpr} where ${where}`;
  if (!deps.pubsub) {
    const [row] = rowsOf<{ n: number }>(
      await deps.db.execute(sql`with changed as (${update} returning 1) select count(*)::int as n from changed`),
    );
    return row?.n ?? 0;
  }
  const rows = rowsOf<{ event: ReadEvent }>(await deps.db.execute(sql`${update} ${readEvents(place.channelId)}`));
  await emitReadWholeConversation(
    deps,
    orgId,
    userId,
    place.channelId,
    rows.map((r) => r.event),
  );
  return rows.length;
}

/**
 * Reading a whole channel or DM (no thread), for one person, in one statement: an agent's answers there
 * (`agent_reply`, found by place, not group key: a long work's end files its reply under `work_end:<id>`) and what
 * the right hand wrote there by itself (`unaskedGroup`) are done, as `resolveNotifications` closes them; what else
 * was said to me there is read, as `readConversationNotifications` reads it. The same rows change the same way, and
 * their events go out in the same order: `removed` for the agent's answers, then for the right hand's rows, then
 * `upserted` for the rows read. The badge is told once, after all of them, where each of those three steps told it
 * after its own rows.
 */
export function readWholeConversationSql(
  orgId: string | SQL,
  userId: string | SQL,
  channelId: string | SQL,
  at: Date | SQL,
  now: Date | SQL,
  canonical = typeof channelId === "string" && UUID.test(channelId),
) {
  const here = inConversation(channelId, null);
  const key = typeof channelId === "string" ? unaskedGroup(channelId) : sql`'unasked:' || ${channelId} || ':'`;
  // "unasked:" + a UUID + ":". Only canonical keys have exactly 45 characters.
  const unasked = canonical
    ? sql`(group_key like 'unasked:%' and left(group_key,45) = ${key})`
    : sql`starts_with(group_key, ${key})`;
  const where = sql`org_id = ${orgId} and user_id = ${userId} and done_at is null and
    (${unasked} or (${here} and (kind = 'agent_reply' or (${saidBy(at, null)}))))`;
  return { where, ...readChanges(sql`(kind = 'agent_reply' or ${unasked})`, at, now) };
}

/** Publishes removal/upsert/count events for notifications updated by `readWholeConversation` / `markChannelRead`. */
export async function emitReadWholeConversation(
  deps: NotificationDeps,
  orgId: string,
  userId: string,
  channelId: string,
  rows: ReadEvent[],
) {
  const answers: string[] = [],
    others: string[] = [],
    cards: NotificationView[] = [];
  for (const r of rows) {
    if ("answer" in r) (r.answer ? answers : others).push(r.id);
    else if (r.doneAt !== null)
      (r.kind === "agent_reply" && r.source?.channelId === channelId ? answers : others).push(r.id);
    else cards.push(r);
  }
  for (const id of [...answers, ...others])
    await publishUserEvent(deps.pubsub, orgId, userId, { type: "notification.removed", id });
  for (const r of cards) {
    for (const key of ["readAt", "snoozedUntil", "createdAt", "updatedAt"] as const) {
      const value = r[key];
      if (value) r[key] = new Date(value).toISOString();
    }
    await publishUserEvent(deps.pubsub, orgId, userId, {
      type: "notification.upserted",
      notification: r,
      alert: false,
    });
  }
  if (rows.length) await publishCounts(deps, orgId, userId);
}

// ── Failures of one cause ─────────────────────────────────────────────────────

/**
 * Runs failing for one cause this close together (a signed-out account, a computer refusing turns) share one
 * `run_failed` row while it is open: "15 agents couldn't go on: the Claude account was disconnected".
 */
export const RUN_FAILED_GROUP_MS = 15 * 60_000;
/** How many runs a row lists (`count` goes on counting). */
const MAX_FAILURES = 100;

/** The runs a `run_failed` row stands for (a row from before `failures` stands for its own source). */
function failuresOf(r: Row): RunFailure[] {
  const l = r.latest as NotificationLatest;
  if (l.failures) return l.failures;
  const s = r.source as NotificationSource;
  return s.agentId && s.channelId && s.messageId
    ? [
        compact({
          key: r.groupKey,
          agentId: s.agentId,
          channelId: s.channelId,
          threadId: s.threadId,
          messageId: s.messageId,
          label: s.label,
        }),
      ]
    : [];
}

const hasFailure = (key: string) => sql`${notifications.latest}->'failures' @> ${JSON.stringify([{ key }])}::jsonb`;

async function publishRow(deps: NotificationDeps, row: Row) {
  await publishUserEvent(deps.pubsub, row.orgId, row.userId, {
    type: "notification.upserted",
    notification: notificationView(row),
  });
  await publishCounts(deps, row.orgId, row.userId);
}

/**
 * A run failed for `cause` (`latest.reason`, `latest.plan`): when the person has an open `run_failed` row already
 * listing it, nothing; when one of that cause moved within `RUN_FAILED_GROUP_MS`, it joins that row (unread again,
 * no push). False when it needs a row of its own. Call it under a lock on the person's failures, with the insert.
 */
export async function joinRunFailure(
  deps: NotificationDeps,
  orgId: string,
  userId: string,
  failure: RunFailure,
  cause: { reason: string; plan?: string },
): Promise<boolean> {
  caches.orgResources.delete(`${orgId}:runFailed`);
  const { db } = deps;
  const now = nowOf(deps);
  const mine = and(
    eq(notifications.orgId, orgId),
    eq(notifications.userId, userId),
    eq(notifications.kind, "run_failed"),
    isNull(notifications.doneAt),
  );
  const [listed] = await db
    .select({ id: notifications.id })
    .from(notifications)
    .where(and(mine, hasFailure(failure.key)))
    .limit(1);
  if (listed) return true;
  const [open] = await db
    .select()
    .from(notifications)
    .where(
      and(
        mine,
        sql`${notifications.latest}->>'reason' = ${cause.reason}`,
        sql`${notifications.latest}->>'plan' is not distinct from ${cause.plan ?? null}`,
        gt(notifications.updatedAt, new Date(now.getTime() - RUN_FAILED_GROUP_MS)),
      ),
    )
    .orderBy(desc(notifications.updatedAt))
    .limit(1);
  if (!open) return false;
  const before = failuresOf(open);
  if (before.some((f) => f.key === failure.key)) return true;
  const [row] = await db
    .update(notifications)
    .set({
      actors: mergeActors({ type: "agent", id: failure.agentId }, open.actors),
      count: sql`${notifications.count} + 1`,
      latest: { ...open.latest, failures: [...before, failure].slice(0, MAX_FAILURES) },
      readAt: null,
      updatedAt: now,
    })
    .where(eq(notifications.id, open.id))
    .returning();
  if (row) await publishRow(deps, row);
  return true;
}

/**
 * The agent's run in that conversation (`key`) ended well: it leaves every open `run_failed` row listing it, and a
 * row left with none is done. A row left with one reads as that one's again.
 */
export async function dropRunFailure(deps: NotificationDeps, orgId: string, key: string): Promise<void> {
  if (!(await mayHaveRows(deps.db, orgId, "runFailed"))) return;
  const open = and(eq(notifications.orgId, orgId), eq(notifications.kind, "run_failed"), isNull(notifications.doneAt));
  // A shared row keeps its creator's groupKey after the creator leaves it, so groupKey only names rows from before
  // `failures`.
  const candidates = await deps.db
    .select({ id: notifications.id, userId: notifications.userId })
    .from(notifications)
    .where(
      and(
        open,
        or(hasFailure(key), and(eq(notifications.groupKey, key), sql`${notifications.latest}->'failures' is null`)),
      ),
    );
  type DropEffect = { kind: "removed"; id: string; userId: string } | { kind: "upserted"; row: Row; userId: string };
  const byUser = new Map<string, DropEffect[]>();
  for (const c of candidates) {
    // Same lock as `notifyRunFailed`, so a join and a drop on one row never overwrite each other.
    // Only DB state mutations run inside the transaction so PubSub I/O and badge count queries never hold the lock.
    const effect = await deps.db.transaction(async (tx): Promise<DropEffect | null> => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`run-failed:${orgId}:${c.userId}`}))`);
      const [r] = await tx
        .select()
        .from(notifications)
        .where(and(open, eq(notifications.id, c.id)));
      if (!r) return null;
      const before = failuresOf(r);
      const rest = before.filter((f) => f.key !== key);
      if (rest.length === before.length) return null;
      const first = rest[0];
      if (!first) {
        const [removed] = await tx
          .update(notifications)
          .set({ doneAt: nowOf(deps) })
          .where(and(eq(notifications.orgId, orgId), isNull(notifications.doneAt), eq(notifications.id, r.id)))
          .returning({ id: notifications.id, userId: notifications.userId });
        return removed ? { kind: "removed", id: removed.id, userId: removed.userId } : null;
      }
      const { key: _, ...source } = first;
      const [row] = await tx
        .update(notifications)
        .set({
          actors: rest.reduce<NotificationActor[]>(
            (list, f) => mergeActors({ type: "agent", id: f.agentId }, list),
            [],
          ),
          count: Math.max(rest.length, r.count - 1),
          source,
          latest: { ...r.latest, failures: rest },
        })
        .where(eq(notifications.id, r.id))
        .returning();
      return row ? { kind: "upserted", row, userId: row.userId } : null;
    });
    if (!effect) continue;
    const list = byUser.get(effect.userId);
    if (list) list.push(effect);
    else byUser.set(effect.userId, [effect]);
  }
  if (!deps.pubsub || byUser.size === 0) return;
  const hasApprovals = await orgHasApprovals(deps.db, orgId);
  const users = [...byUser.entries()];
  const BATCH_SIZE = 20;
  for (let i = 0; i < users.length; i += BATCH_SIZE) {
    await Promise.all(
      users.slice(i, i + BATCH_SIZE).map(async ([userId, effects]) => {
        const [, counts] = await Promise.all([
          (async () => {
            for (const effect of effects) {
              if (effect.kind === "removed") {
                await publishUserEvent(deps.pubsub, orgId, userId, { type: "notification.removed", id: effect.id });
              } else {
                await publishUserEvent(deps.pubsub, orgId, userId, {
                  type: "notification.upserted",
                  notification: notificationView(effect.row),
                });
              }
            }
          })(),
          countsOf(deps.db, orgId, userId, nowOf(deps), hasApprovals).catch(() => null),
        ]);
        if (counts) {
          await publishUserEvent(deps.pubsub, orgId, userId, {
            type: "notification.counts",
            unread: counts.unread,
            waiting: counts.waiting,
          });
        }
      }),
    );
  }
}

/** A routine alert's place: where the message of the run that found it is. */
export type AlertPlace = Pick<NotificationSource, "channelId" | "threadId" | "messageId" | "dmId">;

/**
 * Where a routine's alerts open, changed with nothing said again (no badge, no push): a run that posted once more about
 * what is already open moves its rows to the new message (`groupKey`), and one whose channel a person lost (`channelId`)
 * keeps its words and loses the place (`place` null).
 */
export async function placeRoutineAlerts(
  deps: NotificationDeps,
  orgId: string,
  match: { userId: string; groupKey: string } | ChannelLeaver | readonly ChannelLeaver[],
  place: AlertPlace | null,
) {
  const kept = sql`${notifications.source} - 'channelId' - 'threadId' - 'messageId' - 'dmId'`;
  const rows = await deps.db
    .update(notifications)
    .set({ source: sql`(${kept}) || ${JSON.stringify(compact(place ?? {}))}::jsonb` })
    .where(
      and(
        eq(notifications.orgId, orgId),
        eq(notifications.kind, "routine_alert"),
        "groupKey" in match
          ? and(
              eq(notifications.userId, match.userId),
              eq(notifications.groupKey, match.groupKey),
              isNull(notifications.doneAt),
            )
          : leftChannel("userId" in match ? [match] : match, "notifications"),
      ),
    )
    .returning();
  for (const row of rows)
    if (!row.doneAt)
      await publishUserEvent(deps.pubsub, orgId, row.userId, {
        type: "notification.upserted",
        notification: notificationView(row),
        alert: false,
      });
}

/**
 * Access lost: a person's notifications from a channel they left go for good, snippets included. Approvals stay:
 * who is told is `notifiedIds` and who keeps one is who may decide it (`stillDecides`), not the channel. A routine's
 * alert stays too, without its place: it is the person's own (`notifyRoutineAlerts`) and opens as its own words.
 */
export async function clearChannelNotifications(
  deps: NotificationDeps,
  orgId: string,
  ...target: [userId: string, channelId: string] | [leavers: readonly ChannelLeaver[]]
): Promise<number> {
  const pairs = target.length === 2 ? [{ userId: target[0], channelId: target[1] }] : target[0];
  if (!pairs.length) return 0;
  await placeRoutineAlerts(deps, orgId, pairs, null);
  const rows = await deps.db
    .delete(notifications)
    .where(
      and(
        eq(notifications.orgId, orgId),
        leftChannel(pairs, "notifications"),
        ne(notifications.kind, "approval"),
        ne(notifications.kind, "routine_alert"),
      ),
    )
    .returning(recipientColumns);
  await publishRemoved(deps, rows);
  return rows.length;
}

/** A task is gone: everyone's notifications about it go too, live. */
export async function clearIssueNotifications(deps: NotificationDeps, orgId: string, issueIds: readonly string[]) {
  if (issueIds.length === 0) return;
  const rows = await deps.db
    .delete(notifications)
    .where(and(eq(notifications.orgId, orgId), inArray(sql`${notifications.source}->>'issueId'`, issueIds)))
    .returning(recipientColumns);
  await publishRemoved(deps, rows);
}

/**
 * A company's request is gone (the team deleted it, the person erased it, or the retention sweep took it): every
 * notice about it goes with it, wherever it lives, live. Erased for good, never merely resolved: what the notice said
 * about the company is not kept anywhere after the request it stood for. Named the company's request's own, apart from
 * `clearChannelNotifications` and `clearIssueNotifications`, so a call site reads which one it means.
 */
export async function clearCompanyNotifications(deps: BadgeDeps, requestIds: readonly string[]) {
  if (requestIds.length === 0) return;
  const rows = await deps.db
    .delete(notifications)
    .where(inArray(sql`${notifications.source}->>'companyRequestId'`, [...requestIds]))
    .returning(recipientColumns);
  await publishRemoved(deps, rows);
}

/**
 * A group's open notifications describe something else now (an approval card whose first waiting request was
 * decided): each person's row gets what `pick` says for them, in place (no new count, no push, same order), or
 * is resolved when `pick` has nothing left for them.
 */
export async function retargetNotifications(
  deps: NotificationDeps,
  orgId: string,
  groupKey: string,
  pick: (userId: string) => { source: Partial<NotificationSource>; latest: NotificationLatest } | null,
): Promise<void> {
  const open = await deps.db
    .select({
      id: notifications.id,
      userId: notifications.userId,
      source: notifications.source,
      latest: notifications.latest,
      version: sql<string>`${notifications}.xmin::text`,
    })
    .from(notifications)
    .where(and(eq(notifications.orgId, orgId), eq(notifications.groupKey, groupKey), isNull(notifications.doneAt)));
  if (!open.length) return;
  const changes = open.map(({ id: target, userId, source, latest, version }) => {
    const next = pick(userId);
    return {
      target,
      version,
      ...(next && { origin: { ...source, ...next.source }, news: compact({ ...latest, ...next.latest }) }),
    };
  });
  // Apply the decision only to the same open version. Another decision may
  // have closed or retargeted the card between selecting and writing.
  const rows = await deps.db
    .update(notifications)
    .set({
      source: sql`coalesce(v.origin,${notifications.source})`,
      latest: sql`coalesce(v.news,${notifications.latest})`,
      doneAt: sql`case when v.origin is null then ${nowOf(deps).toISOString()}::timestamptz end`,
    })
    .from(
      sql`jsonb_to_recordset(${JSON.stringify(changes)}::jsonb) v(target uuid,version text,origin jsonb,news jsonb)`,
    )
    .where(
      sql`${notifications.id}=v.target and ${notifications}.xmin::text=v.version and ${notifications.doneAt} is null`,
    )
    .returning({ row: notifications });
  if (!deps.pubsub) return;
  const done: Row[] = [];
  for (const { row } of rows) {
    if (row.doneAt) done.push(row);
    else
      await publishUserEvent(deps.pubsub, orgId, row.userId, {
        type: "notification.upserted",
        notification: notificationView(row),
      });
  }
  await publishRemoved(deps, done);
}

/**
 * A reminder: a group's open notifications come back unread and on top, `latest` patched, and go to the person's
 * devices once more (`push.send` keyed by `key`, so once per reminder). Rows done meanwhile stay done. `to`: only
 * these people's rows, and only the ones they have not read (who read it is not asked twice).
 */
export async function remindNotifications(
  deps: NotificationDeps,
  orgId: string,
  groupKey: string,
  latest: NotificationLatest,
  key: string,
  to?: string[],
): Promise<number> {
  if (to && to.length === 0) return 0;
  const now = nowOf(deps);
  const rows = await deps.db
    .update(notifications)
    .set({ readAt: null, updatedAt: now, latest: sql`${notifications.latest} || ${JSON.stringify(latest)}::jsonb` })
    .where(
      and(
        eq(notifications.orgId, orgId),
        eq(notifications.groupKey, groupKey),
        isNull(notifications.doneAt),
        to ? inArray(notifications.userId, to) : undefined,
        to ? isNull(notifications.readAt) : undefined,
      ),
    )
    .returning({ id: notifications.id, kind: notifications.kind });
  await deliverReminders(deps, rows, now, key);
  return rows.length;
}

/**
 * An open notification says something else now (what it lists changed): rewritten where it stands, with no push.
 * `unread`: it gained something the person has not seen, so it comes back unread and on top.
 */
export async function rewriteNotification(
  deps: NotificationDeps,
  id: string,
  next: { count: number; source: NotificationSource; latest: NotificationLatest; unread?: boolean },
): Promise<void> {
  const [row] = await deps.db
    .update(notifications)
    .set({
      count: next.count,
      source: compact(next.source) as Record<string, unknown>,
      latest: compact(next.latest) as Record<string, unknown>,
      ...(next.unread ? { readAt: null, updatedAt: nowOf(deps) } : {}),
    })
    .where(and(eq(notifications.id, id), isNull(notifications.doneAt)))
    .returning();
  if (row) await publishRow(deps, row);
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * Snoozed notifications whose time came (worker, every 30 s): back in the inbox on top and unread, as "Volto a avisar"
 * promised, so they reach the person as a new one does (the island and its sound, the desktop banner, one more push
 * keyed by this wake). An approval the person may no longer decide stays out.
 */
export async function wakeSnoozedNotifications(deps: NotificationDeps): Promise<number> {
  const now = nowOf(deps);
  const rows = await deps.db
    .update(notifications)
    // A reminder's count of what else waited (`still`) was that day's: the wake's push is this item's own.
    .set({ snoozedUntil: null, updatedAt: now, latest: sql`${notifications.latest} - 'still'` })
    .where(and(lte(notifications.snoozedUntil, now), isNull(notifications.doneAt)))
    .returning({ id: notifications.id, kind: notifications.kind });
  await deliverReminders(deps, rows, now);
  return rows.length;
}

/** A wake or reminder follows current workspace membership, approval authority and device choices. */
export async function deliverReminders(
  deps: NotificationDeps,
  changed: { id: string; kind: string }[],
  now: Date,
  key?: string | ReadonlyMap<string, string>,
) {
  if (!changed.length) return;
  const rows = await deps.db
    .select({
      row: notifications,
      prefs: organizationMembers.noticePrefs,
      allowed: changed.some((r) => r.kind === "approval")
        ? stillDecides(sql`${notifications.userId}`)
        : ne(notifications.kind, "approval"),
    })
    .from(notifications)
    .innerJoin(organizationMembers, notificationMember())
    .where(
      and(
        sql`${notifications.id}=any(${`{${changed.map((r) => r.id).join(",")}}`}::uuid[])`,
        isNull(notifications.doneAt),
      ),
    );
  const pushes: PushCandidate[] = [];
  for (const { row, prefs: stored, allowed } of rows) {
    if (!(allowed === true || allowed === "t") || (row.snoozedUntil && row.snoozedUntil > now)) continue;
    let r = row;
    if (key === undefined && row.readAt) {
      try {
        const [woken] = await deps.db
          .update(notifications)
          .set({ readAt: null })
          .where(and(eq(notifications.id, row.id), isNull(notifications.doneAt), isNull(notifications.snoozedUntil)))
          .returning();
        if (!woken) continue;
        r = woken;
      } catch (error) {
        if (!isUniqueViolation(error, "notifications_open_group")) throw error;
      }
    }
    const prefs = noticePrefsOf(stored);
    await publishUserEvent(deps.pubsub, r.orgId, r.userId, {
      type: "notification.upserted",
      notification: notificationView(r),
      alert: noticeOn(prefs, r.kind, r.waiting),
    });
    const suffix = typeof key === "string" ? key : (key?.get(r.id) ?? `woke:${now.getTime()}`);
    pushes.push({ row: r, prefs, dedupeKey: `push.send:${r.id}:${suffix}` });
  }
  await publishBadges(
    deps,
    rows.map((r) => r.row),
  );
  // A daily batch owns a transaction. A failed enqueue must release its receipts for retry.
  const queued = enqueuePushes(deps.db, pushes, now);
  if (typeof key === "object") await queued;
  else await queued.catch(() => false);
}

// ── Reading ───────────────────────────────────────────────────────────────────

/**
 * Rows the inbox may show: a `connector_tool_changed` row asks for a review that no longer exists, and a
 * `whatsapp_message` one only rings devices (WhatsApp keeps its own unread count, shown beside this one).
 */
const listed = notInArray(notifications.kind, [...UNLISTED_KINDS]);

/** An absent approval never grants access, including when a workspace has no approvals left. */
function openInbox(now: Date | SQL, userId?: string | SQL) {
  return and(
    listed,
    isNull(notifications.doneAt),
    or(isNull(notifications.snoozedUntil), lte(notifications.snoozedUntil, now)),
    userId === undefined ? undefined : stillDecides(userId),
  );
}

export function inboxVisible(orgId: string, userId: string, now: Date): SQL {
  return and(eq(notifications.orgId, orgId), eq(notifications.userId, userId), openInbox(now, userId)) as SQL;
}

function filterSql(filter: NotificationFilter): SQL | undefined {
  switch (filter) {
    case "mentions":
      return inArray(notifications.kind, [...MENTION_KINDS]);
    case "waiting":
      return eq(notifications.waiting, true);
    case "unread":
      return isNull(notifications.readAt);
    case "reactions":
      return eq(notifications.kind, "reaction");
    case "done":
      return undefined;
    default:
      return undefined;
  }
}

/** Marked done by the person, recently enough to list. */
function doneByMe(orgId: string, userId: string, now: Date): SQL {
  return and(
    listed,
    eq(notifications.orgId, orgId),
    eq(notifications.userId, userId),
    eq(notifications.doneByUser, true),
    gte(notifications.doneAt, new Date(now.getTime() - DONE_KEPT_MS)),
  ) as SQL;
}

/**
 * Opaque keyset cursor over `(waiting desc, updated_at desc, id desc)`; for "Concluídas", `(done_at desc, id desc)`
 * with a 0 in front.
 */
function decodeCursor(cursor: string): [number, string, string] {
  try {
    const [w, at, id] = JSON.parse(Buffer.from(cursor, "base64url").toString()) as [unknown, unknown, unknown];
    if (
      (w !== 0 && w !== 1) ||
      typeof id !== "string" ||
      !UUID.test(id) ||
      typeof at !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(?:\d{3})?Z$/.test(at) ||
      at.startsWith("0000") ||
      new Date(at).toISOString().slice(0, 23) !== at.slice(0, 23)
    )
      throw new Error("bad cursor");
    return [w, at, id];
  } catch {
    throw new ValidationError("Invalid cursor", "notifications.bad_cursor");
  }
}

const badgeColumns = {
  waiting: sql<number>`(count(*) filter (where ${notifications.waiting}))::int`,
  unread: sql<number>`(count(*) filter (where ${notifications.readAt} is null))::int`,
};

async function countsOf(db: Executor, orgId: string, userId: string, now: Date): Promise<NotificationCounts> {
  const [row] = await db
    .select({
      all: sql<number>`count(*)::int`,
      mentions: sql<number>`(count(*) filter (where ${inArray(notifications.kind, [...MENTION_KINDS])}))::int`,
      ...badgeColumns,
      reactions: sql<number>`(count(*) filter (where ${notifications.kind} = 'reaction'))::int`,
    })
    .from(notifications)
    .where(inboxVisible(orgId, userId, now));
  return {
    all: Number(row?.all ?? 0),
    mentions: Number(row?.mentions ?? 0),
    waiting: Number(row?.waiting ?? 0),
    unread: Number(row?.unread ?? 0),
    reactions: Number(row?.reactions ?? 0),
  };
}

/** The inbox: waiting first, then newest; with the counts of every filter (the same visible set). */
export async function listNotifications(
  deps: NotificationDeps,
  userId: string,
  orgId: string,
  options: { filter?: NotificationFilter; cursor?: string | null; limit?: number } = {},
): Promise<{ items: NotificationView[]; counts: NotificationCounts; nextCursor: string | null }> {
  const { db } = deps;
  await requirePermission(db, userId, orgId, "read");
  const now = nowOf(deps);
  const filter = options.filter ?? "all";
  if (!NOTIFICATION_FILTERS.includes(filter)) throw new ValidationError("Unknown filter");
  const limit = Math.max(1, Math.min(options.limit ?? 50, MAX_PAGE));
  const after = options.cursor ? decodeCursor(options.cursor) : null;
  const done = filter === "done";
  const at = done ? notifications.doneAt : notifications.updatedAt;
  // A JavaScript Date loses the last three digits and can skip the rest of the millisecond.
  const cursorAt = sql<string>`to_char(${at} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
  const older = after
    ? sql`(${done ? sql`` : sql`${notifications.waiting},`} ${at}, ${notifications.id})
    < (${done ? sql`` : sql`${after[0] === 1}::boolean,`} ${after[1]}::timestamptz, ${after[2]}::uuid)`
    : undefined;
  const [rows, counts] = await Promise.all([
    db
      .select({ row: notifications, cursorAt })
      .from(notifications)
      .where(and(done ? doneByMe(orgId, userId, now) : and(inboxVisible(orgId, userId, now), filterSql(filter)), older))
      .orderBy(...(done ? [] : [desc(notifications.waiting)]), desc(at), desc(notifications.id))
      .limit(limit + 1),
    countsOf(db, orgId, userId, now),
  ]);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const cursor = rows.length > limit && last ? [Number(!done && last.row.waiting), last.cursorAt, last.row.id] : null;
  return {
    items: page.map(({ row }) => notificationView(row)),
    counts,
    nextCursor: cursor ? Buffer.from(JSON.stringify(cursor)).toString("base64url") : null,
  };
}

/** The badge: unread and waiting, over the visible inbox. */
export async function notificationCounts(deps: NotificationDeps, userId: string, orgId: string) {
  await requirePermission(deps.db, userId, orgId, "read");
  const recipient = { orgId, userId };
  const counts = await badgesFor(deps.db, [recipient], nowOf(deps));
  return counts(recipient);
}

/**
 * Unread and waiting in every workspace the person reads, in one call: the apps list workspaces from several servers
 * with their unread counts, one request per server instead of one per workspace (ADR 0154).
 */
export async function notificationCountsByOrg(
  deps: NotificationDeps,
  userId: string,
): Promise<{ orgId: string; unread: number; waiting: number }[]> {
  const now = nowOf(deps);
  const memberships = (await listMemberships(deps.db, userId)).filter((m) => m.permissions.has("read"));
  const recipients = memberships.map(({ orgId }) => ({ orgId, userId }));
  const counts = await badgesFor(deps.db, recipients, now);
  return recipients.map((r) => ({ orgId: r.orgId, ...counts(r) }));
}

const recipientColumns = { id: notifications.id, orgId: notifications.orgId, userId: notifications.userId };
type Recipient = Pick<Row, "orgId" | "userId">;
type BadgeDeps = { db: Executor; pubsub?: PubSub; now?: () => Date };
// Workspace ids are UUIDs. A user id may itself contain separators.
const recipientKey = ({ orgId, userId }: Recipient) => `${orgId.toLowerCase()}:${userId}`;

function aggregateBadges(db: Executor, scope: SQL | undefined, now: Date | SQL, reader?: string | SQL) {
  return db
    .select({
      orgId: notifications.orgId,
      userId: notifications.userId,
      ...badgeColumns,
      approvals: sql<boolean>`bool_or(${notifications.kind}='approval')`,
    })
    .from(notifications)
    .where(and(scope, or(isNull(notifications.readAt), notifications.waiting), openInbox(now, reader)))
    .groupBy(notifications.orgId, notifications.userId);
}

const singleBadge = preparedFor((db) =>
  aggregateBadges(
    db,
    and(eq(notifications.orgId, sql.placeholder("orgId")), eq(notifications.userId, sql.placeholder("userId"))),
    sql`${sql.placeholder("now")}::timestamptz`,
  ).prepare("single_badge"),
);

/** Count each requested pair once. Restore empty inboxes explicitly, since GROUP BY omits them. */
async function badgesFor(db: Executor, recipients: Recipient[], now: Date) {
  const first = recipients[0];
  const empty = { unread: 0, waiting: 0 };
  if (!first) return () => empty;
  const oneUser = recipients.every((r) => r.userId === first.userId);
  const scope = () =>
    oneUser
      ? and(
          eq(notifications.userId, first.userId),
          inArray(
            notifications.orgId,
            recipients.map((r) => r.orgId),
          ),
        )
      : recipients.every((r) => r.orgId === first.orgId)
        ? and(
            eq(notifications.orgId, first.orgId),
            addressedTo(
              notifications.userId,
              recipients.map((r) => r.userId),
            ),
          )
        : sql`(${notifications.orgId},${notifications.userId}) in
      (select org, person from jsonb_to_recordset(${JSON.stringify(recipients.map((r) => ({ org: r.orgId, person: r.userId })))}::jsonb)
        as inboxes(org uuid, person text))`;
  // A single busy inbox usually has no approvals. Inspect the very same snapshot as the counts,
  // never infer access from a cached absence. Discard these totals if even one approval was present.
  const simple =
    oneUser && cachesEnabled()
      ? recipients.length === 1
        ? await singleBadge(db).execute({ orgId: first.orgId, userId: first.userId, now: now.toISOString() })
        : await aggregateBadges(db, scope(), now)
      : null;
  const rows =
    simple && !simple.some((r) => r.approvals)
      ? simple
      : await aggregateBadges(db, scope(), now, oneUser ? first.userId : sql`${notifications.userId}`);
  const byRecipient = new Map(
    rows.map((r) => [recipientKey(r), { unread: Number(r.unread), waiting: Number(r.waiting) }]),
  );
  return (r: Recipient) => byRecipient.get(recipientKey(r)) ?? empty;
}

async function publishBadges(deps: BadgeDeps, rows: Recipient[]) {
  if (!deps.pubsub || !rows.length) return;
  const people = [...new Map(rows.map((r) => [recipientKey(r), r])).values()];
  const counts = await badgesFor(deps.db, people, nowOf(deps)).catch(() => null);
  if (counts)
    for (const r of people)
      await publishUserEvent(deps.pubsub, r.orgId, r.userId, { type: "notification.counts", ...counts(r) });
}

export async function publishRemoved(deps: BadgeDeps, rows: Pick<Row, "orgId" | "userId" | "id">[]) {
  if (!deps.pubsub) return;
  for (const r of rows)
    await publishUserEvent(deps.pubsub, r.orgId, r.userId, { type: "notification.removed", id: r.id });
  await publishBadges(deps, rows);
}

const publishCounts = (deps: BadgeDeps, orgId: string, userId: string) => publishBadges(deps, [{ orgId, userId }]);

// ── The person's actions ──────────────────────────────────────────────────────

type InboxAction = { read: boolean } | { done: boolean } | { snoozedUntil: Date | null };

/** Read and done preserve the original timestamp, even when two devices act at once. */
async function actOnNotification(
  deps: NotificationDeps,
  userId: string,
  orgId: string,
  id: string,
  action: InboxAction,
) {
  const { db, pubsub } = deps;
  const now = nowOf(deps).toISOString();
  const readAt = sql`coalesce(read_at, ${now}::timestamptz)`;
  const set =
    "read" in action
      ? { readAt: action.read ? readAt : null }
      : "done" in action
        ? { doneAt: action.done ? sql`coalesce(done_at, ${now}::timestamptz)` : null, doneByUser: action.done }
        : action;
  // Only an approval needs the decision plan. Both writes check ownership and live membership.
  const scope = and(
    eq(notifications.id, id),
    eq(notifications.orgId, orgId),
    eq(notifications.userId, userId),
    workspaceReaderSql(orgId, userId),
  );
  const apply = async (access: SQL) => {
    const where = and(scope, access);
    const update = (patch: typeof set | { doneAt: null; doneByUser: false; readAt: SQL }) =>
      db.update(notifications).set(patch).where(where).returning();
    try {
      return (await update(set))[0];
    } catch (error) {
      // A newer unread row owns the group's slot. Restore as read, or leave an unread request unchanged.
      if (!isUniqueViolation(error, "notifications_open_group")) throw error;
      if ("done" in action && !action.done) return (await update({ doneAt: null, doneByUser: false, readAt }))[0];
      if ("read" in action && !action.read) return (await db.select().from(notifications).where(where))[0];
      throw error;
    }
  };
  const row = (await apply(ne(notifications.kind, "approval"))) ?? (await apply(stillDecides(userId)));
  if (!row) {
    await requirePermission(db, userId, orgId, "read");
    throw new NotFoundError("Notification not found");
  }
  if ("done" in action && action.done && row.kind === "routine_alert")
    await resolveNotifications(deps, row.orgId, { groupKey: row.groupKey, kind: "routine_alert" });
  const view = notificationView(row);
  // A person's own action, including an undo, is never a new alert.
  if (("done" in action && row.doneAt) || ("snoozedUntil" in action && action.snoozedUntil))
    await publishUserEvent(pubsub, row.orgId, userId, { type: "notification.removed", id: row.id });
  else if (!row.doneAt)
    await publishUserEvent(pubsub, row.orgId, userId, {
      type: "notification.upserted",
      notification: view,
      alert: false,
    });
  await publishCounts(deps, row.orgId, userId);
  return view;
}

export const markNotificationRead = (
  deps: NotificationDeps,
  userId: string,
  orgId: string,
  id: string,
  read: boolean,
) => actOnNotification(deps, userId, orgId, id, { read });

/** "Concluir" (out of the inbox, into "Concluídas") or its undo ("Mover de volta"). */
export const markNotificationDone = (
  deps: NotificationDeps,
  userId: string,
  orgId: string,
  id: string,
  done: boolean,
) => actOnNotification(deps, userId, orgId, id, { done });

/** "Lembrar depois": hidden until the date, or back silently on undo. */
export async function snoozeNotification(
  deps: NotificationDeps,
  userId: string,
  orgId: string,
  id: string,
  until: Date | null,
) {
  if (until !== null) {
    const delay = until.getTime() - nowOf(deps).getTime();
    if (Number.isNaN(delay)) throw new ValidationError("Invalid date", "notifications.bad_snooze");
    if (delay <= 0) throw new ValidationError("Pick a time in the future", "notifications.snooze_in_past");
    if (delay > MAX_SNOOZE_MS) throw new ValidationError("At most a year ahead", "notifications.snooze_too_far");
  }
  return actOnNotification(deps, userId, orgId, id, { snoozedUntil: until });
}

/** "Marcar tudo como lido" (in a filter): the ids changed, for the undo. */
export async function markAllNotificationsRead(
  deps: NotificationDeps,
  userId: string,
  orgId: string,
  filter: NotificationFilter = "all",
): Promise<{ ids: string[] }> {
  await requirePermission(deps.db, userId, orgId, "read");
  if (!NOTIFICATION_FILTERS.includes(filter)) throw new ValidationError("Unknown filter");
  // What is done is out of the inbox: nothing there to mark.
  if (filter === "done") return { ids: [] };
  const now = nowOf(deps);
  const rows = await deps.db
    .update(notifications)
    .set({ readAt: now })
    .where(and(inboxVisible(orgId, userId, now), filterSql(filter), isNull(notifications.readAt)))
    .returning({ id: notifications.id });
  if (rows.length > 0) await publishCounts(deps, orgId, userId);
  return { ids: rows.map((r) => r.id) };
}

/**
 * "Concluir todas" (in a filter): each row goes to "Concluídas" as with "Concluir". What waits on the person (an
 * approval, a question) stays until it is answered. The ids changed, for the undo (`markNotificationDone(…, false)`).
 */
export async function markAllNotificationsDone(
  deps: NotificationDeps,
  userId: string,
  orgId: string,
  filter: NotificationFilter = "all",
): Promise<{ ids: string[] }> {
  await requirePermission(deps.db, userId, orgId, "read");
  if (!NOTIFICATION_FILTERS.includes(filter)) throw new ValidationError("Unknown filter");
  if (filter === "done" || filter === "waiting") return { ids: [] };
  const now = nowOf(deps);
  const rows = await deps.db
    .update(notifications)
    .set({ doneAt: now, doneByUser: true })
    .where(and(inboxVisible(orgId, userId, now), filterSql(filter), eq(notifications.waiting, false)))
    .returning(recipientColumns);
  await publishRemoved(deps, rows);
  return { ids: rows.map((r) => r.id) };
}
