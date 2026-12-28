import { afterEach, describe, expect, test } from "bun:test";
import { createFakeLiveActivitySender, createMemoryPubSub } from "@dougbot/adapters";
import { countQueries, type Database, eq, schema } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import {
  askMcpReconnect,
  clearOldOutboxPayloads,
  createMcpEventManager,
  createOutboxPump,
  EPHEMERAL_PRUNE_BATCH,
  enqueue,
  hasOpenLiveActivities,
  JOIN_CODE_EVENT_RETENTION_DAYS,
  OUTBOX_CLEAR_BATCH,
  pruneEphemeralTables,
  pruneExpiredSessions,
  pruneExpiredVerifications,
  pruneOldJoinCodeEvents,
  SESSION_RETENTION_DAYS,
  syncLiveActivitiesDetailed,
  VERIFICATION_RETENTION_DAYS,
} from "@dougbot/engine";
import { createLogger } from "../src/logger";
import {
  idlePace,
  POLLER_IDLE_MS,
  startWorkers,
  WAKE_TOPIC,
  WORKER_INTERVALS_MS,
  workerSchedule,
} from "../src/workers";

const quietLog = { ...createLogger("error"), error: () => {} };

let closeDb: (() => Promise<void>) | undefined;
let activeWorkers: ReturnType<typeof startWorkers> | undefined;
let workersStarted = false;

afterEach(async () => {
  if (activeWorkers) {
    activeWorkers.stop();
    activeWorkers = undefined;
  }
  if (workersStarted) {
    workersStarted = false;
    // Allow immediate boot queries already queued on PGlite to settle before closing the DB.
    await Bun.sleep(60);
  }
  const close = closeDb;
  closeDb = undefined;
  await close?.();
});

async function openDb(): Promise<Database> {
  const { db, close } = await createTestDatabase();
  closeDb = close;
  return db;
}

