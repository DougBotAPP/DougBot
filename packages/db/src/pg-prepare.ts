import type postgres from "postgres";

/**
 * Maximum distinct prepared statement signatures auto-prepared per postgres.js pool.
 *
 * postgres.js stores prepared statements in a per-connection map without eviction. Bounding the set of distinct
 * signatures admitted per pool guarantees both Postgres backend memory (`pg_prepared_statements`) and driver cache
 * memory stay strictly bounded regardless of dynamic SQL traffic; any shape beyond this cap runs with `prepare: false`.
 */
export const MAX_PREPARED_SHAPES = 512;

/** Parameter count above which a query stays unprepared (avoids caching large bulk inserts or parameter lists). */
export const MAX_PREPARED_PARAMS = 64;

/** SQL string length above which a query stays unprepared. */
export const MAX_PREPARED_QUERY_LENGTH = 16_384;

/** Maximum placeholders inside a single `IN ($1, ..., $N)` list before skipping it as a variable-arity shape. */
export const MAX_IN_LIST_PARAMS = 8;

const DML_KEYWORDS = new Set(["select", "insert", "update", "delete", "with", "values"]);
const FALSY_FLAGS = new Set(["false", "0", "off", "no", "disable"]);
const TRUTHY_OR_BARE_FLAGS = new Set(["", "true", "1", "on", "yes"]);
const POOLER_HINT_PARAMS = new Set(["pgbouncer", "pool_mode", "no_prepare"]);

const HAS_VALUES_WORD = /\bvalues\b/i;
const LARGE_IN_LIST = new RegExp(
  String.raw`\bin\s*\(\s*\$\d+(?:::[a-z_][a-z0-9_[\]]*)?(?:\s*,\s*\$\d+(?:::[a-z_][a-z0-9_[\]]*)?){${MAX_IN_LIST_PARAMS},}\s*\)`,
  "i",
);

const wrappedClients = new WeakMap<object, AutoPrepareHandle>();

export interface UnsafeQueryOptionsLike {
  prepare?: boolean;
  simple?: boolean;
}

export interface AutoPrepareOptions {
  /** Connection URL, checked for `?prepare=false`, `?pgbouncer=true`, `?pool_mode=transaction`, etc. */
  url?: string;
  /** Override the per-pool prepared shape cap (defaults to `MAX_PREPARED_SHAPES`). */
  maxShapes?: number;
}

export interface AutoPrepareHandle {
  /** Whether auto-prepare wrapping is active on this client. */
  readonly enabled: boolean;
  /** Number of distinct auto-prepared statement signatures admitted by this pool so far. */
  readonly preparedShapeCount: () => number;
}

/**
 * Extracts query parameters from a Postgres connection URL, including multi-host URLs
 * (`postgres://u:p@h1:5432,h2:5432/db?pgbouncer=true`) that WHATWG `new URL()` rejects.
 */
function urlSearchParams(url?: string): URLSearchParams | null {
  if (!url) return null;
  try {
    return new URL(url).searchParams;
  } catch {
    const q = url.indexOf("?");
    if (q === -1) return null;
    const hash = url.indexOf("#", q + 1);
    const query = hash === -1 ? url.slice(q + 1) : url.slice(q + 1, hash);
    return query.length > 0 ? new URLSearchParams(query) : null;
  }
}

/**
 * Whether prepared statements are opted out via the connection URL (`?prepare=false`, `?pgbouncer=true`,
 * `?pool_mode=transaction`, `?no_prepare=true`) or via `client.options.prepare` (including `PGPREPARE=false`).
 */
export function isPrepareDisabled(url?: string, clientPrepare?: unknown): boolean {
  if (clientPrepare === false) return true;
  if (typeof clientPrepare === "string" && FALSY_FLAGS.has(clientPrepare.trim().toLowerCase())) return true;
  const searchParams = urlSearchParams(url);
  if (!searchParams) return false;
  for (const [rawKey, rawValue] of searchParams) {
    const key = rawKey.toLowerCase();
    const value = rawValue.trim().toLowerCase();
    if (key === "prepare" && FALSY_FLAGS.has(value)) return true;
    if (key === "no_prepare" && TRUTHY_OR_BARE_FLAGS.has(value)) return true;
    if (key === "pgbouncer" && TRUTHY_OR_BARE_FLAGS.has(value)) return true;
    if (key === "pool_mode" && (value === "transaction" || value === "statement")) return true;
  }
  return false;
}

