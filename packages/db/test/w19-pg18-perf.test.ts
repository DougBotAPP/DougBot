import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  applyExtraSchema,
  countPart,
  countQueries,
  createDatabase,
  currentQueryCount,
  type Database,
  queryTotals,
  queryTrace,
  rowsOf,
  schema,
  sql,
  tracingLogger,
} from "../src";
import { W19_PG18_DDL } from "../src/w19-pg18-indexes";
import { createTestDatabase } from "./pglite";

const EXPECTED_BRIN_INDEXES = [
  "audit_log_created_at_brin_idx",
  "operator_events_created_at_brin_idx",
  "agent_actions_created_at_brin_idx",
  "whatsapp_messages_at_brin_idx",
  "vault_uses_created_at_brin_idx",
  "agent_work_events_created_at_brin_idx",
] as const;

const EXPECTED_HOT_INDEXES = [
  "approvals_approvers_user_ids_gin_idx",
  "notifications_waiting_approval_id_idx",
  "notifications_run_failed_failures_gin_idx",
  "messages_mentioned_user_ids_gin_idx",
  "messages_mentioned_agent_ids_gin_idx",
  "messages_org_channel_proposal_card_idx",
  "messages_org_channel_consultation_created_idx",
  "messages_org_channel_agent_dm_from_idx",
  "messages_org_channel_posted_from_idx",
  "context_proposals_pending_skill_idx",
  "context_proposals_pending_memory_idx",
  "agents_previous_handles_gin_idx",
  "audit_log_org_details_via_id_idx",
  "audit_log_annotated_org_key_id_idx",
  "issue_activity_status_changed_idx",
  "agent_works_org_agent_channel_root_finished_idx",
  "oauth_app_clients_dcr_unused_idx",
  "skills_agent_decay_idx",
  "agent_scopes_org_scope_pattern_idx",
  "connector_connections_active_custom_idx",
  "channel_categories_org_lower_name_idx",
  "live_assets_artifact_sha256_size_idx",
  "import_items_org_kind_target_idx",
  "import_items_org_unadopted_idx",
  "import_items_source_ref_pattern_idx",
  "team_action_checks_held_run_idx",
  "agent_pictures_agent_org_kind_created_idx",
  "instinct_purchases_org_run_unused_idx",
] as const;

const EXPECTED_FK_LEADING: Record<string, string> = {
  live_activities_org_id_fk_idx: "(org_id)",
  kanban_lists_org_id_fk_idx: "(org_id)",
  db_agent_policies_connection_id_fk_idx: "(connection_id)",
  connection_requests_agent_id_fk_idx: "(agent_id)",
  signature_requests_agent_id_fk_idx: "(agent_id)",
  user_blocks_blocker_user_id_fk_idx: "(blocker_user_id)",
  user_blocks_blocked_user_id_fk_idx: "(blocked_user_id)",
  content_reports_reporter_user_id_fk_idx: "(reporter_user_id)",
  composio_relay_usage_days_installation_id_fk_idx: "(installation_id)",
  ai_incident_audit_links_org_id_fk_idx: "(org_id)",
  integration_app_channels_org_id_fk_idx: "(org_id)",
  scroll_test_answers_org_id_fk_idx: "(org_id)",
  machine_calibrations_org_id_fk_idx: "(org_id)",
  vault_uses_run_id_fk_idx: "(run_id)",
  vault_uses_routine_id_fk_idx: "(routine_id)",
  video_review_notes_org_id_fk_idx: "(org_id)",
  home_widget_updates_org_id_fk_idx: "(org_id)",
  dashboard_widget_updates_org_id_fk_idx: "(org_id)",
  run_tool_tokens_machine_id_fk_idx: "(machine_id)",
  crm_contacts_company_id_fk_idx: "(company_id)",
  app_grants_user_id_fk_idx: "(user_id)",
  app_grants_org_id_fk_idx: "(org_id)",
  app_tokens_org_id_fk_idx: "(org_id)",
  home_widgets_owner_user_id_fk_idx: "(owner_user_id)",
  mcp_sessions_org_id_fk_idx: "(org_id)",
  mcp_sessions_user_id_fk_idx: "(user_id)",
  mail_agent_policies_account_id_fk_idx: "(account_id)",
  whatsapp_group_configs_account_id_fk_idx: "(account_id)",
  github_items_channel_id_fk_idx: "(channel_id)",
  memory_cleanup_proposals_agent_id_fk_idx: "(agent_id)",
  team_incidents_target_agent_id_fk_idx: "(target_agent_id)",
  team_incidents_channel_id_fk_idx: "(channel_id)",
};

const EXPECTED_INDEXES = [
  ...EXPECTED_BRIN_INDEXES,
  ...EXPECTED_HOT_INDEXES,
  ...Object.keys(EXPECTED_FK_LEADING),
] as const;

interface ExpectedStorage {
  reloptions: Record<string, string>;
  toastReloptions: Record<string, string> | null;
}

