import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import {
  appliedMigrations,
  applyExtraSchema,
  assertMigrationsMatch,
  createDatabase,
  type Database,
  eq,
  knownMigrations,
  loadMigrations,
  MigrationMismatchError,
  migrateInSteps,
  migrationsFolder,
  pgErrorCode,
  pgliteUrl,
  rowsOf,
  schema,
  sql,
} from "../src";
import { createTestDatabase, statementsDuring } from "./pglite";

setDefaultTimeout(60_000);

interface RecordedSql {
  queries: string[];
  transactions: number;
}

/** Counts every query and transaction sent to the underlying PGlite client of a Drizzle handle. */
function observePglite(db: unknown): { recorded: RecordedSql; reset: () => void; restore: () => void } {
  const recorded: RecordedSql = { queries: [], transactions: 0 };
  const pg = (db as { session: { client: Record<string, unknown> } }).session.client as {
    query: (...args: unknown[]) => Promise<unknown>;
    exec: (...args: unknown[]) => Promise<unknown>;
    transaction: (cb: (tx: Record<string, unknown>) => Promise<unknown>) => Promise<unknown>;
  };
  const origQuery = pg.query;
  const origExec = pg.exec;
  const origTx = pg.transaction;

  pg.query = function (q: unknown, ...rest: unknown[]) {
    recorded.queries.push(String(q));
    return origQuery.call(this, q, ...rest);
  };
  pg.exec = function (q: unknown, ...rest: unknown[]) {
    recorded.queries.push(String(q));
    return origExec.call(this, q, ...rest);
  };
  pg.transaction = function (cb: (tx: Record<string, unknown>) => Promise<unknown>) {
    recorded.transactions++;
    return origTx.call(this, (tx: Record<string, unknown>) => {
      const txQuery = (tx.query as (...a: unknown[]) => Promise<unknown>).bind(tx);
      const txExec = (tx.exec as (...a: unknown[]) => Promise<unknown>).bind(tx);
      const wrapped = Object.create(tx, {
        query: {
          value: (q: unknown, ...rest: unknown[]) => {
            recorded.queries.push(String(q));
            return txQuery(q, ...rest);
          },
        },
        exec: {
          value: (q: unknown, ...rest: unknown[]) => {
            recorded.queries.push(String(q));
            return txExec(q, ...rest);
          },
        },
      });
      return cb(wrapped);
    });
  };

  return {
    recorded,
    reset: () => {
      recorded.queries.length = 0;
      recorded.transactions = 0;
    },
    restore: () => {
      pg.query = origQuery;
      pg.exec = origExec;
      pg.transaction = origTx;
    },
  };
}

let root = "";
let dbFolder = "";

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "dougbot-warm-boot-"));
  dbFolder = join(root, "db");
  const first = createDatabase({ url: pgliteUrl(dbFolder), poolMax: 1 });
  try {
    await first.migrate();
    await first.db.insert(schema.users).values({ id: "u-warm", name: "Ana", email: "ana@example.com" });
  } finally {
    await first.close();
  }
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

test("warm reopen takes the fast path (<= 5 SQL, 0 transactions) and preserves schema and data", async () => {
  const handle = createDatabase({ url: pgliteUrl(dbFolder), poolMax: 1 });
  try {
    await handle.ping();
    const obs = observePglite(handle.db);
    try {
      await handle.migrate();
      // 1 SELECT on drizzle.__drizzle_migrations + 1 SELECT on drizzle.__extra_schema.
      expect(obs.recorded.queries.length).toBeLessThanOrEqual(5);
      expect(obs.recorded.queries.length).toBe(2);
      expect(obs.recorded.transactions).toBe(0);
      expect(obs.recorded.queries.some((q) => /create\s+(?:schema|table)/i.test(q))).toBe(false);
    } finally {
      obs.restore();
    }

    const expectedCount = knownMigrations(migrationsFolder).length;
    expect((await appliedMigrations(handle.db)).length).toBe(expectedCount);
    expect(
      await handle.db.select({ name: schema.users.name }).from(schema.users).where(eq(schema.users.id, "u-warm")),
    ).toEqual([{ name: "Ana" }]);
    const [extraCol] = rowsOf<{ c: string }>(
      await handle.db.execute(
        sql`select column_name as c from information_schema.columns
            where table_name = 'channels' and column_name = 'display_name'`,
      ),
    );
    expect(extraCol?.c).toBe("display_name");
  } finally {
    await handle.close();
  }
});

