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
  const [hash] = await recorded();
  expect(hash).toMatch(/^[0-9a-f]{64}$/);
  await applyExtraSchema(db, "another journal");
  expect((await recorded())[0]).not.toBe(hash);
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
