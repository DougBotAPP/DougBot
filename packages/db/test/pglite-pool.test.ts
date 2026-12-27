import { afterEach, describe, expect, test } from "bun:test";
import { eq, rowsOf, schema, sql } from "../src";
import { createTestDatabase, drainPglitePool, inspectPooledSql } from "./pglite";

describe("inspectPooledSql", () => {
  const tables = new Set(["organizations", "channels", "local_apps", "instance_app_slugs", "audit_log", "messages"]);

  test("allows pure reads, transaction control, SET LOCAL, and tracked DML (including CTEs)", () => {
    const dirty = new Set<string>();
    expect(inspectPooledSql("SELECT 1", tables, dirty)).toBe(true);
    expect(inspectPooledSql("  -- comment\n /* nested /* block */ */ SELECT * FROM organizations", tables, dirty)).toBe(
      true,
    );
    expect(inspectPooledSql("BEGIN", tables, dirty)).toBe(true);
    expect(inspectPooledSql("SAVEPOINT sp1", tables, dirty)).toBe(true);
    expect(inspectPooledSql("RELEASE SAVEPOINT sp1", tables, dirty)).toBe(true);
    expect(inspectPooledSql("SET LOCAL statement_timeout = 0", tables, dirty)).toBe(true);
    expect(inspectPooledSql("COMMIT;", tables, dirty)).toBe(true);
    expect(
      inspectPooledSql("INSERT INTO organizations (id, name) VALUES ($1, 'a; DROP TABLE x; --')", tables, dirty),
    ).toBe(true);
    expect(
      inspectPooledSql(
        'WITH ins AS (INSERT INTO "public"."channels" (id) VALUES ($1) RETURNING id) UPDATE "messages" SET body = \'update fake set a=1\'',
        tables,
        dirty,
      ),
    ).toBe(true);
    expect(
      inspectPooledSql(
        'INSERT INTO "organizations" (id, name) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name',
        tables,
        dirty,
      ),
    ).toBe(true);
    expect(inspectPooledSql("SELECT * FROM organizations FOR UPDATE", tables, dirty)).toBe(true);
    expect(inspectPooledSql("SELECT * FROM organizations FOR NO KEY UPDATE", tables, dirty)).toBe(true);
    expect(inspectPooledSql("DELETE FROM local_apps WHERE id = $1", tables, dirty)).toBe(true);

    expect([...dirty].sort()).toEqual(["channels", "instance_app_slugs", "local_apps", "messages", "organizations"]);
  });

  test("taints on DDL, non-LOCAL SET, LISTEN/NOTIFY, DO, COPY, advisory locks, multi-statement, and unknown targets", () => {
    const bad = [
      "CREATE TABLE tmp (id int)",
      "ALTER TABLE organizations ADD COLUMN x int",
      "DROP TABLE organizations",
      "TRUNCATE organizations",
      "GRANT SELECT ON organizations TO public",
      "REVOKE SELECT ON organizations FROM public",
      "SET statement_timeout = 1000",
      "SET dougbot.audit_purge = '1'",
      "RESET ALL",
      "LISTEN ch",
      "NOTIFY ch, 'hi'",
      "DO $$ BEGIN PERFORM 1; END $$",
      "COPY organizations FROM STDIN",
      "SELECT pg_advisory_lock(1)",
      "SELECT set_config('dougbot.audit_purge', '1', false)",
      "SELECT pg_notify('ch', 'payload')",
      "SELECT dougbot_ensure_message_partitions(3)",
      "SELECT 1; SELECT 2",
      "SELECT * INTO new_tbl FROM organizations",
      "INSERT INTO unknown_table (id) VALUES (1)",
      "INSERT INTO drizzle.__extra_schema (hash) VALUES ('x')",
      "EXPLAIN ANALYZE DELETE FROM organizations",
    ];
    for (const stmt of bad) {
      expect({ stmt, safe: inspectPooledSql(stmt, tables, new Set()) }).toEqual({ stmt, safe: false });
    }
  });
});

