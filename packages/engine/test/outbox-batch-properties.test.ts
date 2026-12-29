import { expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import { enqueueMany } from "../src/outbox";

test("jobs keep their own schedules and keys across chunk boundaries and roll back together", async () => {
  const { db, close } = await createTestDatabase();
  try {
    for (const n of [0, 1, 999, 1000, 1001, 2001]) {
      const kind = `batch.${n}`;
      const jobs = Array.from({ length: n }, (_, i) => ({
        orgId: null,
        kind,
        payload: { i },
        dedupeKey: i % 3 === 0 ? `${kind}:${i % 999}` : undefined,
        runAt: new Date(1900000000000 + i),
        maxAttempts: i % 2 ? 3 : undefined,
      }));
      const read = () => db.select().from(schema.outbox).where(eq(schema.outbox.kind, kind));
      await expect(
        db.transaction(async (tx) => {
          await enqueueMany(tx, jobs);
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(await read()).toHaveLength(0);
      const { queries } = await countQueries(() => enqueueMany(db, jobs));
      expect(queries).toBe(Math.ceil(n / 1000));
      const saved = await read();
      const seen = new Set<string>();
      const expected = jobs
        .filter((j) => {
          if (!j.dedupeKey) return true;
          if (seen.has(j.dedupeKey)) return false;
          seen.add(j.dedupeKey);
          return true;
        })
        .map((j) => [j.payload.i, j.dedupeKey ?? null, j.runAt.getTime(), j.maxAttempts ?? 8]);
      expect(
        saved
          .sort((a, b) => Number(a.payload.i) - Number(b.payload.i))
          .map((j) => [j.payload.i, j.dedupeKey, j.nextAttemptAt.getTime(), j.maxAttempts]),
      ).toEqual(expected);
    }
  } finally {
    await close();
  }
});
