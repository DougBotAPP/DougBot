import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { getTableConfig } from "drizzle-orm/pg-core";
import { applyExtraSchema, type Database, rowsOf, schema, sql } from "../src";
import { createTestDatabase } from "./pglite";

setDefaultTimeout(60_000);

const EXPECTED_INDEXES = [
  {
    name: "machine_device_codes_machine_confirmed_idx",
    table: "machine_device_codes",
    schemaTable: schema.machineDeviceCodes,
  },
  { name: "machine_phones_stuck_setup_idx", table: "machine_phones", schemaTable: schema.machinePhones },
  { name: "company_requests_resend_token_idx", table: "company_requests", schemaTable: schema.companyRequests },
  { name: "company_requests_unconfirmed_sent_idx", table: "company_requests", schemaTable: schema.companyRequests },
  { name: "app_tokens_parent_refresh_idx", table: "app_tokens", schemaTable: schema.appTokens },
  { name: "agent_actions_for_you_idx", table: "agent_actions", schemaTable: schema.agentActions },
  { name: "team_incidents_org_retried_run_idx", table: "team_incidents", schemaTable: schema.teamIncidents },
  {
    name: "portal_client_links_client_created_idx",
    table: "portal_client_links",
    schemaTable: schema.portalClientLinks,
  },
  {
    name: "home_widget_requests_widget_kind_created_idx",
    table: "home_widget_requests",
    schemaTable: schema.homeWidgetRequests,
  },
  {
    name: "home_widget_installs_widget_only_idx",
    table: "home_widget_installs",
    schemaTable: schema.homeWidgetInstalls,
  },
  {
    name: "home_widget_state_ops_widget_only_idx",
    table: "home_widget_state_ops",
    schemaTable: schema.homeWidgetStateOps,
  },
  {
    name: "channel_permission_overrides_org_id_idx",
    table: "channel_permission_overrides",
    schemaTable: schema.channelPermissionOverrides,
  },
  { name: "routine_runs_org_created_run_idx", table: "routine_runs", schemaTable: schema.routineRuns },
] as const;

interface PlanNode {
  "Node Type"?: string;
  "Index Name"?: string;
  "Scan Direction"?: string;
  Plans?: PlanNode[];
}

function collectScans(node: PlanNode): Array<{ type: string; index?: string; direction?: string }> {
  const out: Array<{ type: string; index?: string; direction?: string }> = [];
  const walk = (n: PlanNode) => {
    if (n["Node Type"]?.includes("Scan")) {
      out.push({ type: n["Node Type"], index: n["Index Name"], direction: n["Scan Direction"] });
    }
    for (const child of n.Plans ?? []) walk(child);
  };
  walk(node);
  return out;
}

async function explainScans(db: Database, query: string) {
  const rows = rowsOf<{ "QUERY PLAN": Array<{ Plan: PlanNode }> }>(
    await db.execute(sql.raw(`EXPLAIN (FORMAT JSON) ${query}`)),
  );
  const plan = rows[0]?.["QUERY PLAN"]?.[0]?.Plan;
  if (!plan) throw new Error(`Missing EXPLAIN plan for: ${query}`);
  return collectScans(plan);
}

let db: Database;
let close: (() => Promise<void>) | undefined;

const ORG_COUNT = 40;
const TARGET_ORG = "00000000-0000-4000-8000-000000000005";
const TARGET_AGENT = "11111111-1111-4000-8000-000000000005";
const TARGET_MACHINE = "44444444-4444-4000-8000-000000000020";
const TARGET_PARENT_TOKEN = "55555555-5555-4000-8000-000000000101";
const TARGET_RETRIED_RUN = "66666666-6666-4000-8000-000000000025";
const TARGET_CLIENT = "77777777-7777-4000-8000-000000000042";
const TARGET_WIDGET_A = "88888888-8888-4000-8000-000000000042";
const TARGET_WIDGET_B = "88888888-8888-4000-8000-000000000043";