/**
 * Decides whether a `client.unsafe(query, params, opts)` call should be upgraded from `{ prepare: false }` to
 * `{ prepare: true }` so postgres.js caches the prepared statement, avoids the extra `Parse+Describe+Flush` RTT,
 * enables wire pipelining (`max_pipeline`), and lets Postgres reuse generic plans.
 *
 * Only parameterized single-statement DML (`SELECT`, `INSERT`, `UPDATE`, `DELETE`, `WITH`, `VALUES`) explicitly
 * sent with `{ prepare: false }` (as Drizzle does for non-`.prepare()` queries) is eligible. Non-parameterized
 * queries already use Simple Query (1 RTT, pipelined), and DDL, multi-statement SQL, semicolons, oversized queries,
 * large `IN (...)` lists, and multi-row `VALUES (...), (...)` batches are left untouched.
 */
export function shouldAutoPrepare(
  query: string,
  params: readonly unknown[] | undefined,
  opts: UnsafeQueryOptionsLike | undefined,
): boolean {
  if (opts?.prepare !== false || opts.simple === true) return false;
  if (!Array.isArray(params) || params.length === 0 || params.length > MAX_PREPARED_PARAMS) return false;
  if (typeof query !== "string" || query.length === 0 || query.length > MAX_PREPARED_QUERY_LENGTH) return false;
  if (query.includes(";")) return false;
  if (!DML_KEYWORDS.has(firstSqlKeyword(query))) return false;
  if (LARGE_IN_LIST.test(query)) return false;
  if (HAS_VALUES_WORD.test(query) && hasMultiRowValues(query)) return false;
  return true;
}

/**
 * Computes the signature key matching postgres.js's `types + string` prepared-statement cache key so the pool-wide
 * shape cap accurately bounds the maximum number of entries in `connection.statements` and `pg_prepared_statements`.
 */
export function statementSignature(query: string, params: readonly unknown[]): string {
  let prefix = "";
  for (let i = 0; i < params.length; i++) {
    if (i > 0) prefix += ",";
    prefix += inferParamType(params[i]);
  }
  return `${prefix}\0${query}`;
}

/**
 * Wraps a postgres.js client's `unsafe`, `begin` (including nested `savepoint`), and `reserve` methods in place so
 * Drizzle's parameterized DML queries automatically use named prepared statements and wire pipelining, up to a
 * strict per-pool cap of distinct signatures (`MAX_PREPARED_SHAPES`).
 *
 * When prepared statements are disabled by URL (`?prepare=false`, `?pgbouncer=true`, `?pool_mode=transaction`) or
 * `client.options.prepare` (including `PGPREPARE=false`), `unsafe`/`begin`/`reserve` are left completely untouched.
 */
export function enableAutoPrepare(client: postgres.Sql, options: AutoPrepareOptions = {}): AutoPrepareHandle {
  stripPoolerConnectionParams(client, options.url);
  if (isPrepareDisabled(options.url, client.options?.prepare)) {
    // postgres.js reads `PGPREPARE=false` as the truthy string `"false"`; normalize to `false` so tagged queries
    // also honor the opt-out while leaving `unsafe`/`begin`/`reserve` completely untouched.
    if (client.options && client.options.prepare !== false) {
      (client.options as { prepare: boolean }).prepare = false;
    }
    return { enabled: false, preparedShapeCount: () => 0 };
  }
  const existing = wrappedClients.get(client);
  if (existing) return existing;

  const maxShapes = Math.max(0, options.maxShapes ?? MAX_PREPARED_SHAPES);
  const preparedShapes = new Set<string>();

  const wrapUnsafe = <T extends { unsafe: postgres.Sql["unsafe"] }>(target: T): T => {
    const origUnsafe = target.unsafe;
    const wrappedUnsafe = ((
      query: string,
      params?: readonly unknown[] | UnsafeQueryOptionsLike,
      opts?: UnsafeQueryOptionsLike,
    ) => {
      if (
        Array.isArray(params) &&
        shouldAutoPrepare(query, params, opts) &&
        admitShape(preparedShapes, maxShapes, statementSignature(query, params))
      ) {
        return origUnsafe.call(
          target,
          query,
          params as postgres.ParameterOrJSON<never>[],
          { ...opts, prepare: true } as postgres.UnsafeQueryOptions,
        );
      }
      if (opts !== undefined) {
        return origUnsafe.call(
          target,
          query,
          params as postgres.ParameterOrJSON<never>[],
          opts as postgres.UnsafeQueryOptions,
        );
      }
      if (params !== undefined) {
        return (origUnsafe as (q: string, p: unknown) => unknown).call(target, query, params);
      }
      return origUnsafe.call(target, query);
    }) as postgres.Sql["unsafe"];
    target.unsafe = wrappedUnsafe;
    return target;
  };

  const wrapTx = <T extends postgres.TransactionSql>(tx: T): T => {
    wrapUnsafe(tx);
    const origSavepoint = tx.savepoint as ((...args: unknown[]) => unknown) | undefined;
    if (typeof origSavepoint === "function") {
      tx.savepoint = ((...args: unknown[]) => {
        if (typeof args[0] === "function") {
          const fn = args[0] as (sp: postgres.TransactionSql) => unknown;
          return origSavepoint.call(tx, (sp: postgres.TransactionSql) => fn(wrapTx(sp)));
        }
        if (typeof args[1] === "function") {
          const fn = args[1] as (sp: postgres.TransactionSql) => unknown;
          return origSavepoint.call(tx, args[0] as string, (sp: postgres.TransactionSql) => fn(wrapTx(sp)));
        }
        return origSavepoint.apply(tx, args);
      }) as typeof tx.savepoint;
    }
    return tx;
  };

  wrapUnsafe(client);
  hardenRetrySerializers(client);

  const origBegin = client.begin as ((...args: unknown[]) => unknown) | undefined;
  if (typeof origBegin === "function") {
    client.begin = ((...args: unknown[]) => {
      if (typeof args[0] === "function") {
        const fn = args[0] as (tx: postgres.TransactionSql) => unknown;
        return origBegin.call(client, (tx: postgres.TransactionSql) => fn(wrapTx(tx)));
      }
      if (typeof args[1] === "function") {
        const fn = args[1] as (tx: postgres.TransactionSql) => unknown;
        return origBegin.call(client, args[0] as string, (tx: postgres.TransactionSql) => fn(wrapTx(tx)));
      }
      return origBegin.apply(client, args);
    }) as typeof client.begin;
  }

  const origReserve = client.reserve;
  if (typeof origReserve === "function") {
    client.reserve = (async () => {
      const reserved = await origReserve.call(client);
      wrapUnsafe(reserved);
      return reserved;
    }) as typeof client.reserve;
  }

  const handle: AutoPrepareHandle = {
    enabled: true,
    preparedShapeCount: () => preparedShapes.size,
  };
  wrappedClients.set(client, handle);
  return handle;
}

