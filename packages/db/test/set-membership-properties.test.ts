import { expect, test } from "bun:test";
import { notInArray as exclude, inArray as reference, sql } from "drizzle-orm";
import { alias, PgDialect, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { inArray, notInArray, rowsOf } from "../src";
import { createTestDatabase } from "./pglite";

const table = pgTable("members", { name: text(), id: uuid() });
const names = [
  "",
  "null",
  "NULL",
  " ",
  "'",
  "{a,b}",
  "a,b",
  "a",
  "b",
  "\\",
  'a"b',
  'a\\"b',
  "\n",
  "💡",
  "è",
  "é",
  "}",
  "{",
];
const ids = names.map(() => crypto.randomUUID());

test("text and UUID membership keep one bind for large sets and accept more values than the parameter limit", async () => {
  const { db, close } = await createTestDatabase();
  try {
    const columns = alias(table, "m");
    const dialect = new PgDialect();
    for (const [column, base] of [
      [columns.name, "a,b"],
      [columns.id, ids[0] as string],
    ] as const) {
      const many = Array(65536).fill(base) as string[];
      const where = inArray(column, many);
      const query = dialect.sqlToQuery(where);
      expect(query.params).toHaveLength(1);
      expect(query.sql.length).toBeLessThan(160);
      const result = await db.execute(
        sql`select ${where} as found,${notInArray(column, many)} as missing from (select 'a,b'::text as name,${ids[0]}::uuid as id) m`,
      );
      expect(rowsOf(result)).toEqual([{ found: true, missing: false }]);
    }
  } finally {
    await close();
  }
}, 30000);

test("large lists match scalar IN and NOT IN for null columns, quoted text, aliases, duplicates and nested predicates", async () => {
  const { db, close } = await createTestDatabase();
  try {
    const columns = alias(table, "m");
    const rows = [...names.map((name, i) => ({ name, id: ids[i] })), { name: null, id: null }];
    for (const [column, values] of [
      [columns.name, names],
      [columns.id, ids],
    ] as const) {
      for (const size of [0, 1, 16, 31, 32, 33, 63, 64, 65, 127, 128, 129, 257, 1001]) {
        const list = Array.from(
          { length: size },
          (_, i) => values[((i % (values.length - 1)) + size) % values.length] as string,
        );
        const below = inArray(column, list);
        const above = notInArray(column, list);
        const out =
          await db.execute(sql`select count(*)::int as differing from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) m(name text,id uuid)
      where (${below}) is distinct from (${reference(column, list)})
       or (${above}) is distinct from (${exclude(column, list)})
       or (not ${below}) is distinct from (${above})`);
        expect(rowsOf(out)).toEqual([{ differing: 0 }]);
      }
    }
  } finally {
    await close();
  }
}, 30000);

test("placeholders, sparse lists and subqueries keep Drizzle's parameter handling", () => {
  const dialect = new PgDialect();
  for (const column of [table.name, table.id]) {
    const placeholders = Array.from({ length: 64 }, (_, i) => (i === 32 ? sql.placeholder("id") : (ids[0] as string)));
    for (const list of [placeholders, Array<string>(64), sql`(select ${column} from ${table})`]) {
      expect(dialect.sqlToQuery(inArray(column, list))).toEqual(dialect.sqlToQuery(reference(column, list)));
      expect(dialect.sqlToQuery(notInArray(column, list))).toEqual(dialect.sqlToQuery(exclude(column, list)));
    }
  }
});
