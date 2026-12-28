import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, testConfig } from "@dougbot/config";
import { eq, rowsOf, schema, sql } from "../src";
import { acquireSeededTestDatabase, createTestDatabase } from "./pglite";

const isExternalPg = Boolean(process.env.TEST_DATABASE_URL);

describe("savepoint PGlite pooling, typecheck annotations, and geometry perf guardrails", () => {
  test.skipIf(isExternalPg)("pooled savepoint PGlite isolates state cleanly across sequential checkouts", async () => {
    const first = await createTestDatabase();
    try {
      await first.db.insert(schema.users).values({
        id: "u-w23-iso-1",
        name: "Ana",
        email: "ana-w23-iso@example.com",
      });
      const rows = await first.db.select().from(schema.users);
      expect(rows).toHaveLength(1);
    } finally {
      await first.close();
    }

    const second = await createTestDatabase();
    try {
      const rows = await second.db.select().from(schema.users);
      expect(rows).toHaveLength(0);
    } finally {
      await second.close();
    }
  });

  test.skipIf(isExternalPg)(
    "failed top-level statements roll back cleanly without leaving the transaction aborted (25P02)",
    async () => {
      const { db, close } = await createTestDatabase();
      try {
        await db.insert(schema.users).values({
          id: "u-w23-err-1",
          name: "Ana",
          email: "ana-w23-err@example.com",
        });
        await expect(
          Promise.resolve(
            db.insert(schema.users).values({
              id: "u-w23-err-1",
              name: "Duplicate",
              email: "dup-w23-err@example.com",
            }),
          ),
        ).rejects.toThrow();
        await expect(Promise.resolve(db.execute(sql`select 1 / 0`))).rejects.toThrow();

        // Subsequent queries must still work and keep the row committed before the errors.
        const rows = await db.select().from(schema.users);
        expect(rows.map((r) => r.id)).toEqual(["u-w23-err-1"]);
      } finally {
        await close();
      }
    },
  );

  test.skipIf(isExternalPg)(
    "concurrent and nested db.transaction() calls serialize cleanly and revert SET LOCAL on commit",
    async () => {
      const { db, close } = await createTestDatabase();
      try {
        await Promise.all([
          db.transaction(async (tx) => {
            await tx.insert(schema.users).values({
              id: "u-w23-tx-1",
              name: "One",
              email: "one-w23-tx@example.com",
            });
            await expect(
              tx.transaction(async (inner) => {
                await inner.insert(schema.users).values({
                  id: "u-w23-tx-inner-abort",
                  name: "Abort",
                  email: "abort-w23-tx@example.com",
                });
                throw new Error("rollback inner");
              }),
            ).rejects.toThrow("rollback inner");
            await tx.transaction(async (inner) => {
              await inner.insert(schema.users).values({
                id: "u-w23-tx-inner-ok",
                name: "InnerOk",
                email: "innerok-w23-tx@example.com",
              });
            });
          }),
          db.transaction(async (tx) => {
            await tx.execute(sql.raw("set local enable_seqscan = off"));
            const [during] = rowsOf<{ v: string }>(
              await tx.execute(sql`select current_setting('enable_seqscan') as v`),
            );
            expect(during?.v).toBe("off");
            await tx.insert(schema.users).values({
              id: "u-w23-tx-2",
              name: "Two",
              email: "two-w23-tx@example.com",
            });
          }),
        ]);

        const [after] = rowsOf<{ v: string }>(await db.execute(sql`select current_setting('enable_seqscan') as v`));
        expect(after?.v).toBe("on");

        const rows = await db.select().from(schema.users);
        expect(rows.map((r) => r.id).sort()).toEqual(["u-w23-tx-1", "u-w23-tx-2", "u-w23-tx-inner-ok"]);
      } finally {
        await close();
      }
    },
  );

  test.skipIf(isExternalPg)(
    "now() advances inside pooled savepoint and consecutive message inserts have strictly increasing timestamps",
    async () => {
      const { db, close } = await createTestDatabase();
      try {
        const [t1] = rowsOf<{ ts: string }>(await db.execute(sql`select now()::text as ts`));
        await Bun.sleep(5);
        const [t2] = rowsOf<{ ts: string }>(await db.execute(sql`select now()::text as ts`));
        expect(new Date(t2?.ts ?? 0).getTime()).toBeGreaterThan(new Date(t1?.ts ?? 0).getTime());

        // String literals containing now() must never be rewritten.
        const [lit] = rowsOf<{ s: string }>(await db.execute(sql`select 'call now() today' as s`));
        expect(lit?.s).toBe("call now() today");

        const [org] = await db.insert(schema.organizations).values({ name: "ClockOrg" }).returning();
        if (!org) throw new Error("missing org");
        const [ch] = await db.insert(schema.channels).values({ orgId: org.id, name: "general" }).returning();
        if (!ch) throw new Error("missing channel");
        const [m1] = await db
          .insert(schema.messages)
          .values({ orgId: org.id, channelId: ch.id, authorType: "person", body: "first" })
          .returning();
        const [m2] = await db
          .insert(schema.messages)
          .values({ orgId: org.id, channelId: ch.id, authorType: "person", body: "second" })
          .returning();
        if (!m1 || !m2) throw new Error("missing messages");
        expect(m2.createdAt.getTime()).toBeGreaterThan(m1.createdAt.getTime());
      } finally {
        await close();
      }
    },
  );

  test.skipIf(isExternalPg)("DDL, SET SESSION, and LISTEN/NOTIFY work and taint the slot cleanly", async () => {
    const ddlDb = await createTestDatabase();
    try {
      await ddlDb.db.execute(sql`create table w23_taint_check (id int)`);
      await ddlDb.db.execute(sql`insert into w23_taint_check values (42)`);
      const rows = rowsOf<{ id: number }>(await ddlDb.db.execute(sql`select id from w23_taint_check`));
      expect(rows).toEqual([{ id: 42 }]);
    } finally {
      await ddlDb.close();
    }

    const listenDb = await createTestDatabase();
    try {
      // Table from the tainted DDL slot must not leak here.
      await expect(Promise.resolve(listenDb.db.execute(sql`select * from w23_taint_check`))).rejects.toThrow();

      // LISTEN/NOTIFY must auto-escape to autocommit and deliver notifications immediately.
      if (!listenDb.pglite) throw new Error("missing pglite client");
      const received: string[] = [];
      const unsub = await listenDb.pglite.listen("w23_chan", (payload) => received.push(payload));
      await listenDb.db.execute(sql`select pg_notify('w23_chan', 'hello')`);
      await Bun.sleep(10);
      await unsub();
      expect(received).toEqual(["hello"]);
    } finally {
      await listenDb.close();
    }
  });

  test("acquireSeededTestDatabase preserves seeded snapshot and rolls back per-test mutations", async () => {
    const key = `w23-seeded-${crypto.randomUUID()}`;
    let seedCalls = 0;
    const seed = async (db: Awaited<ReturnType<typeof createTestDatabase>>["db"]) => {
      seedCalls++;
      const [user] = await db
        .insert(schema.users)
        .values({ id: "u-w23-seeded", name: "Seeded", email: "seeded-w23@example.com" })
        .returning();
      if (!user) throw new Error("missing seeded user");
      return { userId: user.id };
    };

    const first = await acquireSeededTestDatabase(key, seed);
    try {
      await first.db.insert(schema.users).values({
        id: "u-w23-ephemeral",
        name: "Ephemeral",
        email: "ephemeral-w23@example.com",
      });
      const rows = await first.db.select().from(schema.users);
      expect(rows).toHaveLength(2);
    } finally {
      await first.close();
    }

    const second = await acquireSeededTestDatabase(key, seed);
    try {
      const rows = await second.db.select().from(schema.users);
      expect(rows.map((r) => r.id)).toEqual([second.seedData.userId]);
      const [found] = await second.db.select().from(schema.users).where(eq(schema.users.id, second.seedData.userId));
      expect(found?.email).toBe("seeded-w23@example.com");
      if (!isExternalPg && process.env.TEST_PGLITE_POOL !== "0") {
        expect(seedCalls).toBe(1);
      }
    } finally {
      await second.close();
    }
  });

  test("config schema & i18n pt-BR-rest keep exact runtime behavior and explicit type annotations", () => {
    const cfg = testConfig({ PORT: "4123" });
    expect(cfg.PORT).toBe(4123);
    expect(cfg.PUBLIC_URL).toBe("http://localhost:3000");
    expect(() => loadConfig({})).toThrow();

    const root = join(import.meta.dir, "../../..");
    const ptBRRest = readFileSync(join(root, "packages/i18n/src/pt-BR-rest.ts"), "utf8");
    const configSchema = readFileSync(join(root, "packages/config/src/schema.ts"), "utf8");
    expect(ptBRRest).toContain("const ptBRRestData: LocaleStrings =");
    expect(ptBRRest).toContain("export const ptBRRest = ptBRRestData as unknown as typeof enRest;");
    expect(configSchema).toContain("z.core.$ZodType");
  });

  test("pooled savepoint supports repeatable read / read only transactions and restores set_config locals", async () => {
    const h = await createTestDatabase();
    try {
      const rows = await h.db.transaction(async (tx) => tx.select().from(schema.users), {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      });
      expect(Array.isArray(rows)).toBe(true);

      let caught: unknown = null;
      try {
        await h.db.transaction(
          async (tx) => {
            await tx.insert(schema.users).values({ id: "u-ro-fail", name: "RO", email: "ro@example.com" });
          },
          { isolationLevel: "repeatable read", accessMode: "read only" },
        );
      } catch (err) {
        caught = err;
      }
      const errObj = caught as { code?: string; cause?: { code?: string }; message?: string } | null;
      const code = errObj?.cause?.code ?? errObj?.code;
      expect(code === "25006" || /read-only/i.test(String(caught))).toBe(true);

      await h.db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('statement_timeout', '15000', true)`);
      });
      const after = rowsOf<{ statement_timeout: string }>(await h.db.execute(sql`show statement_timeout`));
      expect(after[0]?.statement_timeout).toBe("0");
    } finally {
      await h.close();
    }
  });

  test("geometry checker rules.js and check.ts keep per-pass style/text/glyph caches and resize deduplication", () => {
    const root = join(import.meta.dir, "../../..");
    const rules = readFileSync(join(root, "scripts/geometry/rules.js"), "utf8");
    const check = readFileSync(join(root, "scripts/geometry/check.ts"), "utf8");
    expect(rules).toContain("styleCache = new Map()");
    expect(rules).toContain("visibleTextCache = new Map()");
    expect(rules).toContain("glyphCount.get(p)");
    expect(check).toContain("width !== lastWidth || height !== lastHeight");
    expect(check).toContain("touch !== lastTouch");
  });
});