describe("worker phase stagger and cold-boot deferral", () => {
  test("workerSchedule spreads recurring phases across [0, min(ms, 60s)) and defers hourly/daily sweeps off cold boot", () => {
    const entries = Object.entries(WORKER_INTERVALS_MS).filter(([name]) => name !== "loopBeat");
    const schedules = entries.map(([name, ms], idx) => ({ name, ms, ...workerSchedule(name, ms, idx) }));

    // Immediate workers: < 60s plus recovery, partitions, planModels.
    for (const s of schedules) {
      const mustBeImmediate =
        s.ms < 60_000 || s.name === "recovery" || s.name === "partitions" || s.name === "planModels";
      expect(s.immediate).toBe(mustBeImmediate);
      if (mustBeImmediate) {
        expect(s.initialDelayMs).toBe(0);
        expect(s.phaseMs).toBeGreaterThanOrEqual(0);
        expect(s.phaseMs).toBeLessThan(Math.min(s.ms, 60_000));
      } else if (s.ms >= 3_600_000) {
        // Hourly/daily maintenance sweeps defer past the 30s cold-boot window.
        expect(s.initialDelayMs).toBeGreaterThanOrEqual(30_250);
        expect(s.initialDelayMs).toBeLessThan(90_000);
        expect(s.initialDelayMs).toBe(30_000 + s.phaseMs);
      } else {
        // 60s..<1h sweeps stagger across [250ms, 60s).
        expect(s.initialDelayMs).toBe(s.phaseMs);
        expect(s.phaseMs).toBeGreaterThanOrEqual(250);
        expect(s.phaseMs).toBeLessThan(60_000);
      }
    }

    // Compare lockstep collisions at t=60_000 (every interval <= 60s that divides 60s) BEFORE vs AFTER.
    const recurring = schedules.filter((s) => s.ms <= 60_000);
    const beforeAt60s = recurring.filter((s) => 60_000 % s.ms === 0).length;
    expect(beforeAt60s).toBeGreaterThanOrEqual(20);

    // After phase staggering, check the exact 60_000 ms mark and every 100 ms bucket across [60_000, 120_000).
    const buckets = new Map<number, number>();
    let afterAt60s = 0;
    for (const s of recurring) {
      const firstRecurring = s.immediate ? s.phaseMs + s.ms : s.initialDelayMs + s.ms;
      for (let t = firstRecurring; t < 120_000; t += s.ms) {
        if (t < 60_000) continue;
        if (t === 60_000) afterAt60s++;
        const bucket = Math.floor(t / 100);
        buckets.set(bucket, (buckets.get(bucket) ?? 0) + 1);
      }
    }
    expect(afterAt60s).toBeLessThanOrEqual(1);
    expect(Math.max(...buckets.values())).toBeLessThanOrEqual(2);

    // Sub-second custom test intervals still start immediately with zero stagger.
    expect(workerSchedule("retention", 50, 10)).toEqual({ immediate: true, initialDelayMs: 0, phaseMs: 0 });
  });

  test("startWorkers registers deferred setIntervals inside setTimeout callbacks and stop() leaks zero timers", async () => {
    const db = await openDb();
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;

    const liveTimeouts = new Map<unknown, number>();
    const liveIntervals = new Map<unknown, number>();
    let totalIntervalsCreated = 0;

    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const h = origSetTimeout(
        (...cbArgs: unknown[]) => {
          liveTimeouts.delete(h);
          fn(...cbArgs);
        },
        ms,
        ...args,
      );
      liveTimeouts.set(h, ms ?? 0);
      return h;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((h: Timer) => {
      liveTimeouts.delete(h);
      return origClearTimeout(h);
    }) as typeof clearTimeout;
    globalThis.setInterval = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      totalIntervalsCreated++;
      const h = origSetInterval(fn, ms, ...args);
      liveIntervals.set(h, ms ?? 0);
      return h;
    }) as typeof setInterval;
    globalThis.clearInterval = ((h: Timer) => {
      liveIntervals.delete(h);
      return origClearInterval(h);
    }) as typeof clearInterval;

    try {
      workersStarted = true;
      activeWorkers = startWorkers({
        db,
        handlers: {},
        pubsub: createMemoryPubSub(),
        log: quietLog,
        outbox: { maxInFlight: 4, quickSlots: 1, limits: { lanes: { quick: 4, long: 8 }, total: 12 } },
      });

      // Right after boot, only outbox (phaseMs=0) has an active setInterval; all other workers await their phase timeout.
      expect(liveIntervals.size).toBe(1);
      expect([...liveIntervals.values()]).toEqual([WORKER_INTERVALS_MS.outbox]);
      // No 100ms loopBeat interval while idle!
      expect([...liveIntervals.values()]).not.toContain(WORKER_INTERVALS_MS.loopBeat);
      // Includes deferred hourly/daily sweeps (including retention even without deps.retention).
      expect(liveTimeouts.size).toBeGreaterThan(10);
      expect([...liveTimeouts.values()].some((ms) => ms >= 30_250 && ms < 90_000)).toBe(true);

      activeWorkers.stop();
      activeWorkers = undefined;

      // Zero leaked intervals or pending timeouts after stop().
      expect(liveIntervals.size).toBe(0);
      expect(liveTimeouts.size).toBe(0);
      expect(totalIntervalsCreated).toBe(1);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }
  });
});

