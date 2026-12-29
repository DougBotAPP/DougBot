/**
 * Additive PostgreSQL 18 + PGlite 0.5.8 performance DDL registered in `EXTRA_COLUMNS` (`client.ts`).
 *
 * Every statement is idempotent, runs inside `applyExtraSchema`'s per-statement transaction (no `CONCURRENTLY`),
 * avoids `DESC` on indexes where unordered queries expect insertion order, and avoids HOT-blocking `INCLUDE`
 * columns on high-UPDATE tables.
 */
export const W22_PG18_PERF_STATEMENTS: readonly string[] = [
  // `reserveAllowance` stale reservation cleanup (`media-generation.ts`): scans only in-flight `reserved` rows.
  `CREATE INDEX IF NOT EXISTS "media_generations_agent_reserved_idx" ON "media_generations" ("agent_id", "created_at") WHERE "status" = 'reserved'`,
  // `agentMonthSpent` monthly credit sum (`media-generation.ts`): Index-Only Scan covering `credits` and `status`.
  `CREATE INDEX IF NOT EXISTS "media_generations_org_agent_spent_idx" ON "media_generations" ("org_id", "agent_id", "created_at") INCLUDE ("credits", "status") WHERE "status" <> 'failed'`,
  // `generateAgentMoods` active-mood check (`agent-pictures.ts`): probes only in-flight running mood jobs.
  `CREATE INDEX IF NOT EXISTS "agent_pictures_agent_mood_running_idx" ON "agent_pictures" ("agent_id", "source_photo", "mood") WHERE "kind" = 'mood' AND "status" = 'running'`,
  // `orgStorageUsage` 24h platform upload sum (`limits.ts`): Index-Only Scan (`size` is immutable on insert).
  `CREATE INDEX IF NOT EXISTS "live_assets_org_platform_created_cover_idx" ON "live_assets" ("org_id", "created_at") INCLUDE ("size") WHERE "storage_config_id" IS NULL`,
  // Expression GIN index for `agent_mail_messages` search (`mail/agent-mailbox.ts`), avoiding a table-rewriting column.
  `CREATE INDEX IF NOT EXISTS "agent_mail_messages_search_tsv_idx" ON "agent_mail_messages" USING gin (to_tsvector('simple', coalesce("subject", '') || ' ' || coalesce("text", '') || ' ' || translate(coalesce("from_address", ''), '@.', '  ') || ' ' || coalesce("from_name", '')))`,
  // Expression GIN index for `whatsapp_messages` text search (`whatsapp/tools.ts`).
  `CREATE INDEX IF NOT EXISTS "whatsapp_messages_body_tsv_idx" ON "whatsapp_messages" USING gin (to_tsvector('simple', coalesce("body", '')))`,
  // Leave 30% free space per heap page on `outbox` so status/lease updates stay HOT.
  `ALTER TABLE "outbox" SET (fillfactor = 70)`,
];
