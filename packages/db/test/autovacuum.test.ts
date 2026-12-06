import { afterEach, beforeEach, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { autovacuum } from "../src/autovacuum";
import type { Database } from "../src/client";

// The built-in database's autovacuum (docs/adr/doug-0144-built-in-database-analyzes-its-tables.md,
// docs/adr/doug-0145-built-in-database-vacuums-its-tables.md): what autovacuum would vacuum and analyze, as it decides
// it.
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
async function changed(statements: string, then?: string) {
  await pg.exec(statements);
  // A vacuum runs by itself, outside the statements' transaction.
  if (then) await pg.query(then);
  await pg.query("select pg_stat_force_next_flush()");
  await pg.query("select 1");
}

/** This test's own tables, in the order vacuumed and analyzed (the system's are kept as autovacuum would too). */
async function round() {
  const { vacuumed, analyzed } = await autovacuum(db);
  const ours = (name: string) => name.startsWith("public.") || name.startsWith("pg_toast.");
  await pg.query("select pg_stat_force_next_flush()");
  return { vacuumed: vacuumed.filter(ours), analyzed: analyzed.filter(ours) };
}

const analyzed = async () => (await round()).analyzed;

async function statsOf(table: string) {
  const { rows } = await pg.query<{ analyzed: number; tuples: number; columns: number }>(
    `select pg_stat_get_analyze_count(c.oid)::int as analyzed, c.reltuples::int as tuples,
      (select count(*) from pg_statistic s where s.starelid = c.oid)::int as columns
     from pg_class c where c.oid = $1::regclass`,
    [table],
  );
  return rows[0];
}

async function vacuumOf(table: string) {
  const { rows } = await pg.query<{ vacuumed: number; dead: number; toast: string | null }>(
    `select pg_stat_get_vacuum_count(c.oid)::int as vacuumed, pg_stat_get_dead_tuples(c.oid)::int as dead,
      case when c.reltoastrelid <> 0 then format('%I.%I', 'pg_toast', t.relname) end as toast
     from pg_class c left join pg_class t on t.oid = c.reltoastrelid where c.oid = $1::regclass`,
    [table],
  );
  const [row] = rows;
  if (!row) throw new Error(`no table ${table}`);
  return row;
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
    insert into off select generate_series(1, 1500);
  `);
  expect(await round()).toEqual({ vacuumed: [], analyzed: ["public.eager"] });
  expect(await statsOf("off")).toMatchObject({ analyzed: 0 });
  expect(await vacuumOf("off")).toMatchObject({ vacuumed: 0 });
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

test("names that need quoting are kept by their own name", async () => {
  await changed(`
    create schema "Odd Schema";
    create table "Odd Schema"."Mixed Case" (id int);
    insert into "Odd Schema"."Mixed Case" select generate_series(1, 100);
  `);
  expect((await autovacuum(db)).analyzed).toContain('"Odd Schema"."Mixed Case"');
  expect(await statsOf('"Odd Schema"."Mixed Case"')).toMatchObject({ analyzed: 1, tuples: 100 });
});

test("a table whose dead rows pass autovacuum's threshold is vacuumed, and its indexes lose them", async () => {
  // A queue: rows waiting are indexed apart, and a row done leaves its old entry behind in that index.
  await changed(
    `
    create table jobs (id int primary key, status text not null, due int not null);
    create index jobs_waiting on jobs (due) where status = 'waiting';
    insert into jobs select g, 'waiting', g from generate_series(1, 400) g;
  `,
    "vacuum analyze jobs",
  );
  expect(await vacuumOf("jobs")).toMatchObject({ vacuumed: 1, dead: 0 });

  /** The entries a scan of the waiting rows reads through their index, dead or not. */
  const entries = async () => {
    await pg.exec("set enable_seqscan = off; set enable_indexscan = off; set enable_indexonlyscan = off");
    const { rows } = await pg.query<{ "QUERY PLAN": string }>(
      "explain (analyze, costs off, timing off, summary off) select count(*) from jobs where status = 'waiting' and due > 0",
    );
    await pg.exec("reset enable_seqscan; reset enable_indexscan; reset enable_indexonlyscan");
    const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
    return Number(/Bitmap Index Scan on jobs_waiting \(actual rows=(\d+)/.exec(plan)?.[1]);
  };
  expect(await entries()).toBe(400);

  // 400 rows: 50 + 20% of them, 130 dead rows, is the threshold.
  await changed("update jobs set status = 'done' where id <= 130");
  expect(await round()).toEqual({ vacuumed: [], analyzed: ["public.jobs"] });
  await changed("update jobs set status = 'done' where id = 131");
  expect(await round()).toEqual({ vacuumed: ["public.jobs"], analyzed: [] });
  expect(await vacuumOf("jobs")).toMatchObject({ vacuumed: 2, dead: 0 });
  expect(await entries()).toBe(269);
  expect(await round()).toEqual({ vacuumed: [], analyzed: [] });
});

test("rows inserted past autovacuum's insert threshold vacuum a table too", async () => {
  // Never vacuumed nor analyzed: 1,000 inserts (plus 20% of no rows) is the threshold. Its analyze is left out here.
  await changed(`
    create table log (id int, v text) with (autovacuum_analyze_threshold = 1000000);
    insert into log select g, 'x' from generate_series(1, 1000) g;
  `);
  expect(await round()).toEqual({ vacuumed: [], analyzed: [] });
  await changed("insert into log values (1001, 'y')");
  expect(await round()).toEqual({ vacuumed: ["public.log"], analyzed: [] });
  expect(await vacuumOf("log")).toMatchObject({ vacuumed: 1 });
  expect(await round()).toEqual({ vacuumed: [], analyzed: [] });

  // Analyzed with it when both are due, in one statement.
  await changed(`
    create table feed (id int, v text);
    insert into feed select g, 'x' from generate_series(1, 1500) g;
  `);
  expect(await round()).toEqual({ vacuumed: ["public.feed"], analyzed: ["public.feed"] });
  expect(await vacuumOf("feed")).toMatchObject({ vacuumed: 1 });
  expect(await statsOf("feed")).toMatchObject({ analyzed: 1, tuples: 1500 });
});

test("a TOAST table is vacuumed by its own rule and name, never with its table", async () => {
  // Values too big for a row live in the table's TOAST table; replacing them leaves dead rows there.
  await changed(
    `
    create table docs (id int primary key, body text);
    alter table docs alter column body set storage external;
    insert into docs select g, repeat(md5(g::text), 100) from generate_series(1, 100) g;
  `,
    "vacuum analyze docs",
  );
  const toast = (await vacuumOf("docs")).toast ?? "";
  expect(toast).toStartWith("pg_toast.pg_toast_");
  const before = (await vacuumOf(toast)).vacuumed;

  // Each body is two chunks: 100 replaced leave 200 dead chunks, past the TOAST table's own threshold (50 + 20% of
  // 200), and 100 dead rows in the table itself, past its own (50 + 20% of 100).
  await changed("update docs set body = repeat(md5((id + 1)::text), 100)");
  const { vacuumed } = await round();
  expect(vacuumed).toEqual(["public.docs", toast]);
  expect(await vacuumOf(toast)).toMatchObject({ vacuumed: before + 1, dead: 0 });

  // The TOAST table's own settings, set through its table, come first.
  await changed(`
    alter table docs set (toast.autovacuum_enabled = false);
    update docs set body = repeat(md5((id + 2)::text), 100);
  `);
  expect((await round()).vacuumed).toEqual(["public.docs"]);
  expect((await vacuumOf(toast)).dead).toBeGreaterThan(0);
});