describe("gated 10 Hz loopBeat timer", () => {
  test("never arms when limits are not configured, even with a job in flight", async () => {
    const db = await openDb();
    const [org] = await db.insert(schema.organizations).values({ name: "Acme" }).returning();
    const origSetInterval = globalThis.setInterval;
    const intervalPeriods: number[] = [];
    globalThis.setInterval = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      intervalPeriods.push(ms ?? 0);
      return origSetInterval(fn, ms, ...args);
    }) as typeof setInterval;

    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let started!: () => void;
    const isStarted = new Promise<void>((r) => {
      started = r;
    });

    try {
      workersStarted = true;
      await enqueue(db, { orgId: org?.id ?? null, kind: "slow.job", payload: {} });
      activeWorkers = startWorkers({
        db,
        handlers: {
          "slow.job": async () => {
            started();
            await held;
          },
        },
        pubsub: createMemoryPubSub(),
        log: quietLog,
        // No `limits` (desktop / built-in DB mode).
        outbox: { maxInFlight: 4, quickSlots: 1 },
      });
      await isStarted;
      expect(intervalPeriods).not.toContain(WORKER_INTERVALS_MS.loopBeat);
    } finally {
      release();
      activeWorkers?.stop();
      activeWorkers = undefined;
      globalThis.setInterval = origSetInterval;
    }
  });

  test("arms when limits are configured and a job enters flight, and clears immediately when inFlight returns to 0", async () => {
    const db = await openDb();
    const [org] = await db.insert(schema.organizations).values({ name: "Acme" }).returning();
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const activeBeatTimers = new Set<unknown>();
    let beatArmedCount = 0;

    globalThis.setInterval = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const h = origSetInterval(fn, ms, ...args);
      if (ms === WORKER_INTERVALS_MS.loopBeat) {
        beatArmedCount++;
        activeBeatTimers.add(h);
      }
      return h;
    }) as typeof setInterval;
    globalThis.clearInterval = ((h: Timer) => {
      activeBeatTimers.delete(h);
      return origClearInterval(h);
    }) as typeof clearInterval;

    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let started!: () => void;
    const isStarted = new Promise<void>((r) => {
      started = r;
    });

    try {
      workersStarted = true;
      activeWorkers = startWorkers({
        db,
        handlers: {
          "slow.job": async () => {
            started();
            await held;
          },
        },
        pubsub: createMemoryPubSub(),
        log: quietLog,
        outbox: {
          maxInFlight: 4,
          quickSlots: 1,
          limits: { lanes: { quick: 4, long: 8 }, total: 12 },
        },
      });

      // Idle: zero loopBeat timers armed.
      expect(beatArmedCount).toBe(0);
      expect(activeBeatTimers.size).toBe(0);

      // Enqueue and wake: job enters flight -> loopBeat arms.
      await enqueue(db, { orgId: org?.id ?? null, kind: "slow.job", payload: {} });
      activeWorkers.wake();
      await isStarted;
      expect(beatArmedCount).toBe(1);
      expect(activeBeatTimers.size).toBe(1);

      // Release job -> inFlight drops to 0 -> loopBeat clears immediately.
      release();
      const deadline = Date.now() + 2000;
      while (activeBeatTimers.size > 0 && Date.now() < deadline) await Bun.sleep(10);
      expect(activeBeatTimers.size).toBe(0);
    } finally {
      release();
      activeWorkers?.stop();
      activeWorkers = undefined;
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }
  });
});

