import { afterEach, beforeEach, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { analyzeChangedTables } from "../src/autoanalyze";
import type { Database } from "../src/client";

// The built-in database's autoanalyze (docs/adr/doug-0142-built-in-database-analyzes-its-tables.md): what autovacuum
// would analyze, as it decides it.
let pg: PGlite;
let db: Database;

beforeEach(() => {
  pg = new PGlite();
  db = drizzle(pg) as unknown as Database;
});

afterEach(async () => {
  await pg.close();
});

/** Postgres counts a table's changes about a second after they are made: here at once. */
async function changed(statements: string) {
  await pg.exec(statements);
  await pg.query("select pg_stat_force_next_flush()");
  await pg.query("select 1");
}

/** This test's own tables, in the order analyzed (the system's are analyzed as autovacuum would too). */
async function analyzed() {
  return (await analyzeChangedTables(db)).filter((name) => name.startsWith("public."));
}

async function statsOf(table: string) {
  const { rows } = await pg.query<{ analyzed: number; tuples: number; columns: number }>(
    `select pg_stat_get_analyze_count(c.oid)::int as analyzed, c.reltuples::int as tuples,
      (select count(*) from pg_statistic s where s.starelid = c.oid)::int as columns
     from pg_class c where c.oid = $1::regclass`,
    [table],
  );
  return rows[0];
}

test("a table changed past autovacuum's threshold is analyzed, one at it is not, and nothing twice", async () => {
  // Never analyzed: 50 changes is the threshold (50 + 10% of no rows); past it, analyzed.
  await changed(`
    create table big (id serial primary key, v text);
    create table small (id serial primary key, v text);
    insert into big (v) select 'x' || g from generate_series(1, 2000) g;
    insert into small (v) select 'y' || g from generate_series(1, 50) g;
  `);
  expect(await analyzed()).toEqual(["public.big"]);
  expect(await statsOf("big")).toEqual({ analyzed: 1, tuples: 2000, columns: 2 });
  expect(await statsOf("small")).toEqual({ analyzed: 0, tuples: -1, columns: 0 });
  expect(await analyzed()).toEqual([]);

  // Analyzed with 2,000 rows: 50 + 200 changes is its threshold now. Deletes and updates count as inserts do.
  await changed("update big set v = v || '!' where id <= 200; delete from big where id > 1950;");
  expect(await analyzed()).toEqual([]);
  await changed("update big set v = 'z' where id = 1; insert into small (v) values ('one more');");
  expect(await analyzed()).toEqual(["public.big", "public.small"]);
  expect(await statsOf("big")).toMatchObject({ analyzed: 2, tuples: 1950 });
  expect(await statsOf("small")).toMatchObject({ analyzed: 1, tuples: 51 });
});

test("a table's own autovacuum settings come first", async () => {
  await changed(`
    create table eager (id int) with (autovacuum_analyze_threshold = 5, autovacuum_analyze_scale_factor = 0);
    create table off (id int) with (autovacuum_enabled = false);
    insert into eager select generate_series(1, 6);
    insert into off select generate_series(1, 500);
  `);
  expect(await analyzed()).toEqual(["public.eager"]);
  expect(await statsOf("off")).toMatchObject({ analyzed: 0 });
});

test("partitions are analyzed, never the partitioned table itself; temporary tables neither", async () => {
  await changed(`
    create table parts (id int, k int) partition by range (k);
    create table parts_a partition of parts for values from (0) to (100);
    create table parts_b partition of parts for values from (100) to (200);
    insert into parts select g, g % 200 from generate_series(1, 400) g;
    create temporary table scratch (id int);
    insert into scratch select generate_series(1, 400);
  `);
  expect(await analyzed()).toEqual(["public.parts_a", "public.parts_b"]);
  expect(await statsOf("parts")).toMatchObject({ analyzed: 0 });
  expect(await statsOf("scratch")).toMatchObject({ analyzed: 0 });
});

test("names that need quoting are analyzed by their own name", async () => {
  await changed(`
    create schema "Odd Schema";
    create table "Odd Schema"."Mixed Case" (id int);
    insert into "Odd Schema"."Mixed Case" select generate_series(1, 100);
  `);
  expect(await analyzeChangedTables(db)).toContain('"Odd Schema"."Mixed Case"');
  expect(await statsOf('"Odd Schema"."Mixed Case"')).toMatchObject({ analyzed: 1, tuples: 100 });
});
