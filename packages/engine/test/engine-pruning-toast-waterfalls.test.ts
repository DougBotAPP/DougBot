import { afterEach, describe, expect, test } from "bun:test";
import { createFakeWhatsAppGateway, type RealtimeEvent, userTopic } from "@dougbot/adapters";
import { and, countQueries, type Database, eq, rowsOf, schema, sql, tracingLogger } from "@dougbot/db";
import {
  boardColumns,
  cardVia,
  carryOver,
  createAgent,
  createCalendarEvent,
  createChannel,
  createChannelCategory,
  createIssue,
  createIssueColumn,
  createOrganization,
  createWhatsAppAccount,
  DEFAULT_PARTITION_MARGIN_MS,
  deleteIssueColumn,
  describeMessages,
  draftRunSkill,
  enableCaches,
  enqueueMany,
  ensureRightHand,
  getDougCentralDay,
  getMessage,
  handleWhatsAppEvent,
  insertMessage,
  invitableAgentIds,
  inviteEarlyAccess,
  lodiFor,
  type Message,
  markChannelDeleted,
  messagePartitionBounds,
  NEW_AGENT_DEFAULTS,
  notify,
  openPersonAgentDm,
  placeChannel,
  placeChannelCategory,
  postPersonMessage,
  publishMessageActions,
  purgeChannel,
  resolveApprovers,
  rightHandDm,
  runChain,
  saveSkill,
  startRunWhatsAppTyping,
  updateWhatsAppAccount,
  uuidv7TimestampMs,
} from "../src";
import { routineOfRun } from "../src/background";
import { pieceOf } from "../src/cli-session/pieces";
import {
  messageTimestampBounds,
  selectMessagesByIdsPruned,
  selectOneMessagePruned,
} from "../src/message-partition-query";
import { toldNotToAsk } from "../src/no-ask";
import { settleReach } from "../src/reach";
import { personLocale, triggerPerson } from "../src/requester";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  enableCaches(false);
  const current = f;
  f = undefined;
  await current?.close();
});

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("expected value");
  return v;
}

/** Captures every Drizzle SQL string executed inside `fn` along with the return value. */
async function captureSql<T>(fn: () => Promise<T>): Promise<{ result: T; queries: string[] }> {
  const queries: string[] = [];
  const orig = tracingLogger.logQuery as (query?: string, params?: unknown[]) => void;
  (tracingLogger as { logQuery: (query?: string, params?: unknown[]) => void }).logQuery = (q, p) => {
    if (typeof q === "string") queries.push(q);
    orig.call(tracingLogger, q, p);
  };
  try {
    const result = await fn();
    return { result, queries };
  } finally {
    (tracingLogger as { logQuery: (query?: string, params?: unknown[]) => void }).logQuery = orig;
  }
}

/** Ensures 27 monthly partitions on `messages` (23 past + current + 2 ahead + default). */
async function ensure27Partitions(db: Database): Promise<number> {
  const now = new Date();
  const baseYear = now.getUTCFullYear();
  const baseMonth = now.getUTCMonth();
  for (let offset = -23; offset < 0; offset++) {
    const start = new Date(Date.UTC(baseYear, baseMonth + offset, 1));
    const end = new Date(Date.UTC(baseYear, baseMonth + offset + 1, 1));
    const name = `messages_${start.getUTCFullYear()}_${String(start.getUTCMonth() + 1).padStart(2, "0")}`;
    await db.execute(
      sql.raw(
        `CREATE TABLE IF NOT EXISTS "${name}" PARTITION OF "messages" FOR VALUES FROM ('${start.toISOString()}') TO ('${end.toISOString()}')`,
      ),
    );
  }
  const parts = rowsOf<{ name: string }>(
    await db.execute(sql`
      select c.relname as name from pg_inherits i
      join pg_class c on c.oid = i.inhrelid
      join pg_class p on p.oid = i.inhparent
      where p.relname = 'messages' order by 1`),
  );
  return parts.length;
}

function uniquePartitionsInPlan(planLines: string[]): string[] {
  const seen = new Set<string>();
  for (const line of planLines) {
    for (const match of line.matchAll(/\bmessages_(?:\d{4}_\d{2}|default)\b/g)) {
      seen.add(match[0]);
    }
  }
  return [...seen].sort();
}

