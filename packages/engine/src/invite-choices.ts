import { and, asc, type Executor, eq, inArray, isNull, schema, sql, textArray } from "@dougbot/db";
import { canTalkTo, speakerOf } from "./audience";
import { ValidationError } from "./errors";
import { getMembership } from "./organizations";
import { orderedIds } from "./positions";
import { SIDEBAR_PIN_LIMIT, sidebarViewOf } from "./sidebar-items";

const { agents, channels, channelMembers, organizationMembers } = schema;

/**
 * At most this many channels, and as many agents, go with one invitation or link (ADR 0184): checked for whoever gives
 * them when it is sent or made, and again when someone joins through it.
 */
export const INVITE_CHOICES_MAX = 20;

const DAY_MS = 86_400_000;
/** "Validade": how long a link made with choices works, from when it is made or edited. */
export const INVITE_LINK_TTLS = {
  "30m": 30 * 60_000,
  "1h": 3_600_000,
  "1d": DAY_MS,
  "7d": 7 * DAY_MS,
  "30d": 30 * DAY_MS,
  never: null,
} as const;
export type InviteLinkTtl = keyof typeof INVITE_LINK_TTLS;
export const INVITE_LINK_TTL_KEYS = Object.keys(INVITE_LINK_TTLS) as InviteLinkTtl[];
/** "Máximo de pessoas": the approvals a link takes. Null: no limit. */
export const INVITE_LINK_MAX_USES = [1, 5, 10, 25, 50, 100] as const;
/** "Não expira": a date far enough that every `expires_at > now` check still holds. */
export const INVITE_LINK_NEVER = new Date("9999-12-31T00:00:00.000Z");

export const neverExpires = (expiresAt: Date) => expiresAt.getTime() >= INVITE_LINK_NEVER.getTime();

/** When a link with `ttl` stops working, counted from `now`. */
export function linkExpiry(ttl: string, now: Date): Date {
  if (!Object.hasOwn(INVITE_LINK_TTLS, ttl)) {
    throw new ValidationError(
      "A link works for 30 minutes, 1 hour, 1, 7 or 30 days, or never ends",
      "invite_link.choice",
    );
  }
  const ms = INVITE_LINK_TTLS[ttl as InviteLinkTtl];
  return ms === null ? INVITE_LINK_NEVER : new Date(now.getTime() + ms);
}

/** A link's maximum as given: one of `INVITE_LINK_MAX_USES`, or null for no limit. */
export function linkMaxUses(max: number | null): number | null {
  if (max === null || (INVITE_LINK_MAX_USES as readonly number[]).includes(max)) return max;
  throw new ValidationError("A link takes 1, 5, 10, 25, 50 or 100 people, or no limit", "invite_link.choice");
}

/**
 * A link that took all the people it may (`max_uses`): asking (`join.link_full`) and approving
 * (`join.link_full_approval`) through it are refused.
 */
export const inviteLinkFull = (link: { maxUses: number | null; uses: number }) =>
  link.maxUses !== null && link.uses >= link.maxUses;

const unique = (ids: readonly string[]) => [...new Set(ids)];

/** Both the invitation page and the email picture four agents (ADR 0184).
 * Selected teammates lead in invitation order, then the oldest remaining ones. */
export const INVITE_AGENTS = 4;
export async function invitationTeam(db: Executor, orgId: string, first: readonly string[], count = false) {
  const selected = unique(first.map((id) => id.toLowerCase()));
  const place = selected.length === 1 ? sql`case when ${agents.id} = ${selected[0]} then 1 end` : sql`q.place`;
  const query = db
    .select({
      id: agents.id,
      name: agents.name,
      appearance: agents.appearance,
      handle: agents.handle,
      role: agents.role,
      chosen: selected.length ? sql<boolean>`${place} is not null` : sql<boolean>`false`,
      total: count ? sql<number>`count(*) over ()::int` : sql<number>`0`,
    })
    .from(agents);
  if (selected.length > 1) query.leftJoin(orderedIds(selected), sql`q.id=${agents.id}`);
  return query
    .where(and(eq(agents.orgId, orgId), isNull(agents.archivedAt), isNull(agents.builtin)))
    .orderBy(...(selected.length ? [place] : []), asc(agents.createdAt), asc(agents.id))
    .limit(INVITE_AGENTS);
}

type ChannelWhy = "archived" | "left" | "gone";

/**
 * Each channel's verdict for someone giving it, in `ids`' order: null when it may go with an invitation, else why not.
 * One of the workspace's channels (not a conversation, not deleted), not archived, and public, one they are in, or a
 * private one limited to one of `roleIds` (whoever gets that cargo may see and join it anyway, ADR 0125).
 */
