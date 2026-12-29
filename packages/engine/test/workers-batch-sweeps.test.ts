import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  type ApprovalPortals,
  createFakeApprovalPortal,
  createFakeEmailSender,
  createMemoryBlobStore,
  createMemoryPubSub,
  type RealtimeEvent,
  userTopic,
} from "@dougbot/adapters";
import { and, countQueries, type Database, eq, inArray, schema, sql } from "@dougbot/db";
import { createTestDatabase, statementsDuring } from "@dougbot/db/testing";
import { HOME_WIDGET_LIMITS } from "@dougbot/ui/home-widgets";
import {
  ACCOUNT_CONTACT_JOB,
  applyMemoryReview,
  backfillListWeeks,
  bumpMemoryReviewEpoch,
  createEmbeddedApprovalPortal,
  createWorkspacePortals,
  DIGEST_AFTER_MS,
  ESSENTIAL_MEMORY_BUDGET_CHARS,
  enableAccountContacts,
  enqueue,
  enqueueAccountContacts,
  enqueueBatch,
  enqueueIdleMemoryReviews,
  enqueueSkillUpdates,
  ensureRightHandRondas,
  expireQuestions,
  listHomeWidgets,
  MEMORY_ITEM_LIMIT,
  MEMORY_REVIEW_IDLE_MS,
  MEMORY_REVIEW_JOB,
  portalsToStep,
  portalsWithoutFinance,
  postAutonomyDigests,
  RIGHT_HAND,
  resolveStaleQuestionNotifications,
  runHomeWidgetRoutines,
  SKILL_UPDATES_JOB,
  startCooledRoutineRuns,
} from "../src";
import { startGatheredRuns } from "../src/routine-events";

let sharedHandle: Awaited<ReturnType<typeof createTestDatabase>> | undefined;
const CLOUD = "https://app.agentes.chat";
const SELF_HOSTED = "https://self-hosted.example.com";

beforeAll(async () => {
  sharedHandle = await createTestDatabase();
});

beforeEach(async () => {
  if (!sharedHandle) throw new Error("test database not initialized");
  await sharedHandle.db.execute(
    sql`truncate table users, organizations, outbox, messages, agent_runs, agent_questions, autonomy_signals, notifications cascade`,
  );
});

afterEach(() => {
  enableAccountContacts(SELF_HOSTED, createFakeEmailSender());
});

afterAll(async () => {
  const handle = sharedHandle;
  sharedHandle = undefined;
  await handle?.close();
});

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("expected value in test fixture");
  return value;
}

async function openDb() {
  if (!sharedHandle) throw new Error("test database not initialized");
  return sharedHandle.db;
}

async function seedOrg(db: Database, ownerId: string, name: string, opts: { projectManagement?: boolean } = {}) {
  const [org] = await db.insert(schema.organizations).values({ name }).returning();
  if (!org) throw new Error("org seed failed");
  await db.insert(schema.organizationSettings).values({
    orgId: org.id,
    ...(opts.projectManagement !== undefined ? { projectManagement: opts.projectManagement } : {}),
  });
  await db.insert(schema.organizationMembers).values({
    orgId: org.id,
    userId: ownerId,
    role: "owner",
    handle: `owner_${org.id.slice(0, 8)}`,
    lastSeenAt: new Date(),
  });
  await db.insert(schema.orgRoles).values({
    orgId: org.id,
    name: "Todos",
    kind: "everyone",
    position: 999,
    permissions: ["post", "talk_to_agents", "view_all_agents"],
  });
  return org;
}

async function seedAgent(
  db: Database,
  orgId: string,
  ownerId: string | null,
  opts: { builtin?: typeof RIGHT_HAND | null; handle?: string } = {},
) {
  const [agent] = await db
    .insert(schema.agents)
    .values({
      orgId,
      name: opts.builtin === RIGHT_HAND ? "Lodi" : "Helper",
      handle: opts.handle ?? `ag_${crypto.randomUUID().slice(0, 8)}`,
      role: "assistant",
      instructions: "Help the team",
      model: "claude-sonnet-4-6",
      ownerUserId: ownerId,
      builtin: opts.builtin ?? null,
    })
    .returning();
  if (!agent) throw new Error("agent seed failed");
  return agent;
}

async function seedChannel(db: Database, orgId: string, opts: { kind?: "channel" | "dm"; dmKey?: string | null } = {}) {
  const [ch] = await db
    .insert(schema.channels)
    .values({
      orgId,
      name: `ch-${crypto.randomUUID().slice(0, 8)}`,
      kind: opts.kind ?? "channel",
      dmKey: opts.dmKey ?? null,
    })
    .returning();
  if (!ch) throw new Error("channel seed failed");
  return ch;
}

