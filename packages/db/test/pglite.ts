import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { type Logger, sql } from "drizzle-orm";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  applyExtraSchema,
  type Database,
  EXTRA_COLUMNS,
  migrateInSteps,
  migrationsFolder,
  rowsOf,
  serializeDates,
} from "../src/client";
import { StatementCachePGlite } from "../src/pglite-statements";
import { FairPGlite } from "../src/pglite-turns";
import * as schema from "../src/schema";
import { tracingLogger } from "../src/trace";
import { type TemplateEntry, TemplateFS, templateEntries } from "./template-fs";

// pg_prepared_statements sees only the current connection. Observe the actual statements on every
// connection used by the test, without recording parameter values or concurrent tests' queries.
const capture = new AsyncLocalStorage<string[]>();
const trace: Logger = tracingLogger;
const testLogger: Logger = {
  logQuery(statement, params) {
    trace.logQuery(statement, params);
    capture.getStore()?.push(statement);
  },
};

export async function statementsDuring(run: () => Promise<unknown>): Promise<string[]> {
  const statements: string[] = [];
  await capture.run(statements, run);
  return statements;
}

/** The operator feed waits for older transactions, even in a parallel test's separate database.
 * Freeze the target once so new writers cannot extend the wait. Call only outside transactions. */
export async function waitForCommitHorizon(db: Database) {
  if (!process.env.TEST_DATABASE_URL) return;
  const snapshot = async () => {
    const [row] = rowsOf<{ low: string; high: string }>(
      await db.execute(
        sql`select pg_snapshot_xmin(s)::text as low, pg_snapshot_xmax(s)::text as high from pg_current_snapshot() s`,
      ),
    );
    if (!row) throw new Error("Missing database snapshot");
    return row;
  };
  let { low, high } = await snapshot();
  const deadline = performance.now() + 4000;
  while (BigInt(low) < BigInt(high)) {
    if (performance.now() >= deadline) throw new Error(`Commit horizon ${low} did not reach ${high}`);
    await Bun.sleep(10);
    low = (await snapshot()).low;
  }
}

/**
 * Fresh database with all migrations applied, for tests.
 *
 * - Default: in-memory PGlite (with pgvector) inside the test process; nothing to install.
 * - With `TEST_DATABASE_URL` set: a throw-away database on a real PostgreSQL
 *   server, copied per call from a migrated template and dropped on close (docs/adr/0003-testing-with-pglite.md).
 *
 * `pglite` is exposed for tests that exercise LISTEN/NOTIFY directly.
 */
export const createTestDatabase = () => openDatabase(StatementCachePGlite);

/** Match the built-in server's scheduling while keeping the benchmark in memory. */
export const createBenchmarkDatabase = () => openDatabase(FairPGlite);

async function openDatabase(
  Client: typeof StatementCachePGlite | typeof FairPGlite,
): Promise<{ db: Database; close: () => Promise<void>; pglite?: PGlite }> {
  const serverUrl = process.env.TEST_DATABASE_URL;
  if (serverUrl) return createOnServer(serverUrl);

  // The built-in database's engine (`openPglite`): PGlite keeping its statements.
  const template = await migratedTemplate();
  const opened = trackOpen();
  let client: StatementCachePGlite | undefined;
  try {
    // Short-lived test databases have small working sets. Keep server defaults for benchmarks.
    const startParams =
      Client === StatementCachePGlite ? [...PGlite.defaultStartParams, "-c", "shared_buffers=32MB"] : undefined;
    client = new Client({ extensions: { vector }, fs: new TemplateFS(template), startParams });
    const db = drizzlePglite(client, { schema, casing: "snake_case", logger: testLogger });
    const pg = client;
    let closing: Promise<void> | undefined;
    return {
      db: db as unknown as Database,
      close: () => (closing ??= pg.close().finally(() => closed(opened))),
      pglite: pg,
    };
  } catch (error) {
    closed(opened);
    await client?.close();
    throw error;
  }
}

