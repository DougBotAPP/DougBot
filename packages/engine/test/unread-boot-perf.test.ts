import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { and, type Database, eq, rowsOf, type SQL, schema, sql, tracingLogger } from "@dougbot/db";
import {
  addChannelMember,
  archiveChannel,
  archiveThread,
  closeThread,
  countUnreadThreads,
  countWaitingThreads,
  createChannel,
  createThreadFromRange,
  enableCaches,
  insertMessage,
  listChannels,
  listDms,
  listMembers,
  listThreads,
  MAX_CHANNEL_UNREAD,
  MAX_THREAD_UNREAD,
  markChannelRead,
  markThreadRead,
  moveContextIntoThread,
  openDm,
  PLACE_KEPT_MS,
  postPersonMessage,
  removeChannelMember,
  setChannelMuted,
  setThreadFollow,
} from "../src";
import { decidableBySql } from "../src/approvals";
import { followsThreadSql, threadReadAtSql } from "../src/follows";
import { landedAfterSql } from "../src/message-place";
import { quietNoticeSql, silentAutoWorkSql } from "../src/notices";
import { addMember, type Fixture, setup } from "./fixtures";

/**
 * Parity and query-plan regressions for unread counts, sidebar listings, and thread queries:
 * covers follow/unfollow rules, retroactive UUIDv7 landing, moved context messages, quiet/silent notices,
 * soft-deletes, archived/left channels, DMs, muted channels, caps, filter tabs, pagination, and EXPLAIN plans.
 */

let f: Fixture;
afterEach(async () => {
  enableCaches(false);
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const deps = () => ({ db: f.db, pubsub: f.pubsub });
const nextMs = () => Bun.sleep(2);

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) throw new Error(`Missing expected ${label}`);
  return value;
}