test("standalone migrateInSteps skips the stepped migrator loop on a migrated DB while keeping Postgres row repairs", async () => {
  const { db, close, pglite } = await createTestDatabase();
  try {
    // Wait for PGlite startup queries (type catalog introspection) before counting migration queries.
    await db.execute(sql`select 1`);
    // On PGlite also verify transaction count via observePglite; use statementsDuring for query counting so this test
    // runs identically on both PGlite and real PostgreSQL (TEST_DATABASE_URL).
    const obs = pglite ? observePglite(db) : null;
    try {
      const loaded = loadMigrations(migrationsFolder);
      let applied: Awaited<ReturnType<typeof assertMigrationsMatch>> = [];
      const matchQueries = await statementsDuring(async () => {
        applied = await assertMigrationsMatch(db, migrationsFolder, loaded);
      });
      expect(matchQueries).toHaveLength(1);
      if (obs) expect(obs.recorded.queries).toHaveLength(1);

      obs?.reset();
      const pgQueries = await statementsDuring(() =>
        migrateInSteps(db, migrationsFolder, undefined, { applied, files: loaded.files }),
      );
      // No fresh check, no stepped dialect.migrate calls, no empty transactions, no CREATE SCHEMA/TABLE.
      if (obs) expect(obs.recorded.transactions).toBe(0);
      expect(pgQueries.some((q) => /create\s+(?:schema|table)|to_regclass/i.test(q))).toBe(false);
      // 1 SELECT on drizzle.__extra_schema + the row-repair statements (ADR doug-0203 rolling-upgrade safety).
      expect(pgQueries[0]).toContain("drizzle.__extra_schema");
      expect(pgQueries.length).toBeLessThan(15);

      // With skipRepairsWhenCurrent (single-process built-in database), only the extra-schema hash check runs.
      obs?.reset();
      const pgliteQueries = await statementsDuring(() =>
        migrateInSteps(db, migrationsFolder, undefined, {
          applied,
          files: loaded.files,
          skipRepairsWhenCurrent: true,
        }),
      );
      expect(pgliteQueries).toHaveLength(1);
      if (obs) expect(obs.recorded.transactions).toBe(0);
    } finally {
      obs?.restore();
    }
  } finally {
    await close();
  }
});