const SEED_STATEMENTS = [
  `INSERT INTO users (id, email, name)
   SELECT 'u-' || g, 'u' || g || '@example.com', 'User ' || g
   FROM generate_series(1, 50) g`,
  `INSERT INTO organizations (id, name)
   SELECT ('00000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, 'Org ' || g
   FROM generate_series(1, ${ORG_COUNT}) g`,
  `INSERT INTO organization_members (org_id, user_id, role)
   SELECT ('00000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, 'u-1', 'owner'
   FROM generate_series(1, ${ORG_COUNT}) g`,
  `INSERT INTO agents (id, org_id, name, handle, model)
   SELECT ('11111111-1111-4000-8000-' || lpad(g::text, 12, '0'))::uuid,
          ('00000000-0000-4000-8000-' || lpad(((g - 1) % ${ORG_COUNT} + 1)::text, 12, '0'))::uuid,
          'Agent ' || g, 'agent-' || g, 'claude-sonnet-4-5'
   FROM generate_series(1, ${ORG_COUNT * 2}) g`,
  `INSERT INTO channels (id, org_id, name)
   SELECT ('22222222-2222-4000-8000-' || lpad(g::text, 12, '0'))::uuid,
          ('00000000-0000-4000-8000-' || lpad(((g - 1) % ${ORG_COUNT} + 1)::text, 12, '0'))::uuid,
          'chan-' || g
   FROM generate_series(1, 2000) g`,
  `INSERT INTO machine_device_codes (id, org_id, device_code_hash, user_code, status, machine_id, expires_at, created_at)
   SELECT gen_random_uuid(),
          ('00000000-0000-4000-8000-' || lpad(((g - 1) % ${ORG_COUNT} + 1)::text, 12, '0'))::uuid,
          md5('dev-' || g),
          'UC' || lpad(g::text, 6, '0'),
          CASE WHEN g <= 10 THEN 'pending' WHEN g <= 25 THEN 'confirmed' ELSE 'redeemed' END,
          ('44444444-4444-4000-8000-' || lpad(g::text, 12, '0'))::uuid,
          CASE WHEN g <= 10 THEN now() + interval '10 minutes' ELSE now() - interval '1 day' END,
          now() - g * interval '1 minute'
   FROM generate_series(1, 2000) g`,
  `INSERT INTO machine_phones (id, org_id, machine_id, platform, serial, name, state, state_since, stuck_reported_at, deleted_at)
   SELECT gen_random_uuid(),
          ('00000000-0000-4000-8000-' || lpad(((g - 1) % ${ORG_COUNT} + 1)::text, 12, '0'))::uuid,
          ('44444444-4444-4000-8000-' || lpad(((g - 1) % 200 + 1)::text, 12, '0'))::uuid,
          'ios', 'SER-' || g, 'Phone ' || g,
          CASE WHEN g <= 5 THEN 'needs_you' ELSE 'ready' END,
          CASE WHEN g <= 5 THEN now() - interval '20 minutes' ELSE now() END,
          NULL,
          CASE WHEN g % 4 = 0 THEN now() ELSE NULL END
   FROM generate_series(1, 2000) g`,
  `INSERT INTO company_requests (id, name, email, whatsapp, company, team_size, consent_at, consent_version, confirmed_at, confirm_sent_at, resend_token_hash)
   SELECT gen_random_uuid(), 'Person ' || g, 'c' || g || '@example.com', '+5511999990000',
          'Co ' || g, '6-20', now(), '2026-11-18',
          CASE WHEN g <= 10 THEN NULL ELSE now() - interval '5 days' END,
          now() - interval '10 days',
          CASE WHEN g <= 40 THEN md5('resend-' || g) ELSE NULL END
   FROM generate_series(1, 2000) g`,
  `INSERT INTO app_grants (id, org_id, user_id, kind, display_kind, display_name, scopes)
   SELECT ('33333333-3333-4000-8000-' || lpad(g::text, 12, '0'))::uuid,
          ('00000000-0000-4000-8000-' || lpad(((g - 1) % ${ORG_COUNT} + 1)::text, 12, '0'))::uuid,
          'u-1', 'oauth', 'https', 'App ' || g, ARRAY['read']::text[]
   FROM generate_series(1, 40) g`,
  `INSERT INTO app_tokens (id, org_id, grant_id, kind, token_hash, family_id, parent_id, used_at, revoked_at)
   SELECT gen_random_uuid(),
          ('00000000-0000-4000-8000-' || lpad(((g - 1) % ${ORG_COUNT} + 1)::text, 12, '0'))::uuid,
          ('33333333-3333-4000-8000-' || lpad(((g - 1) % 40 + 1)::text, 12, '0'))::uuid,
          CASE WHEN g % 2 = 0 THEN 'access' ELSE 'refresh' END,
          md5('tok-' || g),
          ('33333333-3333-4000-8000-' || lpad(((g - 1) % 40 + 1)::text, 12, '0'))::uuid,
          CASE WHEN g % 2 = 1 THEN ('55555555-5555-4000-8000-' || lpad(g::text, 12, '0'))::uuid ELSE NULL END,
          CASE WHEN g = 101 THEN NULL ELSE now() END,
          NULL
   FROM generate_series(1, 2000) g`,
  `INSERT INTO agent_actions (id, org_id, agent_id, channel_id, requested_by_user_id, kind, target_type, target_id, undoable_until, undone_at, created_at)
   SELECT gen_random_uuid(),
          ('00000000-0000-4000-8000-' || lpad(((g - 1) % ${ORG_COUNT} + 1)::text, 12, '0'))::uuid,
          ('11111111-1111-4000-8000-' || lpad(((g - 1) % ${ORG_COUNT} + 1)::text, 12, '0'))::uuid,
          ('22222222-2222-4000-8000-' || lpad(((g - 1) % 200 + 1)::text, 12, '0'))::uuid,
          CASE WHEN g % 5 = 0 THEN NULL ELSE 'u-' || ((g - 1) % 50 + 1) END,
          CASE WHEN g % 4 = 0 THEN 'memory.save' ELSE 'task.create' END,
          'issue', 't-' || g, now() + interval '1 day',
          CASE WHEN g % 10 = 0 THEN now() ELSE NULL END,
          now() - g * interval '1 minute'
   FROM generate_series(1, 2500) g`,
  `INSERT INTO team_incidents (id, org_id, target_agent_id, channel_id, kind, detail, retried_run_id, created_at)
   SELECT gen_random_uuid(),
          ('00000000-0000-4000-8000-' || lpad(((g - 1) % ${ORG_COUNT} + 1)::text, 12, '0'))::uuid,
          ('11111111-1111-4000-8000-' || lpad(((g - 1) % ${ORG_COUNT} + 1)::text, 12, '0'))::uuid,
          ('22222222-2222-4000-8000-' || lpad(((g - 1) % ${ORG_COUNT} + 1)::text, 12, '0'))::uuid,
          'failed', 'err ' || g,
          CASE WHEN g % 5 = 0 THEN ('66666666-6666-4000-8000-' || lpad(g::text, 12, '0'))::uuid ELSE NULL END,
          now() - g * interval '1 minute'
   FROM generate_series(1, 2000) g`,
  `INSERT INTO portal_clients (id, org_id, client, name)
   SELECT ('77777777-7777-4000-8000-' || lpad(g::text, 12, '0'))::uuid,
          ('00000000-0000-4000-8000-' || lpad(((g - 1) % ${ORG_COUNT} + 1)::text, 12, '0'))::uuid,
          'client-' || g, 'Client ' || g
   FROM generate_series(1, 500) g`,
  `INSERT INTO portal_client_links (id, org_id, client_id, token_hash, created_at, revoked_at)
   SELECT gen_random_uuid(),
          ('00000000-0000-4000-8000-' || lpad(((g - 1) % ${ORG_COUNT} + 1)::text, 12, '0'))::uuid,
          ('77777777-7777-4000-8000-' || lpad(((g - 1) % 500 + 1)::text, 12, '0'))::uuid,
          md5('pcl-' || g),
          now() - g * interval '1 minute',
          CASE WHEN g % 3 = 0 THEN now() ELSE NULL END
   FROM generate_series(1, 2000) g`,
  `INSERT INTO home_widgets (id, org_id, owner_user_id, title, spec)
   SELECT ('88888888-8888-4000-8000-' || lpad(g::text, 12, '0'))::uuid,
          ('00000000-0000-4000-8000-' || lpad(((g - 1) % ${ORG_COUNT} + 1)::text, 12, '0'))::uuid,
          'u-1', 'Widget ' || g, '{}'::jsonb
   FROM generate_series(1, 400) g`,
  `INSERT INTO home_widget_requests (id, org_id, widget_id, kind, answer, answer_expires_at, created_at)
   SELECT gen_random_uuid(),
          ('00000000-0000-4000-8000-' || lpad(((g - 1) % ${ORG_COUNT} + 1)::text, 12, '0'))::uuid,
          ('88888888-8888-4000-8000-' || lpad(((g - 1) % 400 + 1)::text, 12, '0'))::uuid,
          CASE WHEN g % 3 = 0 THEN 'action' ELSE 'ask' END,
          CASE WHEN g % 2 = 0 THEN 'cached answer' ELSE NULL END,
          now() + ((g % 48) - 24) * interval '1 hour',
          now() - g * interval '1 minute'
   FROM generate_series(1, 2500) g`,
  `INSERT INTO home_widget_installs (id, org_id, widget_id, user_id, device_id, token_hash, created_at)
   SELECT gen_random_uuid(),
          ('00000000-0000-4000-8000-' || lpad(((g - 1) % ${ORG_COUNT} + 1)::text, 12, '0'))::uuid,
          ('88888888-8888-4000-8000-' || lpad(((g - 1) % 400 + 1)::text, 12, '0'))::uuid,
          'u-1', 'dev-' || g, md5('hwi-' || g),
          now() - g * interval '1 minute'
   FROM generate_series(1, 2000) g`,
  `INSERT INTO home_widget_state_ops (id, org_id, widget_id, actor_key, op_id, received_at)
   SELECT gen_random_uuid(),
          ('00000000-0000-4000-8000-' || lpad(((g - 1) % ${ORG_COUNT} + 1)::text, 12, '0'))::uuid,
          ('88888888-8888-4000-8000-' || lpad(((g - 1) % 400 + 1)::text, 12, '0'))::uuid,
          'u-1', 'op-' || g, now()
   FROM generate_series(1, 2000) g`,
  `INSERT INTO channel_permission_overrides (id, org_id, channel_id, user_id)
   SELECT gen_random_uuid(),
          ('00000000-0000-4000-8000-' || lpad(((g - 1) % ${ORG_COUNT} + 1)::text, 12, '0'))::uuid,
          ('22222222-2222-4000-8000-' || lpad(g::text, 12, '0'))::uuid,
          'u-1'
   FROM generate_series(1, 2000) g`,
  `INSERT INTO routines (id, org_id, agent_id, name, prompt, target, trigger_type)
   SELECT ('99999999-9999-4000-8000-' || lpad(g::text, 12, '0'))::uuid,
          ('00000000-0000-4000-8000-' || lpad(((g - 1) % ${ORG_COUNT} + 1)::text, 12, '0'))::uuid,
          ('11111111-1111-4000-8000-' || lpad(((g - 1) % ${ORG_COUNT} + 1)::text, 12, '0'))::uuid,
          'Routine ' || g, 'Check status', '{"type":"dm"}'::jsonb, 'schedule'
   FROM generate_series(1, 80) g`,
  `INSERT INTO routine_runs (id, org_id, routine_id, at, trigger, agent_run_id, status, created_at)
   SELECT gen_random_uuid(),
          ('00000000-0000-4000-8000-' || lpad(((g - 1) % ${ORG_COUNT} + 1)::text, 12, '0'))::uuid,
          ('99999999-9999-4000-8000-' || lpad(((g - 1) % 80 + 1)::text, 12, '0'))::uuid,
          now() - g * interval '1 hour',
          'schedule',
          CASE WHEN g % 3 = 0 THEN gen_random_uuid() ELSE NULL END,
          'reported',
          now() - (g % 180) * interval '1 day'
   FROM generate_series(1, 2500) g`,
  "ANALYZE",
];

