import { and, type Executor, eq, rowsOf, type SQL, schema, sql } from "@dougbot/db";
import { fromMeeting, runAuthorityById, UUID } from "./authority";
import { dashboardSeerSql } from "./dashboards/access";
import { boardReadersAmong } from "./kanban-access";
import { maySql } from "./permissions";
import { channelReaderSql, fileSeenSql, taskSeenSql } from "./task-access";

const { artifacts, channels, dashboards, issues, meetingSessions, organizationMembers } = schema;

/**
 * What an external call may hear or see of the workspace (docs/adr/doug-0238-meeting-live-assistant.md): only what the
 * person who sent the bot sees AND everyone who reads the session's conversation sees. The right hand itself reads
 * every conversation of its workspace, so without this a voice in the call would reach someone's DM.
 */
export interface MeetingScope {
  sessionId: string;
  channelId: string;
  /** Who sent the bot; null once they left the workspace: then nothing is shown. */
  sponsorId: string | null;
}

export const MEETING_SCOPE_REFUSAL =
  "Not available in this call: only what the person who sent the bot and everyone in this conversation can see is.";

/** The scope of a session; null when it is gone. */
export async function meetingScopeOfSession(
  db: Executor,
  orgId: string,
  sessionId: string | null | undefined,
): Promise<MeetingScope | null> {
  if (!sessionId || !UUID.test(sessionId)) return null;
  const [row] = await db
    .select({ channelId: meetingSessions.channelId, sponsorId: organizationMembers.userId })
    .from(meetingSessions)
    .leftJoin(
      organizationMembers,
      and(
        eq(organizationMembers.orgId, meetingSessions.orgId),
        eq(organizationMembers.userId, meetingSessions.requestedByUserId),
      ),
    )
    .where(and(eq(meetingSessions.orgId, orgId), eq(meetingSessions.id, sessionId)));
  return row ? { sessionId, channelId: row.channelId, sponsorId: row.sponsorId } : null;
}

/**
 * The scope a run's reads keep to when an external call's words feed it, else null (any other run reads as it always
 * did). A session that is gone shows nothing.
 */
export async function meetingScopeOf(ctx: {
  db: Executor;
  orgId: string;
  runId?: string | null;
}): Promise<MeetingScope | null> {
  if (!ctx.runId) return null;
  const authority = await runAuthorityById(ctx.db, ctx.orgId, ctx.runId);
  if (!fromMeeting(authority)) return null;
  const sessionId = authority.meetingSessionId ?? "";
  return (
    (await meetingScopeOfSession(ctx.db, ctx.orgId, sessionId)) ?? {
      sessionId,
      channelId: "00000000-0000-0000-0000-000000000000",
      sponsorId: null,
    }
  );
}

/** Whether the member `userId` reads the session's conversation: a public channel is everyone's. */
const hears = (scope: MeetingScope, userId: SQL) => sql`(${channelReaderSql(sql`${scope.channelId}::uuid`, userId)}
  or exists (select 1 from ${channels} hc where hc.id = ${scope.channelId}::uuid and hc.kind = 'channel'
    and hc.visibility = 'public'))`;

/** The sponsor sees the row, and so does every reader of the session's conversation. */
const seenByAll = (orgId: string, scope: MeetingScope, seen: (userId: SQL) => SQL) =>
  sql`${seen(sql`${scope.sponsorId}::text`)} and not exists (select 1 from ${organizationMembers} hm
    where hm.org_id = ${orgId}::uuid and ${hears(scope, sql`hm.user_id`)} and not ${seen(sql`hm.user_id`)})`;

const uuids = (ids: readonly string[]) =>
  sql`${`{${[...new Set(ids)].filter((id) => UUID.test(id)).join(",")}}`}::uuid[]`;
const idsOf = (rows: unknown) => new Set(rowsOf<{ id: string }>(rows as never).map((r) => r.id));

/** Of `ids`, the tasks the call may hear of. */
export async function tasksInMeeting(db: Executor, orgId: string, scope: MeetingScope, ids: readonly string[]) {
  if (!scope.sponsorId || ids.length === 0) return new Set<string>();
  return idsOf(
    await db.execute(sql`select mt.id from ${issues} mt where mt.org_id = ${orgId}::uuid and mt.id = any(${uuids(ids)})
      and ${seenByAll(orgId, scope, (user) => taskSeenSql("mt", user))}`),
  );
}

/** Of `ids`, the Drive files the call may see. */
export async function filesInMeeting(db: Executor, orgId: string, scope: MeetingScope, ids: readonly string[]) {
  if (!scope.sponsorId || ids.length === 0) return new Set<string>();
  return idsOf(
    await db.execute(sql`select ${artifacts}."id" from ${artifacts} where ${artifacts}."org_id" = ${orgId}::uuid
      and ${artifacts}."deleted_at" is null and ${artifacts}."id" = any(${uuids(ids)})
      and ${seenByAll(orgId, scope, (user) => fileSeenSql(user))}`),
  );
}

/** Of `ids`, the dashboards the call may see: a private one only where its owner alone reads the conversation. */
export async function dashboardsInMeeting(db: Executor, orgId: string, scope: MeetingScope, ids: readonly string[]) {
  if (!scope.sponsorId || ids.length === 0) return new Set<string>();
  const seen = (user: SQL) => sql`(${dashboardSeerSql("md", user, false)}
    or (md.deleted_at is null and md.kind = 'board' and md.audience = 'roles'
      and ${maySql(sql`md.org_id`, user, "administrator")}))`;
  return idsOf(
    await db.execute(sql`select md.id from ${dashboards} md where md.org_id = ${orgId}::uuid
      and md.id = any(${uuids(ids)}) and ${seenByAll(orgId, scope, seen)}`),
  );
}

/** Of `ids`, the boards the call may hear of. */
export async function boardsInMeeting(db: Executor, orgId: string, scope: MeetingScope, ids: readonly string[]) {
  const out = new Set<string>();
  if (!scope.sponsorId || ids.length === 0) return out;
  const readers = rowsOf<{ user_id: string }>(
    await db.execute(sql`select hm.user_id from ${organizationMembers} hm where hm.org_id = ${orgId}::uuid
      and ${hears(scope, sql`hm.user_id`)}`),
  ).map((r) => r.user_id);
  const needed = [...new Set([scope.sponsorId, ...readers])];
  for (const id of new Set(ids)) {
    if (UUID.test(id) && (await boardReadersAmong(db, id, needed)).length === needed.length) out.add(id);
  }
  return out;
}
