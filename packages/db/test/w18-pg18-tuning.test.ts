import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { applyExtraSchema, type Database, rowsOf, schema, sql } from "../src";
import { W18_PG18_DDL } from "../src/w18-pg18-tuning";
import { createTestDatabase } from "./pglite";

const EXPECTED_INDEXES = [
  // Tier 1
  "media_generations_org_studio_key_idx",
  "video_reviews_org_channel_film_idx",
  "video_review_notes_sent_recent_idx",
  "video_review_notes_unsent_idx",
  "approvals_org_message_run_idx",
  "notifications_open_org_group_prefix_idx",
  "outbox_email_dedupe_prefix_idx",
  "kanban_cards_org_open_due_idx",
  "kanban_cards_open_members_gin_idx",
  // Tier 2
  "agent_runs_usage_wait_due_idx",
  "agent_runs_outage_parked_idx",
  "agent_runs_pending_msg_ids_gin_idx",
  "video_reviews_org_portal_card_idx",
  "video_reviews_in_review_idx",
  "dashboard_widgets_draft_created_idx",
  "messages_org_thread_mission_suggestion_pending_idx",
  "messages_org_channel_stretch_paused_idx",
  "messages_org_channel_github_delivery_idx",
  "messages_org_channel_work_follow_up_idx",
  "context_usage_org_id_idx",
  "missions_org_dev_repo_lower_idx",
  "artifact_versions_org_sha256_size_idx",
  // Tier 3
  "artifacts_folder_id_fk_idx",
  "meeting_utterances_session_id_fk_idx",
  "video_productions_user_id_fk_idx",
  "brain_sessions_agent_id_fk_idx",
  "agent_cli_sessions_agent_id_fk_idx",
  "memory_review_state_agent_id_fk_idx",
  "meeting_sessions_agent_id_fk_idx",
  "phone_calls_agent_id_fk_idx",
  "video_reviews_agent_id_fk_idx",
  "connector_connections_owner_user_id_fk_idx",
  "video_review_notes_author_user_id_fk_idx",
  "home_widget_installs_user_id_fk_idx",
  "mcp_event_subscriptions_routine_id_fk_idx",
  "bug_report_invites_org_used_by_idx",
] as const;

interface ExpectedStorage {
  reloptions: Record<string, string>;
  toastReloptions: Record<string, string> | null;
}