describe("UUIDv7 messages partition pruning Phase 2", () => {
  test("prunes 27 partitions to <=2 on UUIDv7 hit and falls back transparently for backdated and UUIDv4 rows", async () => {
    f = await setup();
    const { db, org, owner, general, agent } = f;
    expect(await ensure27Partitions(db)).toBe(27);

    // 1. Normal UUIDv7 message
    const normal = await postPersonMessage({ db, pubsub: f.pubsub }, owner.id, org.id, general.id, {
      body: "não me pergunte nada, decide você",
    });

    // 2. Backdated row: UUIDv7 minted NOW, created_at 6 months ago (different partition!)
    const sixMonthsAgo = new Date(Date.now() - 180 * 24 * 3600_000);
    const backdatedId = Bun.randomUUIDv7();
    await db.insert(schema.messages).values({
      id: backdatedId,
      orgId: org.id,
      channelId: general.id,
      authorType: "person",
      authorUserId: owner.id,
      body: "don't ask me, decide on your own",
      origin: "app",
      createdAt: sixMonthsAgo,
      meta: { actionCard: { kind: "approvals", params: { approvalIds: ["a1"] } } },
    });

    // 3. Legacy UUIDv4 row (not a UUIDv7 -> bounds returns null -> runs unpruned directly)
    const v4Id = crypto.randomUUID();
    await db.insert(schema.messages).values({
      id: v4Id,
      orgId: org.id,
      channelId: general.id,
      authorType: "agent",
      authorAgentId: agent.id,
      body: "legacy v4 message",
      createdAt: sixMonthsAgo,
      meta: { actionCard: { kind: "approvals", params: { approvalIds: ["a2"] } } },
    });

    // Verify EXPLAIN ANALYZE on UNION ALL LIMIT 1 hits <=2 partitions and skips fallback branch on hit
    const bounds = messagePartitionBounds([normal.id]);
    expect(bounds).not.toBeNull();
    expect(uuidv7TimestampMs(v4Id)).toBeNull();
    expect(messagePartitionBounds([v4Id])).toBeNull();
    expect(messageTimestampBounds(sixMonthsAgo)).not.toBeNull();
    expect(DEFAULT_PARTITION_MARGIN_MS).toBe(3_600_000);

    const plan = rowsOf<{ "QUERY PLAN": string }>(
      await db.execute(
        sql`EXPLAIN (ANALYZE, BUFFERS)
          (select body, author_type from messages
            where org_id = ${org.id}::uuid and id = ${normal.id}::uuid
              and created_at >= ${bounds?.from.toISOString()}::timestamptz
              and created_at <= ${bounds?.to.toISOString()}::timestamptz
            limit 1)
          union all
          (select body, author_type from messages
            where org_id = ${org.id}::uuid and id = ${normal.id}::uuid
            limit 1)
          limit 1`,
      ),
    ).map((r) => r["QUERY PLAN"]);
    const executed = uniquePartitionsInPlan(plan.filter((l) => !l.includes("(never executed)")));
    expect(executed.length).toBeLessThanOrEqual(2);

    // Single-ID helpers find normal, backdated, and UUIDv4 rows in 1 SQL statement each
    expect(await countQueries(() => toldNotToAsk(db, org.id, normal.id))).toEqual({ result: true, queries: 1 });
    expect(await countQueries(() => toldNotToAsk(db, org.id, backdatedId))).toEqual({ result: true, queries: 1 });
    expect(await countQueries(() => triggerPerson({ db, orgId: org.id, triggerMessageId: backdatedId }))).toMatchObject(
      { queries: 1, result: { id: owner.id } },
    );
    expect(
      await cardVia(db, org.id, v4Id, "approvals", (p) => Array.isArray(p.approvalIds) && p.approvalIds.includes("a2")),
    ).toBe(agent.id);

    // Multi-ID pruned lookup finds normal + backdated + UUIDv4 with zero missed rows
    const described = await describeMessages(db, org.id, [normal.id, backdatedId, v4Id]);
    expect(described.map((m) => m.id).sort()).toEqual([normal.id, backdatedId, v4Id].sort());

    // Multi-ID helper with all-UUIDv7 batch including 1 backdated row falls back only for the missing ID
    const mixedV7 = await selectMessagesByIdsPruned([normal.id, backdatedId], (batchIds, bound) =>
      db
        .select({ id: schema.messages.id })
        .from(schema.messages)
        .where(
          and(
            eq(schema.messages.orgId, org.id),
            sql`${schema.messages.id} = any(${`{${batchIds.join(",")}}`}::uuid[])`,
            bound,
          ),
        ),
    );
    expect(mixedV7.map((r) => r.id).sort()).toEqual([normal.id, backdatedId].sort());

    // cli-session/pieces scalar subquery with UNION ALL LIMIT 1 handles normal, backdated, and UUIDv4 triggers
    const issue = await createIssue({ db, pubsub: f.pubsub }, { type: "person", userId: owner.id }, org.id, {
      title: "Piece task",
    });
    const backdatedTaskTrigger = Bun.randomUUIDv7();
    await db.insert(schema.messages).values({
      id: backdatedTaskTrigger,
      orgId: org.id,
      channelId: general.id,
      authorType: "person",
      authorUserId: owner.id,
      body: "task trigger",
      createdAt: sixMonthsAgo,
      meta: { issueId: issue.id },
    });
    expect(
      await pieceOf(
        db,
        {
          orgId: org.id,
          channelId: general.id,
          issueId: null,
          triggerMessageId: backdatedTaskTrigger,
        },
        general.id,
      ),
    ).toEqual({ kind: "task", id: issue.id });

    // routineOfRun & publishMessageActions find backdated messages
    expect(await routineOfRun(db, { orgId: org.id, triggerMessageId: backdatedId })).toBeNull();
    await publishMessageActions({ db, pubsub: f.pubsub }, org.id, backdatedId);

    // updateMessageByIdPruned (settleReach) updates a backdated message cleanly
    const [backdatedAgentMsg] = await db
      .insert(schema.messages)
      .values({
        id: Bun.randomUUIDv7(),
        orgId: org.id,
        channelId: general.id,
        authorType: "agent",
        authorAgentId: agent.id,
        body: "hi @other",
        createdAt: sixMonthsAgo,
        meta: {},
      })
      .returning();
    const backdatedMsg = must(backdatedAgentMsg);
    const otherAgent = await createAgent(
      db,
      owner.id,
      org.id,
      { name: "Ops", handle: "ops", role: "Ops", instructions: "Ops" },
      NEW_AGENT_DEFAULTS,
    );
    const entries = await settleReach({ db, pubsub: f.pubsub }, backdatedMsg as Message, {
      blocked: [otherAgent.id],
    });
    expect(entries).toHaveLength(1);
    const updatedRow = await selectOneMessagePruned(backdatedMsg.id, (bound) =>
      db
        .select({ meta: schema.messages.meta })
        .from(schema.messages)
        .where(and(eq(schema.messages.orgId, org.id), eq(schema.messages.id, backdatedMsg.id), bound))
        .limit(1),
    );
    expect(Array.isArray(updatedRow?.meta?.reach)).toBe(true);

    // authority.runChain hits caches.recentMessages (0 DB queries on warm cache)
    const [runRow] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: normal.id,
        triggerMessageId: normal.id,
        trigger: "mention",
        hop: 1,
        status: "done",
      })
      .returning();
    const chainRun = must(runRow);
    enableCaches(true);
    // Warm caches.recentMessages via real getMessage (stores full DB Message row)
    expect(await getMessage(db, org.id, normal.id)).not.toBeNull();
    const firstChain = await runChain(db, org.id, chainRun.id);
    expect(firstChain).toEqual({ agentIds: [agent.id], runIds: [chainRun.id], rootMessageId: normal.id });
    const warmChain = await countQueries(() => runChain(db, org.id, chainRun.id));
    expect(warmChain.queries).toBe(0);
    expect(warmChain.result).toEqual(firstChain);
  });
});

