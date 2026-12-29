import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PGlite, QueryOptions, Results, Transaction } from "@electric-sql/pglite";
import { openPglite } from "../src/pglite";

setDefaultTimeout(30_000);

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Wraps the underlying `StatementCachePGlite` methods of an open `FolderPGlite` with the previous
 * unconditional per-operation `setImmediate` strategy so before/after tests run on the exact same
 * database instance, prepared statements and filesystem.
 */
function unconditionalYieldAdapter(pg: PGlite) {
  const baseProto = Object.getPrototypeOf(Object.getPrototypeOf(pg)) as PGlite;
  const rawQuery = baseProto.query.bind(pg);
  const rawExec = baseProto.exec.bind(pg);
  const rawTransaction = baseProto.transaction.bind(pg);
  let last: Promise<unknown> = Promise.resolve();

  function inTurn<T>(work: () => Promise<T>): Promise<T> {
    const run = last.then(nextTurn).then(work);
    last = run.catch(() => undefined);
    return run;
  }

  return {
    query<T>(query: string, params?: unknown[], options?: QueryOptions): Promise<Results<T>> {
      return inTurn(() => rawQuery<T>(query, params, options));
    },
    exec(query: string, options?: QueryOptions): Promise<Results[]> {
      return inTurn(() => rawExec(query, options));
    },
    transaction<T>(callback: (tx: Transaction) => Promise<T>): Promise<T> {
      return inTurn(() =>
        rawTransaction((tx) =>
          callback(
            Object.create(tx, {
              query: {
                value: <R>(q: string, p?: unknown[], o?: QueryOptions) => nextTurn().then(() => tx.query<R>(q, p, o)),
              },
              exec: { value: (q: string, o?: QueryOptions) => nextTurn().then(() => tx.exec(q, o)) },
            }) as Transaction,
          ),
        ),
      );
    },
  };
}

/** Counts `setImmediate` calls scheduled while `run` executes. */
async function countImmediates(run: () => Promise<void>): Promise<{ elapsedMs: number; immediates: number }> {
  const original = globalThis.setImmediate;
  let immediates = 0;
  globalThis.setImmediate = ((...args: Parameters<typeof setImmediate>) => {
    immediates++;
    return original(...args);
  }) as typeof setImmediate;
  try {
    const start = performance.now();
    await run();
    return { elapsedMs: performance.now() - start, immediates };
  } finally {
    globalThis.setImmediate = original;
  }
}

function spinMs(ms: number) {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // busy wait to simulate synchronous event-loop turn work (HTTP/WS/SSE serialization)
  }
}

/** Runs `work` while a competing event-loop turn callback consumes `turnCpuMs` per tick. */
async function measureUnderTurnContention(turnCpuMs: number, work: () => Promise<void>, rounds = 9): Promise<number> {
  const original = globalThis.setImmediate;
  let active = true;
  const competitor = () => {
    if (!active) return;
    spinMs(turnCpuMs);
    original(competitor);
  };
  original(competitor);
  const samples: number[] = [];
  try {
    await work(); // warm
    for (let r = 0; r < rounds; r++) {
      await new Promise<void>((resolve) => original(resolve));
      const start = performance.now();
      await work();
      samples.push(performance.now() - start);
    }
  } finally {
    active = false;
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)] ?? 0;
}

let root = "";
let pg: PGlite;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "dougbot-pglite-yield-"));
  const opened = openPglite(join(root, "db"));
  pg = opened.pg;
  await opened.ready;
  await pg.exec(`
    create table boot_items (
      id int primary key,
      org_id text not null,
      label text not null
    );
    create index boot_items_org_id_idx on boot_items (org_id, id);
    insert into boot_items (id, org_id, label)
      select g, 'org-1', 'item-' || g from generate_series(1, 200) g;
    create table fifo_log (
      seq serial primary key,
      tag text not null unique
    );
  `);
  // Warm prepared statements so generic plans are active before benchmarks run.
  for (let i = 1; i <= 10; i++) {
    await pg.query("select id, label from boot_items where org_id = $1 and id = $2", ["org-1", i]);
  }
});