/**
 * Removes pooler-only URL query hints (`pgbouncer`, `pool_mode`, `no_prepare`, or non-lowercase `PREPARE`) that
 * postgres.js copies into `options.connection` as startup parameters; Postgres rejects unknown startup GUCs on connect.
 */
export function stripPoolerConnectionParams(client: postgres.Sql, url?: string): void {
  const connection = client.options?.connection;
  if (!connection) return;
  const searchParams = urlSearchParams(url);
  if (!searchParams) return;
  for (const [rawKey] of searchParams) {
    const lower = rawKey.toLowerCase();
    if (POOLER_HINT_PARAMS.has(lower) || (lower === "prepare" && rawKey !== "prepare")) {
      delete connection[rawKey];
    }
  }
}

function admitShape(shapes: Set<string>, maxShapes: number, signature: string): boolean {
  if (shapes.has(signature)) return true;
  if (shapes.size >= maxShapes) return false;
  shapes.add(signature);
  return true;
}

const BYTEA_HEX_LITERAL = /^\\x[0-9a-f]*$/i;

/**
 * postgres.js mutates `q.parameters[i]` in place inside `Bind` and reuses `q.parameters` when retrying after `0A000`
 * ("cached plan must not change result type") or `26000` ("prepared statement does not exist"). Its default `boolean`
 * (`16`) serializer turns `'t'` into `'f'` on a second pass, and `bytea` (`17`) double-hex-encodes `'\\x...'`. Making
 * both idempotent keeps plan-invalidation retries lossless.
 */
function hardenRetrySerializers(client: postgres.Sql): void {
  const serializers = client.options?.serializers;
  if (!serializers) return;
  serializers[16] = (value: unknown) => (value === true || value === "t" ? "t" : "f");
  const serializeBytea = serializers[17];
  if (serializeBytea) {
    serializers[17] = (value: unknown) =>
      typeof value === "string" && BYTEA_HEX_LITERAL.test(value) ? value : serializeBytea(value);
  }
}

function firstIsString(value: unknown): number {
  if (Array.isArray(value)) return firstIsString(value[0]);
  return typeof value === "string" ? 1009 : 0;
}

function inferParamType(value: unknown): number {
  if (
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) !== Object.prototype &&
    typeof (value as { type?: unknown }).type === "number" &&
    "value" in value
  ) {
    const param = value as { type: number; value: unknown; array?: Record<number, number> };
    if (param.array) {
      return param.array[param.type || inferParamType(param.value)] || param.type || firstIsString(param.value);
    }
    return param.type;
  }
  if (value instanceof Date) return 1184;
  if (value instanceof Uint8Array) return 17;
  if (value === true || value === false) return 16;
  if (typeof value === "bigint") return 20;
  if (Array.isArray(value)) return value.length > 0 ? inferParamType(value[0]) : 0;
  return 0;
}

