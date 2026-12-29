import { afterEach, beforeEach, expect, test } from "bun:test";
import { getTableName, is } from "drizzle-orm";
import { CasingCache } from "drizzle-orm/casing";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { type Database, inArray, rowsOf, schema, sql } from "../src";
import { createTestDatabase } from "./pglite";

let db: Database;
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db, close } = await createTestDatabase());
});
afterEach(() => close());

const tables = Object.values(schema).filter((table) => is(table, PgTable));
const casing = new CasingCache("snake_case");

// The installation also has tables and constraints outside Drizzle. Every promise the model makes
// must hold after both the numbered migrations and the installation's extra statements.
test("every declared column has the installed type and nullability", async () => {
  const columns = rowsOf<{ name: string; type: string; required: boolean }>(
    await db.execute(sql`
    select c.relname || '.' || a.attname as name, format_type(a.atttypid, a.atttypmod) as type,
      a.attnotnull as required
    from pg_attribute a join pg_class c on c.oid = a.attrelid
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p')
      and not c.relispartition and a.attnum > 0 and not a.attisdropped`),
  );
  const installed = new Map(columns.map((c) => [c.name, c]));
  expect(tables.length).toBeGreaterThan(0);
  for (const table of tables) {
    for (const column of getTableConfig(table).columns) {
      const name = `${getTableName(table)}.${casing.getColumnCasing(column)}`;
      expect(installed.get(name)).toEqual({ name, type: column.getSQLType(), required: column.notNull });
    }
  }
});

test("every declared foreign key has its ordered target and actions enforced", async () => {
  const keys = rowsOf<{ name: string; del: string; upd: string }>(
    await db.execute(sql`
    select c.relname || '.' || array_to_string(array(
        select a.attname from unnest(k.conkey) with ordinality u(num,pos)
        join pg_attribute a on a.attrelid = c.oid and a.attnum = num order by pos), ',')
      || ' -> ' || f.relname || '.' || array_to_string(array(
        select a.attname from unnest(k.confkey) with ordinality u(num,pos)
        join pg_attribute a on a.attrelid = f.oid and a.attnum = num order by pos), ',') as name,
      k.confdeltype::text as del, k.confupdtype::text as upd
    from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_class f on f.oid = k.confrelid
    where c.relnamespace = 'public'::regnamespace and f.relnamespace = c.relnamespace
      and k.contype = 'f' and k.convalidated and not c.relispartition`),
  );
  const installed = new Map(keys.map((k) => [k.name, k]));
  const action = { "no action": "a", cascade: "c", "set null": "n", restrict: "r", "set default": "d" };
  const names = (cols: ReturnType<typeof getTableConfig>["columns"]) =>
    cols.map((c) => casing.getColumnCasing(c)).join(",");
  for (const table of tables) {
    for (const fk of getTableConfig(table).foreignKeys) {
      const { columns, foreignTable, foreignColumns } = fk.reference();
      const name = `${getTableName(table)}.${names(columns)} -> ${getTableName(foreignTable)}.${names(foreignColumns)}`;
      expect(installed.get(name)).toEqual({
        name,
        del: action[fk.onDelete ?? "no action"],
        upd: action[fk.onUpdate ?? "no action"],
      });
    }
  }
});

test("deleting any subset of workspaces removes codes but preserves mailbox limits (4b961031ce)", async () => {
  const { organizations, organizationJoinCodes: codes, organizationJoinCodeEvents: events } = schema;
  const at = new Date();
  for (let mask = 0; mask < 8; mask++) {
    const orgs = await db
      .insert(organizations)
      .values([0, 1, 2].map((i) => ({ name: `Org ${mask}-${i}` })))
      .returning({ orgId: organizations.id });
    const ids = orgs.map((o) => o.orgId);
    await db
      .insert(codes)
      .values(
        orgs.map((org) => ({ ...org, email: "shared@example.org", sentAt: at, expiresAt: new Date(+at + 60000) })),
      );
    const attempts = orgs.flatMap((org) =>
      (["sent", "wrong"] as const).map((kind) => ({ ...org, mailbox: "shared", kind, at })),
    );
    await db.insert(events).values(attempts);
    await db.delete(organizations).where(
      inArray(
        organizations.id,
        ids.filter((_, i) => mask & (1 << i)),
      ),
    );
    const remaining = await db.select({ orgId: codes.orgId }).from(codes).where(inArray(codes.orgId, ids));
    expect(remaining.map((r) => r.orgId).sort()).toEqual(ids.filter((_, i) => !(mask & (1 << i))).sort());
    const kept = await db.select().from(events).where(inArray(events.orgId, ids));
    const key = (e: (typeof attempts)[number]) => [e.orgId, e.mailbox, e.kind, e.at.toISOString()].join("/");
    expect(kept.map(key).sort()).toEqual(attempts.map(key).sort());
  }
});
