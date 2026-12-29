import { afterAll, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import {
  createDatabase,
  EXTRA_COLUMNS,
  LISTEN_CLIENT_OPTIONS,
  MIGRATIONS_LOCK_OPTIONS,
  rowsOf,
  schema,
  sql,
} from "../src";
import { openPglite, restorePglite } from "../src/pglite";
import { createTestDatabase } from "./pglite";

setDefaultTimeout(30_000);

function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
}

const ADDED_INDEXES = [
  "whatsapp_chats_kanban_card_idx",
  "whatsapp_chats_deal_stage_idx",
  "artifact_versions_run_id_idx",
  "bug_report_invites_user_org_idx",
  "db_queries_connection_id_idx",
  "db_agent_policies_connection_id_idx",
  "db_connections_created_by_user_id_idx",
  "scroll_tests_artifact_id_idx",
  "scroll_tests_created_by_idx",
  "scroll_test_answers_org_id_idx",
  "content_reports_reporter_user_id_idx",
  "user_blocks_blocker_user_id_idx",
  "user_blocks_blocked_user_id_idx",
  "signature_requests_agent_id_idx",
  "signature_requests_requested_for_user_id_idx",
  "composio_relay_usage_days_installation_id_idx",
  "integration_app_channels_org_id_idx",
  "integration_apps_created_by_user_id_idx",
] as const;

const PARTIAL_INDEXES = [
  "whatsapp_chats_kanban_card_idx",
  "whatsapp_chats_deal_stage_idx",
  "artifact_versions_run_id_idx",
  "bug_report_invites_user_org_idx",
  "db_connections_created_by_user_id_idx",
  "signature_requests_requested_for_user_id_idx",
  "integration_apps_created_by_user_id_idx",
] as const;

