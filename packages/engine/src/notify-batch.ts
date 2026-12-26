import { and, type Executor, eq, inArray, isNull, lte, notInArray, or, type SQL, schema, sql } from "@dougbot/db";
import { decidableBySql } from "./approvals";
import { markOrgResource } from "./cache";
import { publishUserEvent } from "./events";
import { type NoticePrefs, noticeOn, noticePrefsOf } from "./notice-prefs";
import {
  type NotificationActor,
  type NotificationDeps,
  type NotificationKind,
  type NotificationLatest,
  type NotificationSource,
  type NotificationView,
  notificationView,
} from "./notifications";

const { notifications, organizationMembers, outbox, pushDevices, userBlocks } = schema;

const CHUNK = 500;
const ALERT_PUSH_WITHIN_MS = 36 * 3600_000;
const LISTED = notInArray(notifications.kind, ["connector_tool_changed", "whatsapp_message"]);

/** Mirrors `pushWorthy` in `push.ts` without importing `push.ts` (avoids an ESM cycle with `notice-prefs.ts`). */
function isPushWorthy(
  row: Pick<typeof notifications.$inferSelect, "kind" | "waiting" | "readAt" | "doneAt" | "snoozedUntil" | "latest">,
  now: Date,
  prefs: NoticePrefs = {},
): boolean {
  if (!noticeOn(prefs, row.kind, row.waiting)) return false;
  if (row.kind === "routine_alert") {
    const due = row.latest && typeof row.latest === "object" ? (row.latest as { dueAt?: unknown }).dueAt : undefined;
    const at = typeof due === "string" ? Date.parse(due) : Number.NaN;
    if (!Number.isNaN(at) && at - now.getTime() > ALERT_PUSH_WITHIN_MS) return false;
  }
  if (row.readAt || row.doneAt) return false;
  return !(row.snoozedUntil && row.snoozedUntil.getTime() > now.getTime());
}

export interface BatchNotificationItem {
  orgId: string;
  userId: string;
  kind: NotificationKind;
  groupKey: string;
  waiting?: boolean;
  silent?: boolean;
  actor?: NotificationActor | null;
  source: NotificationSource;
  latest?: NotificationLatest;
}

/** Drops empty values so the stored JSON holds only what is set (mirrors `notifications.ts`). */
function compact<T extends object>(value: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined || v === null || v === "") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    out[k] = v;
  }
  return out;
}

function uuidTextPairsIn(colUuid: unknown, colText: unknown, pairs: readonly [string, string][]): SQL {
  return sql`(${colUuid}, ${colText}) in (${sql.join(
    pairs.map(([u, t]) => sql`(${u}::uuid, ${t}::text)`),
    sql`, `,
  )})`;
}

async function loadMemberPrefs(db: Executor, pairs: readonly [string, string][]): Promise<Map<string, unknown>> {
  const prefs = new Map<string, unknown>();
  if (pairs.length === 0) return prefs;
  const orgs = new Set(pairs.map(([o]) => o));
  if (orgs.size === 1) {
    const orgId = pairs[0]?.[0] as string;
    const users = pairs.map(([, u]) => u);
    for (let i = 0; i < users.length; i += CHUNK) {
      const rows = await db
        .select({ userId: organizationMembers.userId, prefs: organizationMembers.noticePrefs })
        .from(organizationMembers)
        .where(
          and(eq(organizationMembers.orgId, orgId), inArray(organizationMembers.userId, users.slice(i, i + CHUNK))),
        );
      for (const r of rows) prefs.set(`${orgId}\0${r.userId}`, r.prefs);
    }
    return prefs;
  }
  for (let i = 0; i < pairs.length; i += CHUNK) {
    const chunk = pairs.slice(i, i + CHUNK);
    const rows = await db
      .select({
        orgId: organizationMembers.orgId,
        userId: organizationMembers.userId,
        prefs: organizationMembers.noticePrefs,
      })
      .from(organizationMembers)
      .where(uuidTextPairsIn(organizationMembers.orgId, organizationMembers.userId, chunk));
    for (const r of rows) prefs.set(`${r.orgId}\0${r.userId}`, r.prefs);
  }
  return prefs;
}

