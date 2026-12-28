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
  serializeDates,
} from "../src/client";
import { StatementCachePGlite } from "../src/pglite-statements";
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

/**
 * Fresh database with all migrations applied, for tests.
 *
 * - Default: in-memory PGlite (with pgvector) inside the test process; nothing to install.
 * - With `TEST_DATABASE_URL` set: a throw-away database on a real PostgreSQL
 *   server, copied per call from a migrated template and dropped on close (docs/adr/0003-testing-with-pglite.md).
 *
 * `pglite` is exposed for tests that exercise LISTEN/NOTIFY directly.
 */
export async function createTestDatabase(): Promise<{ db: Database; close: () => Promise<void>; pglite?: PGlite }> {
  const serverUrl = process.env.TEST_DATABASE_URL;
  if (serverUrl) return createOnServer(serverUrl);

  // The built-in database's engine (`openPglite`): PGlite keeping its statements.
  const client = new StatementCachePGlite({ extensions: { vector }, fs: new TemplateFS(await migratedTemplate()) });
  const db = drizzlePglite(client, { schema, casing: "snake_case", logger: testLogger });
  const opened = trackOpen();
  let closing: Promise<void> | undefined;
  return {
    db: db as unknown as Database,
    close: () => (closing ??= client.close().finally(() => closed(opened))),
    pglite: client,
  };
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
  await migrateInSteps(drizzlePglite(client, { schema, casing: "snake_case" }), migrationsFolder);
  const dump = await client.dumpDataDir("none");
  await client.close();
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

/** Singleton admin connection pool per server URL so creating/dropping test databases reuses TCP sessions. */
const adminPools = new Map<string, ReturnType<typeof postgres>>();

function adminPool(serverUrl: string) {
  let pool = adminPools.get(serverUrl);
  if (!pool) {
    pool = postgres(serverUrl, { max: 2, idle_timeout: 5, onnotice: () => {} });
    adminPools.set(serverUrl, pool);
  }
  return pool;
}

async function createOnServer(serverUrl: string) {
  const template = await serverTemplate(serverUrl);
  const name = `dougbot_test_${crypto.randomUUID().replaceAll("-", "")}`;
  const admin = adminPool(serverUrl);
  // FILE_COPY copies the template directory on tmpfs without WAL-logging every table and index page.
  await admin.unsafe(`CREATE DATABASE "${name}" TEMPLATE "${template}" STRATEGY FILE_COPY`);

  const { client, db } = connect(serverUrl, name);
  let closing: Promise<void> | undefined;
  const drop = async () => {
    await client.end({ timeout: 5 });
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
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
