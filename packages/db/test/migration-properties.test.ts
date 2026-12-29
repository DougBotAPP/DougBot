import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { createDatabase, MIGRATIONS_LOCK, migrateInSteps, migrationsFolder, rowsOf } from "../src/client";
import { appliedMigrations, MigrationMismatchError } from "../src/migration-guard";
import { migrationSteps } from "../src/migration-steps";
import { createTestDatabase, runMigration, statementsDuring } from "./pglite";

const files = readMigrationFiles({ migrationsFolder });

test("d7f39b8dba b1cbe33e18: every upgrade preserves order, commits enum additions and isolates concurrent DDL", () => {
  const plain = "select 1 -- create index concurrently";
  const add = "alter type color ADD VALUE 'red'";
  const create = "-- no transaction\n CREATE UNIQUE INDEX CONCURRENTLY i on t (x)";
  const drop = "drop index concurrently if exists i";
  function check(pending: { sql: string[] }[]) {
    const steps = migrationSteps(pending);
    let at = 0;
    for (const step of steps) {
      expect(step.migrations.length).toBeGreaterThan(0);
      for (const migration of step.migrations) {
        expect(pending[at++]).toBe(migration);
        const ddl = migration.sql.map((s) => s.replace(/--.*/g, "")).join("\n");
        const concurrent = /index\s+concurrently/i.test(ddl);
        expect(step.concurrent).toBe(concurrent);
        if (concurrent) expect(step.migrations.length).toBe(1);
        if (/add value/i.test(ddl)) expect(step.migrations.at(-1)).toBe(migration);
      }
    }
    expect(at).toBe(pending.length);
  }
  for (let i = 0; i <= files.length; i++) check(files.slice(i));
  for (let n = 0; n <= 5; n++) {
    for (let pattern = 0; pattern < 4 ** n; pattern++) {
      const statements = [plain, add, create, drop] as const;
      check(Array.from({ length: n }, (_, i) => ({ sql: [statements[(pattern >> (2 * i)) & 3] ?? plain] })));
    }
  }
});

test("be9effeec7 54ede7b80b: the current journal takes two reads, mismatches abort before any DDL", async () => {
  const { db, close } = await createTestDatabase();
  try {
    for (const index of [-1, 0, Math.floor(files.length / 2), files.length - 1]) {
      const file = files[index];
      if (file)
        await db.execute(
          sql`update drizzle.__drizzle_migrations set hash = 'changed' where created_at = ${file.folderMillis}`,
        );
      const queries = await statementsDuring(async () => {
        const run = migrateInSteps(db, migrationsFolder, files.length);
        if (file) await expect(run).rejects.toBeInstanceOf(MigrationMismatchError);
        else await run;
      });
      expect(queries).toHaveLength(2);
      for (const q of queries) expect(q.trim()).toMatch(/^select\b/i);
      if (file)
        await db.execute(
          sql`update drizzle.__drizzle_migrations set hash = ${file.hash} where created_at = ${file.folderMillis}`,
        );
    }
  } finally {
    await close();
  }
});

test("e11d9c5eaf 7dd8769891: replay preserves chosen labels and groups automatic names by workspace and owner", async () => {
  const { db, close } = await createTestDatabase();
  try {
    await db.transaction(async (tx) => {
      const accounts: Record<string, unknown>[] = [];
      const expected: string[] = [];
      for (const org of [1, 2]) {
        for (const owner of [null, "ana", "bia"]) {
          const add = (kind: string, label: string, result = label, plan?: string, email?: string) => {
            const id = accounts.length + 1;
            accounts.push({ id, org, owner, kind, label, plan, email });
            expected.push(result);
          };
          for (const plan of ["Plus", "Pro", "Team"]) {
            const blocked = owner === (org === 1 ? null : "ana");
            const label = `Codex ${plan}`;
            const target = `ChatGPT ${plan}`;
            if (blocked) add("codex", target);
            add("codex", label, blocked ? label : target, plan.toLowerCase());
            add("codex", `${label} 2`);
          }
          add("codex", "Codex", "ChatGPT");
          add("codex", "Codex Personal");
          add("claude_code", "Codex");
          add("claude_code", "Claude Max", "Claude", "max", "Ada@example.com");
          add("claude_code", "Claude Personal");
          add("claude_code", "Claude Team 3", "Claude 2");
          add("claude_code", "Claude Pro", "Claude", "pro", "ada@example.com");
          add("claude_code", "Claude Enterprise", "Claude 3");
        }
      }
      // Shadow only the migration's input tables on this transaction's connection.
      await tx.execute(sql`create temporary table machine_accounts on commit drop as
        select id, org as org_id, owner as created_by, kind, label, plan, email, id as created_at,
               1 as machine_id, null::text as provider, 'active' as status
        from jsonb_to_recordset(${JSON.stringify(accounts)}::jsonb)
          as r(id int, org int, owner text, kind text, label text, plan text, email text)`);
      await tx.execute(sql`create temporary table provider_credentials(provider text, label text) on commit drop`);
      for (let replay = 0; replay < 2; replay++) {
        await runMigration(tx, "claude_chatgpt_labels");
        await runMigration(tx, "claude_account_names");
        const labels = rowsOf<{ label: string }>(await tx.execute(sql`select label from machine_accounts order by id`));
        expect(labels.map((r) => r.label)).toEqual(expected);
      }
    });
  } finally {
    await close();
  }
});