function isIdentChar(ch: number): boolean {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch === 95;
}

function skipWhitespaceAndComments(query: string, start: number, allowOpenParen: boolean): number {
  const len = query.length;
  let i = start;
  while (i < len) {
    const ch = query.charCodeAt(i);
    if (ch <= 32 || (allowOpenParen && ch === 40)) {
      i++;
      continue;
    }
    if (ch === 45 && query.charCodeAt(i + 1) === 45) {
      const nl = query.indexOf("\n", i + 2);
      if (nl === -1) return len;
      i = nl + 1;
      continue;
    }
    if (ch === 47 && query.charCodeAt(i + 1) === 42) {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        const c = query.charCodeAt(i);
        if (c === 47 && query.charCodeAt(i + 1) === 42) {
          depth++;
          i += 2;
        } else if (c === 42 && query.charCodeAt(i + 1) === 47) {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      if (depth > 0) return -1;
      continue;
    }
    break;
  }
  return i;
}

function firstSqlKeyword(query: string): string {
  const start = skipWhitespaceAndComments(query, 0, true);
  if (start < 0 || start >= query.length) return "";
  let i = start;
  while (i < query.length && isIdentChar(query.charCodeAt(i))) i++;
  return start === i ? "" : query.slice(start, i).toLowerCase();
}

function skipQuotedOrComment(query: string, i: number): number {
  const len = query.length;
  const ch = query.charCodeAt(i);
  if (ch === 39) {
    // Single-quoted string literal (handle '' and backslash escape when prefixed with E/e).
    const prev = i > 0 ? query.charCodeAt(i - 1) : 0;
    const prev2 = i > 1 ? query.charCodeAt(i - 2) : 0;
    const isEscapeString = (prev === 69 || prev === 101) && (i === 1 || !isIdentChar(prev2));
    i++;
    while (i < len) {
      const c = query.charCodeAt(i);
      if (isEscapeString && c === 92) {
        i += 2;
        continue;
      }
      if (c === 39) {
        if (query.charCodeAt(i + 1) === 39) {
          i += 2;
          continue;
        }
        return i + 1;
      }
      i++;
    }
    return len;
  }
  if (ch === 34) {
    // Double-quoted identifier (handle "").
    i++;
    while (i < len) {
      if (query.charCodeAt(i) === 34) {
        if (query.charCodeAt(i + 1) === 34) {
          i += 2;
          continue;
        }
        return i + 1;
      }
      i++;
    }
    return len;
  }
  if ((ch === 45 && query.charCodeAt(i + 1) === 45) || (ch === 47 && query.charCodeAt(i + 1) === 42)) {
    const next = skipWhitespaceAndComments(query, i, false);
    return next < 0 ? len : next;
  }
  return i;
}

/**
 * Returns true if `query` contains a multi-row `VALUES (...), (...)` clause outside quotes/comments.
 * Single-row `VALUES ($1, ...)` (even with nested function calls or subqueries) returns false.
 */
function hasMultiRowValues(query: string): boolean {
  const len = query.length;
  let i = 0;
  while (i < len) {
    const skipped = skipQuotedOrComment(query, i);
    if (skipped !== i) {
      i = skipped;
      continue;
    }
    const ch = query.charCodeAt(i);
    if (isIdentChar(ch)) {
      const start = i;
      while (i < len && isIdentChar(query.charCodeAt(i))) i++;
      if (i - start === 6 && query.slice(start, i).toLowerCase() === "values") {
        const open = skipWhitespaceAndComments(query, i, false);
        if (open >= 0 && open < len && query.charCodeAt(open) === 40) {
          let depth = 1;
          let j = open + 1;
          while (j < len && depth > 0) {
            const s = skipQuotedOrComment(query, j);
            if (s !== j) {
              j = s;
              continue;
            }
            const c = query.charCodeAt(j);
            if (c === 40) depth++;
            else if (c === 41) depth--;
            j++;
          }
          if (depth === 0) {
            const afterTuple = skipWhitespaceAndComments(query, j, false);
            if (afterTuple >= 0 && afterTuple < len && query.charCodeAt(afterTuple) === 44) {
              const afterComma = skipWhitespaceAndComments(query, afterTuple + 1, false);
              if (afterComma >= 0 && afterComma < len && query.charCodeAt(afterComma) === 40) {
                return true;
              }
            }
            i = j;
            continue;
          }
        }
      }
      continue;
    }
    i++;
  }
  return false;
}