describe("idlePace on Postgres pollers", () => {
  test("outbox backs off 1s -> 5s while idle and wakes with zero added latency via wake(), WAKE_TOPIC, and onSlotFree", async () => {
    expect(POLLER_IDLE_MS).toEqual({ outbox: 5_000, liveActivities: 60_000, mcpEvents: 60_000 });

    // Verify steady-state idle poll count for outbox over 60s: 12 polls/min vs 60/min.
    const pace = idlePace(WORKER_INTERVALS_MS.outbox, POLLER_IDLE_MS.outbox);
    let ran = 0;
    for (let t = 0; t < 60_000; t += WORKER_INTERVALS_MS.outbox) {
      if (pace.due(t)) {
        ran++;
        pace.looked(true, t);
      }
    }
    // 0, 2s, 6s, 11s, 16s, ..., 56s -> 13 checks including t=0 (12 steady-state checks/min).
    expect(ran).toBeLessThanOrEqual(13);

    const db = await openDb();
    const [org] = await db.insert(schema.organizations).values({ name: "Acme" }).returning();
    const pubsub = createMemoryPubSub();
    const done: string[] = [];

    workersStarted = true;
    activeWorkers = startWorkers({
      db,
      handlers: {
        ping: async (job) => {
          done.push(String(job.payload.tag));
        },
      },
      pubsub,
      log: quietLog,
      outbox: { maxInFlight: 1, quickSlots: 0 },
    });

    // Let initial boot tick settle into idle backoff.
    await Bun.sleep(50);

    // 1. Direct wake() delivers immediately without waiting for the 5s idle interval.
    const tWake = performance.now();
    await enqueue(db, { orgId: org?.id ?? null, kind: "ping", payload: { tag: "direct" } });
    activeWorkers.wake();
    while (!done.includes("direct") && performance.now() - tWake < 1000) await Bun.sleep(5);
    expect(done).toContain("direct");
    expect(performance.now() - tWake).toBeLessThan(500);

    // 2. Cross-replica WAKE_TOPIC wakes immediately.
    const tTopic = performance.now();
    await enqueue(db, { orgId: org?.id ?? null, kind: "ping", payload: { tag: "pubsub" } });
    await pubsub.publish(WAKE_TOPIC, { type: "wake", from: "other-replica" });
    while (!done.includes("pubsub") && performance.now() - tTopic < 1000) await Bun.sleep(5);
    expect(done).toContain("pubsub");
    expect(performance.now() - tTopic).toBeLessThan(500);

    // 3. Back-to-back jobs with maxInFlight=1 drain immediately via onSlotFree.
    const tSlot = performance.now();
    await enqueue(db, { orgId: org?.id ?? null, kind: "ping", payload: { tag: "slot-1" } });
    await enqueue(db, { orgId: org?.id ?? null, kind: "ping", payload: { tag: "slot-2" } });
    activeWorkers.wake();
    while (done.length < 4 && performance.now() - tSlot < 1000) await Bun.sleep(5);
    expect(done).toEqual(["direct", "pubsub", "slot-1", "slot-2"]);
    expect(performance.now() - tSlot).toBeLessThan(500);
  });

  test("liveActivities skips db.transaction and advisory lock when 0 rows are open, and reports active when open", async () => {
    const db = await openDb();
    const sender = createFakeLiveActivitySender();

    let txCalls = 0;
    const origTx = db.transaction.bind(db);
    db.transaction = ((...args: Parameters<typeof db.transaction>) => {
      txCalls++;
      return origTx(...args);
    }) as typeof db.transaction;

    // Empty table: 1 partial-index probe query, 0 transactions, active=false.
    expect(await hasOpenLiveActivities(db)).toBe(false);
    const idle = await countQueries(() => syncLiveActivitiesDetailed({ db, sender }));
    expect(idle.result).toEqual({ active: false, sent: 0 });
    expect(idle.queries).toBe(1);
    expect(txCalls).toBe(0);

    // With an open activity row: probe succeeds, enters transaction, reports active=true.
    const [org] = await db.insert(schema.organizations).values({ name: "Acme" }).returning();
    const [user] = await db
      .insert(schema.users)
      .values({ id: "u-live", name: "Ana", email: "ana@example.com" })
      .returning();
    await db.insert(schema.liveActivities).values({
      orgId: org?.id as string,
      userId: user?.id as string,
      token: "ab12".repeat(20),
      locale: "pt-BR",
      presentUntil: new Date(Date.now() + 60_000),
    });
    expect(await hasOpenLiveActivities(db)).toBe(true);
    const active = await syncLiveActivitiesDetailed({ db, sender });
    expect(active.active).toBe(true);
    expect(txCalls).toBe(1);
  });

  test("mcpEvents skips duePolls when no subscriptions exist (1 query vs 2) and reports idle accurately", async () => {
    const db = await openDb();
    const manager = createMcpEventManager({
      db,
      keyWrappers: [],
      publicUrl: "https://agentes.test",
    });
    try {
      const idle = await countQueries(() => manager.tick());
      expect(idle.result).toEqual({ listening: 0, polled: 0, events: 0, idle: true });
      // Only `liveSubscriptions` runs; `duePolls` UPDATE is skipped completely.
      expect(idle.queries).toBe(1);

      // A pending reconnect request keeps that tick non-idle, then clears back to idle.
      askMcpReconnect(crypto.randomUUID());
      const reconnecting = await manager.tick();
      expect(reconnecting.idle).toBe(false);
      const after = await countQueries(() => manager.tick());
      expect(after.result.idle).toBe(true);
      expect(after.queries).toBe(1);
    } finally {
      await manager.stop();
    }
  });

  test("outboxTune skips poolMs(db) when idle at base and parallelizes oldestDueMs + poolMs when active", async () => {
    const db = await openDb();
    const [org] = await db.insert(schema.organizations).values({ name: "Acme" }).returning();
    const limits = { lanes: { quick: 8, long: 24 }, total: 32 };
    const pump = createOutboxPump(db, {}, { workerId: "w", maxInFlight: 8, quickSlots: 2, limits });

    // Idle at base: only oldestDueMs runs (1 query, no `select 1`).
    let selectOneCalls = 0;
    const origExecute = db.execute.bind(db);
    db.execute = ((query: Parameters<typeof db.execute>[0]) => {
      selectOneCalls++;
      return origExecute(query);
    }) as typeof db.execute;

    const idle = await countQueries(() => pump.tune());
    expect(idle.queries).toBe(1);
    expect(selectOneCalls).toBe(0);

    // Overdue job while idle at base: still probes poolMs so database brake stays accurate.
    await enqueue(db, {
      orgId: org?.id ?? null,
      kind: "message.posted",
      payload: {},
      runAt: new Date(Date.now() - 60_000),
    });
    const grown = await countQueries(() => pump.tune());
    expect(grown.queries).toBe(2);
    expect(selectOneCalls).toBe(1);
    expect(grown.result.quick).toBe(4);

    // Above base slots (even with empty queue): runs Promise.all([oldestDueMs, poolMs]) concurrently -> 2 queries.
    await db.delete(schema.outbox);
    const events: string[] = [];
    const origSelect = db.select.bind(db);
    db.select = ((...args: Parameters<typeof db.select>) => {
      events.push("select:start");
      return origSelect(...args);
    }) as typeof db.select;
    const prevExecute = db.execute;
    db.execute = (async (query: Parameters<typeof db.execute>[0]) => {
      events.push("execute:start");
      return prevExecute(query);
    }) as typeof db.execute;
    try {
      const shrinking = await countQueries(() => pump.tune());
      expect(shrinking.queries).toBe(2);
      expect(selectOneCalls).toBe(2);
      expect(shrinking.result.quick).toBe(2);
      // Both queries were kicked off before awaiting either (Promise.all).
      expect(events.slice(0, 2)).toEqual(["select:start", "execute:start"]);
    } finally {
      db.select = origSelect;
      db.execute = prevExecute;
    }

    // Back at base and idle: skips poolMs again!
    const idleAgain = await countQueries(() => pump.tune());
    expect(idleAgain.queries).toBe(1);
    expect(selectOneCalls).toBe(2);
  });
});