export type TestDatabase = Awaited<ReturnType<typeof createTestDatabase>>;

/** Standalone callers own the result. A serial test file can instead register one afterEach hook. */
export function databaseFixture<Args extends unknown[], T extends { close(): Promise<void> }>(
  build: (database: TestDatabase, ...args: Args) => Promise<T>,
) {
  async function setup(...args: Args) {
    const database = await createTestDatabase();
    try {
      return await build(database, ...args);
    } catch (error) {
      await database.close();
      throw error;
    }
  }

  function perTest(afterEach: (cleanup: () => Promise<void>) => void) {
    const fixtures: Promise<T>[] = [];
    afterEach(async () => {
      // Capture the batch before awaiting construction. Failed builds are already closed by setup.
      const results = await Promise.allSettled(
        fixtures.splice(0).map(async (opening) => (await opening.catch(() => undefined))?.close()),
      );
      const failures = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
      if (failures.length) throw new AggregateError(failures, "Fixture cleanup failed");
    });
    return (...args: Args) => {
      const fixture = setup(...args);
      fixtures.push(fixture);
      return fixture;
    };
  }
  return { setup, perTest };
}

/**
 * A PGlite holds about 450 MB while it lives (its WebAssembly memory plus the data directory). A test that leaves
 * one open keeps all of it for the rest of the process, and a few test files did (about 90 databases between them,
 * more than 40 GB). So every open database is counted: past `TEST_MAX_OPEN_DBS` (default 12) in one process the next
 * one fails with the places that opened the oldest ones, instead of eating the machine.
 */
const openDatabases = new Map<symbol, string>();

/** How many test databases this process has open right now, and where the oldest ones were opened. */
export function openTestDatabases(): { count: number; where: string[] } {
  return { count: openDatabases.size, where: [...openDatabases.values()].slice(0, 5) };
}

function trackOpen(): symbol {
  const limit = Number(process.env.TEST_MAX_OPEN_DBS ?? 12);
  if (openDatabases.size >= limit) {
    const where = [...openDatabases.values()].slice(0, 5).join("\n  ");
    throw new Error(
      `${openDatabases.size} test databases are open in this process (limit ${limit}, TEST_MAX_OPEN_DBS): a test opens ` +
        `them without closing. Opened at:\n  ${where}`,
    );
  }
  const id = Symbol("test-database");
  const stack = (new Error().stack ?? "")
    .split("\n")
    .filter((line) => line.includes("/test/") && !line.includes("pglite.ts"));
  openDatabases.set(id, stack.slice(0, 3).join(" < ").trim() || "unknown");
  return id;
}

function closed(id: symbol) {
  openDatabases.delete(id);
}

/**
 * Migrations run into a template database whose data directory is then loaded by every fresh database (much
 * faster than migrating each time). The template is kept in this process and in a file in the system's
 * temporary folder, named after the migrations and the PGlite version: `bun test --parallel` gives every test
 * file modules of its own, so without the file each one would migrate again.
 */
let template: Promise<TemplateEntry[]> | undefined;
function migratedTemplate(): Promise<TemplateEntry[]> {
  template ??= loadTemplate().catch((error) => {
    // A failed build is not kept: the next database tries again.
    template = undefined;
    throw error;
  });
  return template;
}

async function loadTemplate(): Promise<TemplateEntry[]> {
  const file = join(tmpdir(), `dougbot-test-template-${templateKey()}.tar`);
  if (existsSync(file)) return templateEntries(readFileSync(file));

  const client = new PGlite({ extensions: { vector } });
  let dump: Blob;
  try {
    await migrateInSteps(drizzlePglite(client, { schema, casing: "snake_case" }), migrationsFolder);
    dump = await client.dumpDataDir("none");
  } finally {
    await client.close();
  }
  // Written beside its final name and moved there: a process starting meanwhile never reads half a file.
  const partial = `${file}.${process.pid}.${crypto.randomUUID()}`;
  const tar = Buffer.from(await dump.arrayBuffer());
  writeFileSync(partial, tar);
  renameSync(partial, file);
  return templateEntries(tar);
}