async function loadBlockedTriples(db: Executor, triples: readonly [string, string, string][]): Promise<Set<string>> {
  const blocked = new Set<string>();
  if (triples.length === 0) return blocked;
  // Common case: single (orgId, actorId).
  const byActor = new Map<string, { orgId: string; actorId: string; blockers: string[] }>();
  for (const [orgId, actorId, blockerId] of triples) {
    const key = `${orgId}\0${actorId}`;
    let entry = byActor.get(key);
    if (!entry) {
      entry = { orgId, actorId, blockers: [] };
      byActor.set(key, entry);
    }
    entry.blockers.push(blockerId);
  }
  if (byActor.size === 1) {
    const only = [...byActor.values()][0] as { orgId: string; actorId: string; blockers: string[] };
    const uniqueBlockers = [...new Set(only.blockers)];
    for (let i = 0; i < uniqueBlockers.length; i += CHUNK) {
      const rows = await db
        .select({ blocker: userBlocks.blockerUserId })
        .from(userBlocks)
        .where(
          and(
            eq(userBlocks.orgId, only.orgId),
            eq(userBlocks.blockedUserId, only.actorId),
            inArray(userBlocks.blockerUserId, uniqueBlockers.slice(i, i + CHUNK)),
          ),
        );
      for (const r of rows) blocked.add(`${only.orgId}\0${only.actorId}\0${r.blocker}`);
    }
    return blocked;
  }
  for (let i = 0; i < triples.length; i += CHUNK) {
    const chunk = triples.slice(i, i + CHUNK);
    const rows = await db
      .select({
        orgId: userBlocks.orgId,
        blocked: userBlocks.blockedUserId,
        blocker: userBlocks.blockerUserId,
      })
      .from(userBlocks)
      .where(
        sql`(${userBlocks.orgId}, ${userBlocks.blockedUserId}, ${userBlocks.blockerUserId}) in (${sql.join(
          chunk.map(([o, a, b]) => sql`(${o}::uuid, ${a}::text, ${b}::text)`),
          sql`, `,
        )})`,
      );
    for (const r of rows) blocked.add(`${r.orgId}\0${r.blocked}\0${r.blocker}`);
  }
  return blocked;
}

async function loadExistingGroups(db: Executor, orgGroupPairs: readonly [string, string][]): Promise<Set<string>> {
  const seen = new Set<string>();
  if (orgGroupPairs.length === 0) return seen;
  const orgs = new Set(orgGroupPairs.map(([o]) => o));
  if (orgs.size === 1) {
    const orgId = orgGroupPairs[0]?.[0] as string;
    const keys = [...new Set(orgGroupPairs.map(([, k]) => k))];
    for (let i = 0; i < keys.length; i += CHUNK) {
      const rows = await db
        .select({ userId: notifications.userId, groupKey: notifications.groupKey })
        .from(notifications)
        .where(and(eq(notifications.orgId, orgId), inArray(notifications.groupKey, keys.slice(i, i + CHUNK))));
      for (const r of rows) seen.add(`${orgId}\0${r.userId}\0${r.groupKey}`);
    }
    return seen;
  }
  for (let i = 0; i < orgGroupPairs.length; i += CHUNK) {
    const chunk = orgGroupPairs.slice(i, i + CHUNK);
    const rows = await db
      .select({ orgId: notifications.orgId, userId: notifications.userId, groupKey: notifications.groupKey })
      .from(notifications)
      .where(uuidTextPairsIn(notifications.orgId, notifications.groupKey, chunk));
    for (const r of rows) seen.add(`${r.orgId}\0${r.userId}\0${r.groupKey}`);
  }
  return seen;
}