describe("Giant TOAST SELECT * elimination", () => {
  test("narrow projections avoid fetching agent_runs.transcript, agents.instructions, and skills.body", async () => {
    f = await setup();
    const { db, org, owner, general, agent } = f;
    const huge = "x".repeat(60_000);
    const msg = await postPersonMessage({ db, pubsub: f.pubsub }, owner.id, org.id, general.id, { body: "deploy it" });
    const [run] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: msg.id,
        triggerMessageId: msg.id,
        trigger: "mention",
        hop: 1,
        status: "done",
        transcript: { messages: [{ role: "user", content: huge }] },
      })
      .returning();
    const savedRun = must(run);
    await db.insert(schema.agentRunSteps).values([
      {
        orgId: org.id,
        runId: savedRun.id,
        seq: 1,
        kind: "tool_call",
        data: { toolUseId: "t1", name: "list_issues", input: {} },
      },
      {
        orgId: org.id,
        runId: savedRun.id,
        seq: 2,
        kind: "tool_result",
        data: { toolUseId: "t1", name: "list_issues", content: "ok", isError: false },
      },
    ]);

    const draftCap = await captureSql(() => draftRunSkill(db, owner.id, org.id, savedRun.id));
    const runSelects = draftCap.queries.filter((q) => /from "agent_runs"/i.test(q));
    expect(runSelects.length).toBeGreaterThan(0);
    for (const q of runSelects) expect(q).not.toContain('"transcript"');

    await ensureRightHand(db, org.id);
    const lodiCap = await captureSql(() => lodiFor(db, org.id, owner.id));
    const rhDmCap = await captureSql(() => rightHandDm(db, org.id, owner.id));
    const invCap = await captureSql(() => invitableAgentIds(db, org.id, [agent.id]));
    const lodi = must(lodiCap.result);
    expect(rhDmCap.result.lodi.id).toBe(lodi.id);
    for (const q of [...lodiCap.queries, ...rhDmCap.queries, ...invCap.queries].filter((s) =>
      /from "agents"/i.test(s),
    )) {
      expect(q).not.toContain('"instructions"');
      expect(q).not.toContain('"appearance"');
    }
    expect(invCap.result).toEqual([agent.id]);
  });
});

