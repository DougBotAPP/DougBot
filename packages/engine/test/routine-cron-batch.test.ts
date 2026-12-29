import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { countQueries, inArray, rowsOf, schema, sql } from "@dougbot/db";
import { fireDueRoutines, routineTimezone } from "../src";
import { type Fixture, setup } from "./fixtures";
import { routineDeps } from "./routine-fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
}

describe("fireDueRoutines batching", () => {
  test("executes O(1) SQL statements for empty, normal (10), and spike (100) batches", async () => {
    const fixture = await setup();
    f = fixture;
    const deps = routineDeps(fixture);
    const slot = new Date("2026-11-09T09:00:00.000Z");
    const fireAt = new Date("2026-11-09T09:05:00.000Z");

    // Empty tick: only the due-routine SELECT runs.
    const empty = await countQueries(() => fireDueRoutines(deps, fireAt));
    expect(empty.result).toBe(0);
    expect(empty.queries).toBe(1);

    // Normal batch of 10 due routines.
    await fixture.db.insert(schema.routines).values(
      Array.from({ length: 10 }, (_, i) => ({
        orgId: fixture.org.id,
        agentId: fixture.agent.id,
        name: `Normal ${i}`,
        prompt: "Check inbox",
        target: { type: "dm" },
        triggerType: "schedule",
        cron: "0 9 * * *",
        timezone: "UTC",
        nextRunAt: slot,
        createdByUserId: fixture.owner.id,
      })),
    );
    const normal = await countQueries(() => fireDueRoutines(deps, fireAt));
    expect(normal.result).toBe(10);
    expect(normal.queries).toBeLessThanOrEqual(5);

    const normalRuns = await fixture.db.select().from(schema.routineRuns);
    expect(normalRuns).toHaveLength(10);
    expect(new Set(normalRuns.map((r) => r.at.toISOString()))).toEqual(new Set([slot.toISOString()]));
    expect(new Set(normalRuns.map((r) => r.status))).toEqual(new Set(["queued"]));
    expect(new Set(normalRuns.map((r) => r.trigger))).toEqual(new Set(["schedule"]));

    const normalJobs = await fixture.db.select().from(schema.outbox);
    expect(normalJobs).toHaveLength(10);
    for (const run of normalRuns) {
      const job = normalJobs.find((j) => j.dedupeKey === `routine.run:${run.id}`);
      expect(job).toBeDefined();
      expect(job).toMatchObject({
        orgId: fixture.org.id,
        kind: "routine.run",
        payload: { routineRunId: run.id },
        dedupeKey: `routine.run:${run.id}`,
        maxAttempts: 3,
        status: "pending",
      });
      // `nextAttemptAt` follows wall-clock `new Date()` (not a future `now`), matching `enqueueRoutineJob`.
      expect(Math.abs((job?.nextAttemptAt.getTime() ?? 0) - Date.now())).toBeLessThan(30_000);
    }

    // Adverse 100-routine spike: still O(1) queries inside the transaction.
    await fixture.db.delete(schema.outbox);
    await fixture.db.delete(schema.routineRuns);
    await fixture.db.delete(schema.routines);
    await fixture.db.insert(schema.routines).values(
      Array.from({ length: 100 }, (_, i) => ({
        orgId: fixture.org.id,
        agentId: fixture.agent.id,
        name: `Spike ${i}`,
        prompt: "Check inbox",
        target: { type: "dm" },
        triggerType: "schedule",
        cron: "0 9 * * *",
        timezone: "UTC",
        nextRunAt: slot,
        createdByUserId: fixture.owner.id,
      })),
    );

    const spike = await countQueries(() => fireDueRoutines(deps, fireAt));
    expect(spike.result).toBe(100);
    expect(spike.queries).toBeLessThanOrEqual(5);

    const updated = await fixture.db.select().from(schema.routines);
    expect(updated).toHaveLength(100);
    expect(new Set(updated.map((r) => r.nextRunAt?.toISOString()))).toEqual(new Set(["2026-11-10T09:00:00.000Z"]));
    expect(new Set(updated.map((r) => r.updatedAt.toISOString()))).toEqual(new Set([fireAt.toISOString()]));
    expect(await fixture.db.select().from(schema.routineRuns)).toHaveLength(100);
    expect(await fixture.db.select().from(schema.outbox)).toHaveLength(100);

    // Re-running immediately fires nothing in 1 query.
    const repeat = await countQueries(() => fireDueRoutines(deps, fireAt));
    expect(repeat.result).toBe(0);
    expect(repeat.queries).toBe(1);
  });

  test("preserves exact semantics for mixed schedule, once, stale catch-up, missed-only, and conflict rows", async () => {
    const fixture = await setup();
    f = fixture;
    const deps = routineDeps(fixture);
    const now = new Date("2027-03-03T10:00:00.000Z");
    const onTimeSlot = new Date("2027-03-03T09:00:00.000Z");
    const staleSlot = new Date("2027-03-01T08:00:00.000Z");

    const inserted = await fixture.db
      .insert(schema.routines)
      .values([
        // 2 on-time schedule
        ...[0, 1].map((i) => ({
          orgId: fixture.org.id,
          agentId: fixture.agent.id,
          name: `ontime-sched-${i}`,
          prompt: "p",
          target: { type: "dm" },
          triggerType: "schedule",
          cron: "0 9 * * *",
          timezone: "UTC",
          nextRunAt: onTimeSlot,
          createdByUserId: fixture.owner.id,
        })),
        // 2 on-time once (next_run_at becomes NULL)
        ...[0, 1].map((i) => ({
          orgId: fixture.org.id,
          agentId: fixture.agent.id,
          name: `ontime-once-${i}`,
          prompt: "p",
          target: { type: "dm" },
          triggerType: "once",
          cron: null,
          timezone: "UTC",
          onceAt: onTimeSlot,
          nextRunAt: onTimeSlot,
          createdByUserId: fixture.owner.id,
        })),
        // 2 stale schedule with catch-up slot today at 08:00 UTC (2h ago <= 12h)
        ...[0, 1].map((i) => ({
          orgId: fixture.org.id,
          agentId: fixture.agent.id,
          name: `stale-catchup-${i}`,
          prompt: "p",
          target: { type: "dm" },
          triggerType: "schedule",
          cron: "0 8 * * *",
          timezone: "UTC",
          nextRunAt: staleSlot,
          createdByUserId: fixture.owner.id,
        })),
        // 2 stale schedule missed-only (daily 21:00 UTC -> latest slot was 13h ago > 12h)
        ...[0, 1].map((i) => ({
          orgId: fixture.org.id,
          agentId: fixture.agent.id,
          name: `stale-missed-${i}`,
          prompt: "p",
          target: { type: "dm" },
          triggerType: "schedule",
          cron: "0 21 * * *",
          timezone: "UTC",
          nextRunAt: staleSlot,
          createdByUserId: fixture.owner.id,
        })),
        // 1 stale once (missed, retired, creator notified)
        {
          orgId: fixture.org.id,
          agentId: fixture.agent.id,
          name: "stale-once-0",
          prompt: "p",
          target: { type: "dm" },
          triggerType: "once",
          cron: null,
          timezone: "UTC",
          onceAt: staleSlot,
          nextRunAt: staleSlot,
          createdByUserId: fixture.owner.id,
        },
        // 1 stale once whose missed run already exists (conflict -> no duplicate notification)
        {
          orgId: fixture.org.id,
          agentId: fixture.agent.id,
          name: "stale-once-conflict",
          prompt: "p",
          target: { type: "dm" },
          triggerType: "once",
          cron: null,
          timezone: "UTC",
          onceAt: staleSlot,
          nextRunAt: staleSlot,
          createdByUserId: fixture.owner.id,
        },
        // 2 on-time schedule whose (routine_id, slot) already ran (ON CONFLICT DO NOTHING)
        ...[0, 1].map((i) => ({
          orgId: fixture.org.id,
          agentId: fixture.agent.id,
          name: `conflict-sched-${i}`,
          prompt: "p",
          target: { type: "dm" },
          triggerType: "schedule",
          cron: "0 9 * * *",
          timezone: "UTC",
          nextRunAt: onTimeSlot,
          createdByUserId: fixture.owner.id,
        })),
      ])
      .returning();

    const byName = new Map(inserted.map((r) => [r.name, r]));
    const conflictSchedIds = [
      must(byName.get("conflict-sched-0"), "conflict-sched-0").id,
      must(byName.get("conflict-sched-1"), "conflict-sched-1").id,
    ];
    const staleOnceConflictId = must(byName.get("stale-once-conflict"), "stale-once-conflict").id;

    // Seed pre-existing runs to exercise ON CONFLICT DO NOTHING on both scheduled and missed inserts.
    await fixture.db.insert(schema.routineRuns).values([
      ...conflictSchedIds.map((id) => ({
        orgId: fixture.org.id,
        routineId: id,
        at: onTimeSlot,
        trigger: "schedule",
      })),
      {
        orgId: fixture.org.id,
        routineId: staleOnceConflictId,
        at: staleSlot,
        trigger: "schedule",
        status: "missed",
        code: "stale",
        finishedAt: now,
      },
    ]);

    const fired = await fireDueRoutines(deps, now);
    // 2 ontime-sched + 2 ontime-once + 2 stale-catchup = 6 genuinely newly fired runs.
    expect(fired).toBe(6);

    const afterRoutines = new Map((await fixture.db.select().from(schema.routines)).map((r) => [r.name, r]));
    expect(afterRoutines.get("ontime-sched-0")?.nextRunAt?.toISOString()).toBe("2027-03-04T09:00:00.000Z");
    expect(afterRoutines.get("ontime-once-0")?.nextRunAt).toBeNull();
    expect(afterRoutines.get("ontime-once-1")?.nextRunAt).toBeNull();
    expect(afterRoutines.get("stale-catchup-0")?.nextRunAt?.toISOString()).toBe("2027-03-04T08:00:00.000Z");
    expect(afterRoutines.get("stale-missed-0")?.nextRunAt?.toISOString()).toBe("2027-03-03T21:00:00.000Z");
    expect(afterRoutines.get("stale-once-0")).toMatchObject({ active: false, nextRunAt: null });
    expect(afterRoutines.get("conflict-sched-0")?.nextRunAt?.toISOString()).toBe("2027-03-04T09:00:00.000Z");

    // Check routine_runs per category.
    const runs = await fixture.db.select().from(schema.routineRuns).orderBy(schema.routineRuns.at);
    const runsOf = (name: string) =>
      runs.filter((r) => r.routineId === byName.get(name)?.id).map((r) => [r.at.toISOString(), r.status, r.code]);

    expect(runsOf("ontime-sched-0")).toEqual([[onTimeSlot.toISOString(), "queued", null]]);
    expect(runsOf("ontime-once-0")).toEqual([[onTimeSlot.toISOString(), "queued", null]]);
    expect(runsOf("stale-catchup-0")).toEqual([
      [staleSlot.toISOString(), "missed", "stale"],
      ["2027-03-03T08:00:00.000Z", "queued", null],
    ]);
    expect(runsOf("stale-missed-0")).toEqual([[staleSlot.toISOString(), "missed", "stale"]]);
    expect(runsOf("stale-once-0")).toEqual([[staleSlot.toISOString(), "missed", "stale"]]);
    expect(runsOf("conflict-sched-0")).toEqual([[onTimeSlot.toISOString(), "queued", null]]);

    // Only the 6 genuinely inserted queued runs get outbox jobs (never conflicts, never missed-only).
    const jobs = await fixture.db.select().from(schema.outbox);
    expect(jobs).toHaveLength(6);
    const jobRunIds = new Set(jobs.map((j) => (j.payload as { routineRunId: string }).routineRunId));
    for (const id of conflictSchedIds) {
      const preExisting = runs.find((r) => r.routineId === id);
      expect(jobRunIds.has(preExisting?.id ?? "")).toBe(false);
    }

    // Only `stale-once-0` triggers a `routine_failed` notification (not `stale-once-conflict`, not catch-up).
    const failedNotices = (await fixture.db.select().from(schema.notifications)).filter(
      (n) => n.kind === "routine_failed",
    );
    expect(failedNotices).toHaveLength(1);
    expect(failedNotices[0]).toMatchObject({ userId: fixture.owner.id, latest: { reason: "stale" } });
  });

  test("handles an all-NULL next_run_at batch (only once routines)", async () => {
    const fixture = await setup();
    f = fixture;
    const slot = new Date("2026-11-09T09:00:00.000Z");
    await fixture.db.insert(schema.routines).values(
      Array.from({ length: 3 }, (_, i) => ({
        orgId: fixture.org.id,
        agentId: fixture.agent.id,
        name: `Once ${i}`,
        prompt: "Remind me",
        target: { type: "dm" },
        triggerType: "once",
        cron: null,
        timezone: "UTC",
        onceAt: slot,
        nextRunAt: slot,
        createdByUserId: fixture.owner.id,
      })),
    );

    const { result, queries } = await countQueries(() => fireDueRoutines(routineDeps(fixture), slot));
    expect(result).toBe(3);
    expect(queries).toBeLessThanOrEqual(5);
    const rows = await fixture.db.select().from(schema.routines);
    expect(rows.every((r) => r.nextRunAt === null)).toBe(true);
    expect(await fixture.db.select().from(schema.outbox)).toHaveLength(3);
  });

  test("uses the exact routine advisory lock key and skips routines whose advisory lock is not acquired", async () => {
    const fixture = await setup();
    f = fixture;
    const slot = new Date("2026-11-09T09:00:00.000Z");
    const fireAt = new Date("2026-11-09T09:05:00.000Z");
    const originalUpdatedAt = new Date("2026-11-08T00:00:00.000Z");

    const inserted = await fixture.db
      .insert(schema.routines)
      .values(
        Array.from({ length: 3 }, (_, i) => ({
          orgId: fixture.org.id,
          agentId: fixture.agent.id,
          name: `Locked ${i}`,
          prompt: "p",
          target: { type: "dm" },
          triggerType: "schedule",
          cron: "0 9 * * *",
          timezone: "UTC",
          nextRunAt: slot,
          updatedAt: originalUpdatedAt,
          createdByUserId: fixture.owner.id,
        })),
      )
      .returning();

    const first = must(inserted[0], "first");
    const second = must(inserted[1], "second");
    const third = must(inserted[2], "third");

    // 1. Verify exact lock key hash equality in real Postgres/PGlite (`hashtextextended('routine:' || id::text, 0)`).
    const keyMatch = await fixture.db.transaction(async (tx) => {
      const idsLit = `{${inserted.map((r) => r.id).join(",")}}`;
      const hashCheck = rowsOf<{ id: string; same: boolean; ok: boolean }>(
        await tx.execute(
          sql`select u.id::text as id,
              hashtextextended('routine:' || u.id::text, 0) = hashtextextended('routine:' || ${first.id}, 0) as same,
              pg_try_advisory_xact_lock(hashtextextended('routine:' || u.id::text, 0)) as ok
            from unnest(${idsLit}::uuid[]) as u(id)`,
        ),
      );
      const advisoryLocks = rowsOf<{ count: string }>(
        await tx.execute(sql`select count(*)::text as count from pg_locks where locktype = 'advisory'`),
      );
      return { hashCheck, lockCount: Number(advisoryLocks[0]?.count ?? 0) };
    });
    expect(keyMatch.hashCheck.find((r) => r.id === first.id)?.same).toBe(true);
    expect(keyMatch.hashCheck.every((r) => r.ok === true)).toBe(true);
    expect(keyMatch.lockCount).toBe(3);

    // 2. Helper that simulates another worker holding the advisory lock for `blockedIds`.
    const withBlockedAdvisoryLocks = (blockedIds: Set<string>) => {
      const baseDb = fixture.db;
      return new Proxy(baseDb, {
        get(target, prop, receiver) {
          if (prop === "transaction") {
            return (fn: (tx: Parameters<Parameters<typeof baseDb.transaction>[0]>[0]) => Promise<unknown>) =>
              baseDb.transaction((tx) => {
                const wrappedTx = new Proxy(tx, {
                  get(txTarget, txProp, txReceiver) {
                    if (txProp === "execute") {
                      return async (...args: Parameters<typeof tx.execute>) => {
                        const res = await txTarget.execute(...args);
                        const rows = rowsOf<{ id?: unknown; ok?: unknown }>(res);
                        if (rows.length > 0 && typeof rows[0]?.id === "string" && typeof rows[0]?.ok === "boolean") {
                          for (const row of rows) {
                            if (typeof row.id === "string" && blockedIds.has(row.id)) row.ok = false;
                          }
                        }
                        return res;
                      };
                    }
                    const value = Reflect.get(txTarget, txProp, txReceiver);
                    return typeof value === "function" ? value.bind(txTarget) : value;
                  },
                });
                return fn(wrappedTx);
              });
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };

    // Case A: All 3 locks held by another worker -> returns 0 in 2 queries (SELECT + lock query), no writes.
    const allBlocked = await countQueries(() =>
      fireDueRoutines(
        { ...routineDeps(fixture), db: withBlockedAdvisoryLocks(new Set(inserted.map((r) => r.id))) },
        fireAt,
      ),
    );
    expect(allBlocked.result).toBe(0);
    expect(allBlocked.queries).toBe(2);
    expect(await fixture.db.select().from(schema.routineRuns)).toHaveLength(0);
    expect(await fixture.db.select().from(schema.outbox)).toHaveLength(0);

    // Case B: Only `second` is locked by another worker -> `first` and `third` fire; `second` stays untouched.
    const partial = await fireDueRoutines(
      { ...routineDeps(fixture), db: withBlockedAdvisoryLocks(new Set([second.id])) },
      fireAt,
    );
    expect(partial).toBe(2);

    const rowsAfter = new Map(
      (
        await fixture.db
          .select()
          .from(schema.routines)
          .where(
            inArray(
              schema.routines.id,
              inserted.map((r) => r.id),
            ),
          )
      ).map((r) => [r.id, r]),
    );
    expect(rowsAfter.get(second.id)?.nextRunAt?.toISOString()).toBe(slot.toISOString());
    expect(rowsAfter.get(second.id)?.updatedAt.toISOString()).toBe(originalUpdatedAt.toISOString());
    expect(rowsAfter.get(first.id)?.nextRunAt?.toISOString()).toBe("2026-11-10T09:00:00.000Z");
    expect(rowsAfter.get(third.id)?.nextRunAt?.toISOString()).toBe("2026-11-10T09:00:00.000Z");

    const runsAfter = await fixture.db.select().from(schema.routineRuns);
    expect(runsAfter.map((r) => r.routineId).sort()).toEqual([first.id, third.id].sort());
    expect(await fixture.db.select().from(schema.outbox)).toHaveLength(2);
  });
});

describe("routineTimezone Intl.DateTimeFormat cache", () => {
  test("caches valid timezones, rejects invalid ones without polluting cache, and enforces bounded size", async () => {
    const fixture = await setup();
    f = fixture;
    const allZones = Intl.supportedValuesOf("timeZone");
    // Pick zones unlikely to have been warmed earlier in the process.
    const testZones = allZones.filter((z) => z.startsWith("Pacific/") || z.startsWith("Antarctica/")).slice(0, 5);
    expect(testZones.length).toBeGreaterThanOrEqual(2);
    const primary = must(testZones[0], "primary timezone");

    const spy = spyOn(Intl, "DateTimeFormat");
    try {
      // Fill > 128 distinct valid zones first so `primary` is guaranteed evicted before we start counting.
      const filler = allZones.filter((z) => z !== primary).slice(0, 140);
      expect(filler.length).toBe(140);
      for (const tz of filler) {
        expect(await routineTimezone(fixture.db, fixture.owner.id, fixture.org.id, tz)).toBe(tz);
      }
      spy.mockClear();

      // First validation of `primary` constructs 1 DateTimeFormat; subsequent calls hit the cache (0 new constructions).
      expect(await routineTimezone(fixture.db, fixture.owner.id, fixture.org.id, primary)).toBe(primary);
      expect(spy).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 5; i++) {
        expect(await routineTimezone(fixture.db, fixture.owner.id, fixture.org.id, primary)).toBe(primary);
      }
      expect(spy).toHaveBeenCalledTimes(1);

      // Invalid timezone throws ValidationError and never caches/evicts valid entries.
      await expect(
        routineTimezone(fixture.db, fixture.owner.id, fixture.org.id, "Mars/Olympus_Mons"),
      ).rejects.toMatchObject({
        code: "schedule.unknown_timezone",
        params: { timezone: "Mars/Olympus_Mons" },
      });
      spy.mockClear();
      expect(await routineTimezone(fixture.db, fixture.owner.id, fixture.org.id, primary)).toBe(primary);
      expect(spy).toHaveBeenCalledTimes(0);

      // Bounded cache invariant: inserting 128 other valid zones evicts `primary`, so re-validating it reconstructs once.
      for (const tz of filler.slice(0, 128)) {
        expect(await routineTimezone(fixture.db, fixture.owner.id, fixture.org.id, tz)).toBe(tz);
      }
      spy.mockClear();
      expect(await routineTimezone(fixture.db, fixture.owner.id, fixture.org.id, primary)).toBe(primary);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});