async function publishGroupedCounts(
  deps: NotificationDeps,
  pairs: readonly [string, string][],
  now: Date,
): Promise<void> {
  if (!deps.pubsub || pairs.length === 0) return;
  const counts = new Map<string, { unread: number; waiting: number; approvalRows: number }>();
  const orgs = new Set(pairs.map(([o]) => o));
  const baseWhere = and(
    LISTED,
    isNull(notifications.doneAt),
    or(isNull(notifications.snoozedUntil), lte(notifications.snoozedUntil, now)),
  );
  const selectFields = {
    orgId: notifications.orgId,
    userId: notifications.userId,
    waiting: sql<number>`(count(*) filter (where ${notifications.kind} <> 'approval' and ${notifications.waiting}))::int`,
    unread: sql<number>`(count(*) filter (where ${notifications.kind} <> 'approval' and ${notifications.readAt} is null))::int`,
    approvalRows: sql<number>`(count(*) filter (where ${notifications.kind} = 'approval'))::int`,
  };
  if (orgs.size === 1) {
    const orgId = pairs[0]?.[0] as string;
    const users = pairs.map(([, u]) => u);
    for (let i = 0; i < users.length; i += CHUNK) {
      const rows = await deps.db
        .select(selectFields)
        .from(notifications)
        .where(and(baseWhere, eq(notifications.orgId, orgId), inArray(notifications.userId, users.slice(i, i + CHUNK))))
        .groupBy(notifications.orgId, notifications.userId);
      for (const r of rows) {
        counts.set(`${r.orgId}\0${r.userId}`, {
          unread: Number(r.unread ?? 0),
          waiting: Number(r.waiting ?? 0),
          approvalRows: Number(r.approvalRows ?? 0),
        });
      }
    }
  } else {
    for (let i = 0; i < pairs.length; i += CHUNK) {
      const rows = await deps.db
        .select(selectFields)
        .from(notifications)
        .where(and(baseWhere, uuidTextPairsIn(notifications.orgId, notifications.userId, pairs.slice(i, i + CHUNK))))
        .groupBy(notifications.orgId, notifications.userId);
      for (const r of rows) {
        counts.set(`${r.orgId}\0${r.userId}`, {
          unread: Number(r.unread ?? 0),
          waiting: Number(r.waiting ?? 0),
          approvalRows: Number(r.approvalRows ?? 0),
        });
      }
    }
  }
  for (const [orgId, userId] of pairs) {
    const entry = counts.get(`${orgId}\0${userId}`) ?? { unread: 0, waiting: 0, approvalRows: 0 };
    let unread = entry.unread;
    let waiting = entry.waiting;
    // Only when a recipient actually has open approval notifications do we run the per-user `decidableBySql` check.
    if (entry.approvalRows > 0) {
      const [appRow] = await deps.db
        .select({
          waiting: sql<number>`(count(*) filter (where ${notifications.waiting}))::int`,
          unread: sql<number>`(count(*) filter (where ${notifications.readAt} is null))::int`,
        })
        .from(notifications)
        .where(
          and(
            eq(notifications.orgId, orgId),
            eq(notifications.userId, userId),
            eq(notifications.kind, "approval"),
            isNull(notifications.doneAt),
            or(isNull(notifications.snoozedUntil), lte(notifications.snoozedUntil, now)),
            sql`exists (select 1 from ${schema.approvals} where ${schema.approvals.orgId} = ${orgId}
              and ${schema.approvals.id} = (${notifications.source}->>'approvalId')::uuid and ${decidableBySql(userId)})`,
          ),
        );
      unread += Number(appRow?.unread ?? 0);
      waiting += Number(appRow?.waiting ?? 0);
    }
    await publishUserEvent(deps.pubsub, orgId, userId, {
      type: "notification.counts",
      unread,
      waiting,
    });
  }
}

/**
 * Bulk-inserts one-off (non-merging) notifications with full parity to `notify()`:
 * drops self-notifications, respects user blocks and workspace membership, enforces
 * one-row-per-(org, user, groupKey) idempotency, enqueues `push.send` for non-silent
 * push-worthy items whose recipient has a device, and publishes `notification.upserted`
 * plus grouped `notification.counts` via `deps.pubsub`.
 */
