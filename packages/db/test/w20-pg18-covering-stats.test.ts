import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { applyExtraSchema, type Database, rowsOf, sql } from "../src";
import { W20_PG18_DDL } from "../src/w20-pg18-covering-stats";
import { createTestDatabase } from "./pglite";

const EXPECTED_COVERING_INDEXES = [
  "usage_records_org_created_cover_idx",
  "notifications_open_counts_cover_idx",
  "search_documents_org_kind_embed_cover_idx",
  "wiki_pages_org_folder_pattern_idx",
  "agents_org_active_cover_idx",
  "agents_id_summary_cover_idx",
  "agent_runs_active_org_channel_cover_idx",
  "channel_reads_channel_user_cover_idx",
  "channel_members_org_user_channel_cover_idx",
  "thread_reads_root_user_cover_idx",
  "thread_follows_org_root_user_cover_idx",
  "organization_members_org_user_cover_idx",
  "org_roles_org_id_cover_idx",
  "users_id_profile_cover_idx",
  "channels_id_meta_cover_idx",
  "routines_active_due_cover_idx",
  "issues_org_conv_root_cover_idx",
  "artifacts_org_conv_root_cover_idx",
  "budget_reservations_agent_period_expires_cover_idx",
  "agent_skills_enabled_agent_cover_idx",
  "conversation_sessions_org_channel_started_cover_idx",
  "session_summaries_done_org_channel_until_cover_idx",
  "live_docs_artifact_meta_cover_idx",
  "access_review_items_review_agent_scope_idx",
  "db_connections_org_active_created_cover_idx",
  "push_devices_user_last_seen_cover_idx",
] as const;

const EXPECTED_GIN_INDEXES = [
  "messages_meta_proposal_ids_gin_idx",
  "messages_meta_memory_updates_gin_idx",
  "messages_meta_stop_of_run_ids_gin_idx",
  "messages_meta_action_card_held_gin_idx",
  "agent_runs_waiting_pending_calls_gin_idx",
  "channels_private_audience_roles_gin_idx",
] as const;

const EXPECTED_PATTERN_INDEXES = ["wiki_pages_org_folder_pattern_idx", "channels_org_dm_key_pattern_idx"] as const;

const EXPECTED_FK_LEADING: Record<string, string> = {
  proactive_initiatives_channel_id_fk_idx: "(channel_id)",
  proactive_initiatives_routine_id_fk_idx: "(routine_id)",
  whatsapp_chats_crm_contact_id_fk_idx: "(crm_contact_id)",
  kanban_cards_contact_id_fk_idx: "(contact_id)",
  machine_holds_machine_id_fk_idx: "(machine_id)",
  approval_grants_connection_id_fk_idx: "(connection_id)",
  whatsapp_quick_replies_account_id_fk_idx: "(account_id)",
  scroll_tests_artifact_id_fk_idx: "(artifact_id)",
  local_apps_artifact_id_fk_idx: "(artifact_id)",
  local_apps_agent_id_fk_idx: "(agent_id)",
  local_app_bindings_agent_id_fk_idx: "(agent_id)",
  account_machine_links_source_machine_id_fk_idx: "(source_machine_id)",
};

const EXPECTED_ALL_INDEXES = [
  ...EXPECTED_COVERING_INDEXES,
  ...EXPECTED_GIN_INDEXES,
  "channels_org_dm_key_pattern_idx",
  ...Object.keys(EXPECTED_FK_LEADING),
] as const;

const EXPECTED_STATS = [
  "usage_records_org_agent_stats",
  "agent_runs_org_channel_stats",
  "agent_runs_org_agent_status_stats",
  "agent_run_steps_org_run_kind_stats",
  "notifications_org_user_kind_stats",
  "approvals_org_agent_status_stats",
  "issues_org_channel_status_stats",
  "channel_members_org_channel_user_stats",
  "session_summaries_org_channel_stats",
  "whatsapp_messages_org_chat_stats",
] as const;

interface ExpectedStorage {
  reloptions: Record<string, string>;
  toastReloptions: Record<string, string> | null;
}

const HOT_TOAST_50: ExpectedStorage = {
  reloptions: {
    fillfactor: "75",
    autovacuum_vacuum_scale_factor: "0.02",
    autovacuum_vacuum_threshold: "50",
    autovacuum_analyze_scale_factor: "0.02",
    autovacuum_analyze_threshold: "50",
  },
  toastReloptions: {
    autovacuum_vacuum_scale_factor: "0.05",
    autovacuum_vacuum_threshold: "50",
  },
};

const HOT_TOAST_20: ExpectedStorage = {
  reloptions: {
    fillfactor: "75",
    autovacuum_vacuum_scale_factor: "0.02",
    autovacuum_vacuum_threshold: "20",
    autovacuum_analyze_scale_factor: "0.02",
    autovacuum_analyze_threshold: "20",
  },
  toastReloptions: {
    autovacuum_vacuum_scale_factor: "0.05",
    autovacuum_vacuum_threshold: "20",
  },
};

const INSERT_AUTOVACUUM: ExpectedStorage = {
  reloptions: {
    autovacuum_vacuum_insert_scale_factor: "0.05",
    autovacuum_vacuum_insert_threshold: "1000",
    autovacuum_analyze_scale_factor: "0.05",
  },
  toastReloptions: null,
};

