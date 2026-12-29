/**
 * PostgreSQL 18.3 hot-path indexes, foreign-key cascade indexes, and per-table HOT/autovacuum/TOAST storage tuning.
 *
 * Applied idempotently at boot via `EXTRA_COLUMNS` (`packages/db/src/client.ts`, docs/adr/doug-0203-boot-schema-guard.md).
 * Conventions:
 * - Never use `CONCURRENTLY` here: each statement runs inside its own short lock-timeout transaction.
 * - Trailing timestamp/id columns stay ASC: PostgreSQL B-tree `Index Scan Backward` serves `ORDER BY ... DESC`
 *   at full speed without reversing unordered scans.
 * - Foreign-key cascade indexes lead with the FK column (not `org_id`) so `ON DELETE CASCADE`/`SET NULL` uses them
 *   directly without competing with `(org_id, created_at)` planner paths.
 * - Partitioned parent `messages` never receives `ALTER TABLE ... SET (...)` storage parameters (PG 18 rejects
 *   reloptions on partitioned parents).
 */
export const W18_PG18_DDL: readonly string[] = [
  // --- Tier 1: Hot-path lookup, prefix, and open-work partial indexes ---
  // Studio video generation idempotency lookup by `(org_id, options->>'studioKey')`.
  `CREATE INDEX IF NOT EXISTS "media_generations_org_studio_key_idx" ON "media_generations" ("org_id", ("options"->>'studioKey')) WHERE ("options"->>'studioKey') IS NOT NULL`,
  // Film scene-slot uniqueness & sibling lookup on active video reviews.
  `CREATE INDEX IF NOT EXISTS "video_reviews_org_channel_film_idx" ON "video_reviews" ("org_id", "channel_id", ("film"->>'title'), ("film"->>'part')) WHERE "film" IS NOT NULL AND "medium" = 'video' AND "status" <> 'archived'`,
  // Latest sent review notes per review (`Index Scan Backward` on `created_at`).
  `CREATE INDEX IF NOT EXISTS "video_review_notes_sent_recent_idx" ON "video_review_notes" ("review_id", "created_at") WHERE "sent_at" IS NOT NULL`,
  // Unsent draft review notes per review/version (review summary badges & editor delivery).
  `CREATE INDEX IF NOT EXISTS "video_review_notes_unsent_idx" ON "video_review_notes" ("review_id", "version") WHERE "sent_at" IS NULL`,
  // Ordered approval guard (`notRunAfter`) within a run's approval card (ADR 0182).
  `CREATE INDEX IF NOT EXISTS "approvals_org_message_run_idx" ON "approvals" ("org_id", "message_id", "run_id", "created_at", "id") WHERE "message_id" IS NOT NULL AND "run_id" IS NOT NULL AND "run_at" IS NULL`,
  // Open notification prefix lookups (`group_key LIKE 'prefix%'`) using `text_pattern_ops`.
  `CREATE INDEX IF NOT EXISTS "notifications_open_org_group_prefix_idx" ON "notifications" ("org_id", "group_key" text_pattern_ops) WHERE "done_at" IS NULL`,
  // Outbox invitation/email prefix lookups (`dedupe_key LIKE 'email:invite:%'`) using `text_pattern_ops`.
  `CREATE INDEX IF NOT EXISTS "outbox_email_dedupe_prefix_idx" ON "outbox" ("dedupe_key" text_pattern_ops, "created_at") WHERE "kind" = 'email.send' AND "dedupe_key" IS NOT NULL`,
  // Open kanban cards filtered by due date range and board (`promise-check`, agendas).
  `CREATE INDEX IF NOT EXISTS "kanban_cards_org_open_due_idx" ON "kanban_cards" ("org_id", "due", "board_id") WHERE "done" = false AND "archived_at" IS NULL`,
  // Open kanban cards filtered by JSONB containment (`members @> [...]`); `fastupdate = off` avoids GIN pending-list spikes.
  `CREATE INDEX IF NOT EXISTS "kanban_cards_open_members_gin_idx" ON "kanban_cards" USING gin ("members" jsonb_path_ops) WITH (fastupdate = off) WHERE "done" = false AND "archived_at" IS NULL`,

  // --- Tier 2: High-impact background sweeps, partitioned message notices, and dedup lookups ---
  // Runs parked on plan/budget/usage pause waiting for their `until` resume window.
  `CREATE INDEX IF NOT EXISTS "agent_runs_usage_wait_due_idx" ON "agent_runs" ("org_id", ("transcript"->'waitingForBrain'->>'until')) WHERE "status" = 'waiting_input' AND ("transcript"->'waitingForBrain'->>'code') IN ('plan_limit', 'budget', 'usage_pause') AND ("transcript"->'waitingForBrain'->>'waitId') IS NOT NULL`,
  // Runs parked on a provider/computer outage without an explicit machine wait.
  `CREATE INDEX IF NOT EXISTS "agent_runs_outage_parked_idx" ON "agent_runs" ("org_id", "agent_id") WHERE "status" = 'waiting_input' AND "waiting_machine_id" IS NULL AND jsonb_typeof("transcript"->'outage') = 'object' AND ("transcript"->>'waitingForBrain') IS NULL`,
  // Active run inbox membership lookups (`msg_id = ANY(pending_message_ids)`).
  `CREATE INDEX IF NOT EXISTS "agent_runs_pending_msg_ids_gin_idx" ON "agent_runs" USING gin ("pending_message_ids") WITH (fastupdate = off) WHERE cardinality("pending_message_ids") > 0`,
  // Portal-card to review resolution.
  `CREATE INDEX IF NOT EXISTS "video_reviews_org_portal_card_idx" ON "video_reviews" ("org_id", "portal_card") WHERE "portal_card" IS NOT NULL`,
  // Open in-review queue scan per workspace.
  `CREATE INDEX IF NOT EXISTS "video_reviews_in_review_idx" ON "video_reviews" ("org_id", "id") WHERE "status" = 'in_review'`,
  // Abandoned draft dashboard widget cleanup sweep.
  `CREATE INDEX IF NOT EXISTS "dashboard_widgets_draft_created_idx" ON "dashboard_widgets" ("created_at") WHERE "draft" = true`,
  // Partitioned `messages`: pending mission suggestion cards per thread.
  `CREATE INDEX IF NOT EXISTS "messages_org_thread_mission_suggestion_pending_idx" ON "messages" ("org_id", "thread_id") WHERE ("meta"->'missionSuggestion'->>'status') = 'pending'`,
  // Partitioned `messages`: active stretch-paused action cards per channel/stretch.
  `CREATE INDEX IF NOT EXISTS "messages_org_channel_stretch_paused_idx" ON "messages" ("org_id", "channel_id", ("meta"->'actionCard'->>'stretchId'), "created_at") WHERE "deleted_at" IS NULL AND ("meta"->'actionCard'->>'kind') = 'stretch_paused' AND ("meta"->'actionCard'->>'state') = 'paused'`,
  // Partitioned `messages`: GitHub webhook delivery deduplication notices.
  `CREATE INDEX IF NOT EXISTS "messages_org_channel_github_delivery_idx" ON "messages" ("org_id", "channel_id", ("meta"->'notice'->'refs'->>'delivery'), "created_at") WHERE ("meta"->'notice'->'refs'->>'delivery') IS NOT NULL`,
  // Partitioned `messages`: background work follow-up notices deduplication per work item.
  `CREATE INDEX IF NOT EXISTS "messages_org_channel_work_follow_up_idx" ON "messages" ("org_id", "channel_id", ("meta"->'notice'->'refs'->>'workId'), "created_at") WHERE ("meta"->'notice'->>'kind') = 'work_follow_up'`,
  // Context usage lookup by workspace & context item (feedback scoring, learned-skill receipts, workspace purge).
  `CREATE INDEX IF NOT EXISTS "context_usage_org_id_idx" ON "context_usage" ("org_id", "item_id")`,
  // Case-insensitive repository match for DEV missions.
  `CREATE INDEX IF NOT EXISTS "missions_org_dev_repo_lower_idx" ON "missions" ("org_id", lower("dev_repo")) WHERE "dev_repo" IS NOT NULL`,
  // Upload deduplication by `(org_id, sha256, size)` in `same-upload.ts`.
  `CREATE INDEX IF NOT EXISTS "artifact_versions_org_sha256_size_idx" ON "artifact_versions" ("org_id", "sha256", "size")`,

  // --- Tier 3: Unindexed foreign-key cascade/set-null & scoped lookup indexes ---
  // Lead with the FK column so parent DELETEs avoid sequential scans across the child table.
  `CREATE INDEX IF NOT EXISTS "artifacts_folder_id_fk_idx" ON "artifacts" ("folder_id") WHERE "folder_id" IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS "meeting_utterances_session_id_fk_idx" ON "meeting_utterances" ("session_id")`,
  `CREATE INDEX IF NOT EXISTS "video_productions_user_id_fk_idx" ON "video_productions" ("user_id")`,
  `CREATE INDEX IF NOT EXISTS "brain_sessions_agent_id_fk_idx" ON "brain_sessions" ("agent_id")`,
  `CREATE INDEX IF NOT EXISTS "agent_cli_sessions_agent_id_fk_idx" ON "agent_cli_sessions" ("agent_id")`,
  `CREATE INDEX IF NOT EXISTS "memory_review_state_agent_id_fk_idx" ON "memory_review_state" ("agent_id")`,
  `CREATE INDEX IF NOT EXISTS "meeting_sessions_agent_id_fk_idx" ON "meeting_sessions" ("agent_id")`,
  `CREATE INDEX IF NOT EXISTS "phone_calls_agent_id_fk_idx" ON "phone_calls" ("agent_id")`,
  `CREATE INDEX IF NOT EXISTS "video_reviews_agent_id_fk_idx" ON "video_reviews" ("agent_id") WHERE "agent_id" IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS "connector_connections_owner_user_id_fk_idx" ON "connector_connections" ("owner_user_id") WHERE "owner_user_id" IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS "video_review_notes_author_user_id_fk_idx" ON "video_review_notes" ("author_user_id") WHERE "author_user_id" IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS "home_widget_installs_user_id_fk_idx" ON "home_widget_installs" ("user_id")`,
  `CREATE INDEX IF NOT EXISTS "mcp_event_subscriptions_routine_id_fk_idx" ON "mcp_event_subscriptions" ("routine_id")`,
  `CREATE INDEX IF NOT EXISTS "bug_report_invites_org_used_by_idx" ON "bug_report_invites" ("org_id", "used_by_user_id") WHERE "used_by_user_id" IS NOT NULL`,

  // --- Tier 4: HOT fillfactor + aggressive autovacuum + TOAST autovacuum on 14 high-churn tables ---
  // Honored by both PostgreSQL 18.3 autovacuum workers and the built-in PGlite autovacuum (`packages/db/src/autovacuum.ts`).
  // Note: `usage_cap_holds` holds only fixed-width columns and has no TOAST relation, so no `toast.*` options are set on it.
  // Read cursors: non-indexed `last_read_at`/`muted` updates qualify for HOT updates when pages retain 30% headroom.
  `ALTER TABLE "channel_reads" SET (fillfactor = 70, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 50, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50)`,
  `ALTER TABLE "thread_reads" SET (fillfactor = 70, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 50, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50)`,
  // Runner heartbeats & telemetry JSONB updates: 100% HOT-eligible with heavy JSONB TOAST turnover.
  `ALTER TABLE "machines" SET (fillfactor = 70, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 20, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 20, toast.autovacuum_vacuum_scale_factor = 0.02, toast.autovacuum_vacuum_threshold = 20)`,
  // CRDT live document compaction & state snapshots: HOT updates + heavy `state`/`preview` TOAST churn.
  `ALTER TABLE "live_docs" SET (fillfactor = 70, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 20, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 20, toast.autovacuum_vacuum_scale_factor = 0.02, toast.autovacuum_vacuum_threshold = 20)`,
  // Home widget live state patches: HOT updates + JSONB `values` TOAST churn.
  `ALTER TABLE "home_widget_state" SET (fillfactor = 70, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 20, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 20, toast.autovacuum_vacuum_scale_factor = 0.02, toast.autovacuum_vacuum_threshold = 20)`,
  // Agent run turns, heartbeats, and large JSONB `transcript` updates.
  `ALTER TABLE "agent_runs" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 50, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50, toast.autovacuum_vacuum_scale_factor = 0.02, toast.autovacuum_vacuum_threshold = 50)`,
  // Video studio autosave revisions with large `state` JSONB TOAST blobs.
  `ALTER TABLE "video_productions" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 20, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 20, toast.autovacuum_vacuum_scale_factor = 0.02, toast.autovacuum_vacuum_threshold = 20)`,
  // WhatsApp chat metadata & JSONB dossier/suggestion updates on every incoming message.
  `ALTER TABLE "whatsapp_chats" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 50, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50, toast.autovacuum_vacuum_scale_factor = 0.05, toast.autovacuum_vacuum_threshold = 50)`,
  // Short-lived per-model-call budget reservation holds (INSERT + DELETE churn; no TOAST relation).
  `ALTER TABLE "usage_cap_holds" SET (fillfactor = 80, autovacuum_vacuum_scale_factor = 0.01, autovacuum_vacuum_threshold = 50, autovacuum_analyze_scale_factor = 0.01, autovacuum_analyze_threshold = 50)`,
  // CRDT delta log with frequent bulk compaction DELETEs + `update` TOAST blobs.
  `ALTER TABLE "live_doc_updates" SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 50, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50, toast.autovacuum_vacuum_scale_factor = 0.02, toast.autovacuum_vacuum_threshold = 50)`,
  // Notification batching & read/done state transitions + JSONB payload TOAST churn.
  `ALTER TABLE "notifications" SET (fillfactor = 80, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 50, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50, toast.autovacuum_vacuum_scale_factor = 0.05, toast.autovacuum_vacuum_threshold = 50)`,
  // Auth session refresh updates (`expires_at`/`updated_at` unindexed => HOT) + expiry deletes.
  `ALTER TABLE "sessions" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 50, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50)`,
  // Ephemeral OTP, email-proof, and OAuth relay tokens (INSERT + DELETE churn).
  `ALTER TABLE "verifications" SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.01, autovacuum_vacuum_threshold = 50, autovacuum_analyze_scale_factor = 0.01, autovacuum_analyze_threshold = 50)`,
  // Mobile live-activity push refreshes (`state`/`sent_at`/`present_until` unindexed => HOT) + JSONB TOAST.
  `ALTER TABLE "live_activities" SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 50, autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50, toast.autovacuum_vacuum_scale_factor = 0.05, toast.autovacuum_vacuum_threshold = 50)`,
];