test("partial/interrupted numbered migration is detected and re-applied cleanly", async () => {
  const customDir = join(root, "custom-migrations");
  mkdirSync(join(customDir, "meta"), { recursive: true });
  writeFileSync(
    join(customDir, "meta", "_journal.json"),
    JSON.stringify({
      version: "7",
      dialect: "postgresql",
      entries: [
        { idx: 0, version: "7", when: 1000, tag: "0000_init", breakpoints: true },
        { idx: 1, version: "7", when: 2000, tag: "0001_extra_col", breakpoints: true },
      ],
    }),
  );
  writeFileSync(join(customDir, "0000_init.sql"), `CREATE TABLE "sample_items" ("id" int PRIMARY KEY);`);
  writeFileSync(join(customDir, "0001_extra_col.sql"), `ALTER TABLE "sample_items" ADD COLUMN "label" text;`);

  const pg = new PGlite();
  const db = drizzlePglite(pg) as unknown as Database;
  try {
    // Fresh migration applies both migrations.
    await migrateInSteps(db, customDir, 2);
    expect((await appliedMigrations(db)).length).toBe(2);

    // Warm run takes the fast path (1 SELECT on drizzle.__drizzle_migrations, 0 transactions).
    const obs = observePglite(db);
    try {
      await migrateInSteps(db, customDir, 2);
      expect(obs.recorded.queries).toHaveLength(1);
      expect(obs.recorded.transactions).toBe(0);
    } finally {
      obs.restore();
    }

    // Simulate an interrupted migration: last migration row missing and its DDL rolled back.
    await db.execute(sql`alter table sample_items drop column label`);
    await db.execute(sql`delete from drizzle.__drizzle_migrations where created_at = 2000`);
    expect((await appliedMigrations(db)).length).toBe(1);

    await migrateInSteps(db, customDir, 2);
    expect((await appliedMigrations(db)).length).toBe(2);
    const [col] = rowsOf<{ c: string }>(
      await db.execute(
        sql`select column_name as c from information_schema.columns
            where table_name = 'sample_items' and column_name = 'label'`,
      ),
    );
    expect(col?.c).toBe("label");

    // Mutating a custom migration file on disk must not hit a stale cache and must fail assertMigrationsMatch.
    writeFileSync(join(customDir, "0000_init.sql"), `CREATE TABLE "sample_items" ("id" int PRIMARY KEY, "x" int);`);
    const mismatch = await assertMigrationsMatch(db, customDir).catch((e) => e);
    expect(mismatch).toBeInstanceOf(MigrationMismatchError);
    expect((mismatch as MigrationMismatchError).kind).toBe("changed");
  } finally {
    await pg.close();
  }
});

test("dropped extra column with cleared or missing __extra_schema is recovered on boot", async () => {
  const { db, close } = await createTestDatabase();
  try {
    // 1. Cleared row (simulates an interrupted applyExtraSchema or manual reset per ADR doug-0203).
    await db.execute(sql`alter table channels drop column display_name`);
    await db.execute(sql`delete from drizzle.__extra_schema`);
    await migrateInSteps(db, migrationsFolder, undefined, { skipRepairsWhenCurrent: true });

    const [restored1] = rowsOf<{ c: string }>(
      await db.execute(
        sql`select column_name as c from information_schema.columns
            where table_name = 'channels' and column_name = 'display_name'`,
      ),
    );
    expect(restored1?.c).toBe("display_name");

    // 2. Missing __extra_schema table altogether (simulates upgrade from a pre-doug-0203 database).
    await db.execute(sql`alter table channels drop column icon`);
    await db.execute(sql`drop table drizzle.__extra_schema`);
    await migrateInSteps(db, migrationsFolder, undefined, { skipRepairsWhenCurrent: true });

    const [restored2] = rowsOf<{ c: string }>(
      await db.execute(
        sql`select column_name as c from information_schema.columns
            where table_name = 'channels' and column_name = 'icon'`,
      ),
    );
    expect(restored2?.c).toBe("icon");
    const hashes = rowsOf<{ hash: string }>(await db.execute(sql`select hash from drizzle.__extra_schema`));
    expect(hashes).toHaveLength(1);
  } finally {
    await close();
  }
});

test("skipRepairsWhenCurrent skips row repairs when hash matches but runs them when hash changes", async () => {
  const { db, close } = await createTestDatabase();
  try {
    await db.execute(sql`create table repair_counter as select 0 as ddl, 0 as repairs`);
    const statements = [
      "DO $$ BEGIN UPDATE repair_counter SET ddl = ddl + 1; END $$",
      "UPDATE repair_counter SET repairs = repairs + 1",
    ];
    const counts = async () =>
      rowsOf<{ ddl: number; repairs: number }>(await db.execute(sql`select ddl, repairs from repair_counter`))[0];

    await applyExtraSchema(db, "v1", { statements, skipRepairsWhenCurrent: true });
    expect(await counts()).toEqual({ ddl: 1, repairs: 1 });

    // Same version on single-process DB: neither DDL nor row repairs re-run.
    await applyExtraSchema(db, "v1", { statements, skipRepairsWhenCurrent: true });
    expect(await counts()).toEqual({ ddl: 1, repairs: 1 });

    // New version: both DDL and row repairs run.
    await applyExtraSchema(db, "v2", { statements, skipRepairsWhenCurrent: true });
    expect(await counts()).toEqual({ ddl: 2, repairs: 2 });
  } finally {
    await close();
  }
});

