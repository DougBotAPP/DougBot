import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import { applyExtraSchema, type Database, EXTRA_COLUMNS, rowsOf } from "../src/client";
import { createTestDatabase } from "./pglite";

let db: Database;
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db, close } = await createTestDatabase());
});
afterEach(() => close());

const recorded = async () =>
  rowsOf<{ hash: string }>(await db.execute(sql`select hash from drizzle.__extra_schema`)).map((r) => r.hash);
/** A statement that counts how often it ran, as a schema change (`do`) or a repair of rows (`update`). */
const counts = async () =>
  rowsOf<{ ddl: number; repairs: number }>(await db.execute(sql`select ddl, repairs from ran`))[0];
const STATEMENTS = ["DO $$ BEGIN UPDATE ran SET ddl = ddl + 1; END $$", "UPDATE ran SET repairs = repairs + 1"];

test("the schema's statements run once for each version of them, the repairs of rows at every boot", async () => {
  await db.execute(sql`create table ran as select 0 as ddl, 0 as repairs`);
  const boot = (journal: string, statements = STATEMENTS) => applyExtraSchema(db, journal, { statements });
  await boot("a");
  expect(await counts()).toEqual({ ddl: 1, repairs: 1 });
  await boot("a");
  expect(await counts()).toEqual({ ddl: 1, repairs: 2 });
  // A new migration under them, or a statement more, runs them all again; so does the version before, coming back.
  await boot("b");
  await boot("b", [...STATEMENTS, "ALTER TABLE ran ADD COLUMN IF NOT EXISTS more int"]);
  await boot("b");
  expect(await counts()).toEqual({ ddl: 4, repairs: 5 });
  expect(await recorded()).toHaveLength(1);
});

test("a statement that fails leaves nothing recorded, so the next boot runs them all", async () => {
  await db.execute(sql`create table ran as select 0 as ddl, 0 as repairs`);
  await applyExtraSchema(db, "", { statements: STATEMENTS });
  await expect(
    applyExtraSchema(db, "", { statements: [...STATEMENTS, "ALTER TABLE missing ADD x int"] }),
  ).rejects.toThrow();
  expect(await recorded()).toEqual([]);
  await applyExtraSchema(db, "", { statements: STATEMENTS });
  expect(await counts()).toEqual({ ddl: 3, repairs: 3 });
});

test("a migrated database has them recorded, and every one can run twice", async () => {
  const index = async (name = "usage_records_plan_day_idx") =>
    rowsOf<{ id: number; definition: string }>(
      await db.execute(sql`select indexrelid::int as id, pg_get_indexdef(indexrelid) as definition
      from pg_index where indexrelid = to_regclass(${name}) and indisvalid`),
    );
  const first = await index();
  const wake = await index("autonomy_signals_wake_trigger_idx");
  expect(wake[0]?.definition).toContain("(org_id, agent_id, message_id) WHERE (kind = 'wake'");
  expect(first[0]?.definition).toContain("(org_id, COALESCE(brain_account_id, machine_id)");
  expect(first[0]?.definition).toContain("AT TIME ZONE 'UTC'");
  expect(first[0]?.definition).toContain("::date)) WHERE (machine_id IS NOT NULL)");
  const [hash] = await recorded();
  expect(hash).toMatch(/^[0-9a-f]{64}$/);
  await db.execute(
    sql`create index usage_records_plan_idx on usage_records(org_id, brain_account_id, created_at) where machine_id is not null`,
  );
  await applyExtraSchema(db, "another journal");
  const [old] = rowsOf(
    await db.execute(sql`select 1 from pg_index where indexrelid = to_regclass('usage_records_plan_idx')`),
  );
  expect(old).toBeUndefined();
  expect((await recorded())[0]).not.toBe(hash);
  expect(await index()).toEqual(first);
  expect(await index("autonomy_signals_wake_trigger_idx")).toEqual(wake);
  await db.execute(sql`create index usage_records_plan_idx on usage_records(created_at)`);
  await applyExtraSchema(db, "unrelated index");
  expect(
    rowsOf(await db.execute(sql`select 1 from pg_index where indexrelid = to_regclass('usage_records_plan_idx')`)),
  ).toHaveLength(1);
  // Never CONCURRENTLY: each runs in a transaction.
  expect(EXTRA_COLUMNS.filter((s) => /\bconcurrently\b/i.test(s))).toEqual([]);
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "a table in use: the statement gives way and takes its turn after",
  async () => {
    await db.execute(sql`create table busy (id int)`);
    const [at] = rowsOf<{ name: string }>(await db.execute(sql`select current_database() as name`));
    const url = new URL(process.env.TEST_DATABASE_URL as string);
    url.pathname = `/${at?.name}`;
    const other = postgres(url.toString(), { max: 2, onnotice: () => {} });
    const warned = spyOn(console, "warn").mockImplementation(() => {});
    try {
      // As pg_dump holds it: a reader's lock, until its transaction ends.
      let release = () => {};
      let locked = () => {};
      const isLocked = new Promise<void>((r) => (locked = r));
      const dump = other.begin(async (tx) => {
        await tx`lock table busy in access share mode`;
        locked();
        await new Promise<void>((r) => (release = r));
      });
      await isLocked;
      const boot = applyExtraSchema(db, "", {
        statements: ["ALTER TABLE busy ADD COLUMN IF NOT EXISTS more int"],
        lockTimeoutMs: 100,
      });
      await Bun.sleep(700);
      expect(warned).toHaveBeenCalled();
      release();
      await dump;
      await boot;
      expect((await other`select more from busy`).length).toBe(0);
      // The timeout ended with its transaction.
      const [left] = rowsOf<{ t: string }>(await db.execute(sql`select current_setting('lock_timeout') as t`));
      expect(left?.t).toBe("0");
    } finally {
      warned.mockRestore();
      await other.end({ timeout: 5 });
    }
  },
);

test("upgrading card positions preserves every old integer and the order index through repeated boots", async () => {
  await db.execute(sql`alter table portal_cards alter column "order" type integer using "order"::integer`);
  await db.execute(sql`with workspace as (insert into organizations(id,name) values (gen_random_uuid(),'Test') returning id)
 insert into portal_cards(id, org_id,client,"order") select gen_random_uuid(),id,'acme',n from workspace,
 unnest(array[-2147483648, -1, 0, 1, 2147483647]::int[]) n`);
  const positions = async () =>
    rowsOf<{ n: number }>(await db.execute(sql`select "order" as n from portal_cards order by "order"`)).map(
      (r) => r.n,
    );
  const before = await positions();
  await applyExtraSchema(db, "old cards");
  expect(await positions()).toEqual(before);
  await db.execute(sql`update portal_cards set "order"=0.5 where "order"=0`);
  await applyExtraSchema(db, "later boot");
  expect(await positions()).toEqual([-2147483648, -1, 0.5, 1, 2147483647]);
  expect(
    rowsOf(
      await db.execute(sql`select 1 from pg_index where indexrelid='portal_cards_org_client'::regclass and indisvalid`),
    ),
  ).toHaveLength(1);
});
