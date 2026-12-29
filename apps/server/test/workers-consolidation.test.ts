import { afterEach, describe, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import { enqueueDailyConsolidations } from "../src/workers";

let closeDb: (() => Promise<void>) | undefined;

afterEach(async () => {
  const close = closeDb;
  closeDb = undefined;
  await close?.();
});

describe("daily consolidation batch worker", () => {
  test("queues one context.consolidate job per org in 2 SQL statements and deduplicates repeats", async () => {
    const handle = await createTestDatabase();
    closeDb = handle.close;
    const { db } = handle;

    const orgs = await db
      .insert(schema.organizations)
      .values(Array.from({ length: 25 }, (_, i) => ({ name: `Org Cons ${i}` })))
      .returning({ id: schema.organizations.id });

    const now = new Date("2026-12-26T04:00:00Z");
    const first = await countQueries(() => enqueueDailyConsolidations(db, now));
    expect(first.result).toBe(orgs.length);
    expect(first.queries).toBe(2);

    const jobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, "context.consolidate"));
    expect(jobs).toHaveLength(orgs.length);
    expect(jobs.every((j) => j.dedupeKey === `context.consolidate:${j.orgId}:2026-12-26`)).toBe(true);

    // Repeat on the same day writes 0 new rows in 2 SQL
    const second = await countQueries(() => enqueueDailyConsolidations(db, now));
    expect(second.result).toBe(0);
    expect(second.queries).toBe(2);
  });
});
