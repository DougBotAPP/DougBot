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
 * - Default: pooled in-memory PGlite (with pgvector) reset per test via `ROLLBACK TO SAVEPOINT` (~0.6ms vs ~300ms boot),
 *   transparently translating transactions, `now()`/`CURRENT_TIMESTAMP`, `SET LOCAL`, failed top-level statements, and
 *   auto-escaping non-transactional commands (`LISTEN`/`NOTIFY`, `VACUUM`, `CONCURRENTLY`, `ADD VALUE`).
 * - With `TEST_DATABASE_URL` set: a throw-away database on a real PostgreSQL
 *   server, copied per call from a migrated template and dropped on close (docs/adr/0003-testing-with-pglite.md).
 * - With `options.isolated` or `TEST_PGLITE_POOL=0`: a fresh disposable PGlite instance.
 *
 * `pglite` is exposed for tests that exercise LISTEN/NOTIFY directly.
 */
export async function createTestDatabase(options?: {
  isolated?: boolean;
}): Promise<{ db: Database; close: () => Promise<void>; pglite?: PGlite }> {
  const serverUrl = process.env.TEST_DATABASE_URL;
  if (serverUrl) return createOnServer(serverUrl);

  if (options?.isolated || process.env.TEST_PGLITE_POOL === "0") {
    return createIsolatedPglite();
  }

  let slot = savepointPool.find((s) => !s.inUse);
  if (!slot) {
    const client = new StatementCachePGlite({ extensions: { vector }, fs: new TemplateFS(await migratedTemplate()) });
    slot = await initSavepointSlot(client, "__test_root");
    savepointPool.push(slot);
  } else {
    slot.inUse = true;
    slot.depth = 0;
    slot.txStack = [];
    slot.txTail = Promise.resolve();
    slot.lastMessageMs = 0;
  }

  const proxy = createSavepointProxy(slot);
  const db = drizzlePglite(proxy, { schema, casing: "snake_case", logger: testLogger });
  const opened = trackOpen();
  let closing: Promise<void> | undefined;
  const activeSlot = slot;
  return {
    db: db as unknown as Database,
    close: () =>
      (closing ??= releasePooledSlot(activeSlot, savepointPool, MAX_IDLE_EMPTY).finally(() => closed(opened))),
    pglite: proxy,
  };
}

/**
 * Pooled pre-seeded database snapshot keyed by `key` (e.g. engine default `setup()`): runs `seed(db)` once per worker
 * slot, takes a savepoint, and resets back to it via `ROLLBACK TO SAVEPOINT` (~0.6ms) on each test's `close()`.
 * Falls back cleanly to a fresh database + `seed(db)` under `TEST_DATABASE_URL` or `TEST_PGLITE_POOL=0`.
 */
