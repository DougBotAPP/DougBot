import { afterEach, expect, test } from "bun:test";
import { eq, schema, sql } from "@dougbot/db";
import { restoreAccount, restoreWorkspace, scheduleAccountDeletion, scheduleDeletion } from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(() => f?.close());

const { users, organizations } = schema;
const deadline = async () => {
  const [row] = await f.db
    .select({ value: sql<string | null>`${organizations.deletionDueAt}::text` })
    .from(organizations)
    .where(eq(organizations.id, f.org.id));
  if (!row) throw new Error("Missing workspace");
  return row.value;
};

// Keep every date inside the same millisecond, including a different workspace deletion at its very start.
for (const micros of [0, 1, 499, 999]) {
  test(`f1870deef5 f5083898ea: restore only workspaces sharing the exact account deadline (+${micros}µs)`, async () => {
    f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    const owner = f.owner.id;
    for (const delta of new Set([micros, 0, (micros + 1) % 1000])) {
      await scheduleAccountDeletion(deps, owner);
      await f.db
        .update(users)
        .set({
          deletionDueAt: sql`date_trunc('milliseconds', ${users.deletionDueAt}) + ${micros} * interval '1 microsecond'`,
        })
        .where(eq(users.id, owner));
      await f.db
        .update(organizations)
        .set({
          deletionDueAt: sql`(select date_trunc('milliseconds', ${users.deletionDueAt}) from ${users} where ${users.id}=${owner})
          + ${delta} * interval '1 microsecond'`,
        })
        .where(eq(organizations.id, f.org.id));
      const prior = await deadline();
      expect(prior).not.toBeNull();
      await restoreAccount(deps, owner);
      expect(await deadline(), `workspace +${delta}µs`).toBe(delta === micros ? null : prior);
      if (delta !== micros) await restoreWorkspace(deps, owner, f.org.id);
    }
  });
}

test("2ab071ea5b: a workspace deleted anew between the account and workspace restores stays closed", async () => {
  f = await setup();
  const deps = { db: f.db, pubsub: f.pubsub };
  const owner = f.owner.id;
  await scheduleAccountDeletion(deps, owner);
  // Start on a whole millisecond so a lossy comparison cannot hide the second race.
  for (const t of [users, organizations]) {
    await f.db
      .update(t)
      .set({ deletionDueAt: sql`date_trunc('milliseconds', ${t.deletionDueAt})` })
      .where(eq(t.id, t === users ? owner : f.org.id));
  }
  let next: string | null = null;
  await restoreAccount(
    {
      ...deps,
      pubsub: {
        subscribe: f.pubsub.subscribe.bind(f.pubsub),
        async publish(topic, event) {
          await f.pubsub.publish(topic, event);
          if (next || event.type !== "org.broadcast") return;
          await restoreWorkspace(deps, owner, f.org.id);
          await scheduleDeletion(deps, owner, f.org.id, "owner");
          next = await deadline();
        },
      },
    },
    owner,
  );
  expect(next).not.toBeNull();
  expect(await deadline()).toBe(next);
});
