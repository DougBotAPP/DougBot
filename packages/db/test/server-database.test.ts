import { expect, test } from "bun:test";
import { rowsOf, sql } from "../src";
import { createTestDatabase } from "./pglite";

/**
 * What `TEST_DATABASE_URL` promises: the suite runs on that server, with the app's schema and a pool of connections of
 * its own. Without it these are skipped, as every test that needs two connections; `scripts/check-ci-tests.test.ts`
 * keeps each of them in CI's PostgreSQL job.
 */
const server = process.env.TEST_DATABASE_URL;

test.skipIf(!server)("a test database is a migrated copy on the server, with several connections", async () => {
  const { db, close, pglite } = await createTestDatabase();
  try {
    expect(pglite).toBeUndefined();
    const [row] = rowsOf<{ name: string; version: number; members: string | null; seq: number; applied: number }>(
      await db.execute(sql`select current_database() as name, current_setting('server_version_num')::int as version,
        to_regclass('public.organization_members')::text as members,
        (select count(*)::int from information_schema.columns
          where table_name = 'audit_log' and column_name = 'seq') as seq,
        (select count(*)::int from drizzle.__drizzle_migrations) as applied`),
    );
    expect(row?.name).toStartWith("agenteschat_test_");
    // The major version docker-compose.yml runs.
    expect(Math.floor((row?.version ?? 0) / 10_000)).toBe(18);
    expect(row?.members).toBe("organization_members");
    // A column made outside the numbered migrations (`EXTRA_COLUMNS`).
    expect(row?.seq).toBe(1);
    expect(row?.applied).toBeGreaterThan(0);
    const pids = await db.transaction(async (a) => {
      const pid = async (tx: Pick<typeof db, "execute">) =>
        rowsOf<{ pid: number }>(await tx.execute(sql`select pg_backend_pid() as pid`))[0]?.pid;
      return [await pid(a), await pid(db)];
    });
    expect(new Set(pids).size).toBe(2);
  } finally {
    await close();
  }
});

test.skipIf(!server)("each test database is its own, and closing it twice is closing it once", async () => {
  const [a, b] = await Promise.all([createTestDatabase(), createTestDatabase()]);
  try {
    const [own] = rowsOf<{ name: string }>(await a.db.execute(sql`select current_database() as name`));
    await a.db.execute(sql`create table only_here (id int)`);
    const [there] = rowsOf<{ t: string | null }>(await b.db.execute(sql`select to_regclass('only_here')::text as t`));
    expect(there?.t).toBeNull();
    await a.close();
    await a.close();
    // Gone from the server.
    const left = rowsOf(await b.db.execute(sql`select 1 from pg_database where datname = ${own?.name}`));
    expect(left).toEqual([]);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});
