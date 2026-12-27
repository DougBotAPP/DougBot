import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { messages, PGlite, type QueryOptions, type Results, type Transaction } from "@electric-sql/pglite";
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

/** Max idle warm PGlite instances retained per test worker process. */
const POOL_MAX = 2;

/**
 * Triggers in the migrated schema that write to another table as a side effect.
 * When a test mutates a trigger's source table, its target tables are marked dirty too so reset clears both.
 */
const TRIGGER_SIDE_EFFECTS: ReadonlyMap<string, readonly string[]> = new Map([["local_apps", ["instance_app_slugs"]]]);

/** Non-internal triggers audited in the migrated schema; an unrecognized trigger disables pooling for safety. */
const KNOWN_TRIGGERS = new Set([
  "audit_log_append_only",
  "connector_connections_fill_tool_prefix",
  "retire_detached_slug",
  "retire_deleted_app_slug",
]);

/** SQL functions that mutate schema, session state, sequences, locks, or notifications even inside SELECT. */
const TAINTING_FUNCTIONS = new Set([
  "pg_advisory_lock",
  "pg_advisory_lock_shared",
  "pg_try_advisory_lock",
  "pg_try_advisory_lock_shared",
  "pg_advisory_unlock",
  "pg_advisory_unlock_shared",
  "pg_advisory_unlock_all",
  "set_config",
  "pg_notify",
  "setval",
  "nextval",
  "dougbot_ensure_message_partitions",
  "agenteschat_ensure_message_partitions",
  "lo_create",
  "lo_import",
  "lo_export",
  "lo_unlink",
  "lo_open",
  "lo_from_bytea",
  "lo_put",
  "pg_create_restore_point",
  "pg_reload_conf",
  "pg_rotate_logfile",
  "dblink",
  "dblink_exec",
]);

const TX_VERBS = new Set(["begin", "commit", "end", "rollback", "savepoint", "release"]);
const DML_VERBS = new Set(["select", "values", "with", "insert", "update", "delete"]);

type SqlToken = { kind: "word" | "quoted" | "punct" | "other"; text: string };

/**
 * Strips SQL comments (`-- ...`, nested block comments) and replaces string literals (`'...'`, `E'...'`,
 * `$tag$...$tag$`) with empty placeholders so subsequent keyword/table scanning never matches user text.
 * Returns `null` on unterminated comments or literals (treated as tainted).
 */