/** Builds a UUIDv7 whose embedded millisecond timestamp is `ms` (for deterministic retroactive landing edges). */
function uuidV7At(ms: number): string {
  const hex = Math.max(0, Math.floor(ms)).toString(16).padStart(12, "0");
  const rand = crypto.randomUUID().replaceAll("-", "");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7${rand.slice(13, 16)}-8${rand.slice(17, 20)}-${rand.slice(20, 32)}`;
}

// ── Reference SQL oracles (pre-optimization row-by-row semantics) ─────────────

function oracleUnreadReplySql(orgId: string, userId: string, root: SQL, joinedAt: SQL): SQL {
  return sql`ur.org_id = ${orgId}::uuid and ur.thread_id = ${root} and ur.deleted_at is null
    and (ur.author_user_id is null or ur.author_user_id <> ${userId})
    and not ${quietNoticeSql(sql`ur.meta`)} and ur.meta->>'mediaAfter' is null and ur.meta->>'workUpdate' is null
    and not ${silentAutoWorkSql(sql`ur.meta`)}
    and ${landedAfterSql({ createdAt: sql`ur.created_at`, id: sql`ur.id` }, sql`greatest(${joinedAt}, ${threadReadAtSql(userId, root)})`)}
    and not exists (select 1 from ${schema.threads} mt where mt.org_id = ${orgId}::uuid and mt.root_message_id = ${root}
      and ur.id = any(mt.context_moved_message_ids))`;
}

async function oracleCountUnreadThreads(db: Database, userId: string, orgId: string): Promise<number> {
  const [row] = rowsOf<{ n: number | string }>(
    await db.execute(sql`select count(*)::int as n from (
      select distinct ur.thread_id from ${schema.channelMembers} cm
      join ${schema.channels} c on c.id = cm.channel_id and c.org_id = ${orgId}::uuid and c.archived_at is null
        and c.kind in ('channel', 'dm')
      join ${schema.messages} ur on ur.channel_id = c.id
        and ${oracleUnreadReplySql(orgId, userId, sql`ur.thread_id`, sql`cm.created_at`)}
      where cm.org_id = ${orgId}::uuid and cm.user_id = ${userId}
        and ${followsThreadSql(orgId, userId, sql`ur.thread_id`)}
      limit ${MAX_THREAD_UNREAD}
    ) x`),
  );
  return Number(row?.n ?? 0);
}

async function oracleCountWaitingThreads(db: Database, userId: string, orgId: string): Promise<number> {
  const took = sql`(exists (select 1 from ${schema.messages} pr where pr.org_id = ${orgId}::uuid
      and pr.id = aq.thread_id and pr.author_user_id = ${userId})
    or exists (select 1 from ${schema.messages} pm where pm.org_id = ${orgId}::uuid and pm.thread_id = aq.thread_id
      and pm.author_user_id = ${userId} and pm.deleted_at is null))`;
  const [row] = rowsOf<{ n: number | string }>(
    await db.execute(sql`with visible as (
        select c.id, cm.created_at as joined_at from ${schema.channelMembers} cm
        join ${schema.channels} c on c.id = cm.channel_id and c.org_id = ${orgId}::uuid and c.archived_at is null
          and c.kind in ('channel', 'dm')
        where cm.org_id = ${orgId}::uuid and cm.user_id = ${userId}
      ), waiting as (
        select aq.thread_id as root_id from ${schema.agentQuestions} aq
        where aq.org_id = ${orgId}::uuid and aq.status = 'open' and aq.expires_at > now() and aq.thread_id is not null
          and aq.channel_id in (select id from visible)
          and (aq.requested_for_user_id = ${userId} or (aq.requested_for_user_id is null and ${took}))
        union
        select ${schema.approvals.threadRootId} from ${schema.approvals}
        where ${schema.approvals.orgId} = ${orgId}::uuid and ${schema.approvals.status} = 'pending'
          and ${schema.approvals.threadRootId} is not null and ${decidableBySql(userId)}
        union
        select ur.thread_id from visible v
        join ${schema.messages} ur on ur.channel_id = v.id and ${userId} = any(ur.mentioned_user_ids)
          and ${oracleUnreadReplySql(orgId, userId, sql`ur.thread_id`, sql`v.joined_at`)}
      )
      select count(*)::int as n from (select w.root_id from waiting w
        join ${schema.messages} root on root.id = w.root_id and root.org_id = ${orgId}::uuid and root.thread_id is null
          and root.deleted_at is null
        join visible v on v.id = root.channel_id
        left join ${schema.threads} t on t.org_id = ${orgId}::uuid and t.root_message_id = root.id
        where coalesce(t.state, 'open') <> 'archived'
          and not exists (select 1 from ${schema.missions} mi where mi.org_id = ${orgId}::uuid
            and mi.thread_root_id = root.id)
        limit ${MAX_THREAD_UNREAD}) x`),
  );
  return Number(row?.n ?? 0);
}

async function oracleChannelUnreads(
  db: Database,
  userId: string,
  orgId: string,
): Promise<Map<string, { unreadCount: number; mentionCount: number }>> {
  const u = { createdAt: sql`u.created_at`, id: sql`u.id` };
  const unread = sql`cm.id is not null and u.org_id = ${orgId}::uuid and u.channel_id = c.id and u.deleted_at is null
    and ${landedAfterSql(u, sql`coalesce(cr.last_read_at, cm.created_at)`)}
    and (u.author_user_id is null or u.author_user_id <> ${userId})
    and not ${quietNoticeSql(sql`u.meta`)}
    and (u.thread_id is null or ((${userId} = any(u.mentioned_user_ids)
        or ${followsThreadSql(orgId, userId, sql`u.thread_id`)})
      and ${landedAfterSql(u, threadReadAtSql(userId, sql`u.thread_id`))}))
    and u.meta->>'mediaAfter' is null
    and not ${silentAutoWorkSql(sql`u.meta`)}`;
  const rows = rowsOf<{ id: string; n: number | string; m: number | string }>(
    await db.execute(sql`select c.id,
        (select count(*)::int from (select 1 from ${schema.messages} u where ${unread} limit ${MAX_CHANNEL_UNREAD}) x) as n,
        (select count(*)::int from (select 1 from ${schema.messages} u where ${unread} and ${userId} = any(u.mentioned_user_ids) limit ${MAX_CHANNEL_UNREAD}) y) as m
      from ${schema.channels} c
      left join ${schema.channelMembers} cm on cm.org_id = c.org_id and cm.channel_id = c.id and cm.user_id = ${userId}
      left join ${schema.channelReads} cr on cr.channel_id = c.id and cr.user_id = ${userId}
      where c.org_id = ${orgId}::uuid and c.archived_at is null and c.kind = 'channel'`),
  );
  return new Map(rows.map((r) => [r.id, { unreadCount: Number(r.n), mentionCount: Number(r.m) }]));
}

async function oracleDmUnreads(db: Database, userId: string, orgId: string): Promise<Map<string, number>> {
  const u = { createdAt: sql`u.created_at`, id: sql`u.id` };
  const rows = rowsOf<{ id: string; n: number | string }>(
    await db.execute(sql`select c.id,
        (select count(*)::int from (select 1 from ${schema.messages} u
          where u.org_id = ${orgId}::uuid and u.channel_id = c.id and u.deleted_at is null
            and (u.author_user_id is null or u.author_user_id <> ${userId})
            and not ${quietNoticeSql(sql`u.meta`)}
            and ${landedAfterSql(u, sql`coalesce(cr.last_read_at, 'epoch'::timestamptz)`)}
            and (u.thread_id is null or ((${userId} = any(u.mentioned_user_ids)
                or ${followsThreadSql(orgId, userId, sql`u.thread_id`)})
              and ${landedAfterSql(u, threadReadAtSql(userId, sql`u.thread_id`))}))
            and u.meta->>'mediaAfter' is null
            and not ${silentAutoWorkSql(sql`u.meta`)}
          limit ${MAX_CHANNEL_UNREAD}) x) as n
      from ${schema.channels} c
      join ${schema.channelMembers} cm on cm.org_id = c.org_id and cm.channel_id = c.id and cm.user_id = ${userId}
      left join ${schema.channelReads} cr on cr.channel_id = c.id and cr.user_id = ${userId}
      where c.org_id = ${orgId}::uuid and c.archived_at is null and c.kind = 'dm'`),
  );
  return new Map(rows.map((r) => [r.id, Number(r.n)]));
}

type RawClient = {
  query?: (q: string, p?: unknown[]) => Promise<unknown>;
  unsafe: (q: string, p?: unknown[]) => Promise<unknown>;
};

/** Runs EXPLAIN (ANALYZE, COSTS OFF) on the captured statement matching `predicate` on both PGlite and PostgreSQL. */
async function explainCaptured(
  db: Database,
  predicate: (statement: string) => boolean,
  run: () => Promise<unknown>,
): Promise<string[]> {
  const captured: { text: string; params: unknown[] }[] = [];
  const logged = spyOn(tracingLogger, "logQuery");
  try {
    await run();
    for (const call of logged.mock.calls) {
      const [text, params] = call as readonly unknown[];
      if (typeof text === "string" && predicate(text) && Array.isArray(params)) {
        captured.push({ text, params });
      }
    }
  } finally {
    logged.mockRestore();
  }
  const hit = captured.at(-1);
  if (!hit) throw new Error("Expected matching SQL statement to be logged");
  const client = (db as unknown as { $client: RawClient }).$client;
  const explain = `explain (analyze, costs off) ${hit.text}`;
  const plan = client.query ? await client.query(explain, hit.params) : await client.unsafe(explain, hit.params);
  return rowsOf<{ "QUERY PLAN": string }>(plan).map((r) => r["QUERY PLAN"]);
}

describe("empty workspace", () => {
  test("all unread counters, listings, and thread tabs handle an empty workspace cleanly", async () => {
    f = await setup();
    const orgId = f.org.id;
    const uid = f.owner.id;

    expect(await countUnreadThreads(f.db, uid, orgId)).toBe(0);
    expect(await countWaitingThreads(f.db, uid, orgId)).toBe(0);
    const channels = await listChannels(f.db, uid, orgId);
    expect(channels).toHaveLength(1);
    expect(channels[0]).toMatchObject({ id: f.general.id, unreadCount: 0, mentionCount: 0 });
    expect(await listDms(f.db, uid, orgId)).toEqual([]);
    for (const opts of [
      { tab: "all" as const },
      { tab: "working" as const },
      { tab: "missions" as const },
      { tab: "closed" as const },
      { tab: "archived" as const },
      { needsYou: true },
      { unreadOnly: true },
      { mine: true },
    ]) {
      expect(await listThreads(f.db, uid, { orgId, ...opts })).toEqual({ threads: [], nextCursor: null });
    }
  });
});

describe("semantic edge cases and oracle parity", () => {
  test("matches reference oracle across follows, unfollows, mentions, UUIDv7 landing, moved context, notices, deletes, archives, removals, DMs, and mutes", async () => {
    f = await setup();
    const orgId = f.org.id;
    const owner = f.owner.id;
    const bia = await addMember(f.db, orgId, "member", "bia");
    await listMembers(f.db, orgId);
    await addChannelMember(f.db, owner, orgId, f.general.id, { userId: bia.id });

    const mutedCh = await createChannel(f.db, owner, orgId, { name: "muted-ch" });
    await addChannelMember(f.db, owner, orgId, mutedCh.id, { userId: bia.id });
    const archivedCh = await createChannel(f.db, owner, orgId, { name: "archived-ch" });
    await addChannelMember(f.db, owner, orgId, archivedCh.id, { userId: bia.id });
    const leftCh = await createChannel(f.db, owner, orgId, { name: "left-ch" });
    await addChannelMember(f.db, owner, orgId, leftCh.id, { userId: bia.id });
    const retroCh = await createChannel(f.db, owner, orgId, { name: "retro-ch" });
    await addChannelMember(f.db, owner, orgId, retroCh.id, { userId: bia.id });

    const personDm = await openDm(f.db, owner, orgId, { userId: bia.id });
    const agentDm = await openDm(f.db, bia.id, orgId, { agentId: f.agent.id });

    // Backdate memberships so everything posted below lands after joining.
    const joinedAt = new Date(Date.now() - 3_600_000);
    await f.db
      .update(schema.channelMembers)
      .set({ createdAt: joinedAt })
      .where(and(eq(schema.channelMembers.orgId, orgId), eq(schema.channelMembers.userId, bia.id)));

    const post = (userId: string, channelId: string, body: string, threadId?: string) =>
      postPersonMessage(deps(), userId, orgId, channelId, { body, ...(threadId ? { threadId } : {}) });

    // 1. Explicit follow on someone else's thread -> unread!
    const tExplicitFollow = await post(owner, f.general.id, "owner root for explicit follow");
    await setThreadFollow(deps(), bia.id, orgId, tExplicitFollow.id, true);
    await post(owner, f.general.id, "reply in explicit follow", tExplicitFollow.id);

    // 2. Explicit unfollow AFTER authoring both root AND reply -> MUST NOT count as unread!
    const tExplicitUnfollow = await post(bia.id, f.general.id, "bia authored root then unfollowed");
    await post(bia.id, f.general.id, "bia authored reply too", tExplicitUnfollow.id);
    await setThreadFollow(deps(), bia.id, orgId, tExplicitUnfollow.id, false);
    await post(owner, f.general.id, "reply after bia unfollowed", tExplicitUnfollow.id);

    // 3. Implicit follow via root author (plain) -> unread!
    const tRootAuthor = await post(bia.id, f.general.id, "bia plain root");
    await post(owner, f.general.id, "reply to bia plain root", tRootAuthor.id);

    // 4. Routine root authored under bia's id (`meta.routine` present) -> MUST NOT auto-follow!
    const tRoutineRoot = await insertMessage(f.db, {
      orgId,
      channelId: f.general.id,
      author: { type: "person", userId: bia.id },
      body: "routine brief",
      meta: { routine: { id: "r-1" } },
    });
    await post(owner, f.general.id, "reply under routine root", tRoutineRoot.id);

    // 5. Implicit follow via live reply -> unread!
    const tReplyAuthor = await post(owner, f.general.id, "owner root where bia replied");
    await post(bia.id, f.general.id, "bia live reply", tReplyAuthor.id);
    await post(owner, f.general.id, "follow-up after bia reply", tReplyAuthor.id);

    // 6. Implicit follow via ONLY a soft-deleted reply -> MUST NOT auto-follow!
    const tDeletedAuthorReply = await post(owner, f.general.id, "owner root where bia reply was deleted");
    const biaDelReply = await post(bia.id, f.general.id, "bia soon-deleted reply", tDeletedAuthorReply.id);
    await f.db
      .update(schema.messages)
      .set({ deletedAt: new Date() })
      .where(and(eq(schema.messages.orgId, orgId), eq(schema.messages.id, biaDelReply.id)));
    await post(owner, f.general.id, "reply after bia deleted hers", tDeletedAuthorReply.id);

    // 7. Unfollowed thread with @mention -> counts in channel unread+mention & waitingThreads, NOT countUnreadThreads!
    const tUnfollowedMention = await post(owner, f.general.id, "unfollowed root with mention");
    await post(owner, f.general.id, "noise reply", tUnfollowedMention.id);
    await post(owner, f.general.id, "@bia ping in unfollowed thread", tUnfollowedMention.id);

    // 8. Explicitly unfollowed thread with @mention -> mention STILL counts in channel & waitingThreads!
    const tMutedMention = await post(bia.id, f.general.id, "unfollowed-by-bia root with mention");
    await setThreadFollow(deps(), bia.id, orgId, tMutedMention.id, false);
    await post(owner, f.general.id, "@bia ping after explicit unfollow", tMutedMention.id);

    // 9. Quiet notices, silentAutoWork, mediaAfter, workUpdate, and soft-deleted replies -> ignored even when mentioning bia!
    const tSilent = await post(bia.id, f.general.id, "thread with only silent/deleted replies");
    await f.db.insert(schema.messages).values([
      {
        orgId,
        channelId: f.general.id,
        threadId: tSilent.id,
        authorType: "agent",
        authorAgentId: f.agent.id,
        body: "agent note",
        mentionedUserIds: [bia.id],
        meta: { notice: { kind: "agent_note", text: "internal" } },
      },
      {
        orgId,
        channelId: f.general.id,
        threadId: tSilent.id,
        authorType: "agent",
        authorAgentId: f.agent.id,
        body: "stopped",
        mentionedUserIds: [bia.id],
        meta: { notice: { kind: "run_stopped", text: "stopped" } },
      },
      {
        orgId,
        channelId: f.general.id,
        threadId: tSilent.id,
        authorType: "agent",
        authorAgentId: f.agent.id,
        body: "silent long work",
        mentionedUserIds: [bia.id],
        meta: { longWork: { silent: true } },
      },
      {
        orgId,
        channelId: f.general.id,
        threadId: tSilent.id,
        authorType: "agent",
        authorAgentId: f.agent.id,
        body: "sticker follow-up",
        mentionedUserIds: [bia.id],
        meta: { mediaAfter: "sticker" },
      },
      {
        orgId,
        channelId: f.general.id,
        threadId: tSilent.id,
        authorType: "agent",
        authorAgentId: f.agent.id,
        body: "work progress update",
        mentionedUserIds: [bia.id],
        meta: { workUpdate: true },
      },
    ]);
    const delReply = await post(owner, f.general.id, "@bia deleted reply", tSilent.id);
    await f.db
      .update(schema.messages)
      .set({ deletedAt: new Date() })
      .where(and(eq(schema.messages.orgId, orgId), eq(schema.messages.id, delReply.id)));

    // 10. Soft-deleted root with a live mentioning reply -> excluded from waitingThreads and listThreads!
    const tDeletedRoot = await post(owner, f.general.id, "soon deleted root");
    await post(owner, f.general.id, "@bia reply under deleted root", tDeletedRoot.id);
    await f.db
      .update(schema.messages)
      .set({ deletedAt: new Date() })
      .where(and(eq(schema.messages.orgId, orgId), eq(schema.messages.id, tDeletedRoot.id)));

    // 11. context_moved_message_ids ("Tirar do canal"): moved messages don't count as unread replies!
    const mA = await post(owner, f.general.id, "context msg 1");
    await post(bia.id, f.general.id, "context msg 2");
    const mC = await post(owner, f.general.id, "@bia context msg 3");
    const tMoved = await createThreadFromRange(deps(), owner, {
      orgId,
      channelId: f.general.id,
      firstMessageId: mA.id,
      lastMessageId: mC.id,
    });
    await moveContextIntoThread(deps(), owner, orgId, tMoved.id);
    await setThreadFollow(deps(), bia.id, orgId, tMoved.id, true);

    // 12. Retroactive UUIDv7 `landedAfterSql` edge in retroCh:
    const readWatermark = new Date(Date.now() - 60_000);
    await markChannelRead(f.db, bia.id, orgId, retroCh.id, readWatermark);
    const tRetroRoot = await insertMessage(f.db, {
      orgId,
      channelId: retroCh.id,
      author: { type: "person", userId: bia.id },
      body: "retro root",
      createdAt: new Date(readWatermark.getTime() - 120_000),
    });
    await markThreadRead(deps(), bia.id, orgId, tRetroRoot.id, readWatermark);
    // Inside PLACE_KEPT_MS (created_at = readWatermark - 30s) with UUIDv7 posted AFTER readWatermark -> MUST count!
    const insideRetroId = uuidV7At(readWatermark.getTime() + 5_000);
    await f.db.execute(sql`
      insert into messages (id, created_at, org_id, channel_id, thread_id, author_type, author_user_id, body, mentioned_user_ids)
      values (${insideRetroId}::uuid, ${new Date(readWatermark.getTime() - 30_000).toISOString()}::timestamptz,
        ${orgId}::uuid, ${retroCh.id}::uuid, ${tRetroRoot.id}::uuid, 'person', ${owner}, '@bia retroactive reply', array[${bia.id}]::text[])
    `);
    // Outside PLACE_KEPT_MS (created_at = readWatermark - PLACE_KEPT_MS - 30s) even with newer UUIDv7 -> MUST NOT count!
    const outsideRetroId = uuidV7At(readWatermark.getTime() + 6_000);
    await f.db.execute(sql`
      insert into messages (id, created_at, org_id, channel_id, author_type, author_user_id, body, mentioned_user_ids)
      values (${outsideRetroId}::uuid, ${new Date(readWatermark.getTime() - PLACE_KEPT_MS - 30_000).toISOString()}::timestamptz,
        ${orgId}::uuid, ${retroCh.id}::uuid, 'person', ${owner}, '@bia too old retro', array[${bia.id}]::text[])
    `);

    // 13. Muted channel: unreadCount, mentionCount, and countUnreadThreads still count!
    await setChannelMuted(f.db, bia.id, orgId, mutedCh.id, true);
    const tMutedCh = await post(bia.id, mutedCh.id, "root in muted channel");
    await post(owner, mutedCh.id, "reply in muted channel", tMutedCh.id);
    await post(owner, mutedCh.id, "@bia top-level in muted channel");

    // 14. Archived channel & left channel: MUST be excluded!
    const tArchCh = await post(bia.id, archivedCh.id, "root in archived channel");
    await post(owner, archivedCh.id, "@bia reply in archived channel", tArchCh.id);
    await archiveChannel(f.db, owner, orgId, archivedCh.id);

    const tLeftCh = await post(bia.id, leftCh.id, "root in left channel");
    await post(owner, leftCh.id, "@bia reply in left channel", tLeftCh.id);
    await removeChannelMember(f.db, owner, orgId, leftCh.id, { userId: bia.id });

    // 15. DM threads (person DM + agent DM):
    await markChannelRead(f.db, bia.id, orgId, personDm.id, new Date(Date.now() - 10_000));
    const dmRootFollowed = await post(bia.id, personDm.id, "dm followed root");
    await post(owner, personDm.id, "dm reply in followed thread", dmRootFollowed.id);
    const dmRootUnfollowed = await post(owner, personDm.id, "dm unfollowed root");
    await post(owner, personDm.id, "dm noise reply", dmRootUnfollowed.id);
    await post(owner, personDm.id, "@bia dm mention in unfollowed thread", dmRootUnfollowed.id);
    await insertMessage(f.db, {
      orgId,
      channelId: agentDm.id,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
      body: "agent dm top-level",
    });

    // ── Assert 100% parity against reference oracles ──
    const actualUnreadThreads = await countUnreadThreads(f.db, bia.id, orgId);
    const expectedUnreadThreads = await oracleCountUnreadThreads(f.db, bia.id, orgId);
    expect(actualUnreadThreads).toBe(expectedUnreadThreads);
    // Followed unread threads: tExplicitFollow, tRootAuthor, tReplyAuthor, tRetroRoot, tMutedCh, dmRootFollowed = 6
    expect(actualUnreadThreads).toBe(6);

    const actualWaitingThreads = await countWaitingThreads(f.db, bia.id, orgId);
    const expectedWaitingThreads = await oracleCountWaitingThreads(f.db, bia.id, orgId);
    expect(actualWaitingThreads).toBe(expectedWaitingThreads);
    // Waiting via mention: tUnfollowedMention, tMutedMention, tRetroRoot, dmRootUnfollowed = 4
    expect(actualWaitingThreads).toBe(4);

    const actualChannels = await listChannels(f.db, bia.id, orgId);
    const expectedChannels = await oracleChannelUnreads(f.db, bia.id, orgId);
    expect(actualChannels.some((c) => c.id === archivedCh.id)).toBe(false);
    for (const ch of actualChannels) {
      expect({ unreadCount: ch.unreadCount, mentionCount: ch.mentionCount }).toEqual(
        must(expectedChannels.get(ch.id), `oracle channel ${ch.id}`),
      );
    }
    const retroItem = actualChannels.find((c) => c.id === retroCh.id);
    expect(retroItem).toMatchObject({ unreadCount: 1, mentionCount: 1 });
    const mutedItem = actualChannels.find((c) => c.id === mutedCh.id);
    expect(mutedItem).toMatchObject({ muted: true, unreadCount: 2, mentionCount: 1 });
    const leftItem = actualChannels.find((c) => c.id === leftCh.id);
    expect(leftItem).toMatchObject({ isMember: false, unreadCount: 0, mentionCount: 0 });

    const actualDms = await listDms(f.db, bia.id, orgId);
    const expectedDms = await oracleDmUnreads(f.db, bia.id, orgId);
    for (const dm of actualDms) {
      expect(dm.unread).toBe(must(expectedDms.get(dm.channelId), `oracle dm ${dm.channelId}`));
    }
    expect(actualDms.find((d) => d.channelId === personDm.id)?.unread).toBe(3); // dmRootUnfollowed top-level + dmRootFollowed reply + dmRootUnfollowed mention
    expect(actualDms.find((d) => d.channelId === agentDm.id)?.unread).toBe(1);

    // Clearing the unfollowed mention via markThreadRead clears both waitingThreads and channel mentionCount
    await markThreadRead(deps(), bia.id, orgId, tUnfollowedMention.id);
    expect(await countWaitingThreads(f.db, bia.id, orgId)).toBe(await oracleCountWaitingThreads(f.db, bia.id, orgId));
    expect(await countWaitingThreads(f.db, bia.id, orgId)).toBe(3);

    // A real reply after moving context into tMoved counts as unread
    await nextMs();
    await post(owner, f.general.id, "real reply in moved thread", tMoved.id);
    expect(await countUnreadThreads(f.db, bia.id, orgId)).toBe(await oracleCountUnreadThreads(f.db, bia.id, orgId));
    expect(await countUnreadThreads(f.db, bia.id, orgId)).toBe(7);
  });
});

describe("unread caps (100)", () => {
  test("preserves exact LIMIT 100 caps across split top-level + thread branches in listChannels, listDms, and countUnreadThreads", async () => {
    f = await setup();
    const orgId = f.org.id;
    const owner = f.owner.id;
    const bia = await addMember(f.db, orgId, "member", "bia");
    await addChannelMember(f.db, owner, orgId, f.general.id, { userId: bia.id });
    const dm = await openDm(f.db, owner, orgId, { userId: bia.id });
    const joinedAt = new Date(Date.now() - 3_600_000);
    await f.db
      .update(schema.channelMembers)
      .set({ createdAt: joinedAt })
      .where(and(eq(schema.channelMembers.orgId, orgId), eq(schema.channelMembers.userId, bia.id)));

    // Channel split cap: 60 unread top-level + 60 unread followed-thread replies + 1 unfollowed mention (oldest)
    const chRoot = await insertMessage(f.db, {
      orgId,
      channelId: f.general.id,
      author: { type: "person", userId: bia.id },
      body: "bia cap root",
    });
    const unfolRoot = await insertMessage(f.db, {
      orgId,
      channelId: f.general.id,
      author: { type: "person", userId: owner },
      body: "owner unfollowed cap root",
    });
    await f.db.execute(sql`
      insert into messages (id, created_at, org_id, channel_id, author_type, author_agent_id, body)
      select gen_random_uuid(), now() - ((200 - g) || ' seconds')::interval, ${orgId}::uuid, ${f.general.id}::uuid,
        'agent', ${f.agent.id}::uuid, 'top ' || g
      from generate_series(1, 60) g
    `);
    await f.db.execute(sql`
      insert into messages (id, created_at, org_id, channel_id, thread_id, author_type, author_agent_id, body)
      select gen_random_uuid(), now() - ((140 - g) || ' seconds')::interval, ${orgId}::uuid, ${f.general.id}::uuid,
        ${chRoot.id}::uuid, 'agent', ${f.agent.id}::uuid, 'reply ' || g
      from generate_series(1, 60) g
    `);
    await f.db.execute(sql`
      insert into messages (id, created_at, org_id, channel_id, thread_id, author_type, author_agent_id, body, mentioned_user_ids)
      values (gen_random_uuid(), now() - interval '250 seconds', ${orgId}::uuid, ${f.general.id}::uuid,
        ${unfolRoot.id}::uuid, 'agent', ${f.agent.id}::uuid, 'old mention', array[${bia.id}]::text[])
    `);

    const chItem = (await listChannels(f.db, bia.id, orgId)).find((c) => c.id === f.general.id);
    expect(chItem).toMatchObject({ unreadCount: MAX_CHANNEL_UNREAD, mentionCount: 1 });

    // DM split cap: 60 unread top-level + 60 unread followed-thread replies -> capped at 100
    const dmRoot = await insertMessage(f.db, {
      orgId,
      channelId: dm.id,
      author: { type: "person", userId: bia.id },
      body: "dm cap root",
    });
    await f.db.execute(sql`
      insert into messages (id, created_at, org_id, channel_id, author_type, author_user_id, body)
      select gen_random_uuid(), now() - ((200 - g) || ' seconds')::interval, ${orgId}::uuid, ${dm.id}::uuid,
        'person', ${owner}, 'dm top ' || g
      from generate_series(1, 60) g
    `);
    await f.db.execute(sql`
      insert into messages (id, created_at, org_id, channel_id, thread_id, author_type, author_user_id, body)
      select gen_random_uuid(), now() - ((140 - g) || ' seconds')::interval, ${orgId}::uuid, ${dm.id}::uuid,
        ${dmRoot.id}::uuid, 'person', ${owner}, 'dm reply ' || g
      from generate_series(1, 60) g
    `);
    const dmItem = (await listDms(f.db, bia.id, orgId)).find((d) => d.channelId === dm.id);
    expect(dmItem?.unread).toBe(MAX_CHANNEL_UNREAD);

    // countUnreadThreads cap at 100 across 110 unread followed threads
    await f.db.execute(sql`
      with roots as (
        insert into messages (id, created_at, org_id, channel_id, author_type, author_user_id, body)
        select gen_random_uuid(), now() - ((300 + g) || ' seconds')::interval, ${orgId}::uuid, ${f.general.id}::uuid,
          'person', ${bia.id}, 'cap thread root ' || g
        from generate_series(1, 110) g
        returning id
      )
      insert into messages (id, created_at, org_id, channel_id, thread_id, author_type, author_user_id, body)
      select gen_random_uuid(), now() - interval '10 seconds', ${orgId}::uuid, ${f.general.id}::uuid,
        roots.id, 'person', ${owner}, 'unread reply'
      from roots
    `);
    expect(await countUnreadThreads(f.db, bia.id, orgId)).toBe(MAX_THREAD_UNREAD);
  });
});

describe("listThreads tabs, combined filters, admin access, and cursor pagination", () => {
  test("all filter tabs, combined filters, non-member admin channel list, and multi-page cursor pagination stay exact and ordered", async () => {
    f = await setup();
    const orgId = f.org.id;
    const owner = f.owner.id;
    const bia = await addMember(f.db, orgId, "member", "bia");
    await addChannelMember(f.db, owner, orgId, f.general.id, { userId: bia.id });
    const otherCh = await createChannel(f.db, owner, orgId, { name: "other-ch" });
    await addChannelMember(f.db, owner, orgId, otherCh.id, { userId: bia.id });
    // Private channel owner is NOT a member of (tests administrator channel view where cm.created_at is null)
    const biaOnlyCh = await createChannel(f.db, owner, orgId, { name: "bia-only", visibility: "private" });
    await addChannelMember(f.db, owner, orgId, biaOnlyCh.id, { userId: bia.id });
    await removeChannelMember(f.db, owner, orgId, biaOnlyCh.id, { userId: owner });

    const joinedAt = new Date(Date.now() - 7_200_000);
    await f.db.update(schema.channelMembers).set({ createdAt: joinedAt }).where(eq(schema.channelMembers.orgId, orgId));

    // Create 20 numbered open threads with distinct timestamps to verify strict cursor pagination order
    const baseMs = Date.now() - 600_000;
    const threadIds: string[] = [];
    for (let i = 0; i < 20; i++) {
      const chId = i % 2 === 0 ? f.general.id : otherCh.id;
      const rootAt = new Date(baseMs + i * 10_000);
      const replyAt = new Date(baseMs + i * 10_000 + 5_000);
      const root = await insertMessage(f.db, {
        orgId,
        channelId: chId,
        author: { type: "person", userId: i < 8 ? bia.id : owner },
        body: `topic ${i} ${i === 3 ? "needle_100%" : "plain"}`,
        createdAt: rootAt,
      });
      await insertMessage(f.db, {
        orgId,
        channelId: chId,
        threadId: root.id,
        author: { type: "person", userId: i < 8 ? owner : bia.id },
        body: `reply ${i}`,
        createdAt: replyAt,
      });
      threadIds.push(root.id);
    }

    const tid = (index: number) => must(threadIds[index], `threadIds[${index}]`);

    // Close thread 0 & 1 (thread 0 has an unread reply for bia, thread 1 is read)
    await closeThread(deps(), owner, orgId, tid(0));
    await closeThread(deps(), owner, orgId, tid(1));
    await markThreadRead(deps(), bia.id, orgId, tid(1));

    // Archive thread 2
    await archiveThread(deps(), owner, orgId, tid(2));

    // Direct working run on thread 4, plus handed-off consultation run from thread 5 into a private agent-only DM
    const [agentOnlyDmRow] = await f.db
      .insert(schema.channels)
      .values({
        orgId,
        name: "dm-agent-only-test",
        visibility: "private",
        kind: "dm",
        dmKey: `a:${f.agent.id}|a:${f.agent.id}`,
      })
      .returning();
    const agentOnlyDm = must(agentOnlyDmRow, "agentOnlyDm");
    const agentDmMsg = await insertMessage(f.db, {
      orgId,
      channelId: agentOnlyDm.id,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
      body: "consult trigger",
    });
    await f.db.insert(schema.agentRuns).values({
      orgId,
      agentId: f.agent.id,
      channelId: f.general.id,
      status: "running",
      triggerMessageId: tid(4),
      threadRootId: tid(4),
      trigger: "mention",
      hop: 1,
    });
    const [askerRunRow] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId,
        agentId: f.agent.id,
        channelId: otherCh.id,
        status: "waiting_input",
        triggerMessageId: tid(5),
        threadRootId: tid(5),
        trigger: "mention",
        hop: 1,
      })
      .returning();
    const askerRun = must(askerRunRow, "askerRun");
    const [targetRunRow] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId,
        agentId: f.agent.id,
        channelId: agentOnlyDm.id,
        status: "running",
        triggerMessageId: agentDmMsg.id,
        threadRootId: agentDmMsg.id,
        trigger: "mention",
        hop: 1,
      })
      .returning();
    const targetRun = must(targetRunRow, "targetRun");
    await f.db.insert(schema.agentConsultations).values({
      orgId,
      askerRunId: askerRun.id,
      askerAgentId: f.agent.id,
      targetAgentId: f.agent.id,
      channelId: agentOnlyDm.id,
      messageId: agentDmMsg.id,
      targetRunId: targetRun.id,
      waitId: "wait-1",
      question: "help",
      chain: [f.agent.id],
      status: "open",
      expiresAt: new Date(Date.now() + 600_000),
    });

    // Pending approval decidable by bia on thread 10
    await f.db.insert(schema.approvals).values({
      orgId,
      runId: askerRun.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: tid(10),
      toolUseId: "tu-app-1",
      tool: "deploy",
      scope: "deploy:prod",
      params: {},
      actionHash: "hash-1",
      title: "Deploy prod",
      status: "pending",
      ownerUserId: bia.id,
      expiresAt: new Date(Date.now() + 600_000),
    });

    // Mission on thread 7 (active) and on archived thread 2 (should be excluded from tab=missions)
    await f.db.insert(schema.missions).values([
      {
        orgId,
        threadRootId: tid(7),
        channelId: otherCh.id,
        agentId: f.agent.id,
        ownerId: bia.id,
        title: "Active Mission",
        goal: "Ship it",
        status: "active",
        mainSessionId: "sess-1",
      },
      {
        orgId,
        threadRootId: tid(2),
        channelId: f.general.id,
        agentId: f.agent.id,
        ownerId: bia.id,
        title: "Archived Mission",
        goal: "Old",
        status: "done",
        mainSessionId: "sess-2",
      },
    ]);

    // Open question targeted to bia on closed thread 0, untargeted on thread 9 (bia participated -> needsYou),
    // and untargeted on a fresh thread bia did NOT participate in (-> NOT needsYou!)
    const unparticipatedRoot = await insertMessage(f.db, {
      orgId,
      channelId: f.general.id,
      author: { type: "person", userId: owner },
      body: "owner only thread",
      createdAt: new Date(baseMs + 250_000),
    });
    await insertMessage(f.db, {
      orgId,
      channelId: f.general.id,
      threadId: unparticipatedRoot.id,
      author: { type: "person", userId: owner },
      body: "owner reply",
      createdAt: new Date(baseMs + 255_000),
    });
    await f.db.insert(schema.agentQuestions).values([
      {
        orgId,
        runId: askerRun.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadId: tid(0),
        toolUseId: "tu-1",
        text: "bia question on closed thread",
        requestedForUserId: bia.id,
        status: "open",
        expiresAt: new Date(Date.now() + 600_000),
      },
      {
        orgId,
        runId: askerRun.id,
        agentId: f.agent.id,
        channelId: otherCh.id,
        threadId: tid(9),
        toolUseId: "tu-2",
        text: "open question where bia participated",
        requestedForUserId: null,
        status: "open",
        expiresAt: new Date(Date.now() + 600_000),
      },
      {
        orgId,
        runId: askerRun.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadId: unparticipatedRoot.id,
        toolUseId: "tu-3",
        text: "open question where bia did not participate",
        requestedForUserId: null,
        status: "open",
        expiresAt: new Date(Date.now() + 600_000),
      },
    ]);

    // Thread inside biaOnlyCh (non-member admin test)
    const biaOnlyRoot = await insertMessage(f.db, {
      orgId,
      channelId: biaOnlyCh.id,
      author: { type: "person", userId: bia.id },
      body: "private admin-readable thread",
    });
    await insertMessage(f.db, {
      orgId,
      channelId: biaOnlyCh.id,
      threadId: biaOnlyRoot.id,
      author: { type: "person", userId: bia.id },
      body: "reply in private channel",
    });

    // Multi-page cursor pagination on tab="all" (limit=6 across all 20 non-archived threads)
    const fullAll = await listThreads(f.db, bia.id, { orgId, tab: "all", limit: 100 });
    const pagedIds: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const res = await listThreads(f.db, bia.id, { orgId, tab: "all", limit: 6, cursor });
      pagedIds.push(...res.threads.map((t) => t.id));
      cursor = res.nextCursor;
      if (!cursor) break;
    }
    expect(cursor).toBeNull();
    expect(pagedIds).toEqual(fullAll.threads.map((t) => t.id));
    expect(new Set(pagedIds).size).toBe(pagedIds.length);
    // Verify monotonic descending lastActivityAt order
    for (let i = 1; i < fullAll.threads.length; i++) {
      const prev = must(fullAll.threads[i - 1], `thread[${i - 1}]`);
      const curr = must(fullAll.threads[i], `thread[${i}]`);
      expect(Date.parse(prev.lastActivityAt)).toBeGreaterThanOrEqual(Date.parse(curr.lastActivityAt));
    }

    // Tabs: working (direct run on thread 4 + handed-off consultation run from thread 5), missions, closed, archived
    const working = await listThreads(f.db, bia.id, { orgId, tab: "working" });
    expect(working.threads.map((t) => t.id).sort()).toEqual([tid(4), tid(5)].sort());

    const missions = await listThreads(f.db, bia.id, { orgId, tab: "missions" });
    expect(missions.threads.map((t) => t.id)).toEqual([tid(7)]);

    const closed = await listThreads(f.db, bia.id, { orgId, tab: "closed" });
    expect(closed.threads.map((t) => t.id).sort()).toEqual([tid(0), tid(1)].sort());

    const archived = await listThreads(f.db, bia.id, { orgId, tab: "archived" });
    expect(archived.threads.map((t) => t.id)).toEqual([tid(2)]);

    // needsYou & combined filters (closed + unreadOnly, closed + needsYou, channelId + unreadOnly)
    const needsYou = await listThreads(f.db, bia.id, { orgId, needsYou: true });
    expect(needsYou.threads.map((t) => t.id).sort()).toEqual([tid(0), tid(9), tid(10)].sort());
    expect(await countWaitingThreads(f.db, bia.id, orgId)).toBe(await oracleCountWaitingThreads(f.db, bia.id, orgId));
    expect(await countWaitingThreads(f.db, bia.id, orgId)).toBe(3);

    const closedUnread = await listThreads(f.db, bia.id, { orgId, tab: "closed", unreadOnly: true });
    expect(closedUnread.threads.map((t) => t.id)).toEqual([tid(0)]);

    const closedNeedsYou = await listThreads(f.db, bia.id, { orgId, tab: "closed", needsYou: true });
    expect(closedNeedsYou.threads.map((t) => t.id)).toEqual([tid(0)]);

    const needsYouUnread = await listThreads(f.db, bia.id, { orgId, needsYou: true, unreadOnly: true });
    expect(needsYouUnread.threads.map((t) => t.id)).toEqual([tid(0)]);

    const byAgent = await listThreads(f.db, bia.id, { orgId, agentId: f.agent.id });
    expect(byAgent.threads.map((t) => t.id).sort()).toEqual([tid(4), tid(5)].sort());

    const unreadInGeneral = await listThreads(f.db, bia.id, { orgId, channelId: f.general.id, unreadOnly: true });
    expect(unreadInGeneral.threads.every((t) => t.channelId === f.general.id && t.following && t.unread > 0)).toBe(
      true,
    );
    expect(unreadInGeneral.threads.map((t) => t.id)).toContain(tid(0));

    // Search `q` with SQL wildcard characters escaped
    const searched = await listThreads(f.db, bia.id, { orgId, q: "needle_100%" });
    expect(searched.threads.map((t) => t.id)).toEqual([tid(3)]);

    // `mine` excludes unparticipatedRoot
    const mine = await listThreads(f.db, bia.id, { orgId, mine: true, limit: 100 });
    expect(mine.threads.map((t) => t.id)).not.toContain(unparticipatedRoot.id);
    expect(mine.threads.map((t) => t.id)).toContain(tid(0));
    expect(mine.threads.map((t) => t.id)).toContain(tid(9));

    // Non-member administrator viewing biaOnlyCh (joined_at is null)
    const adminView = await listThreads(f.db, owner, { orgId, channelId: biaOnlyCh.id });
    expect(adminView.threads.map((t) => t.id)).toEqual([biaOnlyRoot.id]);
    const adminUnread = await listThreads(f.db, owner, { orgId, channelId: biaOnlyCh.id, unreadOnly: true });
    expect(adminUnread.threads).toEqual([]);
  });
});

describe("EXPLAIN plan regressions (Postgres & PGlite compatible)", () => {
  test("unread, waiting, channels, DMs, and threads plans use index paths and avoid per-row correlated follow/read scans", async () => {
    f = await setup();
    const orgId = f.org.id;
    const owner = f.owner.id;
    const actor = await addMember(f.db, orgId, "member", "actor");

    // Seed 10 channels + 1 busy channel (500 unread + 1 mention) + 1 unfollowed-busy channel (500 replies + 1 mention)
    // + 40 threads + 4 threadless DMs so the planner has realistic statistics.
    await f.db.execute(sql`
      insert into channels (id, org_id, name, visibility, kind)
      select gen_random_uuid(), ${orgId}::uuid, 'perf-' || lpad(g::text, 2, '0'), 'public', 'channel'
      from generate_series(1, 9) g
    `);
    const chRows = rowsOf<{ id: string }>(
      await f.db.execute(sql`select id from channels where org_id = ${orgId}::uuid and kind = 'channel' order by name`),
    );
    const busyCh = must(chRows[0], "busyCh").id;
    const unfolCh = must(chRows[1], "unfolCh").id;

    await f.db.execute(sql`
      insert into channel_members (org_id, channel_id, user_id, created_at)
      select ${orgId}::uuid, c.id, u.uid, now() - interval '30 days'
      from channels c cross join (values (${owner}), (${actor.id})) as u(uid)
      where c.org_id = ${orgId}::uuid and c.kind = 'channel'
      on conflict (channel_id, user_id) do update set created_at = now() - interval '30 days'
    `);

    // Busy channel: 500 unread top-level + 1 mention at the oldest end
    await f.db.execute(sql`
      insert into messages (id, created_at, org_id, channel_id, author_type, author_agent_id, body, mentioned_user_ids)
      select gen_random_uuid(), now() - ((505 - g) || ' seconds')::interval, ${orgId}::uuid, ${busyCh}::uuid,
        'agent', ${f.agent.id}::uuid, 'busy ' || g,
        case when g = 1 then array[${actor.id}]::text[] else '{}'::text[] end
      from generate_series(1, 500) g
    `);
    await f.db.execute(sql`
      insert into channel_reads (org_id, channel_id, user_id, last_read_at)
      values (${orgId}::uuid, ${busyCh}::uuid, ${actor.id}, now() - interval '1 hour')
    `);

    // Unfollowed-busy channel: 1 root + 500 replies in an unfollowed thread + 1 mention
    const [unfolRootRow] = rowsOf<{ id: string }>(
      await f.db.execute(sql`
        insert into messages (id, created_at, org_id, channel_id, author_type, author_user_id, body)
        values (gen_random_uuid(), now() - interval '2 hours', ${orgId}::uuid, ${unfolCh}::uuid, 'person', ${owner}, 'unfol root')
        returning id
      `),
    );
    const unfolRoot = must(unfolRootRow, "unfolRoot");
    await f.db.execute(sql`
      insert into messages (id, created_at, org_id, channel_id, thread_id, author_type, author_agent_id, body, mentioned_user_ids)
      select gen_random_uuid(), now() - ((505 - g) || ' seconds')::interval, ${orgId}::uuid, ${unfolCh}::uuid, ${unfolRoot.id}::uuid,
        'agent', ${f.agent.id}::uuid, 'unfol reply ' || g,
        case when g = 1 then array[${actor.id}]::text[] else '{}'::text[] end
      from generate_series(1, 500) g
    `);
    await f.db.execute(sql`
      insert into channel_reads (org_id, channel_id, user_id, last_read_at)
      values (${orgId}::uuid, ${unfolCh}::uuid, ${actor.id}, now() - interval '1 hour')
    `);

    // Remaining 8 channels: 6 caught up, 2 with recent activity; 40 threads with 12 replies each
    for (let i = 2; i < chRows.length; i++) {
      const chId = must(chRows[i], `chRows[${i}]`).id;
      await f.db.execute(sql`
        insert into messages (id, created_at, org_id, channel_id, author_type, author_user_id, body)
        select gen_random_uuid(), now() - ((g * 60) || ' minutes')::interval, ${orgId}::uuid, ${chId}::uuid,
          'person', case when g % 5 = 0 then ${actor.id} else ${owner} end, 'ch msg ' || g
        from generate_series(1, 40) g
      `);
      await f.db.execute(sql`
        insert into channel_reads (org_id, channel_id, user_id, last_read_at)
        values (${orgId}::uuid, ${chId}::uuid, ${actor.id}, ${i < 8 ? sql`now() + interval '1 minute'` : sql`now() - interval '2 days'`})
      `);
    }
    const roots = rowsOf<{ id: string; channel_id: string }>(
      await f.db.execute(sql`
        with chs as (select id, row_number() over (order by name) as rn from channels where org_id = ${orgId}::uuid and kind = 'channel')
        insert into messages (id, created_at, org_id, channel_id, author_type, author_user_id, body)
        select gen_random_uuid(), now() - ((g * 45) || ' minutes')::interval, ${orgId}::uuid, chs.id, 'person',
          case when g <= 6 then ${actor.id} else ${owner} end, 'plan root ' || g
        from generate_series(1, 40) g join chs on chs.rn = 1 + (g % 10)
        returning id, channel_id
      `),
    );
    await f.db.execute(sql`
      with tr as (select id, channel_id, created_at from messages where org_id = ${orgId}::uuid and body like 'plan root %')
      insert into messages (id, created_at, org_id, channel_id, thread_id, author_type, author_agent_id, body)
      select gen_random_uuid(), least(now() - interval '5 seconds', tr.created_at + ((g * 2) || ' minutes')::interval),
        ${orgId}::uuid, tr.channel_id, tr.id, 'agent', ${f.agent.id}::uuid, 'plan reply ' || g
      from tr, generate_series(1, 12) g
    `);
    const firstRoot = must(roots[0], "roots[0]");
    const secondRoot = must(roots[1], "roots[1]");
    await f.db.insert(schema.agentRuns).values({
      orgId,
      agentId: f.agent.id,
      channelId: firstRoot.channel_id,
      status: "running",
      triggerMessageId: firstRoot.id,
      threadRootId: firstRoot.id,
      trigger: "mention",
      hop: 1,
    });
    await closeThread(deps(), owner, orgId, secondRoot.id);

    // 4 threadless DMs (2 caught up, 2 unread)
    for (let i = 0; i < 4; i++) {
      const col = await addMember(f.db, orgId, "member", `dmcol${i}`);
      const dm = await openDm(f.db, actor.id, orgId, { userId: col.id });
      await f.db.execute(sql`
        insert into messages (id, created_at, org_id, channel_id, author_type, author_user_id, body)
        select gen_random_uuid(), now() - ((g * 10) || ' minutes')::interval, ${orgId}::uuid, ${dm.id}::uuid,
          'person', ${col.id}, 'dm ' || g
        from generate_series(1, 20) g
      `);
      await f.db.execute(sql`
        insert into channel_reads (org_id, channel_id, user_id, last_read_at)
        values (${orgId}::uuid, ${dm.id}::uuid, ${actor.id}, ${i < 2 ? sql`now() + interval '1 minute'` : sql`now() - interval '1 hour'`})
      `);
    }

    await f.db.execute(sql`analyze`);

    // 1. Parity checks against reference oracles on this seeded dataset
    expect(await countUnreadThreads(f.db, actor.id, orgId)).toBe(await oracleCountUnreadThreads(f.db, actor.id, orgId));
    expect(await countWaitingThreads(f.db, actor.id, orgId)).toBe(
      await oracleCountWaitingThreads(f.db, actor.id, orgId),
    );
    const channels = await listChannels(f.db, actor.id, orgId);
    const expectedCh = await oracleChannelUnreads(f.db, actor.id, orgId);
    for (const c of channels) {
      expect({ unreadCount: c.unreadCount, mentionCount: c.mentionCount }).toEqual(
        must(expectedCh.get(c.id), `expectedCh[${c.id}]`),
      );
    }
    const dms = await listDms(f.db, actor.id, orgId);
    const expectedDm = await oracleDmUnreads(f.db, actor.id, orgId);
    for (const d of dms) expect(d.unread).toBe(must(expectedDm.get(d.channelId), `expectedDm[${d.channelId}]`));

    // 2. countUnreadThreads plan: materialized `followed` CTE, NO per-reply correlated SubPlans
    const unreadPlan = (
      await explainCaptured(
        f.db,
        (q) => q.includes("followed") && q.includes("thread_reads") && !q.includes("unread_count"),
        () => countUnreadThreads(f.db, actor.id, orgId),
      )
    ).join("\n");
    expect(unreadPlan).toContain("CTE followed");
    expect(unreadPlan).not.toMatch(/SubPlan \d+/);

    // 3. countWaitingThreads plan: uses mentions partial index and single thread_reads join (no 3x thread_reads SubPlan)
    const waitingPlan = (
      await explainCaptured(
        f.db,
        (q) => q.includes("agent_questions") && q.includes("waiting"),
        () => countWaitingThreads(f.db, actor.id, orgId),
      )
    ).join("\n");
    expect(waitingPlan).toMatch(/Index.*Scan.*messages.*created_at_idx/i);
    // thread_reads appears once as a join, not repeated 3x as correlated SubPlans inside landedAfterSql
    expect((waitingPlan.match(/on thread_reads/g) ?? []).length).toBeLessThanOrEqual(1);

    // 4. listChannels plan: hits mentions partial index, short-circuits caught-up channels (< 10 loops on unread SubPlan)
    const channelsPlan = (
      await explainCaptured(
        f.db,
        (q) => q.includes("unread_count"),
        () => listChannels(f.db, actor.id, orgId),
      )
    ).join("\n");
    expect(channelsPlan).toContain("CTE followed");
    expect(channelsPlan).toMatch(/Index.*Scan.*messages.*created_at_idx/i);
    const unreadSubplanLoopMatch = channelsPlan.match(/SubPlan \d+[\s\S]{0,200}?Aggregate[\s\S]{0,120}?loops=(\d+)/);
    expect(unreadSubplanLoopMatch).not.toBeNull();
    expect(Number(unreadSubplanLoopMatch?.[1])).toBeLessThan(chRows.length);

    // 5. listDms plan: threadless DMs skip `CTE followed` completely (`never executed`)
    const dmsPlan = (
      await explainCaptured(
        f.db,
        (q) => q.includes("unnest") && q.includes("channel_reads"),
        () => listDms(f.db, actor.id, orgId),
      )
    ).join("\n");
    expect(dmsPlan).toContain("CTE followed");
    expect(dmsPlan).toMatch(/CTE followed[\s\S]{0,200}never executed/);

    // 6. listThreads(tab="all", limit=5): CTE top_page limits BEFORE enrichment (root lookup loops <= 6, not 41!)
    const threadsAllPlan = (
      await explainCaptured(
        f.db,
        (q) => q.includes("top_page"),
        () => listThreads(f.db, actor.id, { orgId, tab: "all", limit: 5 }),
      )
    ).join("\n");
    expect(threadsAllPlan).toContain("CTE top_page");
    // Root lookup inside top_page must only probe limit+1 (6) rows, never all 41 threads!
    const topPageSection = threadsAllPlan.slice(threadsAllPlan.indexOf("CTE top_page"));
    const rootLimitLoops = topPageSection.match(/->\s+Limit\s+\(actual .*?rows=1(?:\.00)? loops=(\d+)\)/);
    expect(rootLimitLoops).not.toBeNull();
    expect(Number(rootLimitLoops?.[1])).toBeLessThanOrEqual(6);

    // 7. Selective tabs use `CTE seed` instead of scanning every reply in every channel
    for (const opts of [
      { tab: "working" as const },
      { tab: "closed" as const },
      { unreadOnly: true },
      { needsYou: true },
    ]) {
      const seedPlan = (
        await explainCaptured(
          f.db,
          (q) => q.includes("top_page"),
          () => listThreads(f.db, actor.id, { orgId, ...opts }),
        )
      ).join("\n");
      expect(seedPlan).toContain("CTE seed");
    }
  });
});
