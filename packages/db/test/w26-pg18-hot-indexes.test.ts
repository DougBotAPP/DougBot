import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { createDatabase, type Database, rowsOf } from "../src/client";
import { createTestDatabase } from "./pglite";

describe("W26 PG18 HOT unblocking, text_pattern_ops, partial & FK indexes", () => {
  let db: Database;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const t = await createTestDatabase();
    db = t.db;
    close = t.close;
  });

  afterAll(async () => {
    await close();
  });

  test("no index on agent_runs or issues references updated_at (unblocks PostgreSQL HOT updates)", async () => {
    const hotBlocking = rowsOf<{ tablename: string; indexname: string; indexdef: string }>(
      await db.execute(sql`
        select tablename, indexname, indexdef
        from pg_indexes
        where schemaname = 'public'
          and tablename in ('agent_runs', 'issues')
          and indexdef ~* '\bupdated_at\b'
      `),
    );
    expect(hotBlocking).toEqual([]);
  });

  test("drops strict prefix-duplicate and dead indexes while keeping replacement indexes", async () => {
    const dropped = [
      "agent_runs_ended_inbox_idx",
      "issues_org_id_assignee_type_assignee_id_updated_at_index",
      "agent_runs_org_channel_idx",
      "outbox_due_idx",
      "outbox_leased_idx",
      "search_documents_org_id_kind_index",
      "kanban_cards_board",
      "home_widget_installs_org_token_idx",
      "messages_thread_id_created_at_index",
      "agent_runs_thread_root_id_index",
      "agent_runs_issue_id_created_at_index",
      "push_devices_session_id_index",
      "issues_parent_issue_id_index",
    ];
    const remaining = rowsOf<{ indexname: string }>(
      await db.execute(sql`
        select indexname from pg_indexes
        where schemaname = 'public'
          and indexname in (${sql.join(
            dropped.map((n) => sql`${n}`),
            sql`, `,
          )})
      `),
    );
    expect(remaining).toEqual([]);

    const added = [
      "agent_runs_ended_inbox_finished_idx",
      "verifications_identifier_pattern_idx",
      "notifications_open_group_pattern_idx",
      "outbox_other_dedupe_pattern_idx",
      "audit_log_org_action_pattern_idx",
      "team_actions_org_run_id_idx",
      "messages_thread_id_created_at_partial_idx",
      "agent_runs_thread_root_id_partial_idx",
      "agent_runs_issue_id_created_at_partial_idx",
      "push_devices_session_id_partial_idx",
      "issues_parent_issue_id_partial_idx",
      "house_ai_uses_owed_idx",
      "live_activities_ended_at_idx",
      "live_activities_org_user_open_idx",
      "live_assets_artifact_sha_size_idx",
      "google_doc_edits_org_run_idx",
      "ai_limit_alerts_open_idx",
      "meeting_sessions_active_lease_idx",
      "meeting_sessions_missing_transcript_idx",
      "integration_app_channels_org_channel_idx",
      "db_agent_policies_connection_idx",
      "db_queries_connection_idx",
      "kanban_lists_org_idx",
      "kanban_card_activity_board_idx",
      "connection_requests_agent_idx",
      "signature_requests_agent_idx",
      "scroll_tests_artifact_idx",
      "scroll_tests_created_by_idx",
      "scroll_test_answers_org_idx",
      "machine_calibrations_org_idx",
      "media_generations_user_idx",
      "agent_pictures_user_idx",
      "user_blocks_blocked_user_idx",
      "content_reports_reporter_idx",
    ];
    const present = rowsOf<{ indexname: string }>(
      await db.execute(sql`
        select indexname from pg_indexes
        where schemaname = 'public'
          and indexname in (${sql.join(
            added.map((n) => sql`${n}`),
            sql`, `,
          )})
      `),
    );
    expect(present.map((r) => r.indexname).sort()).toEqual([...added].sort());
  });

  test("text_pattern_ops indexes have text_pattern_ops operator class and team_actions_targets_idx sets fastupdate=off", async () => {
    const patternDefs = rowsOf<{ indexname: string; indexdef: string }>(
      await db.execute(sql`
        select indexname, indexdef from pg_indexes
        where schemaname = 'public'
          and indexname in (
            'verifications_identifier_pattern_idx',
            'notifications_open_group_pattern_idx',
            'outbox_other_dedupe_pattern_idx',
            'audit_log_org_action_pattern_idx'
          )
      `),
    );
    expect(patternDefs).toHaveLength(4);
    for (const row of patternDefs) {
      expect(row.indexdef).toContain("text_pattern_ops");
    }

    const [ginOpts] = rowsOf<{ reloptions: string[] | null }>(
      await db.execute(sql`
        select reloptions from pg_class where relname = 'team_actions_targets_idx'
      `),
    );
    expect(ginOpts?.reloptions ?? []).toContain("fastupdate=off");
  });

  test("createDatabase configures idle_in_transaction_session_timeout on app pool", async () => {
    const handle = createDatabase({ url: "postgres://u:p@127.0.0.1:1/x", poolMax: 1 });
    try {
      expect(handle.client?.options.connection).toMatchObject({
        jit: "off",
        idle_in_transaction_session_timeout: 30_000,
      });
    } finally {
      await handle.close();
    }
  });
});
