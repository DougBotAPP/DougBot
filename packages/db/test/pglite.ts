import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite, type QueryOptions, type Results, type Transaction } from "@electric-sql/pglite";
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
 * - Default: in-memory PGlite (with pgvector) inside the test process; nothing to install. Clean instances are
 *   reused across sequential tests in the same worker by deleting only tables written during the test (with a
 *   catalog fingerprint check and DDL/LISTEN tainting so schema or session mutations always get a fresh instance).
 * - With `TEST_DATABASE_URL` set: a throw-away database on a real PostgreSQL
 *   server, copied per call from a migrated template and dropped on close (docs/adr/0003-testing-with-pglite.md).
 *
 * `pglite` is exposed for tests that exercise LISTEN/NOTIFY directly.
 */
export async function createTestDatabase(): Promise<{ db: Database; close: () => Promise<void>; pglite?: PGlite }> {
  const serverUrl = process.env.TEST_DATABASE_URL;
  if (serverUrl) return createOnServer(serverUrl);

  const client = await checkoutTestPglite();
  const opened = trackOpen();
  let closing: Promise<void> | undefined;
  return {
    // Thin prototype wrapper gives each test a distinct `Database` identity so `WeakMap<Database, ...>` caches
    // never leak across sequential reuses, while sharing the prebuilt Drizzle schema map on `client.drizzleDb`.
    db: Object.create(client.drizzleDb) as Database,
    close: () => (closing ??= releaseTestPglite(client).finally(() => closed(opened))),
    pglite: client,
  };
}

/** Max sequential tests served by one pooled PGlite before recycling it to bound dead-tuple and WASM memory growth. */
const MAX_PGLITE_REUSES = 256;
/** Evict an idle pooled PGlite after inactivity so standalone scripts exit cleanly without holding WASM memory. */
const POOL_IDLE_MS = 5_000;
const LEAD = String.raw`^(?:\s|--[^\n]*(?:\n|$)|/\*[\s\S]*?\*/|\()*`;
/** Statements that keep schema, roles, temp tables, LISTEN state and raw transactions intact. */
const REUSABLE_SQL = new RegExp(
  `${LEAD}(?:select|insert|update|delete|with|values|savepoint|release|rollback|commit|end|show|explain|set\\s+(?!role\\b|session\\s+authorization\\b))\\b`,
  "i",
);
const SET_SQL = new RegExp(`${LEAD}set\\s+(?!local\\b)`, "i");
const ADVISORY_LOCK_SQL = /\bpg_advisory_lock\b/i;
const MULTI_STATEMENT = /;\s*\S/;

/**
 * Single catalog + dirty-table scan over `public` and `drizzle`: row `oid = 0` carries the schema/session fingerprint
 * (`rels:max_oid:has_temp:has_listen:has_public_seq`), and subsequent rows list only tables with non-zero tuple stats.
 */
const RESET_INSPECT_SQL = `WITH rels AS (
  SELECT c.oid, n.nspname AS schema, c.relname AS name, c.relkind::text AS kind
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname IN ('public', 'drizzle')
)
SELECT
  0 AS oid,
  '' AS schema,
  count(*)::text || ':' || coalesce(max(oid), 0)::text || ':' ||
    (pg_catalog.pg_my_temp_schema() <> 0)::text || ':' ||
    exists(SELECT 1 FROM pg_catalog.pg_listening_channels())::text || ':' ||
    exists(SELECT 1 FROM rels WHERE schema = 'public' AND kind = 'S')::text AS name,
  '0' AS ins,
  '0' AS upd,
  '0' AS del,
  '0' AS live
FROM rels
UNION ALL
SELECT
  r.oid::int,
  r.schema,
  r.name,
  pg_catalog.pg_stat_get_tuples_inserted(r.oid)::text,
  pg_catalog.pg_stat_get_tuples_updated(r.oid)::text,
  pg_catalog.pg_stat_get_tuples_deleted(r.oid)::text,
  pg_catalog.pg_stat_get_live_tuples(r.oid)::text
FROM rels r
WHERE r.kind = 'r'
  AND (
    pg_catalog.pg_stat_get_tuples_inserted(r.oid) > 0
    OR pg_catalog.pg_stat_get_tuples_updated(r.oid) > 0
    OR pg_catalog.pg_stat_get_tuples_deleted(r.oid) > 0
    OR pg_catalog.pg_stat_get_live_tuples(r.oid) > 0
  )`;

interface InspectRow {
  oid: number;
  schema: string;
  name: string;
  ins: string;
  upd: string;
  del: string;
  live: string;
}

