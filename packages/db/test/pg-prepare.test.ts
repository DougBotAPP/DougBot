import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import net from "node:net";
import { PGlite } from "@electric-sql/pglite";
import { eq, inArray, sql } from "drizzle-orm";
import { boolean, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import postgres from "postgres";
import { createDatabase, rowsOf } from "../src/client";
import {
  enableAutoPrepare,
  isPrepareDisabled,
  MAX_IN_LIST_PARAMS,
  MAX_PREPARED_PARAMS,
  MAX_PREPARED_QUERY_LENGTH,
  MAX_PREPARED_SHAPES,
  shouldAutoPrepare,
  statementSignature,
} from "../src/pg-prepare";

const server = process.env.TEST_DATABASE_URL;

describe("isPrepareDisabled", () => {
  test("detects URL opt-out flags for PgBouncer, multi-host URLs, and explicit prepare=false", () => {
    expect(isPrepareDisabled("postgres://u:p@127.0.0.1:5432/db")).toBe(false);
    expect(isPrepareDisabled("postgres://u:p@127.0.0.1:5432/db?sslmode=require&jit=on")).toBe(false);
    expect(isPrepareDisabled("postgres://u:p@127.0.0.1:5432/db?prepare=true")).toBe(false);
    expect(isPrepareDisabled("postgres://u:p@127.0.0.1:5432/db?pgbouncer=false")).toBe(false);
    expect(isPrepareDisabled("postgres://u:p@127.0.0.1:5432/db?pool_mode=session")).toBe(false);
    expect(isPrepareDisabled("postgres://u:p@h1:5432,h2:5432/db?sslmode=require")).toBe(false);

    for (const url of [
      "postgres://u:p@127.0.0.1:5432/db?prepare=false",
      "postgres://u:p@127.0.0.1:5432/db?prepare=0",
      "postgres://u:p@127.0.0.1:5432/db?prepare=off",
      "postgres://u:p@127.0.0.1:5432/db?prepare=no",
      "postgres://u:p@127.0.0.1:5432/db?prepare=disable",
      "postgres://u:p@127.0.0.1:5432/db?PREPARE=FALSE",
      "postgres://u:p@127.0.0.1:5432/db?pgbouncer=true",
      "postgres://u:p@127.0.0.1:5432/db?pgbouncer=1",
      "postgres://u:p@127.0.0.1:5432/db?pgbouncer=on",
      "postgres://u:p@127.0.0.1:5432/db?pgbouncer",
      "postgres://u:p@127.0.0.1:5432/db?pool_mode=transaction",
      "postgres://u:p@127.0.0.1:5432/db?pool_mode=statement",
      "postgres://u:p@127.0.0.1:5432/db?no_prepare=true",
      "postgres://u:p@h1:5432,h2:5432/db?prepare=false",
      "postgres://u:p@h1:5432,h2:5432/db?pgbouncer=true",
      "postgres:///db?pool_mode=transaction#frag",
    ]) {
      expect(isPrepareDisabled(url)).toBe(true);
    }
  });

  test("honors client.options.prepare false or falsy strings (e.g. PGPREPARE=false)", () => {
    expect(isPrepareDisabled("postgres://u:p@127.0.0.1:5432/db", false)).toBe(true);
    expect(isPrepareDisabled("postgres://u:p@127.0.0.1:5432/db", "false")).toBe(true);
    expect(isPrepareDisabled("postgres://u:p@127.0.0.1:5432/db", "0")).toBe(true);
    expect(isPrepareDisabled("postgres://u:p@127.0.0.1:5432/db", "off")).toBe(true);
    expect(isPrepareDisabled("postgres://u:p@127.0.0.1:5432/db", true)).toBe(false);
    expect(isPrepareDisabled("not-a-valid-url", true)).toBe(false);
  });
});

describe("shouldAutoPrepare", () => {
  const drizzleOpts = { prepare: false };

  test("allows parameterized single-statement DML sent with { prepare: false }", () => {
    const allowed: [string, unknown[]][] = [
      ['select "id", "name" from "users" where "id" = $1', ["u1"]],
      ['  \n\t SELECT * FROM "users" WHERE "id" = $1', ["u1"]],
      ["-- comment\nselect id from users where id = $1", ["u1"]],
      ["/* nested /* comment */ ok */ select id from users where id = $1", ["u1"]],
      ["(select id from a where x = $1) union all (select id from b where y = $2)", [1, 2]],
      ['insert into "t" ("a", "b") values ($1, $2) returning "a"', [1, "x"]],
      ['insert into "t" ("a", "values") values ($1, coalesce($2, (select 1))) on conflict do nothing', [1, 2]],
      ["select * from t where body = 'values (1), (2)' and id = $1", [1]],
      ['update "t" set "name" = $1 where "id" = $2', ["new", 1]],
      ['delete from "t" where "id" = $1', [1]],
      ["with c as (select id from t where org_id = $1) select * from c", ["o1"]],
      ["values ($1, $2)", [1, 2]],
      // Fixed small IN lists (<= MAX_IN_LIST_PARAMS) stay eligible.
      [
        `select id from t where status in (${Array.from({ length: MAX_IN_LIST_PARAMS }, (_, i) => `$${i + 1}`).join(", ")})`,
        Array(MAX_IN_LIST_PARAMS).fill("a"),
      ],
    ];
    for (const [query, params] of allowed) {
      expect(shouldAutoPrepare(query, params, drizzleOpts)).toBe(true);
    }
  });

  test("rejects calls without { prepare: false }, simple mode, empty params, or oversized inputs", () => {
    expect(shouldAutoPrepare("select $1", [1], undefined)).toBe(false);
    expect(shouldAutoPrepare("select $1", [1], {})).toBe(false);
    expect(shouldAutoPrepare("select $1", [1], { prepare: true })).toBe(false);
    expect(shouldAutoPrepare("select $1", [1], { prepare: false, simple: true })).toBe(false);
    expect(shouldAutoPrepare("select 1", [], drizzleOpts)).toBe(false);
    expect(shouldAutoPrepare("select 1", undefined, drizzleOpts)).toBe(false);
    expect(shouldAutoPrepare("", [1], drizzleOpts)).toBe(false);
    expect(shouldAutoPrepare("select $1", Array(MAX_PREPARED_PARAMS + 1).fill(1), drizzleOpts)).toBe(false);
    expect(shouldAutoPrepare(`select ${"a".repeat(MAX_PREPARED_QUERY_LENGTH)} where id = $1`, [1], drizzleOpts)).toBe(
      false,
    );
  });

  test("rejects DDL, transaction/session control, semicolons, and unclosed comments", () => {
    const rejected = [
      "create table foo (id int default $1)",
      "alter table foo alter column x set default $1",
      "drop table if exists foo -- $1",
      "truncate table foo -- $1",
      "set local statement_timeout = $1",
      "reset all -- $1",
      "show work_mem -- $1",
      "begin -- $1",
      "commit -- $1",
      "rollback -- $1",
      "savepoint s1 -- $1",
      "do $$ begin perform $1; end $$",
      "copy t from stdin -- $1",
      "explain select * from t where id = $1",
      "vacuum analyze t -- $1",
      "deallocate all -- $1",
      "select id from t where id = $1;",
      "select id from t where id = $1; drop table t",
      "select 'a;b' from t where id = $1",
      "/* unclosed comment select id from t where id = $1",
      "  -- comment only without newline",
    ];
    for (const query of rejected) {
      expect(shouldAutoPrepare(query, [1], drizzleOpts)).toBe(false);
    }
  });

  test("rejects variable-arity large IN lists and multi-row VALUES batches", () => {
    const overIn = Array.from({ length: MAX_IN_LIST_PARAMS + 1 }, (_, i) => `$${i + 1}`).join(", ");
    expect(
      shouldAutoPrepare(`select id from t where id in (${overIn})`, Array(MAX_IN_LIST_PARAMS + 1).fill(1), drizzleOpts),
    ).toBe(false);
    expect(
      shouldAutoPrepare(
        `select id from t where id not in (${Array.from({ length: MAX_IN_LIST_PARAMS + 1 }, (_, i) => `$${i + 1}::uuid`).join(", ")})`,
        Array(MAX_IN_LIST_PARAMS + 1).fill("u"),
        drizzleOpts,
      ),
    ).toBe(false);
    expect(shouldAutoPrepare("insert into t (a, b) values ($1, $2), ($3, $4)", [1, 2, 3, 4], drizzleOpts)).toBe(false);
    expect(
      shouldAutoPrepare("insert into t (a, b) values ($1, coalesce($2, $3)), ($4, $5)", [1, 2, 3, 4, 5], drizzleOpts),
    ).toBe(false);
    expect(shouldAutoPrepare("values ($1, $2), ($3, $4)", [1, 2, 3, 4], drizzleOpts)).toBe(false);
    expect(
      shouldAutoPrepare("with v(a, b) as (values ($1, $2), ($3, $4)) select * from v", [1, 2, 3, 4], drizzleOpts),
    ).toBe(false);
  });

  test("statementSignature distinguishes inferred postgres.js parameter types", () => {
    const q = "select * from t where active = $1 and at = $2";
    expect(statementSignature(q, [true, new Date(0)])).toBe(`16,1184\0${q}`);
    expect(statementSignature(q, [null, null])).toBe(`0,0\0${q}`);
    expect(statementSignature(q, [true, new Date(0)])).not.toBe(statementSignature(q, [null, new Date(0)]));
  });
});

describe("enableAutoPrepare wrapper unit behavior", () => {
  test("wraps unsafe, begin, nested savepoint, reserve, is idempotent, and enforces strict maxShapes cap", async () => {
    const recorded: { query: string; params?: unknown[]; opts?: unknown }[] = [];
    const makeFakeSql = () => {
      const fn = (() => {}) as unknown as postgres.Sql & {
        savepoint?: (...args: unknown[]) => unknown;
      };
      fn.options = {
        prepare: true,
        connection: { jit: "off" },
        serializers: {},
      } as unknown as postgres.ParsedOptions;
      fn.unsafe = ((query: string, params?: unknown, opts?: unknown) => {
        recorded.push({ query, params: Array.isArray(params) ? params : undefined, opts });
        return Promise.resolve([]);
      }) as unknown as postgres.Sql["unsafe"];
      fn.begin = (async (...args: unknown[]) => {
        const cb = (typeof args[0] === "function" ? args[0] : args[1]) as (tx: unknown) => unknown;
        const tx = makeFakeSql();
        tx.savepoint = async (...spArgs: unknown[]) => {
          const spCb = (typeof spArgs[0] === "function" ? spArgs[0] : spArgs[1]) as (sp: unknown) => unknown;
          const sp = makeFakeSql();
          sp.savepoint = tx.savepoint;
          return spCb(sp);
        };
        return cb(tx);
      }) as unknown as postgres.Sql["begin"];
      fn.reserve = (async () => makeFakeSql()) as unknown as postgres.Sql["reserve"];
      return fn;
    };

    const fake = makeFakeSql();
    const handle = enableAutoPrepare(fake, { maxShapes: 3 });
    const handleAgain = enableAutoPrepare(fake, { maxShapes: 3 });
    expect(handle.enabled).toBe(true);
    expect(handleAgain).toBe(handle);

    // 1) Top-level unsafe
    await fake.unsafe("select 1 where $1 = 1", [1], { prepare: false });
    // 2) Inside begin()
    await fake.begin(async (tx) => {
      await tx.unsafe("select 2 where $1 = 2", [2], { prepare: false });
      // 3) Inside nested savepoint()
      await tx.savepoint("nested", async (sp) => {
        await sp.unsafe("select 3 where $1 = 3", [3], { prepare: false });
        // 4) Past cap (maxShapes = 3): stays prepare: false
        await sp.unsafe("select 4 where $1 = 4", [4], { prepare: false });
      });
    });
    // 5) Re-running an already-admitted shape stays prepare: true even when cap is full, including on reserve()
    const reserved = await fake.reserve();
    await reserved.unsafe("select 1 where $1 = 1", [99], { prepare: false });
    await reserved.unsafe("select 5 where $1 = 5", [5], { prepare: false });

    expect(handle.preparedShapeCount()).toBe(3);
    expect(handleAgain.preparedShapeCount()).toBe(3);
    expect(recorded.map((r) => (r.opts as { prepare?: boolean })?.prepare)).toEqual([
      true,
      true,
      true,
      false,
      true,
      false,
    ]);
  });

  test("leaves client completely untouched when opted out via URL, options.prepare=false, or PGPREPARE=false", async () => {
    const raw = postgres("postgres://u:p@127.0.0.1:1/x", { max: 1, prepare: false });
    const origUnsafe = raw.unsafe;
    const origBegin = raw.begin;
    const origReserve = raw.reserve;
    const rawHandle = enableAutoPrepare(raw);
    expect(rawHandle.enabled).toBe(false);
    expect(raw.unsafe).toBe(origUnsafe);
    expect(raw.begin).toBe(origBegin);
    expect(raw.reserve).toBe(origReserve);

    const plain = createDatabase({ url: "postgres://u:p@127.0.0.1:1/x?prepare=false", poolMax: 1 });
    const upper = createDatabase({ url: "postgres://u:p@127.0.0.1:1/x?PREPARE=FALSE", poolMax: 1 });
    const pgb = createDatabase({ url: "postgres://u:p@127.0.0.1:1/x?pgbouncer=true", poolMax: 1 });
    const txPool = createDatabase({ url: "postgres://u:p@127.0.0.1:1/x?pool_mode=transaction", poolMax: 1 });
    const multi = createDatabase({ url: "postgres://u:p@h1:1,h2:1/x?pgbouncer=true", poolMax: 1 });
    const listen = pgb.listenClient?.();

    const prevEnv = process.env.PGPREPARE;
    process.env.PGPREPARE = "false";
    const envOptOut = createDatabase({ url: "postgres://u:p@127.0.0.1:1/x", poolMax: 1 });
    if (prevEnv === undefined) delete process.env.PGPREPARE;
    else process.env.PGPREPARE = prevEnv;

    try {
      expect(plain.client?.options.prepare).toBe(false);
      expect(upper.client?.options.prepare).toBe(false);
      expect(pgb.client?.options.prepare).toBe(false);
      expect(txPool.client?.options.prepare).toBe(false);
      expect(multi.client?.options.prepare).toBe(false);
      expect(listen?.options.prepare).toBe(false);
      expect(envOptOut.client?.options.prepare).toBe(false);

      // Pooler-only hints and mixed-case PREPARE must never leak into StartupMessage connection parameters.
      expect("PREPARE" in (upper.client?.options.connection ?? {})).toBe(false);
      expect("pgbouncer" in (pgb.client?.options.connection ?? {})).toBe(false);
      expect("pgbouncer" in (listen?.options.connection ?? {})).toBe(false);
      expect("pool_mode" in (txPool.client?.options.connection ?? {})).toBe(false);
      expect("pgbouncer" in (multi.client?.options.connection ?? {})).toBe(false);
      expect(pgb.client?.options.connection).toMatchObject({ jit: "off" });
    } finally {
      await Promise.all([
        raw.end({ timeout: 5 }),
        plain.close(),
        upper.close(),
        pgb.close(),
        txPool.close(),
        multi.close(),
        listen?.end({ timeout: 5 }),
        envOptOut.close(),
      ]);
    }
  });
});

// --- Local TCP Postgres v3 wire proxy backed by real PGlite (PostgreSQL 18.3) ---
// Exercises real postgres@3.4.9 wire frames + Drizzle without requiring an external PostgreSQL server.
interface WireCounters {
  P: number;
  D: number;
  H: number;
  B: number;
  E: number;
  S: number;
  Q: number;
}

function makeStartupReply(pid: number): Buffer {
  const parts: Buffer[] = [];
  const auth = Buffer.alloc(9);
  auth[0] = 0x52;
  auth.writeInt32BE(8, 1);
  auth.writeInt32BE(0, 5);
  parts.push(auth);
  for (const [k, v] of [
    ["server_version", "18.3"],
    ["client_encoding", "UTF8"],
    ["server_encoding", "UTF8"],
    ["DateStyle", "ISO, MDY"],
    ["TimeZone", "UTC"],
    ["standard_conforming_strings", "on"],
  ]) {
    const kb = Buffer.from(`${k}\0`, "utf8");
    const vb = Buffer.from(`${v}\0`, "utf8");
    const buf = Buffer.alloc(5 + kb.length + vb.length);
    buf[0] = 0x53;
    buf.writeInt32BE(4 + kb.length + vb.length, 1);
    kb.copy(buf, 5);
    vb.copy(buf, 5 + kb.length);
    parts.push(buf);
  }
  const key = Buffer.alloc(13);
  key[0] = 0x4b;
  key.writeInt32BE(12, 1);
  key.writeInt32BE(pid, 5);
  key.writeInt32BE(42, 9);
  parts.push(key);
  const ready = Buffer.alloc(6);
  ready[0] = 0x5a;
  ready.writeInt32BE(5, 1);
  ready[5] = 0x49;
  parts.push(ready);
  return Buffer.concat(parts);
}

/**
 * In single-user mode, PGlite emits a ReadyForQuery (`Z`) on an extended-protocol error AND another `Z` on the
 * trailing `Sync`. Real PostgreSQL skips to `Sync` and emits one `Z`. Collapse the extra `Z` so wire framing matches
 * a real PostgreSQL 18 server during `0A000` / `26000` retries and query errors.
 */
function normalizePgliteErrorSync(raw: Uint8Array): Buffer {
  const b = Buffer.from(raw);
  const frames: { t: string; buf: Buffer }[] = [];
  let i = 0;
  while (i + 5 <= b.length) {
    const t = String.fromCharCode(b[i] as number);
    const l = b.readInt32BE(i + 1);
    frames.push({ t, buf: b.subarray(i, i + 1 + l) });
    i += 1 + l;
  }
  if (frames.some((f) => f.t === "E") && frames.filter((f) => f.t === "Z").length > 1) {
    return Buffer.concat(frames.filter((f, idx) => !(f.t === "Z" && idx < frames.length - 1)).map((f) => f.buf));
  }
  return b;
}

async function startLocalPgProxy(pg: PGlite) {
  await pg.waitReady;
  let frames: WireCounters = { P: 0, D: 0, H: 0, B: 0, E: 0, S: 0, Q: 0 };
  const sockets = new Set<net.Socket>();
  let pidSeq = 2000;

  const tcp = net.createServer((socket) => {
    sockets.add(socket);
    socket.setNoDelay(true);
    const pid = pidSeq++;
    let started = false;
    let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let chain = Promise.resolve();

    socket.on("data", (chunk: Buffer) => {
      chain = chain
        .then(async () => {
          buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
          if (!started) {
            if (buf.length < 8) return;
            const len = buf.readInt32BE(0);
            if (buf.length < len) return;
            const code = buf.readInt32BE(4);
            buf = buf.subarray(len);
            if (code === 80877103) {
              socket.write("N");
              return;
            }
            started = true;
            socket.write(makeStartupReply(pid));
          }

          const units: Buffer[] = [];
          let cur: Buffer[] = [];
          while (buf.length >= 5) {
            const type = String.fromCharCode(buf[0] as number);
            const len = buf.readInt32BE(1);
            if (buf.length < 1 + len) break;
            const msg = Buffer.from(buf.subarray(0, 1 + len));
            buf = buf.subarray(1 + len);
            if (type === "X") {
              socket.end();
              return;
            }
            if (type in frames) frames[type as keyof WireCounters]++;
            cur.push(msg);
            if (type === "S" || type === "H" || type === "Q") {
              units.push(Buffer.concat(cur));
              cur = [];
            }
          }
          if (cur.length > 0) units.push(Buffer.concat(cur));

          for (const unit of units) {
            const res = await pg.execProtocolRaw(unit);
            if (res.length > 0 && !socket.destroyed) socket.write(normalizePgliteErrorSync(res));
          }
        })
        .catch(() => {
          socket.destroy();
        });
    });

    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", resolve));
  const { port } = tcp.address() as net.AddressInfo;

  return {
    port,
    get frames() {
      return { ...frames };
    },
    resetFrames() {
      frames = { P: 0, D: 0, H: 0, B: 0, E: 0, S: 0, Q: 0 };
    },
    dropConnections() {
      for (const s of sockets) s.destroy();
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => tcp.close(() => resolve()));
    },
  };
}

const items = pgTable("pg_prep_items", {
  id: uuid("id").primaryKey(),
  name: text("name").notNull(),
  active: boolean("active").notNull(),
  count: integer("count").notNull(),
  meta: jsonb("meta").$type<Record<string, unknown>>(),
  tags: text("tags").array().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
});

describe("postgres.js + Drizzle auto-prepare over PG18 wire protocol", () => {
  let pg: PGlite;
  let proxy: Awaited<ReturnType<typeof startLocalPgProxy>>;

  beforeAll(async () => {
    pg = new PGlite();
    await pg.exec(`
      create table pg_prep_items (
        id uuid primary key,
        name text not null,
        active boolean not null,
        count int not null,
        meta jsonb,
        tags text[] not null,
        created_at timestamptz not null
      );
      create table pg_prep_evo (
        id int primary key,
        active boolean not null,
        raw bytea not null,
        label text not null
      );
      insert into pg_prep_evo values
        (1, true, decode('deadbeef', 'hex'), 'first'),
        (2, false, decode('001122', 'hex'), 'second');
    `);
    proxy = await startLocalPgProxy(pg);
  });

  afterAll(async () => {
    await proxy.close();
    await pg.close();
  });

  test("auto-prepares Drizzle DML across normal queries, transactions, savepoints, errors, and diverse parameter types", async () => {
    const id1 = "11111111-1111-4111-8111-111111111111";
    const id2 = "22222222-2222-4222-8222-222222222222";
    const id3 = "33333333-3333-4333-8333-333333333333";
    const now = new Date("2026-12-20T12:00:00.000Z");

    const prepared = createDatabase({ url: `postgres://postgres@127.0.0.1:${proxy.port}/postgres`, poolMax: 1 });
    const plain = createDatabase({
      url: `postgres://postgres@127.0.0.1:${proxy.port}/postgres?prepare=false`,
      poolMax: 1,
    });
    try {
      // Insert with uuid, text, boolean, int, jsonb, text[], timestamp
      await prepared.db.insert(items).values({
        id: id1,
        name: "alpha",
        active: true,
        count: 10,
        meta: { ok: true, nested: [1, 2] },
        tags: ["one", "two"],
        createdAt: now,
      });
      await prepared.db.insert(items).values({
        id: id2,
        name: "beta",
        active: false,
        count: 20,
        meta: null,
        tags: [],
        createdAt: now,
      });

      // Warm up read shape, then confirm 0 Parse/Describe/Flush on pipelined burst.
      const firstRead = await prepared.db.select().from(items).where(eq(items.id, id1));
      const plainRead = await plain.db.select().from(items).where(eq(items.id, id1));
      expect(firstRead).toEqual(plainRead);

      proxy.resetFrames();
      const burst = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          prepared.db
            .select()
            .from(items)
            .where(eq(items.id, i % 2 === 0 ? id1 : id2)),
        ),
      );
      expect(burst.every((rows) => rows.length === 1)).toBe(true);
      expect(proxy.frames).toMatchObject({ P: 0, D: 0, H: 0, B: 10, E: 10, S: 10 });

      // Raw sql with Date, null, and uuid[] parameter inference
      const uuidArray = `{${id1},${id2}}`;
      const rawBefore = rowsOf(
        await plain.db.execute(
          sql`select id, name from pg_prep_items where created_at <= ${now} and (meta is not null or ${null}::text is null) and id = any(${uuidArray}::uuid[]) order by name`,
        ),
      );
      for (let i = 0; i < 3; i++) {
        const rawPrepared = rowsOf(
          await prepared.db.execute(
            sql`select id, name from pg_prep_items where created_at <= ${now} and (meta is not null or ${null}::text is null) and id = any(${uuidArray}::uuid[]) order by name`,
          ),
        );
        expect(rawPrepared).toEqual(rawBefore);
      }

      // Bind/Execute error (invalid UUID 22P02 & unique violation 23505) must not corrupt the prepared statement.
      await expect(prepared.db.select().from(items).where(eq(items.id, "not-a-uuid")).execute()).rejects.toThrow();
      expect(await prepared.db.select({ name: items.name }).from(items).where(eq(items.id, id1))).toEqual([
        { name: "alpha" },
      ]);
      await expect(
        prepared.db
          .insert(items)
          .values({
            id: id1,
            name: "dup",
            active: true,
            count: 1,
            meta: null,
            tags: [],
            createdAt: now,
          })
          .execute(),
      ).rejects.toThrow();
      expect(await prepared.db.select({ name: items.name }).from(items).where(eq(items.id, id2))).toEqual([
        { name: "beta" },
      ]);

      // db.transaction() + nested savepoint() + inner rollback + outer commit
      const runTx = (suffix: string, outerId: string) =>
        prepared.db.transaction(async (tx) => {
          await tx
            .update(items)
            .set({ name: `updated-${suffix}` })
            .where(eq(items.id, outerId));
          await tx
            .transaction(async (sp) => {
              await sp.insert(items).values({
                id: id3,
                name: "rolled-back",
                active: true,
                count: 99,
                meta: null,
                tags: [],
                createdAt: now,
              });
              const inside = await sp.select({ id: items.id }).from(items).where(eq(items.id, id3));
              expect(inside).toHaveLength(1);
              throw new Error("rollback inner");
            })
            .catch(() => {});
          return tx.select({ name: items.name }).from(items).where(eq(items.id, outerId));
        });

      const tx1 = await runTx("1", id1);
      expect(tx1).toEqual([{ name: "updated-1" }]);
      proxy.resetFrames();
      const tx2 = await runTx("2", id1);
      expect(tx2).toEqual([{ name: "updated-2" }]);
      // Every DML inside begin + savepoint reused prepared statements (0 Parse/Describe/Flush).
      expect(proxy.frames.P).toBe(0);
      expect(proxy.frames.D).toBe(0);
      expect(proxy.frames.H).toBe(0);
      expect(proxy.frames.B).toBeGreaterThanOrEqual(4);
      // Inner savepoint rolled back cleanly.
      expect(await prepared.db.select().from(items).where(eq(items.id, id3))).toEqual([]);

      // Multi-row VALUES and large IN lists stay prepare: false and still return exact results.
      proxy.resetFrames();
      const nineIds = Array.from({ length: 9 }, (_, i) => (i === 0 ? id1 : id2));
      const inRows = await prepared.db.select({ id: items.id }).from(items).where(inArray(items.id, nineIds));
      expect(inRows).toHaveLength(2);
      expect(proxy.frames.P).toBe(1);
      expect(proxy.frames.H).toBe(1);

      // DDL never auto-prepares (runs via Simple Query with 0 Parse frames).
      proxy.resetFrames();
      await prepared.db.execute(sql`create table if not exists pg_prep_ddl_check (id int primary key)`);
      await prepared.db.execute(sql`alter table pg_prep_ddl_check add column if not exists note text`);
      await prepared.db.execute(sql`drop table pg_prep_ddl_check`);
      expect(proxy.frames.P).toBe(0);
      expect(proxy.frames.Q).toBe(3);

      // Connection drop + reconnect automatically re-prepares cleanly on the new session.
      proxy.dropConnections();
      await Bun.sleep(20);
      const afterReconnect = await prepared.db.select({ name: items.name }).from(items).where(eq(items.id, id1));
      expect(afterReconnect).toEqual([{ name: "updated-2" }]);
    } finally {
      await Promise.all([prepared.close(), plain.close()]);
    }
  });

  test("honors ?prepare=false, ?pgbouncer=true, and PGPREPARE=false by never preparing statements", async () => {
    for (const qs of ["?prepare=false", "?pgbouncer=true", "?pool_mode=transaction"]) {
      const h = createDatabase({ url: `postgres://postgres@127.0.0.1:${proxy.port}/postgres${qs}`, poolMax: 1 });
      try {
        // Warm connection (fetchArrayTypes runs once on connect)
        await h.db.select({ id: items.id }).from(items).where(eq(items.active, true));
        proxy.resetFrames();
        for (let i = 0; i < 4; i++) {
          await h.db.select({ id: items.id }).from(items).where(eq(items.active, true));
        }
        // Every call re-parsed with Flush (2 RTT unnamed path), proving pass-through.
        expect(proxy.frames).toMatchObject({ P: 4, D: 4, H: 4, B: 4, E: 4, S: 4 });
      } finally {
        await h.close();
      }
    }

    const prevEnv = process.env.PGPREPARE;
    process.env.PGPREPARE = "false";
    const envClient = createDatabase({ url: `postgres://postgres@127.0.0.1:${proxy.port}/postgres`, poolMax: 1 });
    if (prevEnv === undefined) delete process.env.PGPREPARE;
    else process.env.PGPREPARE = prevEnv;
    try {
      await envClient.db.select({ id: items.id }).from(items).where(eq(items.active, true));
      proxy.resetFrames();
      for (let i = 0; i < 3; i++) {
        await envClient.db.select({ id: items.id }).from(items).where(eq(items.active, true));
      }
      expect(proxy.frames).toMatchObject({ P: 3, D: 3, H: 3, B: 3, E: 3, S: 3 });
    } finally {
      await envClient.close();
    }
  });

  test("recovers losslessly from 0A000 (ALTER TABLE on SELECT *) and 26000 (DEALLOCATE ALL), including boolean and bytea params", async () => {
    const h = createDatabase({ url: `postgres://postgres@127.0.0.1:${proxy.port}/postgres`, poolMax: 1 });
    try {
      const target = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
      for (let i = 0; i < 6; i++) {
        const rows = rowsOf<{ id: number; active: boolean }>(
          await h.db.execute(sql`select * from pg_prep_evo where active = ${true} and raw = ${target}`),
        );
        expect(rows).toHaveLength(1);
        expect(rows[0]?.id).toBe(1);
      }

      // 1) Schema change triggers PG 0A000 ("cached plan must not change result type").
      await h.db.execute(sql`alter table pg_prep_evo add column extra text not null default 'ok'`);
      const afterAlter = rowsOf<{ id: number; active: boolean; extra: string; raw: Buffer }>(
        await h.db.execute(sql`select * from pg_prep_evo where active = ${true} and raw = ${target}`),
      );
      expect(afterAlter).toHaveLength(1);
      expect(afterAlter[0]?.id).toBe(1);
      expect(afterAlter[0]?.active).toBe(true);
      expect(afterAlter[0]?.extra).toBe("ok");
      expect(Buffer.from(afterAlter[0]?.raw ?? [])).toEqual(Buffer.from(target));

      // 2) DEALLOCATE ALL triggers PG 26000 ("prepared statement does not exist").
      await h.db.execute(sql`deallocate all`);
      const afterDeallocate = rowsOf<{ id: number; active: boolean; extra: string }>(
        await h.db.execute(sql`select * from pg_prep_evo where active = ${true} and raw = ${target}`),
      );
      expect(afterDeallocate).toHaveLength(1);
      expect(afterDeallocate[0]?.id).toBe(1);
      expect(afterDeallocate[0]?.active).toBe(true);
    } finally {
      await h.close();
    }
  });

  test("strictly caps backend pg_prepared_statements at <= MAX_PREPARED_SHAPES under 2,000 dynamic IN and unique SQL shapes", async () => {
    await pg.exec("deallocate all");
    const h = createDatabase({ url: `postgres://postgres@127.0.0.1:${proxy.port}/postgres`, poolMax: 1 });
    try {
      // 1) 1,300 dynamic variable-arity IN(...) queries (arity 9..64 + comment-distinct variants) stay skipped or capped.
      for (let i = 0; i < 1_300; i++) {
        const arity = 9 + (i % 20);
        const ids = Array.from({ length: arity }, (_, k) => k + 1);
        await h.db.execute(
          sql`select id from pg_prep_evo where id in (${sql.join(
            ids.map((v) => sql`${v}::int`),
            sql`, `,
          )}) /* d_${sql.raw(String(i))} */`,
        );
      }
      // Large IN lists (> MAX_IN_LIST_PARAMS) consumed 0 prepared statement slots!
      const [afterInRow] = (
        await pg.query<{ afterIn: number }>(
          "select count(*)::int as \"afterIn\" from pg_prepared_statements where statement not like '%pg_catalog.pg_type%'",
        )
      ).rows;
      expect(afterInRow?.afterIn).toBe(0);

      // 2) 700 genuinely distinct parameterized queries (> MAX_PREPARED_SHAPES = 512) hit the strict cap.
      for (let i = 0; i < MAX_PREPARED_SHAPES + 188; i++) {
        await h.db.execute(sql`select ${i}::int as ${sql.raw(`col_${i}`)}`);
      }
      const [cappedRow] = (
        await pg.query<{ n: number }>(
          "select count(*)::int as n from pg_prepared_statements where statement not like '%pg_catalog.pg_type%'",
        )
      ).rows;
      expect(cappedRow?.n).toBe(MAX_PREPARED_SHAPES);
    } finally {
      await h.close();
    }
  }, 15_000);
});