describe.skipIf(Boolean(process.env.TEST_DATABASE_URL))("PGlite warm pool isolation", () => {
  afterEach(async () => {
    await drainPglitePool();
  });

  const underlying = (pglite: unknown) => Object.getPrototypeOf(pglite);

  test("reuses clean instances with zero leftover rows, including audit_log and local_apps trigger side effects", async () => {
    const first = await createTestDatabase();
    const firstProto = underlying(first.pglite);
    try {
      const [org] = await first.db.insert(schema.organizations).values({ name: "Pool Org" }).returning();
      if (!org) throw new Error("expected org");
      await first.db.insert(schema.auditLog).values({
        orgId: org.id,
        actorType: "system",
        action: "test.pool",
        targetType: "organization",
        outcome: "done",
      });
      if (!first.pglite) throw new Error("expected pglite");
      // Append-only trigger is active during the test.
      await expect(first.pglite.query('DELETE FROM "audit_log"')).rejects.toThrow("audit_log is append-only");

      // Exercise local_apps -> instance_app_slugs trigger side effect.
      const appId = crypto.randomUUID();
      await first.db.execute(
        sql`INSERT INTO "local_apps" ("id", "org_id", "name") VALUES (${appId}, ${org.id}, 'Demo')`,
      );
      await first.db.execute(
        sql`INSERT INTO "instance_app_slugs" ("slug", "org_id", "app_id", "status") VALUES ('demo-slug', ${org.id}, ${appId}, 'active')`,
      );
      await first.db.execute(sql`DELETE FROM "local_apps" WHERE "id" = ${appId}`);
    } finally {
      await first.close();
    }

    const second = await createTestDatabase();
    try {
      expect(underlying(second.pglite)).toBe(firstProto);
      expect(await second.db.select().from(schema.organizations)).toEqual([]);
      expect(await second.db.select().from(schema.auditLog)).toEqual([]);
      expect(rowsOf(await second.db.execute(sql`SELECT * FROM "local_apps"`))).toEqual([]);
      expect(rowsOf(await second.db.execute(sql`SELECT * FROM "instance_app_slugs"`))).toEqual([]);

      // Verify session_replication_role was restored to origin (append-only trigger still enforced).
      const [org2] = await second.db.insert(schema.organizations).values({ name: "Org 2" }).returning();
      if (!org2) throw new Error("expected org2");
      await second.db.insert(schema.auditLog).values({
        orgId: org2.id,
        actorType: "system",
        action: "test.pool2",
        targetType: "organization",
        outcome: "done",
      });
      if (!second.pglite) throw new Error("expected pglite");
      await expect(second.pglite.query('DELETE FROM "audit_log"')).rejects.toThrow("audit_log is append-only");
    } finally {
      await second.close();
    }
  });

  test("rolls back an unclosed or aborted explicit transaction on close before returning to pool", async () => {
    const first = await createTestDatabase();
    const firstProto = underlying(first.pglite);
    try {
      await first.pglite?.query("BEGIN");
      await first.db.insert(schema.organizations).values({ name: "Uncommitted" });
      await expect(Promise.resolve(first.db.execute(sql`SELECT 1/0`))).rejects.toThrow();
    } finally {
      await first.close();
    }

    const second = await createTestDatabase();
    try {
      expect(underlying(second.pglite)).toBe(firstProto);
      expect(await second.db.select().from(schema.organizations)).toEqual([]);
      const [org] = await second.db.insert(schema.organizations).values({ name: "Fresh" }).returning();
      if (!org) throw new Error("expected org");
      expect(
        await second.db.select().from(schema.organizations).where(eq(schema.organizations.id, org.id)),
      ).toHaveLength(1);
    } finally {
      await second.close();
    }
  });

  test("taints and discards on DDL, session SET, TRUNCATE, LISTEN, and DO", async () => {
    const taintCases: Array<{
      name: string;
      run: (ctx: Awaited<ReturnType<typeof createTestDatabase>>) => Promise<void>;
    }> = [
      {
        name: "CREATE TABLE",
        run: async (ctx) => {
          await ctx.db.execute(sql`CREATE TABLE taint_probe (id int)`);
        },
      },
      {
        name: "session SET",
        run: async (ctx) => {
          await ctx.db.execute(sql`SET statement_timeout = '12345ms'`);
        },
      },
      {
        name: "TRUNCATE",
        run: async (ctx) => {
          await ctx.db.execute(sql`TRUNCATE "organizations" CASCADE`);
        },
      },
      {
        name: "LISTEN",
        run: async (ctx) => {
          const unlisten = await ctx.pglite?.listen("pool_probe", () => {});
          await unlisten?.();
        },
      },
      {
        name: "DO block",
        run: async (ctx) => {
          await ctx.db.execute(sql`DO $$ BEGIN PERFORM 1; END $$`);
        },
      },
    ];

    for (const tc of taintCases) {
      await drainPglitePool();
      const first = await createTestDatabase();
      const firstProto = underlying(first.pglite);
      await tc.run(first);
      await first.close();

      const second = await createTestDatabase();
      try {
        expect({ case: tc.name, reused: underlying(second.pglite) === firstProto }).toEqual({
          case: tc.name,
          reused: false,
        });
        if (tc.name === "CREATE TABLE") {
          const [exists] = rowsOf<{ t: string | null }>(
            await second.db.execute(sql`SELECT to_regclass('public.taint_probe')::text AS t`),
          );
          expect(exists?.t).toBeNull();
        }
        if (tc.name === "session SET") {
          const [setting] = rowsOf<{ v: string }>(
            await second.db.execute(sql`SELECT current_setting('statement_timeout') AS v`),
          );
          expect(setting?.v).toBe("0");
        }
      } finally {
        await second.close();
      }
    }
  });

  test("rejects queries on a closed lease even after the underlying instance is reused", async () => {
    const first = await createTestDatabase();
    await first.close();
    const second = await createTestDatabase();
    try {
      if (!first.pglite) throw new Error("expected pglite");
      await expect(Promise.resolve(first.db.execute(sql`SELECT 1`))).rejects.toThrow();
      await expect(first.pglite.query("SELECT 1")).rejects.toThrow("PGlite is closed");
      expect(rowsOf<{ ok: number }>(await second.db.execute(sql`SELECT 1 AS ok`))).toEqual([{ ok: 1 }]);
    } finally {
      await second.close();
    }
  });

  test("honors DOUGBOT_PGLITE_POOL=0 opt-out", async () => {
    const prev = process.env.DOUGBOT_PGLITE_POOL;
    process.env.DOUGBOT_PGLITE_POOL = "0";
    try {
      const first = await createTestDatabase();
      const firstProto = underlying(first.pglite);
      await first.close();
      const second = await createTestDatabase();
      try {
        expect(underlying(second.pglite)).not.toBe(firstProto);
      } finally {
        await second.close();
      }
    } finally {
      if (prev === undefined) delete process.env.DOUGBOT_PGLITE_POOL;
      else process.env.DOUGBOT_PGLITE_POOL = prev;
    }
  });
});