export async function insertNotificationsBatch(
  deps: NotificationDeps,
  rawItems: readonly BatchNotificationItem[],
): Promise<NotificationView[]> {
  if (rawItems.length === 0) return [];
  const now = deps.now?.() ?? new Date();

  // Deduplicate by (orgId, userId, groupKey) and drop self-notifications.
  const deduped = new Map<string, BatchNotificationItem>();
  for (const item of rawItems) {
    if (!item.userId) continue;
    if (item.actor?.type === "user" && item.actor.id === item.userId) continue;
    const key = `${item.orgId}\0${item.userId}\0${item.groupKey}`;
    if (!deduped.has(key)) deduped.set(key, item);
  }
  if (deduped.size === 0) return [];

  let candidates = [...deduped.values()];

  // Block checks for user actors.
  const blockTriples: [string, string, string][] = [];
  for (const item of candidates) {
    if (item.actor?.type === "user") blockTriples.push([item.orgId, item.actor.id, item.userId]);
  }
  if (blockTriples.length > 0) {
    const blocked = await loadBlockedTriples(deps.db, blockTriples);
    if (blocked.size > 0) {
      candidates = candidates.filter(
        (item) => !(item.actor?.type === "user" && blocked.has(`${item.orgId}\0${item.actor.id}\0${item.userId}`)),
      );
    }
  }
  if (candidates.length === 0) return [];

  // Org membership + notice preferences.
  const memberPairMap = new Map<string, [string, string]>();
  for (const item of candidates) memberPairMap.set(`${item.orgId}\0${item.userId}`, [item.orgId, item.userId]);
  const memberPrefs = await loadMemberPrefs(deps.db, [...memberPairMap.values()]);
  candidates = candidates.filter((item) => memberPrefs.has(`${item.orgId}\0${item.userId}`));
  if (candidates.length === 0) return [];

  // Idempotency for non-merging kinds (includes read/done rows, not only the partial unique index).
  const groupPairMap = new Map<string, [string, string]>();
  for (const item of candidates) groupPairMap.set(`${item.orgId}\0${item.groupKey}`, [item.orgId, item.groupKey]);
  const existing = await loadExistingGroups(deps.db, [...groupPairMap.values()]);
  candidates = candidates.filter((item) => !existing.has(`${item.orgId}\0${item.userId}\0${item.groupKey}`));
  if (candidates.length === 0) return [];

  const itemByKey = new Map<string, BatchNotificationItem>();
  for (const item of candidates) itemByKey.set(`${item.orgId}\0${item.userId}\0${item.groupKey}`, item);

  const inserted: (typeof notifications.$inferSelect)[] = [];
  for (let i = 0; i < candidates.length; i += CHUNK) {
    const chunk = candidates.slice(i, i + CHUNK);
    const rows = await deps.db
      .insert(notifications)
      .values(
        chunk.map((item) => ({
          orgId: item.orgId,
          userId: item.userId,
          kind: item.kind,
          waiting: item.waiting ?? false,
          groupKey: item.groupKey,
          actors: item.actor ? [item.actor] : [],
          count: 1,
          source: compact(item.source),
          latest: compact(item.latest ?? {}),
          createdAt: now,
          updatedAt: now,
        })),
      )
      .onConflictDoNothing()
      .returning();
    for (const r of rows) inserted.push(r);
  }
  if (inserted.length === 0) return [];

  const waitingOrgs = new Set<string>();
  const pushCandidates: (typeof notifications.$inferSelect)[] = [];
  const views: NotificationView[] = [];
  const affectedPairs = new Map<string, [string, string]>();

  for (const row of inserted) {
    const key = `${row.orgId}\0${row.userId}\0${row.groupKey}`;
    const item = itemByKey.get(key);
    if (row.waiting) waitingOrgs.add(row.orgId);
    const view = notificationView(row);
    views.push(view);
    const prefs = noticePrefsOf(memberPrefs.get(`${row.orgId}\0${row.userId}`));
    const silent = item?.silent === true;
    const snoozed = row.snoozedUntil && row.snoozedUntil.getTime() > now.getTime();
    if (deps.pubsub && !snoozed) {
      await publishUserEvent(deps.pubsub, row.orgId, row.userId, {
        type: "notification.upserted",
        notification: view,
        alert: !silent && noticeOn(prefs, row.kind, row.waiting),
      });
    }
    affectedPairs.set(`${row.orgId}\0${row.userId}`, [row.orgId, row.userId]);
    if (!silent && isPushWorthy(row, now, prefs)) pushCandidates.push(row);
  }

  for (const orgId of waitingOrgs) markOrgResource(orgId, "waitingNotifications");

  if (pushCandidates.length > 0) {
    const pushUserIds = [...new Set(pushCandidates.map((r) => r.userId))];
    const deviceUsers = new Set<string>();
    for (let i = 0; i < pushUserIds.length; i += CHUNK) {
      const rows = await deps.db
        .selectDistinct({ userId: pushDevices.userId })
        .from(pushDevices)
        .where(inArray(pushDevices.userId, pushUserIds.slice(i, i + CHUNK)));
      for (const r of rows) deviceUsers.add(r.userId);
    }
    const toPush = pushCandidates.filter((r) => deviceUsers.has(r.userId));
    if (toPush.length > 0) {
      const pushAt = new Date();
      for (let i = 0; i < toPush.length; i += CHUNK) {
        await deps.db
          .insert(outbox)
          .values(
            toPush.slice(i, i + CHUNK).map((r) => ({
              orgId: r.orgId,
              kind: "push.send",
              payload: { notificationId: r.id },
              dedupeKey: `push.send:${r.id}`,
              nextAttemptAt: pushAt,
              maxAttempts: 4,
            })),
          )
          .onConflictDoNothing();
      }
    }
  }

  if (deps.pubsub) {
    await publishGroupedCounts(deps, [...affectedPairs.values()], now).catch(() => {});
  }

  return views;
}
