import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import { applyExtraSchema, type Database, EXTRA_COLUMNS, rowsOf } from "../src/client";
import { createTestDatabase, statementsDuring } from "./pglite";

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

test("upgrade catalog pre-check skips existing IF NOT EXISTS DDL while still running new objects, multi-column adds, drops, and non-DDL", async () => {
  await db.execute(sql`create type test_precheck_enum as enum ('alpha')`);
  await db.execute(sql`create table test_precheck_tbl (id int primary key, existing_col text)`);
  await db.execute(sql`create index test_precheck_idx on test_precheck_tbl (existing_col)`);

  const baseStatements = [
    `CREATE TABLE IF NOT EXISTS "test_precheck_tbl" ("id" int PRIMARY KEY)`,
    `ALTER TABLE "test_precheck_tbl" ADD COLUMN IF NOT EXISTS "existing_col" text`,
    `CREATE INDEX IF NOT EXISTS "test_precheck_idx" ON "test_precheck_tbl" ("existing_col")`,
    `ALTER TYPE "test_precheck_enum" ADD VALUE IF NOT EXISTS 'alpha'`,
  ];

  // Everything in baseStatements already exists: none of the 4 DDL statements executes.
  const skippedRun = await statementsDuring(() => applyExtraSchema(db, "precheck-1", { statements: baseStatements }));
  expect(skippedRun.filter((s) => s.startsWith("set local lock_timeout"))).toHaveLength(0);

  // Adding new table, new column, partial multi-column ADD COLUMN (1 existing + 1 new), new index, new enum value,
  // and a DROP INDEX followed by recreating the same index all execute cleanly.
  const upgradeStatements = [
    ...baseStatements,
    `CREATE TABLE IF NOT EXISTS "test_precheck_tbl_2" ("id" int PRIMARY KEY)`,
    `ALTER TABLE "test_precheck_tbl" ADD COLUMN IF NOT EXISTS "existing_col" text, ADD COLUMN IF NOT EXISTS "added_col" text`,
    `CREATE INDEX IF NOT EXISTS "test_precheck_added_idx" ON "test_precheck_tbl" ("added_col")`,
    `ALTER TYPE "test_precheck_enum" ADD VALUE IF NOT EXISTS 'beta'`,
    `DROP INDEX IF EXISTS "test_precheck_idx"`,
    `CREATE INDEX IF NOT EXISTS "test_precheck_idx" ON "test_precheck_tbl" ("existing_col")`,
  ];
  const upgradeRun = await statementsDuring(() =>
    applyExtraSchema(db, "precheck-2", { statements: upgradeStatements }),
  );
  // Exactly the 6 new/affected statements execute (the 4 already-present ones are skipped).
  expect(upgradeRun.filter((s) => s.startsWith("set local lock_timeout"))).toHaveLength(6);

  // Verify every new object landed in pg_catalog.
  const cols = rowsOf<{ col: string }>(
    await db.execute(sql`
      SELECT attname AS col FROM pg_attribute
      WHERE attrelid = 'test_precheck_tbl'::regclass AND attnum > 0 AND NOT attisdropped
      ORDER BY attname
    `),
  ).map((r) => r.col);
  expect(cols).toEqual(["added_col", "existing_col", "id"]);
  const idxs = rowsOf<{ indexname: string }>(
    await db.execute(sql`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'test_precheck_tbl'
      ORDER BY indexname
    `),
  ).map((r) => r.indexname);
  expect(idxs).toContain("test_precheck_idx");
  expect(idxs).toContain("test_precheck_added_idx");
  const enumVals = rowsOf<{ enumlabel: string }>(
    await db.execute(sql`
      SELECT enumlabel FROM pg_enum WHERE enumtypid = 'test_precheck_enum'::regtype ORDER BY enumsortorder
    `),
  ).map((r) => r.enumlabel);
  expect(enumVals).toEqual(["alpha", "beta"]);

  // Full EXTRA_COLUMNS upgrade skips >90% of statements via catalog pre-check.
  const fullUpgrade = await statementsDuring(() => applyExtraSchema(db, "precheck-full-upgrade"));
  const executedCount = fullUpgrade.filter((s) => s.startsWith("set local lock_timeout")).length;
  expect(executedCount).toBeLessThan(Math.floor(EXTRA_COLUMNS.length * 0.1));
});

test("batched mode splits transactions at ALTER TYPE ADD VALUE boundaries so new enum values can be used immediately", async () => {
  await db.execute(sql`create type test_batch_enum as enum ('one')`);
  await db.execute(sql`create table test_batch_tbl (id int primary key, kind test_batch_enum not null)`);

  await applyExtraSchema(db, "batch-enum", {
    fresh: true,
    batch: true,
    statements: [
      `ALTER TYPE "test_batch_enum" ADD VALUE IF NOT EXISTS 'two'`,
      `ALTER TABLE "test_batch_tbl" ADD CONSTRAINT "test_batch_kind_chk" CHECK ("kind" IN ('one', 'two'))`,
      `INSERT INTO "test_batch_tbl" ("id", "kind") VALUES (1, 'two')`,
    ],
  });

  const rows = rowsOf<{ id: number; kind: string }>(await db.execute(sql`select id, kind::text from test_batch_tbl`));
  expect(rows).toEqual([{ id: 1, kind: "two" }]);
});

test("new FK, partial, GIN and search indexes are installed and valid", async () => {
  const wanted = [
    "channels_dm_desktop_legacy_idx",
    "search_documents_org_source_created_idx",
    "outbox_org_id_idx",
    "whatsapp_messages_org_id_idx",
    "machine_rpc_org_id_idx",
    "machine_mcp_calls_org_id_idx",
    "run_tool_tokens_org_id_idx",
    "telegram_updates_org_id_idx",
    "machine_tasks_run_id_idx",
    "db_queries_connection_id_idx",
    "mail_sends_account_id_idx",
    "kanban_card_activity_board_id_idx",
    "issues_column_id_idx",
    "issues_thread_channel_id_idx",
    "drive_folders_parent_id_idx",
    "routine_runs_open_status_idx",
    "routine_runs_open_routine_created_idx",
    "routine_runs_queued_gathered_idx",
    "routine_runs_org_failed_finished_idx",
    "messages_org_channel_team_proposal_pending_idx",
    "messages_org_canceled_follow_up_idx",
    "messages_org_channel_generations_idx",
    "issues_org_repeat_from_idx",
    "issues_org_channel_idx",
    "context_items_channel_ids_gin_idx",
    "search_documents_channel_ids_gin_idx",
    "ai_limit_alerts_open_org_account_idx",
    "media_generations_org_user_created_idx",
  ];
  const found = rowsOf<{ relname: string }>(
    await db.execute(sql`
      SELECT c.relname
      FROM pg_class c
      JOIN pg_index i ON i.indexrelid = c.oid
      WHERE c.relnamespace = 'public'::regnamespace
        AND c.relkind IN ('i', 'I')
        AND i.indisvalid
        AND c.relname = ANY(${`{${wanted.join(",")}}`}::text[])
      ORDER BY c.relname
    `),
  ).map((r) => r.relname);
  expect(found).toEqual([...wanted].sort());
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