// Real PostgreSQL 18 integration test (runs in CI's `test-postgres` job with `TEST_DATABASE_URL`).
test.skipIf(!server)(
  "real PostgreSQL 18: auto-prepares Drizzle DML across pool, transactions, savepoints, 0A000/26000 recovery, cap and opt-out",
  async () => {
    const admin = postgres(server as string, { max: 1, onnotice: () => {} });
    const dbName = `dougbot_test_${crypto.randomUUID().replaceAll("-", "")}`;
    await admin.unsafe(`create database ${dbName}`);
    const baseUrl = new URL(server as string);
    baseUrl.pathname = `/${dbName}`;

    const optOutUrl = new URL(baseUrl.toString());
    optOutUrl.searchParams.set("prepare", "false");
    const pgbUrl = new URL(baseUrl.toString());
    pgbUrl.searchParams.set("pgbouncer", "true");

    const prepared = createDatabase({ url: baseUrl.toString(), poolMax: 2 });
    const optOut = createDatabase({ url: optOutUrl.toString(), poolMax: 1 });
    const pgb = createDatabase({ url: pgbUrl.toString(), poolMax: 1 });
    try {
      await prepared.db.execute(sql`
        create table pg18_prep (
          id int primary key,
          active boolean not null,
          raw bytea not null,
          label text not null
        )
      `);
      await prepared.db.execute(
        sql`insert into pg18_prep values (1, true, decode('deadbeef', 'hex'), 'one'), (2, false, decode('001122', 'hex'), 'two')`,
      );

      // 1) Normal queries prepare on PG18 and build generic plans past 5 executions.
      const rawBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
      for (let i = 0; i < 8; i++) {
        const res = rowsOf<{ id: number }>(
          await prepared.db.execute(sql`select * from pg18_prep where active = ${true} and raw = ${rawBytes}`),
        );
        expect(res).toHaveLength(1);
        expect(res[0]?.id).toBe(1);
      }

      // 2) Transaction + nested savepoint + rollback prepare cleanly.
      const txRes = await prepared.db.transaction(async (tx) => {
        await tx.execute(sql`update pg18_prep set label = ${"outer"} where id = ${1}`);
        await tx
          .transaction(async (sp) => {
            await sp.execute(sql`update pg18_prep set label = ${"inner"} where id = ${2}`);
            throw new Error("rollback inner");
          })
          .catch(() => {});
        return rowsOf<{ label: string }>(await tx.execute(sql`select label from pg18_prep where id = ${1}`));
      });
      expect(txRes).toEqual([{ label: "outer" }]);
      expect(
        rowsOf<{ label: string }>(await prepared.db.execute(sql`select label from pg18_prep where id = ${2}`)),
      ).toEqual([{ label: "two" }]);

      // 3) 0A000 recovery after ALTER TABLE on SELECT * with boolean + bytea params.
      await prepared.db.execute(sql`alter table pg18_prep add column extra text not null default 'added'`);
      const afterAlter = rowsOf<{ id: number; active: boolean; extra: string; raw: Buffer }>(
        await prepared.db.execute(sql`select * from pg18_prep where active = ${true} and raw = ${rawBytes}`),
      );
      expect(afterAlter).toHaveLength(1);
      expect(afterAlter[0]?.id).toBe(1);
      expect(afterAlter[0]?.active).toBe(true);
      expect(afterAlter[0]?.extra).toBe("added");
      expect(Buffer.from(afterAlter[0]?.raw ?? [])).toEqual(Buffer.from(rawBytes));

      // 4) Opt-out clients (?prepare=false and ?pgbouncer=true) create 0 prepared statements on PG18.
      for (const handle of [optOut, pgb]) {
        for (let i = 0; i < 3; i++) {
          const r = rowsOf<{ id: number }>(await handle.db.execute(sql`select id from pg18_prep where id = ${1}`));
          expect(r).toEqual([{ id: 1 }]);
        }
        const [optOutCount] = rowsOf<{ n: number }>(
          await handle.db.execute(sql`select count(*)::int as n from pg_prepared_statements`),
        );
        expect(optOutCount?.n).toBe(0);
      }

      // 5) Cap check: > MAX_PREPARED_SHAPES distinct shapes stays bounded on PG18.
      const capped = createDatabase({ url: baseUrl.toString(), poolMax: 1 });
      try {
        for (let i = 0; i < MAX_PREPARED_SHAPES + 40; i++) {
          await capped.db.execute(sql`select ${i}::int as ${sql.raw(`k_${i}`)}`);
        }
        const [cappedCount] = rowsOf<{ n: number }>(
          await capped.db.execute(
            sql`select count(*)::int as n from pg_prepared_statements where statement not like '%pg_catalog.pg_type%'`,
          ),
        );
        expect(cappedCount?.n).toBe(MAX_PREPARED_SHAPES);
      } finally {
        await capped.close();
      }
    } finally {
      await Promise.all([prepared.close(), optOut.close(), pgb.close()]);
      await admin.unsafe(`drop database if exists ${dbName} with (force)`);
      await admin.end({ timeout: 5 });
    }
  },
  30_000,
);