afterAll(async () => {
  if (pg) await pg.close();
  if (root) rmSync(root, { recursive: true, force: true });
});

test("40-read burst schedules far fewer event-loop handoffs and runs faster under contention", async () => {
  const before = unconditionalYieldAdapter(pg);
  const queryText = "select id, label from boot_items where org_id = $1 and id = $2";

  const runBurst = async (client: Pick<PGlite, "query">) => {
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) => client.query<{ id: number; label: string }>(queryText, ["org-1", i + 1])),
    );
    expect(results).toHaveLength(40);
    expect(results[0]?.rows).toEqual([{ id: 1, label: "item-1" }]);
    expect(results[39]?.rows).toEqual([{ id: 40, label: "item-40" }]);
  };

  await nextTurn();
  const beforeCount = await countImmediates(() => runBurst(before));
  await nextTurn();
  const afterCount = await countImmediates(() => runBurst(pg));

  // Before: 40 unconditional setImmediate calls; After: cooperative batches cut turns by >70%.
  expect(beforeCount.immediates).toBeGreaterThanOrEqual(40);
  expect(afterCount.immediates).toBeLessThanOrEqual(12);

  // Under concurrent server turn work (0.25 ms/turn), avoiding per-query handoffs speeds up the burst cleanly.
  const beforeMedianMs = await measureUnderTurnContention(0.25, () => runBurst(before));
  const afterMedianMs = await measureUnderTurnContention(0.25, () => runBurst(pg));
  expect(afterMedianMs).toBeLessThan(beforeMedianMs * 0.5);
});

test("20-statement transaction cuts turn handoffs and accelerates multi-statement work", async () => {
  const before = unconditionalYieldAdapter(pg);
  const queryText = "select id, label from boot_items where org_id = $1 and id = $2";

  const runTx = async (client: Pick<PGlite, "transaction">) => {
    const labels = await client.transaction(async (tx) => {
      const collected: string[] = [];
      for (let i = 1; i <= 20; i++) {
        const res = await tx.query<{ id: number; label: string }>(queryText, ["org-1", i]);
        collected.push(res.rows[0]?.label ?? "");
      }
      return collected;
    });
    expect(labels).toHaveLength(20);
    expect(labels[0]).toBe("item-1");
    expect(labels[19]).toBe("item-20");
  };

  await nextTurn();
  const beforeCount = await countImmediates(() => runTx(before));
  await nextTurn();
  const afterCount = await countImmediates(() => runTx(pg));

  // Before: 1 turn for transaction entry + 20 for inner statements = 21.
  expect(beforeCount.immediates).toBeGreaterThanOrEqual(21);
  expect(afterCount.immediates).toBeLessThanOrEqual(8);

  const beforeMedianMs = await measureUnderTurnContention(0.25, () => runTx(before));
  const afterMedianMs = await measureUnderTurnContention(0.25, () => runTx(pg));
  expect(afterMedianMs).toBeLessThan(beforeMedianMs * 0.5);
});