const EXPECTED_STORAGE: Record<string, ExpectedStorage> = {
  channel_reads: {
    reloptions: {
      fillfactor: "70",
      autovacuum_vacuum_scale_factor: "0.02",
      autovacuum_vacuum_threshold: "50",
      autovacuum_analyze_scale_factor: "0.02",
      autovacuum_analyze_threshold: "50",
    },
    toastReloptions: null,
  },
  thread_reads: {
    reloptions: {
      fillfactor: "70",
      autovacuum_vacuum_scale_factor: "0.02",
      autovacuum_vacuum_threshold: "50",
      autovacuum_analyze_scale_factor: "0.02",
      autovacuum_analyze_threshold: "50",
    },
    toastReloptions: null,
  },
  machines: {
    reloptions: {
      fillfactor: "70",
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
  live_docs: {
    reloptions: {
      fillfactor: "70",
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
  home_widget_state: {
    reloptions: {
      fillfactor: "70",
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
  agent_runs: {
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
  video_productions: {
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
  whatsapp_chats: {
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
  usage_cap_holds: {
    reloptions: {
      fillfactor: "80",
      autovacuum_vacuum_scale_factor: "0.01",
      autovacuum_vacuum_threshold: "50",
      autovacuum_analyze_scale_factor: "0.01",
      autovacuum_analyze_threshold: "50",
    },
    toastReloptions: null,
  },
  live_doc_updates: {
    reloptions: {
      fillfactor: "85",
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
  notifications: {
    reloptions: {
      fillfactor: "80",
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
  sessions: {
    reloptions: {
      fillfactor: "75",
      autovacuum_vacuum_scale_factor: "0.02",
      autovacuum_vacuum_threshold: "50",
      autovacuum_analyze_scale_factor: "0.02",
      autovacuum_analyze_threshold: "50",
    },
    toastReloptions: null,
  },
  verifications: {
    reloptions: {
      fillfactor: "85",
      autovacuum_vacuum_scale_factor: "0.01",
      autovacuum_vacuum_threshold: "50",
      autovacuum_analyze_scale_factor: "0.01",
      autovacuum_analyze_threshold: "50",
    },
    toastReloptions: null,
  },
  live_activities: {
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
 * Runs an honest BEFORE vs AFTER comparison on PG 18.3:
 * - AFTER: full schema with the new index in place (median of `runs` executions).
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
  // Warm caches once before timing.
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
      // Warm plan/buffers without the new index.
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

let db: Database;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db, close } = await createTestDatabase());
});

afterEach(async () => {
  await close();
});

describe("PG 18.3 missing indexes and 14-table storage tuning", () => {
  test("DDL invariants: no CONCURRENTLY, no DESC on index keys, and all 50 statements are idempotent", async () => {
    expect(W18_PG18_DDL).toHaveLength(36 + 14);
    expect(W18_PG18_DDL.filter((s) => /\bconcurrently\b/i.test(s))).toEqual([]);
    const indexStatements = W18_PG18_DDL.filter((s) => /^CREATE INDEX/i.test(s));
    expect(indexStatements).toHaveLength(36);
    expect(indexStatements.filter((s) => /\bDESC\b/i.test(s))).toEqual([]);
    // Never set storage parameters on partitioned parent `messages`.
    expect(W18_PG18_DDL.filter((s) => /^ALTER TABLE "messages"/i.test(s))).toEqual([]);

    // Re-running applyExtraSchema must succeed cleanly.
    await applyExtraSchema(db, "idempotency-check");
  });

  test("all 36 indexes exist in pg_indexes and FK cascade indexes lead with their FK column", async () => {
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

    // Verify Tier 3 FK cascade indexes lead with the FK column (never `org_id`).
    const fkLeading: Record<string, string> = {
      artifacts_folder_id_fk_idx: "(folder_id)",
      meeting_utterances_session_id_fk_idx: "(session_id)",
      video_productions_user_id_fk_idx: "(user_id)",
      brain_sessions_agent_id_fk_idx: "(agent_id)",
      agent_cli_sessions_agent_id_fk_idx: "(agent_id)",
      memory_review_state_agent_id_fk_idx: "(agent_id)",
      meeting_sessions_agent_id_fk_idx: "(agent_id)",
      phone_calls_agent_id_fk_idx: "(agent_id)",
      video_reviews_agent_id_fk_idx: "(agent_id)",
      connector_connections_owner_user_id_fk_idx: "(owner_user_id)",
      video_review_notes_author_user_id_fk_idx: "(author_user_id)",
      home_widget_installs_user_id_fk_idx: "(user_id)",
      mcp_event_subscriptions_routine_id_fk_idx: "(routine_id)",
    };
    for (const [idxName, expectedKey] of Object.entries(fkLeading)) {
      const def = byName.get(idxName) ?? "";
      expect(def).toContain(`USING btree ${expectedKey}`);
    }
  });

  test("all 14 high-churn tables carry expected fillfactor, autovacuum, and toast.autovacuum reloptions", async () => {
    const tableNames = Object.keys(EXPECTED_STORAGE);
    expect(tableNames).toHaveLength(14);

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
            'channel_reads', 'thread_reads', 'machines', 'live_docs', 'home_widget_state',
            'agent_runs', 'video_productions', 'whatsapp_chats', 'usage_cap_holds',
            'live_doc_updates', 'notifications', 'sessions', 'verifications', 'live_activities',
            'messages'
          )
        ORDER BY c.relname
      `),
    );

    const byTable = new Map(rows.map((r) => [r.relname, r]));

    // Partitioned parent `messages` must not have reloptions.
    const messagesRow = byTable.get("messages");
    expect(messagesRow?.relkind).toBe("p");
    expect(messagesRow?.reloptions).toBeNull();

    // `usage_cap_holds` has only fixed-width columns and no TOAST table.
    expect(byTable.get("usage_cap_holds")?.has_toast).toBe(false);

    for (const [table, expected] of Object.entries(EXPECTED_STORAGE)) {
      const row = byTable.get(table);
      expect(row).toBeDefined();
      expect(parseReloptions(row?.reloptions ?? null)).toEqual(expected.reloptions);
      expect(parseReloptions(row?.toast_reloptions ?? null)).toEqual(expected.toastReloptions);
    }
  });

  test("fillfactor=70 on channel_reads enables HOT updates for read-cursor refreshes", async () => {
    const [org] = await db.insert(schema.organizations).values({ name: "HotTest" }).returning();
    if (!org) throw new Error("no org");
    const [channel] = await db.insert(schema.channels).values({ orgId: org.id, name: "general" }).returning();
    if (!channel) throw new Error("no channel");
    const [user] = await db
      .insert(schema.users)
      .values({ id: "hot-user-1", email: "hot@example.com", name: "Hot" })
      .returning();
    if (!user) throw new Error("no user");

    // Fill multiple pages of channel_reads rows with fillfactor=70 headroom, then refresh individual read cursors
    // across separate transactions (mirrors real read-cursor updates where HOT pruning reclaims same-page headroom).
    await db.execute(sql`
      INSERT INTO users (id, email, name)
      SELECT 'hot-u-' || g, 'hot-' || g || '@example.com', 'User ' || g
      FROM generate_series(1, 300) g
    `);
    await db.execute(sql`
      INSERT INTO channel_reads (org_id, channel_id, user_id, last_read_at, muted)
      SELECT ${org.id}::uuid, ${channel.id}::uuid, 'hot-u-' || g, now() - interval '1 hour', false
      FROM generate_series(1, 300) g
    `);
    // 50 separate single-row cursor updates on full fillfactor=70 pages: every single update fits on the same page
    // without touching either index (100% HOT).
    for (let i = 1; i <= 50; i++) {
      await db.execute(sql`
        UPDATE channel_reads
        SET last_read_at = now() + (${i} || ' seconds')::interval
        WHERE channel_id = ${channel.id}::uuid AND user_id = ${`hot-u-${i * 6}`}
      `);
    }
    await db.execute(sql`SELECT pg_stat_force_next_flush()`);
    const [stat] = rowsOf<{ hot_updates: string; updates: string }>(
      await db.execute(sql`
        SELECT pg_stat_get_tuples_updated('channel_reads'::regclass)::text AS updates,
               pg_stat_get_tuples_hot_updated('channel_reads'::regclass)::text AS hot_updates
      `),
    );
    expect(Number(stat?.updates)).toBe(50);
    expect(Number(stat?.hot_updates)).toBe(50);
  });

  test("EXPLAIN (ANALYZE, BUFFERS) BEFORE vs AFTER benchmarks on PG 18.3", async () => {
    const [org] = await db.insert(schema.organizations).values({ name: "BenchOrg" }).returning();
    if (!org) throw new Error("no org");
    const [channel] = await db.insert(schema.channels).values({ orgId: org.id, name: "studio" }).returning();
    if (!channel) throw new Error("no channel");
    const [agent] = await db
      .insert(schema.agents)
      .values({ orgId: org.id, name: "Editor", handle: "editor", model: "claude-sonnet-5-5" })
      .returning();
    if (!agent) throw new Error("no agent");
    const [user] = await db
      .insert(schema.users)
      .values({ id: "bench-user", email: "bench@example.com", name: "Bench" })
      .returning();
    if (!user) throw new Error("no user");
    const [board] = await db
      .insert(schema.kanbanBoards)
      .values({ orgId: org.id, name: "Production", createdByType: "person", createdById: user.id })
      .returning();
    if (!board) throw new Error("no board");
    const [list] = await db
      .insert(schema.kanbanLists)
      .values({ orgId: org.id, boardId: board.id, name: "Doing", position: 0 })
      .returning();
    if (!list) throw new Error("no list");
    const [triggerMsg] = await db
      .insert(schema.messages)
      .values({ orgId: org.id, channelId: channel.id, authorType: "person", authorUserId: user.id, body: "go" })
      .returning();
    if (!triggerMsg) throw new Error("no trigger msg");
    const [run] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: channel.id,
        threadRootId: triggerMsg.id,
        triggerMessageId: triggerMsg.id,
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("no run");

    const targetCardMsgId = Bun.randomUUIDv7();
    const targetApprovalId = Bun.randomUUIDv7();
    const targetItemId = Bun.randomUUIDv7();
    const targetArtifactId = Bun.randomUUIDv7();
    const targetSha = "a".repeat(64);

    // 1) media_generations (3,000 rows; 1 target studioKey)
    await db.execute(sql`
      INSERT INTO media_generations (id, org_id, kind, model, prompt, options, credits, status)
      SELECT gen_random_uuid(),
             ${org.id}::uuid,
             'video',
             'veo-3',
             'prompt ' || g || ' ' || repeat('x', 80),
             CASE WHEN g = 1500
               THEN jsonb_build_object('studioKey', 'studio:target-key', 'seconds', 8)
               ELSE jsonb_build_object('studioKey', 'studio:k-' || g, 'seconds', 8)
             END,
             10,
             'done'
      FROM generate_series(1, 3000) g
    `);

    // 2) approvals (3,000 rows in same org; 2 rows sharing target message_id + run_id for notRunAfter)
    await db.execute(sql`
      INSERT INTO approvals (
        id, org_id, run_id, agent_id, channel_id, thread_root_id, message_id,
        tool_use_id, tool, scope, params, action_hash, title, detail, status,
        decided_at, expires_at, created_at, why
      )
      SELECT gen_random_uuid(),
             ${org.id}::uuid,
             ${run.id}::uuid,
             ${agent.id}::uuid,
             ${channel.id}::uuid,
             ${triggerMsg.id}::uuid,
             gen_random_uuid(),
             'tu-' || g,
             'deploy',
             'write',
             '{"env":"prod"}'::jsonb,
             md5(g::text),
             'Deploy ' || g,
             repeat('detail ', 16),
             CASE WHEN g % 3 = 0 THEN 'refused'::approval_status ELSE 'approved'::approval_status END,
             now() - interval '2 minutes',
             now() + interval '1 hour',
             now() - (g || ' seconds')::interval,
             'release'
      FROM generate_series(1, 3000) g
    `);
    await db.execute(sql`
      INSERT INTO approvals (
        id, org_id, run_id, agent_id, channel_id, thread_root_id, message_id,
        tool_use_id, tool, scope, params, action_hash, title, detail, status,
        decided_at, expires_at, created_at, why
      ) VALUES
      (
        gen_random_uuid(), ${org.id}::uuid, ${run.id}::uuid, ${agent.id}::uuid,
        ${channel.id}::uuid, ${triggerMsg.id}::uuid, ${targetCardMsgId}::uuid,
        'tu-earlier', 'merge', 'write', '{"pr":1}'::jsonb, 'h1', 'Merge PR', 'd',
        'refused'::approval_status, now() - interval '10 seconds', now() + interval '1 hour',
        now() - interval '5 minutes', 'first step'
      ),
      (
        ${targetApprovalId}::uuid, ${org.id}::uuid, ${run.id}::uuid, ${agent.id}::uuid,
        ${channel.id}::uuid, ${triggerMsg.id}::uuid, ${targetCardMsgId}::uuid,
        'tu-later', 'deploy', 'write', '{"pr":1}'::jsonb, 'h2', 'Deploy PR', 'd',
        'approved'::approval_status, now() - interval '30 seconds', now() + interval '1 hour',
        now() - interval '4 minutes', 'second step'
      )
    `);

    // 3) notifications (3,000 rows: 95% closed history including 400 closed rows under the target prefix, 2 open matching)
    await db.execute(sql`
      INSERT INTO notifications (
        id, org_id, user_id, kind, group_key, actors, source, latest, done_at
      )
      SELECT gen_random_uuid(),
             ${org.id}::uuid,
             ${user.id},
             'routine_alert',
             CASE WHEN g IN (1500, 1501) OR g <= 400
               THEN 'routine-alert:target-routine:item-' || g
               ELSE 'routine-alert:other-' || (g % 500) || ':item-' || g
             END,
             '[]'::jsonb,
             '{}'::jsonb,
             jsonb_build_object('title', 'Alert ' || g, 'body', repeat('b', 80)),
             CASE WHEN g IN (1500, 1501) OR g > 2850 THEN NULL ELSE now() - (g || ' minutes')::interval END
      FROM generate_series(1, 3000) g
    `);

    // 4) outbox (3,000 mixed jobs: 2,900 non-email jobs with 500 pending scheduled/retrying + 100 email.send jobs; 2 matching invite prefix)
    await db.execute(sql`
      INSERT INTO outbox (id, org_id, kind, payload, status, dedupe_key, last_error)
      SELECT gen_random_uuid(),
             ${org.id}::uuid,
             CASE WHEN g <= 100 THEN 'email.send' ELSE 'agent_run.execute' END,
             jsonb_build_object('to', 'u' || g || '@example.com', 'subject', repeat('s', 80)),
             CASE WHEN g <= 25 OR (g > 100 AND g <= 600) THEN 'pending'::outbox_status ELSE 'done'::outbox_status END,
             CASE WHEN g = 10 THEN 'email:invite:target-inv:1000'
                  WHEN g = 11 THEN 'email:invite:target-inv:2000'
                  WHEN g <= 100 THEN 'email:invite:inv-' || g || ':1000'
                  ELSE 'agent_run.execute:run-' || g || ':step-1'
             END,
             CASE WHEN g <= 25 THEN 'smtp 421' ELSE NULL END
      FROM generate_series(1, 3000) g
    `);

    // 5) kanban_cards (3,000 cards: mix of done/archived/open, 3 open in target due range + 2 assigned to target user)
    await db.execute(sql`
      INSERT INTO kanban_cards (
        id, org_id, board_id, list_id, title, description, position, due, members, done, archived_at,
        created_by_type, created_by_id
      )
      SELECT gen_random_uuid(),
             ${org.id}::uuid,
             ${board.id}::uuid,
             ${list.id}::uuid,
             'Card ' || g,
             repeat('desc ', 24),
             g,
             CASE WHEN g IN (1500, 1501, 1502) THEN '2026-12-28'
                  ELSE '2027-06-' || lpad(((g % 28) + 1)::text, 2, '0')
             END,
             CASE WHEN g IN (1500, 1501)
               THEN '[{"type":"person","id":"target-member"}]'::jsonb
               ELSE jsonb_build_array(jsonb_build_object('type', 'person', 'id', 'member-' || (g % 200)))
             END,
             CASE WHEN g IN (1500, 1501, 1502) THEN false ELSE (g % 2 = 0) END,
             CASE WHEN g IN (1500, 1501, 1502) THEN NULL WHEN g % 3 = 0 THEN now() ELSE NULL END,
             'person',
             ${user.id}
      FROM generate_series(1, 3000) g
    `);

    // 6) video_reviews (3,000 rows; 1 target film slot)
    await db.execute(sql`
      INSERT INTO video_reviews (
        id, org_id, agent_id, channel_id, title, status, medium, film
      )
      SELECT gen_random_uuid(),
             ${org.id}::uuid,
             ${agent.id}::uuid,
             ${channel.id}::uuid,
             'Scene ' || g || ' ' || repeat('t', 80),
             CASE WHEN g = 1500 THEN 'in_review' WHEN g % 4 = 0 THEN 'archived' ELSE 'approved' END,
             'video',
             CASE WHEN g = 1500
               THEN '{"title":"Launch Film","part":3}'::jsonb
               ELSE jsonb_build_object('title', 'Film ' || (g % 300), 'part', (g % 10) + 1)
             END
      FROM generate_series(1, 3000) g
    `);

    // 7) context_usage (3,000 rows across 2 orgs; 5 matching target org + item)
    const [otherOrg] = await db.insert(schema.organizations).values({ name: "OtherOrg" }).returning();
    if (!otherOrg) throw new Error("no other org");
    await db.execute(sql`
      INSERT INTO context_items (id, org_id, kind, scope_type, title, content, created_by_kind, created_by_id)
      VALUES (${targetItemId}::uuid, ${org.id}::uuid, 'fact', 'org', 'Target Fact', 'Body', 'person', ${user.id})
    `);
    await db.execute(sql`
      INSERT INTO context_items (id, org_id, kind, scope_type, title, content, created_by_kind, created_by_id)
      SELECT gen_random_uuid(), ${otherOrg.id}::uuid, 'fact', 'org', 'Other ' || g, 'Body', 'person', ${user.id}
      FROM generate_series(1, 100) g
    `);
    await db.execute(sql`
      WITH other_items AS (
        SELECT id, row_number() OVER () AS rn FROM context_items WHERE org_id = ${otherOrg.id}::uuid
      ),
      runs AS (
        INSERT INTO agent_runs (
          id, org_id, agent_id, channel_id, thread_root_id, trigger_message_id, trigger, hop, status
        )
        SELECT gen_random_uuid(), ${org.id}::uuid, ${agent.id}::uuid, ${channel.id}::uuid,
               ${triggerMsg.id}::uuid, gen_random_uuid(), 'mention', 0, 'done'
        FROM generate_series(1, 30) g
        RETURNING id
      ),
      numbered_runs AS (
        SELECT id, row_number() OVER () AS rn FROM runs
      )
      INSERT INTO context_usage (org_id, run_id, item_id)
      SELECT ${otherOrg.id}::uuid, r.id, i.id
      FROM numbered_runs r
      CROSS JOIN other_items i
    `);
    await db.execute(sql`
      INSERT INTO context_usage (org_id, run_id, item_id)
      VALUES (${org.id}::uuid, ${run.id}::uuid, ${targetItemId}::uuid)
    `);

    // 8) artifact_versions (3,000 versions; 1 target sha256 + size for same-upload.ts)
    await db.execute(sql`
      INSERT INTO artifacts (
        id, org_id, kind, title, channel_id, created_by_type, created_by_id, updated_by_type, updated_by_id
      ) VALUES (
        ${targetArtifactId}::uuid, ${org.id}::uuid, 'file', 'clip.mp4', ${channel.id}::uuid,
        'person', ${user.id}, 'person', ${user.id}
      )
    `);
    await db.execute(sql`
      INSERT INTO artifact_versions (
        id, org_id, artifact_id, version, blob_key, content_type, size, sha256, author_type, author_id
      )
      SELECT gen_random_uuid(),
             ${org.id}::uuid,
             ${targetArtifactId}::uuid,
             g,
             'blobs/' || g,
             'video/mp4',
             CASE WHEN g = 1500 THEN 987654 ELSE 100000 + g END,
             CASE WHEN g = 1500 THEN ${targetSha} ELSE repeat(md5(g::text), 2) END,
             'person',
             ${user.id}
      FROM generate_series(1, 3000) g
    `);

    await db.execute(sql`ANALYZE media_generations`);
    await db.execute(sql`ANALYZE approvals`);
    await db.execute(sql`ANALYZE notifications`);
    await db.execute(sql`ANALYZE outbox`);
    await db.execute(sql`ANALYZE kanban_cards`);
    await db.execute(sql`ANALYZE video_reviews`);
    await db.execute(sql`ANALYZE context_usage`);
    await db.execute(sql`ANALYZE artifact_versions`);

    const cases: Array<{
      name: string;
      expectedIndex: string;
      dropIndexes: string[];
      query: string;
    }> = [
      {
        name: "media_generations studioKey lookup",
        expectedIndex: "media_generations_org_studio_key_idx",
        dropIndexes: ["media_generations_org_studio_key_idx"],
        query: `SELECT id, status, artifact_id FROM media_generations WHERE org_id = '${org.id}'::uuid AND options->>'studioKey' = 'studio:target-key' LIMIT 1`,
      },
      {
        name: "approvals notRunAfter ordered guard",
        expectedIndex: "approvals_org_message_run_idx",
        dropIndexes: ["approvals_org_message_run_idx"],
        query: `SELECT b.id, b.title, b.status, b.params FROM approvals a JOIN approvals b ON b.org_id = a.org_id AND b.message_id = a.message_id AND b.id <> a.id AND b.run_id = a.run_id AND b.run_at IS NULL AND (b.created_at, b.id) < (a.created_at, a.id) WHERE a.id = '${targetApprovalId}'::uuid AND b.status IN ('refused', 'expired') AND coalesce(b.decided_at, b.expires_at) > a.decided_at ORDER BY b.created_at, b.id LIMIT 1`,
      },
      {
        name: "notifications open group_key LIKE prefix",
        expectedIndex: "notifications_open_org_group_prefix_idx",
        dropIndexes: ["notifications_open_org_group_prefix_idx"],
        query: `SELECT id, user_id FROM notifications WHERE org_id = '${org.id}'::uuid AND done_at IS NULL AND group_key LIKE 'routine-alert:target-routine:%'`,
      },
      {
        name: "outbox email.send dedupe_key LIKE prefix",
        expectedIndex: "outbox_email_dedupe_prefix_idx",
        dropIndexes: ["outbox_email_dedupe_prefix_idx"],
        query: `SELECT id, dedupe_key FROM outbox WHERE org_id = '${org.id}'::uuid AND kind = 'email.send' AND status = 'pending' AND last_error IS NOT NULL AND dedupe_key LIKE 'email:invite:target-inv:%' AND dedupe_key <> 'email:invite:target-inv:2000'`,
      },
      {
        name: "kanban_cards open due range",
        expectedIndex: "kanban_cards_org_open_due_idx",
        dropIndexes: ["kanban_cards_org_open_due_idx"],
        query: `SELECT due, count(*) FROM kanban_cards WHERE org_id = '${org.id}'::uuid AND done = false AND archived_at IS NULL AND due BETWEEN '2026-12-27' AND '2026-12-31' GROUP BY due`,
      },
      {
        name: "kanban_cards open members @> GIN",
        expectedIndex: "kanban_cards_open_members_gin_idx",
        dropIndexes: ["kanban_cards_open_members_gin_idx"],
        query: `SELECT id, title FROM kanban_cards WHERE done = false AND archived_at IS NULL AND members @> '[{"type":"person","id":"target-member"}]'::jsonb`,
      },
      {
        name: "video_reviews film slot lookup",
        expectedIndex: "video_reviews_org_channel_film_idx",
        dropIndexes: ["video_reviews_org_channel_film_idx"],
        query: `SELECT id FROM video_reviews WHERE org_id = '${org.id}'::uuid AND channel_id = '${channel.id}'::uuid AND medium = 'video' AND status <> 'archived' AND film->>'title' = 'Launch Film' AND film->>'part' = '3' LIMIT 1`,
      },
      {
        name: "context_usage org_id + item_id lookup",
        expectedIndex: "context_usage_org_id_idx",
        dropIndexes: ["context_usage_org_id_idx"],
        query: `SELECT count(*) FROM context_usage WHERE org_id = '${org.id}'::uuid`,
      },
      {
        name: "artifact_versions upload dedup (same-upload)",
        expectedIndex: "artifact_versions_org_sha256_size_idx",
        dropIndexes: ["artifact_versions_org_sha256_size_idx"],
        query: `SELECT id, version FROM artifact_versions WHERE org_id = '${org.id}'::uuid AND sha256 = '${targetSha}' AND size = 987654 LIMIT 1`,
      },
    ];

    const results: Array<{ name: string; expectedIndex: string; m: Awaited<ReturnType<typeof measureBeforeAfter>> }> =
      [];
    for (const c of cases) {
      const m = await measureBeforeAfter(db, c.query, c.dropIndexes);
      results.push({ name: c.name, expectedIndex: c.expectedIndex, m });
    }
    if (process.env.BENCH_VERBOSE) {
      const lines = results.map(
        ({ name, m }) =>
          `${name}: ${m.beforeMs.toFixed(3)}ms (${m.beforeBuffers} bufs, ${m.beforeNodes.join("/")}) -> ${m.afterMs.toFixed(3)}ms (${m.afterBuffers} bufs, ${m.afterNodes.join("/")}) [${m.afterIndexes.join(", ")}]`,
      );
      console.log(`\nPG 18.3 BEFORE->AFTER:\n${lines.join("\n")}\n`);
    }
    for (const { expectedIndex, m } of results) {
      expect(m.afterIndexes).toContain(expectedIndex);
      expect(m.afterBuffers).toBeLessThanOrEqual(m.beforeBuffers);
      if (m.beforeBuffers >= 10) {
        expect(m.afterBuffers).toBeLessThan(m.beforeBuffers);
      }
    }
  });
});