test("e17e184e01: replay keeps one latest tool change per reviewer and pending server, including ties", async () => {
  const { db, close } = await createTestDatabase();
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`create temporary table connector_tool_pins on commit drop as
        select o as org_id, c as connection_id, case when c <= o then 'pending' end as pending_fingerprint
        from generate_series(1,2) o, generate_series(1,3) c`);
      await tx.execute(sql`create temporary table notifications on commit drop as
        select o as org_id, u as user_id, o*1000 + u*100 + c*10 + v as id, v/2 as updated_at,
          'connector_tool_changed' as kind, 'connector_tool_changed:'||c||':'||v as group_key,
          jsonb_build_object('version',v) as source, case when v=4 then now() end as done_at
        from generate_series(1,2) o, generate_series(1,3) u, generate_series(1,3) c, generate_series(1,4) v`);
      for (let replay = 0; replay < 2; replay++) {
        await runMigration(tx, "one_tool_change_notice");
        const rows = rowsOf<{ id: number; source: unknown; open: boolean }>(
          await tx.execute(sql`select id, source, done_at is null as open from notifications`),
        );
        expect(rows).toHaveLength(72);
        for (const { id, source, open } of rows) {
          const version = id % 10;
          const connection = Math.floor(id / 10) % 10;
          const kept = connection <= Math.floor(id / 1000) && version === 3;
          expect(open).toBe(kept);
          expect(source).toEqual(kept ? { version, connectionId: String(connection) } : { version });
        }
      }
    });
  } finally {
    await close();
  }
});

const server = process.env.TEST_DATABASE_URL;
test.skipIf(!server)(
  "95d8a83f8e ca064d2a5e: every pool session keeps its JIT setting and failed boots release the migration lock",
  async () => {
    const { db, close } = await createTestDatabase();
    try {
      const [database] = rowsOf<{ name: string }>(await db.execute(sql`select current_database() as name`));
      if (!database?.name.startsWith("dougbot_test_")) throw new Error("expected a disposable database");
      const history = await appliedMigrations(db);
      const clients = [undefined, "on", "off"].map((jit, index) => {
        const url = new URL(server as string);
        url.pathname = `/${database.name}`;
        url.searchParams.delete("database");
        if (jit) url.searchParams.set("jit", jit);
        else url.searchParams.delete("jit");
        const poolMax = index + 1;
        return { handle: createDatabase({ url: url.href, poolMax }), poolMax, jit: jit ?? "off" };
      });
      try {
        for (const { handle, poolMax, jit } of clients) {
          const client = handle.client;
          if (!client) throw new Error("expected a PostgreSQL pool");
          const sessions = await Promise.all(Array.from({ length: poolMax }, () => client.reserve()));
          try {
            for (const conn of sessions) {
              const [row] = await conn`select current_setting('jit') as jit, current_database() as name`;
              expect(row).toMatchObject({ jit, name: database.name });
            }
          } finally {
            for (const conn of sessions) conn.release();
          }
        }
        for (const broken of [true, false]) {
          const first = files[0];
          if (!first) throw new Error("missing migration");
          await db.execute(
            sql`update drizzle.__drizzle_migrations set hash=${broken ? "changed" : first.hash} where created_at=${first.folderMillis}`,
          );
          const boots = await Promise.allSettled(clients.map(({ handle }) => handle.migrate()));
          for (const boot of boots) {
            expect(boot.status).toBe(broken ? "rejected" : "fulfilled");
            if (boot.status === "rejected") expect(boot.reason).toBeInstanceOf(MigrationMismatchError);
          }
          const [lock] = rowsOf<{ free: boolean }>(
            await db.execute(sql`select pg_try_advisory_xact_lock(${MIGRATIONS_LOCK}::bigint) as free`),
          );
          expect(lock?.free).toBe(true);
        }
        expect(await appliedMigrations(db)).toEqual(history);
      } finally {
        await Promise.all(clients.map(({ handle }) => handle.close()));
      }
    } finally {
      await close();
    }
  },
  30000,
);