test("adverse heavy query burst (>30 ms CPU) yields cooperatively so timers still fire during the burst", async () => {
  // Calibrate a heavy SQL query that consumes ~5 ms of WASM CPU each.
  const heavySql = "select sum(g::bigint) as total from generate_series(1, 50000) g";
  await pg.query(heavySql); // warm statement cache
  const sampleStart = performance.now();
  await pg.query(heavySql);
  const singleMs = Math.max(performance.now() - sampleStart, 1);
  const burstSize = Math.max(8, Math.ceil(45 / singleMs));

  let timeoutFiredAt = -1;
  let intervalTicks = 0;
  const burstStart = performance.now();
  const timer = setTimeout(() => {
    timeoutFiredAt = performance.now() - burstStart;
  }, 1);
  const interval = setInterval(() => {
    intervalTicks++;
  }, 2);

  try {
    const results = await Promise.all(Array.from({ length: burstSize }, () => pg.query<{ total: string }>(heavySql)));
    const totalMs = performance.now() - burstStart;
    expect(results).toHaveLength(burstSize);
    expect(Number(results[0]?.rows[0]?.total)).toBe(1_250_025_000);
    expect(totalMs).toBeGreaterThan(30);
    // Timer must fire during the burst (after the first heavy slice), not after the whole burst completes.
    expect(timeoutFiredAt).toBeGreaterThanOrEqual(0);
    expect(timeoutFiredAt).toBeLessThan(totalMs * 0.75);
    expect(intervalTicks).toBeGreaterThanOrEqual(2);
  } finally {
    clearTimeout(timer);
    clearInterval(interval);
  }

  // Same liveness guarantee for heavy statements inside a single transaction.
  let txTimerFiredAt = -1;
  const txStart = performance.now();
  const txTimer = setTimeout(() => {
    txTimerFiredAt = performance.now() - txStart;
  }, 1);
  try {
    await pg.transaction(async (tx) => {
      for (let i = 0; i < burstSize; i++) {
        await tx.query(heavySql);
      }
    });
    const txTotalMs = performance.now() - txStart;
    expect(txTotalMs).toBeGreaterThan(30);
    expect(txTimerFiredAt).toBeGreaterThanOrEqual(0);
    expect(txTimerFiredAt).toBeLessThan(txTotalMs * 0.75);
  } finally {
    clearTimeout(txTimer);
  }
});

test("concurrent query, exec and transaction calls preserve strict FIFO ordering and isolation", async () => {
  await pg.exec("truncate fifo_log restart identity");
  const observedOrder: string[] = [];

  const tasks: Promise<unknown>[] = [];
  for (let i = 0; i < 20; i++) {
    if (i === 5) {
      tasks.push(
        pg.transaction(async (tx) => {
          observedOrder.push("tx-5-start");
          await tx.query("insert into fifo_log (tag) values ($1)", ["tx-5-a"]);
          await tx.exec("insert into fifo_log (tag) values ('tx-5-b')");
          await tx.query("insert into fifo_log (tag) values ($1)", ["tx-5-c"]);
          observedOrder.push("tx-5-end");
        }),
      );
    } else if (i % 4 === 0) {
      tasks.push(
        pg.exec(`insert into fifo_log (tag) values ('exec-${i}')`).then(() => {
          observedOrder.push(`exec-${i}`);
        }),
      );
    } else {
      tasks.push(
        pg
          .query<{ tag: string }>("insert into fifo_log (tag) values ($1) returning tag", [`query-${i}`])
          .then((res) => {
            observedOrder.push(res.rows[0]?.tag ?? "");
          }),
      );
    }
  }

  await Promise.all(tasks);

  const expectedCallbackOrder: string[] = [];
  const expectedTags: string[] = [];
  for (let i = 0; i < 20; i++) {
    if (i === 5) {
      expectedCallbackOrder.push("tx-5-start", "tx-5-end");
      expectedTags.push("tx-5-a", "tx-5-b", "tx-5-c");
    } else if (i % 4 === 0) {
      expectedCallbackOrder.push(`exec-${i}`);
      expectedTags.push(`exec-${i}`);
    } else {
      expectedCallbackOrder.push(`query-${i}`);
      expectedTags.push(`query-${i}`);
    }
  }

  expect(observedOrder).toEqual(expectedCallbackOrder);
  const { rows } = await pg.query<{ tag: string }>("select tag from fifo_log order by seq");
  expect(rows.map((r) => r.tag)).toEqual(expectedTags);
});