/** What the template depends on: every migration, their journal and the PGlite version this package pins. */
function templateKey(): string {
  const hash = createHash("sha256");
  const pins = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  hash.update(JSON.stringify([pins.dependencies, pins.devDependencies]));
  hash.update(readFileSync(join(migrationsFolder, "meta", "_journal.json")));
  hash.update(EXTRA_COLUMNS.join(";")).update(String(applyExtraSchema));
  for (const name of readdirSync(migrationsFolder).sort()) {
    if (name.endsWith(".sql")) hash.update(name).update(readFileSync(join(migrationsFolder, name)));
  }
  return hash.digest("hex").slice(0, 32);
}

/**
 * Runs one migration's statements again, as the migrator does, on rows a test wrote. It is found by its name,
 * which a renumbering keeps.
 */
export async function runMigration(db: Database, name: string) {
  const file = readdirSync(migrationsFolder).find((f) => f.endsWith(`_${name}.sql`));
  if (!file) throw new Error(`No migration named ${name}`);
  const statements = readFileSync(join(migrationsFolder, file), "utf8").split("--> statement-breakpoint");
  for (const statement of statements) await db.execute(sql.raw(statement));
}

/** The advisory lock a process takes while it looks for, or builds, the server's template database. */
const TEMPLATE_LOCK = 4_242_018;

async function createOnServer(serverUrl: string) {
  const template = await serverTemplate(serverUrl);
  const name = `dougbot_test_${crypto.randomUUID().replaceAll("-", "")}`;
  const admin = postgres(serverUrl, { max: 1, onnotice: () => {} });
  await admin.unsafe(`create database ${name} template ${template}`);

  const { client, db } = connect(serverUrl, name);
  let closing: Promise<void> | undefined;
  const drop = async () => {
    await client.end({ timeout: 5 });
    await admin.unsafe(`drop database if exists ${name} with (force)`);
    await admin.end({ timeout: 5 });
  };
  // Once, however many times it is asked, as the built-in database's.
  return { db: db as unknown as Database, close: () => (closing ??= drop()) };
}

/** A pool on one of the server's databases, set up as the app's own (`createDatabase`). */
function connect(serverUrl: string, name: string) {
  const url = new URL(serverUrl);
  url.pathname = `/${name}`;
  const client = postgres(url.toString(), { max: 5, onnotice: () => {}, connection: { jit: "off" } });
  const db = drizzlePostgres(client, { schema, casing: "snake_case", logger: testLogger });
  serializeDates(client);
  return { client, db };
}

/**
 * The migrated database every test database on the server is copied from, named after the migrations as the built-in
 * one's file is. One process builds it while the others wait on the lock; it takes its final name only once migrated,
 * so one that stopped halfway is never copied.
 */
let onServer: Promise<string> | undefined;
function serverTemplate(serverUrl: string): Promise<string> {
  onServer ??= buildOnServer(serverUrl).catch((error) => {
    onServer = undefined;
    throw error;
  });
  return onServer;
}

async function buildOnServer(serverUrl: string): Promise<string> {
  const name = `dougbot_template_${templateKey()}`;
  const building = `${name}_new`;
  const admin = postgres(serverUrl, { max: 1, onnotice: () => {} });
  try {
    await admin`select pg_advisory_lock(${TEMPLATE_LOCK}::bigint)`;
    const [made] = await admin`select 1 from pg_database where datname = ${name}`;
    if (made) return name;
    await admin.unsafe(`drop database if exists ${building} with (force)`);
    await admin.unsafe(`create database ${building}`);
    const { client, db } = connect(serverUrl, building);
    try {
      await migrateInSteps(db, migrationsFolder);
    } finally {
      await client.end({ timeout: 5 });
    }
    await admin.unsafe(`alter database ${building} rename to ${name}`);
    return name;
  } finally {
    // Ending the session releases the lock.
    await admin.end({ timeout: 5 });
  }
}
