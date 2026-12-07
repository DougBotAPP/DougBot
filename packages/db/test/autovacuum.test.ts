import { afterEach, beforeEach, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { autovacuum } from "../src/autovacuum";
import type { Database } from "../src/client";
import { schema, sql } from "../src/index";
import { createTestDatabase } from "./pglite";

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

  // When both are due: vacuumed, then analyzed in a statement of its own, so the event loop takes a turn between them.
  await changed(`
    create table feed (id int, v text);
    insert into feed select g, 'x' from generate_series(1, 1500) g;
  `);
  const statements: string[] = [];
  const query = pg.query.bind(pg);
  pg.query = ((text: string, ...rest: unknown[]) => {
    statements.push(text);
    return query(text, ...(rest as []));
  }) as typeof pg.query;
  expect(await round()).toEqual({ vacuumed: ["public.feed"], analyzed: ["public.feed"] });
  pg.query = query;
  expect(statements.filter((text) => text.endsWith(" public.feed"))).toEqual([
    "vacuum (process_toast false, skip_database_stats) public.feed",
    "analyze public.feed",
  ]);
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

/** Each column's statistics target, by relation (`null`: the server's default). */
async function targetsOf(...relations: string[]) {
  const { rows } = await pg.query<{ relation: string; column: string; target: number | null }>(
    `select c.relname as relation, a.attname as column, a.attstattarget as target
     from pg_attribute a join pg_class c on c.oid = a.attrelid
     where c.relname = any($1) and a.attnum > 0 and not a.attisdropped order by c.relname, a.attnum`,
    [relations],
  );
  const targets: Record<string, Record<string, number | null>> = {};
  for (const { relation, column, target } of rows) targets[relation] = { ...targets[relation], [column]: target };
  return targets;
}

test("a table's statistics target reaches its partitions, made before or after, and its indexes' expressions", async () => {
  await changed(`
    create table parts (id int, k int, body text) partition by range (k);
    create table parts_a partition of parts for values from (0) to (100);
    create table nested (id int, k int, body text) partition by range (k);
    alter table parts attach partition nested for values from (100) to (200);
    create table nested_a partition of nested for values from (100) to (150);
    create index parts_lower on parts (lower(body), id);
    create table other (id int, body text);
    create index other_lower on other (lower(body));
  `);
  const targets = { "public.parts": 10 };
  expect((await autovacuum(db, targets)).retargeted).toEqual([
    "public.parts",
    "public.parts_a",
    "public.nested",
    "public.nested_a",
    "public.parts_lower",
    "public.parts_a_lower_id_idx",
    "public.nested_lower_id_idx",
    "public.nested_a_lower_id_idx",
  ]);
  const ten = { id: 10, k: 10, body: 10 };
  expect(await targetsOf("parts", "parts_a", "nested", "nested_a", "other")).toEqual({
    parts: ten,
    parts_a: ten,
    nested: ten,
    nested_a: ten,
    other: { id: null, body: null },
  });
  // ANALYZE samples an index's expressions as columns; its plain columns are its table's.
  expect(await targetsOf("parts_lower", "nested_a_lower_id_idx", "other_lower")).toEqual({
    parts_lower: { lower: 10, id: null },
    nested_a_lower_id_idx: { lower: 10, id: null },
    other_lower: { lower: null },
  });

  // Nothing left to change: no statement runs (one would close the built-in database's kept statements).
  expect((await autovacuum(db, targets)).retargeted).toEqual([]);

  // A partition made later gets it at the next round.
  await changed("create table parts_b partition of parts for values from (200) to (300)");
  expect((await autovacuum(db, targets)).retargeted).toEqual(["public.parts_b", "public.parts_b_lower_id_idx"]);
  expect(await targetsOf("parts_b", "parts_b_lower_id_idx")).toEqual({
    parts_b: ten,
    parts_b_lower_id_idx: { lower: 10, id: null },
  });
  expect((await autovacuum(db, { "public.missing": 10 })).retargeted).toEqual([]);
});

test("a table analyzed in the round that gives it its target is analyzed with it", async () => {
  await changed(`
    create table wide (id int, v text);
    insert into wide select g, md5(g::text) from generate_series(1, 4000) g;
  `);
  const { retargeted, analyzed } = await autovacuum(db, { "public.wide": 10 });
  expect(retargeted).toEqual(["public.wide"]);
  expect(analyzed).toContain("public.wide");
  // 11 histogram bounds per column, from a target of 10 (Postgres's default keeps 101).
  const { rows } = await pg.query<{ column: string; bounds: number }>(
    "select attname as column, array_length(histogram_bounds, 1) as bounds from pg_stats where tablename = 'wide' order by 1",
  );
  expect(rows).toEqual([
    { column: "id", bounds: 11 },
    { column: "v", bounds: 11 },
  ]);
});

// The built-in database (PGlite) only: a Postgres server's own autovacuum analyzes it, at the server's targets.
test.skipIf(Boolean(process.env.TEST_DATABASE_URL))(
  "a conversation's messages are analyzed on 3,000 of their rows, never all of them (the loop it held)",
  async () => {
    const real = await createTestDatabase();
    try {
      const { pglite } = real;
      if (!pglite) throw new Error("the built-in database's engine");
      const [org] = await real.db.insert(schema.organizations).values({ name: "Acme" }).returning();
      if (!org) throw new Error("no org");
      const [channel] = await real.db.insert(schema.channels).values({ orgId: org.id, name: "general" }).returning();
      if (!channel) throw new Error("no channel");
      await real.db.execute(sql`insert into messages (id, org_id, channel_id, author_type, body)
        select gen_random_uuid(), ${org.id}, ${channel.id}, 'person', 'hello ' || g from generate_series(1, 4000) g`);
      await pglite.query("select pg_stat_force_next_flush()");
      await pglite.query("select 1");
      const { rows } = await pglite.query<{ partition: string }>(
        "select tableoid::regclass::text as partition from messages limit 1",
      );
      const partition = rows[0]?.partition ?? "";

      expect((await autovacuum(real.db)).analyzed).toContain(`public.${partition}`);
      // What Postgres reads to analyze it: 3,000 rows of its 4,000; at its default target, every row up to 30,000.
      const said: string[] = [];
      await pglite.query(`analyze (verbose) ${partition}`, [], {
        onNotice: (notice) => said.push(notice.message ?? ""),
      });
      expect(said.join("\n")).toMatch(/containing 4000 live rows and 0 dead rows; 3000 rows in sample/);
      // Every column of the table and of each of its partitions.
      const { rows: others } = await pglite.query<{ relation: string; column: string }>(
        `select a.attrelid::regclass::text as relation, a.attname as column from pg_partition_tree('messages') t
         join pg_attribute a on a.attrelid = t.relid where a.attnum > 0 and not a.attisdropped
         and a.attstattarget is distinct from 10`,
      );
      expect(others).toEqual([]);
    } finally {
      await real.close();
    }
  },
);
