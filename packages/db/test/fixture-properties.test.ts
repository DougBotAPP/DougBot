import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { databaseFixture, openTestDatabases } from "./pglite";

// 1b08a92487. A fixture that never reaches the test must still release its database.
test("construction failures release the database before the next attempt", async () => {
  const before = openTestDatabases().count;
  for (const writes of [0, 1, 2]) {
    const failure = new Error("failed setup");
    let releases = 0;
    const { setup } = databaseFixture(async (database) => {
      const close = database.close;
      database.close = async () => {
        await close();
        releases++;
      };
      for (let i = 0; i < writes; i++) await database.db.execute(sql`select 1`);
      throw failure;
    });
    await expect(setup()).rejects.toBe(failure);
    expect(releases).toBe(1);
    expect(openTestDatabases().count).toBe(before);
  }
}, 30000);

test("each cleanup drains its own fixtures once, including when a sibling fails to close", async () => {
  const before = openTestDatabases().count;
  const closed: number[] = [];
  const { perTest } = databaseFixture(async ({ close }, id: number, fail: boolean) => ({
    async close() {
      const first = close();
      expect(close()).toBe(first);
      await first;
      closed.push(id);
      if (fail) throw new Error(String(id));
    },
  }));
  function suite() {
    let finish!: () => Promise<void>;
    const open = perTest((hook) => {
      finish = hook;
    });
    return { open, finish };
  }
  const a = suite();
  const b = suite();
  for (const failures of [0, 1, 2, 3]) {
    closed.length = 0;
    try {
      await a.open(1, Boolean(failures & 1));
      await b.open(3, false);
      await a.open(2, Boolean(failures & 2));
      if (failures) await expect(a.finish()).rejects.toBeInstanceOf(AggregateError);
      else await a.finish();
      await a.finish();
      expect(closed.sort()).toEqual([1, 2]);
    } finally {
      await Promise.all([a.finish(), b.finish()]);
    }
    expect(closed.sort()).toEqual([1, 2, 3]);
    expect(openTestDatabases().count).toBe(before);
  }
}, 30000);

// 1b08a92487. A timed-out test can leave setup pending when its hook starts.
test("cleanup owns each setup from submission and never drains a later batch", async () => {
  const before = openTestDatabases().count;
  for (const fail of [false, true])
    for (const early of [false, true]) {
      const gate = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const closed: number[] = [];
      let finish!: () => Promise<void>;
      const { perTest } = databaseFixture(async ({ close }, i: number) => {
        if (i === 1) {
          started.resolve();
          await gate.promise;
          if (fail) throw Error("not built");
        }
        return {
          async close() {
            await close();
            closed.push(i);
          },
        };
      });
      const setup = perTest((hook) => {
        finish = hook;
      });
      const first = setup(1).then(
        () => true,
        () => false,
      );
      try {
        if (!early) await started.promise;
        const draining = finish();
        await setup(2);
        gate.resolve();
        expect(await first).toBe(!fail);
        await draining;
        expect(closed).toEqual(fail ? [] : [1]);
        await finish();
        await finish();
        expect(closed).toEqual(fail ? [2] : [1, 2]);
      } finally {
        gate.resolve();
        await first;
        await finish();
      }
      expect(openTestDatabases().count).toBe(before);
    }
}, 30000);