describe("restorePglite bulk durability and directive handling", () => {
  const root = mkdtempSync(join(tmpdir(), "dougbot-restore-opt-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  function multiTxDump(txCount: number): string {
    return [
      "CREATE TABLE restore_items (id integer primary key, body text not null);",
      ...Array.from(
        { length: txCount },
        (_, i) => `BEGIN; INSERT INTO restore_items VALUES (${i}, 'row-${i}'); COMMIT;`,
      ),
    ].join("\n");
  }

  async function countRestoreFsyncs(name: string, dump: string): Promise<number> {
    const dir = join(root, name);
    const spy = spyOn(fs, "fsyncSync");
    try {
      await restorePglite(dir, dump);
      return spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
  }

  test("batches WAL flushes across transactions instead of fsyncing every commit, while still checkpointing durably", async () => {
    const smallFsyncs = await countRestoreFsyncs("small", multiTxDump(10));
    const largeFsyncs = await countRestoreFsyncs("large", multiTxDump(150));

    // Durability is preserved: CHECKPOINT + shutdown still syncs the database files to disk.
    expect(smallFsyncs).toBeGreaterThan(0);
    expect(largeFsyncs).toBeGreaterThan(0);
    // Adding 140 extra committed transactions must NOT add 140 per-commit WAL fsyncs.
    expect(largeFsyncs - smallFsyncs).toBeLessThan(20);

    // Reopening the restored folder confirms all rows survived on disk and synchronous_commit is back on.
    const { pg, ready } = openPglite(join(root, "large"));
    try {
      await ready;
      const count = await pg.query<{ n: number }>("SELECT count(*)::int AS n FROM restore_items");
      expect(count.rows[0]?.n).toBe(150);
      const setting = await pg.query<{ v: string }>("SELECT current_setting('synchronous_commit') AS v");
      expect(setting.rows[0]?.v).toBe("on");
    } finally {
      await pg.close();
    }
  });

  test("strips psql \\restrict / \\unrestrict lines when present and preserves data when absent", async () => {
    const withBoth = [
      "\\restrict AbCd1234",
      "CREATE TABLE t_restrict (id integer primary key, note text not null);",
      "INSERT INTO t_restrict VALUES (1, 'plain row');",
      "\\unrestrict AbCd1234",
    ].join("\n");
    const withOnlyUnrestrict = [
      "CREATE TABLE t_unrestrict (id integer primary key);",
      "INSERT INTO t_unrestrict VALUES (7);",
      "\\unrestrict ZyXw9876",
    ].join("\n");
    const withoutDirectives = [
      "CREATE TABLE t_plain (id integer primary key, note text not null);",
      "INSERT INTO t_plain VALUES (2, 'no directives');",
    ].join("\n");

    const dirBoth = join(root, "restrict-both");
    const dirOnly = join(root, "restrict-only");
    const dirPlain = join(root, "restrict-plain");

    await restorePglite(dirBoth, withBoth);
    await restorePglite(dirOnly, withOnlyUnrestrict);
    await restorePglite(dirPlain, withoutDirectives);

    for (const [dir, query, expected] of [
      [dirBoth, "SELECT note AS v FROM t_restrict WHERE id = 1", "plain row"],
      [dirOnly, "SELECT id::text AS v FROM t_unrestrict", "7"],
      [dirPlain, "SELECT note AS v FROM t_plain WHERE id = 2", "no directives"],
    ] as const) {
      const { pg, ready } = openPglite(dir);
      try {
        await ready;
        const { rows } = await pg.query<{ v: string }>(query);
        expect(rows[0]?.v).toBe(expected);
      } finally {
        await pg.close();
      }
    }
  });

  test("releases the folder lock cleanly if a dump fails mid-restore", async () => {
    const dir = join(root, "bad-dump");
    await expect(
      restorePglite(dir, "CREATE TABLE ok (id int); SELECT * FROM nonexistent_table_xyz;"),
    ).rejects.toThrow();
    // If close() did not run in finally, reopening the folder would throw DatabaseInUseError.
    const { pg, ready } = openPglite(dir);
    try {
      await ready;
      const { rows } = await pg.query<{ x: number }>("SELECT 1 AS x");
      expect(rows[0]?.x).toBe(1);
    } finally {
      await pg.close();
    }
  });
});

describe("auxiliary Postgres clients skip unnecessary pg_type catalog fetches", () => {
  test("listenClient and migrate lock options disable fetch_types (and prepare on lock) while preserving main pool defaults", async () => {
    const handle = createDatabase({ url: "postgres://u:p@127.0.0.1:1/x", poolMax: 2 });
    const listen = handle.listenClient?.();
    const lock = postgres("postgres://u:p@127.0.0.1:1/x", MIGRATIONS_LOCK_OPTIONS);
    try {
      expect(listen).toBeDefined();
      expect(LISTEN_CLIENT_OPTIONS.fetch_types).toBe(false);
      expect(listen?.options.fetch_types).toBe(false);
      expect(listen?.options.max).toBe(1);
      expect(listen?.options.max_lifetime).toBeNull();

      expect(MIGRATIONS_LOCK_OPTIONS.fetch_types).toBe(false);
      expect(MIGRATIONS_LOCK_OPTIONS.prepare).toBe(false);
      expect(lock.options.fetch_types).toBe(false);
      expect(lock.options.prepare).toBe(false);
      expect(lock.options.max).toBe(1);
      expect(lock.options.max_lifetime).toBeNull();

      // Main application pool keeps type discovery and prepared statements intact.
      expect(handle.client?.options.fetch_types).toBe(true);
      expect(handle.client?.options.prepare).toBe(true);
    } finally {
      await listen?.end({ timeout: 0 });
      await lock.end({ timeout: 0 });
      await handle.close();
    }
  });
});

describe("additive WhatsApp funnel, artifact run, bug-report invite, and FK cascade indexes", () => {
  test("all 18 indexes are declared in EXTRA_COLUMNS, exist in pg_indexes, and are chosen by EXPLAIN", async () => {
    for (const name of ADDED_INDEXES) {
      expect(EXTRA_COLUMNS.some((stmt) => stmt.includes(`"${name}"`))).toBe(true);
    }

    const { db, close } = await createTestDatabase();
    try {
      const idxRows = rowsOf<{ indexname: string; indexdef: string }>(
        await db.execute(sql`
          SELECT indexname, indexdef
          FROM pg_indexes
          WHERE schemaname = 'public'
            AND indexname IN (${sql.join(
              ADDED_INDEXES.map((n) => sql`${n}`),
              sql`, `,
            )})
          ORDER BY indexname
        `),
      );
      expect(idxRows.map((r) => r.indexname)).toEqual([...ADDED_INDEXES].sort());

      const defByName = new Map(idxRows.map((r) => [r.indexname, r.indexdef]));
      for (const name of PARTIAL_INDEXES) {
        expect(defByName.get(name)).toContain(" WHERE ");
      }
      expect(defByName.get("whatsapp_chats_deal_stage_idx")).toContain("deal ->> 'stage'");

      // Seed multi-tenant data (30 orgs, 30 agents, 60 users, ~1000 rows per table) so planner reliably picks indexes.
      const orgs = await db
        .insert(schema.organizations)
        .values(Array.from({ length: 30 }, (_, i) => ({ name: `Org-${i}` })))
        .returning();
      const org0 = must(orgs[0], "org0");
      const orgRare = must(orgs[29], "orgRare");
      const orgIds = orgs.map((o) => o.id);

      const userIds = Array.from({ length: 60 }, (_, i) => `u-${i}`);
      await db.insert(schema.users).values(userIds.map((id) => ({ id, name: id, email: `${id}@example.com` })));
      const targetUser = "u-58";

      const agents = await db
        .insert(schema.agents)
        .values(
          orgIds.map((orgId, i) => ({
            orgId,
            name: `Agent-${i}`,
            handle: `agent-${i}`,
            model: "claude-sonnet-5-5",
          })),
        )
        .returning();
      const targetAgent = must(agents[0], "targetAgent");
      const agentIds = agents.map((a) => a.id);

      const channels = await db
        .insert(schema.channels)
        .values(orgIds.map((orgId, i) => ({ orgId, name: `ch-${i}` })))
        .returning();
      const ch0 = must(channels[0], "ch0");
      const chRare = must(channels[29], "chRare");

      const [waAccount] = await db
        .insert(schema.whatsappAccounts)
        .values({
          orgId: org0.id,
          label: "Sales",
          instanceId: "inst-1",
          tokenCiphertext: "c",
          wrappedDataKey: "k",
          kekId: "kek",
          hookHash: "hook-1",
        })
        .returning();
      if (!waAccount) throw new Error("missing whatsapp account");

      const targetCardId = Bun.randomUUIDv7();
      await db.execute(sql`
        INSERT INTO whatsapp_chats (id, org_id, account_id, jid, name, kanban_card_id, deal)
        SELECT
          gen_random_uuid(),
          ${org0.id}::uuid,
          ${waAccount.id}::uuid,
          '55119' || lpad(g::text, 8, '0') || '@s.whatsapp.net',
          'Lead ' || g,
          CASE WHEN g = 500 THEN ${targetCardId}::uuid WHEN g % 5 = 0 THEN gen_random_uuid() ELSE NULL END,
          CASE
            WHEN g = 500 THEN '{"version":"v1","stage":"rare_stage","amountCents":5000,"proposal":"","nextStep":"","followUpAt":null,"closedAt":null}'::jsonb
            WHEN g % 3 = 0 THEN jsonb_build_object('version','v1','stage','stage_' || (g % 8),'amountCents',100,'proposal','','nextStep','','followUpAt',null,'closedAt',null)
            ELSE NULL
          END
        FROM generate_series(1, 1000) g
      `);

      const artifacts = await db
        .insert(schema.artifacts)
        .values(
          orgIds.map((orgId, i) => ({
            orgId,
            kind: "document" as const,
            title: `Doc-${i}`,
            createdByType: "person",
            createdById: targetUser,
            updatedByType: "person",
            updatedById: targetUser,
          })),
        )
        .returning();
      const targetArtifact = must(artifacts[0], "targetArtifact");
      const targetRunId = Bun.randomUUIDv7();
      await db.execute(sql`
        INSERT INTO artifact_versions (id, org_id, artifact_id, version, blob_key, content_type, size, sha256, author_type, author_id, run_id)
        SELECT
          gen_random_uuid(),
          ${org0.id}::uuid,
          ${targetArtifact.id}::uuid,
          g,
          'blob/' || g,
          'text/plain',
          10,
          md5(g::text),
          'agent',
          ${targetAgent.id}::text,
          CASE WHEN g = 500 THEN ${targetRunId}::uuid WHEN g % 2 = 0 THEN gen_random_uuid() ELSE NULL END
        FROM generate_series(1, 1000) g
      `);

      await db.execute(sql`
        INSERT INTO bug_report_invites (id, org_id, token_hash, used_by_user_id)
        SELECT
          gen_random_uuid(),
          ${org0.id}::uuid,
          'tok-' || g,
          CASE WHEN g = 500 THEN ${targetUser} WHEN g % 4 = 0 THEN 'u-' || (g % 30) ELSE NULL END
        FROM generate_series(1, 1000) g
      `);

      const [conn1] = await db
        .insert(schema.dbConnections)
        .values({
          orgId: org0.id,
          label: "Primary",
          host: "localhost",
          database: "app",
          username: "ro",
          secretCiphertext: "c",
          wrappedDataKey: "k",
          kekId: "kek",
          createdByUserId: targetUser,
        })
        .returning();
      if (!conn1) throw new Error("missing db connection");
      await db.execute(sql`
        INSERT INTO db_connections (id, org_id, label, host, database, username, secret_ciphertext, wrapped_data_key, kek_id, created_by_user_id)
        SELECT
          gen_random_uuid(),
          (ARRAY[${sql.join(
            orgIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )}])[1 + (g % 30)],
          'Conn-' || g,
          'localhost', 'db', 'ro', 'c', 'k', 'kek',
          CASE WHEN g % 5 = 0 THEN 'u-' || (g % 30) ELSE NULL END
        FROM generate_series(1, 800) g
      `);
      const otherConnId = must(
        rowsOf<{ id: string }>(
          await db.execute(sql`SELECT id FROM db_connections WHERE id <> ${conn1.id}::uuid LIMIT 1`),
        )[0]?.id,
        "otherConnId",
      );

      await db.execute(sql`
        INSERT INTO db_queries (id, org_id, agent_id, connection_id, kind, statement)
        SELECT
          gen_random_uuid(),
          (ARRAY[${sql.join(
            orgIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )}])[1 + (g % 30)],
          (ARRAY[${sql.join(
            agentIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )}])[1 + (g % 30)],
          CASE WHEN g = 1 THEN ${conn1.id}::uuid ELSE ${otherConnId}::uuid END,
          'query', 'SELECT 1'
        FROM generate_series(1, 1000) g
      `);
      await db.execute(sql`
        INSERT INTO db_agent_policies (org_id, agent_id, connection_id)
        SELECT
          ${org0.id}::uuid,
          gen_random_uuid(),
          CASE WHEN g = 1 THEN ${conn1.id}::uuid ELSE ${otherConnId}::uuid END
        FROM generate_series(1, 800) g
      `);

      const targetScrollId = Bun.randomUUIDv7();
      const otherArtifactIds = artifacts.slice(1).map((a) => a.id);
      await db.execute(sql`
        INSERT INTO scroll_tests (id, org_id, created_by, artifact_id, artifact_version, media, offer, token_hash)
        SELECT
          CASE WHEN g = 1 THEN ${targetScrollId}::uuid ELSE gen_random_uuid() END,
          (ARRAY[${sql.join(
            orgIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )}])[1 + (g % 30)],
          CASE WHEN g = 1 THEN ${targetUser} ELSE 'u-' || (g % 30) END,
          CASE WHEN g = 1 THEN ${targetArtifact.id}::uuid ELSE (ARRAY[${sql.join(
            otherArtifactIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )}])[1 + (g % 29)] END,
          1, 'image', 'offer', 'st-' || g
        FROM generate_series(1, 1000) g
      `);
      await db.execute(sql`
        INSERT INTO scroll_test_answers (id, org_id, test_id, respondent, seen)
        SELECT
          gen_random_uuid(),
          CASE WHEN g = 1 THEN ${orgRare.id}::uuid ELSE (ARRAY[${sql.join(
            orgIds.slice(0, 29).map((id) => sql`${id}::uuid`),
            sql`, `,
          )}])[1 + (g % 29)] END,
          ${targetScrollId}::uuid,
          'resp-' || g, 'yes'
        FROM generate_series(1, 1000) g
      `);

      await db.execute(sql`
        INSERT INTO content_reports (id, org_id, channel_id, message_id, author_type, reporter_user_id, reason)
        SELECT
          gen_random_uuid(),
          (ARRAY[${sql.join(
            orgIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )}])[1 + (g % 30)],
          ${ch0.id}::uuid,
          gen_random_uuid(),
          'person',
          CASE WHEN g = 1 THEN ${targetUser} ELSE 'u-' || (g % 30) END,
          'spam'
        FROM generate_series(1, 1000) g
      `);
      await db.execute(sql`
        INSERT INTO user_blocks (org_id, blocker_user_id, blocked_user_id)
        SELECT
          (ARRAY[${sql.join(
            orgIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )}])[1 + (g % 30)],
          'u-' || ((g - 1) % 25),
          'u-' || (30 + (((g - 1) / 25) % 25))
        FROM generate_series(1, 1200) g
        ON CONFLICT DO NOTHING
      `);
      await db.execute(sql`
        INSERT INTO user_blocks (org_id, blocker_user_id, blocked_user_id)
        VALUES (${org0.id}::uuid, ${targetUser}, 'u-59')
      `);

      await db.execute(sql`
        INSERT INTO signature_requests (id, org_id, agent_id, run_id, channel_id, requested_for_user_id, file_id, file_kind, file_title, why, next_step, expires_at)
        SELECT
          gen_random_uuid(),
          (ARRAY[${sql.join(
            orgIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )}])[1 + (g % 30)],
          CASE WHEN g = 1 THEN ${targetAgent.id}::uuid ELSE (ARRAY[${sql.join(
            agentIds.slice(1).map((id) => sql`${id}::uuid`),
            sql`, `,
          )}])[1 + (g % 29)] END,
          gen_random_uuid(),
          ${ch0.id}::uuid,
          CASE WHEN g = 1 THEN ${targetUser} WHEN g % 3 = 0 THEN 'u-' || (g % 30) ELSE NULL END,
          ${targetArtifact.id}::uuid,
          'pdf', 'Agreement', 'sign', 'continue', now() + interval '1 day'
        FROM generate_series(1, 1000) g
      `);

      const targetInstId = Bun.randomUUIDv7();
      const otherInstId = Bun.randomUUIDv7();
      await db.execute(sql`
        INSERT INTO composio_relay_installations (id, secret_hash, webhook_secret)
        VALUES (${targetInstId}::uuid, 'sec-1', 'wh-1'), (${otherInstId}::uuid, 'sec-2', 'wh-2')
      `);
      await db.execute(sql`
        INSERT INTO composio_relay_usage_days (day, installation_id, toolkit)
        SELECT
          date '2022-01-01' + (g % 500),
          CASE WHEN g = 1 THEN ${targetInstId}::uuid ELSE ${otherInstId}::uuid END,
          'tk-' || (g / 500)
        FROM generate_series(1, 1000) g
      `);

      await db.execute(sql`
        INSERT INTO integration_apps (id, org_id, name, created_by_user_id)
        SELECT
          gen_random_uuid(),
          (ARRAY[${sql.join(
            orgIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )}])[1 + (g % 30)],
          'App-' || g,
          CASE WHEN g = 1 THEN ${targetUser} WHEN g % 4 = 0 THEN 'u-' || (g % 30) ELSE NULL END
        FROM generate_series(1, 800) g
      `);
      await db.execute(sql`
        INSERT INTO integration_app_channels (org_id, app_id, channel_id)
        SELECT
          CASE WHEN g = 1 THEN ${orgRare.id}::uuid ELSE ${org0.id}::uuid END,
          a.id,
          CASE WHEN g = 1 THEN ${chRare.id}::uuid ELSE ${ch0.id}::uuid END
        FROM (SELECT id, row_number() OVER () AS g FROM integration_apps) a
      `);

      await db.execute(sql`ANALYZE`);

      const checks: [string, ReturnType<typeof sql>][] = [
        [
          "whatsapp_chats_kanban_card_idx",
          sql`SELECT id FROM whatsapp_chats WHERE org_id = ${org0.id}::uuid AND account_id = ${waAccount.id}::uuid AND kanban_card_id = ${targetCardId}::uuid`,
        ],
        [
          "whatsapp_chats_deal_stage_idx",
          sql`SELECT id FROM whatsapp_chats WHERE org_id = ${org0.id}::uuid AND account_id = ${waAccount.id}::uuid AND (deal->>'stage') = 'rare_stage'`,
        ],
        ["artifact_versions_run_id_idx", sql`SELECT id FROM artifact_versions WHERE run_id = ${targetRunId}::uuid`],
        [
          "bug_report_invites_user_org_idx",
          sql`SELECT id FROM bug_report_invites WHERE used_by_user_id = ${targetUser} AND org_id = ${org0.id}::uuid`,
        ],
        ["db_queries_connection_id_idx", sql`SELECT id FROM db_queries WHERE connection_id = ${conn1.id}::uuid`],
        [
          "db_agent_policies_connection_id_idx",
          sql`SELECT agent_id FROM db_agent_policies WHERE connection_id = ${conn1.id}::uuid`,
        ],
        [
          "db_connections_created_by_user_id_idx",
          sql`SELECT id FROM db_connections WHERE created_by_user_id = ${targetUser}`,
        ],
        [
          "scroll_tests_artifact_id_idx",
          sql`SELECT id FROM scroll_tests WHERE artifact_id = ${targetArtifact.id}::uuid`,
        ],
        ["scroll_tests_created_by_idx", sql`SELECT id FROM scroll_tests WHERE created_by = ${targetUser}`],
        ["scroll_test_answers_org_id_idx", sql`SELECT id FROM scroll_test_answers WHERE org_id = ${orgRare.id}::uuid`],
        [
          "content_reports_reporter_user_id_idx",
          sql`SELECT id FROM content_reports WHERE reporter_user_id = ${targetUser}`,
        ],
        [
          "user_blocks_blocker_user_id_idx",
          sql`SELECT blocked_user_id FROM user_blocks WHERE blocker_user_id = ${targetUser}`,
        ],
        [
          "user_blocks_blocked_user_id_idx",
          sql`SELECT blocker_user_id FROM user_blocks WHERE blocked_user_id = 'u-59'`,
        ],
        [
          "signature_requests_agent_id_idx",
          sql`SELECT id FROM signature_requests WHERE agent_id = ${targetAgent.id}::uuid`,
        ],
        [
          "signature_requests_requested_for_user_id_idx",
          sql`SELECT id FROM signature_requests WHERE requested_for_user_id = ${targetUser}`,
        ],
        [
          "composio_relay_usage_days_installation_id_idx",
          sql`SELECT day FROM composio_relay_usage_days WHERE installation_id = ${targetInstId}::uuid`,
        ],
        [
          "integration_app_channels_org_id_idx",
          sql`SELECT app_id FROM integration_app_channels WHERE org_id = ${orgRare.id}::uuid`,
        ],
        [
          "integration_apps_created_by_user_id_idx",
          sql`SELECT id FROM integration_apps WHERE created_by_user_id = ${targetUser}`,
        ],
      ];

      for (const [indexName, query] of checks) {
        const plan = rowsOf<{ "QUERY PLAN": string }>(await db.execute(sql`EXPLAIN ${query}`))
          .map((r) => r["QUERY PLAN"])
          .join("\n");
        expect(plan, `expected ${indexName} to be used in plan:\n${plan}`).toContain(indexName);
        expect(plan, `expected non-Seq Scan plan for ${indexName}:\n${plan}`).not.toContain("Seq Scan");
      }
    } finally {
      await close();
    }
  });
});