async function channelVerdicts(
  db: Executor,
  giverId: string | null,
  orgId: string,
  ids: readonly string[],
  roleIds: readonly string[],
) {
  const wanted = unique(ids);
  if (wanted.length === 0) return [];
  // The giver's own row in each channel, joined: a subquery in a single-table select names its columns bare.
  const rows = await db
    .select({
      id: channels.id,
      name: channels.name,
      kind: channels.kind,
      visibility: channels.visibility,
      audienceRoleIds: channels.audienceRoleIds,
      archivedAt: channels.archivedAt,
      deletedAt: channels.deletedAt,
      member: channelMembers.userId,
    })
    .from(channels)
    .leftJoin(channelMembers, and(eq(channelMembers.channelId, channels.id), eq(channelMembers.userId, giverId ?? "")))
    .where(and(eq(channels.orgId, orgId), inArray(channels.id, wanted)));
  const byId = new Map(rows.map((r) => [r.id, r]));
  return wanted.map((id) => {
    const c = byId.get(id);
    const why: ChannelWhy | null =
      c?.kind !== "channel" || c.deletedAt
        ? "gone"
        : c.archivedAt
          ? "archived"
          : c.visibility === "public" || c.member !== null || c.audienceRoleIds.some((r) => roleIds.includes(r))
            ? null
            : "left";
    return { id, name: c && why !== "gone" ? c.name : null, why };
  });
}

/**
 * The channels an invitation adds someone to, besides `general` (ADR 0090, 0184), checked for whoever sends it: any
 * other id refuses it all (`invitation.channel`, naming the channel and `why`: `archived`, `left` or `gone`).
 * `roleIds`: the cargos it gives, whose own private channels may go with it.
 */
export async function invitableChannelIds(
  db: Executor,
  actorId: string,
  orgId: string,
  ids: readonly string[],
  roleIds: readonly string[] = [],
) {
  const verdicts = await channelVerdicts(db, actorId, orgId, ids, roleIds);
  const refused = verdicts.find((v) => v.why !== null);
  if (refused) {
    throw new ValidationError("One of these channels can't go with an invitation", "invitation.channel", {
      channelId: refused.id,
      name: refused.name,
      why: refused.why,
    });
  }
  return verdicts.map((v) => v.id);
}

/** The ones among `ids` that `giverId` may still give, the others left out (`invitableChannelIds`, never refusing). */
export async function stillInvitableChannelIds(
  db: Executor,
  giverId: string | null,
  orgId: string,
  ids: readonly string[],
  roleIds: readonly string[],
) {
  return (await channelVerdicts(db, giverId, orgId, ids, roleIds)).filter((v) => v.why === null).map((v) => v.id);
}

/** Adds the person to these channels, in the caller's transaction (ids checked by the caller). */
export async function joinChannels(tx: Executor, orgId: string, userId: string, channelIds: readonly string[]) {
  if (!channelIds.length) return;
  const channel =
    channelIds.length === 1 ? sql`${channelIds[0]}::uuid` : sql`unnest(${textArray(unique(channelIds))}::uuid[])`;
  await tx.execute(sql`insert into ${channelMembers} (org_id,channel_id,user_id)
    select ${orgId}::uuid, ${channel}, ${userId} on conflict do nothing`);
}

/** Preserve invitation order, skipping builtins. Only a new invitation rejects stale choices. */
async function namedAgents(db: Executor, orgId: string, ids: readonly string[], strict = false) {
  if (!ids.length) return [];
  const wanted = unique(ids);
  const rows = await db
    .select({
      id: agents.id,
      name: agents.name,
      archivedAt: agents.archivedAt,
      builtin: agents.builtin,
      ownerUserId: agents.ownerUserId,
    })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), inArray(agents.id, wanted)));
  const byId = new Map(rows.map((r) => [r.id, r]));
  return wanted.flatMap((id) => {
    const a = byId.get(id);
    if (a?.builtin) return [];
    if (a && !a.archivedAt) return [a];
    if (strict)
      throw new ValidationError("One of these agents can't go with an invitation", "invitation.agent", {
        agentId: id,
        name: a?.name ?? null,
        why: "gone",
      });
    return [];
  });
}

export async function invitableAgentIds(db: Executor, orgId: string, ids: readonly string[]) {
  return (await namedAgents(db, orgId, ids, true)).map((a) => a.id);
}

export async function stillInvitableAgentIds(db: Executor, orgId: string, ids: readonly string[]) {
  return (await namedAgents(db, orgId, ids)).map((a) => a.id);
}

/**
 * Someone who just joined starts with the agents an invitation or a link named (ADR 0184), in the joining transaction:
 * the ones still there become their sidebar's pinned agents (at most `SIDEBAR_PIN_LIMIT`), only while they have no
 * sidebar view of their own yet and their roles talk to agents.
 */
export async function startWith(tx: Executor, input: { orgId: string; userId: string; agentIds: readonly string[] }) {
  const { orgId, userId } = input;
  const rows = await namedAgents(tx, orgId, input.agentIds);
  if (rows.length === 0) return;
  const speaker = speakerOf(await getMembership(tx, userId, orgId));
  const pinned = rows.filter((a) => canTalkTo(a, userId, speaker)).map((a) => a.id);
  if (pinned.length > 0) {
    const items = organizationMembers.sidebarItems;
    const view = {
      ...sidebarViewOf(null),
      pins: { agents: pinned.slice(0, SIDEBAR_PIN_LIMIT), channels: [], people: [] },
    };
    await tx
      .update(organizationMembers)
      .set({ sidebarItems: sql`${items} || jsonb_build_object('view', ${JSON.stringify(view)}::jsonb)` })
      .where(
        and(
          eq(organizationMembers.orgId, orgId),
          eq(organizationMembers.userId, userId),
          isNull(sql`${items} -> 'view'`),
        ),
      );
  }
}
