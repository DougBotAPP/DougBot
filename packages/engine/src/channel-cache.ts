import { and, asc, type Executor, eq, inArray, isNull, or, schema } from "@dougbot/db";
import { batchById } from "./batch-by-id";
import { cached, caches } from "./cache";
import { groupBy } from "./groups";
import type { ChannelOverride } from "./permissions";
import { UUID } from "./uuid";

const { agents, channelMembers, channelPermissionOverrides, channels, orgRoles, organizationMembers, users } = schema;

// Keep cache invalidation per channel even when parallel misses share a query.
// Leave noncanonical UUIDs to PostgreSQL in isolation so they cannot fail other reads.
function byChannel<T>(select: (db: Executor, orgId: string, ids: string[]) => Promise<T[]>, idOf: (row: T) => string) {
  const batch = batchById(async (db, orgId, _key, ids: string[]) =>
    groupBy(await select(db, orgId, [...new Set(ids)]), idOf),
  );
  return async (db: Executor, orgId: string, id: string) => {
    if (!UUID.test(id)) return select(db, orgId, [id]);
    const key = id.toLowerCase();
    return (await batch(db, orgId, "", key)).get(key) ?? [];
  };
}

const channelRows = byChannel(
  (db, orgId, ids) =>
    db
      .select()
      .from(channels)
      .where(and(eq(channels.orgId, orgId), inArray(channels.id, ids))),
  (c) => c.id,
);

/** Channel row through the per-process cache (`orgId:channelId`). */
export function getChannelCached(db: Executor, orgId: string, channelId: string) {
  return cached(
    db,
    caches.channels,
    `${orgId}:${channelId}`,
    async () => (await channelRows(db, orgId, channelId))[0] ?? null,
  );
}

const directoryRows = byChannel(
  (db, orgId, ids) =>
    db
      .select({
        channelId: channelMembers.channelId,
        userId: channelMembers.userId,
        userName: users.name,
        userHandle: organizationMembers.handle,
        agentId: agents.id,
        agentName: agents.name,
        agentHandle: agents.handle,
        agentRole: agents.role,
      })
      .from(channelMembers)
      .leftJoin(users, eq(users.id, channelMembers.userId))
      .leftJoin(
        organizationMembers,
        and(eq(organizationMembers.userId, channelMembers.userId), eq(organizationMembers.orgId, orgId)),
      )
      .leftJoin(agents, eq(agents.id, channelMembers.agentId))
      // An archived agent keeps its memberships, but nothing reaches it: never named as here.
      .where(
        and(
          eq(channelMembers.orgId, orgId),
          inArray(channelMembers.channelId, ids),
          or(isNull(channelMembers.agentId), isNull(agents.archivedAt)),
        ),
      )
      .orderBy(asc(channelMembers.createdAt)),
  (row) => row.channelId,
);

/**
 * Active members of one channel (`orgId:channelId`, shared by `buildRunContext`, `requireChannelAccess`,
 * and `activityAudience`). Invalidated on every channel membership and agent archive write.
 */
export function getChannelDirectory(db: Executor, orgId: string, channelId: string) {
  return cached(db, caches.channelMembers, `${orgId}:${channelId}`, async () => {
    const rows = await directoryRows(db, orgId, channelId);
    const members = rows.map(({ channelId: _, ...m }) => m);
    const userIds = new Set<string>();
    for (const m of members) if (m.userId !== null) userIds.add(m.userId);
    return { members, users: userIds as ReadonlySet<string> };
  });
}

export async function getChannelMembersCached(db: Executor, orgId: string, channelId: string) {
  return (await getChannelDirectory(db, orgId, channelId)).members;
}

function overrides(db: Executor, orgId: string, channelId?: string) {
  return db
    .select({
      channelId: channelPermissionOverrides.channelId,
      userId: channelPermissionOverrides.userId,
      roleId: channelPermissionOverrides.roleId,
      roleKind: orgRoles.kind,
      allow: channelPermissionOverrides.allow,
      deny: channelPermissionOverrides.deny,
    })
    .from(channelPermissionOverrides)
    .leftJoin(orgRoles, eq(orgRoles.id, channelPermissionOverrides.roleId))
    .where(
      and(
        eq(channelPermissionOverrides.orgId, orgId),
        channelId === undefined ? undefined : eq(channelPermissionOverrides.channelId, channelId),
      ),
    );
}

type CachedChannelOverrideRow = Awaited<ReturnType<typeof overrides>>[number];

export function getChannelOverridesCached(db: Executor, orgId: string, channelId: string) {
  return cached(db, caches.channelOverrides, `${orgId}:${channelId}`, () => overrides(db, orgId, channelId));
}

export function getOrgChannelOverridesCached(db: Executor, orgId: string) {
  return cached(db, caches.channelOverrides, `${orgId}:all`, async () => {
    const rows = await overrides(db, orgId);
    const grouped = new Map<string, CachedChannelOverrideRow[]>();
    for (const r of rows) {
      const list = grouped.get(r.channelId);
      if (list) list.push(r);
      else grouped.set(r.channelId, [r]);
    }
    return grouped;
  });
}

/** Filters cached channel override rows to those that apply to `userId` holding `roleIds`. */
export function overridesForMember(
  rows: readonly CachedChannelOverrideRow[] | undefined,
  userId: string,
  roleIds: ReadonlySet<string>,
): ChannelOverride[] {
  if (!rows || rows.length === 0) return [];
  const out: ChannelOverride[] = [];
  for (const o of rows) {
    if (o.userId !== null) {
      if (o.userId === userId) out.push({ target: "person", allow: o.allow, deny: o.deny });
    } else if (o.roleKind === "everyone") {
      out.push({ target: "everyone", allow: o.allow, deny: o.deny });
    } else if (o.roleId !== null && roleIds.has(o.roleId)) {
      out.push({ target: "role", allow: o.allow, deny: o.deny });
    }
  }
  return out;
}