export async function acquireSeededTestDatabase<T>(
  key: string,
  seed: (db: Database) => Promise<T>,
): Promise<{ db: Database; seedData: T; close: () => Promise<void>; pglite?: PGlite }> {
  const serverUrl = process.env.TEST_DATABASE_URL;
  if (serverUrl) {
    const base = await createOnServer(serverUrl);
    try {
      const seedData = await seed(base.db);
      return { ...base, seedData };
    } catch (error) {
      await base.close().catch(() => {});
      throw error;
    }
  }
  if (process.env.TEST_PGLITE_POOL === "0") {
    const base = await createIsolatedPglite();
    try {
      const seedData = await seed(base.db);
      return { ...base, seedData };
    } catch (error) {
      await base.close().catch(() => {});
      throw error;
    }
  }

  let list = seededPools.get(key);
  if (!list) {
    list = [];
    seededPools.set(key, list);
  }
  let entry = list.find((e) => !e.slot.inUse) as SeededSlot<T> | undefined;
  if (!entry) {
    const client = new StatementCachePGlite({ extensions: { vector }, fs: new TemplateFS(await migratedTemplate()) });
    const slot = await initSavepointSlot(client, "__test_root");
    try {
      const seedProxy = createSavepointProxy(slot);
      const seedDb = drizzlePglite(seedProxy, { schema, casing: "snake_case", logger: testLogger });
      const seedData = await seed(seedDb as unknown as Database);
      if (slot.tainted || !slot.inOuterTx) {
        // Seeding used an autocommit-only command; hand back this one-shot database without pooling.
        const opened = trackOpen();
        let closing: Promise<void> | undefined;
        return {
          db: seedDb as unknown as Database,
          seedData,
          pglite: seedProxy,
          close: () => (closing ??= client.close().finally(() => closed(opened))),
        };
      }
      // Single-statement calls preserve StatementCachePGlite's prepared statement cache.
      await client.exec("SAVEPOINT __seeded_root");
      await client.exec("SAVEPOINT __ok");
      slot.savepointName = "__seeded_root";
      slot.depth = 0;
      slot.txStack = [];
      slot.txTail = Promise.resolve();
      slot.lastMessageMs = 0;
      entry = { slot, seedData };
      list.push(entry);
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
  } else {
    entry.slot.inUse = true;
    entry.slot.depth = 0;
    entry.slot.txStack = [];
    entry.slot.txTail = Promise.resolve();
    entry.slot.lastMessageMs = 0;
  }

  const active = entry;
  const proxy = createSavepointProxy(active.slot);
  const db = drizzlePglite(proxy, { schema, casing: "snake_case", logger: testLogger });
  const opened = trackOpen();
  let closing: Promise<void> | undefined;
  return {
    db: db as unknown as Database,
    seedData: active.seedData,
    pglite: proxy,
    close: () => (closing ??= releaseSeededSlot(active, list, MAX_IDLE_SEEDED_PER_KEY).finally(() => closed(opened))),
  };
}

async function createIsolatedPglite(): Promise<{ db: Database; close: () => Promise<void>; pglite: PGlite }> {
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

interface TxFrame {
  savedLocals: Map<string, string>;
  readOnly: boolean;
}

interface PooledPGlite {
  client: StatementCachePGlite;
  inUse: boolean;
  inOuterTx: boolean;
  depth: number;
  txStack: TxFrame[];
  tainted: boolean;
  txTail: Promise<void>;
  savepointName: string;
  lastMessageMs: number;
}

interface SeededSlot<T> {
  slot: PooledPGlite;
  seedData: T;
}

const MAX_IDLE_EMPTY = 2;
const MAX_IDLE_SEEDED_PER_KEY = 2;
const savepointPool: PooledPGlite[] = [];
const seededPools = new Map<string, SeededSlot<unknown>[]>();

async function releasePooledSlot(slot: PooledPGlite, pool: PooledPGlite[], maxIdle: number): Promise<void> {
  const idleCount = pool.filter((s) => s !== slot && !s.inUse).length;
  if (slot.tainted || !slot.inOuterTx || idleCount >= maxIdle) {
    const idx = pool.indexOf(slot);
    if (idx >= 0) pool.splice(idx, 1);
    await slot.client.close().catch(() => {});
    return;
  }
  try {
    await slot.txTail.catch(() => {});
    // Single-statement calls keep StatementCachePGlite's prepared statement cache warm across tests.
    await slot.client.exec(`ROLLBACK TO SAVEPOINT ${slot.savepointName}`);
    await slot.client.exec("SAVEPOINT __ok");
    slot.depth = 0;
    slot.txStack = [];
    slot.txTail = Promise.resolve();
    slot.lastMessageMs = 0;
    slot.inUse = false;
  } catch {
    const idx = pool.indexOf(slot);
    if (idx >= 0) pool.splice(idx, 1);
    await slot.client.close().catch(() => {});
  }
}

async function releaseSeededSlot(
  entry: SeededSlot<unknown>,
  pool: SeededSlot<unknown>[],
  maxIdle: number,
): Promise<void> {
  const { slot } = entry;
  const idleCount = pool.filter((e) => e !== entry && !e.slot.inUse).length;
  if (slot.tainted || !slot.inOuterTx || idleCount >= maxIdle) {
    const idx = pool.indexOf(entry);
    if (idx >= 0) pool.splice(idx, 1);
    await slot.client.close().catch(() => {});
    return;
  }
  try {
    await slot.txTail.catch(() => {});
    await slot.client.exec(`ROLLBACK TO SAVEPOINT ${slot.savepointName}`);
    await slot.client.exec("SAVEPOINT __ok");
    slot.depth = 0;
    slot.txStack = [];
    slot.txTail = Promise.resolve();
    slot.lastMessageMs = 0;
    slot.inUse = false;
  } catch {
    const idx = pool.indexOf(entry);
    if (idx >= 0) pool.splice(idx, 1);
    await slot.client.close().catch(() => {});
  }
}

async function initSavepointSlot(client: StatementCachePGlite, savepointName: string): Promise<PooledPGlite> {
  // Inside an outer transaction, PostgreSQL's `now()` and `CURRENT_TIMESTAMP` return `transaction_timestamp()` (frozen
  // at `BEGIN`). Route column defaults and rewritten `now()` calls through `public.__test_now()`, which returns
  // `clock_timestamp()` for top-level autocommit statements and a fixed per-transaction timestamp (`app.test_tx_now`)
  // inside `db.transaction(...)`, matching PostgreSQL's real `transaction_timestamp()` semantics exactly.
  await client.exec(`
    CREATE OR REPLACE FUNCTION public.__test_now() RETURNS timestamptz
    LANGUAGE sql VOLATILE AS $$
      SELECT CASE COALESCE(current_setting('app.test_tx_now', true), '')
        WHEN 'native' THEN now()
        WHEN '' THEN clock_timestamp()
        ELSE current_setting('app.test_tx_now', true)::timestamptz
      END
    $$;
  `);
  await client.exec(`
    DO $$
    DECLARE r record;
    BEGIN
      FOR r IN
        SELECT n.nspname, c.relname, a.attname, pg_get_expr(d.adbin, d.adrelid) AS expr
        FROM pg_attrdef d
        JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
        JOIN pg_class c ON c.oid = d.adrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p')
          AND pg_get_expr(d.adbin, d.adrelid) ~* '(\\mnow\\(\\)|\\mcurrent_timestamp\\M)'
      LOOP
        EXECUTE format(
          'ALTER TABLE %I.%I ALTER COLUMN %I SET DEFAULT %s',
          r.nspname, r.relname, r.attname,
          regexp_replace(r.expr, '(\\mnow\\(\\)|\\mcurrent_timestamp\\M)', 'public.__test_now()', 'gi')
        );
      END LOOP;
    END $$;
  `);
  await client.exec("BEGIN");
  await client.exec(`SAVEPOINT ${savepointName}`);
  await client.exec("SAVEPOINT __ok");
  return {
    client,
    inUse: true,
    inOuterTx: true,
    depth: 0,
    txStack: [],
    tainted: false,
    txTail: Promise.resolve(),
    savepointName,
    lastMessageMs: 0,
  };
}

/** Commands that cannot run inside an uncommitted outer transaction or require real autocommit delivery / xid visibility. */
const NEEDS_AUTOCOMMIT =
  /\b(?:vacuum|concurrently|add\s+value|listen|unlisten|notify|pg_notify|discard|operator_events|pg_current_snapshot|pg_snapshot_xmin|pg_current_xact_id)\b/i;
/** Session-level state changes, DDL, or advisory locks that must prevent reusing the pooled slot. */
const TAINTS_SLOT =
  /\b(?:set\s+session|set\s+role|reset\s+all|alter\s+system|alter\s+database|create\s+database|drop\s+database|pg_advisory_(?:try_)?(?:xact_)?lock|set\s+constraints|(?:create|alter|drop)\s+(?:temp\s+|temporary\s+|unlogged\s+|or\s+replace\s+|unique\s+|materialized\s+)?(?:table|index|view|trigger|function|procedure|type|extension|schema|sequence|policy|rule|domain))\b/i;
const PURE_SELECT = /^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|\()*(?:select|with|values|table)\b/i;
const WRITE_HINT = /\b(?:insert|update|delete|merge|copy|nextval|setval|into|pg_advisory|set_config)\b/i;
const IS_MESSAGE_INSERT =
  /^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*(?:with\b[\s\S]*?)?insert\s+into\s+(?:"?public"?\.)?"?messages"?\b/i;
const SET_LOCAL_RE = /^\s*set\s+local\s+([a-z_][a-z0-9_.]*)\s*(?:=|\bto\b)/i;
const SET_CONFIG_LOCAL_RE = /\bset_config\s*\(\s*'([a-z_][a-z0-9_.]*)'\s*,[^,]+,\s*true\s*\)/gi;
const SET_TRANSACTION_RE = /^\s*set\s+(?:local\s+)?transaction\b/i;
const READ_ONLY_TX_RE = /\bread\s+only\b/i;
const READ_WRITE_TX_RE = /\bread\s+write\b/i;
const QUOTED_OR_COMMENT = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"/g;
const HAS_NOW = /\b(?:now\s*\(|current_timestamp\b)/i;
const NOW_OR_LITERAL = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|\bnow\s*\(\s*\)|\bcurrent_timestamp\b/gi;

function rewriteNow(q: string): string {
  if (!HAS_NOW.test(q) || q.includes("$$")) return q;
  return q.replace(NOW_OR_LITERAL, (m) =>
    m[0] === "'" || m.startsWith("--") || m.startsWith("/*") ? m : "public.__test_now()",
  );
}

function isPureRead(q: string): boolean {
  const stripped = q.replace(QUOTED_OR_COMMENT, " ");
  return PURE_SELECT.test(q) && !WRITE_HINT.test(stripped) && !stripped.includes(";");
}

function createSavepointProxy(slot: PooledPGlite): PGlite {
  const raw = slot.client;
  const origQuery = raw.query.bind(raw);
  const origExec = raw.exec.bind(raw);

  const runExclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = slot.txTail.then(fn, fn);
    slot.txTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const escapeOuterTx = async () => {
    slot.tainted = true;
    if (slot.inOuterTx && slot.depth === 0) {
      slot.inOuterTx = false;
      await origExec("COMMIT");
      await origQuery("select set_config('app.test_tx_now', 'native', false)");
    }
  };

  const advanceOk = async () => {
    if (slot.inOuterTx && slot.depth === 0) {
      await origExec("RELEASE SAVEPOINT __ok");
      await origExec("SAVEPOINT __ok");
    }
  };

  const rollbackOk = async () => {
    if (slot.inOuterTx && slot.depth === 0) {
      await origExec("ROLLBACK TO SAVEPOINT __ok").catch(() => {
        slot.tainted = true;
      });
    }
  };

  const spaceMessageInsert = async (q: string) => {
    // Emscripten WASM `clock_timestamp()` has 1ms resolution; keep back-to-back message inserts in distinct ms
    // using monotonic `performance.now()` (never frozen by `setSystemTime()`).
    if (slot.inOuterTx && IS_MESSAGE_INSERT.test(q)) {
      let nowMs = Math.floor(performance.now());
      let tries = 0;
      while (nowMs <= slot.lastMessageMs && tries++ < 5) {
        await new Promise((r) => setTimeout(r, 1));
        nowMs = Math.floor(performance.now());
      }
      slot.lastMessageMs = nowMs;
    }
  };

  /** Executes a single `query` or `exec` call, tracking `SET LOCAL` restores and `READ ONLY` when inside a savepoint. */
  const runSql = async (
    kind: "query" | "exec",
    q: string,
    params: unknown[] | undefined,
    opts: unknown,
    savedLocals: Map<string, string> | null,
    txState: { readOnly: boolean } | null = null,
  ): Promise<unknown> => {
    const trimmed = q.trim().replace(/;+$/, "").trim();
    const upper = trimmed.toUpperCase();
    const stackFrame = slot.txStack.at(-1) ?? null;
    const activeSavedLocals = savedLocals ?? stackFrame?.savedLocals ?? null;
    const activeTxState = txState ?? stackFrame ?? null;

    if (slot.inOuterTx) {
      if (upper === "BEGIN" || upper.startsWith("BEGIN ") || upper === "START TRANSACTION") {
        const sp = `__sp_${++slot.depth}`;
        slot.txStack.push({
          savedLocals: new Map(),
          readOnly: READ_ONLY_TX_RE.test(trimmed),
        });
        await origExec(`SAVEPOINT ${sp}`);
        if (slot.depth === 1) {
          await origQuery("select set_config('app.test_tx_now', clock_timestamp()::text, true)");
        }
        return kind === "query" ? { rows: [], fields: [], affectedRows: 0 } : [];
      }
      if (upper === "COMMIT" || upper === "END" || upper === "COMMIT TRANSACTION" || upper === "END TRANSACTION") {
        if (slot.depth > 0) {
          const sp = `__sp_${slot.depth--}`;
          const frame = slot.txStack.pop();
          await origExec(`RELEASE SAVEPOINT ${sp}`);
          if (frame && frame.savedLocals.size > 0) {
            await restoreLocals(frame.savedLocals);
          }
          if (slot.depth === 0) {
            await origQuery("select set_config('app.test_tx_now', '', true)");
            await advanceOk();
          }
        }
        return kind === "query" ? { rows: [], fields: [], affectedRows: 0 } : [];
      }
      if (upper === "ROLLBACK" || upper === "ABORT" || upper === "ROLLBACK TRANSACTION") {
        if (slot.depth > 0) {
          const sp = `__sp_${slot.depth--}`;
          slot.txStack.pop();
          await origExec(`ROLLBACK TO SAVEPOINT ${sp}`);
          await origExec(`RELEASE SAVEPOINT ${sp}`);
          if (slot.depth === 0) {
            await origQuery("select set_config('app.test_tx_now', '', true)");
          }
        }
        return kind === "query" ? { rows: [], fields: [], affectedRows: 0 } : [];
      }
      if (SET_TRANSACTION_RE.test(trimmed)) {
        // Inside the single-connection savepoint wrapper every transaction is already serialized; Postgres rejects
        // `SET TRANSACTION` (25001) after outer-tx queries, so emulate `READ ONLY` in JS and treat isolation as a no-op.
        if (activeTxState) {
          if (READ_ONLY_TX_RE.test(trimmed)) activeTxState.readOnly = true;
          else if (READ_WRITE_TX_RE.test(trimmed)) activeTxState.readOnly = false;
        }
        return kind === "query" ? { rows: [], fields: [], affectedRows: 0 } : [];
      }
      if (NEEDS_AUTOCOMMIT.test(trimmed)) {
        await escapeOuterTx();
      } else if (TAINTS_SLOT.test(trimmed)) {
        slot.tainted = true;
      }
    }

    if (activeTxState?.readOnly && !isPureRead(trimmed) && !/^set\b|^show\b|^explain\b/i.test(trimmed)) {
      const err = Object.assign(new Error("cannot execute write statement in a read-only transaction"), {
        code: "25006",
      });
      throw err;
    }

    if (activeSavedLocals && slot.inOuterTx) {
      const localParams: string[] = [];
      const setLocal = SET_LOCAL_RE.exec(trimmed);
      if (setLocal?.[1]) localParams.push(setLocal[1].toLowerCase());
      for (const m of trimmed.matchAll(SET_CONFIG_LOCAL_RE)) {
        if (m[1]) localParams.push(m[1].toLowerCase());
      }
      for (const param of localParams) {
        if (param === "app.test_tx_now" || activeSavedLocals.has(param)) continue;
        const prev = await origQuery<{ v: string }>("select current_setting($1, true) as v", [param]).catch(() => null);
        if (prev?.rows[0]?.v !== undefined && prev.rows[0].v !== null) {
          activeSavedLocals.set(param, prev.rows[0].v);
        }
      }
    }

    await spaceMessageInsert(q);
    const rewritten = slot.inOuterTx ? rewriteNow(q) : q;

    const atTopLevel = slot.inOuterTx && slot.depth === 0;
    try {
      const res =
        kind === "query"
          ? await origQuery(rewritten, params as never, opts as never)
          : await origExec(rewritten, opts as never);
      if (atTopLevel && !isPureRead(rewritten)) {
        await advanceOk();
      }
      return res;
    } catch (err) {
      if (atTopLevel) await rollbackOk();
      throw err;
    }
  };

  const restoreLocals = async (savedLocals: Map<string, string>) => {
    for (const [param, value] of savedLocals) {
      await origQuery("select set_config($1, $2, true)", [param, value]).catch(() => {
        slot.tainted = true;
      });
    }
  };

  const runSavepointTx = async (cb: (tx: unknown) => Promise<unknown>): Promise<unknown> => {
    if (!slot.inOuterTx) return raw.transaction(cb as never);
    const sp = `__sp_${++slot.depth}`;
    const isOutermostTx = slot.depth === 1;
    const savedLocals = new Map<string, string>();
    const txState = { readOnly: false };
    let rolledBack = false;
    let closedTx = false;
    await origExec(`SAVEPOINT ${sp}`);
    if (isOutermostTx) {
      await origQuery("select set_config('app.test_tx_now', clock_timestamp()::text, true)");
    }

    const childProxy: unknown = new Proxy(raw, {
      get(target, prop) {
        if (prop === "closed") return closedTx;
        if (prop === "rollback") {
          return async () => {
            if (rolledBack || closedTx) return;
            rolledBack = true;
            await origExec(`ROLLBACK TO SAVEPOINT ${sp}`);
            await origExec(`RELEASE SAVEPOINT ${sp}`);
            if (isOutermostTx) {
              await origQuery("select set_config('app.test_tx_now', '', true)");
            }
            closedTx = true;
          };
        }
        if (prop === "query") {
          return (q: string, params?: unknown[], opts?: unknown) =>
            runSql("query", q, params, opts, savedLocals, txState);
        }
        if (prop === "exec") {
          return (q: string, opts?: unknown) => runSql("exec", q, undefined, opts, savedLocals, txState);
        }
        if (prop === "transaction") {
          return (innerCb: (tx: unknown) => Promise<unknown>) => runSavepointTx(innerCb);
        }
        if (prop === "listen" || prop === "unlisten") {
          slot.tainted = true;
        }
        const val = Reflect.get(target, prop, target);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    try {
      const res = await cb(childProxy);
      if (!rolledBack) {
        await origExec(`RELEASE SAVEPOINT ${sp}`);
        if (isOutermostTx && slot.inOuterTx) {
          await origQuery("select set_config('app.test_tx_now', '', true)");
        }
        if (savedLocals.size > 0) await restoreLocals(savedLocals);
      }
      closedTx = true;
      slot.depth--;
      if (slot.depth === 0 && slot.inOuterTx && !rolledBack) {
        await advanceOk();
      }
      return res;
    } catch (err) {
      closedTx = true;
      if (!rolledBack) {
        await origExec(`ROLLBACK TO SAVEPOINT ${sp}`).catch(() => {
          slot.tainted = true;
        });
        await origExec(`RELEASE SAVEPOINT ${sp}`).catch(() => {
          slot.tainted = true;
        });
        if (isOutermostTx && slot.inOuterTx) {
          await origQuery("select set_config('app.test_tx_now', '', true)").catch(() => {
            slot.tainted = true;
          });
        }
      }
      slot.depth--;
      throw err;
    }
  };

  const proxy = new Proxy(raw, {
    get(target, prop) {
      if (prop === "query") {
        return (q: string, params?: unknown[], opts?: unknown) =>
          runExclusive(() => runSql("query", q, params, opts, null));
      }
      if (prop === "exec") {
        return (q: string, opts?: unknown) => runExclusive(() => runSql("exec", q, undefined, opts, null));
      }
      if (prop === "transaction") {
        return (cb: (tx: unknown) => Promise<unknown>) => runExclusive(() => runSavepointTx(cb));
      }
      if (prop === "listen") {
        return (...args: unknown[]) =>
          runExclusive(async () => {
            await escapeOuterTx();
            return (raw.listen as (...a: unknown[]) => unknown)(...args);
          });
      }
      if (prop === "unlisten") {
        return (...args: unknown[]) =>
          runExclusive(async () => {
            await escapeOuterTx();
            return (raw.unlisten as (...a: unknown[]) => unknown)(...args);
          });
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
  return proxy as unknown as PGlite;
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