describe("periodic and startup worker batch sweeps: parity and SQL bounds", () => {
  test("enqueueBatch preserves column defaults, dedupe semantics, intra-batch dedupe, and chunking", async () => {
    const db = await openDb();
    expect(await countQueries(() => enqueueBatch(db, []))).toEqual({ result: 0, queries: 0 });

    // Pre-existing row with dedupeKey
    expect(
      await enqueue(db, {
        orgId: null,
        kind: "test.batch",
        payload: { n: 0 },
        dedupeKey: "dup:0",
      }),
    ).toBe(true);

    const runAt = new Date("2027-01-01T12:00:00Z");
    const inputs = [
      // Conflicts with pre-existing row
      { orgId: null, kind: "test.batch", payload: { n: 0 }, dedupeKey: "dup:0" },
      // Intra-batch duplicate: first wins
      { orgId: null, kind: "test.batch", payload: { n: 1 }, dedupeKey: "dup:1", runAt, maxAttempts: 3 },
      { orgId: null, kind: "test.batch", payload: { n: 99 }, dedupeKey: "dup:1" },
      // Unkeyed rows: both inserted (null dedupeKey does not conflict)
      { orgId: null, kind: "test.batch", payload: { n: 2 } },
      { orgId: null, kind: "test.batch", payload: { n: 3 } },
      // Distinct keyed rows across chunk boundary
      ...Array.from({ length: 5 }, (_, i) => ({
        orgId: null,
        kind: "test.batch",
        payload: { n: 10 + i },
        dedupeKey: `k:${i}`,
      })),
    ];

    // chunkSize = 4 over 10 inputs -> ceil(10 / 4) = 3 statements
    const { result: written, queries } = await countQueries(() => enqueueBatch(db, inputs, 4));
    expect(written).toBe(8);
    expect(queries).toBe(3);

    const rows = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, "test.batch"));
    expect(rows).toHaveLength(9);
    const keyed = rows.find((r) => r.dedupeKey === "dup:1");
    expect(keyed?.payload).toEqual({ n: 1 });
    expect(keyed?.maxAttempts).toBe(3);
    expect(keyed?.nextAttemptAt.toISOString()).toBe(runAt.toISOString());
    const unkeyed = rows.filter((r) => r.dedupeKey === null);
    expect(unkeyed).toHaveLength(2);
    expect(unkeyed.every((r) => r.maxAttempts === 8)).toBe(true);
  });

  test("enqueueAccountContacts projects user columns and enqueues in 2 SQL statements", async () => {
    const db = await openDb();
    const users = Array.from({ length: 50 }, (_, i) => ({
      id: `u_ac_${i}`,
      name: `User ${i}`,
      email: `u${i}@example.com`,
      locale: i % 3 === 0 ? null : i % 2 === 0 ? "pt-BR" : "en",
      blockedAt: i === 5 ? new Date() : null,
      deletionDueAt: i === 6 ? new Date() : null,
    }));
    await db.insert(schema.users).values(users);

    // Disabled -> 0 SQL
    enableAccountContacts(SELF_HOSTED, createFakeEmailSender());
    expect(await countQueries(() => enqueueAccountContacts(db))).toEqual({ result: 0, queries: 0 });

    enableAccountContacts(CLOUD, createFakeEmailSender());
    const { result, queries } = await countQueries(() => enqueueAccountContacts(db));
    expect(result).toBe(50);
    expect(queries).toBe(2);

    const jobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, ACCOUNT_CONTACT_JOB));
    expect(jobs).toHaveLength(50);
    expect(jobs.find((j) => (j.payload as { userId: string }).userId === "u_ac_5")?.dedupeKey).toBe(
      `${ACCOUNT_CONTACT_JOB}:u_ac_5:off`,
    );
    expect(jobs.find((j) => (j.payload as { userId: string }).userId === "u_ac_6")?.dedupeKey).toBe(
      `${ACCOUNT_CONTACT_JOB}:u_ac_6:off`,
    );
    expect(jobs.find((j) => (j.payload as { userId: string }).userId === "u_ac_0")?.dedupeKey).toBe(
      `${ACCOUNT_CONTACT_JOB}:u_ac_0:on:`,
    );
    expect(jobs.find((j) => (j.payload as { userId: string }).userId === "u_ac_1")?.dedupeKey).toBe(
      `${ACCOUNT_CONTACT_JOB}:u_ac_1:on:en`,
    );

    // Restart with nothing changed is idempotent
    const second = await countQueries(() => enqueueAccountContacts(db));
    expect(second.result).toBe(50);
    expect(second.queries).toBe(2);
    expect(await db.select().from(schema.outbox).where(eq(schema.outbox.kind, ACCOUNT_CONTACT_JOB))).toHaveLength(50);
  });

  test("ensureRightHandRondas uses 1 SQL in steady state and batches backfill with exact permission parity", async () => {
    const db = await openDb();
    const ownerId = "owner_rh";
    const activeMem = "mem_active";
    const staleMem = "mem_stale";
    const blockedMem = "mem_blocked";
    const noTalkMem = "mem_notalk";
    const offOwner = "mem_off";
    await db.insert(schema.users).values([
      { id: ownerId, name: "Owner", email: "owner-rh@example.com" },
      { id: activeMem, name: "Active", email: "active-rh@example.com" },
      { id: staleMem, name: "Stale", email: "stale-rh@example.com" },
      { id: blockedMem, name: "Blocked", email: "blocked-rh@example.com", blockedAt: new Date() },
      { id: noTalkMem, name: "NoTalk", email: "notalk-rh@example.com" },
      { id: offOwner, name: "Off", email: "off-rh@example.com" },
    ]);

    // 15 steady-state orgs where owner already has a ronda
    for (let i = 0; i < 15; i++) {
      const org = await seedOrg(db, ownerId, `Org Steady ${i}`);
      const rh = await seedAgent(db, org.id, ownerId, { builtin: RIGHT_HAND });
      await db.insert(schema.routines).values({
        orgId: org.id,
        agentId: rh.id,
        name: "Ronda",
        prompt: "p",
        target: { type: "dm", ronda: true },
        triggerType: "schedule",
        cron: "0 8-20 * * *",
        timezone: "UTC",
        createdByUserId: ownerId,
        active: true,
      });
    }

    const steady = await countQueries(() => ensureRightHandRondas(db));
    expect(steady.result).toBe(0);
    expect(steady.queries).toBe(1);

    // Org with mixed members: active (gets ronda), stale (>30d, skipped), blocked (skipped), switched-off (skipped)
    const orgA = await seedOrg(db, ownerId, "Org Backfill A");
    const rhA = await seedAgent(db, orgA.id, ownerId, { builtin: RIGHT_HAND });
    await db.insert(schema.organizationMembers).values([
      {
        orgId: orgA.id,
        userId: activeMem,
        role: "member",
        handle: "active",
        lastSeenAt: new Date(),
        timezone: "America/Sao_Paulo",
      },
      {
        orgId: orgA.id,
        userId: staleMem,
        role: "member",
        handle: "stale",
        lastSeenAt: new Date(Date.now() - 40 * 24 * 3_600_000),
      },
      {
        orgId: orgA.id,
        userId: blockedMem,
        role: "member",
        handle: "blocked",
        lastSeenAt: new Date(),
      },
      {
        orgId: orgA.id,
        userId: offOwner,
        role: "member",
        handle: "off",
        lastSeenAt: new Date(),
        timezone: "Invalid/Zone",
      },
    ]);
    // offOwner previously turned their ronda off -> stays off
    await db.insert(schema.routines).values({
      orgId: orgA.id,
      agentId: rhA.id,
      name: "Ronda",
      prompt: "p",
      target: { type: "dm", ronda: true },
      triggerType: "schedule",
      cron: "0 8-20 * * *",
      timezone: "UTC",
      createdByUserId: offOwner,
      active: false,
    });

    // Org where `everyone` role does NOT grant `talk_to_agents`: non-owner member must be skipped, owner still gets one
    const orgB = await seedOrg(db, ownerId, "Org Restricted B");
    await db
      .update(schema.orgRoles)
      .set({ permissions: ["post"] })
      .where(and(eq(schema.orgRoles.orgId, orgB.id), eq(schema.orgRoles.kind, "everyone")));
    const rhB = await seedAgent(db, orgB.id, ownerId, { builtin: RIGHT_HAND });
    await db.insert(schema.organizationMembers).values({
      orgId: orgB.id,
      userId: noTalkMem,
      role: "member",
      handle: "notalk",
      lastSeenAt: new Date(),
    });

    // Should create 3 rondas: ownerId + activeMem in orgA, ownerId in orgB (noTalkMem excluded)
    const backfill = await countQueries(() => ensureRightHandRondas(db));
    expect(backfill.result).toBe(3);
    // 1 discovery + 2 org txs * 3 statements = 7
    expect(backfill.queries).toBeLessThanOrEqual(7);

    const orgARondas = await db.select().from(schema.routines).where(eq(schema.routines.agentId, rhA.id));
    expect(orgARondas.map((r) => r.createdByUserId).sort()).toEqual([activeMem, offOwner, ownerId].sort());
    expect(orgARondas.find((r) => r.createdByUserId === activeMem)?.timezone).toBe("America/Sao_Paulo");
    expect(orgARondas.find((r) => r.createdByUserId === offOwner)?.active).toBe(false);

    const orgBRondas = await db.select().from(schema.routines).where(eq(schema.routines.agentId, rhB.id));
    expect(orgBRondas.map((r) => r.createdByUserId)).toEqual([ownerId]);

    // Steady state again -> 1 SQL
    const steadyAfter = await countQueries(() => ensureRightHandRondas(db));
    expect(steadyAfter.result).toBe(0);
    expect(steadyAfter.queries).toBe(1);
  });

  test("enqueueIdleMemoryReviews batches guardrails, active runs, and outbox in <= 4 SQL with exact parity", async () => {
    const db = await openDb();
    const ownerId = "owner_idle_mr";
    await db.insert(schema.users).values({ id: ownerId, name: "Owner", email: "owner-imr@example.com" });
    const oldTurn = new Date(Date.now() - MEMORY_REVIEW_IDLE_MS - 60_000);

    // Org 1: active with 12 agents (1 paused agent, 1 main-channel active run, 1 thread active run, 1 agent with main+thread)
    const org1 = await seedOrg(db, ownerId, "Org IMR 1");
    const pausedAgent = await seedAgent(db, org1.id, ownerId);
    await db
      .update(schema.organizationSettings)
      .set({
        memoryReviewInterval: 10,
        guardrails: { pause: { autonomy: false, allAgents: false, agentIds: [pausedAgent.id] } },
      })
      .where(eq(schema.organizationSettings.orgId, org1.id));

    // Org 2: autonomy paused -> all skipped
    const org2 = await seedOrg(db, ownerId, "Org IMR 2");
    await db
      .update(schema.organizationSettings)
      .set({
        memoryReviewInterval: 10,
        guardrails: { pause: { autonomy: true, allAgents: false, agentIds: [] } },
      })
      .where(eq(schema.organizationSettings.orgId, org2.id));
    const org2Ag = await seedAgent(db, org2.id, ownerId);
    const org2Ch = await seedChannel(db, org2.id, { kind: "dm", dmKey: `a:${org2Ag.id}|u:${ownerId}` });
    await db.insert(schema.memoryReviewState).values({
      orgId: org2.id,
      agentId: org2Ag.id,
      channelId: org2Ch.id,
      threadId: null,
      turnsSinceReview: 5,
      lastTurnAt: oldTurn,
    });

    // Paused agent in org1 -> skipped
    const pausedCh = await seedChannel(db, org1.id, { kind: "dm", dmKey: `a:${pausedAgent.id}|u:${ownerId}` });
    await db.insert(schema.memoryReviewState).values({
      orgId: org1.id,
      agentId: pausedAgent.id,
      channelId: pausedCh.id,
      threadId: null,
      turnsSinceReview: 5,
      lastTurnAt: oldTurn,
    });

    // Agent with active main-timeline run -> main DM skipped, side thread still eligible
    const mainBusyAg = await seedAgent(db, org1.id, ownerId);
    const mainBusyCh = await seedChannel(db, org1.id, { kind: "dm", dmKey: `a:${mainBusyAg.id}|u:${ownerId}` });
    const trigMainId = Bun.randomUUIDv7();
    const sideThreadId = Bun.randomUUIDv7();
    await db.insert(schema.agentRuns).values({
      orgId: org1.id,
      agentId: mainBusyAg.id,
      channelId: mainBusyCh.id,
      threadRootId: trigMainId,
      triggerMessageId: trigMainId,
      replyInThread: false,
      trigger: "dm",
      hop: 1,
      status: "running",
    });
    await db.insert(schema.memoryReviewState).values([
      {
        orgId: org1.id,
        agentId: mainBusyAg.id,
        channelId: mainBusyCh.id,
        threadId: null,
        turnsSinceReview: 5,
        lastTurnAt: oldTurn,
      },
      {
        orgId: org1.id,
        agentId: mainBusyAg.id,
        channelId: mainBusyCh.id,
        threadId: sideThreadId,
        turnsSinceReview: 5,
        lastTurnAt: oldTurn,
      },
    ]);

    // Agent with active thread run -> that thread skipped, main DM still eligible
    const threadBusyAg = await seedAgent(db, org1.id, ownerId);
    const threadBusyCh = await seedChannel(db, org1.id, { kind: "dm", dmKey: `a:${threadBusyAg.id}|u:${ownerId}` });
    const busyThreadRoot = Bun.randomUUIDv7();
    const busyThreadReply = Bun.randomUUIDv7();
    await db.insert(schema.agentRuns).values({
      orgId: org1.id,
      agentId: threadBusyAg.id,
      channelId: threadBusyCh.id,
      threadRootId: busyThreadRoot,
      triggerMessageId: busyThreadReply,
      replyInThread: false,
      trigger: "dm",
      hop: 1,
      status: "queued",
    });
    await db.insert(schema.memoryReviewState).values([
      {
        orgId: org1.id,
        agentId: threadBusyAg.id,
        channelId: threadBusyCh.id,
        threadId: busyThreadRoot,
        turnsSinceReview: 5,
        lastTurnAt: oldTurn,
      },
      {
        orgId: org1.id,
        agentId: threadBusyAg.id,
        channelId: threadBusyCh.id,
        threadId: null,
        turnsSinceReview: 5,
        lastTurnAt: oldTurn,
      },
    ]);

    // Agent with two eligible states (main + side thread) -> deduped to 1 job by `(orgId, agentId)`
    const dupAg = await seedAgent(db, org1.id, ownerId);
    const dupCh = await seedChannel(db, org1.id, { kind: "dm", dmKey: `a:${dupAg.id}|u:${ownerId}` });
    await db.insert(schema.memoryReviewState).values([
      {
        orgId: org1.id,
        agentId: dupAg.id,
        channelId: dupCh.id,
        threadId: null,
        turnsSinceReview: 4,
        lastTurnAt: oldTurn,
      },
      {
        orgId: org1.id,
        agentId: dupAg.id,
        channelId: dupCh.id,
        threadId: Bun.randomUUIDv7(),
        turnsSinceReview: 4,
        lastTurnAt: oldTurn,
      },
    ]);

    // 10 more plain eligible agents
    for (let i = 0; i < 10; i++) {
      const ag = await seedAgent(db, org1.id, ownerId);
      const ch = await seedChannel(db, org1.id, { kind: "dm", dmKey: `a:${ag.id}|u:${ownerId}` });
      await db.insert(schema.memoryReviewState).values({
        orgId: org1.id,
        agentId: ag.id,
        channelId: ch.id,
        threadId: null,
        turnsSinceReview: 3,
        lastTurnAt: oldTurn,
      });
    }

    const { result: queued, queries } = await countQueries(() => enqueueIdleMemoryReviews({ db }));
    // 1 (mainBusyAg side thread) + 1 (threadBusyAg main) + 1 (dupAg deduped) + 10 plain = 13
    expect(queued).toBe(13);
    expect(queries).toBe(4);

    const jobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, MEMORY_REVIEW_JOB));
    expect(jobs).toHaveLength(13);
    expect(jobs.some((j) => (j.payload as { agentId: string }).agentId === pausedAgent.id)).toBe(false);
    expect(jobs.some((j) => (j.payload as { agentId: string }).agentId === org2Ag.id)).toBe(false);
    expect(jobs.find((j) => (j.payload as { agentId: string }).agentId === mainBusyAg.id)?.payload).toMatchObject({
      threadId: sideThreadId,
      reason: "idle",
    });
    expect(jobs.find((j) => (j.payload as { agentId: string }).agentId === threadBusyAg.id)?.payload).toMatchObject({
      threadId: null,
      reason: "idle",
    });

    // Re-running while jobs exist returns 0 (dedupe) in <= 4 SQL
    const second = await countQueries(() => enqueueIdleMemoryReviews({ db }));
    expect(second.result).toBe(0);
    expect(second.queries).toBe(4);
  });

  test("applyMemoryReview executes bulk forget/update/add/index in <= 6 SQL with full safeguard parity", async () => {
    const db = await openDb();
    const ownerId = "owner_amr";
    await db.insert(schema.users).values({ id: ownerId, name: "Owner", email: "owner-amr@example.com" });
    const org = await seedOrg(db, ownerId, "Org AMR");
    const ag = await seedAgent(db, org.id, ownerId);
    const ch = await seedChannel(db, org.id, { kind: "dm", dmKey: `a:${ag.id}|u:${ownerId}` });

    const seeded = await db
      .insert(schema.contextItems)
      .values([
        ...Array.from({ length: 10 }, (_, i) => ({
          orgId: org.id,
          kind: "fact" as const,
          scopeType: "agent",
          scopeId: ag.id,
          agentId: ag.id,
          subjectKey: `f${i}`,
          content: `Forgettable ${i}`,
          inclusion: "searchable" as const,
          createdByKind: "job",
        })),
        ...Array.from({ length: 10 }, (_, i) => ({
          orgId: org.id,
          kind: "fact" as const,
          scopeType: "agent",
          scopeId: ag.id,
          agentId: ag.id,
          subjectKey: `u${i}`,
          content: `Updatable ${i}`,
          inclusion: "searchable" as const,
          createdByKind: "job",
        })),
        {
          orgId: org.id,
          kind: "fact" as const,
          scopeType: "agent",
          scopeId: ag.id,
          agentId: ag.id,
          subjectKey: "p",
          content: "Protected person memory",
          inclusion: "essential" as const,
          createdByKind: "person",
        },
        {
          orgId: org.id,
          kind: "fact" as const,
          scopeType: "agent",
          scopeId: ag.id,
          agentId: ag.id,
          subjectKey: "big",
          content: "e".repeat(ESSENTIAL_MEMORY_BUDGET_CHARS - 5),
          inclusion: "essential" as const,
          createdByKind: "job",
        },
      ])
      .returning();

    const forgetRows = seeded.slice(0, 10);
    const updateRows = seeded.slice(10, 20);
    const protectedRow = must(seeded[20]);
    const readAt = new Date(Date.now() + 5_000);
    const shownIds = new Set(seeded.map((r) => r.id));

    const { result: res, queries } = await countQueries(() =>
      applyMemoryReview(
        { db },
        {
          orgId: org.id,
          agentId: ag.id,
          channelId: ch.id,
          epoch: 0,
          readAt,
          shownIds,
          isRightHand: false,
          dmPersonId: null,
          trust: "high",
          sourceIds: [],
        },
        [
          { type: "forget", memoryId: protectedRow.id },
          ...forgetRows.map((r) => ({ type: "forget" as const, memoryId: r.id })),
          ...updateRows.map((r, i) => ({
            type: "update" as const,
            memoryId: r.id,
            text: `Updated content ${i}`,
            inclusion: "essential" as const,
          })),
          ...Array.from({ length: 10 }, (_, i) => ({
            type: "add" as const,
            text: `Added fact ${i}`,
            inclusion: "essential" as const,
            kind: i % 2 === 0 ? ("fact" as const) : ("preference" as const),
          })),
        ],
      ),
    );

    expect(res.abortedByEpoch).toBe(false);
    // 1 lock + 1 load active + 1 bulk forget + 1 bulk update + 1 bulk add + 1 enqueueBatch = 6 SQL
    expect(queries).toBe(6);
    expect(res.changes.filter((c) => c.action === "not_changed")).toHaveLength(1);
    expect(res.changes.filter((c) => c.action === "forgotten")).toHaveLength(10);
    expect(res.changes.filter((c) => c.action === "updated")).toHaveLength(10);
    expect(res.changes.filter((c) => c.action === "added")).toHaveLength(10);
    // Essential budget already full -> promotions & essential adds demoted to searchable
    expect(res.changes.filter((c) => c.action === "updated").every((c) => c.inclusion === "searchable")).toBe(true);
    expect(res.changes.filter((c) => c.action === "added").every((c) => c.inclusion === "searchable")).toBe(true);

    // Search outbox jobs written for all 30 touched items
    const idxJobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, "search.index"));
    expect(idxJobs).toHaveLength(30);

    // Epoch mismatch aborts in 1 SQL
    await bumpMemoryReviewEpoch(db, org.id, ag.id);
    const aborted = await countQueries(() =>
      applyMemoryReview(
        { db },
        {
          orgId: org.id,
          agentId: ag.id,
          channelId: ch.id,
          epoch: 0,
          readAt,
          shownIds,
          isRightHand: false,
          dmPersonId: null,
          trust: "high",
          sourceIds: [],
        },
        [{ type: "add", text: "Should abort", inclusion: "searchable" }],
      ),
    );
    expect(aborted.result.abortedByEpoch).toBe(true);
    expect(aborted.queries).toBe(1);
    expect(MEMORY_ITEM_LIMIT).toBe(200);
  });

  test("startCooledRoutineRuns and startGatheredRuns filter in-flight/cooling and batch in <= 4 SQL", async () => {
    const db = await openDb();
    const ownerId = "owner_rt";
    await db.insert(schema.users).values({ id: ownerId, name: "Owner", email: "owner-rt@example.com" });
    const org = await seedOrg(db, ownerId, "Org RT");
    const ag = await seedAgent(db, org.id, ownerId);
    const ch = await seedChannel(db, org.id);

    const cooledAt = new Date(Date.now() - 60 * 60_000);
    const recentAt = new Date(Date.now() - 2 * 60_000);

    const readyRunIds: string[] = [];
    // 15 cooled routines ready to start
    for (let i = 0; i < 15; i++) {
      const [rt] = await db
        .insert(schema.routines)
        .values({
          orgId: org.id,
          agentId: ag.id,
          name: `Ready ${i}`,
          prompt: "p",
          target: { type: "channel", channelId: ch.id },
          triggerType: "event",
          event: "github.pr_opened",
          cooldownMinutes: 15,
          lastRunAt: cooledAt,
          createdByUserId: ownerId,
          active: true,
        })
        .returning();
      const [rr] = await db
        .insert(schema.routineRuns)
        .values({
          orgId: org.id,
          routineId: must(rt).id,
          at: new Date(Date.now() - 5000 + i),
          trigger: "event",
          status: "queued",
          event: { type: "github.pr_opened", summary: `PR ${i}`, gathered: true },
        })
        .returning();
      readyRunIds.push(must(rr).id);
    }

    // 1 still cooling routine -> skipped
    const [coolingRt] = await db
      .insert(schema.routines)
      .values({
        orgId: org.id,
        agentId: ag.id,
        name: "Still Cooling",
        prompt: "p",
        target: { type: "channel", channelId: ch.id },
        triggerType: "event",
        event: "github.pr_opened",
        cooldownMinutes: 30,
        lastRunAt: recentAt,
        createdByUserId: ownerId,
        active: true,
      })
      .returning();
    await db.insert(schema.routineRuns).values({
      orgId: org.id,
      routineId: must(coolingRt).id,
      at: new Date(),
      trigger: "event",
      status: "queued",
      event: { type: "github.pr_opened", summary: "Cooling", gathered: true },
    });

    // 1 cooled routine with an in-flight starting run -> skipped
    const [busyRt] = await db
      .insert(schema.routines)
      .values({
        orgId: org.id,
        agentId: ag.id,
        name: "Busy",
        prompt: "p",
        target: { type: "channel", channelId: ch.id },
        triggerType: "event",
        event: "github.pr_opened",
        cooldownMinutes: 15,
        lastRunAt: cooledAt,
        createdByUserId: ownerId,
        active: true,
      })
      .returning();
    const busyRtId = must(busyRt).id;
    await db.insert(schema.routineRuns).values([
      {
        orgId: org.id,
        routineId: busyRtId,
        at: new Date(Date.now() - 20_000),
        trigger: "event",
        status: "starting",
        event: { type: "github.pr_opened", summary: "Active" },
      },
      {
        orgId: org.id,
        routineId: busyRtId,
        at: new Date(Date.now() - 10_000),
        trigger: "event",
        status: "queued",
        event: { type: "github.pr_opened", summary: "Waiting", gathered: true },
      },
    ]);

    // 1 non-cooldown routine -> skipped by startCooledRoutineRuns, started by startGatheredRuns
    const [plainRt] = await db
      .insert(schema.routines)
      .values({
        orgId: org.id,
        agentId: ag.id,
        name: "No Cooldown",
        prompt: "p",
        target: { type: "channel", channelId: ch.id },
        triggerType: "event",
        event: "github.pr_opened",
        cooldownMinutes: null,
        createdByUserId: ownerId,
        active: true,
      })
      .returning();
    await db.insert(schema.routineRuns).values({
      orgId: org.id,
      routineId: must(plainRt).id,
      at: new Date(),
      trigger: "event",
      status: "queued",
      event: { type: "github.pr_opened", summary: "Plain", gathered: true },
    });

    const first = await countQueries(() => startCooledRoutineRuns({ db }));
    expect(first.result).toBe(15);
    expect(first.queries).toBe(4);

    // Every started run has `gathered` removed and a `routine.run` outbox job
    const startedRuns = await db.select().from(schema.routineRuns).where(inArray(schema.routineRuns.id, readyRunIds));
    expect(startedRuns.every((r) => !(r.event as Record<string, unknown> | null)?.gathered)).toBe(true);
    const outboxJobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, "routine.run"));
    expect(outboxJobs).toHaveLength(15);

    // Idle sweep -> 1 SQL
    const idle = await countQueries(() => startCooledRoutineRuns({ db }));
    expect(idle.result).toBe(0);
    expect(idle.queries).toBe(1);

    // Non-cooldown sweep picks up plainRt alone
    const gathered = await countQueries(() => startGatheredRuns({ db }));
    expect(gathered.result).toBe(1);
    expect(gathered.queries).toBe(4);
  });

  test("backfillListWeeks groups cards in O(C) and updates all lists in 3 SQL", async () => {
    const db = await openDb();
    const ownerId = "owner_lw";
    await db.insert(schema.users).values({ id: ownerId, name: "Owner", email: "owner-lw@example.com" });
    const org = await seedOrg(db, ownerId, "Org LW");

    const lists = await db
      .insert(schema.portalLists)
      .values([
        // 15 plan lists needing backfill
        ...Array.from({ length: 15 }, (_, i) => ({
          orgId: org.id,
          client: "acme",
          name: `Week ${i}`,
          kind: "plan" as const,
          weekBackfilled: null,
          position: i,
        })),
        // Plan list that already has startsOn -> preserved
        {
          orgId: org.id,
          client: "acme",
          name: "Existing Week",
          kind: "plan" as const,
          startsOn: "2026-11-01",
          endsOn: "2026-11-07",
          weekBackfilled: null,
          position: 20,
        },
        // Materials list -> marked backfilled without setting week
        {
          orgId: org.id,
          client: "acme",
          name: "Materials",
          kind: "materials" as const,
          weekBackfilled: null,
          position: 21,
        },
      ])
      .returning();

    const [post] = await db
      .insert(schema.portalPosts)
      .values({
        orgId: org.id,
        client: "acme",
        title: "Sent Post",
        scheduledFor: new Date("2026-12-15T10:00:00Z"),
      })
      .returning();

    const list0 = must(lists[0]);
    const list1 = must(lists[1]);
    const list15 = must(lists[15]);
    const list16 = must(lists[16]);
    const postRow = must(post);
    await db.insert(schema.portalCards).values([
      // First list uses post.scheduledFor (2026-12-15) overriding card.date + skips impossible date
      { orgId: org.id, client: "acme", title: "C1", list: list0.id, date: "2026-12-01", item: postRow.id, order: 0 },
      { orgId: org.id, client: "acme", title: "C2", list: list0.id, date: "2026-12-18", order: 1 },
      { orgId: org.id, client: "acme", title: "Bad", list: list0.id, date: "2027-02-30", order: 2 },
      // Remaining 14 plan lists
      ...lists.slice(1, 15).flatMap((l) => [
        { orgId: org.id, client: "acme", title: "A", list: l.id, date: "2026-12-10", order: 0 },
        { orgId: org.id, client: "acme", title: "B", list: l.id, date: "2026-12-14", order: 1 },
      ]),
      // Existing week list has cards in another month (must NOT overwrite existing startsOn/endsOn)
      { orgId: org.id, client: "acme", title: "Keep", list: list15.id, date: "2026-12-20", order: 0 },
      // Materials list has dated card (must stay null)
      { orgId: org.id, client: "acme", title: "Mat", list: list16.id, date: "2026-12-20", order: 0 },
    ]);

    const { result, queries } = await countQueries(() => backfillListWeeks(db));
    expect(result).toBe(17);
    expect(queries).toBe(3);

    const after = await db.select().from(schema.portalLists).where(eq(schema.portalLists.orgId, org.id));
    const byId = new Map(after.map((l) => [l.id, l]));
    expect(byId.get(list0.id)).toMatchObject({
      weekBackfilled: true,
      startsOn: "2026-12-15",
      endsOn: "2026-12-18",
    });
    expect(byId.get(list1.id)).toMatchObject({
      weekBackfilled: true,
      startsOn: "2026-12-10",
      endsOn: "2026-12-14",
    });
    expect(byId.get(list15.id)).toMatchObject({
      weekBackfilled: true,
      startsOn: "2026-11-01",
      endsOn: "2026-11-07",
    });
    expect(byId.get(list16.id)).toMatchObject({
      weekBackfilled: true,
      startsOn: null,
      endsOn: null,
    });

    // Second pass -> 0 lists in 1 SQL
    expect(await countQueries(() => backfillListWeeks(db))).toEqual({ result: 0, queries: 1 });
  });

  test("enqueueSkillUpdates queues all eligible orgs in 2 SQL statements", async () => {
    const db = await openDb();
    const ownerId = "owner_su";
    await db.insert(schema.users).values({ id: ownerId, name: "Owner", email: "owner-su@example.com" });
    for (let i = 0; i < 20; i++) {
      const org = await seedOrg(db, ownerId, `Org SU ${i}`);
      await db.insert(schema.skills).values({
        orgId: org.id,
        slug: `s-${i}`,
        name: `Skill ${i}`,
        description: "d",
        body: "b",
        source: i < 15 ? "url" : "manual",
        sourceUrl: i < 15 ? `https://example.com/s-${i}` : null,
        autoUpdate: i < 15,
        autoUpdateUserId: ownerId,
        createdByUserId: ownerId,
      });
    }

    const now = new Date("2026-12-26T06:00:00Z");
    const { result, queries } = await countQueries(() => enqueueSkillUpdates(db, now));
    expect(result).toBe(15);
    expect(queries).toBe(2);

    const jobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, SKILL_UPDATES_JOB));
    expect(jobs).toHaveLength(15);
    expect(jobs.every((j) => j.maxAttempts === 1 && j.dedupeKey?.endsWith(":2026-12-26"))).toBe(true);

    // Same day again -> idempotent, still 15 rows
    await enqueueSkillUpdates(db, now);
    expect(await db.select().from(schema.outbox).where(eq(schema.outbox.kind, SKILL_UPDATES_JOB))).toHaveLength(15);
  });

  test("postAutonomyDigests batches owners, signal updates, messages, and outbox in <= 6 SQL", async () => {
    const db = await openDb();
    const pubsub = createMemoryPubSub();
    const ownerId = "owner_pad";
    await db.insert(schema.users).values({ id: ownerId, name: "Owner", email: "owner-pad@example.com" });
    const org = await seedOrg(db, ownerId, "Org PAD");
    const ag = await seedAgent(db, org.id, ownerId);

    const oldAt = new Date(Date.now() - DIGEST_AFTER_MS - 5_000);
    const freshAt = new Date(Date.now() - 60_000);
    const channels: string[] = [];
    const signals: (typeof schema.autonomySignals.$inferInsert)[] = [];
    for (let i = 0; i < 15; i++) {
      const ch = await seedChannel(db, org.id);
      channels.push(ch.id);
      for (let j = 0; j < 3; j++) {
        signals.push({
          orgId: org.id,
          agentId: ag.id,
          channelId: ch.id,
          kind: "digest",
          signature: `sig-${i}`,
          title: `Harmless alert ${i}`,
          createdAt: oldAt,
        });
      }
    }
    // 1 not-yet-due channel -> must stay untouched
    const freshCh = await seedChannel(db, org.id);
    signals.push({
      orgId: org.id,
      agentId: ag.id,
      channelId: freshCh.id,
      kind: "digest",
      signature: "fresh",
      title: "Too recent",
      createdAt: freshAt,
    });
    await db.insert(schema.autonomySignals).values(signals);

    const { result: posted, queries } = await countQueries(() => postAutonomyDigests({ db, pubsub }));
    expect(posted).toBe(15);
    expect(queries).toBe(6);

    const msgs = await db.select().from(schema.messages).where(eq(schema.messages.orgId, org.id));
    expect(msgs).toHaveLength(15);
    expect(msgs.every((m) => m.body.includes("×3") && m.authorAgentId === ag.id && m.hop === 1)).toBe(true);
    expect(
      msgs.every(
        (m) =>
          (m.meta as { autonomyNote?: { kind: string; forUserId: string | null }; bodyCode?: string }).bodyCode ===
            "autonomy_digest" &&
          (m.meta as { autonomyNote?: { forUserId: string | null } }).autonomyNote?.forUserId === ownerId,
      ),
    ).toBe(true);

    // Every posted plain message wrote search.index + message.posted + notifications.message
    const jobs = await db.select().from(schema.outbox).where(eq(schema.outbox.orgId, org.id));
    expect(jobs.filter((j) => j.kind === "search.index")).toHaveLength(15);
    expect(jobs.filter((j) => j.kind === "message.posted")).toHaveLength(15);
    expect(jobs.filter((j) => j.kind === "notifications.message")).toHaveLength(15);

    // Second run: fresh channel still not due -> 0 posted in 1 SQL
    expect(await countQueries(() => postAutonomyDigests({ db, pubsub }))).toEqual({ result: 0, queries: 1 });

    // Rich syntax fallback (@mention in alert title) preserves full insertMessage semantics
    const richCh = await seedChannel(db, org.id);
    const otherAg = await seedAgent(db, org.id, ownerId, { handle: "reviewer" });
    await db.insert(schema.channelMembers).values([
      { orgId: org.id, channelId: richCh.id, agentId: ag.id },
      { orgId: org.id, channelId: richCh.id, agentId: otherAg.id },
    ]);
    await db.insert(schema.autonomySignals).values({
      orgId: org.id,
      agentId: ag.id,
      channelId: richCh.id,
      kind: "digest",
      signature: "rich-sig",
      title: "Ping @reviewer about lint noise",
      createdAt: oldAt,
    });
    expect(await postAutonomyDigests({ db, pubsub })).toBe(1);
    const [richMsg] = await db.select().from(schema.messages).where(eq(schema.messages.channelId, richCh.id));
    expect(richMsg?.mentionedAgentIds).toEqual([otherAg.id]);
  });

  test("viewsOf projects home_widget_versions without TOAST columns and runHomeWidgetRoutines batches writes", async () => {
    const db = await openDb();
    const pubsub = createMemoryPubSub();
    const ownerId = "owner_hw";
    await db.insert(schema.users).values({ id: ownerId, name: "Owner", email: "owner-hw@example.com" });
    const org = await seedOrg(db, ownerId, "Org HW");

    const userEvents: RealtimeEvent[] = [];
    pubsub.subscribe(userTopic(org.id, ownerId), (e) => userEvents.push(e));

    const dueAt = new Date(Date.now() - 60_000);
    const widgetIds: string[] = [];
    // 10 due OK widgets (1 with >20 prior updates to verify bulk trim)
    for (let i = 0; i < 10; i++) {
      const [w] = await db
        .insert(schema.homeWidgets)
        .values({
          orgId: org.id,
          ownerUserId: ownerId,
          title: `Widget ${i}`,
          prompt: "huge prompt".repeat(100),
          spec: {
            version: 1,
            title: `Widget ${i}`,
            template: i % 2 === 0 ? "reuniao" : "pedidos",
            kind: "live",
            blocks: [],
          },
          specRev: 3,
          manifest: { uses: [], ai: false, actions: [] },
          data: { updatedAt: "00:00" },
          schedule: "hour",
        })
        .returning();
      const widgetRow = must(w);
      widgetIds.push(widgetRow.id);
      await db.insert(schema.homeWidgetVersions).values(
        [1, 2, 3].map((rev) => ({
          orgId: org.id,
          widgetId: widgetRow.id,
          rev,
          spec: { version: 1, title: `v${rev}`, blocks: [] },
          prompt: "P".repeat(2048),
          manifest: { uses: [], ai: false, actions: [] },
          note: `Rev ${rev}`,
        })),
      );
      await db.insert(schema.homeWidgetRoutines).values({
        orgId: org.id,
        widgetId: widgetRow.id,
        schedule: "hour",
        nextRunAt: dueAt,
      });
    }
    const firstWidgetId = must(widgetIds[0]);
    // Seed 25 existing updates on widget 0 so bulk trim caps it at HOME_WIDGET_LIMITS.updates
    await db.insert(schema.homeWidgetUpdates).values(
      Array.from({ length: 25 }, (_, k) => ({
        orgId: org.id,
        widgetId: firstWidgetId,
        status: "ok",
        summary: `Old ${k}`,
        data: {},
        createdAt: new Date(Date.now() - (30 - k) * 1000),
      })),
    );

    // 2 widgets needing permission -> marked needs_ai and paused
    const permWidgetIds: string[] = [];
    for (let i = 0; i < 2; i++) {
      const [w] = await db
        .insert(schema.homeWidgets)
        .values({
          orgId: org.id,
          ownerUserId: ownerId,
          title: `Perm ${i}`,
          spec: { version: 1, title: `Perm ${i}`, kind: "live", blocks: [] },
          manifest: { uses: [{ host: "api.example.com", scope: "read" }], ai: false, actions: [] },
          permission: "pending",
          schedule: "hour",
        })
        .returning();
      const permWidget = must(w);
      permWidgetIds.push(permWidget.id);
      await db.insert(schema.homeWidgetRoutines).values({
        orgId: org.id,
        widgetId: permWidget.id,
        schedule: "hour",
        nextRunAt: dueAt,
      });
    }

    // Verify viewsOf (via listHomeWidgets) projects only {widgetId, rev, createdAt, note} from home_widget_versions and scopes by org_id
    let views: Awaited<ReturnType<typeof listHomeWidgets>> = [];
    const statements = await statementsDuring(async () => {
      views = await listHomeWidgets({ db }, ownerId, org.id);
    });
    expect(views).toHaveLength(12);
    expect(views.find((v) => v.id === firstWidgetId)?.history.map((h) => h.rev)).toEqual([3, 2, 1]);
    const versionSql = statements.find((s) => s.includes('"home_widget_versions"'));
    expect(versionSql).toBeDefined();
    expect(versionSql).toContain('"org_id"');
    expect(versionSql).not.toContain('"spec"');
    expect(versionSql).not.toContain('"prompt"');
    expect(versionSql).not.toContain('"manifest"');

    // Verify runHomeWidgetRoutines batches all 12 due widgets in <= 7 SQL
    const { result: tick, queries } = await countQueries(() => runHomeWidgetRoutines({ db, pubsub }, { limit: 25 }));
    expect(tick).toEqual({ ran: 10, failed: 2, paused: 0 });
    expect(queries).toBe(7);

    // Widget 0 updates trimmed to HOME_WIDGET_LIMITS.updates
    const w0Updates = await db
      .select({ id: schema.homeWidgetUpdates.id })
      .from(schema.homeWidgetUpdates)
      .where(eq(schema.homeWidgetUpdates.widgetId, firstWidgetId));
    expect(w0Updates).toHaveLength(HOME_WIDGET_LIMITS.updates);

    // Permission-needed widgets paused with needs_permission
    const permRoutines = await db
      .select()
      .from(schema.homeWidgetRoutines)
      .where(inArray(schema.homeWidgetRoutines.widgetId, permWidgetIds));
    expect(permRoutines.every((r) => r.pausedReason === "needs_permission")).toBe(true);
    expect(userEvents.filter((e) => e.type === "home_widget.changed")).toHaveLength(10);

    // Second tick has nothing due -> 1 SQL
    expect(await countQueries(() => runHomeWidgetRoutines({ db, pubsub }, { limit: 25 }))).toEqual({
      result: { ran: 0, failed: 0, paused: 0 },
      queries: 1,
    });
  });

  test("expireQuestions and resolveStaleQuestionNotifications batch messages, outbox, and notifications", async () => {
    const db = await openDb();
    const pubsub = createMemoryPubSub();
    const ownerId = "owner_eq";
    await db.insert(schema.users).values({ id: ownerId, name: "Owner", email: "owner-eq@example.com" });
    const org = await seedOrg(db, ownerId, "Org EQ");
    const ag = await seedAgent(db, org.id, ownerId);
    const ch = await seedChannel(db, org.id);

    const expiredAt = new Date(Date.now() - 60_000);
    const futureAt = new Date(Date.now() + 60 * 60_000);
    const expiredMsgIds: string[] = [];

    for (let i = 0; i < 15; i++) {
      const [msg] = await db
        .insert(schema.messages)
        .values({
          orgId: org.id,
          channelId: ch.id,
          authorType: "agent",
          authorAgentId: ag.id,
          body: `Q ${i}?`,
          meta: { why: `reason-${i}`, question: { status: "open" } },
          origin: "agent",
        })
        .returning();
      const msgRow = must(msg);
      expiredMsgIds.push(msgRow.id);
      const [run] = await db
        .insert(schema.agentRuns)
        .values({
          orgId: org.id,
          agentId: ag.id,
          channelId: ch.id,
          threadRootId: msgRow.id,
          triggerMessageId: msgRow.id,
          trigger: "mention",
          hop: 1,
          status: "waiting_input",
        })
        .returning();
      const [q] = await db
        .insert(schema.agentQuestions)
        .values({
          orgId: org.id,
          agentId: ag.id,
          runId: must(run).id,
          channelId: ch.id,
          messageId: i < 14 ? msgRow.id : null,
          toolUseId: `tu_${i}`,
          text: `Q ${i}?`,
          status: "open",
          expiresAt: expiredAt,
        })
        .returning();
      const qRow = must(q);
      await db.insert(schema.notifications).values({
        orgId: org.id,
        userId: ownerId,
        kind: "agent_question",
        groupKey: `agent_question:${qRow.id}`,
        waiting: true,
        actors: [{ type: "agent", id: ag.id }],
        source: { channelId: ch.id, questionId: qRow.id },
        latest: { text: `Q ${i}?` },
      });
    }

    // 1 open non-expired question -> must stay open
    const [openMsg] = await db
      .insert(schema.messages)
      .values({
        orgId: org.id,
        channelId: ch.id,
        authorType: "agent",
        authorAgentId: ag.id,
        body: "Still open?",
        meta: { question: { status: "open" } },
        origin: "agent",
      })
      .returning();
    const openMsgRow = must(openMsg);
    const [openRun] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: ag.id,
        channelId: ch.id,
        threadRootId: openMsgRow.id,
        triggerMessageId: openMsgRow.id,
        trigger: "mention",
        hop: 1,
        status: "waiting_input",
      })
      .returning();
    await db.insert(schema.agentQuestions).values({
      orgId: org.id,
      agentId: ag.id,
      runId: must(openRun).id,
      channelId: ch.id,
      messageId: openMsgRow.id,
      toolUseId: "tu_open",
      text: "Still open?",
      status: "open",
      expiresAt: futureAt,
    });

    // Expire without pubsub to check exact core SQL count
    const { result: expired, queries } = await countQueries(() => expireQuestions({ db }));
    expect(expired).toBe(15);
    expect(queries).toBe(5);

    // Messages synced with status="answered" while preserving `why`
    const syncedMsgs = await db
      .select()
      .from(schema.messages)
      .where(inArray(schema.messages.id, expiredMsgIds.slice(0, 14)));
    expect(
      syncedMsgs.every(
        (m) =>
          (m.meta as { why?: string; question?: { status?: string } }).why?.startsWith("reason-") &&
          (m.meta as { question?: { status?: string } }).question?.status === "answered",
      ),
    ).toBe(true);

    // 15 resume jobs queued
    const resumeJobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, "agent_run.execute"));
    expect(resumeJobs).toHaveLength(15);

    // All 15 notifications resolved
    const openNotifs = await db
      .select()
      .from(schema.notifications)
      .where(and(eq(schema.notifications.orgId, org.id), sql`${schema.notifications.doneAt} is null`));
    expect(openNotifs).toHaveLength(0);

    // Stale notifications on already-closed questions resolved in 2 SQL (1 select + 1 batch update)
    const closedQs = await db
      .select({ id: schema.agentQuestions.id })
      .from(schema.agentQuestions)
      .where(eq(schema.agentQuestions.status, "expired"))
      .limit(5);
    await db.insert(schema.notifications).values(
      closedQs.map((q) => ({
        orgId: org.id,
        userId: ownerId,
        kind: "agent_question" as const,
        groupKey: `agent_question:${q.id}`,
        waiting: true,
        actors: [{ type: "agent" as const, id: ag.id }],
        source: { channelId: ch.id, questionId: q.id },
        latest: { text: "Stale" },
      })),
    );
    const staleRes = await countQueries(() => resolveStaleQuestionNotifications({ db }));
    expect(staleRes.result).toBe(5);
    expect(staleRes.queries).toBe(2);
    expect(pubsub).toBeDefined();
  });

  test("portalsToStep folds projectManagementOnSql into inUse() in 1 SQL", async () => {
    const db = await openDb();
    const ownerId = "owner_pts";
    await db.insert(schema.users).values({ id: ownerId, name: "Owner", email: "owner-pts@example.com" });

    const onOrgs: string[] = [];
    const offOrgs: string[] = [];
    for (let i = 0; i < 15; i++) {
      const enabled = i < 12;
      const org = await seedOrg(db, ownerId, `Org PTS ${i}`, { projectManagement: enabled });
      await db.insert(schema.portalClients).values({ orgId: org.id, client: "acme", name: "Acme" });
      if (enabled) onOrgs.push(org.id);
      else offOrgs.push(org.id);
    }
    // 2 unused orgs (no clients/cards/tasks)
    await seedOrg(db, ownerId, "Org Unused 1");
    await seedOrg(db, ownerId, "Org Unused 2");

    const blobs = createMemoryBlobStore();
    const source = createWorkspacePortals({
      db,
      own: (orgId) =>
        createEmbeddedApprovalPortal({ db, orgId, blobs, publicUrl: "https://doug.test", secret: "s".repeat(48) }),
    });

    const { result, queries } = await countQueries(() => portalsToStep(db, source));
    expect(result.map((r) => r.orgId)).toEqual(onOrgs);
    expect(queries).toBe(1);

    // portalsWithoutFinance preserves the 1-SQL path
    const narrowed = await countQueries(() => portalsToStep(db, portalsWithoutFinance(source)));
    expect(narrowed.result.map((r) => r.orgId)).toEqual(onOrgs);
    expect(narrowed.queries).toBe(1);

    // Custom ApprovalPortals mock still filters disabled orgs in 1 extra SQL
    const custom: ApprovalPortals = {
      inUse: async () => [...onOrgs, ...offOrgs],
      forOrg: async () => createFakeApprovalPortal(),
      embedded: async () => true,
    };
    const customRes = await countQueries(() => portalsToStep(db, custom));
    expect(customRes.result.map((r) => r.orgId)).toEqual(onOrgs);
    expect(customRes.queries).toBe(1);
  });
});
