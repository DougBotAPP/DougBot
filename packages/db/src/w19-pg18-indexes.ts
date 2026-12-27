/**
 * PostgreSQL 18.3 BRIN time-range indexes, hot JSONB/array/expression/pattern indexes,
 * foreign-key cascade/set-null indexes, Wave-2 HOT/autovacuum/TOAST storage tuning, and
 * insert-triggered autovacuum tuning for append-only tables.
 *
 * Applied idempotently at boot via `EXTRA_COLUMNS` (`packages/db/src/client.ts`, docs/adr/doug-0203-boot-schema-guard.md).
 * Conventions:
 * - Never use `CONCURRENTLY` here: each statement runs inside its own short lock-timeout transaction.
 * - Trailing timestamp/id columns stay ASC: PostgreSQL B-tree `Index Scan Backward` serves `ORDER BY ... DESC`
 *   at full speed without reversing unordered scans.
 * - Foreign-key cascade/set-null indexes lead with the FK column (not `org_id`) so `ON DELETE CASCADE` / `SET NULL`
 *   triggers use them directly without competing with `(org_id, created_at)` planner paths.
 * - Partitioned parent `messages` never receives `ALTER TABLE ... SET (...)` storage parameters (PG 18 rejects
 *   reloptions on partitioned parents).
 */
