/**
 * PostgreSQL 18.3 covering `INCLUDE` indexes, partial `jsonb_path_ops` / array GIN and `text_pattern_ops` indexes,
 * foreign-key cascade indexes, extended multivariate `CREATE STATISTICS` objects, and per-table HOT/autovacuum tuning.
 *
 * Applied idempotently at boot via `EXTRA_COLUMNS` (`packages/db/src/client.ts`, docs/adr/doug-0203-boot-schema-guard.md).
 * Conventions:
 * - Never use `CONCURRENTLY` here: each statement runs inside its own short lock-timeout transaction.
 * - Never use `COMPRESSION lz4`, `pg_trgm`, or `btree_gin`: embedded PGlite 0.5.8 (PG 18.3) only ships `pglz` and
 *   `plpgsql`/`pgvector`.
 * - All GIN indexes set `WITH (fastupdate = off)` to avoid pending-list latency spikes on write bursts.
 * - `CREATE STATISTICS` targets only ordinary (`relkind = 'r'`) multi-tenant tables (not partitioned parent `messages`).
 * - `toast.autovacuum_*` is set only on tables with a TOAST relation (`reltoastrelid <> 0`); fixed-width tables
 *   (`agent_budget_periods`, `budget_reservations`) omit `toast.*`.
 */