beforeAll(async () => {
  ({ db, close } = await createTestDatabase());
  try {
    for (const stmt of SEED_STATEMENTS) await db.execute(sql.raw(stmt));
  } catch (error) {
    await close();
    close = undefined;
    throw error;
  }
});

afterAll(async () => {
  if (close) {
    await close();
    close = undefined;
  }
});

describe("partial and composite indexes", () => {
  test("all 13 indexes are installed, valid, ASC-only B-tree, idempotent, and mirrored in Drizzle schema", async () => {
    const names = EXPECTED_INDEXES.map((e) => e.name);
    const pgRows = rowsOf<{ indexname: string; tablename: string; indexdef: string; indisvalid: boolean }>(
      await db.execute(
        sql.raw(`
          SELECT i.indexname, i.tablename, i.indexdef, idx.indisvalid
          FROM pg_indexes i
          JOIN pg_class c ON c.relname = i.indexname
          JOIN pg_index idx ON idx.indexrelid = c.oid
          WHERE i.schemaname = 'public'
            AND i.indexname IN (${names.map((n) => `'${n}'`).join(", ")})
          ORDER BY i.indexname
        `),
      ),
    );

    expect(pgRows.map((r) => r.indexname)).toEqual([...names].sort());
    for (const row of pgRows) {
      const expected = EXPECTED_INDEXES.find((e) => e.name === row.indexname);
      if (!expected) throw new Error(`Unexpected index: ${row.indexname}`);
      expect(row.tablename).toBe(expected.table);
      expect(row.indisvalid).toBe(true);
      // Strictly ascending B-tree: Postgres scans backwards cleanly for ORDER BY ... DESC.
      expect(row.indexdef).not.toMatch(/\bDESC\b/i);
      expect(row.indexdef).toContain("USING btree");
    }

    // Mirror parity with Drizzle schema definitions.
    for (const entry of EXPECTED_INDEXES) {
      const cfg = getTableConfig(entry.schemaTable);
      const schemaNames = cfg.indexes.map((idx) => idx.config.name);
      expect(schemaNames).toContain(entry.name);
    }

    // Re-running EXTRA_COLUMNS is idempotent.
    await applyExtraSchema(db, "idempotency-check");
  });

  const plannerCases: Array<{
    name: string;
    index: (typeof EXPECTED_INDEXES)[number]["name"];
    query: string;
    expectBackward?: boolean;
  }> = [
    {
      name: "machine_device_codes confirmed lookup by machine_id",
      index: "machine_device_codes_machine_confirmed_idx",
      query: `SELECT id FROM machine_device_codes WHERE machine_id = '${TARGET_MACHINE}'::uuid AND status = 'confirmed'`,
    },
    {
      name: "machine_phones stuck setup sweep",
      index: "machine_phones_stuck_setup_idx",
      query: `SELECT id FROM machine_phones WHERE deleted_at IS NULL AND stuck_reported_at IS NULL AND state IN ('needs_you', 'preparing') AND state_since < now() - interval '10 minutes'`,
    },
    {
      name: "company_requests resend token lookup",
      index: "company_requests_resend_token_idx",
      query: `SELECT id FROM company_requests WHERE resend_token_hash = md5('resend-25') AND confirmed_at IS NOT NULL`,
    },
    {
      name: "company_requests unconfirmed expiry sweep",
      index: "company_requests_unconfirmed_sent_idx",
      query: `SELECT id FROM company_requests WHERE confirmed_at IS NULL AND confirm_sent_at IS NOT NULL AND confirm_sent_at < now() - interval '2 days'`,
    },
    {
      name: "app_tokens refresh sibling revoke lookup",
      index: "app_tokens_parent_refresh_idx",
      query: `SELECT id FROM app_tokens WHERE parent_id = '${TARGET_PARENT_TOKEN}'::uuid AND kind = 'refresh' AND used_at IS NULL AND revoked_at IS NULL`,
    },
    {
      name: "agent_actions For You feed (ASC B-tree)",
      index: "agent_actions_for_you_idx",
      query: `SELECT * FROM agent_actions WHERE org_id = '${TARGET_ORG}'::uuid AND agent_id = '${TARGET_AGENT}'::uuid AND requested_by_user_id = 'u-5' AND undone_at IS NULL AND kind NOT LIKE 'memory.%' ORDER BY created_at DESC LIMIT 20`,
    },
    {
      name: "team_incidents canonical scope by retried_run_id (backward scan on ASC B-tree)",
      index: "team_incidents_org_retried_run_idx",
      query: `SELECT channel_id, thread_root_id FROM team_incidents WHERE org_id = '${TARGET_ORG}'::uuid AND retried_run_id = '${TARGET_RETRIED_RUN}'::uuid ORDER BY created_at DESC LIMIT 1`,
      expectBackward: true,
    },
    {
      name: "portal_client_links latest link by client_id (backward scan on ASC B-tree)",
      index: "portal_client_links_client_created_idx",
      query: `SELECT id, token_hash FROM portal_client_links WHERE client_id = '${TARGET_CLIENT}'::uuid AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`,
      expectBackward: true,
    },
    {
      name: "home_widget_requests latest cached answer (ASC B-tree)",
      index: "home_widget_requests_widget_kind_created_idx",
      query: `SELECT * FROM home_widget_requests WHERE widget_id = '${TARGET_WIDGET_A}'::uuid AND kind = 'ask' AND answer_expires_at > now() AND answer IS NOT NULL ORDER BY created_at DESC LIMIT 1`,
    },
    {
      name: "home_widget_installs lookup by widget_id IN (...) ordered DESC",
      index: "home_widget_installs_widget_only_idx",
      query: `SELECT * FROM home_widget_installs WHERE widget_id IN ('${TARGET_WIDGET_A}'::uuid, '${TARGET_WIDGET_B}'::uuid) ORDER BY created_at DESC`,
    },
    {
      name: "home_widget_state_ops purge by widget_id",
      index: "home_widget_state_ops_widget_only_idx",
      query: `SELECT id FROM home_widget_state_ops WHERE widget_id = '${TARGET_WIDGET_A}'::uuid`,
    },
    {
      name: "channel_permission_overrides org-wide cache load",
      index: "channel_permission_overrides_org_id_idx",
      query: `SELECT channel_id, user_id, role_id, allow, deny FROM channel_permission_overrides WHERE org_id = '${TARGET_ORG}'::uuid`,
    },
    {
      name: "routine_runs 14-day org cost window",
      index: "routine_runs_org_created_run_idx",
      query: `SELECT agent_run_id FROM routine_runs WHERE org_id = '${TARGET_ORG}'::uuid AND agent_run_id IS NOT NULL AND created_at >= now() - interval '14 days'`,
    },
  ];

  for (const tc of plannerCases) {
    test(`planner chooses ${tc.index} for ${tc.name}`, async () => {
      const scans = await explainScans(db, tc.query);
      const hit = scans.find((s) => s.index === tc.index);
      expect(hit).toBeDefined();
      if (tc.expectBackward) {
        expect(hit?.direction).toBe("Backward");
      }
    });
  }
});