describe("carry.ts, N+1 write loops, requester cache, and waterfalls", () => {
  test("carryOver hoists takenHandles, pre-fetches agentSkills, merges agent UPDATEs, bulk inserts skills, and batches audit", async () => {
    f = await setup();
    const { db, org: sourceOrg, owner, keyWrapper, artifactDeps, pubsub } = f;
    const { organization: targetOrg } = await createOrganization(db, owner.id, { name: "Target" });

    const createdAgents: Array<{ id: string }> = [];
    for (let i = 0; i < 4; i++) {
      const a = await createAgent(
        db,
        owner.id,
        sourceOrg.id,
        { name: `Bot ${i}`, handle: `bot${i}`, role: `Role ${i}`, instructions: `Instr ${i}` },
        NEW_AGENT_DEFAULTS,
      );
      await db
        .update(schema.agents)
        .set({
          houseTemplate: `tpl-${i}`,
          appearance: { color: "#112233", eyes: "round", accessory: "none" },
        })
        .where(eq(schema.agents.id, a.id));
      for (let s = 0; s < 3; s++) {
        const sk = await saveSkill({ db, blobs: artifactDeps.blobs }, owner.id, sourceOrg.id, {
          name: `skill-${i}-${s}`,
          description: `Skill ${i}-${s}`,
          body: `Do step ${i}-${s}`,
          metadata: {},
          source: "manual",
        });
        await db
          .insert(schema.agentSkills)
          .values({ orgId: sourceOrg.id, agentId: a.id, skillId: sk.id, enabled: true });
      }
      createdAgents.push(a);
    }

    const cap = await captureSql(() =>
      carryOver(
        {
          connectors: { db, keyWrappers: [keyWrapper], publicUrl: "https://chat.example.com", oauthApps: {} },
          skills: () => ({ db, blobs: artifactDeps.blobs }),
          pubsub,
        },
        owner.id,
        targetOrg.id,
        { agentIds: createdAgents.map((a) => a.id) },
      ),
    );
    expect(cap.result.agents).toHaveLength(4);
    expect(cap.result.skills).toBe(12);
    expect(cap.result.skipped).toEqual([]);

    // 1 batched agent_skills SELECT across all 4 agents (not 4!)
    const agentSkillSelects = cap.queries.filter((q) => /from "agent_skills"/i.test(q));
    expect(agentSkillSelects).toHaveLength(1);
    // 1 bulk agent_skills INSERT per agent = 4 (not 12!)
    const agentSkillInserts = cap.queries.filter((q) => /insert into "agent_skills"/i.test(q));
    expect(agentSkillInserts).toHaveLength(4);
    // 1 merged UPDATE agents per agent for houseTemplate+appearance = 4 (not 8!)
    const agentUpdates = cap.queries.filter(
      (q) => /update "agents" set/i.test(q) && q.includes("house_template") && q.includes("appearance"),
    );
    expect(agentUpdates).toHaveLength(4);
    // 1 batched multi-row audit INSERT for all 4 agent.carried entries (4 value tuples in 1 INSERT statement!)
    const multiRowAuditInserts = cap.queries.filter(
      (q) => /insert into "audit_log"/i.test(q) && (q.match(/\),\s*\(/g) ?? []).length === 3,
    );
    expect(multiRowAuditInserts).toHaveLength(1);

    const carriedAudit = await db
      .select({ action: schema.auditLog.action })
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.orgId, targetOrg.id), eq(schema.auditLog.action, "agent.carried")));
    expect(carriedAudit).toHaveLength(4);
  });

  test("deleteIssueColumn moves 25 issues and inserts activity in 2 bulk SQL statements", async () => {
    f = await setup();
    const { db, org, owner, pubsub } = f;
    const cols = await boardColumns(db, org.id);
    const todo = must(cols.find((c) => c.stage === "todo"));
    const done = must(cols.find((c) => c.stage === "done"));
    const extraCols = await createIssueColumn({ db, pubsub }, owner.id, org.id, {
      stage: "todo",
      name: "Backlog",
    });
    const extra = must(extraCols.find((c) => c.name === "Backlog"));

    await db.insert(schema.issues).values(
      Array.from({ length: 25 }, (_, i) => ({
        orgId: org.id,
        number: i + 1,
        title: `Task ${i}`,
        status: "todo" as const,
        columnId: extra.id,
        createdByType: "person" as const,
        createdById: owner.id,
      })),
    );
    expect(todo.id).not.toBe(extra.id);

    const cap = await captureSql(() => deleteIssueColumn({ db, pubsub }, owner.id, org.id, extra.id, done.id));
    expect(cap.queries.filter((q) => /update "issues" set/i.test(q))).toHaveLength(1);
    expect(cap.queries.filter((q) => /insert into "issue_activity"/i.test(q))).toHaveLength(1);

    const moved = await db
      .select({ status: schema.issues.status, columnId: schema.issues.columnId })
      .from(schema.issues)
      .where(eq(schema.issues.orgId, org.id));
    expect(moved).toHaveLength(25);
    expect(moved.every((m) => m.status === "done" && m.columnId === done.id)).toBe(true);
    const activity = await db
      .select({ event: schema.issueActivity.event })
      .from(schema.issueActivity)
      .where(eq(schema.issueActivity.orgId, org.id));
    expect(activity).toHaveLength(25);
  });

  test("channel-categories writeOrder and placeChannelCategory use a single UPDATE FROM unnest", async () => {
    f = await setup();
    const { db, org, owner } = f;
    const chIds: string[] = [];
    for (let i = 0; i < 12; i++) {
      const ch = await createChannel(db, owner.id, org.id, { name: `ch-${i}`, visibility: "public" });
      chIds.push(ch.id);
    }
    const cat = await createChannelCategory(db, owner.id, org.id, { name: "Group A", channelIds: chIds });
    const moveCap = await captureSql(() =>
      placeChannel(db, owner.id, org.id, must(chIds[11]), { categoryId: cat.id, beforeChannelId: must(chIds[0]) }),
    );
    expect(moveCap.queries.filter((q) => /update "channels"/i.test(q))).toHaveLength(1);
    expect(moveCap.queries.some((q) => /from unnest\(/i.test(q))).toBe(true);

    const cats = [cat];
    for (let i = 0; i < 8; i++) {
      cats.push(await createChannelCategory(db, owner.id, org.id, { name: `Cat ${i}` }));
    }
    const lastCat = must(cats[8]);
    const firstCat = must(cats[0]);
    const reorderCap = await captureSql(() =>
      placeChannelCategory(db, owner.id, org.id, lastCat.id, { beforeCategoryId: firstCat.id }),
    );
    expect(reorderCap.queries.filter((q) => /update "channel_categories"/i.test(q))).toHaveLength(1);
    expect(reorderCap.queries.some((q) => /from unnest\(/i.test(q))).toBe(true);

    const ordered = await db
      .select({ id: schema.channelCategories.id, position: schema.channelCategories.position })
      .from(schema.channelCategories)
      .where(eq(schema.channelCategories.orgId, org.id));
    expect(ordered.find((c) => c.id === lastCat.id)?.position).toBe(0);
    expect(ordered.find((c) => c.id === firstCat.id)?.position).toBe(1);
  });

  test("purgeChannel clears notifications across many users in bulk and emits exact live events", async () => {
    f = await setup();
    const { db, org, owner, pubsub } = f;
    const ch = await createChannel(db, owner.id, org.id, { name: "temp", visibility: "public" });
    const users = [owner];
    for (let i = 0; i < 8; i++) users.push(await addMember(db, org.id, "member", `u${i}`));

    const received: Record<string, RealtimeEvent[]> = {};
    const unsubs = users.map((u) => {
      received[u.id] = [];
      return pubsub.subscribe(userTopic(org.id, u.id), (ev) => received[u.id]?.push(ev as RealtimeEvent));
    });
    try {
      for (const u of users) {
        await notify(
          { db, pubsub },
          {
            orgId: org.id,
            userIds: [u.id],
            kind: "mention",
            groupKey: `m:${ch.id}:${u.id}`,
            source: { channelId: ch.id },
            latest: { text: "ping" },
          },
        );
        await notify(
          { db, pubsub },
          {
            orgId: org.id,
            userIds: [u.id],
            kind: "routine_alert",
            groupKey: `ra:${ch.id}:${u.id}`,
            source: { channelId: ch.id },
            latest: { text: "alert" },
          },
        );
      }
      for (const u of users) received[u.id] = [];

      await db.transaction((tx) => markChannelDeleted(tx, org.id, ch.id));
      const cap = await captureSql(() => purgeChannel({ db, pubsub }, org.id, ch.id));
      // 1 bulk UPDATE (routine alerts) + 1 bulk DELETE (non-approval) + 1 grouped counts query + 1 tx cleanup DELETE
      expect(cap.queries.filter((q) => /update "notifications"/i.test(q))).toHaveLength(1);
      expect(cap.queries.filter((q) => /delete from "notifications"/i.test(q))).toHaveLength(2);

      for (const u of users) {
        const types = (received[u.id] ?? []).map((e) => e.type);
        expect(types).toContain("notification.upserted");
        expect(types).toContain("notification.removed");
        expect(types).toContain("notification.counts");
      }
      // Routine alerts survived without channelId; mentions were deleted
      const surviving = await db
        .select({ kind: schema.notifications.kind, source: schema.notifications.source })
        .from(schema.notifications)
        .where(eq(schema.notifications.orgId, org.id));
      expect(surviving).toHaveLength(users.length);
      expect(surviving.every((n) => n.kind === "routine_alert" && !n.source.channelId)).toBe(true);
    } finally {
      for (const u of unsubs) u();
    }
  });

  test("enqueueMany inserts multiple outbox jobs in 1 SQL statement and honors dedupeKey", async () => {
    f = await setup();
    const { db, org } = f;
    const cap = await captureSql(() =>
      enqueueMany(db, [
        { orgId: org.id, kind: "search.index", payload: { kind: "context_item", sourceId: "a" }, dedupeKey: "k:a" },
        { orgId: org.id, kind: "search.index", payload: { kind: "context_item", sourceId: "b" }, dedupeKey: "k:b" },
        { orgId: org.id, kind: "search.index", payload: { kind: "context_item", sourceId: "c" }, dedupeKey: "k:a" },
      ]),
    );
    expect(cap.queries).toHaveLength(1);
    expect(cap.result).toBe(2);
  });

  test("inviteEarlyAccess pre-fetches invitations, users, and waitlist in 3 queries and skips tx for already-handled emails", async () => {
    f = await setup();
    const { db } = f;
    const now = new Date("2026-06-01T12:00:00Z");
    const emails = Array.from({ length: 12 }, (_, i) => `early${i}@example.com`);
    // Seed 10 already invited emails
    await inviteEarlyAccess(db, { emails: emails.slice(0, 10), resend: false, publicUrl: "https://dougbot.app" }, now);

    // Re-run with resend: false across 10 already-invited emails -> ONLY 3 batched SELECTs, 0 writes/transactions!
    const allSkipCap = await captureSql(() =>
      inviteEarlyAccess(db, { emails: emails.slice(0, 10), resend: false, publicUrl: "https://dougbot.app" }, now),
    );
    expect(allSkipCap.result.every((r) => r.outcome === "already_invited")).toBe(true);
    expect(allSkipCap.queries).toHaveLength(3);

    // Re-run with resend: false across those 10 already-invited + 2 new emails
    const cap = await captureSql(() =>
      inviteEarlyAccess(db, { emails, resend: false, publicUrl: "https://dougbot.app" }, now),
    );
    expect(cap.result.slice(0, 10).every((r) => r.outcome === "already_invited")).toBe(true);
    expect(cap.result.slice(10).every((r) => r.outcome === "invited")).toBe(true);
    // Only 1 batched SELECT on invitations and waitlist_entries (NOT 12 each!)
    expect(cap.queries.filter((q) => /select .* from "early_access_invitations"/i.test(q))).toHaveLength(1);
    expect(cap.queries.filter((q) => /select .* from "waitlist_entries"/i.test(q))).toHaveLength(1);
  });

  test("personLocale short-circuits on valid preferred (0 DB queries) and caches userLocales (1->0 RTT)", async () => {
    f = await setup();
    const { db, owner } = f;
    await db.update(schema.users).set({ locale: "pt-BR" }).where(eq(schema.users.id, owner.id));

    // Valid preferred short-circuits with 0 SQL queries even with caches off
    const direct = await countQueries(() => personLocale(db, owner.id, "pt-BR"));
    expect(direct).toEqual({ result: "pt-BR", queries: 0 });

    // With caches on, 1st call queries DB, 2nd call hits caches.userLocales (0 queries)
    enableCaches(true);
    const first = await countQueries(() => personLocale(db, owner.id));
    expect(first).toEqual({ result: "pt-BR", queries: 1 });
    const second = await countQueries(() => personLocale(db, owner.id));
    expect(second).toEqual({ result: "pt-BR", queries: 0 });

    // Inside a transaction, bypasses cache
    const inTx = await db.transaction((tx) => countQueries(() => personLocale(tx, owner.id)));
    expect(inTx).toEqual({ result: "pt-BR", queries: 1 });
  });

  test("getDougCentralDay batches openTasks and personalEvents across workspaces while isolating broken calendars", async () => {
    f = await setup();
    const { db, org, owner } = f;
    const extraOrgs = [];
    for (let i = 0; i < 4; i++) {
      const { organization } = await createOrganization(db, owner.id, { name: `WS ${i}` });
      extraOrgs.push(organization);
      await createIssue({ db, pubsub: f.pubsub }, { type: "person", userId: owner.id }, organization.id, {
        title: `Task ${i}`,
        assignees: [{ type: "person", id: owner.id }],
      });
      await createCalendarEvent({ db, pubsub: f.pubsub }, owner.id, organization.id, {
        title: `Meeting ${i}`,
        start: "2026-03-09T13:00:00Z",
        end: "2026-03-09T14:00:00Z",
        participants: [],
      });
    }
    // Also add a workspace where owner is non-admin member + one broken calendar
    const otherOwner = await addMember(db, org.id, "member", "other");
    const { organization: memberWs } = await createOrganization(db, otherOwner.id, { name: "Member WS" });
    await db.insert(schema.organizationMembers).values({ orgId: memberWs.id, userId: owner.id, role: "member" });
    await createIssue({ db, pubsub: f.pubsub }, { type: "person", userId: otherOwner.id }, memberWs.id, {
      title: "Member task",
      assignees: [{ type: "person", id: owner.id }],
    });
    const brokenOrg = must(extraOrgs[3]);
    await db.insert(schema.calendarEvents).values({
      orgId: brokenOrg.id,
      title: "Bad rule",
      createdByType: "person",
      createdById: owner.id,
      startAt: new Date("2026-03-09T04:00:00.000Z"),
      endAt: new Date("2026-03-10T04:00:00.000Z"),
      rule: { freq: "invalid" },
    });

    const cap = await captureSql(() =>
      getDougCentralDay({ db }, owner.id, "2026-03-09T04:00:00.000Z", "2026-03-10T04:00:00.000Z"),
    );
    expect(cap.result.unavailable).toEqual([brokenOrg.id]);
    expect(cap.result.tasks).toHaveLength(4); // 3 healthy admin orgs + 1 member org
    expect(cap.result.events).toHaveLength(3); // 3 healthy orgs with meetings
    // Batched: 2 issues queries (admin batch + non-admin batch) + 1 calendar_events query across ALL 6 workspaces!
    expect(cap.queries.filter((q) => /from "issues"/i.test(q))).toHaveLength(2);
    expect(cap.queries.filter((q) => /from "calendar_events"/i.test(q))).toHaveLength(1);
  });

  test("startRunWhatsAppTyping uses narrow projections for whatsapp_accounts and whatsapp_chats", async () => {
    f = await setup();
    const { db, org, owner, agent, keyWrapper, pubsub } = f;
    const gateway = createFakeWhatsAppGateway();
    const waDeps = {
      db,
      gateway,
      keyWrappers: [keyWrapper],
      pubsub,
      hookBase: "http://dougbot:3000",
    };
    const acc = await createWhatsAppAccount(waDeps, owner.id, org.id, { label: "Main" });
    const secret = gateway.last("connect")?.webhookUrl.split("/").at(-1) as string;
    await handleWhatsAppEvent(waDeps, secret, {
      event: "Connected",
      data: { status: "open", jid: "5511911112222:3@s.whatsapp.net", pushName: "DougBot" },
      instanceId: "instance-1",
    });
    await updateWhatsAppAccount(waDeps, owner.id, org.id, acc.id, { agentId: agent.id, agentOn: true });
    const [chat] = await db
      .insert(schema.whatsappChats)
      .values({
        orgId: org.id,
        accountId: acc.id,
        jid: "5511999999999@s.whatsapp.net",
        group: false,
        memberUserId: owner.id,
      })
      .returning();
    const savedChat = must(chat);
    const dm = await openPersonAgentDm(db, org.id, owner.id, agent.id);
    const meta = { whatsapp: { accountId: acc.id, chatId: savedChat.id, relayed: { ids: ["wa-1"] } } };
    await insertMessage(db, {
      orgId: org.id,
      channelId: dm.id,
      author: { type: "person", userId: owner.id },
      body: "hi",
      meta,
    });

    const cap = await captureSql(() =>
      startRunWhatsAppTyping(
        { db, gateway, keyWrappers: [keyWrapper], typingRefreshMs: 0 },
        { orgId: org.id, channelId: dm.id, agentId: agent.id, background: false },
        { kind: "dm", visibility: "private" },
        { meta },
      ),
    );
    expect(cap.result).not.toBeNull();
    await cap.result?.stop();
    const accQuery = cap.queries.find((q) => /from "whatsapp_accounts"/i.test(q));
    const chatQuery = cap.queries.find((q) => /from "whatsapp_chats"/i.test(q));
    expect(accQuery).toBeDefined();
    expect(accQuery).not.toContain('"auto_reply"');
    expect(accQuery).not.toContain('"pix_config"');
    expect(chatQuery).toBeDefined();
    expect(chatQuery).not.toContain('"suggestion"');
  });

  test("resolveApprovers queries organization_members once for 5 named people and skips redundant namesOf", async () => {
    f = await setup();
    const { db, org, owner, agent } = f;
    const handles: string[] = [];
    for (let i = 0; i < 5; i++) {
      await addMember(db, org.id, "member", `approver${i}`);
      handles.push(`@approver${i}`);
    }

    const cap = await captureSql(() =>
      resolveApprovers({ db, orgId: org.id, agentId: agent.id }, { people: handles }, owner.id),
    );
    expect(cap.result.ok).toBe(true);
    if (cap.result.ok) {
      expect(cap.result.approvers.userIds).toHaveLength(5);
    }
    // 1 member-list join query for all 5 people (not 5!) and 0 standalone users queries!
    const memberListQueries = cap.queries.filter((q) => /inner join "users"/i.test(q));
    expect(memberListQueries).toHaveLength(1);
    const standaloneUsersQueries = cap.queries.filter((q) => /from "users" where/i.test(q));
    expect(standaloneUsersQueries).toHaveLength(0);
  });
});
