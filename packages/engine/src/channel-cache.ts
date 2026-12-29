import { and, asc, type Database, type Executor, eq, isNull, or, schema } from "@dougbot/db";
import { caches, cachesEnabled } from "./cache";
import type { ChannelOverride } from "./permissions";

const { agents, channelMembers, channelPermissionOverrides, channels, orgRoles, organizationMembers, users } = schema;

export interface CachedChannelMember {
  userId: string | null;
  userName: string | null;
  userHandle: string | null;
  agentId: string | null;
  agentName: string | null;
  agentHandle: string | null;
  agentRole: string | null;
}

export interface CachedChannelOverrideRow {
  channelId: string;
  userId: string | null;
  roleId: string | null;
  roleKind: string | null;
  allow: string[];
  deny: string[];
}

/** Channel row through the per-process cache (`orgId:channelId`). */
export function getChannelCached(db: Executor, orgId: string, channelId: string) {
  return caches.channels.getOrLoad(`${orgId}:${channelId}`, async () => {
    const [row] = await db
      .select()
      .from(channels)
      .where(and(eq(channels.id, channelId), eq(channels.orgId, orgId)));
    return row ?? null;
  }) as Promise<typeof channels.$inferSelect | null>;
}

/**
 * Active members of one channel (`orgId:channelId`, shared by `buildRunContext`, `requireChannelAccess`, `dmReads`,
 * and `activityAudience`). Invalidated on every channel membership and agent archive write.
 */
export function getChannelMembersCached(
  db: Database,
  orgId: string,
  channelId: string,
): Promise<CachedChannelMember[]> {
  return caches.channelMembers.getOrLoad(`${orgId}:${channelId}`, () =>
    db
      .select({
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
          eq(channelMembers.channelId, channelId),
          or(isNull(channelMembers.agentId), isNull(agents.archivedAt)),
        ),
      )
      .orderBy(asc(channelMembers.createdAt)),
  ) as Promise<CachedChannelMember[]>;
}

/** Per-channel permission overrides (`orgId:channelId`), invalidated on override and role writes. */
export function getChannelOverridesCached(
  db: Database,
  orgId: string,
  channelId: string,
): Promise<CachedChannelOverrideRow[]> {
  if (cachesEnabled()) {
    const direct = caches.channelOverrides.get(`${orgId}:${channelId}`) as CachedChannelOverrideRow[] | undefined;
    if (direct !== undefined) return Promise.resolve(direct);
    const orgAll = caches.channelOverrides.get(`${orgId}:all`);
    if (orgAll instanceof Map) {
      return Promise.resolve((orgAll.get(channelId) as CachedChannelOverrideRow[] | undefined) ?? []);
    }
  }
  return caches.channelOverrides.getOrLoad(`${orgId}:${channelId}`, () =>
    db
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
      .where(and(eq(channelPermissionOverrides.orgId, orgId), eq(channelPermissionOverrides.channelId, channelId))),
  ) as Promise<CachedChannelOverrideRow[]>;
}

/** All channel permission overrides of an org grouped by channel (`orgId:all`), for `listChannels`. */
export function getOrgChannelOverridesCached(
  db: Database,
  orgId: string,
): Promise<Map<string, CachedChannelOverrideRow[]>> {
  return caches.channelOverrides.getOrLoad(`${orgId}:all`, async () => {
    const rows = await db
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
      .where(eq(channelPermissionOverrides.orgId, orgId));
    const grouped = new Map<string, CachedChannelOverrideRow[]>();
    for (const r of rows) {
      const list = grouped.get(r.channelId);
      if (list) list.push(r);
      else grouped.set(r.channelId, [r]);
    }
    return grouped;
  }) as Promise<Map<string, CachedChannelOverrideRow[]>>;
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