export const W20_PG18_DDL: readonly string[] = [
  // --- Section 1: 26 Covering `INCLUDE` Indexes (Index-Only Scans with Heap Fetches: 0) ---
  // Usage caps and monthly/daily spend rollups (`orgUsageCapTotals`, `agentBudgetsThisMonth`, `usageSummary`).
  `CREATE INDEX IF NOT EXISTS "usage_records_org_created_cover_idx" ON "usage_records" ("org_id", "created_at") INCLUDE ("agent_id", "cost_nano_usd", "input_tokens", "output_tokens", "kind") WHERE "provider" <> 'web'`,
  // Inbox badge counts (`countsOf`, `notificationCounts`, `notificationCountsByOrg`) skipping wide JSONB heap rows.
  `CREATE INDEX IF NOT EXISTS "notifications_open_counts_cover_idx" ON "notifications" ("org_id", "user_id") INCLUDE ("kind", "waiting", "read_at", "snoozed_until") WHERE "done_at" IS NULL AND "kind" NOT IN ('connector_tool_changed', 'whatsapp_message')`,
  // Boot embedding backfill check (`queueEmbeddingBackfill`) skipping wide `body` and `vector(1536)` heap pages.
  `CREATE INDEX IF NOT EXISTS "search_documents_org_kind_embed_cover_idx" ON "search_documents" ("org_id", "kind") INCLUDE ("embedding_model")`,
  // Wiki folder equality and `starts_with` subtree lookups across both `C` and UTF-8 collations, skipping markdown `body`.
  `CREATE INDEX IF NOT EXISTS "wiki_pages_org_folder_pattern_idx" ON "wiki_pages" ("org_id", "folder" text_pattern_ops) INCLUDE ("id", "slug", "title") WHERE "deleted_at" IS NULL`,
  // Active agent summaries per org skipping wide 91-column `agents` heap pages (`usage.ts`, `channels.ts`, `search.ts`).
  `CREATE INDEX IF NOT EXISTS "agents_org_active_cover_idx" ON "agents" ("org_id", "id") INCLUDE ("name", "handle", "monthly_budget_nano_usd", "owner_user_id") WHERE "archived_at" IS NULL`,
  // Point/join lookups of agent summary fields by primary key without touching wide TOASTed columns.
  `CREATE INDEX IF NOT EXISTS "agents_id_summary_cover_idx" ON "agents" ("id") INCLUDE ("org_id", "name", "handle", "archived_at", "owner_user_id", "monthly_budget_nano_usd")`,
  // Active runs per org/channel skipping large `transcript` JSONB heap rows (`dispatch.ts`, `run-scope.ts`, live status).
  `CREATE INDEX IF NOT EXISTS "agent_runs_active_org_channel_cover_idx" ON "agent_runs" ("org_id", "channel_id", "status") INCLUDE ("id", "agent_id", "thread_root_id", "issue_id", "work_id", "working_since", "started_at") WHERE "status" IN ('queued', 'running', 'waiting_input')`,
  // Sidebar unread cursor lookups (`listChannels`, `listDms`).
  `CREATE INDEX IF NOT EXISTS "channel_reads_channel_user_cover_idx" ON "channel_reads" ("channel_id", "user_id") INCLUDE ("org_id", "last_read_at", "muted")`,
  // User channel membership checks (`listChannels`, `listDms`, `search.ts`).
  `CREATE INDEX IF NOT EXISTS "channel_members_org_user_channel_cover_idx" ON "channel_members" ("org_id", "user_id", "channel_id") INCLUDE ("id", "created_at") WHERE "user_id" IS NOT NULL`,
  // Thread read watermark lookups (`threadReadAtSql` in `follows.ts`).
  `CREATE INDEX IF NOT EXISTS "thread_reads_root_user_cover_idx" ON "thread_reads" ("root_message_id", "user_id") INCLUDE ("last_read_at")`,
  // Thread follow lookups (`followsThreadSql` in `follows.ts`).
  `CREATE INDEX IF NOT EXISTS "thread_follows_org_root_user_cover_idx" ON "thread_follows" ("org_id", "root_message_id", "user_id") INCLUDE ("following")`,
  // Auth/RBAC membership checks (`getMembership`, `maySql`) skipping wide JSONB preference columns.
  `CREATE INDEX IF NOT EXISTS "organization_members_org_user_cover_idx" ON "organization_members" ("org_id", "user_id") INCLUDE ("role", "availability", "handle", "timezone")`,
  // RBAC role permission lookups (`memberKeysSql`, `memberRankSql`).
  `CREATE INDEX IF NOT EXISTS "org_roles_org_id_cover_idx" ON "org_roles" ("org_id", "id") INCLUDE ("kind", "position", "permissions")`,
  // Session/profile lookups by user ID skipping wide profile columns (`auth.ts`, `live.ts`).
  `CREATE INDEX IF NOT EXISTS "users_id_profile_cover_idx" ON "users" ("id") INCLUDE ("name", "email", "email_verified", "blocked_at", "deletion_due_at", "locale")`,
  // Channel metadata lookups (`run-scope.ts`, `follows.ts`, `dms.ts`) skipping wide description/config columns.
  `CREATE INDEX IF NOT EXISTS "channels_id_meta_cover_idx" ON "channels" ("id") INCLUDE ("org_id", "kind", "visibility", "archived_at", "reply_in_threads", "name")`,
  // Due active routines scheduler poll skipping wide `prompt`/`instructions` heap pages.
  `CREATE INDEX IF NOT EXISTS "routines_active_due_cover_idx" ON "routines" ("next_run_at") INCLUDE ("id", "org_id", "agent_id", "trigger_type") WHERE "active" = true AND "deleted_at" IS NULL AND "next_run_at" IS NOT NULL`,
  // Unread task conversation sweep (`unreadTaskConversations` in `threads.ts`).
  `CREATE INDEX IF NOT EXISTS "issues_org_conv_root_cover_idx" ON "issues" ("org_id", "id") INCLUDE ("conversation_channel_id", "conversation_root_id") WHERE "conversation_channel_id" IS NOT NULL AND "conversation_root_id" IS NOT NULL`,
  // Unread file conversation sweep (`unreadFileConversations` in `threads.ts`).
  `CREATE INDEX IF NOT EXISTS "artifacts_org_conv_root_cover_idx" ON "artifacts" ("org_id", "id") INCLUDE ("conversation_channel_id", "conversation_root_id") WHERE "conversation_channel_id" IS NOT NULL AND "conversation_root_id" IS NOT NULL AND "deleted_at" IS NULL`,
  // Expired budget reservation hold sum (`agentBudgetState` in `usage.ts`).
  `CREATE INDEX IF NOT EXISTS "budget_reservations_agent_period_expires_cover_idx" ON "budget_reservations" ("agent_id", "period_start", "expires_at") INCLUDE ("org_id", "amount_nano_usd")`,
  // Enabled skills per agent (`skills.ts`, `agent-twins.ts`, `carry.ts`, `operator-lookups.ts`).
  `CREATE INDEX IF NOT EXISTS "agent_skills_enabled_agent_cover_idx" ON "agent_skills" ("agent_id", "skill_id") INCLUDE ("org_id", "installed_revision") WHERE "enabled" = true`,
  // Conversation session boundary checks (`inCurrentSession`, `sessionIdAt` in `run-scope.ts`).
  `CREATE INDEX IF NOT EXISTS "conversation_sessions_org_channel_started_cover_idx" ON "conversation_sessions" ("org_id", "channel_id", "started_at", "id") INCLUDE ("held_run_ids")`,
  // Completed session summary metadata lookup skipping wide `summary`/`spans` heap rows.
  `CREATE INDEX IF NOT EXISTS "session_summaries_done_org_channel_until_cover_idx" ON "session_summaries" ("org_id", "channel_id", "until_at") INCLUDE ("id", "session_id", "from_at") WHERE "status" = 'done'`,
  // Live document metadata lookup skipping large CRDT `state`/`preview` TOAST rows (`live/store.ts`).
  `CREATE INDEX IF NOT EXISTS "live_docs_artifact_meta_cover_idx" ON "live_docs" ("artifact_id") INCLUDE ("org_id", "kind", "state_bytes", "head_seq", "compacted_seq", "edited_at")`,
  // Access review items ordered by `(agent_id, scope)` eliminating in-memory quicksort (`ai-governance/access-reviews.ts`).
  `CREATE INDEX IF NOT EXISTS "access_review_items_review_agent_scope_idx" ON "access_review_items" ("review_id", "agent_id", "scope") INCLUDE ("id", "decision")`,
  // Active DB connections list ordered by `(created_at, id)` (`databases/connections.ts`).
  `CREATE INDEX IF NOT EXISTS "db_connections_org_active_created_cover_idx" ON "db_connections" ("org_id", "created_at", "id") INCLUDE ("label", "provider", "status") WHERE "revoked_at" IS NULL`,
  // User push device lookups ordered by `last_seen_at` (`push.ts`).
  `CREATE INDEX IF NOT EXISTS "push_devices_user_last_seen_cover_idx" ON "push_devices" ("user_id", "last_seen_at") INCLUDE ("id", "token", "platform")`,

  // --- Section 2: 7 Partial `jsonb_path_ops` GIN, Array `&&` GIN, and `text_pattern_ops` Indexes ---
  // Partitioned `messages.meta` JSONB containment lookups (`proposals.ts`, `team-week.ts`, `live-steer.ts`, `autonomy-report.ts`).
  `CREATE INDEX IF NOT EXISTS "messages_meta_proposal_ids_gin_idx" ON "messages" USING gin (("meta"->'actionCard'->'proposalIds') jsonb_path_ops) WITH (fastupdate = off) WHERE ("meta"->'actionCard'->'proposalIds') IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS "messages_meta_memory_updates_gin_idx" ON "messages" USING gin (("meta"->'memoryUpdates') jsonb_path_ops) WITH (fastupdate = off) WHERE ("meta"->'memoryUpdates') IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS "messages_meta_stop_of_run_ids_gin_idx" ON "messages" USING gin (("meta"->'stopOfRunIds') jsonb_path_ops) WITH (fastupdate = off) WHERE ("meta"->'stopOfRunIds') IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS "messages_meta_action_card_held_gin_idx" ON "messages" USING gin (("meta"->'actionCard'->'held') jsonb_path_ops) WITH (fastupdate = off) WHERE ("meta"->'actionCard'->'held') IS NOT NULL`,
  // Waiting runs pending browser handoff `waitId` containment sweep (`browser/handoff.ts`).
  `CREATE INDEX IF NOT EXISTS "agent_runs_waiting_pending_calls_gin_idx" ON "agent_runs" USING gin (("transcript"->'pending'->'calls') jsonb_path_ops) WITH (fastupdate = off) WHERE "status" IN ('waiting_input', 'waiting_approval') AND ("transcript"->'pending'->'calls') IS NOT NULL`,
  // DM tab prefix lookup (`dm_key = $base OR starts_with(dm_key, $base || '|tab:')` in `dms.ts`) across all collations.
  `CREATE INDEX IF NOT EXISTS "channels_org_dm_key_pattern_idx" ON "channels" ("org_id", "dm_key" text_pattern_ops) WHERE "kind" = 'dm' AND "archived_at" IS NULL AND "dm_key" IS NOT NULL`,
  // Private channel role overlap lookup (`audience_role_ids && array[...]::uuid[]` in `channels.ts`).
  `CREATE INDEX IF NOT EXISTS "channels_private_audience_roles_gin_idx" ON "channels" USING gin ("audience_role_ids") WITH (fastupdate = off) WHERE "visibility" = 'private' AND cardinality("audience_role_ids") > 0 AND "archived_at" IS NULL`,

  // --- Section 3: 12 Unindexed Foreign-Key Cascade / Set-Null Indexes ---
  // Lead with the FK column so parent DELETEs avoid sequential scans across the child table.
  `CREATE INDEX IF NOT EXISTS "proactive_initiatives_channel_id_fk_idx" ON "proactive_initiatives" ("channel_id")`,
  `CREATE INDEX IF NOT EXISTS "proactive_initiatives_routine_id_fk_idx" ON "proactive_initiatives" ("routine_id") WHERE "routine_id" IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS "whatsapp_chats_crm_contact_id_fk_idx" ON "whatsapp_chats" ("crm_contact_id") WHERE "crm_contact_id" IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS "kanban_cards_contact_id_fk_idx" ON "kanban_cards" ("contact_id") WHERE "contact_id" IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS "machine_holds_machine_id_fk_idx" ON "machine_holds" ("machine_id")`,
  `CREATE INDEX IF NOT EXISTS "approval_grants_connection_id_fk_idx" ON "approval_grants" ("connection_id")`,
  `CREATE INDEX IF NOT EXISTS "whatsapp_quick_replies_account_id_fk_idx" ON "whatsapp_quick_replies" ("account_id")`,
  `CREATE INDEX IF NOT EXISTS "scroll_tests_artifact_id_fk_idx" ON "scroll_tests" ("artifact_id")`,
  `CREATE INDEX IF NOT EXISTS "local_apps_artifact_id_fk_idx" ON "local_apps" ("artifact_id") WHERE "artifact_id" IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS "local_apps_agent_id_fk_idx" ON "local_apps" ("agent_id") WHERE "agent_id" IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS "local_app_bindings_agent_id_fk_idx" ON "local_app_bindings" ("agent_id") WHERE "agent_id" IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS "account_machine_links_source_machine_id_fk_idx" ON "account_machine_links" ("source_machine_id")`,

  // --- Section 4: 10 Extended Multivariate Statistics on Ordinary Multi-Tenant Tables ---
  // Captures functional dependencies and joint MCVs between `org_id` and tenant-scoped IDs with zero write overhead.
  `CREATE STATISTICS IF NOT EXISTS "usage_records_org_agent_stats" (dependencies, ndistinct, mcv) ON "org_id", "agent_id" FROM "usage_records"`,
  `CREATE STATISTICS IF NOT EXISTS "agent_runs_org_channel_stats" (dependencies, ndistinct, mcv) ON "org_id", "channel_id" FROM "agent_runs"`,
  `CREATE STATISTICS IF NOT EXISTS "agent_runs_org_agent_status_stats" (dependencies, ndistinct, mcv) ON "org_id", "agent_id", "status" FROM "agent_runs"`,
  `CREATE STATISTICS IF NOT EXISTS "agent_run_steps_org_run_kind_stats" (dependencies, ndistinct, mcv) ON "org_id", "run_id", "kind" FROM "agent_run_steps"`,
  `CREATE STATISTICS IF NOT EXISTS "notifications_org_user_kind_stats" (dependencies, ndistinct, mcv) ON "org_id", "user_id", "kind" FROM "notifications"`,
  `CREATE STATISTICS IF NOT EXISTS "approvals_org_agent_status_stats" (dependencies, ndistinct, mcv) ON "org_id", "agent_id", "status" FROM "approvals"`,
  `CREATE STATISTICS IF NOT EXISTS "issues_org_channel_status_stats" (dependencies, ndistinct, mcv) ON "org_id", "channel_id", "status" FROM "issues"`,
  `CREATE STATISTICS IF NOT EXISTS "channel_members_org_channel_user_stats" (dependencies, ndistinct, mcv) ON "org_id", "channel_id", "user_id" FROM "channel_members"`,
  `CREATE STATISTICS IF NOT EXISTS "session_summaries_org_channel_stats" (dependencies, ndistinct, mcv) ON "org_id", "channel_id" FROM "session_summaries"`,
  `CREATE STATISTICS IF NOT EXISTS "whatsapp_messages_org_chat_stats" (dependencies, ndistinct, mcv) ON "org_id", "chat_id" FROM "whatsapp_messages"`,

  // --- Section 5: 14 HOT fillfactor + autovacuum (+ TOAST autovacuum) Statements on High-UPDATE Tables ---
  // Fixed-width tables without TOAST (`reltoastrelid = 0`): omit `toast.*` storage options.
  // Updated on every model call (`spent_nano_usd`, `reserved_nano_usd`, `updated_at` are unindexed => HOT updates).
  `ALTER TABLE "agent_budget_periods" SET (fillfactor = 70, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 20, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 20)`,
  // Short-lived per-model-call budget hold INSERT/DELETE churn (no TOAST relation).
  `ALTER TABLE "budget_reservations" SET (fillfactor = 80, autovacuum_vacuum_scale_factor = 0.01, autovacuum_vacuum_threshold = 50, autovacuum_analyze_scale_factor = 0.01, autovacuum_analyze_threshold = 50)`,
  // TOASTed high-UPDATE tables (`relkind = 'r'`, verified `reltoastrelid <> 0`).
  `ALTER TABLE "organization_members" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 50, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50, toast.autovacuum_vacuum_scale_factor = 0.05, toast.autovacuum_vacuum_threshold = 50)`,
  `ALTER TABLE "threads" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 50, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50, toast.autovacuum_vacuum_scale_factor = 0.05, toast.autovacuum_vacuum_threshold = 50)`,
  `ALTER TABLE "push_devices" SET (fillfactor = 70, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 20, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 20, toast.autovacuum_vacuum_scale_factor = 0.05, toast.autovacuum_vacuum_threshold = 20)`,
  `ALTER TABLE "conversation_sessions" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 50, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50, toast.autovacuum_vacuum_scale_factor = 0.05, toast.autovacuum_vacuum_threshold = 50)`,
  `ALTER TABLE "agents" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 20, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 20, toast.autovacuum_vacuum_scale_factor = 0.05, toast.autovacuum_vacuum_threshold = 20)`,
  `ALTER TABLE "context_items" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 50, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50, toast.autovacuum_vacuum_scale_factor = 0.05, toast.autovacuum_vacuum_threshold = 50)`,
  `ALTER TABLE "issues" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 50, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50, toast.autovacuum_vacuum_scale_factor = 0.05, toast.autovacuum_vacuum_threshold = 50)`,
  `ALTER TABLE "kanban_cards" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 50, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50, toast.autovacuum_vacuum_scale_factor = 0.05, toast.autovacuum_vacuum_threshold = 50)`,
  `ALTER TABLE "video_reviews" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 20, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 20, toast.autovacuum_vacuum_scale_factor = 0.05, toast.autovacuum_vacuum_threshold = 20)`,
  `ALTER TABLE "missions" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 20, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 20, toast.autovacuum_vacuum_scale_factor = 0.05, toast.autovacuum_vacuum_threshold = 20)`,
  `ALTER TABLE "connector_connections" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 20, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 20, toast.autovacuum_vacuum_scale_factor = 0.05, toast.autovacuum_vacuum_threshold = 20)`,
  `ALTER TABLE "mail_accounts" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 20, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 20, toast.autovacuum_vacuum_scale_factor = 0.05, toast.autovacuum_vacuum_threshold = 20)`,

  // --- Section 6: 8 Insert-Triggered Autovacuum Statements on Append-Only Tables ---
  // Keeps visibility maps (for heap-fetch-free Index-Only Scans) and BRIN summaries fresh 4x sooner than PG's 0.20 default.
  `ALTER TABLE "agent_actions" SET (autovacuum_vacuum_insert_scale_factor = 0.05, autovacuum_vacuum_insert_threshold = 1000, autovacuum_analyze_scale_factor = 0.05)`,
  `ALTER TABLE "operator_events" SET (autovacuum_vacuum_insert_scale_factor = 0.05, autovacuum_vacuum_insert_threshold = 1000, autovacuum_analyze_scale_factor = 0.05)`,
  `ALTER TABLE "vault_uses" SET (autovacuum_vacuum_insert_scale_factor = 0.05, autovacuum_vacuum_insert_threshold = 1000, autovacuum_analyze_scale_factor = 0.05)`,
  `ALTER TABLE "agent_work_events" SET (autovacuum_vacuum_insert_scale_factor = 0.05, autovacuum_vacuum_insert_threshold = 1000, autovacuum_analyze_scale_factor = 0.05)`,
  `ALTER TABLE "routing_decisions" SET (autovacuum_vacuum_insert_scale_factor = 0.05, autovacuum_vacuum_insert_threshold = 1000, autovacuum_analyze_scale_factor = 0.05)`,
  `ALTER TABLE "search_documents" SET (autovacuum_vacuum_insert_scale_factor = 0.05, autovacuum_vacuum_insert_threshold = 1000, autovacuum_analyze_scale_factor = 0.05)`,
  `ALTER TABLE "meeting_segments" SET (autovacuum_vacuum_insert_scale_factor = 0.05, autovacuum_vacuum_insert_threshold = 1000, autovacuum_analyze_scale_factor = 0.05)`,
  `ALTER TABLE "team_actions" SET (autovacuum_vacuum_insert_scale_factor = 0.05, autovacuum_vacuum_insert_threshold = 1000, autovacuum_analyze_scale_factor = 0.05)`,
];