/**
 * `StatementCachePGlite` extended for test reuse: tracks schema-mutating or LISTEN calls so clean tests can reset
 * only written tables in a few milliseconds while any DDL/session-tainting test falls back to closing and booting fresh.
 */
class TestPGlite extends StatementCachePGlite {
  readonly drizzleDb: Database;
  tainted = false;
  uses = 0;
  #internal = false;
  #sawSet = false;
  #sawAdvisoryLock = false;
  #baseFingerprint: string | undefined;
  readonly #seenPublicIns = new Map<number, string>();
  readonly #baseDrizzleStats = new Map<number, string>();

  constructor(options: ConstructorParameters<typeof StatementCachePGlite>[0]) {
    super(options);
    // Construct Drizzle's schema wrapper once per instance so reused checkouts skip rebuilding the 340-table map.
    this.drizzleDb = drizzlePglite(this, { schema, casing: "snake_case", logger: testLogger }) as unknown as Database;
  }

  override query<T>(query: string, params?: unknown[], options?: QueryOptions): Promise<Results<T>> {
    if (!this.#internal) this.#inspect(query);
    return super.query<T>(query, params, options);
  }

  override exec(query: string, options?: QueryOptions): Promise<Results[]> {
    if (!this.#internal) this.#inspect(query);
    return super.exec(query, options);
  }

  override transaction<T>(callback: (tx: Transaction) => Promise<T>): Promise<T> {
    return super.transaction((tx) =>
      callback(
        Object.create(tx, {
          query: {
            value: <R>(q: string, p?: unknown[], o?: QueryOptions) => {
              if (!this.#internal) this.#inspect(q);
              return tx.query<R>(q, p, o);
            },
          },
          exec: {
            value: (q: string, o?: QueryOptions) => {
              if (!this.#internal) this.#inspect(q);
              return tx.exec(q, o);
            },
          },
        }) as Transaction,
      ),
    );
  }

  override listen(channel: string, callback: (payload: string) => void): Promise<() => Promise<void>> {
    this.tainted = true;
    return super.listen(channel, callback);
  }

  #inspect(statement: string) {
    if (this.tainted) return;
    if (!REUSABLE_SQL.test(statement) || MULTI_STATEMENT.test(statement)) {
      this.tainted = true;
      return;
    }
    if (!this.#sawSet && SET_SQL.test(statement)) this.#sawSet = true;
    if (!this.#sawAdvisoryLock && ADVISORY_LOCK_SQL.test(statement)) this.#sawAdvisoryLock = true;
  }

  async captureBaseline(): Promise<void> {
    this.#internal = true;
    try {
      await super.query("SELECT pg_catalog.pg_stat_force_next_flush()");
      const rows = (await super.query<InspectRow>(RESET_INSPECT_SQL)).rows;
      const summary = rows.find((r) => r.oid === 0);
      if (!summary || !summary.name.endsWith(":false:false:false")) {
        this.tainted = true;
        return;
      }
      this.#baseFingerprint = summary.name;
      for (const row of rows) {
        if (row.oid === 0) continue;
        if (row.schema === "public") {
          // Template public tables are expected empty; bail out of reuse if a migration ever seeds one.
          if (row.live !== "0") {
            this.tainted = true;
            return;
          }
          this.#seenPublicIns.set(row.oid, row.ins);
        } else {
          this.#baseDrizzleStats.set(row.oid, `${row.ins}:${row.upd}:${row.del}`);
        }
      }
    } finally {
      this.#internal = false;
    }
  }

  /**
   * Resets all rows written in `public` since checkout, preserving prepared statements across tests.
   * Returns `false` if the instance was mutated outside normal `public` DML and must be closed instead of pooled.
   */
  async resetForReuse(): Promise<boolean> {
    if (this.closed || this.tainted || !this.#baseFingerprint || this.uses >= MAX_PGLITE_REUSES) return false;
    this.#internal = true;
    try {
      // Restore session GUCs first when the test executed a session-scoped SET.
      if (this.#sawSet) {
        await super.query("RESET ALL");
        this.#sawSet = false;
      }
      if (this.#sawAdvisoryLock) {
        await super.query("SELECT pg_catalog.pg_stat_force_next_flush(), pg_catalog.pg_advisory_unlock_all()");
        this.#sawAdvisoryLock = false;
      } else {
        await super.query("SELECT pg_catalog.pg_stat_force_next_flush()");
      }

      const rows = (await super.query<InspectRow>(RESET_INSPECT_SQL)).rows;
      const summary = rows.find((r) => r.oid === 0);
      if (!summary || summary.name !== this.#baseFingerprint) return false;

      const dirtyTables: string[] = [];
      for (const row of rows) {
        if (row.oid === 0) continue;
        if (row.schema !== "public") {
          if (this.#baseDrizzleStats.get(row.oid) !== `${row.ins}:${row.upd}:${row.del}`) return false;
          continue;
        }
        if (this.#seenPublicIns.get(row.oid) !== row.ins || row.live !== "0") {
          dirtyTables.push(row.name);
          this.#seenPublicIns.set(row.oid, row.ins);
        }
      }
      if (dirtyTables.length > 0) {
        // SET LOCAL inside a single transaction avoids per-table fs syncs and automatically restores replication role.
        await super.transaction(async (tx) => {
          await tx.query("SET LOCAL session_replication_role = 'replica'");
          for (const table of dirtyTables) {
            await tx.query(`DELETE FROM "public"."${table.replaceAll('"', '""')}"`);
          }
        });
      }
      return true;
    } catch {
      return false;
    } finally {
      this.#internal = false;
    }
  }
}

/** Single-slot warm pool per test worker: keeps RSS at one PGlite while giving sequential tests ~3-5 ms resets. */
let pooledPglite: TestPGlite | null = null;
let poolIdleTimer: ReturnType<typeof setTimeout> | null = null;

function clearPoolIdleTimer() {
  if (poolIdleTimer !== null) {
    clearTimeout(poolIdleTimer);
    poolIdleTimer = null;
  }
}

/** Closes any idle pooled PGlite instance (useful for standalone scripts or explicit teardown). */
export async function closePooledTestDatabase(): Promise<void> {
  clearPoolIdleTimer();
  const client = pooledPglite;
  pooledPglite = null;
  if (client && !client.closed) await client.close();
}

async function checkoutTestPglite(): Promise<TestPGlite> {
  clearPoolIdleTimer();
  if (pooledPglite && !pooledPglite.closed) {
    const client = pooledPglite;
    pooledPglite = null;
    client.uses += 1;
    return client;
  }
  pooledPglite = null;
  // The built-in database's engine (`openPglite`): PGlite keeping its statements.
  const client = new TestPGlite({ extensions: { vector }, fs: new TemplateFS(await migratedTemplate()) });
  await client.captureBaseline();
  client.uses = 1;
  return client;
}

async function releaseTestPglite(client: TestPGlite): Promise<void> {
  if (pooledPglite === null && (await client.resetForReuse())) {
    if (pooledPglite === null && !client.closed) {
      pooledPglite = client;
      clearPoolIdleTimer();
      poolIdleTimer = setTimeout(() => {
        void closePooledTestDatabase();
      }, POOL_IDLE_MS);
      poolIdleTimer.unref?.();
      return;
    }
  }
  if (!client.closed) await client.close();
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

const TAR_BLOCK = 512;
const WAL_SEGMENT_BYTES = 16 * 1024 * 1024;
const WAL_PAGE_BYTES = 8 * 1024;
/** Headroom past the active checkpoint LSN kept in the active WAL segment before zero-tail trimming. */
const WAL_KEEP_HEADROOM_BYTES = 32 * 1024;
const LOCK_POLL_MS = 50;
const LOCK_STALE_MS = 120_000;
const LOCK_MIN_DEAD_PID_AGE_MS = 500;
const WAL_FILE_RE = /^pg_wal\/[0-9A-F]{24}$/i;

/** Path of the cached PGlite template archive for the current migrations and schema. */
export function templateCachePath(): string {
  return join(tmpdir(), `dougbot-test-template-${templateKey()}.tar`);
}

/**
 * Strips dead 16 MB `pg_wal` segments and the zero-filled tail past `lsn` in `keepWal` from an uncompressed POSIX tar
 * produced by `PGlite.dumpDataDir("none")`, rewriting the ustar header size and checksum so `templateEntries` and
 * PGlite read it identically (~32 MB / 43% smaller).
 */
export function stripDeadWalFromTar(tar: Uint8Array, keepWal: string, lsn: string): Uint8Array {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const field = (at: number, len: number) => decoder.decode(tar.subarray(at, at + len)).split("\0", 1)[0] ?? "";
  const lsnHex = lsn.split("/")[1] ?? "";
  const lsnOffset = Number.parseInt(lsnHex, 16) % WAL_SEGMENT_BYTES;
  const keepPath = `pg_wal/${keepWal}`;
  const chunks: Uint8Array[] = [];
  let total = 0;

  for (let at = 0; at + TAR_BLOCK <= tar.length; ) {
    const name = field(at, 100);
    if (!name) break;
    const size = Number.parseInt(field(at + 124, 12), 8) || 0;
    const entryLen = TAR_BLOCK + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
    if (at + entryLen > tar.length) break;
    const clean = name.replace(/^\/+|\/+$/g, "");

    if (WAL_FILE_RE.test(clean) && clean !== keepPath) {
      at += entryLen;
      continue;
    }

    if (clean === keepPath && Number.isFinite(lsnOffset) && size > 0) {
      const keepBytes = Math.min(
        size,
        Math.ceil((lsnOffset + WAL_KEEP_HEADROOM_BYTES) / WAL_PAGE_BYTES) * WAL_PAGE_BYTES,
      );
      if (keepBytes < size) {
        const header = new Uint8Array(tar.subarray(at, at + TAR_BLOCK));
        // Write 11-digit octal size + NUL at offset 124..135.
        const octalSize = `${keepBytes.toString(8).padStart(11, "0")}\0`;
        header.set(encoder.encode(octalSize), 124);
        // Recompute standard tar header checksum (checksum field bytes 148..155 treated as spaces).
        header.fill(0x20, 148, 156);
        let sum = 0;
        for (let i = 0; i < TAR_BLOCK; i++) sum += header[i] ?? 0;
        header.set(encoder.encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);

        const paddedDataLen = Math.ceil(keepBytes / TAR_BLOCK) * TAR_BLOCK;
        const dataBlock = new Uint8Array(paddedDataLen);
        dataBlock.set(tar.subarray(at + TAR_BLOCK, at + TAR_BLOCK + keepBytes), 0);
        chunks.push(header, dataBlock);
        total += TAR_BLOCK + paddedDataLen;
        at += entryLen;
        continue;
      }
    }

    chunks.push(tar.subarray(at, at + entryLen));
    total += entryLen;
    at += entryLen;
  }

  const out = new Uint8Array(total + TAR_BLOCK * 2);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function tryClearStaleLock(lockPath: string): void {
  try {
    const stat = statSync(lockPath);
    const ageMs = Date.now() - stat.mtimeMs;
    if (ageMs >= LOCK_STALE_MS) {
      unlinkSync(lockPath);
      return;
    }
    if (ageMs < LOCK_MIN_DEAD_PID_AGE_MS) return;
    const pid = Number.parseInt(readFileSync(lockPath, "utf8").trim(), 10);
    if (!pidAlive(pid)) unlinkSync(lockPath);
  } catch {
    // Another worker released or replaced the lock concurrently.
  }
}

/**
 * Coordinates template builds across parallel test worker processes (`bun test --parallel`) using an atomic
 * `O_CREAT|O_EXCL` lockfile so only one worker migrates the template on a cold runner while peers wait and read it.
 */
async function acquireTemplateLock(lockPath: string, targetFile: string): Promise<boolean> {
  while (!existsSync(targetFile)) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      tryClearStaleLock(lockPath);
      await Bun.sleep(LOCK_POLL_MS);
    }
  }
  return false;
}

async function loadTemplate(): Promise<TemplateEntry[]> {
  const file = templateCachePath();
  if (existsSync(file)) return templateEntries(readFileSync(file));

  const lockPath = `${file}.lock`;
  const acquired = await acquireTemplateLock(lockPath, file);
  if (!acquired) return templateEntries(readFileSync(file));

  try {
    // Re-check after acquiring the lock: the previous holder may have just renamed the file into place.
    if (existsSync(file)) return templateEntries(readFileSync(file));

    const client = new PGlite({ extensions: { vector } });
    await migrateInSteps(drizzlePglite(client, { schema, casing: "snake_case" }), migrationsFolder);
    // Advance to a fresh WAL segment and flush dirty pages so older 16 MB migration WAL segments can be stripped.
    await client.exec("SELECT pg_switch_wal(); CHECKPOINT;");
    const [wal] = (
      await client.query<{ wal: string; lsn: string }>(
        "SELECT pg_walfile_name(pg_current_wal_lsn()) AS wal, pg_current_wal_lsn()::text AS lsn",
      )
    ).rows;
    const dump = await client.dumpDataDir("none");
    await client.close();

    const rawTar = new Uint8Array(await dump.arrayBuffer());
    const tar = wal ? stripDeadWalFromTar(rawTar, wal.wal, wal.lsn) : rawTar;
    // Written beside its final name and moved there: a process starting meanwhile never reads half a file.
    const partial = `${file}.${process.pid}.${crypto.randomUUID()}`;
    writeFileSync(partial, tar);
    renameSync(partial, file);
    return templateEntries(tar);
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      // Already removed.
    }
  }
}

/** What the template depends on: every migration, their journal and the PGlite version this package pins. */
function templateKey(): string {
  const hash = createHash("sha256");
  hash.update("wal-pruned-v1");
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