describe("batched outbox payload cleanup and ephemeral table retention", () => {
  test("clearOldOutboxPayloads clears backlog in bounded LIMIT batches and honors stop()", async () => {
    expect(OUTBOX_CLEAR_BATCH).toBe(2_000);
    const db = await openDb();
    const [org] = await db.insert(schema.organizations).values({ name: "Acme" }).returning();
    const now = new Date("2026-12-28T12:00:00Z");
    const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);

    // 5 old finished jobs (3 done, 2 failed), 1 recent done, 1 old pending.
    await db.insert(schema.outbox).values([
      { orgId: org?.id ?? null, kind: "k", payload: { n: 1 }, status: "done", completedAt: ago(40), dedupeKey: "d1" },
      { orgId: org?.id ?? null, kind: "k", payload: { n: 2 }, status: "done", completedAt: ago(35), dedupeKey: "d2" },
      { orgId: org?.id ?? null, kind: "k", payload: { n: 3 }, status: "done", completedAt: ago(31), dedupeKey: "d3" },
      {
        orgId: org?.id ?? null,
        kind: "k",
        payload: { n: 4 },
        status: "failed",
        createdAt: ago(40),
        lastError: "boom",
        dedupeKey: "f1",
      },
      {
        orgId: org?.id ?? null,
        kind: "k",
        payload: { n: 5 },
        status: "failed",
        createdAt: ago(32),
        lastError: "boom",
        dedupeKey: "f2",
      },
      { orgId: org?.id ?? null, kind: "k", payload: { n: 6 }, status: "done", completedAt: ago(10), dedupeKey: "new" },
      {
        orgId: org?.id ?? null,
        kind: "k",
        payload: { n: 7 },
        status: "pending",
        createdAt: ago(40),
        dedupeKey: "wait",
      },
    ]);

    // stop() returning true aborts before running any statement.
    expect(await clearOldOutboxPayloads(db, 30, { batchSize: 2, now, stop: () => true })).toBe(0);

    // Clearing 5 rows with batchSize=2 takes 3 bounded UPDATE statements (2 + 2 + 1).
    const pass = await countQueries(() => clearOldOutboxPayloads(db, 30, { batchSize: 2, now }));
    expect(pass.result).toBe(5);
    expect(pass.queries).toBe(3);

    // Second pass does 1 statement and clears 0 rows; dedupe keys and non-eligible payloads stay intact.
    const second = await countQueries(() => clearOldOutboxPayloads(db, 30, { batchSize: 2, now }));
    expect(second.result).toBe(0);
    expect(second.queries).toBe(1);

    const rows = await db.select().from(schema.outbox);
    const byKey = Object.fromEntries(rows.map((r) => [r.dedupeKey, [r.payload, r.lastError]]));
    expect(byKey).toEqual({
      d1: [{}, null],
      d2: [{}, null],
      d3: [{}, null],
      f1: [{}, null],
      f2: [{}, null],
      new: [{ n: 6 }, null],
      wait: [{ n: 7 }, null],
    });
  });

  test("pruneEphemeralTables bounds expired sessions (7d), verifications (1d), and join-code events (90d) in batches", async () => {
    expect(EPHEMERAL_PRUNE_BATCH).toBe(5_000);
    expect(SESSION_RETENTION_DAYS).toBe(7);
    expect(VERIFICATION_RETENTION_DAYS).toBe(1);
    expect(JOIN_CODE_EVENT_RETENTION_DAYS).toBe(90);

    const db = await openDb();
    const now = new Date("2026-12-28T12:00:00Z");
    const agoHours = (hours: number) => new Date(now.getTime() - hours * 3600_000);
    const agoDays = (days: number) => new Date(now.getTime() - days * 86_400_000);

    const [org] = await db.insert(schema.organizations).values({ name: "Acme" }).returning();
    const [user] = await db
      .insert(schema.users)
      .values({ id: "u-ret", name: "Bob", email: "bob@example.com" })
      .returning();

    // Sessions: 3 expired > 7d, 1 expired 3d ago (kept), 1 active (kept).
    await db.insert(schema.sessions).values([
      { id: "s-old-1", token: "t-old-1", userId: user?.id as string, expiresAt: agoDays(30) },
      { id: "s-old-2", token: "t-old-2", userId: user?.id as string, expiresAt: agoDays(10) },
      { id: "s-old-3", token: "t-old-3", userId: user?.id as string, expiresAt: agoDays(8) },
      { id: "s-recent-exp", token: "t-rec", userId: user?.id as string, expiresAt: agoDays(3) },
      { id: "s-active", token: "t-act", userId: user?.id as string, expiresAt: agoDays(-7) },
    ]);

    // Verifications: 3 expired > 1d, 1 expired 12h ago (kept), 1 active (kept).
    await db.insert(schema.verifications).values([
      { id: "v-old-1", identifier: "id-1", value: "v", expiresAt: agoDays(10) },
      { id: "v-old-2", identifier: "id-2", value: "v", expiresAt: agoDays(2) },
      { id: "v-old-3", identifier: "id-3", value: "v", expiresAt: agoHours(25) },
      { id: "v-recent-exp", identifier: "id-4", value: "v", expiresAt: agoHours(12) },
      { id: "v-active", identifier: "id-5", value: "v", expiresAt: agoHours(-1) },
    ]);

    // organization_join_code_events (timestamp column is `at`): 3 older than 90d, 1 at 30d (kept).
    await db.insert(schema.organizationJoinCodeEvents).values([
      { orgId: org?.id as string, mailbox: "m1", kind: "sent", at: agoDays(120) },
      { orgId: org?.id as string, mailbox: "m2", kind: "wrong", at: agoDays(95) },
      { orgId: org?.id as string, mailbox: "m3", kind: "sent", at: agoDays(91) },
      { orgId: org?.id as string, mailbox: "m4", kind: "sent", at: agoDays(30) },
    ]);

    // stop() returning true skips deletion cleanly.
    expect(await pruneExpiredSessions(db, { now, batch: 2, stop: () => true })).toBe(0);
    expect(await pruneExpiredVerifications(db, { now, batch: 2, stop: () => true })).toBe(0);
    expect(await pruneOldJoinCodeEvents(db, { now, batch: 2, stop: () => true })).toBe(0);

    // Prune all 3 tables with batch=2 -> each table takes 2 statements (2 + 1) = 6 statements total.
    const pass = await countQueries(() => pruneEphemeralTables(db, { now, batch: 2 }));
    expect(pass.result).toEqual({ sessions: 3, verifications: 3, joinCodeEvents: 3 });
    expect(pass.queries).toBe(6);

    const remainingSessions = (await db.select({ id: schema.sessions.id }).from(schema.sessions))
      .map((r) => r.id)
      .sort();
    expect(remainingSessions).toEqual(["s-active", "s-recent-exp"]);

    const remainingVerifications = (await db.select({ id: schema.verifications.id }).from(schema.verifications))
      .map((r) => r.id)
      .sort();
    expect(remainingVerifications).toEqual(["v-active", "v-recent-exp"]);

    const remainingEvents = await db
      .select({ mailbox: schema.organizationJoinCodeEvents.mailbox })
      .from(schema.organizationJoinCodeEvents)
      .where(eq(schema.organizationJoinCodeEvents.orgId, org?.id as string));
    expect(remainingEvents.map((r) => r.mailbox)).toEqual(["m4"]);

    // Second pass is a no-op (1 query per table, 0 rows deleted).
    const second = await countQueries(() => pruneEphemeralTables(db, { now, batch: 2 }));
    expect(second.result).toEqual({ sessions: 0, verifications: 0, joinCodeEvents: 0 });
    expect(second.queries).toBe(3);
  });
});