test("query errors and transaction rollbacks propagate cleanly without poisoning the queue", async () => {
  await pg.exec("truncate fifo_log restart identity");
  await pg.query("insert into fifo_log (tag) values ($1)", ["seed"]);

  // 1) Syntax error in query() + queued successor
  const badQuery = pg.query("selec 1");
  const afterBadQuery = pg.query<{ n: number }>("select count(*)::int as n from fifo_log");
  await expect(badQuery).rejects.toThrow();
  expect((await afterBadQuery).rows).toEqual([{ n: 1 }]);

  // 2) Error in exec() + queued successor
  const badExec = pg.exec("insert into fifo_log (tag) values ('seed')");
  const afterBadExec = pg.query<{ n: number }>("select count(*)::int as n from fifo_log");
  await expect(badExec).rejects.toThrow();
  expect((await afterBadExec).rows).toEqual([{ n: 1 }]);

  // 3) Thrown error inside transaction() rolls back all statements and leaves queue healthy
  const thrownTx = pg.transaction(async (tx) => {
    await tx.query("insert into fifo_log (tag) values ($1)", ["rolled-back-throw-1"]);
    await tx.exec("insert into fifo_log (tag) values ('rolled-back-throw-2')");
    throw new Error("abort-tx");
  });
  const afterThrownTx = pg.query<{ tag: string }>("select tag from fifo_log order by seq");
  await expect(thrownTx).rejects.toThrow("abort-tx");
  expect((await afterThrownTx).rows).toEqual([{ tag: "seed" }]);

  // 4) Explicit tx.rollback() rolls back and leaves tx.closed true
  let txClosedAfterRollback = false;
  await pg.transaction(async (tx) => {
    await tx.query("insert into fifo_log (tag) values ($1)", ["rolled-back-explicit"]);
    await tx.rollback();
    txClosedAfterRollback = tx.closed;
  });
  expect(txClosedAfterRollback).toBe(true);
  expect((await pg.query<{ tag: string }>("select tag from fifo_log order by seq")).rows).toEqual([{ tag: "seed" }]);

  // 5) SQL error inside transaction() (unique violation) + queued write after rollback succeeds
  const constraintTx = pg.transaction(async (tx) => {
    await tx.query("insert into fifo_log (tag) values ($1)", ["partial-before-violation"]);
    await tx.query("insert into fifo_log (tag) values ($1)", ["seed"]);
  });
  const afterConstraintTx = pg.query<{ tag: string }>("insert into fifo_log (tag) values ($1) returning tag", [
    "recovered",
  ]);
  await expect(constraintTx).rejects.toThrow();
  expect((await afterConstraintTx).rows).toEqual([{ tag: "recovered" }]);
  expect((await pg.query<{ tag: string }>("select tag from fifo_log order by seq")).rows).toEqual([
    { tag: "seed" },
    { tag: "recovered" },
  ]);
});

test("slice budget resets after an idle event-loop turn so separate short bursts do not yield unnecessarily", async () => {
  const queryText = "select id, label from boot_items where org_id = $1 and id = $2";
  // Freeze performance.now so this test verifies the idle-turn op-counter reset deterministically without
  // depending on CI runner CPU speed: two bursts of 10 reads separated by an idle turn each stay under
  // MAX_OPS_BEFORE_YIELD (16) and schedule only the single unref'd turn-end reset immediate (0 mid-burst yields),
  // whereas an unseparated burst of 20 crosses 16 and triggers a mid-burst yield.
  const realNow = performance.now.bind(performance);
  let clock = realNow();
  performance.now = () => clock;
  try {
    await nextTurn();
    const burst1 = await countImmediates(async () => {
      for (let i = 1; i <= 10; i++) await pg.query(queryText, ["org-1", i]);
    });
    await nextTurn();
    const burst2 = await countImmediates(async () => {
      for (let i = 11; i <= 20; i++) await pg.query(queryText, ["org-1", i]);
    });
    await nextTurn();
    const combined = await countImmediates(async () => {
      for (let i = 1; i <= 20; i++) await pg.query(queryText, ["org-1", i]);
    });
    expect(burst1.immediates).toBe(1);
    expect(burst2.immediates).toBe(1);
    expect(combined.immediates).toBeGreaterThan(2);
  } finally {
    clock = realNow();
    performance.now = realNow;
  }
});
