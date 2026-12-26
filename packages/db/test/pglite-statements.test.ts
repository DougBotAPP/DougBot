import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { PGlite, protocol, type QueryOptions, types } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { eq } from "drizzle-orm";
import { pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { KEPT_STATEMENTS, StatementCachePGlite } from "../src/pglite-statements";

// Two engines on the same data: PGlite's own `query` (every statement parsed and planned again) and the one keeping
// its statements. Everything a caller can see must be the same.
setDefaultTimeout(30_000);

let plain: PGlite;
let kept: StatementCachePGlite;

const SETUP = `
  create table t (
    id serial primary key, name text not null unique, n int8, price numeric(10, 2), ok boolean, at timestamptz,
    day date, doc jsonb, raw json, tags text[], nums int[], bytes bytea, uid uuid, spent interval, embedding vector(3)
  );
  insert into t (name, n, price, ok, at, day, doc, raw, tags, nums, bytes, uid, spent, embedding) values
    ('a', 9007199254740993, 12.50, true, '2026-12-06 10:00:00+00', '2026-12-06', '{"x": [1, {"y": null}]}',
      '{"k": 1}', '{one,"two words",NULL}', '{1,2,3}', '\\xdeadbeef', '0b9a1f5c-7c4e-4c3e-9a4a-1b2c3d4e5f60',
      '1 day 02:03:04', '[1,2,3]'),
    ('b', null, null, false, null, null, null, null, '{}', null, null, null, null, null);
  create table people (id text primary key, name text not null, joined_at timestamptz not null default '2026-12-06 10:00+00');
`;

const people = pgTable("people", {
  id: text().primaryKey(),
  name: text().notNull(),
  joinedAt: timestamp({ withTimezone: true, mode: "string" }).notNull().defaultNow(),
});

beforeEach(async () => {
  plain = new PGlite({ extensions: { vector } });
  kept = new StatementCachePGlite({ extensions: { vector } });
  for (const pg of [plain, kept]) {
    await pg.exec("create extension if not exists vector");
    await pg.exec(SETUP);
  }
});
afterEach(async () => {
  await Promise.all([plain.close(), kept.close()]);
});

/** What a caller sees of a call: its result, or its error's fields. */
async function seen(run: () => Promise<unknown>) {
  try {
    return { result: await run() };
  } catch (error) {
    const e = error as Record<string, unknown>;
    return {
      error: {
        type: (error as Error).constructor.name,
        message: e.message,
        code: e.code,
        detail: e.detail,
        position: e.position,
        query: e.query,
        params: e.params,
        queryOptions: e.queryOptions,
      },
    };
  }
}

/** Drizzle's options for its rows (`PglitePreparedQuery.queryConfig`): dates left as Postgres wrote them. */
const DRIZZLE_ROWS: QueryOptions = {
  rowMode: "array",
  parsers: {
    [types.TIMESTAMP]: (value: string) => value,
    [types.TIMESTAMPTZ]: (value: string) => value,
    [types.INTERVAL]: (value: string) => value,
    [types.DATE]: (value: string) => value,
  },
};

const CALLS: [string, unknown[]?, QueryOptions?][] = [
  ["select * from t order by id"],
  ["select * from t order by id", [], { rowMode: "array" }],
  ["select * from t order by id", [], DRIZZLE_ROWS],
  ["select id, name from t where name = $1", ["a"]],
  ["select id, name from t where name = $1", ["nobody"]],
  ["select $1::int8 as big, $2::numeric as num, $3::bool as yes, $4::jsonb as doc", [10n, "1.5", true, { a: [1] }]],
  [
    "select $1::text[] as list, $2::timestamptz as at, $3::bytea as bytes",
    [["x", "y z"], new Date(0), new Uint8Array([1, 2])],
  ],
  [
    "select $1::uuid as id, $2::date as day, $3::json as raw",
    ["0b9a1f5c-7c4e-4c3e-9a4a-1b2c3d4e5f60", "2026-01-02", [1, "2"]],
  ],
  ["select count(*)::int as n, sum(n) from t where ok = $1 or $1 is null", [null]],
  ["select name from t where id = any($1::int[]) order by name", [[1, 2, 3]]],
  ["update t set n = coalesce(n, 0) + $1 where name in ($2, $3)", [1, "a", "b"]],
  ["update t set n = n where false"],
  ["insert into t (name, doc) values ($1, $2) on conflict (name) do nothing returning id, doc", ["c", { c: true }]],
  ["insert into t (name, doc) values ($1, $2) on conflict (name) do nothing returning id, doc", ["c", { c: false }]],
  ["with moved as (update t set ok = not ok where name = $1 returning name, ok) select * from moved", ["b"]],
  ["delete from t where name = $1", ["nobody"]],
  ["values (1, 'one'), (2, 'two')"],
  ["((select name from t where name = 'a') union all (select name from t where name = 'b')) order by name"],
  ["  -- a comment first\n  select 1 as one"],
  ["select embedding from t order by id"],
  ["select pg_notify('somewhere', $1)", ["hello"]],
  // Errors: at parse, at bind and while it runs.
  ["selec 1"],
  ["select * from missing_table"],
  ["select $1::int", ["not a number"]],
  ["insert into t (name) values ($1)", ["a"]],
  ["select 1/0 as x where $1", [true]],
  ["select $1::int as a", [1, 2]],
];

test("a kept statement answers as PGlite's own query: rows, fields, counts, types and errors, call after call", async () => {
  // Past the fifth call Postgres may keep one plan for a statement: every call is compared, the first ones and those.
  for (let round = 0; round < 8; round++) {
    for (const [query, params, options] of CALLS) {
      const expected = await seen(() => plain.query(query, params, options));
      const actual = await seen(() => kept.query(query, params, options));
      expect({ query, round, ...actual }).toEqual({ query, round, ...expected });
    }
  }
  // What it keeps is what Postgres holds: the statements that parsed, each once, since the last one that could have
  // changed a table ("selec 1" is no statement it knows).
  const { rows } = await kept.query<{ n: number }>("select count(*)::int as n from pg_prepared_statements");
  expect(rows[0]?.n).toBe(kept.keptStatements);
  expect(kept.keptStatements).toBe(5);
});

test("a kept statement is planned once Postgres keeps its plan: later calls only bind and run it", async () => {
  for (let i = 0; i < 10; i++) await kept.query("select id, name from t where name = $1", [i % 2 ? "a" : "b"]);
  const { rows } = await kept.query<{ statement: string; generic: number; custom: number }>(
    "select statement, generic_plans::int as generic, custom_plans::int as custom from pg_prepared_statements",
  );
  const statement = rows.find((row) => row.statement.includes("where name = $1"));
  expect(statement).toEqual({ statement: "select id, name from t where name = $1", generic: 5, custom: 5 });
});

test("inside a transaction: the same answers, the same failed transaction, and a rollback leaves kept statements", async () => {
  const steps = async (pg: PGlite) =>
    seen(() =>
      pg.transaction(async (tx) => {
        const out: unknown[] = [];
        out.push(await tx.query("select name from t where name = $1", ["a"]));
        out.push(await tx.query("insert into t (name) values ($1) returning name", ["d"]));
        out.push(await seen(() => tx.query("insert into t (name) values ($1)", ["a"])));
        // The transaction failed with that error: what follows is refused until it ends.
        out.push(await seen(() => tx.query("select name from t where name = $1", ["a"])));
        await tx.rollback();
        out.push(tx.closed);
        out.push(await seen(() => tx.query("select 1")));
        return out;
      }),
    );
  expect(await steps(kept)).toEqual(await steps(plain));
  // Nothing of it stayed, and the statement kept during it still runs.
  for (const pg of [plain, kept]) {
    expect((await pg.query("select name from t where name = $1", ["d"])).rows).toEqual([]);
    expect((await pg.query("select name from t where name = $1", ["a"])).rows).toEqual([{ name: "a" }]);
  }
});

test("Drizzle on either engine: the same rows, dates as Postgres wrote them, the same transactions and savepoints", async () => {
  const run = async (pg: PGlite) => {
    const db = drizzle(pg, { casing: "snake_case" });
    const out: unknown[] = [];
    out.push(await db.insert(people).values({ id: "u1", name: "Ana" }).returning());
    for (let i = 0; i < 7; i++) out.push(await db.select().from(people).where(eq(people.id, "u1")));
    out.push(
      await seen(() =>
        db.transaction(async (tx) => {
          await tx.insert(people).values({ id: "u2", name: "Bia" });
          out.push(
            await seen(() =>
              tx.transaction(async (inner) => {
                await inner.insert(people).values({ id: "u3", name: "Caio" });
                throw new Error("inner rolled back");
              }),
            ),
          );
          out.push(await seen(() => tx.insert(people).values({ id: "u1", name: "Ana again" })));
          return tx.select({ id: people.id }).from(people);
        }),
      ),
    );
    out.push(await db.select({ id: people.id, name: people.name }).from(people).orderBy(people.id));
    out.push(await db.update(people).set({ name: "Ana B." }).where(eq(people.id, "u1")).returning());
    return out;
  };
  const answers = await run(kept);
  expect(answers).toEqual(await run(plain));
  expect(answers[0]).toEqual([{ id: "u1", name: "Ana", joinedAt: "2026-12-06 10:00:00+00" }]);
});

test("a table's change closes the kept statements first: the next call reads the new columns, never a stale plan", async () => {
  const columns = async () => Object.keys((await kept.query("select * from t order by id limit 1")).rows[0] ?? {});
  for (let i = 0; i < 7; i++) await columns();
  const before = await columns();
  // Through `query` (Drizzle's way, migrations included), outside and inside a transaction, and through `exec`.
  await kept.query("alter table t add column first_new int");
  expect(await columns()).toEqual([...before, "first_new"]);
  await kept.transaction(async (tx) => {
    await tx.query("alter table t add column second_new int");
    expect(Object.keys((await tx.query("select * from t order by id limit 1")).rows[0] ?? {})).toEqual([
      ...before,
      "first_new",
      "second_new",
    ]);
  });
  await kept.exec("alter table t add column third_new int; analyze t");
  expect(await columns()).toEqual([...before, "first_new", "second_new", "third_new"]);
  // Statements that change no table keep them.
  const keptNow = kept.keptStatements;
  await kept.transaction(async (tx) => {
    await tx.query("savepoint sp1");
    await tx.query("release savepoint sp1");
    await tx.query("set local statement_timeout = 0");
  });
  await kept.exec("listen somewhere");
  await columns();
  expect(kept.keptStatements).toBe(keptNow);
});

test("a kept statement closed behind its back is prepared again, outside a transaction", async () => {
  for (let i = 0; i < 3; i++) await kept.query("select name from t where name = $1", ["a"]);
  const { rows } = await kept.query<{ name: string }>(
    "select name from pg_prepared_statements where statement like '%where name = $1'",
  );
  const name = rows[0]?.name as string;
  await kept.execProtocolStream(
    new Uint8Array([...protocol.serialize.close({ type: "S", name }), ...protocol.serialize.sync()]),
  );
  expect((await kept.query("select name from t where name = $1", ["a"])).rows).toEqual([{ name: "a" }]);
});

test("at most KEPT_STATEMENTS are kept: the least recently used is closed for the next", async () => {
  for (let i = 0; i < KEPT_STATEMENTS + 25; i++) await kept.query(`select ${i} as n where $1`, [true]);
  // The first one, used again, is the most recent now.
  await kept.query("select 0 as n where $1", [true]);
  expect(kept.keptStatements).toBe(KEPT_STATEMENTS);
  const prepared = await kept.query<{ statement: string }>("select statement from pg_prepared_statements");
  expect(prepared.rows).toHaveLength(KEPT_STATEMENTS);
  expect(prepared.rows.some((row) => row.statement === "select 0 as n where $1")).toBe(true);
  expect(prepared.rows.some((row) => row.statement === "select 30 as n where $1")).toBe(true);
  expect(prepared.rows.some((row) => row.statement === "select 1 as n where $1")).toBe(false);
});

test("queries and transactions still take turns: a query waits for the transaction that holds the database", async () => {
  const order: string[] = [];
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const transaction = kept.transaction(async (tx) => {
    await tx.query("insert into t (name) values ($1)", ["during"]);
    order.push("inserted");
    await held;
    order.push("committing");
  });
  // Started while the transaction holds the database: it reads after the commit.
  await Bun.sleep(5);
  const read = kept.query<{ n: number }>("select count(*)::int as n from t where name = $1", ["during"]).then((r) => {
    order.push("read");
    return r.rows[0]?.n;
  });
  await Bun.sleep(5);
  release();
  await transaction;
  expect(await read).toBe(1);
  expect(order).toEqual(["inserted", "committing", "read"]);
});

test("cached row descriptions survive mutating result.fields and re-prepare transparently on 0A000", async () => {
  const first = await kept.query<{ id: number; name: string }>("select id, name from t order by id");
  first.fields.push({ name: "mutated", dataTypeID: 23 });
  const second = await kept.query<{ id: number; name: string }>("select id, name from t order by id");
  expect(second.fields.map((f) => f.name)).toEqual(["id", "name"]);

  // Alter the table via raw protocol (bypassing `#stale`) so Postgres returns SQLSTATE 0A000 on the cached plan.
  const q = "select * from t order by id limit 1";
  const before = await kept.query(q);
  await kept.execProtocolStream(protocol.serialize.query("alter table t add column sneaky_col text default 'ok'"));
  const after = await kept.query(q);
  expect(after.fields.map((f) => f.name)).toEqual([...before.fields.map((f) => f.name), "sneaky_col"]);
  expect((after.rows[0] as Record<string, unknown>)?.sneaky_col).toBe("ok");
});