const EXPECTED_STORAGE: Record<string, ExpectedStorage> = {
  agent_budget_periods: {
    reloptions: {
      fillfactor: "70",
      autovacuum_vacuum_scale_factor: "0.02",
      autovacuum_vacuum_threshold: "20",
      autovacuum_analyze_scale_factor: "0.02",
      autovacuum_analyze_threshold: "20",
    },
    toastReloptions: null,
  },
  budget_reservations: {
    reloptions: {
      fillfactor: "80",
      autovacuum_vacuum_scale_factor: "0.01",
      autovacuum_vacuum_threshold: "50",
      autovacuum_analyze_scale_factor: "0.01",
      autovacuum_analyze_threshold: "50",
    },
    toastReloptions: null,
  },
  organization_members: HOT_TOAST_50,
  threads: HOT_TOAST_50,
  push_devices: {
    reloptions: {
      fillfactor: "70",
      autovacuum_vacuum_scale_factor: "0.02",
      autovacuum_vacuum_threshold: "20",
      autovacuum_analyze_scale_factor: "0.02",
      autovacuum_analyze_threshold: "20",
    },
    toastReloptions: {
      autovacuum_vacuum_scale_factor: "0.05",
      autovacuum_vacuum_threshold: "20",
    },
  },
  conversation_sessions: HOT_TOAST_50,
  agents: HOT_TOAST_20,
  context_items: HOT_TOAST_50,
  issues: HOT_TOAST_50,
  kanban_cards: HOT_TOAST_50,
  video_reviews: HOT_TOAST_20,
  missions: HOT_TOAST_20,
  connector_connections: HOT_TOAST_20,
  mail_accounts: HOT_TOAST_20,
  agent_actions: INSERT_AUTOVACUUM,
  operator_events: INSERT_AUTOVACUUM,
  vault_uses: INSERT_AUTOVACUUM,
  agent_work_events: INSERT_AUTOVACUUM,
  routing_decisions: INSERT_AUTOVACUUM,
  search_documents: INSERT_AUTOVACUUM,
  meeting_segments: INSERT_AUTOVACUUM,
  team_actions: INSERT_AUTOVACUUM,
};

function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`Expected defined value for ${label}`);
  return value;
}

function parseReloptions(raw: string[] | string | null): Record<string, string> {
  if (!raw) return {};
  const list = Array.isArray(raw)
    ? raw
    : raw
        .replace(/^\{|\}$/g, "")
        .split(",")
        .filter(Boolean);
  const out: Record<string, string> = {};
  for (const entry of list) {
    const eqIdx = entry.indexOf("=");
    if (eqIdx > 0) out[entry.slice(0, eqIdx)] = entry.slice(eqIdx + 1);
  }
  return out;
}

interface PlanSummary {
  nodes: string[];
  indexes: string[];
  heapFetches: number;
  hasIndexOnlyScan: boolean;
  hasSort: boolean;
}

