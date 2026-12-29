import { expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import { createTestDatabase, waitForCommitHorizon } from "@dougbot/db/testing";
import { listOperatorEvents } from "../src";

for (const commit of [true, false]) {
  test.skipIf(!process.env.TEST_DATABASE_URL)(
    `4e9410e48c: an older writer holds the feed until ${commit ? "commit" : "rollback"}`,
    async () => {
      const { db, close } = await createTestDatabase();
      const event = (n: number) => ({ type: "agent.created", data: { n } });
      const rollback = new Error("rollback fixture");
      try {
        await db.insert(schema.operatorEvents).values(event(0));
        await waitForCommitHorizon(db);
        const first = await listOperatorEvents(db, { limit: 1 });
        expect(first.events.map((e) => e.data.n)).toEqual([0]);
        if (!first.next) throw new Error("Missing initial cursor");
        const after = first.next;
        await db
          .transaction(async (tx) => {
            await tx.insert(schema.operatorEvents).values(event(1));
            await db.insert(schema.operatorEvents).values(event(2));
            expect(await db.select().from(schema.operatorEvents)).toHaveLength(2);
            expect(await listOperatorEvents(db, { after, limit: 10 })).toEqual({ events: [], next: first.next });
            if (!commit) throw rollback;
          })
          .catch((e) => {
            if (e !== rollback) throw e;
          });
        await waitForCommitHorizon(db);
        for (const limit of [1, 2, 7, 1000]) {
          let cursor = after;
          const seen = [];
          for (let i = 0; i < 3; i++) {
            const page = await listOperatorEvents(db, { after: cursor, limit });
            if (!page.events.length) {
              expect(page.next).toBe(cursor);
              break;
            }
            expect(page.events.length).toBeLessThanOrEqual(limit);
            expect(page.next).not.toBe(cursor);
            seen.push(...page.events.map((e) => e.data.n));
            if (!page.next) throw new Error("Missing next cursor");
            cursor = page.next;
          }
          expect(seen).toEqual(commit ? [1, 2] : [2]);
        }
      } finally {
        await close();
      }
    },
  );
}

test("7cf2f3ff2e: cursors beyond the restored transaction range are rejected with every page size", async () => {
  const { db, close } = await createTestDatabase();
  try {
    for (const limit of [1, 2, 100, 1000]) {
      for (const xactId of ["1000000000000", "9007199254740993", "18446744073709551614"]) {
        const after = Buffer.from(JSON.stringify([xactId, crypto.randomUUID()])).toString("base64url");
        await expect(listOperatorEvents(db, { after, limit })).rejects.toMatchObject({ code: "stale_cursor" });
      }
    }
  } finally {
    await close();
  }
});
