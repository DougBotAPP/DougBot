import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { createTestDatabase, enginesStarted, undoneByReset } from "./pglite";

const rows = async (d: { execute: (q: ReturnType<typeof sql>) => Promise<unknown> }, q: ReturnType<typeof sql>) =>
  ((await d.execute(q)) as { rows: Record<string, unknown>[] }).rows;

/** Every row the migrations leave, and none of a test's: read the same way before and after. */
const contents = sql`select c.relname as name, (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from %I', c.relname), false, true, '')))[1]::text as n
  from pg_class c join pg_namespace s on s.oid = c.relnamespace where c.relkind = 'r' and s.nspname = 'public' order by 1`;

/** What the planner knows of a table's size: another figure, and a test's statements run by another plan. */
const counted = sql`select relname as name, reltuples as rows, relpages as pages from pg_class c
  join pg_namespace s on s.oid = c.relnamespace where c.relkind = 'r' and s.nspname = 'public' order by 1`;

describe.skipIf(Boolean(process.env.TEST_DATABASE_URL))("one engine handed from test to test", () => {
  test("the next database starts as a new one: no rows of the last, the migrations' own kept", async () => {
    const first = await createTestDatabase();
    const fresh = await rows(first.db, contents);
    const counts = await rows(first.db, counted);
    await first.db.execute(
      sql`insert into users (id, name, email) values (gen_random_uuid(), 'ana', 'ana@example.com')`,
    );
    await first.close();
    const second = await createTestDatabase();
    expect(await rows(second.db, contents)).toEqual(fresh);
    expect(await rows(second.db, counted)).toEqual(counts);
    expect(enginesStarted()).toBe(1);
    await second.close();
  });

  test("a query after close is refused, so work left behind never writes into the next test", async () => {
    const first = await createTestDatabase();
    await first.close();
    const second = await createTestDatabase();
    await expect(first.db.execute(sql`select 1`).then(() => "ran")).rejects.toThrow();
    expect(await rows(second.db, sql`select 1 as one`)).toEqual([{ one: 1 }]);
    await second.close();
  });

  test("a changed table is never handed on", async () => {
    const first = await createTestDatabase();
    await first.db.execute(sql`create table left_behind (id int)`);
    await first.close();
    const second = await createTestDatabase();
    expect(await rows(second.db, sql`select to_regclass('left_behind') as t`)).toEqual([{ t: null }]);
    await second.close();
  });

  test("only data and transactions are undone; anything that outlives them closes the engine", () => {
    for (const s of [
      "select 1",
      " insert into a values (1)",
      "begin",
      "set local role x",
      "-- why\nupdate a set b = 1",
    ])
      expect([s, undoneByReset(s)]).toEqual([s, true]);
    for (const s of [
      "set search_path = x",
      "listen c",
      "alter table a add b int",
      "select pg_advisory_lock(1)",
      "select 1; drop table a",
      "analyze a",
    ])
      expect([s, undoneByReset(s)]).toEqual([s, false]);
  });
});