export const W19_PG18_DDL: readonly string[] = [
  // --- Section 1: BRIN time-range indexes on append-only logs (pages_per_range = 32, autosummarize = on, core PG) ---
  // Compact block-range summaries (~24 KB vs multi-MB B-trees) for retention sweeps and time-window scans.
  // `autosummarize = on` queues background summarization as soon as each 32-page range fills.
  `CREATE INDEX IF NOT EXISTS "audit_log_created_at_brin_idx" ON "audit_log" USING brin ("created_at") WITH (pages_per_range = 32, autosummarize = on)`,
  `CREATE INDEX IF NOT EXISTS "operator_events_created_at_brin_idx" ON "operator_events" USING brin ("created_at") WITH (pages_per_range = 32, autosummarize = on)`,
  `CREATE INDEX IF NOT EXISTS "agent_actions_created_at_brin_idx" ON "agent_actions" USING brin ("created_at") WITH (pages_per_range = 32, autosummarize = on)`,
  `CREATE INDEX IF NOT EXISTS "whatsapp_messages_at_brin_idx" ON "whatsapp_messages" USING brin ("at") WITH (pages_per_range = 32, autosummarize = on)`,
  `CREATE INDEX IF NOT EXISTS "vault_uses_created_at_brin_idx" ON "vault_uses" USING brin ("created_at") WITH (pages_per_range = 32, autosummarize = on)`,
  `CREATE INDEX IF NOT EXISTS "agent_work_events_created_at_brin_idx" ON "agent_work_events" USING brin ("created_at") WITH (pages_per_range = 32, autosummarize = on)`,

  // --- Section 2: Hot JSONB, array, partitioned-message, expression, pattern, and untouched-table indexes ---
  // Approval decider checks (`approvers->'userIds' @> to_jsonb(actorId)`): PG proves `@>` implies `IS NOT NULL`.
  `CREATE INDEX IF NOT EXISTS "approvals_approvers_user_ids_gin_idx" ON "approvals" USING gin (("approvers"->'userIds') jsonb_path_ops) WITH (fastupdate = off) WHERE ("approvers"->'userIds') IS NOT NULL`,
  // Stale approval notification reconciliation (`notifications.source->>'approvalId' = approvals.id::text`).
  `CREATE INDEX IF NOT EXISTS "notifications_waiting_approval_id_idx" ON "notifications" ("org_id", ("source"->>'approvalId')) WHERE "kind" = 'approval' AND "waiting" = true AND "done_at" IS NULL AND ("source"->>'approvalId') IS NOT NULL`,
  // Run-failure notification coalescing and resolution (`latest->'failures' @> '[{"key":...}]'::jsonb`).
  `CREATE INDEX IF NOT EXISTS "notifications_run_failed_failures_gin_idx" ON "notifications" USING gin (("latest"->'failures') jsonb_path_ops) WITH (fastupdate = off) WHERE "kind" = 'run_failed' AND "done_at" IS NULL AND ("latest"->'failures') IS NOT NULL`,
  // Partitioned `messages` partial GIN indexes for non-empty mention arrays (skips empty-array writes on 95%+ of rows).
  `CREATE INDEX IF NOT EXISTS "messages_mentioned_user_ids_gin_idx" ON "messages" USING gin ("mentioned_user_ids") WITH (fastupdate = off) WHERE cardinality("mentioned_user_ids") > 0 AND "deleted_at" IS NULL`,
  `CREATE INDEX IF NOT EXISTS "messages_mentioned_agent_ids_gin_idx" ON "messages" USING gin ("mentioned_agent_ids") WITH (fastupdate = off) WHERE cardinality("mentioned_agent_ids") > 0 AND "deleted_at" IS NULL`,
  // Partitioned `messages` meta lookup: proposal card result delivery dedup (`context/proposals.ts`).
  `CREATE INDEX IF NOT EXISTS "messages_org_channel_proposal_card_idx" ON "messages" ("org_id", "channel_id", "author_agent_id", ("meta"->'notice'->'refs'->>'proposalCardId')) WHERE ("meta"->'notice'->'refs'->>'proposalCardId') IS NOT NULL`,
  // Partitioned `messages` meta lookup: consultation questions posted in an agent DM (`consultations.ts`).
  `CREATE INDEX IF NOT EXISTS "messages_org_channel_consultation_created_idx" ON "messages" ("org_id", "channel_id", "created_at") WHERE ("meta"->'consultation') IS NOT NULL`,
  // Partitioned `messages` meta lookup: cross-conversation origin checks (`agentDm` / `postedFrom`, `BitmapOr`).
  `CREATE INDEX IF NOT EXISTS "messages_org_channel_agent_dm_from_idx" ON "messages" ("org_id", "channel_id", "author_agent_id", ("meta"->'agentDm'->>'fromMessageId')) WHERE "deleted_at" IS NULL AND ("meta"->'agentDm'->>'fromMessageId') IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS "messages_org_channel_posted_from_idx" ON "messages" ("org_id", "channel_id", "author_agent_id", ("meta"->'postedFrom'->>'fromMessageId')) WHERE "deleted_at" IS NULL AND ("meta"->'postedFrom'->>'fromMessageId') IS NOT NULL`,
  // Pending skill-change proposal dedup (`context/learned-skills.ts`).
  `CREATE INDEX IF NOT EXISTS "context_proposals_pending_skill_idx" ON "context_proposals" ("org_id", ("access"->0->>'id')) WHERE "target" = 'skill' AND "status" = 'pending'`,
  // Pending memory-correction lookup (`context/memory-corrections.ts`).
  `CREATE INDEX IF NOT EXISTS "context_proposals_pending_memory_idx" ON "context_proposals" ("org_id", "requested_by_user_id", "base_hash") WHERE "target" = 'memory' AND "status" = 'pending'`,
  // Handle collision checks against renamed agents (`previous_handles @> ARRAY[$handle]`). Unconditional so PG 18
  // plans Bitmap Index Scan directly on `@>` without requiring `cardinality(previous_handles) > 0` in callers.
  `CREATE INDEX IF NOT EXISTS "agents_previous_handles_gin_idx" ON "agents" USING gin ("previous_handles") WITH (fastupdate = off)`,
  // Audit log filter by approval card origin (`details->>'via'`, `agent-audit.ts`).
  `CREATE INDEX IF NOT EXISTS "audit_log_org_details_via_id_idx" ON "audit_log" ("org_id", ("details"->>'via'), "id") WHERE ("details"->>'via') IS NOT NULL`,
  // Idempotent audit annotation lookups by `(org_id, details->>'key', id)` (`audit-chain.ts`, `twin-loop.ts`).
  `CREATE INDEX IF NOT EXISTS "audit_log_annotated_org_key_id_idx" ON "audit_log" ("org_id", ("details"->>'key'), "id") WHERE "action" = 'audit.annotated' AND ("details"->>'key') IS NOT NULL`,
  // Issue status-transition history lookups (`agenda.ts`, `catch-up-triage.ts`).
  `CREATE INDEX IF NOT EXISTS "issue_activity_status_changed_idx" ON "issue_activity" ("issue_id", "created_at") WHERE "event" = 'status_changed'`,
  // Channel-root work status lookup ordered by `finished_at` (`work-status.ts`).
  `CREATE INDEX IF NOT EXISTS "agent_works_org_agent_channel_root_finished_idx" ON "agent_works" ("org_id", "agent_id", "channel_id", "finished_at") WHERE "home_thread_id" IS NULL`,
  // Unused DCR OAuth client sweep (`apps/grants.ts`).
  `CREATE INDEX IF NOT EXISTS "oauth_app_clients_dcr_unused_idx" ON "oauth_app_clients" ((coalesce("last_used_at", "created_at"))) WHERE "kind" = 'dcr'`,
  // Agent-learned skill archival decay sweep (`context/learned-skills.ts`).
  `CREATE INDEX IF NOT EXISTS "skills_agent_decay_idx" ON "skills" ("org_id", (coalesce("last_used_at", "created_at")), "updated_at") WHERE "origin" = 'agent' AND "locked" = false AND "deleted_at" IS NULL AND "created_by_user_id" IS NULL AND "house_skill" IS NULL AND "default_for_new_agents" = false`,
  // Prefix-pattern lookups on `agent_scopes.scope` (`LIKE 'mail:%'` on non-C locales).
  `CREATE INDEX IF NOT EXISTS "agent_scopes_org_scope_pattern_idx" ON "agent_scopes" ("org_id", "scope" text_pattern_ops)`,
  // Active custom MCP server prefix lookups (`connector LIKE 'custom:%' AND revoked_at IS NULL`).
  `CREATE INDEX IF NOT EXISTS "connector_connections_active_custom_idx" ON "connector_connections" ("org_id", "connector" text_pattern_ops) WHERE "revoked_at" IS NULL`,
  // Case-insensitive channel category uniqueness check (`lower("name")`, `channel-categories.ts`).
  `CREATE INDEX IF NOT EXISTS "channel_categories_org_lower_name_idx" ON "channel_categories" ("org_id", lower("name"))`,
  // Content-addressed asset deduplication within a live file (`live/assets.ts`).
  `CREATE INDEX IF NOT EXISTS "live_assets_artifact_sha256_size_idx" ON "live_assets" ("artifact_id", "sha256", "size")`,
  // Imported item reverse target lookup (`imports.ts`, `agents.ts`).
  `CREATE INDEX IF NOT EXISTS "import_items_org_kind_target_idx" ON "import_items" ("org_id", "kind", "target_id", "created_by_user_id")`,
  // Unadopted imported sources summary (`imports.ts`).
  `CREATE INDEX IF NOT EXISTS "import_items_org_unadopted_idx" ON "import_items" ("org_id", "source_app", "source_ref", "kind", "created_at") WHERE "adopted" = false`,
  // Imported package prefix match (`source_ref LIKE 'ref:%'`, `imports.ts`).
  `CREATE INDEX IF NOT EXISTS "import_items_source_ref_pattern_idx" ON "import_items" ("org_id", "created_by_user_id", "source_app", "source_ref" text_pattern_ops)`,
  // Unlinked held action checks attached to an agent reply (`team-actions.ts`).
  `CREATE INDEX IF NOT EXISTS "team_action_checks_held_run_idx" ON "team_action_checks" ("org_id", "run_id") WHERE "message_id" IS NULL AND "outcome" = 'held'`,
  // Agent portrait/mood picture history ordered by `created_at` (`agent-pictures.ts`).
  `CREATE INDEX IF NOT EXISTS "agent_pictures_agent_org_kind_created_idx" ON "agent_pictures" ("agent_id", "org_id", "kind", "created_at")`,
  // Unused approved purchase lookup per run (`purchases.ts`).
  `CREATE INDEX IF NOT EXISTS "instinct_purchases_org_run_unused_idx" ON "instinct_purchases" ("org_id", "run_id", "created_at") WHERE "used_at" IS NULL`,

  // --- Section 3: 32 unindexed ON DELETE CASCADE / SET NULL foreign-key indexes ---
  // Each leads with the FK column so parent DELETE triggers never fall back to sequential scans.
  `CREATE INDEX IF NOT EXISTS "live_activities_org_id_fk_idx" ON "live_activities" ("org_id")`,
  `CREATE INDEX IF NOT EXISTS "kanban_lists_org_id_fk_idx" ON "kanban_lists" ("org_id")`,
  `CREATE INDEX IF NOT EXISTS "db_agent_policies_connection_id_fk_idx" ON "db_agent_policies" ("connection_id")`,
  `CREATE INDEX IF NOT EXISTS "connection_requests_agent_id_fk_idx" ON "connection_requests" ("agent_id")`,
  `CREATE INDEX IF NOT EXISTS "signature_requests_agent_id_fk_idx" ON "signature_requests" ("agent_id")`,
  `CREATE INDEX IF NOT EXISTS "user_blocks_blocker_user_id_fk_idx" ON "user_blocks" ("blocker_user_id")`,
  `CREATE INDEX IF NOT EXISTS "user_blocks_blocked_user_id_fk_idx" ON "user_blocks" ("blocked_user_id")`,
  `CREATE INDEX IF NOT EXISTS "content_reports_reporter_user_id_fk_idx" ON "content_reports" ("reporter_user_id")`,
  `CREATE INDEX IF NOT EXISTS "composio_relay_usage_days_installation_id_fk_idx" ON "composio_relay_usage_days" ("installation_id")`,
  `CREATE INDEX IF NOT EXISTS "ai_incident_audit_links_org_id_fk_idx" ON "ai_incident_audit_links" ("org_id")`,
  `CREATE INDEX IF NOT EXISTS "integration_app_channels_org_id_fk_idx" ON "integration_app_channels" ("org_id")`,
  `CREATE INDEX IF NOT EXISTS "scroll_test_answers_org_id_fk_idx" ON "scroll_test_answers" ("org_id")`,
  `CREATE INDEX IF NOT EXISTS "machine_calibrations_org_id_fk_idx" ON "machine_calibrations" ("org_id")`,
  `CREATE INDEX IF NOT EXISTS "vault_uses_run_id_fk_idx" ON "vault_uses" ("run_id") WHERE "run_id" IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS "vault_uses_routine_id_fk_idx" ON "vault_uses" ("routine_id") WHERE "routine_id" IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS "video_review_notes_org_id_fk_idx" ON "video_review_notes" ("org_id")`,
  `CREATE INDEX IF NOT EXISTS "home_widget_updates_org_id_fk_idx" ON "home_widget_updates" ("org_id")`,
  `CREATE INDEX IF NOT EXISTS "dashboard_widget_updates_org_id_fk_idx" ON "dashboard_widget_updates" ("org_id")`,
  `CREATE INDEX IF NOT EXISTS "run_tool_tokens_machine_id_fk_idx" ON "run_tool_tokens" ("machine_id")`,
  `CREATE INDEX IF NOT EXISTS "crm_contacts_company_id_fk_idx" ON "crm_contacts" ("company_id") WHERE "company_id" IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS "app_grants_user_id_fk_idx" ON "app_grants" ("user_id")`,
  `CREATE INDEX IF NOT EXISTS "app_grants_org_id_fk_idx" ON "app_grants" ("org_id")`,
  `CREATE INDEX IF NOT EXISTS "app_tokens_org_id_fk_idx" ON "app_tokens" ("org_id")`,
  `CREATE INDEX IF NOT EXISTS "home_widgets_owner_user_id_fk_idx" ON "home_widgets" ("owner_user_id")`,
  `CREATE INDEX IF NOT EXISTS "mcp_sessions_org_id_fk_idx" ON "mcp_sessions" ("org_id")`,
  `CREATE INDEX IF NOT EXISTS "mcp_sessions_user_id_fk_idx" ON "mcp_sessions" ("user_id")`,
  `CREATE INDEX IF NOT EXISTS "mail_agent_policies_account_id_fk_idx" ON "mail_agent_policies" ("account_id")`,
  `CREATE INDEX IF NOT EXISTS "whatsapp_group_configs_account_id_fk_idx" ON "whatsapp_group_configs" ("account_id")`,
  `CREATE INDEX IF NOT EXISTS "github_items_channel_id_fk_idx" ON "github_items" ("channel_id")`,
  `CREATE INDEX IF NOT EXISTS "memory_cleanup_proposals_agent_id_fk_idx" ON "memory_cleanup_proposals" ("agent_id")`,
  `CREATE INDEX IF NOT EXISTS "team_incidents_target_agent_id_fk_idx" ON "team_incidents" ("target_agent_id")`,
  `CREATE INDEX IF NOT EXISTS "team_incidents_channel_id_fk_idx" ON "team_incidents" ("channel_id")`,

  // --- Section 4: Wave-2 HOT fillfactor + autovacuum (+ TOAST autovacuum) on 12 high-UPDATE tables ---
  // Every table below is an ordinary relation (`relkind = 'r'`) with a TOAST table (`reltoastrelid <> 0`).
  // Tier A (fillfactor = 70): frequent usage/cursor/heartbeat/turn updates.
  `ALTER TABLE "machine_accounts" SET (fillfactor = 70, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 20, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 20, toast.autovacuum_vacuum_scale_factor = 0.05, toast.autovacuum_vacuum_threshold = 20)`,
  `ALTER TABLE "mail_watches" SET (fillfactor = 70, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 20, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 20)`,
  `ALTER TABLE "mcp_event_subscriptions" SET (fillfactor = 70, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 20, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 20)`,
  `ALTER TABLE "memory_review_state" SET (fillfactor = 70, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 20, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 20, toast.autovacuum_vacuum_scale_factor = 0.05, toast.autovacuum_vacuum_threshold = 20)`,
  `ALTER TABLE "home_widget_routines" SET (fillfactor = 70, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 20, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 20)`,
  // Tier B (fillfactor = 75): lifecycle & progress state transitions with JSONB/text payload updates.
  `ALTER TABLE "routines" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 20, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 20, toast.autovacuum_vacuum_scale_factor = 0.05, toast.autovacuum_vacuum_threshold = 20)`,
  `ALTER TABLE "routine_runs" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 50, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50, toast.autovacuum_vacuum_scale_factor = 0.05, toast.autovacuum_vacuum_threshold = 50)`,
  `ALTER TABLE "meeting_sessions" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 20, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 20, toast.autovacuum_vacuum_scale_factor = 0.02, toast.autovacuum_vacuum_threshold = 20)`,
  `ALTER TABLE "machine_tasks" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 50, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50, toast.autovacuum_vacuum_scale_factor = 0.02, toast.autovacuum_vacuum_threshold = 50)`,
  `ALTER TABLE "agent_works" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 50, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50, toast.autovacuum_vacuum_scale_factor = 0.05, toast.autovacuum_vacuum_threshold = 50)`,
  `ALTER TABLE "agent_cli_sessions" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 20, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 20, toast.autovacuum_vacuum_scale_factor = 0.05, toast.autovacuum_vacuum_threshold = 20)`,
  `ALTER TABLE "approvals" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 50, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50, toast.autovacuum_vacuum_scale_factor = 0.05, toast.autovacuum_vacuum_threshold = 50)`,

  // --- Section 5: Insert-triggered autovacuum on 4 giant append-only tables ---
  // Keeps visibility maps (for heap-fetch-free Index-Only Scans) and planner statistics fresh 4x sooner than PG's 0.20 default.
  `ALTER TABLE "agent_run_steps" SET (autovacuum_vacuum_insert_scale_factor = 0.05, autovacuum_vacuum_insert_threshold = 1000, autovacuum_analyze_scale_factor = 0.05)`,
  `ALTER TABLE "audit_log" SET (autovacuum_vacuum_insert_scale_factor = 0.05, autovacuum_vacuum_insert_threshold = 1000, autovacuum_analyze_scale_factor = 0.05)`,
  `ALTER TABLE "usage_records" SET (autovacuum_vacuum_insert_scale_factor = 0.05, autovacuum_vacuum_insert_threshold = 1000, autovacuum_analyze_scale_factor = 0.05)`,
  `ALTER TABLE "whatsapp_messages" SET (autovacuum_vacuum_insert_scale_factor = 0.05, autovacuum_vacuum_insert_threshold = 1000, autovacuum_analyze_scale_factor = 0.05)`,
];