async function explainJson(db: Database, query: string) {
  const rows = rowsOf<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }>(
    await db.execute(sql.raw(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`)),
  );
  const plan = rows[0]?.["QUERY PLAN"]?.[0]?.Plan;
  if (!plan) throw new Error(`Missing EXPLAIN plan for query: ${query}`);
  return plan;
}

function inspectPlan(plan: Record<string, unknown>): PlanSummary {
  const nodes: string[] = [];
  const indexes: string[] = [];
  let heapFetches = 0;
  let hasIndexOnlyScan = false;
  let hasSort = false;
  const walk = (node: Record<string, unknown>) => {
    const nt = String(node["Node Type"] ?? "");
    nodes.push(nt);
    if (nt === "Index Only Scan") hasIndexOnlyScan = true;
    if (nt === "Sort") hasSort = true;
    if (typeof node["Index Name"] === "string") indexes.push(node["Index Name"]);
    if (typeof node["Heap Fetches"] === "number") heapFetches += node["Heap Fetches"];
    if (Array.isArray(node.Plans)) {
      for (const child of node.Plans) walk(child as Record<string, unknown>);
    }
  };
  walk(plan);
  return { nodes, indexes, heapFetches, hasIndexOnlyScan, hasSort };
}

describe("W20 PG 18 covering indexes, partial GIN, FK indexes, CREATE STATISTICS, and HOT/autovacuum tuning", () => {
  let db: Database;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ db, close } = await createTestDatabase());
  });

  afterAll(async () => {
    await close();
  });

  test("DDL invariants: 77 statements, PG 18.3/18.6 safe, no CONCURRENTLY/lz4/pg_trgm/btree_gin, fastupdate=off on GIN", () => {
    expect(W20_PG18_DDL).toHaveLength(77);
    expect(EXPECTED_ALL_INDEXES).toHaveLength(45);
    expect(EXPECTED_STATS).toHaveLength(10);
    expect(Object.keys(EXPECTED_STORAGE)).toHaveLength(22);

    for (const stmt of W20_PG18_DDL) {
      expect(stmt).not.toMatch(/\bconcurrently\b/i);
      expect(stmt).not.toMatch(/\bcompression\s+lz4\b/i);
      expect(stmt).not.toMatch(/\bpg_trgm\b/i);
      expect(stmt).not.toMatch(/\bbtree_gin\b/i);
      if (/\busing\s+gin\b/i.test(stmt)) {
        expect(stmt).toMatch(/\bwith\s*\(\s*fastupdate\s*=\s*off\s*\)/i);
      }
    }

    const idxNames = W20_PG18_DDL.map((s) => s.match(/CREATE INDEX IF NOT EXISTS "([^"]+)"/i)?.[1]).filter(Boolean);
    const statNames = W20_PG18_DDL.map((s) => s.match(/CREATE STATISTICS IF NOT EXISTS "([^"]+)"/i)?.[1]).filter(
      Boolean,
    );
    const alterTargets = W20_PG18_DDL.map((s) => s.match(/ALTER TABLE "([^"]+)" SET/i)?.[1]).filter(Boolean);
    expect(new Set(idxNames).size).toBe(45);
    expect(new Set(statNames).size).toBe(10);
    expect(new Set(alterTargets).size).toBe(22);
  });

  test("re-applying EXTRA_COLUMNS twice is 100% idempotent", async () => {
    await applyExtraSchema(db, "w20-idempotency-pass-1");
    await applyExtraSchema(db, "w20-idempotency-pass-2");
  });

  test("all 45 indexes exist, are valid, and carry INCLUDE / GIN fastupdate=off / text_pattern_ops / FK leading columns", async () => {
    const rows = rowsOf<{
      indexname: string;
      indexdef: string;
      amname: string;
      indisvalid: boolean;
      indnkeyatts: number;
      indnatts: number;
      reloptions: string[] | string | null;
    }>(
      await db.execute(sql`
        SELECT i.indexname, i.indexdef, am.amname, idx.indisvalid, idx.indnkeyatts, idx.indnatts, c.reloptions
        FROM pg_indexes i
        JOIN pg_class c ON c.relname = i.indexname
        JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = i.schemaname
        JOIN pg_index idx ON idx.indexrelid = c.oid
        JOIN pg_am am ON am.oid = c.relam
        WHERE i.schemaname = 'public'
          AND i.indexname = ANY(${`{${EXPECTED_ALL_INDEXES.join(",")}}`}::text[])
      `),
    );

    const byName = new Map(rows.map((r) => [r.indexname, r]));
    expect(byName.size).toBe(EXPECTED_ALL_INDEXES.length);

    for (const name of EXPECTED_ALL_INDEXES) {
      const info = byName.get(name);
      expect(info, `missing index ${name}`).toBeDefined();
      expect(info?.indisvalid).toBe(true);
    }

    for (const name of EXPECTED_COVERING_INDEXES) {
      const info = must(byName.get(name), name);
      expect(info.indnatts, `${name} must carry INCLUDE payload columns`).toBeGreaterThan(info.indnkeyatts);
      expect(info.indexdef).toContain("INCLUDE");
    }

    for (const name of EXPECTED_GIN_INDEXES) {
      const info = must(byName.get(name), name);
      expect(info.amname).toBe("gin");
      expect(parseReloptions(info.reloptions).fastupdate).toBe("off");
    }

    for (const name of EXPECTED_PATTERN_INDEXES) {
      const info = must(byName.get(name), name);
      expect(info.indexdef).toContain("text_pattern_ops");
    }

    for (const [name, leading] of Object.entries(EXPECTED_FK_LEADING)) {
      const info = must(byName.get(name), name);
      expect(info.indexdef, `${name} must lead with ${leading}`).toContain(leading);
    }
  });

  test("all 10 extended multivariate statistics objects exist on ordinary tables with dependencies, ndistinct, and mcv", async () => {
    const rows = rowsOf<{ stxname: string; relkind: string; kinds: string[] | string }>(
      await db.execute(sql`
        SELECT s.stxname, c.relkind::text AS relkind, s.stxkind::text[] AS kinds
        FROM pg_statistic_ext s
        JOIN pg_class c ON c.oid = s.stxrelid
        WHERE s.stxname = ANY(${`{${EXPECTED_STATS.join(",")}}`}::text[])
      `),
    );

    const byName = new Map(rows.map((r) => [r.stxname, r]));
    expect(byName.size).toBe(EXPECTED_STATS.length);

    for (const name of EXPECTED_STATS) {
      const row = byName.get(name);
      expect(row, `missing extended statistics ${name}`).toBeDefined();
      expect(row?.relkind).toBe("r");
      const kinds = Array.isArray(row?.kinds)
        ? row.kinds
        : String(row?.kinds ?? "")
            .replace(/^\{|\}$/g, "")
            .split(",");
      expect(kinds.sort()).toEqual(["d", "f", "m"]);
    }
  });

  test("all 22 tables carry exact HOT fillfactor, autovacuum, toast.autovacuum, and insert-autovacuum reloptions", async () => {
    const tableNames = Object.keys(EXPECTED_STORAGE);
    const rows = rowsOf<{
      relname: string;
      relkind: string;
      has_toast: boolean;
      reloptions: string[] | string | null;
      toast_reloptions: string[] | string | null;
    }>(
      await db.execute(sql`
        SELECT c.relname, c.relkind::text AS relkind, (c.reltoastrelid <> 0) AS has_toast,
               c.reloptions, t.reloptions AS toast_reloptions
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_class t ON t.oid = c.reltoastrelid
        WHERE n.nspname = 'public'
          AND c.relname = ANY(${`{${tableNames.join(",")}}`}::text[])
      `),
    );

    const byName = new Map(rows.map((r) => [r.relname, r]));
    expect(byName.size).toBe(tableNames.length);

    for (const [table, expected] of Object.entries(EXPECTED_STORAGE)) {
      const row = byName.get(table);
      expect(row, `missing table ${table}`).toBeDefined();
      expect(row?.relkind).toBe("r");
      expect(parseReloptions(row?.reloptions ?? null)).toEqual(expected.reloptions);
      if (expected.toastReloptions) {
        expect(row?.has_toast, `${table} must have a TOAST relation`).toBe(true);
        expect(parseReloptions(row?.toast_reloptions ?? null)).toEqual(expected.toastReloptions);
      } else {
        expect(parseReloptions(row?.toast_reloptions ?? null)).toEqual({});
      }
    }
  });

  test("planner uses Index Only Scans (Heap Fetches: 0), partial GIN scans, and accurate CREATE STATISTICS row estimates", async () => {
    await db.execute(sql`SELECT dougbot_ensure_message_partitions(2)`);

    // Seed multi-tenant rows across 20 orgs so planner exercises indexes and extended stats
    const orgIds: string[] = [];
    for (let i = 0; i < 20; i++) {
      const [o] = rowsOf<{ id: string }>(
        await db.execute(sql`INSERT INTO organizations (name) VALUES (${`Org ${i}`}) RETURNING id`),
      );
      orgIds.push(must(o, "org").id);
    }
    const targetOrg = must(orgIds[0], "targetOrg");
    const targetUser = "u_w20_0000";
    await db.execute(sql`INSERT INTO users (id, name, email) VALUES (${targetUser}, 'Target User', 'target@test.dev')`);
    for (let i = 1; i <= 10; i++) {
      await db.execute(
        sql`INSERT INTO users (id, name, email) VALUES (${`u_w20_${String(i).padStart(4, "0")}`}, ${`U ${i}`}, ${`u${i}@test.dev`})`,
      );
    }

    const agentIdsByOrg = new Map<string, string[]>(orgIds.map((o) => [o, []]));
    const channelIdsByOrg = new Map<string, string[]>(orgIds.map((o) => [o, []]));
    for (let a = 0; a < 5; a++) {
      for (let oi = 0; oi < orgIds.length; oi++) {
        const oid = must(orgIds[oi], "oid");
        const [ag] = rowsOf<{ id: string }>(
          await db.execute(sql`
            INSERT INTO agents (org_id, name, handle, model, instructions, role, monthly_budget_nano_usd, owner_user_id)
            VALUES (${oid}::uuid, ${`Ag ${oi}_${a}`}, ${`ag_${oi}_${a}`}, 'claude-sonnet-4-6', ${"x".repeat(900)}, 'helper', 50000000000, ${targetUser})
            RETURNING id
          `),
        );
        must(agentIdsByOrg.get(oid), "orgAgents").push(must(ag, "agent").id);
      }
    }
    for (let c = 0; c < 5; c++) {
      for (let oi = 0; oi < orgIds.length; oi++) {
        const oid = must(orgIds[oi], "oid");
        const [ch] = rowsOf<{ id: string }>(
          await db.execute(sql`
            INSERT INTO channels (org_id, name, topic)
            VALUES (${oid}::uuid, ${`ch-${oi}-${c}`}, ${"t".repeat(200)})
            RETURNING id
          `),
        );
        must(channelIdsByOrg.get(oid), "orgChannels").push(must(ch, "channel").id);
      }
    }
    const targetOrgAgents = must(agentIdsByOrg.get(targetOrg), "targetOrgAgents");
    const targetOrgChannels = must(channelIdsByOrg.get(targetOrg), "targetOrgChannels");
    const targetAgent = must(targetOrgAgents[0], "targetAgent");
    const targetChannel = must(targetOrgChannels[0], "targetChannel");
    const allAgentsFlat = orgIds.flatMap((o) => agentIdsByOrg.get(o) ?? []);
    const allChannelsFlat = orgIds.flatMap((o) => channelIdsByOrg.get(o) ?? []);
    const targetRoleId = crypto.randomUUID();
    const dmBase = `a:${targetAgent}|u:${targetUser}`;

    await db.execute(sql`
      INSERT INTO channels (org_id, name, kind, dm_key)
      SELECT ${targetOrg}::uuid, 'dm-' || g, 'dm',
        CASE WHEN g = 1 THEN ${dmBase}
             WHEN g IN (2, 3) THEN ${dmBase} || '|tab:' || g
             ELSE 'a:' || gen_random_uuid() || '|u:other_' || g END
      FROM generate_series(1, 300) g
    `);
    await db.execute(sql`
      INSERT INTO channels (org_id, name, kind, visibility, audience_role_ids)
      SELECT ${targetOrg}::uuid, 'priv-' || g, 'channel', 'private',
        CASE WHEN g <= 3 THEN ARRAY[${targetRoleId}::uuid]
             ELSE ARRAY[gen_random_uuid()] END
      FROM generate_series(1, 300) g
    `);

    // usage_records: 4,000 interleaved rows (20 orgs x 5 agents = 100 agents, 40 rows/agent)
    await db.execute(sql`
      INSERT INTO usage_records (id, org_id, agent_id, provider, model, requested_model, input_tokens, output_tokens, cost_nano_usd, kind, created_at)
      SELECT gen_random_uuid(),
        (${`{${orgIds.join(",")}}`}::uuid[])[(g % 20) + 1],
        (${`{${allAgentsFlat.join(",")}}`}::uuid[])[((g % 20) * 5) + ((g / 20) % 5) + 1],
        CASE WHEN g % 20 = 0 THEN 'web' ELSE 'anthropic' END,
        'claude-sonnet-4-6', 'claude-sonnet-4-6', 1000, 500, 1500000, 'agent',
        now() - ((g % 25) || ' days')::interval
      FROM generate_series(0, 3999) g
    `);

    // partitioned messages: 1,500 rows with 4 sparse JSONB metadata hits
    const targetProposalId = crypto.randomUUID();
    const targetStopRunId = crypto.randomUUID();
    const targetHeldMsgId = crypto.randomUUID();
    await db.execute(sql`
      INSERT INTO messages (id, org_id, channel_id, author_type, author_agent_id, body, meta, created_at)
      SELECT gen_random_uuid(), ${targetOrg}::uuid, ${targetChannel}::uuid, 'agent', ${targetAgent}::uuid,
        repeat('message body ', 50),
        CASE
          WHEN g = 10 THEN jsonb_build_object('actionCard', jsonb_build_object('proposalIds', jsonb_build_array(${targetProposalId}::text)))
          WHEN g = 20 THEN jsonb_build_object('memoryUpdates', jsonb_build_array(jsonb_build_object('proposalId', ${targetProposalId}::text)))
          WHEN g = 30 THEN jsonb_build_object('stopOfRunIds', jsonb_build_array(${targetStopRunId}::text))
          WHEN g = 40 THEN jsonb_build_object('actionCard', jsonb_build_object('kind', 'stretch_paused', 'held', jsonb_build_array(jsonb_build_object('messageId', ${targetHeldMsgId}::text, 'agentId', ${targetAgent}::text))))
          ELSE '{}'::jsonb
        END,
        now() - ((g % 60) || ' minutes')::interval
      FROM generate_series(1, 1500) g
    `);

    // notifications
    await db.execute(sql`
      INSERT INTO notifications (id, org_id, user_id, kind, group_key, waiting, read_at, done_at, actors, source, latest)
      SELECT gen_random_uuid(), ${targetOrg}::uuid,
        CASE WHEN g % 10 = 0 THEN ${targetUser} ELSE 'u_w20_000' || ((g % 9) + 1) END,
        CASE WHEN g % 5 = 0 THEN 'mention' ELSE 'reply' END,
        'grp:' || g, (g % 4 = 0),
        CASE WHEN g % 3 = 0 THEN now() ELSE NULL END,
        CASE WHEN g % 11 = 0 THEN now() ELSE NULL END,
        jsonb_build_array(jsonb_build_object('pad', repeat('a', 500))),
        jsonb_build_object('pad', repeat('s', 500)),
        jsonb_build_object('pad', repeat('l', 500))
      FROM generate_series(1, 800) g
    `);

    // search_documents
    await db.execute(sql`
      INSERT INTO search_documents (id, org_id, kind, source_id, body, embedding_model, source_created_at)
      SELECT gen_random_uuid(), ${targetOrg}::uuid, 'message', gen_random_uuid(), repeat('search body ', 100),
        CASE WHEN g = 799 THEN 'old-model' ELSE 'text-embedding-3-small' END, now()
      FROM generate_series(1, 800) g
    `);

    // agent_runs
    const targetWaitId = crypto.randomUUID();
    await db.execute(sql`
      INSERT INTO agent_runs (id, org_id, agent_id, channel_id, thread_root_id, trigger_message_id, trigger, hop, status, transcript)
      SELECT gen_random_uuid(),
        (${`{${orgIds.join(",")}}`}::uuid[])[(g % 20) + 1],
        (${`{${allAgentsFlat.join(",")}}`}::uuid[])[((g % 20) * 5) + ((g / 20) % 5) + 1],
        (${`{${allChannelsFlat.join(",")}}`}::uuid[])[((g % 20) * 5) + ((g / 20) % 5) + 1],
        gen_random_uuid(), gen_random_uuid(), 'mention', 0,
        (CASE WHEN (g / 20) < 10 THEN 'waiting_input' WHEN (g / 20) < 15 THEN 'running' ELSE 'done' END)::agent_run_status,
        CASE WHEN g = 0 THEN
          jsonb_build_object('pad', repeat('t', 1200), 'pending', jsonb_build_object('calls', jsonb_build_array(jsonb_build_object('waitId', ${targetWaitId}::text))))
        ELSE
          jsonb_build_object('pad', repeat('t', 1200), 'pending', jsonb_build_object('calls', jsonb_build_array(jsonb_build_object('waitId', gen_random_uuid()::text))))
        END
      FROM generate_series(0, 999) g
    `);

    // wiki_pages
    await db.execute(sql`
      INSERT INTO wiki_pages (id, org_id, slug, title, folder, body, created_by_type, created_by_id, updated_by_type, updated_by_id)
      SELECT gen_random_uuid(), ${targetOrg}::uuid, 'slug-' || g, 'Title ' || g,
        CASE WHEN g % 100 = 1 THEN 'eng/backend' WHEN g % 100 = 2 THEN 'eng/backend/pg' ELSE 'dept-' || (g % 40) || '/sub-' || g END,
        repeat('markdown body ', 120), 'person', ${targetUser}, 'person', ${targetUser}
      FROM generate_series(1, 600) g
    `);

    // routines, issues, artifacts, budget_reservations, conversation_sessions, session_summaries, access_review_items
    await db.execute(sql`
      INSERT INTO routines (id, org_id, agent_id, name, prompt, target, trigger_type, active, next_run_at)
      SELECT gen_random_uuid(), ${targetOrg}::uuid, ${targetAgent}::uuid, 'R ' || g, repeat('prompt ', 100),
        '{}'::jsonb, 'schedule', (g % 4 = 0),
        CASE WHEN g % 80 = 0 THEN now() - interval '5 minutes' ELSE now() + (g || ' hours')::interval END
      FROM generate_series(1, 500) g
    `);
    const convChRows = rowsOf<{ id: string }>(
      await db.execute(
        sql`INSERT INTO channels (org_id, name, kind) SELECT ${targetOrg}::uuid, 'conv-' || g, 'channel' FROM generate_series(1, 20) g RETURNING id`,
      ),
    );
    const issueConvChs = convChRows.slice(0, 10).map((r) => r.id);
    const artConvChs = convChRows.slice(10, 20).map((r) => r.id);
    await db.execute(sql`
      INSERT INTO issues (id, org_id, number, title, description, conversation_channel_id, conversation_root_id, created_by_type, created_by_id)
      SELECT gen_random_uuid(), ${targetOrg}::uuid, g, 'Issue ' || g, repeat('desc ', 100),
        CASE WHEN g % 50 = 0 THEN (${`{${issueConvChs.join(",")}}`}::uuid[])[g / 50] ELSE NULL END,
        CASE WHEN g % 50 = 0 THEN gen_random_uuid() ELSE NULL END, 'person', ${targetUser}
      FROM generate_series(1, 500) g
    `);
    await db.execute(sql`
      INSERT INTO artifacts (id, org_id, kind, title, excerpt, conversation_channel_id, conversation_root_id, created_by_type, created_by_id, updated_by_type, updated_by_id)
      SELECT gen_random_uuid(), ${targetOrg}::uuid, 'document', 'Art ' || g, repeat('excerpt ', 100),
        CASE WHEN g % 50 = 0 THEN (${`{${artConvChs.join(",")}}`}::uuid[])[g / 50] ELSE NULL END,
        CASE WHEN g % 50 = 0 THEN gen_random_uuid() ELSE NULL END, 'person', ${targetUser}, 'person', ${targetUser}
      FROM generate_series(1, 500) g
    `);
    await db.execute(sql`
      INSERT INTO budget_reservations (id, org_id, agent_id, period_start, amount_nano_usd, expires_at)
      SELECT gen_random_uuid(), ${targetOrg}::uuid, (${`{${targetOrgAgents.join(",")}}`}::uuid[])[(g % 5) + 1],
        '2026-12-01'::date, 1000000,
        CASE WHEN g % 10 = 0 THEN now() - interval '10 minutes' ELSE now() + interval '10 minutes' END
      FROM generate_series(1, 600) g
    `);
    await db.execute(sql`
      INSERT INTO conversation_sessions (id, org_id, channel_id, started_at, held_run_ids)
      SELECT gen_random_uuid(),
        (${`{${orgIds.join(",")}}`}::uuid[])[(g % 20) + 1],
        (${`{${allChannelsFlat.join(",")}}`}::uuid[])[((g % 20) * 5) + ((g / 20) % 5) + 1],
        now() - ((g / 20) || ' hours')::interval, '[]'::jsonb
      FROM generate_series(0, 599) g
    `);
    await db.execute(sql`
      INSERT INTO session_summaries (id, org_id, channel_id, closed_by, status, summary, until_at)
      SELECT gen_random_uuid(),
        (${`{${orgIds.join(",")}}`}::uuid[])[(g % 20) + 1],
        (${`{${allChannelsFlat.join(",")}}`}::uuid[])[((g % 20) * 5) + ((g / 20) % 5) + 1],
        gen_random_uuid(), 'done', repeat('summary ', 100),
        now() - ((g / 20) || ' hours')::interval
      FROM generate_series(0, 399) g
    `);
    const reviewIds: string[] = [];
    for (let r = 0; r < 8; r++) {
      const [rev] = rowsOf<{ id: string }>(
        await db.execute(
          sql`INSERT INTO access_reviews (id, org_id, period) VALUES (gen_random_uuid(), ${orgIds[r]}::uuid, ${`2026-0${r + 1}`}) RETURNING id`,
        ),
      );
      reviewIds.push(must(rev, "review").id);
    }
    const targetReviewId = must(reviewIds[0], "targetReviewId");
    const firstEightAgentsFlat = orgIds.slice(0, 8).flatMap((o) => agentIdsByOrg.get(o) ?? []);
    await db.execute(sql`
      INSERT INTO access_review_items (id, review_id, org_id, agent_id, scope)
      SELECT gen_random_uuid(),
        (${`{${reviewIds.join(",")}}`}::uuid[])[(g % 8) + 1],
        (${`{${orgIds.slice(0, 8).join(",")}}`}::uuid[])[(g % 8) + 1],
        (${`{${firstEightAgentsFlat.join(",")}}`}::uuid[])[((g % 8) * 5) + ((g / 8) % 5) + 1],
        'scope:' || lpad(g::text, 4, '0')
      FROM generate_series(0, 1599) g
    `);

    await db.execute(sql`VACUUM ANALYZE`);

    // 1. Covering Index-Only Scans with Heap Fetches: 0
    const coveringChecks: Array<{ label: string; expectedIdx: string; query: string; forbidSort?: boolean }> = [
      {
        label: "usage_records rollup",
        expectedIdx: "usage_records_org_created_cover_idx",
        query: `SELECT agent_id, sum(cost_nano_usd), sum(input_tokens + output_tokens)
                FROM usage_records
                WHERE org_id = '${targetOrg}' AND created_at >= now() - interval '30 days' AND provider <> 'web'
                GROUP BY agent_id`,
      },
      {
        label: "notifications counts",
        expectedIdx: "notifications_open_counts_cover_idx",
        query: `SELECT count(*), count(*) FILTER (WHERE waiting), count(*) FILTER (WHERE read_at IS NULL)
                FROM notifications
                WHERE org_id = '${targetOrg}' AND user_id = '${targetUser}' AND done_at IS NULL
                  AND kind NOT IN ('connector_tool_changed', 'whatsapp_message')
                  AND (snoozed_until IS NULL OR snoozed_until <= now())`,
      },
      {
        label: "search_documents backfill",
        expectedIdx: "search_documents_org_kind_embed_cover_idx",
        query: `SELECT 1 FROM search_documents
                WHERE org_id = '${targetOrg}' AND kind = 'message' AND embedding_model IS DISTINCT FROM 'text-embedding-3-small'
                LIMIT 1`,
      },
      {
        label: "wiki_pages folder prefix",
        expectedIdx: "wiki_pages_org_folder_pattern_idx",
        query: `SELECT id, slug, title FROM wiki_pages
                WHERE org_id = '${targetOrg}' AND deleted_at IS NULL AND starts_with(folder, 'eng/backend/')`,
      },
      {
        label: "agents active summary",
        expectedIdx: "agents_org_active_cover_idx",
        query: `SELECT id, name, handle, monthly_budget_nano_usd, owner_user_id FROM agents
                WHERE org_id = '${targetOrg}' AND archived_at IS NULL`,
      },
      {
        label: "routines active due",
        expectedIdx: "routines_active_due_cover_idx",
        query: `SELECT id, org_id, agent_id, trigger_type FROM routines
                WHERE active = true AND deleted_at IS NULL AND next_run_at IS NOT NULL AND next_run_at <= now()`,
      },
      {
        label: "issues unread conv root",
        expectedIdx: "issues_org_conv_root_cover_idx",
        query: `SELECT id, conversation_channel_id, conversation_root_id FROM issues
                WHERE org_id = '${targetOrg}' AND conversation_channel_id IS NOT NULL AND conversation_root_id IS NOT NULL`,
      },
      {
        label: "artifacts unread conv root",
        expectedIdx: "artifacts_org_conv_root_cover_idx",
        query: `SELECT id, conversation_channel_id, conversation_root_id FROM artifacts
                WHERE org_id = '${targetOrg}' AND conversation_channel_id IS NOT NULL AND conversation_root_id IS NOT NULL AND deleted_at IS NULL`,
      },
      {
        label: "budget_reservations expired hold sum",
        expectedIdx: "budget_reservations_agent_period_expires_cover_idx",
        query: `SELECT coalesce(sum(amount_nano_usd), 0) FROM budget_reservations
                WHERE org_id = '${targetOrg}' AND agent_id = '${targetAgent}' AND period_start = '2026-12-01' AND expires_at < now()`,
      },
      {
        label: "conversation_sessions boundary",
        expectedIdx: "conversation_sessions_org_channel_started_cover_idx",
        query: `SELECT id, held_run_ids FROM conversation_sessions
                WHERE org_id = '${targetOrg}' AND channel_id = '${targetChannel}' AND started_at <= now()
                ORDER BY started_at DESC, id DESC LIMIT 1`,
      },
      {
        label: "session_summaries done latest",
        expectedIdx: "session_summaries_done_org_channel_until_cover_idx",
        query: `SELECT id, session_id, from_at, until_at FROM session_summaries
                WHERE org_id = '${targetOrg}' AND channel_id = '${targetChannel}' AND status = 'done'
                ORDER BY until_at DESC LIMIT 5`,
      },
      {
        label: "access_review_items ordered",
        expectedIdx: "access_review_items_review_agent_scope_idx",
        query: `SELECT id, agent_id, scope, decision FROM access_review_items
                WHERE review_id = '${targetReviewId}' ORDER BY agent_id, scope`,
        forbidSort: true,
      },
    ];

    for (const check of coveringChecks) {
      const s = inspectPlan(await explainJson(db, check.query));
      expect(s.hasIndexOnlyScan, `${check.label}: expected Index Only Scan, got ${s.nodes.join(" -> ")}`).toBe(true);
      expect(s.indexes, `${check.label}: expected ${check.expectedIdx}`).toContain(check.expectedIdx);
      expect(s.heapFetches, `${check.label}: expected Heap Fetches: 0`).toBe(0);
      if (check.forbidSort) {
        expect(s.hasSort, `${check.label}: expected no Sort node`).toBe(false);
      }
    }

    // 2. Partial GIN & text_pattern_ops index scans (zero Seq Scan on populated partition/tables)
    const childToParent = new Map<string, string>(
      rowsOf<{ child: string; parent: string }>(
        await db.execute(sql`
          SELECT c.relname AS child, p.relname AS parent
          FROM pg_inherits inh
          JOIN pg_class c ON c.oid = inh.inhrelid
          JOIN pg_class p ON p.oid = inh.inhparent
          WHERE p.relname = ANY(${`{${EXPECTED_GIN_INDEXES.join(",")}}`}::text[])
        `),
      ).map((r) => [r.child, r.parent]),
    );
    const monthFilter = `created_at >= date_trunc('month', now()) AND created_at < date_trunc('month', now()) + interval '1 month'`;
    const ginChecks: Array<{ label: string; query: string; expectedIdx: string }> = [
      {
        label: "messages.meta proposalIds",
        expectedIdx: "messages_meta_proposal_ids_gin_idx",
        query: `SELECT id FROM messages WHERE org_id = '${targetOrg}' AND ${monthFilter} AND (meta->'actionCard'->'proposalIds') @> '["${targetProposalId}"]'::jsonb`,
      },
      {
        label: "messages.meta memoryUpdates",
        expectedIdx: "messages_meta_memory_updates_gin_idx",
        query: `SELECT id FROM messages WHERE org_id = '${targetOrg}' AND ${monthFilter} AND (meta->'memoryUpdates') @> '[{"proposalId":"${targetProposalId}"}]'::jsonb`,
      },
      {
        label: "messages.meta stopOfRunIds",
        expectedIdx: "messages_meta_stop_of_run_ids_gin_idx",
        query: `SELECT id FROM messages WHERE org_id = '${targetOrg}' AND ${monthFilter} AND (meta->'stopOfRunIds') @> '["${targetStopRunId}"]'::jsonb`,
      },
      {
        label: "messages.meta actionCard.held",
        expectedIdx: "messages_meta_action_card_held_gin_idx",
        query: `SELECT id FROM messages WHERE org_id = '${targetOrg}' AND ${monthFilter} AND (meta->'actionCard'->'held') @> '[{"messageId":"${targetHeldMsgId}","agentId":"${targetAgent}"}]'::jsonb`,
      },
      {
        label: "agent_runs pending calls",
        expectedIdx: "agent_runs_waiting_pending_calls_gin_idx",
        query: `SELECT id FROM agent_runs
                WHERE status IN ('waiting_input', 'waiting_approval')
                  AND (transcript->'pending'->'calls') @> '[{"waitId":"${targetWaitId}"}]'::jsonb`,
      },
      {
        label: "channels dm_key pattern",
        expectedIdx: "channels_org_dm_key_pattern_idx",
        query: `SELECT id FROM channels
                WHERE org_id = '${targetOrg}' AND kind = 'dm' AND archived_at IS NULL
                  AND (dm_key = '${dmBase}' OR starts_with(dm_key, '${dmBase}|tab:'))`,
      },
      {
        label: "channels private audience &&",
        expectedIdx: "channels_private_audience_roles_gin_idx",
        query: `SELECT id FROM channels
                WHERE org_id = '${targetOrg}' AND visibility = 'private' AND cardinality(audience_role_ids) > 0
                  AND archived_at IS NULL AND audience_role_ids && ARRAY['${targetRoleId}'::uuid]`,
      },
    ];

    for (const check of ginChecks) {
      const s = inspectPlan(await explainJson(db, check.query));
      const resolvedIndexes = s.indexes.map((idx) => childToParent.get(idx) ?? idx);
      expect(s.nodes, `${check.label}: must not Seq Scan`).not.toContain("Seq Scan");
      expect(resolvedIndexes, `${check.label}: expected ${check.expectedIdx}`).toContain(check.expectedIdx);
    }

    // 3. Extended multivariate CREATE STATISTICS row-estimate accuracy
    const statsChecks: Array<{ label: string; query: string; expectedRows: number }> = [
      {
        label: "usage_records (org_id, agent_id)",
        query: `SELECT * FROM usage_records WHERE org_id = '${targetOrg}' AND agent_id = '${targetAgent}'`,
        expectedRows: 40,
      },
      {
        label: "agent_runs (org_id, channel_id)",
        query: `SELECT * FROM agent_runs WHERE org_id = '${targetOrg}' AND channel_id = '${targetChannel}'`,
        expectedRows: 10,
      },
      {
        label: "session_summaries (org_id, channel_id)",
        query: `SELECT * FROM session_summaries WHERE org_id = '${targetOrg}' AND channel_id = '${targetChannel}'`,
        expectedRows: 4,
      },
    ];

    for (const check of statsChecks) {
      const plan = await explainJson(db, check.query);
      const est = Number(plan["Plan Rows"]);
      const act = Number(plan["Actual Rows"]);
      expect(act).toBe(check.expectedRows);
      // Without extended statistics, PG underestimates by 4x-20x (est <= 2). With stats, est is within 25% of actual.
      expect(est, `${check.label}: est=${est} act=${act}`).toBeGreaterThanOrEqual(Math.floor(act * 0.75));
      expect(est, `${check.label}: est=${est} act=${act}`).toBeLessThanOrEqual(Math.ceil(act * 1.25));
    }
  });
});
