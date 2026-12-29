import { afterEach, describe, expect, test } from "bun:test";
import { createTestDatabase } from "@dougbot/db/testing";
import { createLogger } from "../src/logger";
import { type BootBackfillTask, runBootBackfills } from "../src/start";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("Wave 26 sequential watermarked boot backfills", () => {
  test("runs tasks strictly sequentially (maxConcurrency=1), watermarks one-shot tasks, and retries incomplete ones", async () => {
    const dbHandle = await createTestDatabase();
    cleanups.push(() => dbHandle.close());
    const log = createLogger("error");

    let inFlight = 0;
    let maxInFlight = 0;
    const runs = new Map<string, number>();
    let remoteCleanupComplete = false;

    const makeTasks = (): BootBackfillTask[] => [
      {
        key: "one_shot_a",
        oneShot: true,
        run: async () => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await Bun.sleep(15);
          runs.set("one_shot_a", (runs.get("one_shot_a") ?? 0) + 1);
          inFlight--;
        },
      },
      {
        key: "one_shot_partial",
        oneShot: true,
        run: async () => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await Bun.sleep(10);
          runs.set("one_shot_partial", (runs.get("one_shot_partial") ?? 0) + 1);
          inFlight--;
          return remoteCleanupComplete;
        },
      },
      {
        key: "recurring_b",
        oneShot: false,
        run: async () => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await Bun.sleep(10);
          runs.set("recurring_b", (runs.get("recurring_b") ?? 0) + 1);
          inFlight--;
        },
      },
    ];

    // Boot 1: all 3 tasks run strictly sequentially (never concurrently).
    const first = await runBootBackfills({ db: dbHandle.db, log, tasks: makeTasks() });
    expect(maxInFlight).toBe(1);
    expect(first.ran).toEqual(["one_shot_a", "one_shot_partial", "recurring_b"]);
    expect(first.skippedCompleted).toEqual([]);
    expect(first.skippedByLock).toBe(false);

    // Boot 2: completed one_shot_a is skipped (0 work), incomplete one_shot_partial retries and now completes.
    remoteCleanupComplete = true;
    const second = await runBootBackfills({ db: dbHandle.db, log, tasks: makeTasks() });
    expect(second.ran).toEqual(["one_shot_partial", "recurring_b"]);
    expect(second.skippedCompleted).toEqual(["one_shot_a"]);

    // Boot 3 (warm deploy): both one-shot tasks skipped; only recurring task runs.
    const third = await runBootBackfills({ db: dbHandle.db, log, tasks: makeTasks() });
    expect(third.ran).toEqual(["recurring_b"]);
    expect(third.skippedCompleted).toEqual(["one_shot_a", "one_shot_partial"]);
    expect(runs.get("one_shot_a")).toBe(1);
    expect(runs.get("one_shot_partial")).toBe(2);
    expect(runs.get("recurring_b")).toBe(3);
  });

  test("aborts remaining tasks cleanly when shouldStop flips during shutdown", async () => {
    const dbHandle = await createTestDatabase();
    cleanups.push(() => dbHandle.close());
    const log = createLogger("error");
    let stopping = false;

    const result = await runBootBackfills({
      db: dbHandle.db,
      log,
      shouldStop: () => stopping,
      tasks: [
        {
          key: "step_1",
          oneShot: true,
          run: async () => {
            stopping = true;
          },
        },
        {
          key: "step_2",
          oneShot: true,
          run: async () => {
            throw new Error("should not run after shutdown");
          },
        },
      ],
    });
    expect(result.ran).toEqual(["step_1"]);
    expect(result.skippedStopped).toEqual(["step_2"]);
  });

  test("skips cleanly when Postgres advisory lock is held by another booting replica and releases when acquired", async () => {
    const dbHandle = await createTestDatabase();
    cleanups.push(() => dbHandle.close());
    const log = createLogger("error");

    let released = 0;
    let unlocked = 0;
    const makeFakeClient = (locked: boolean) =>
      ({
        reserve: async () => {
          const fn = (async (strings: TemplateStringsArray) => {
            const text = strings.join(" ");
            if (text.includes("pg_try_advisory_lock")) return [{ locked }];
            if (text.includes("pg_advisory_unlock")) unlocked++;
            return [];
          }) as unknown as {
            (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]>;
            release: () => void;
          };
          fn.release = () => {
            released++;
          };
          return fn;
        },
      }) as unknown as Parameters<typeof runBootBackfills>[0]["client"];

    let ranCount = 0;
    const contended = await runBootBackfills({
      db: dbHandle.db,
      client: makeFakeClient(false),
      log,
      tasks: [{ key: "locked_task", oneShot: true, run: async () => void ranCount++ }],
    });
    expect(contended.skippedByLock).toBe(true);
    expect(ranCount).toBe(0);
    expect(released).toBe(1);
    expect(unlocked).toBe(0);

    const acquired = await runBootBackfills({
      db: dbHandle.db,
      client: makeFakeClient(true),
      log,
      tasks: [{ key: "locked_task", oneShot: true, run: async () => void ranCount++ }],
    });
    expect(acquired.skippedByLock).toBe(false);
    expect(ranCount).toBe(1);
    expect(released).toBe(2);
    expect(unlocked).toBe(1);
  });
});