const EXPECTED_STORAGE: Record<string, ExpectedStorage> = {
  machine_accounts: {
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
  mail_watches: {
    reloptions: {
      fillfactor: "70",
      autovacuum_vacuum_scale_factor: "0.02",
      autovacuum_vacuum_threshold: "20",
      autovacuum_analyze_scale_factor: "0.02",
      autovacuum_analyze_threshold: "20",
    },
    toastReloptions: null,
  },
  mcp_event_subscriptions: {
    reloptions: {
      fillfactor: "70",
      autovacuum_vacuum_scale_factor: "0.02",
      autovacuum_vacuum_threshold: "20",
      autovacuum_analyze_scale_factor: "0.02",
      autovacuum_analyze_threshold: "20",
    },
    toastReloptions: null,
  },
  memory_review_state: {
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
  home_widget_routines: {
    reloptions: {
      fillfactor: "70",
      autovacuum_vacuum_scale_factor: "0.02",
      autovacuum_vacuum_threshold: "20",
      autovacuum_analyze_scale_factor: "0.02",
      autovacuum_analyze_threshold: "20",
    },
    toastReloptions: null,
  },
  routines: {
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
  },
  routine_runs: {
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
  },
  meeting_sessions: {
    reloptions: {
      fillfactor: "75",
      autovacuum_vacuum_scale_factor: "0.02",
      autovacuum_vacuum_threshold: "20",
      autovacuum_analyze_scale_factor: "0.02",
      autovacuum_analyze_threshold: "20",
    },
    toastReloptions: {
      autovacuum_vacuum_scale_factor: "0.02",
      autovacuum_vacuum_threshold: "20",
    },
  },
  machine_tasks: {
    reloptions: {
      fillfactor: "75",
      autovacuum_vacuum_scale_factor: "0.02",
      autovacuum_vacuum_threshold: "50",
      autovacuum_analyze_scale_factor: "0.02",
      autovacuum_analyze_threshold: "50",
    },
    toastReloptions: {
      autovacuum_vacuum_scale_factor: "0.02",
      autovacuum_vacuum_threshold: "50",
    },
  },
  agent_works: {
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
  },
  agent_cli_sessions: {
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
  },
  approvals: {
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
  },
  agent_run_steps: {
    reloptions: {
      autovacuum_vacuum_insert_scale_factor: "0.05",
      autovacuum_vacuum_insert_threshold: "1000",
      autovacuum_analyze_scale_factor: "0.05",
    },
    toastReloptions: null,
  },
  audit_log: {
    reloptions: {
      autovacuum_vacuum_insert_scale_factor: "0.05",
      autovacuum_vacuum_insert_threshold: "1000",
      autovacuum_analyze_scale_factor: "0.05",
    },
    toastReloptions: null,
  },
  usage_records: {
    reloptions: {
      autovacuum_vacuum_insert_scale_factor: "0.05",
      autovacuum_vacuum_insert_threshold: "1000",
      autovacuum_analyze_scale_factor: "0.05",
    },
    toastReloptions: null,
  },
  whatsapp_messages: {
    reloptions: {
      autovacuum_vacuum_insert_scale_factor: "0.05",
      autovacuum_vacuum_insert_threshold: "1000",
      autovacuum_analyze_scale_factor: "0.05",
    },
    toastReloptions: null,
  },
};

function parseReloptions(raw: string[] | null): Record<string, string> | null {
  if (!raw) return null;
  const out: Record<string, string> = {};
  for (const entry of raw) {
    const eqIdx = entry.indexOf("=");
    if (eqIdx > 0) out[entry.slice(0, eqIdx)] = entry.slice(eqIdx + 1);
  }
  return out;
}

interface PlanNode {
  "Node Type": string;
  "Index Name"?: string;
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  Plans?: PlanNode[];
}

interface ExplainResult {
  Plan: PlanNode;
  "Execution Time": number;
  "Planning Time": number;
}

function collectIndexNames(node: PlanNode, acc: string[] = []): string[] {
  if (node["Index Name"]) acc.push(node["Index Name"]);
  for (const child of node.Plans ?? []) collectIndexNames(child, acc);
  return acc;
}

function collectNodeTypes(node: PlanNode, acc: string[] = []): string[] {
  acc.push(node["Node Type"]);
  for (const child of node.Plans ?? []) collectNodeTypes(child, acc);
  return acc;
}

function totalSharedBlocks(node: PlanNode): number {
  return (node["Shared Hit Blocks"] ?? 0) + (node["Shared Read Blocks"] ?? 0);
}

async function explainJson(db: Database, query: string): Promise<ExplainResult> {
  const rows = rowsOf<{ "QUERY PLAN": ExplainResult[] }>(
    await db.execute(sql.raw(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`)),
  );
  const first = rows[0]?.["QUERY PLAN"]?.[0];
  if (!first) throw new Error(`Missing EXPLAIN output for: ${query}`);
  return first;
}

/**
 * Runs an honest BEFORE vs AFTER comparison on PostgreSQL 18:
 * - AFTER: full schema with the new index(es) in place (median of `runs` executions).
 * - BEFORE: drops ONLY `dropIndexes` inside a rolled-back transaction so pre-existing indexes remain intact,
 *   mirroring the exact pre-change production schema.
 */
async function measureBeforeAfter(
  db: Database,
  query: string,
  dropIndexes: readonly string[],
  runs = 5,
): Promise<{
  beforeMs: number;
  afterMs: number;
  beforeBuffers: number;
  afterBuffers: number;
  beforeNodes: string[];
  afterIndexes: string[];
  afterNodes: string[];
}> {
  await explainJson(db, query);

  const afterSamples: ExplainResult[] = [];
  for (let i = 0; i < runs; i++) afterSamples.push(await explainJson(db, query));
  afterSamples.sort((a, b) => a["Execution Time"] - b["Execution Time"]);
  const afterMid = afterSamples[Math.floor(runs / 2)] as ExplainResult;

  const beforeSamples: ExplainResult[] = [];
  const rollbackSentinel = Symbol("rollback");
  try {
    await db.transaction(async (tx) => {
      for (const idx of dropIndexes) {
        await tx.execute(sql.raw(`DROP INDEX IF EXISTS "${idx}"`));
      }
      await explainJson(tx as unknown as Database, query);
      for (let i = 0; i < runs; i++) {
        beforeSamples.push(await explainJson(tx as unknown as Database, query));
      }
      throw rollbackSentinel;
    });
  } catch (err) {
    if (err !== rollbackSentinel) throw err;
  }
  beforeSamples.sort((a, b) => a["Execution Time"] - b["Execution Time"]);
  const beforeMid = beforeSamples[Math.floor(runs / 2)] as ExplainResult;

  return {
    beforeMs: beforeMid["Execution Time"],
    afterMs: afterMid["Execution Time"],
    beforeBuffers: totalSharedBlocks(beforeMid.Plan),
    afterBuffers: totalSharedBlocks(afterMid.Plan),
    beforeNodes: collectNodeTypes(beforeMid.Plan),
    afterIndexes: collectIndexNames(afterMid.Plan),
    afterNodes: collectNodeTypes(afterMid.Plan),
  };
}

describe("trace.ts activeTraces fast-path and client.ts fetch_types", () => {
  test("queryTrace stays an AsyncLocalStorage and skips getStore() when 0 traces are active", async () => {
    expect(queryTrace).toBeInstanceOf(AsyncLocalStorage);

    const spy = spyOn(queryTrace, "getStore");
    try {
      const beforeTotals = queryTotals.count;
      tracingLogger.logQuery();
      tracingLogger.logQuery();
      expect(queryTotals.count).toBe(beforeTotals + 2);
      expect(currentQueryCount()).toBe(0);
      expect(spy).toHaveBeenCalledTimes(0);

      // Inside countQueries: getStore() is active and counts accurately across awaits.
      const traced = await countQueries(async () => {
        tracingLogger.logQuery();
        await Bun.sleep(1);
        tracingLogger.logQuery();
        expect(currentQueryCount()).toBe(2);
        const [a, b] = await Promise.all([
          countPart(async () => {
            tracingLogger.logQuery();
            await Bun.sleep(1);
            tracingLogger.logQuery();
            return "a";
          }),
          countPart(async () => {
            tracingLogger.logQuery();
            return "b";
          }),
        ]);
        expect(a).toEqual({ result: "a", queries: 2 });
        expect(b).toEqual({ result: "b", queries: 1 });
        return "ok";
      });
      expect(traced).toEqual({ result: "ok", queries: 5 });
      expect(spy.mock.calls.length).toBeGreaterThan(0);

      // After trace finishes: fast-path re-engages immediately.
      spy.mockClear();
      tracingLogger.logQuery();
      expect(currentQueryCount()).toBe(0);
      expect(spy).toHaveBeenCalledTimes(0);

      // Direct `queryTrace.run` (used by jobs.ts & executor.ts) handles sync, async, sync throw, and async reject.
      const directStore = { count: 0 };
      const directVal = await queryTrace.run(directStore, async () => {
        tracingLogger.logQuery();
        await Bun.sleep(1);
        tracingLogger.logQuery();
        return 42;
      });
      expect(directVal).toBe(42);
      expect(directStore.count).toBe(2);

      const syncStore = { count: 0 };
      expect(
        queryTrace.run(syncStore, () => {
          tracingLogger.logQuery();
          return "sync";
        }),
      ).toBe("sync");
      expect(syncStore.count).toBe(1);

      expect(() =>
        queryTrace.run({ count: 0 }, () => {
          throw new Error("sync boom");
        }),
      ).toThrow("sync boom");

      await expect(
        queryTrace.run({ count: 0 }, async () => {
          await Bun.sleep(1);
          tracingLogger.logQuery();
          throw new Error("async boom");
        }),
      ).rejects.toThrow("async boom");

      // After all throws/rejections, activeTraces must be back at 0 with 0 getStore() calls.
      spy.mockClear();
      tracingLogger.logQuery();
      expect(currentQueryCount()).toBe(0);
      expect(spy).toHaveBeenCalledTimes(0);
    } finally {
      spy.mockRestore();
    }
  });

  test("listenClient skips pg_type catalog fetch (fetch_types: false)", async () => {
    const handle = createDatabase({ url: "postgres://u:p@127.0.0.1:1/x", poolMax: 1 });
    const listener = handle.listenClient?.();
    try {
      expect(listener).toBeDefined();
      expect((listener?.options as { fetch_types?: boolean } | undefined)?.fetch_types).toBe(false);
    } finally {
      await listener?.end({ timeout: 0 });
      await handle.close();
    }
  });
});

describe("PG 18.3 BRIN, GIN/JSONB/pattern/FK indexes and Wave-2 HOT/insert-autovacuum tuning", () => {
  let db: Database;
  let close: () => Promise<void>;

  beforeEach(async () => {
    ({ db, close } = await createTestDatabase());
  });

  afterEach(async () => {
    await close();
  });

  test("DDL invariants: 82 statements, no CONCURRENTLY, no DESC, <=63-byte unique names, idempotent", async () => {
    expect(W19_PG18_DDL).toHaveLength(6 + 28 + 32 + 12 + 4);
    expect(W19_PG18_DDL.filter((s) => /\bconcurrently\b/i.test(s))).toEqual([]);
    const indexStatements = W19_PG18_DDL.filter((s) => /^CREATE INDEX/i.test(s));
    expect(indexStatements).toHaveLength(66);
    expect(indexStatements.filter((s) => /\bDESC\b/i.test(s))).toEqual([]);
    expect(W19_PG18_DDL.filter((s) => /^ALTER TABLE "messages"/i.test(s))).toEqual([]);

    const names = indexStatements.map((s) => {
      const m = /CREATE INDEX IF NOT EXISTS "([^"]+)"/.exec(s);
      if (!m?.[1]) throw new Error(`Unparseable CREATE INDEX: ${s}`);
      return m[1];
    });
    expect(new Set(names).size).toBe(66);
    expect(names.filter((n) => Buffer.byteLength(n, "utf8") > 63)).toEqual([]);

    // Re-running applyExtraSchema must remain completely idempotent.
    await applyExtraSchema(db, "w19-idempotency-check");
  });

  test("all 66 indexes exist in pg_indexes with expected BRIN, FK leading-column, and partition propagation", async () => {
    const rows = rowsOf<{ indexname: string; indexdef: string }>(
      await db.execute(sql`
        SELECT indexname, indexdef
        FROM pg_indexes
        WHERE schemaname = 'public'
      `),
    );
    const byName = new Map(rows.map((r) => [r.indexname, r.indexdef]));

    const missing = EXPECTED_INDEXES.filter((name) => !byName.has(name));
    expect(missing).toEqual([]);

    for (const brinName of EXPECTED_BRIN_INDEXES) {
      const def = byName.get(brinName) ?? "";
      expect(def).toContain("USING brin");
      expect(def).toContain("pages_per_range='32'");
      expect(def).toContain("autosummarize='on'");
    }

    for (const patternIdx of [
      "agent_scopes_org_scope_pattern_idx",
      "connector_connections_active_custom_idx",
      "import_items_source_ref_pattern_idx",
    ]) {
      expect(byName.get(patternIdx) ?? "").toContain("text_pattern_ops");
    }

    for (const [fkName, expectedKey] of Object.entries(EXPECTED_FK_LEADING)) {
      const def = byName.get(fkName) ?? "";
      expect(def).toContain(`USING btree ${expectedKey}`);
    }

    // Verify partitioned `messages` GIN & partial meta indexes propagated to every child partition.
    const partChildren = rowsOf<{ parent_index: string; child_count: string }>(
      await db.execute(sql`
        SELECT p.relname AS parent_index, count(i.inhrelid)::text AS child_count
        FROM pg_class p
        JOIN pg_namespace n ON n.oid = p.relnamespace
        LEFT JOIN pg_inherits i ON i.inhparent = p.oid
        WHERE n.nspname = 'public'
          AND p.relname IN (
            'messages_mentioned_user_ids_gin_idx',
            'messages_mentioned_agent_ids_gin_idx',
            'messages_org_channel_proposal_card_idx',
            'messages_org_channel_consultation_created_idx',
            'messages_org_channel_agent_dm_from_idx',
            'messages_org_channel_posted_from_idx'
          )
        GROUP BY p.relname
      `),
    );
    expect(partChildren).toHaveLength(6);
    for (const row of partChildren) {
      expect(Number(row.child_count)).toBeGreaterThan(0);
    }
  });

  test("all 16 storage-tuned tables carry expected Wave-2 HOT, TOAST, and insert-autovacuum reloptions", async () => {
    const tableNames = Object.keys(EXPECTED_STORAGE);
    expect(tableNames).toHaveLength(16);

    const rows = rowsOf<{
      relname: string;
      relkind: string;
      has_toast: boolean;
      reloptions: string[] | null;
      toast_reloptions: string[] | null;
    }>(
      await db.execute(sql`
        SELECT c.relname,
               c.relkind::text AS relkind,
               (c.reltoastrelid <> 0) AS has_toast,
               c.reloptions,
               t.reloptions AS toast_reloptions
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_class t ON t.oid = c.reltoastrelid
        WHERE n.nspname = 'public'
          AND c.relname IN (
            'machine_accounts', 'mail_watches', 'mcp_event_subscriptions', 'memory_review_state',
            'home_widget_routines', 'routines', 'routine_runs', 'meeting_sessions', 'machine_tasks',
            'agent_works', 'agent_cli_sessions', 'approvals',
            'agent_run_steps', 'audit_log', 'usage_records', 'whatsapp_messages', 'messages'
          )
        ORDER BY c.relname
      `),
    );

    const byTable = new Map(rows.map((r) => [r.relname, r]));

    // Partitioned parent `messages` never carries storage reloptions.
    expect(byTable.get("messages")?.relkind).toBe("p");
    expect(byTable.get("messages")?.reloptions).toBeNull();

    for (const [table, expected] of Object.entries(EXPECTED_STORAGE)) {
      const row = byTable.get(table);
      expect(row).toBeDefined();
      expect(row?.relkind).toBe("r");
      expect(row?.has_toast).toBe(true);
      expect(parseReloptions(row?.reloptions ?? null)).toEqual(expected.reloptions);
      expect(parseReloptions(row?.toast_reloptions ?? null)).toEqual(expected.toastReloptions);
    }
  });

  test("Wave-2 fillfactor=70 on machine_accounts enables 100% HOT updates for usage/heartbeat refreshes", async () => {
    const [org] = await db.insert(schema.organizations).values({ name: "W19HotOrg" }).returning();
    if (!org) throw new Error("no org");
    const [machine] = await db
      .insert(schema.machines)
      .values({ orgId: org.id, name: "Runner 1", kind: "managed", tokenHash: "hash-w19-hot" })
      .returning();
    if (!machine) throw new Error("no machine");

    // Seed 300 accounts spanning multiple fillfactor=70 pages so every page retains 30% headroom.
    await db.execute(sql`
      INSERT INTO machine_accounts (id, org_id, machine_id, kind, label, status, serves, account_role)
      SELECT gen_random_uuid(), ${org.id}::uuid, ${machine.id}::uuid, 'claude', 'acct-' || g, 'active', 'all', 'queue'
      FROM generate_series(1, 300) g
    `);

    // 50 single-row updates spread across pages touching only unindexed columns (`last_used_at`, `last_success_at`, `updated_at`).
    for (let i = 1; i <= 50; i++) {
      await db.execute(sql`
        UPDATE machine_accounts
        SET last_used_at = now() + (${i} || ' seconds')::interval,
            last_success_at = now() + (${i} || ' seconds')::interval,
            updated_at = now() + (${i} || ' seconds')::interval
        WHERE org_id = ${org.id}::uuid AND label = ${`acct-${i * 6}`}
      `);
    }
    await db.execute(sql`SELECT pg_stat_force_next_flush()`);
    const [stat] = rowsOf<{ hot_updates: string; updates: string }>(
      await db.execute(sql`
        SELECT pg_stat_get_tuples_updated('machine_accounts'::regclass)::text AS updates,
               pg_stat_get_tuples_hot_updated('machine_accounts'::regclass)::text AS hot_updates
      `),
    );
    expect(Number(stat?.updates)).toBe(50);
    expect(Number(stat?.hot_updates)).toBe(50);
  });

  test("EXPLAIN (ANALYZE, BUFFERS) BEFORE vs AFTER benchmarks across BRIN, GIN, JSONB, pattern, hot-table, and FK indexes", async () => {
    const [org] = await db.insert(schema.organizations).values({ name: "W19BenchOrg" }).returning();
    if (!org) throw new Error("no org");
    const [channel] = await db.insert(schema.channels).values({ orgId: org.id, name: "bench" }).returning();
    if (!channel) throw new Error("no channel");
    const [user] = await db
      .insert(schema.users)
      .values({ id: "w19-user", email: "w19@example.com", name: "W19" })
      .returning();
    if (!user) throw new Error("no user");
    const [agent] = await db
      .insert(schema.agents)
      .values({ orgId: org.id, name: "BenchAgent", handle: "bench-agent", model: "claude-sonnet-5-5" })
      .returning();
    if (!agent) throw new Error("no agent");
    const [rootMsg] = await db
      .insert(schema.messages)
      .values({ orgId: org.id, channelId: channel.id, authorType: "person", authorUserId: user.id, body: "seed" })
      .returning();
    if (!rootMsg) throw new Error("no root msg");
    const [run] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: channel.id,
        threadRootId: rootMsg.id,
        triggerMessageId: rootMsg.id,
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("no run");
    const [vaultItem] = await db
      .insert(schema.vaultItems)
      .values({
        orgId: org.id,
        title: "API Key",
        kind: "api_key",
        secretCiphertext: "ct",
        wrappedDataKey: "wdk",
        kekId: "k1",
      })
      .returning();
    if (!vaultItem) throw new Error("no vault item");
    const [artifact] = await db
      .insert(schema.artifacts)
      .values({
        orgId: org.id,
        title: "Deck",
        kind: "document",
        createdByType: "person",
        createdById: user.id,
        updatedByType: "person",
        updatedById: user.id,
      })
      .returning();
    if (!artifact) throw new Error("no artifact");
    const [company] = await db.insert(schema.crmCompanies).values({ orgId: org.id, name: "Target Co" }).returning();
    if (!company) throw new Error("no company");

    const targetApprovalId = Bun.randomUUIDv7();
    const targetRunId = run.id;
    const targetOriginMsgId = Bun.randomUUIDv7();
    const targetSha = "b".repeat(64);
    const targetSkillId = Bun.randomUUIDv7();

    // 1) BRIN: agent_actions (4,000 sequential rows spanning ~236 heap pages => ~8 BRIN ranges of 32 pages)
    await db.execute(sql`
      INSERT INTO agent_actions (id, org_id, agent_id, channel_id, kind, target_type, target_id, target, params, state, undoable_until, created_at)
      SELECT gen_random_uuid(),
             ${org.id}::uuid,
             ${agent.id}::uuid,
             ${channel.id}::uuid,
             'issue.created',
             'issue',
             'iss-' || g,
             jsonb_build_object('pad', repeat('a', 260), 'seq', g),
             '{}'::jsonb,
             '{}'::jsonb,
             now() + interval '1 day',
             timestamp with time zone '2026-01-01 00:00:00+00' + (g || ' minutes')::interval
      FROM generate_series(1, 4000) g
    `);
    // Summarize newly populated ranges (mirrors production `autosummarize = on` / autovacuum).
    await db.execute(sql`SELECT brin_summarize_new_values('agent_actions_created_at_brin_idx')`);

    // 2) GIN jsonb_path_ops: approvals.approvers->'userIds' (2,500 rows; 1 target decider)
    await db.execute(sql`
      INSERT INTO approvals (id, org_id, agent_id, channel_id, thread_root_id, tool_use_id, tool, scope, params, action_hash, title, detail, status, expires_at, why, approvers)
      SELECT CASE WHEN g = 1250 THEN ${targetApprovalId}::uuid ELSE gen_random_uuid() END,
             ${org.id}::uuid,
             ${agent.id}::uuid,
             ${channel.id}::uuid,
             ${rootMsg.id}::uuid,
             'tu-' || g,
             'mail_send',
             'mail:send',
             '{}'::jsonb,
             'ah-' || g,
             'Send email ' || g,
             repeat('d', 80),
             CASE WHEN g = 1250 THEN 'approved'::approval_status ELSE 'pending'::approval_status END,
             now() + interval '1 hour',
             'why',
             CASE WHEN g = 1250 THEN '{"userIds":["w19-target-approver"]}'::jsonb
                  WHEN g % 4 = 0 THEN jsonb_build_object('userIds', jsonb_build_array('u-' || g))
                  ELSE NULL END
      FROM generate_series(1, 2500) g
    `);

    // 3) Notifications: waiting approval + run_failed failures GIN (2,500 rows)
    await db.execute(sql`
      INSERT INTO notifications (id, org_id, user_id, kind, waiting, group_key, actors, count, source, latest, done_at)
      SELECT gen_random_uuid(),
             ${org.id}::uuid,
             ${user.id},
             CASE WHEN g <= 1200 THEN 'approval' WHEN g <= 2000 THEN 'run_failed' ELSE 'mention' END,
             (g <= 1200),
             'gk-' || g,
             '[]'::jsonb,
             1,
             CASE WHEN g = 600 THEN jsonb_build_object('approvalId', ${targetApprovalId}::text)
                  WHEN g <= 1200 THEN jsonb_build_object('approvalId', gen_random_uuid()::text)
                  ELSE '{}'::jsonb END,
             CASE WHEN g = 1600 THEN '{"failures":[{"key":"run_failed:target-key"}]}'::jsonb
                  WHEN g <= 2000 THEN jsonb_build_object('failures', jsonb_build_array(jsonb_build_object('key', 'run_failed:k-' || g)))
                  ELSE '{}'::jsonb END,
             NULL
      FROM generate_series(1, 2500) g
    `);

    // 4) Partitioned messages: mentions GIN + meta proposalCardId + agentDm/postedFrom (2,500 rows)
    await db.execute(sql`
      INSERT INTO messages (id, created_at, org_id, channel_id, author_type, author_agent_id, body, mentioned_user_ids, mentioned_agent_ids, meta)
      SELECT gen_random_uuid(),
             now(),
             ${org.id}::uuid,
             ${channel.id}::uuid,
             'agent',
             ${agent.id}::uuid,
             'message body ' || g || ' ' || repeat('m', 60),
             CASE WHEN g = 900 THEN ARRAY['w19-mentioned-user']::text[]
                  WHEN g % 20 = 0 THEN ARRAY['u-' || g]::text[]
                  ELSE ARRAY[]::text[] END,
             CASE WHEN g = 901 THEN ARRAY[${agent.id}::uuid]
                  ELSE ARRAY[]::uuid[] END,
             CASE WHEN g = 1000 THEN '{"notice":{"kind":"proposal_result","refs":{"proposalCardId":"card-target"}}}'::jsonb
                  WHEN g = 1100 THEN jsonb_build_object('agentDm', jsonb_build_object('fromMessageId', ${targetOriginMsgId}::text))
                  WHEN g = 1101 THEN jsonb_build_object('postedFrom', jsonb_build_object('fromMessageId', ${targetOriginMsgId}::text))
                  ELSE '{}'::jsonb END
      FROM generate_series(1, 2500) g
    `);

    // 5) Agents previous_handles GIN (2,000 rows; 1 target handle)
    await db.execute(sql`
      INSERT INTO agents (id, org_id, name, handle, role, instructions, model, previous_handles)
      SELECT gen_random_uuid(),
             ${org.id}::uuid,
             'Agent ' || g,
             'handle-' || g,
             'worker',
             'instructions',
             'claude-sonnet-5-5',
             CASE WHEN g = 1000 THEN ARRAY['legacy-target-handle']::text[]
                  WHEN g % 25 = 0 THEN ARRAY['old-handle-' || g]::text[]
                  ELSE ARRAY[]::text[] END
      FROM generate_series(1, 2000) g
    `);

    // 6) Context proposals pending skill (2,000 rows; 1 target)
    await db.execute(sql`
      INSERT INTO context_proposals (id, org_id, target, base_hash, proposed_text, diff, rationale, item_ids, status, access)
      SELECT gen_random_uuid(),
             ${org.id}::uuid,
             CASE WHEN g <= 1000 THEN 'skill'::proposal_target ELSE 'memory'::proposal_target END,
             'h-' || g,
             'proposed ' || g,
             'diff',
             'why',
             ARRAY[]::uuid[],
             CASE WHEN g % 5 = 0 THEN 'pending'::proposal_status ELSE 'accepted'::proposal_status END,
             CASE WHEN g = 500 THEN jsonb_build_array(jsonb_build_object('id', ${targetSkillId}::text))
                  ELSE jsonb_build_array(jsonb_build_object('id', 'other-' || g)) END
      FROM generate_series(1, 2000) g
    `);

    // 7) Audit log annotated key (2,500 rows; 1 target)
    await db.execute(sql`
      INSERT INTO audit_log (id, org_id, actor_type, action, target_type, details)
      SELECT gen_random_uuid(),
             ${org.id}::uuid,
             'system',
             CASE WHEN g % 10 = 0 THEN 'audit.annotated' ELSE 'tool.call' END,
             'audit_rows',
             CASE WHEN g = 1500 THEN '{"key":"twin-loop:target"}'::jsonb
                  WHEN g % 10 = 0 THEN jsonb_build_object('key', 'k-' || g)
                  ELSE jsonb_build_object('pad', repeat('z', 100)) END
      FROM generate_series(1, 2500) g
    `);

    // 8) OAuth DCR unused clients (2,500 rows; 2 stale DCR)
    await db.execute(sql`
      INSERT INTO oauth_app_clients (id, kind, name, redirect_uris, created_at, last_used_at)
      SELECT 'dcr-' || g,
             CASE WHEN g % 4 = 0 THEN 'dcr' ELSE 'cimd' END,
             'App ' || g,
             ARRAY['https://example.com/cb']::text[],
             CASE WHEN g IN (400, 800) THEN now() - interval '120 days' ELSE now() - interval '5 days' END,
             CASE WHEN g IN (400, 800) THEN NULL ELSE now() - interval '1 day' END
      FROM generate_series(1, 2500) g
    `);

    // 9) Connector connections active custom prefix (2,000 rows; 2 custom:target:*)
    await db.execute(sql`
      INSERT INTO connector_connections (id, org_id, connector, label, server_url, auth_type, tool_prefix, status)
      SELECT gen_random_uuid(),
             ${org.id}::uuid,
             CASE WHEN g IN (700, 701) THEN 'custom:target-' || g
                  WHEN g % 10 = 0 THEN 'custom:other-' || g
                  ELSE 'preset-' || g END,
             'Conn ' || g,
             'https://mcp.example.com/' || g,
             'api_key',
             'tp_' || g,
             'active'
      FROM generate_series(1, 2000) g
    `);

    // 10) Live assets sha256 + size dedup (2,500 rows; 1 target)
    await db.execute(sql`
      INSERT INTO live_assets (id, org_id, artifact_id, blob_key, content_type, size, sha256, source)
      SELECT gen_random_uuid(),
             ${org.id}::uuid,
             ${artifact.id}::uuid,
             'blob/' || g,
             'image/png',
             CASE WHEN g = 1234 THEN 424242 ELSE 1000 + g END,
             CASE WHEN g = 1234 THEN ${targetSha} ELSE md5(g::text) || md5((g + 1)::text) END,
             'upload'
      FROM generate_series(1, 2500) g
    `);

    // 11) Import items source_ref pattern (2,500 rows; 2 matching prefix)
    await db.execute(sql`
      INSERT INTO import_items (id, org_id, source_app, source_ref, kind, key, target_id, hash, adopted, created_by_user_id)
      SELECT gen_random_uuid(),
             ${org.id}::uuid,
             'agenteschat',
             CASE WHEN g IN (900, 901) THEN 'pkg-target:part-' || g ELSE 'pkg-' || g END,
             'agent',
             'key-' || g,
             gen_random_uuid(),
             md5(g::text),
             (g % 2 = 0),
             ${user.id}
      FROM generate_series(1, 2500) g
    `);

    // 12) Team action checks held-run partial (2,500 rows; 2 held unlinked for target run)
    await db.execute(sql`
      INSERT INTO team_action_checks (id, org_id, run_id, agent_id, message_id, tool, targets, matches, outcome)
      SELECT gen_random_uuid(),
             ${org.id}::uuid,
             CASE WHEN g IN (500, 501) THEN ${targetRunId}::uuid ELSE gen_random_uuid() END,
             ${agent.id}::uuid,
             CASE WHEN g IN (500, 501) THEN NULL ELSE ${rootMsg.id}::uuid END,
             'mail_send',
             ARRAY['a@b.com']::text[],
             '[]'::jsonb,
             CASE WHEN g IN (500, 501) THEN 'held' ELSE 'proceeded' END
      FROM generate_series(1, 2500) g
    `);

    // 13) Pattern/expression: agent_scopes (2,000 rows; 3 mail:*) + channel_categories (1,500 rows; 1 target)
    await db.execute(sql`
      INSERT INTO agent_scopes (id, org_id, agent_id, scope)
      SELECT gen_random_uuid(),
             ${org.id}::uuid,
             ${agent.id}::uuid,
             CASE WHEN g IN (500, 501, 502) THEN 'mail:send:' || g ELSE 'drive:read:' || g END
      FROM generate_series(1, 2000) g
    `);
    await db.execute(sql`
      INSERT INTO channel_categories (id, org_id, name, position)
      SELECT gen_random_uuid(),
             ${org.id}::uuid,
             CASE WHEN g = 750 THEN 'Marketing Ops' ELSE 'Category ' || g END,
             g
      FROM generate_series(1, 1500) g
    `);

    // 14) FK: vault_uses(run_id) + crm_contacts(company_id) across 20 orgs (multi-tenant realism)
    const extraOrgs = await db
      .insert(schema.organizations)
      .values(Array.from({ length: 20 }, (_, i) => ({ name: `MultiOrg-${i}` })))
      .returning({ id: schema.organizations.id });
    const orgIds = [org.id, ...extraOrgs.map((o) => o.id)];
    const orgArrayLit = `{${orgIds.join(",")}}`;
    await db.execute(sql`
      INSERT INTO vault_uses (id, org_id, item_id, action, run_id)
      SELECT gen_random_uuid(),
             ${org.id}::uuid,
             ${vaultItem.id}::uuid,
             'read',
             CASE WHEN g = 1800 THEN ${targetRunId}::uuid ELSE NULL END
      FROM generate_series(1, 2500) g
    `);
    await db.execute(sql`
      INSERT INTO crm_contacts (id, org_id, company_id, name, tags, values)
      SELECT gen_random_uuid(),
             (${orgArrayLit}::uuid[])[1 + (g % ${orgIds.length})],
             CASE WHEN g IN (1200, 1201) THEN ${company.id}::uuid ELSE NULL END,
             'Contact ' || g,
             ARRAY[]::text[],
             '{}'::jsonb
      FROM generate_series(1, 2500) g
    `);

    for (const tbl of [
      "agent_actions",
      "approvals",
      "notifications",
      "messages",
      "agents",
      "context_proposals",
      "audit_log",
      "oauth_app_clients",
      "connector_connections",
      "live_assets",
      "import_items",
      "team_action_checks",
      "agent_scopes",
      "channel_categories",
      "vault_uses",
      "crm_contacts",
    ]) {
      await db.execute(sql.raw(`ANALYZE "${tbl}"`));
    }

    const cases: Array<{
      name: string;
      /** Exact index name, or substring for partitioned child index names on `messages`. */
      expectedIndexMatch: string;
      dropIndexes: string[];
      query: string;
    }> = [
      {
        name: "BRIN agent_actions created_at range",
        expectedIndexMatch: "agent_actions_created_at_brin_idx",
        dropIndexes: ["agent_actions_created_at_brin_idx"],
        query: `SELECT count(*) FROM agent_actions WHERE created_at >= '2026-01-03 17:00:00+00'::timestamptz AND created_at < '2026-01-03 18:00:00+00'::timestamptz`,
      },
      {
        name: "GIN approvals.approvers->userIds @>",
        expectedIndexMatch: "approvals_approvers_user_ids_gin_idx",
        dropIndexes: ["approvals_approvers_user_ids_gin_idx"],
        query: `SELECT id FROM approvals WHERE org_id = '${org.id}'::uuid AND approvers->'userIds' @> to_jsonb('w19-target-approver'::text)`,
      },
      {
        name: "Partial notifications waiting approvalId",
        expectedIndexMatch: "notifications_waiting_approval_id_idx",
        dropIndexes: ["notifications_waiting_approval_id_idx"],
        query: `SELECT id FROM notifications WHERE org_id = '${org.id}'::uuid AND kind = 'approval' AND waiting = true AND done_at IS NULL AND source->>'approvalId' = '${targetApprovalId}'`,
      },
      {
        name: "GIN notifications run_failed failures @>",
        expectedIndexMatch: "notifications_run_failed_failures_gin_idx",
        dropIndexes: ["notifications_run_failed_failures_gin_idx"],
        query: `SELECT id FROM notifications WHERE org_id = '${org.id}'::uuid AND kind = 'run_failed' AND done_at IS NULL AND latest->'failures' @> '[{"key":"run_failed:target-key"}]'::jsonb`,
      },
      {
        name: "Partitioned GIN messages mentioned_user_ids @>",
        expectedIndexMatch: "mentioned_user_ids",
        dropIndexes: ["messages_mentioned_user_ids_gin_idx"],
        query: `SELECT id FROM messages WHERE deleted_at IS NULL AND cardinality(mentioned_user_ids) > 0 AND mentioned_user_ids @> ARRAY['w19-mentioned-user']::text[]`,
      },
      {
        name: "Partitioned messages meta proposalCardId",
        expectedIndexMatch: "messages_",
        dropIndexes: ["messages_org_channel_proposal_card_idx"],
        query: `SELECT id FROM messages WHERE org_id = '${org.id}'::uuid AND channel_id = '${channel.id}'::uuid AND author_agent_id = '${agent.id}'::uuid AND meta->'notice'->'refs'->>'proposalCardId' = 'card-target' LIMIT 1`,
      },
      {
        name: "Partitioned messages agentDm/postedFrom BitmapOr",
        expectedIndexMatch: "messages_",
        dropIndexes: ["messages_org_channel_agent_dm_from_idx", "messages_org_channel_posted_from_idx"],
        query: `SELECT id FROM messages WHERE org_id = '${org.id}'::uuid AND channel_id = '${channel.id}'::uuid AND author_agent_id = '${agent.id}'::uuid AND deleted_at IS NULL AND (meta->'agentDm'->>'fromMessageId' = '${targetOriginMsgId}' OR meta->'postedFrom'->>'fromMessageId' = '${targetOriginMsgId}')`,
      },
      {
        name: "GIN agents previous_handles @>",
        expectedIndexMatch: "agents_previous_handles_gin_idx",
        dropIndexes: ["agents_previous_handles_gin_idx"],
        query: `SELECT id FROM agents WHERE org_id = '${org.id}'::uuid AND previous_handles @> ARRAY['legacy-target-handle']::text[]`,
      },
      {
        name: "Partial context_proposals pending skill",
        expectedIndexMatch: "context_proposals_pending_skill_idx",
        dropIndexes: ["context_proposals_pending_skill_idx"],
        query: `SELECT count(*) FROM context_proposals WHERE org_id = '${org.id}'::uuid AND target = 'skill' AND status = 'pending' AND access->0->>'id' = '${targetSkillId}'`,
      },
      {
        name: "Partial audit_log annotated key",
        expectedIndexMatch: "audit_log_annotated_org_key_id_idx",
        dropIndexes: ["audit_log_annotated_org_key_id_idx"],
        query: `SELECT id FROM audit_log WHERE org_id = '${org.id}'::uuid AND action = 'audit.annotated' AND details->>'key' = 'twin-loop:target' ORDER BY id LIMIT 1`,
      },
      {
        name: "Expression oauth_app_clients unused DCR",
        expectedIndexMatch: "oauth_app_clients_dcr_unused_idx",
        dropIndexes: ["oauth_app_clients_dcr_unused_idx"],
        query: `SELECT id FROM oauth_app_clients WHERE kind = 'dcr' AND coalesce(last_used_at, created_at) < now() - interval '90 days'`,
      },
      {
        name: "Pattern agent_scopes mail:% LIKE",
        expectedIndexMatch: "agent_scopes_org_scope_pattern_idx",
        dropIndexes: ["agent_scopes_org_scope_pattern_idx"],
        query: `SELECT id FROM agent_scopes WHERE org_id = '${org.id}'::uuid AND scope LIKE 'mail:%'`,
      },
      {
        name: "Pattern connector_connections custom prefix (~>=~/~<~)",
        expectedIndexMatch: "connector_connections_active_custom_idx",
        dropIndexes: ["connector_connections_active_custom_idx"],
        query: `SELECT id FROM connector_connections WHERE org_id = '${org.id}'::uuid AND revoked_at IS NULL AND connector ~>=~ 'custom:target-' AND connector ~<~ 'custom:target.'`,
      },
      {
        name: "Expression channel_categories lower(name)",
        expectedIndexMatch: "channel_categories_org_lower_name_idx",
        dropIndexes: ["channel_categories_org_lower_name_idx"],
        query: `SELECT id FROM channel_categories WHERE org_id = '${org.id}'::uuid AND lower(name) = lower('marketing ops')`,
      },
      {
        name: "Composite live_assets sha256+size dedup",
        expectedIndexMatch: "live_assets_artifact_sha256_size_idx",
        dropIndexes: ["live_assets_artifact_sha256_size_idx"],
        query: `SELECT id FROM live_assets WHERE artifact_id = '${artifact.id}'::uuid AND sha256 = '${targetSha}' AND size = 424242 LIMIT 1`,
      },
      {
        name: "Pattern import_items source_ref prefix (~>=~/~<~)",
        expectedIndexMatch: "import_items_source_ref_pattern_idx",
        dropIndexes: ["import_items_source_ref_pattern_idx"],
        query: `SELECT id FROM import_items WHERE org_id = '${org.id}'::uuid AND created_by_user_id = '${user.id}' AND source_app = 'agenteschat' AND source_ref ~>=~ 'pkg-target:' AND source_ref ~<~ 'pkg-target;'`,
      },
      {
        name: "Partial team_action_checks held run",
        expectedIndexMatch: "team_action_checks_held_run_idx",
        dropIndexes: ["team_action_checks_held_run_idx"],
        query: `SELECT id FROM team_action_checks WHERE org_id = '${org.id}'::uuid AND run_id = '${targetRunId}'::uuid AND message_id IS NULL AND outcome = 'held'`,
      },
      {
        name: "FK vault_uses(run_id) ON DELETE SET NULL",
        expectedIndexMatch: "vault_uses_run_id_fk_idx",
        dropIndexes: ["vault_uses_run_id_fk_idx"],
        query: `SELECT id FROM vault_uses WHERE run_id = '${targetRunId}'::uuid`,
      },
      {
        name: "FK crm_contacts(company_id) ON DELETE SET NULL",
        expectedIndexMatch: "crm_contacts_company_id_fk_idx",
        dropIndexes: ["crm_contacts_company_id_fk_idx"],
        query: `SELECT id FROM crm_contacts WHERE company_id = '${company.id}'::uuid`,
      },
    ];

    const results: Array<{
      name: string;
      expectedIndexMatch: string;
      m: Awaited<ReturnType<typeof measureBeforeAfter>>;
    }> = [];
    for (const c of cases) {
      const m = await measureBeforeAfter(db, c.query, c.dropIndexes);
      results.push({ name: c.name, expectedIndexMatch: c.expectedIndexMatch, m });
    }

    if (process.env.BENCH_VERBOSE) {
      const lines = results.map(
        ({ name, m }) =>
          `${name}: ${m.beforeMs.toFixed(3)}ms (${m.beforeBuffers} bufs, ${m.beforeNodes.join("/")}) -> ${m.afterMs.toFixed(3)}ms (${m.afterBuffers} bufs, ${m.afterNodes.join("/")}) [${m.afterIndexes.join(", ")}]`,
      );
      console.log(`\nPG 18.3 W19 BEFORE->AFTER:\n${lines.join("\n")}\n`);
    }

    for (const { name, expectedIndexMatch, m } of results) {
      expect(
        m.afterIndexes.some((idx) => idx.includes(expectedIndexMatch)),
        `${name}: expected an index matching "${expectedIndexMatch}", got [${m.afterIndexes.join(", ")}]`,
      ).toBe(true);
      expect(m.afterBuffers).toBeLessThanOrEqual(m.beforeBuffers);
      if (m.beforeBuffers >= 10) {
        expect(m.afterBuffers).toBeLessThan(m.beforeBuffers);
      }
    }
  }, 60_000);
});