test("corrupted or future migration hash still fails loudly in handle.migrate()", async () => {
  const tamperFolder = join(root, "db-tamper");
  cpSync(dbFolder, tamperFolder, { recursive: true });
  const setupHandle = createDatabase({ url: pgliteUrl(tamperFolder), poolMax: 1 });
  try {
    await setupHandle.ping();
    const files = knownMigrations(migrationsFolder);
    const target = files[2];
    expect(target).toBeDefined();

    // Tamper with an applied hash.
    await setupHandle.db.execute(
      sql`update drizzle.__drizzle_migrations set hash = 'corrupted' where created_at = ${target?.when ?? 0}`,
    );
    const changed = await setupHandle.migrate().catch((e) => e);
    expect(changed).toBeInstanceOf(MigrationMismatchError);
    expect((changed as MigrationMismatchError).kind).toBe("changed");
    expect(String((changed as Error).message)).toContain(target?.tag ?? "");

    // Restore hash, then add a future row.
    await setupHandle.db.execute(
      sql`update drizzle.__drizzle_migrations set hash = ${target?.hash ?? ""} where hash = 'corrupted'`,
    );
    await setupHandle.db.execute(
      sql`insert into drizzle.__drizzle_migrations (hash, created_at) values ('future-hash', 99999999999999)`,
    );
    const newer = await setupHandle.migrate().catch((e) => e);
    expect(newer).toBeInstanceOf(MigrationMismatchError);
    expect((newer as MigrationMismatchError).kind).toBe("newer");
  } finally {
    await setupHandle.close();
  }
});

test("concurrent migrate() calls serialize cleanly and retry recovers after a transient query failure", async () => {
  const handle = createDatabase({ url: pgliteUrl(dbFolder), poolMax: 1 });
  try {
    await handle.ping();

    // 1. Concurrent warm boots in parallel.
    await Promise.all([handle.migrate(), handle.migrate()]);

    // 2. Concurrent boots while __extra_schema is missing (forces full DDL + delete/insert without PK collision).
    await handle.db.execute(sql`delete from drizzle.__extra_schema`);
    await Promise.all([handle.migrate(), handle.migrate()]);
    const hashes = rowsOf<{ hash: string }>(await handle.db.execute(sql`select hash from drizzle.__extra_schema`));
    expect(hashes).toHaveLength(1);

    // 3. Simulated transient connection failure during migrate() is surfaced (not swallowed) and retry recovers.
    const pg = (handle.db as unknown as { session: { client: { query: (...a: unknown[]) => Promise<unknown> } } })
      .session.client;
    const origQuery = pg.query;
    let failedOnce = false;
    pg.query = function (...args: unknown[]) {
      if (!failedOnce) {
        failedOnce = true;
        return Promise.reject(Object.assign(new Error("connection terminated unexpectedly"), { code: "08006" }));
      }
      return origQuery.apply(this, args);
    };
    try {
      const err = await handle.migrate().catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(pgErrorCode(err)).toBe("08006");
      expect(String((err as { cause?: Error }).cause?.message ?? (err as Error).message)).toContain(
        "connection terminated unexpectedly",
      );
    } finally {
      pg.query = origQuery;
    }

    // Retry succeeds cleanly and takes the fast path.
    const obs = observePglite(handle.db);
    try {
      await handle.migrate();
      expect(obs.recorded.queries).toHaveLength(2);
      expect(obs.recorded.transactions).toBe(0);
    } finally {
      obs.restore();
    }
  } finally {
    await handle.close();
  }
});