function stripSqlLiteralsAndComments(input: string): string | null {
  let out = "";
  let i = 0;
  const n = input.length;
  while (i < n) {
    const ch = input[i] as string;
    const next = input[i + 1];
    // Line comment
    if (ch === "-" && next === "-") {
      const nl = input.indexOf("\n", i + 2);
      out += " ";
      i = nl === -1 ? n : nl + 1;
      continue;
    }
    // Nested block comment
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (input[i] === "/" && input[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (input[i] === "*" && input[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      if (depth > 0) return null;
      out += " ";
      continue;
    }
    // Escape string literal E'...'
    if ((ch === "E" || ch === "e") && next === "'" && (i === 0 || !/[A-Za-z0-9_$]/.test(input[i - 1] as string))) {
      i += 2;
      let closed = false;
      while (i < n) {
        if (input[i] === "\\") {
          i += 2;
          continue;
        }
        if (input[i] === "'") {
          if (input[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return null;
      out += " '' ";
      continue;
    }
    // Standard single-quoted literal '...'
    if (ch === "'") {
      i++;
      let closed = false;
      while (i < n) {
        if (input[i] === "'") {
          if (input[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return null;
      out += " '' ";
      continue;
    }
    // Dollar-quoted literal $tag$...$tag$ (not positional param $1)
    if (ch === "$") {
      const tagMatch = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(input.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const end = input.indexOf(tag, i + tag.length);
        if (end === -1) return null;
        out += " '' ";
        i = end + tag.length;
        continue;
      }
    }
    // Double-quoted identifier "..." — preserve verbatim
    if (ch === '"') {
      const start = i;
      i++;
      let closed = false;
      while (i < n) {
        if (input[i] === '"') {
          if (input[i + 1] === '"') {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return null;
      out += input.slice(start, i);
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function tokenizeSql(stripped: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  const n = stripped.length;
  while (i < n) {
    const ch = stripped[i] as string;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '"') {
      let end = i + 1;
      let ident = "";
      while (end < n) {
        if (stripped[end] === '"') {
          if (stripped[end + 1] === '"') {
            ident += '"';
            end += 2;
            continue;
          }
          end++;
          break;
        }
        ident += stripped[end];
        end++;
      }
      tokens.push({ kind: "quoted", text: ident });
      i = end;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < n && /[A-Za-z0-9_$]/.test(stripped[end] as string)) end++;
      tokens.push({ kind: "word", text: stripped.slice(i, end).toLowerCase() });
      i = end;
      continue;
    }
    if (ch === ";" || ch === "(" || ch === ")" || ch === "," || ch === ".") {
      tokens.push({ kind: "punct", text: ch });
      i++;
      continue;
    }
    // Positional params, numbers, empty literal placeholders, operators
    let end = i + 1;
    while (end < n && !/[\s;"(),.A-Za-z_]/.test(stripped[end] as string)) end++;
    tokens.push({ kind: "other", text: stripped.slice(i, end) });
    i = end;
  }
  return tokens;
}

function parsePublicTable(tokens: SqlToken[], idx: number, publicTables: ReadonlySet<string>): string | null {
  const first = tokens[idx];
  if (!first || (first.kind !== "word" && first.kind !== "quoted")) return null;
  let table = first.text;
  if (tokens[idx + 1]?.kind === "punct" && tokens[idx + 1]?.text === ".") {
    if (first.text !== "public") return null;
    const second = tokens[idx + 2];
    if (!second || (second.kind !== "word" && second.kind !== "quoted")) return null;
    table = second.text;
  }
  return publicTables.has(table) ? table : null;
}

/**
 * Conservatively classifies a single SQL statement for warm-pool reuse.
 * Returns `true` if the statement is safe (pure read, transaction control, `SET LOCAL`, or DML targeting known
 * `public` tables whose names are recorded in `dirty`). Returns `false` if the instance must be tainted and discarded.
 */
export function inspectPooledSql(statement: string, publicTables: ReadonlySet<string>, dirty: Set<string>): boolean {
  const stripped = stripSqlLiteralsAndComments(statement);
  if (stripped === null) return false;
  const tokens = tokenizeSql(stripped);
  if (tokens.length === 0) return true;

  // Allow at most one trailing semicolon; multi-statement SQL always taints.
  if (tokens.at(-1)?.kind === "punct" && tokens.at(-1)?.text === ";") tokens.pop();
  if (tokens.length === 0) return true;
  for (const tok of tokens) {
    if (tok.kind === "punct" && tok.text === ";") return false;
  }

  let firstIdx = 0;
  while (firstIdx < tokens.length && tokens[firstIdx]?.kind === "punct" && tokens[firstIdx]?.text === "(") firstIdx++;
  const first = tokens[firstIdx];
  if (first?.kind !== "word") return false;
  const verb = first.text;

  if (TX_VERBS.has(verb)) {
    if ((verb === "commit" || verb === "rollback") && tokens[firstIdx + 1]?.text === "prepared") return false;
    return true;
  }
  if (verb === "start") {
    return tokens[firstIdx + 1]?.kind === "word" && tokens[firstIdx + 1]?.text === "transaction";
  }
  if (verb === "set") {
    const scope = tokens[firstIdx + 1];
    return scope?.kind === "word" && (scope.text === "local" || scope.text === "transaction");
  }
  if (verb === "explain") {
    for (let i = firstIdx + 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok?.kind === "word" && (tok.text === "analyze" || tok.text === "analyse")) return false;
    }
    return true;
  }
  if (!DML_VERBS.has(verb)) return false;

  const markDirty = (table: string) => {
    dirty.add(table);
    const extras = TRIGGER_SIDE_EFFECTS.get(table);
    if (extras) for (const extra of extras) dirty.add(extra);
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok?.kind !== "word") continue;

    if (tokens[i + 1]?.kind === "punct" && tokens[i + 1]?.text === "(" && TAINTING_FUNCTIONS.has(tok.text)) {
      return false;
    }
    if (tok.text === "merge") return false;

    if (tok.text === "into") {
      const prev = tokens[i - 1];
      if (!(prev?.kind === "word" && prev.text === "insert")) return false;
      continue;
    }

    if (tok.text === "insert") {
      const intoTok = tokens[i + 1];
      if (!(intoTok?.kind === "word" && intoTok.text === "into")) return false;
      const table = parsePublicTable(tokens, i + 2, publicTables);
      if (!table) return false;
      markDirty(table);
      continue;
    }

    if (tok.text === "update") {
      const prev = tokens[i - 1];
      if (prev?.kind === "word" && (prev.text === "do" || prev.text === "for" || prev.text === "key")) continue;
      let targetIdx = i + 1;
      if (tokens[targetIdx]?.kind === "word" && tokens[targetIdx]?.text === "only") targetIdx++;
      const table = parsePublicTable(tokens, targetIdx, publicTables);
      if (!table) return false;
      markDirty(table);
      continue;
    }

    if (tok.text === "delete") {
      const fromTok = tokens[i + 1];
      if (!(fromTok?.kind === "word" && fromTok.text === "from")) return false;
      let targetIdx = i + 2;
      if (tokens[targetIdx]?.kind === "word" && tokens[targetIdx]?.text === "only") targetIdx++;
      const table = parsePublicTable(tokens, targetIdx, publicTables);
      if (!table) return false;
      markDirty(table);
    }
  }
  return true;
}

interface SchemaCatalog {
  publicTables: ReadonlySet<string>;
  poolSafe: boolean;
}

let cachedCatalog: SchemaCatalog | undefined;

async function catalogFor(client: PGlite): Promise<SchemaCatalog> {
  if (cachedCatalog) return cachedCatalog;
  const [tablesRes, triggersRes] = await Promise.all([
    PGlite.prototype.query.call(client, "SELECT tablename FROM pg_tables WHERE schemaname = 'public'") as Promise<
      Results<{ tablename: string }>
    >,
    PGlite.prototype.query.call(
      client,
      `SELECT t.tgname FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND NOT t.tgisinternal`,
    ) as Promise<Results<{ tgname: string }>>,
  ]);
  const publicTables = new Set(tablesRes.rows.map((r) => r.tablename));
  const poolSafe = triggersRes.rows.every((r) => KNOWN_TRIGGERS.has(r.tgname));
  cachedCatalog = { publicTables, poolSafe };
  return cachedCatalog;
}

function isNonFatalDatabaseError(error: unknown): boolean {
  return error instanceof messages.DatabaseError;
}

/**
 * A `StatementCachePGlite` instrumented for conservative warm-pool reuse in tests.
 * Tracks written `public` tables and taints itself on DDL, session state changes, LISTEN/NOTIFY,
 * multi-statement exec, unrecognized targets, or fatal errors.
 */
class PooledPGlite extends StatementCachePGlite {
  tainted = false;
  readonly dirty = new Set<string>();
  catalog: SchemaCatalog = { publicTables: new Set(), poolSafe: false };
  #tracking = false;
  #internalDepth = 0;

  enableTracking(catalog: SchemaCatalog) {
    this.catalog = catalog;
    this.tainted = false;
    this.dirty.clear();
    this.#tracking = true;
  }

  inspect(statement: string) {
    if (!this.#tracking || this.tainted) return;
    if (!this.catalog.poolSafe || !inspectPooledSql(statement, this.catalog.publicTables, this.dirty)) {
      this.tainted = true;
    }
  }

  override async query<T>(query: string, params?: unknown[], options?: QueryOptions): Promise<Results<T>> {
    this.inspect(query);
    this.#internalDepth++;
    try {
      return await super.query<T>(query, params, options);
    } catch (error) {
      if (this.#tracking && !isNonFatalDatabaseError(error)) this.tainted = true;
      throw error;
    } finally {
      this.#internalDepth--;
    }
  }

  override async exec(query: string, options?: QueryOptions): Promise<Results[]> {
    this.inspect(query);
    this.#internalDepth++;
    try {
      return await super.exec(query, options);
    } catch (error) {
      if (this.#tracking && !isNonFatalDatabaseError(error)) this.tainted = true;
      throw error;
    } finally {
      this.#internalDepth--;
    }
  }

  override transaction<T>(callback: (tx: Transaction) => Promise<T>): Promise<T> {
    this.#internalDepth++;
    return super
      .transaction((tx) => {
        const wrappedTx = Object.create(tx, {
          query: {
            value: async <R>(q: string, p?: unknown[], o?: QueryOptions) => {
              this.inspect(q);
              this.#internalDepth++;
              try {
                return await tx.query<R>(q, p, o);
              } catch (error) {
                if (this.#tracking && !isNonFatalDatabaseError(error)) this.tainted = true;
                throw error;
              } finally {
                this.#internalDepth--;
              }
            },
          },
          exec: {
            value: async (q: string, o?: QueryOptions) => {
              this.inspect(q);
              this.#internalDepth++;
              try {
                return await tx.exec(q, o);
              } catch (error) {
                if (this.#tracking && !isNonFatalDatabaseError(error)) this.tainted = true;
                throw error;
              } finally {
                this.#internalDepth--;
              }
            },
          },
          listen: {
            value: (...args: Parameters<Transaction["listen"]>) => {
              if (this.#tracking) this.tainted = true;
              return tx.listen(...args);
            },
          },
        }) as Transaction;
        return callback(wrappedTx);
      })
      .finally(() => {
        this.#internalDepth--;
      });
  }

  override listen(
    channel: string,
    callback: (payload: string) => void,
    tx?: Transaction,
  ): Promise<() => Promise<void>> {
    if (this.#tracking) this.tainted = true;
    return super.listen(channel, callback, tx);
  }

  override execProtocol(
    message: Uint8Array,
    options?: Parameters<PGlite["execProtocol"]>[1],
  ): ReturnType<PGlite["execProtocol"]> {
    if (this.#tracking && this.#internalDepth === 0) this.tainted = true;
    return super.execProtocol(message, options);
  }

  override execProtocolRaw(
    message: Uint8Array,
    options?: Parameters<PGlite["execProtocolRaw"]>[1],
  ): ReturnType<PGlite["execProtocolRaw"]> {
    if (this.#tracking && this.#internalDepth === 0) this.tainted = true;
    return super.execProtocolRaw(message, options);
  }

  override execProtocolStream(
    message: Uint8Array,
    options?: Parameters<PGlite["execProtocolStream"]>[1],
  ): ReturnType<PGlite["execProtocolStream"]> {
    if (this.#tracking && this.#internalDepth === 0) this.tainted = true;
    return super.execProtocolStream(message, options);
  }

  /**
   * Resets a clean instance for warm-pool reuse without invalidating kept prepared statements:
   * rolls back any open/aborted transaction and deletes all rows from dirtied tables under
   * `session_replication_role = replica` (bypassing FK checks and append-only triggers).
   */
  async resetForPool(): Promise<boolean> {
    if (this.tainted || this.closed || !this.catalog.poolSafe) return false;
    this.#internalDepth++;
    try {
      // Clear any unclosed or aborted explicit transaction left by a test.
      await PGlite.prototype.exec.call(this, "ROLLBACK", { onNotice: () => {} });
      if (this.dirty.size > 0) {
        const names = [...this.dirty];
        const quoted = names.map((table) => `"public"."${table.replaceAll('"', '""')}"`);
        const literals = names.map((table) => `'${table.replaceAll("'", "''")}'`).join(", ");
        const deletes = quoted.map((table) => `DELETE FROM ${table};`);
        const batch = `SET session_replication_role = replica;\n${deletes.join("\n")}\nSET session_replication_role = origin;`;
        await PGlite.prototype.exec.call(this, batch, { onNotice: () => {} });
        // Reclaim dead tuples and truncate empty heap pages back to 0 so subsequent tests observe fresh-table
        // insertion-order `ctid` layout even on unordered `SELECT *` queries (and zero WASM heap bloat across shards).
        await PGlite.prototype.exec.call(this, `VACUUM ${quoted.join(", ")};`, { onNotice: () => {} });
        // Restore fresh-table planner stats (`reltuples = -1`, empty `pg_statistic`) on dirtied tables and any
        // child partitions so Postgres plans queries identically to a freshly migrated database (preventing
        // `reltuples = 0` Nested Loop re-evaluation of volatile subqueries such as `gen_random_uuid()`).
        await PGlite.prototype.exec.call(
          this,
          `SELECT pg_clear_relation_stats('public', c.relname)
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
             AND (c.relname IN (${literals}) OR c.oid IN (
               SELECT i.inhrelid FROM pg_inherits i
               JOIN pg_class p ON p.oid = i.inhparent
               JOIN pg_namespace pn ON pn.oid = p.relnamespace
               WHERE pn.nspname = 'public' AND p.relname IN (${literals})
             ));`,
          { onNotice: () => {} },
        );
        this.dirty.clear();
      }
      return true;
    } catch {
      this.tainted = true;
      return false;
    } finally {
      this.#internalDepth--;
    }
  }
}

const warmPool: PooledPGlite[] = [];
let exitHookRegistered = false;

/**
 * PGlite's Emscripten runtime arms a 10 s `setitimer` timeout (`__emscripten_timeout`) that stays ref'd while an
 * instance lives in the warm pool, which would otherwise prevent standalone scripts from reaching `beforeExit`.
 * Unreffing only Emscripten's timer lets idle pooled instances drain cleanly on `beforeExit` without affecting
 * any test or application timers.
 */
function unrefEmscriptenTimers() {
  const orig = globalThis.setTimeout;
  const wrapped = ((fn: unknown, delay?: number, ...args: unknown[]) => {
    const handle = (orig as (...a: unknown[]) => unknown)(fn, delay, ...args);
    if (
      typeof fn === "function" &&
      fn.length === 0 &&
      typeof handle === "object" &&
      handle !== null &&
      "unref" in handle &&
      typeof (handle as { unref?: unknown }).unref === "function" &&
      Function.prototype.toString.call(fn).includes("__emscripten_timeout")
    ) {
      (handle as { unref(): void }).unref();
    }
    return handle;
  }) as typeof setTimeout;
  Object.assign(wrapped, orig);
  globalThis.setTimeout = wrapped;
}

function registerPoolCleanup() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  unrefEmscriptenTimers();
  process.once("beforeExit", () => {
    void drainPglitePool();
  });
}

/** Closes and empties all idle pooled PGlite instances in this worker process. */
export async function drainPglitePool(): Promise<void> {
  const idle = warmPool.splice(0);
  await Promise.all(idle.map((client) => (client.closed ? Promise.resolve() : client.close().catch(() => {}))));
}

function poolEnabled(): boolean {
  return process.env.DOUGBOT_PGLITE_POOL !== "0";
}

/**
 * Per-lease guard wrapping a `PooledPGlite` so a leaked promise from a closed test cannot
 * mutate the next test's data if the underlying instance was returned to the warm pool.
 */
function createLeaseClient(client: PooledPGlite): { lease: PGlite; revoke: () => void } {
  let active = true;
  const assertOpen = () => {
    if (!active) throw new Error("PGlite is closed");
  };
  const lease = Object.create(client, {
    query: {
      value: async <T>(q: string, p?: unknown[], o?: QueryOptions) => {
        assertOpen();
        return client.query<T>(q, p, o);
      },
    },
    exec: {
      value: async (q: string, o?: QueryOptions) => {
        assertOpen();
        return client.exec(q, o);
      },
    },
    transaction: {
      value: async <T>(cb: (tx: Transaction) => Promise<T>) => {
        assertOpen();
        return client.transaction(cb);
      },
    },
    listen: {
      value: async (channel: string, cb: (payload: string) => void, tx?: Transaction) => {
        assertOpen();
        return client.listen(channel, cb, tx);
      },
    },
    close: {
      value: () => {
        active = false;
        client.tainted = true;
        return client.close();
      },
    },
  }) as PGlite;
  return {
    lease,
    revoke: () => {
      active = false;
    },
  };
}

/**
 * Fresh database with all migrations applied, for tests.
 *
 * - Default: in-memory PGlite (with pgvector) inside the test process; nothing to install.
 *   Clean instances are reset and reused from a small per-worker warm pool (`DOUGBOT_PGLITE_POOL=0` disables).
 * - With `TEST_DATABASE_URL` set: a throw-away database on a real PostgreSQL
 *   server, copied per call from a migrated template and dropped on close (docs/adr/0003-testing-with-pglite.md).
 *
 * `pglite` is exposed for tests that exercise LISTEN/NOTIFY directly.
 */
export async function createTestDatabase(): Promise<{ db: Database; close: () => Promise<void>; pglite?: PGlite }> {
  const serverUrl = process.env.TEST_DATABASE_URL;
  if (serverUrl) return createOnServer(serverUrl);

  const usePool = poolEnabled();
  let client: PooledPGlite | undefined;
  if (usePool) {
    registerPoolCleanup();
    while (warmPool.length > 0 && !client) {
      const candidate = warmPool.pop();
      if (candidate && !candidate.closed && !candidate.tainted) client = candidate;
    }
  }
  if (!client) {
    // The built-in database's engine (`openPglite`): PGlite keeping its statements.
    client = new PooledPGlite({ extensions: { vector }, fs: new TemplateFS(await migratedTemplate()) });
    if (usePool) {
      await client.waitReady;
      client.enableTracking(await catalogFor(client));
    }
  }

  const { lease, revoke } = createLeaseClient(client);
  const db = drizzlePglite(lease, { schema, casing: "snake_case", logger: testLogger });
  const opened = trackOpen();
  let closing: Promise<void> | undefined;
  const release = async () => {
    revoke();
    try {
      if (usePool && warmPool.length < POOL_MAX && (await client.resetForPool())) {
        if (warmPool.length < POOL_MAX) {
          warmPool.push(client);
          return;
        }
      }
      if (!client.closed) await client.close();
    } finally {
      closed(opened);
    }
  };
  return {
    db: db as unknown as Database,
    close: () => (closing ??= release()),
    pglite: lease,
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
