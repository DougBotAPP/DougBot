/**
 * Additive PostgreSQL 18 / PGlite indexes and O(1) usage-cap rollup counters.
 *
 * Every statement is idempotent, runs inside `applyExtraSchema` (one transaction per entry),
 * uses standard PostgreSQL / PGlite DDL, and keeps internal rollup storage in its own
 * `dougbot_rollups` schema so tenant table checks in `public` stay unchanged.
 */
export const W21_PG18_INDEXES: readonly string[] = [
  // Accelerates `buildRunContext` recent-actions & 14-day work-elsewhere joins on `agent_run_steps`
  // without scanning non-tool-result steps (`context`, `model_call`, `tool_call`, `message`) or sorting by created_at.
  // Kept ascending so PostgreSQL serves both `ORDER BY created_at DESC` (Index Scan Backward) and unordered
  // `WHERE run_id = $1 AND kind = 'tool_result'` scans in chronological insertion order.
  `CREATE INDEX IF NOT EXISTS "agent_run_steps_run_tool_result_idx" ON "agent_run_steps" ("run_id", "created_at") WHERE "kind" = 'tool_result'`,
  // Accelerates `hasOrgResource("toolResultSteps")` (`WHERE org_id = $1 AND kind = 'tool_result' LIMIT 1`)
  // and org-scoped tool_result reads, mirroring `agent_run_steps_tool_calls_idx`.
  `CREATE INDEX IF NOT EXISTS "agent_run_steps_org_tool_result_idx" ON "agent_run_steps" ("org_id", "created_at") WHERE "kind" = 'tool_result'`,

  // Accelerates `sameFileInConversation` SHA-256 deduplication lookups on file uploads (`same-upload.ts`).
  `CREATE INDEX IF NOT EXISTS "artifact_versions_org_sha256_idx" ON "artifact_versions" ("org_id", "sha256")`,

  // Accelerates `submitted` studio render deduplication lookups (`studio-review.ts`).
  `CREATE INDEX IF NOT EXISTS "video_review_versions_org_artifact_idx" ON "video_review_versions" ("org_id", "artifact_id")`,

  // Internal schema for trigger-maintained O(1) daily & monthly usage-cap rollups (docs/adr/doug-0134-usage-caps.md).
  `CREATE SCHEMA IF NOT EXISTS "dougbot_rollups"`,

  `CREATE TABLE IF NOT EXISTS "dougbot_rollups"."usage_cap_rollups" (
    "org_id" uuid NOT NULL,
    "period_kind" text NOT NULL CHECK ("period_kind" IN ('d', 'm')),
    "period_start" date NOT NULL,
    "agent_key" uuid NOT NULL,
    "cost_nano_usd" bigint NOT NULL DEFAULT 0,
    "tokens" bigint NOT NULL DEFAULT 0,
    "row_count" bigint NOT NULL DEFAULT 0,
    PRIMARY KEY ("org_id", "period_kind", "period_start", "agent_key")
  )`,

  `CREATE OR REPLACE FUNCTION "dougbot_rollups"."sync_usage_cap_rollups"()
  RETURNS trigger
  LANGUAGE plpgsql
  AS $usage_cap_rollup_fn$
  DECLARE
    v_nil CONSTANT uuid := '00000000-0000-0000-0000-000000000000'::uuid;
    v_old_day date;
    v_old_month date;
    v_old_agent uuid;
    v_old_tokens bigint;
    v_new_day date;
    v_new_month date;
    v_new_agent uuid;
    v_new_tokens bigint;
  BEGIN
    IF TG_OP = 'INSERT' THEN
      IF NEW.provider <> 'web' THEN
        v_new_day := (NEW.created_at AT TIME ZONE 'UTC')::date;
        v_new_month := date_trunc('month', NEW.created_at AT TIME ZONE 'UTC')::date;
        v_new_agent := COALESCE(NEW.agent_id, v_nil);
        v_new_tokens := NEW.input_tokens::bigint + NEW.output_tokens::bigint;
        INSERT INTO "dougbot_rollups"."usage_cap_rollups"
          ("org_id", "period_kind", "period_start", "agent_key", "cost_nano_usd", "tokens", "row_count")
        VALUES
          (NEW.org_id, 'd', v_new_day, v_new_agent, NEW.cost_nano_usd, v_new_tokens, 1),
          (NEW.org_id, 'm', v_new_month, v_new_agent, NEW.cost_nano_usd, v_new_tokens, 1)
        ON CONFLICT ("org_id", "period_kind", "period_start", "agent_key") DO UPDATE SET
          "cost_nano_usd" = "dougbot_rollups"."usage_cap_rollups"."cost_nano_usd" + EXCLUDED."cost_nano_usd",
          "tokens" = "dougbot_rollups"."usage_cap_rollups"."tokens" + EXCLUDED."tokens",
          "row_count" = "dougbot_rollups"."usage_cap_rollups"."row_count" + EXCLUDED."row_count";
      END IF;
      RETURN NULL;
    END IF;

    IF TG_OP = 'DELETE' THEN
      IF OLD.provider <> 'web' THEN
        v_old_day := (OLD.created_at AT TIME ZONE 'UTC')::date;
        v_old_month := date_trunc('month', OLD.created_at AT TIME ZONE 'UTC')::date;
        v_old_agent := COALESCE(OLD.agent_id, v_nil);
        v_old_tokens := OLD.input_tokens::bigint + OLD.output_tokens::bigint;
        UPDATE "dougbot_rollups"."usage_cap_rollups"
           SET "cost_nano_usd" = "cost_nano_usd" - OLD.cost_nano_usd,
               "tokens" = "tokens" - v_old_tokens,
               "row_count" = "row_count" - 1
         WHERE "org_id" = OLD.org_id
           AND "agent_key" = v_old_agent
           AND (("period_kind" = 'd' AND "period_start" = v_old_day)
             OR ("period_kind" = 'm' AND "period_start" = v_old_month));
        DELETE FROM "dougbot_rollups"."usage_cap_rollups"
         WHERE "org_id" = OLD.org_id
           AND "agent_key" = v_old_agent
           AND (("period_kind" = 'd' AND "period_start" = v_old_day)
             OR ("period_kind" = 'm' AND "period_start" = v_old_month))
           AND "row_count" <= 0;
      END IF;
      RETURN NULL;
    END IF;

    IF TG_OP = 'UPDATE' THEN
      IF OLD.org_id = NEW.org_id
         AND OLD.agent_id IS NOT DISTINCT FROM NEW.agent_id
         AND OLD.provider = NEW.provider
         AND OLD.created_at = NEW.created_at
         AND OLD.cost_nano_usd = NEW.cost_nano_usd
         AND OLD.input_tokens = NEW.input_tokens
         AND OLD.output_tokens = NEW.output_tokens THEN
        RETURN NULL;
      END IF;
      IF OLD.provider <> 'web' THEN
        v_old_day := (OLD.created_at AT TIME ZONE 'UTC')::date;
        v_old_month := date_trunc('month', OLD.created_at AT TIME ZONE 'UTC')::date;
        v_old_agent := COALESCE(OLD.agent_id, v_nil);
        v_old_tokens := OLD.input_tokens::bigint + OLD.output_tokens::bigint;
        UPDATE "dougbot_rollups"."usage_cap_rollups"
           SET "cost_nano_usd" = "cost_nano_usd" - OLD.cost_nano_usd,
               "tokens" = "tokens" - v_old_tokens,
               "row_count" = "row_count" - 1
         WHERE "org_id" = OLD.org_id
           AND "agent_key" = v_old_agent
           AND (("period_kind" = 'd' AND "period_start" = v_old_day)
             OR ("period_kind" = 'm' AND "period_start" = v_old_month));
        DELETE FROM "dougbot_rollups"."usage_cap_rollups"
         WHERE "org_id" = OLD.org_id
           AND "agent_key" = v_old_agent
           AND (("period_kind" = 'd' AND "period_start" = v_old_day)
             OR ("period_kind" = 'm' AND "period_start" = v_old_month))
           AND "row_count" <= 0;
      END IF;
      IF NEW.provider <> 'web' THEN
        v_new_day := (NEW.created_at AT TIME ZONE 'UTC')::date;
        v_new_month := date_trunc('month', NEW.created_at AT TIME ZONE 'UTC')::date;
        v_new_agent := COALESCE(NEW.agent_id, v_nil);
        v_new_tokens := NEW.input_tokens::bigint + NEW.output_tokens::bigint;
        INSERT INTO "dougbot_rollups"."usage_cap_rollups"
          ("org_id", "period_kind", "period_start", "agent_key", "cost_nano_usd", "tokens", "row_count")
        VALUES
          (NEW.org_id, 'd', v_new_day, v_new_agent, NEW.cost_nano_usd, v_new_tokens, 1),
          (NEW.org_id, 'm', v_new_month, v_new_agent, NEW.cost_nano_usd, v_new_tokens, 1)
        ON CONFLICT ("org_id", "period_kind", "period_start", "agent_key") DO UPDATE SET
          "cost_nano_usd" = "dougbot_rollups"."usage_cap_rollups"."cost_nano_usd" + EXCLUDED."cost_nano_usd",
          "tokens" = "dougbot_rollups"."usage_cap_rollups"."tokens" + EXCLUDED."tokens",
          "row_count" = "dougbot_rollups"."usage_cap_rollups"."row_count" + EXCLUDED."row_count";
      END IF;
      RETURN NULL;
    END IF;

    RETURN NULL;
  END;
  $usage_cap_rollup_fn$`,

  `CREATE OR REPLACE FUNCTION "dougbot_rollups"."truncate_usage_cap_rollups"()
  RETURNS trigger
  LANGUAGE plpgsql
  AS $usage_cap_trunc_fn$
  BEGIN
    TRUNCATE TABLE "dougbot_rollups"."usage_cap_rollups";
    RETURN NULL;
  END;
  $usage_cap_trunc_fn$`,

  // Atomically attach triggers and perform one-time backfill from existing `usage_records`.
  // On subsequent schema checks the trigger already exists so this block is a fast no-op.
  `DO $usage_cap_rollup_init$
  BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgname = 'usage_records_cap_rollups_trg'
        AND tgrelid = 'public.usage_records'::regclass
    ) THEN
      CREATE TRIGGER "usage_records_cap_rollups_trg"
        AFTER INSERT OR UPDATE OR DELETE ON "public"."usage_records"
        FOR EACH ROW EXECUTE FUNCTION "dougbot_rollups"."sync_usage_cap_rollups"();

      DELETE FROM "dougbot_rollups"."usage_cap_rollups";

      INSERT INTO "dougbot_rollups"."usage_cap_rollups"
        ("org_id", "period_kind", "period_start", "agent_key", "cost_nano_usd", "tokens", "row_count")
      SELECT
        u."org_id",
        'd',
        (u."created_at" AT TIME ZONE 'UTC')::date,
        COALESCE(u."agent_id", '00000000-0000-0000-0000-000000000000'::uuid),
        COALESCE(SUM(u."cost_nano_usd"), 0)::bigint,
        COALESCE(SUM(u."input_tokens"::bigint + u."output_tokens"::bigint), 0)::bigint,
        COUNT(*)::bigint
      FROM "public"."usage_records" u
      WHERE u."provider" <> 'web'
      GROUP BY u."org_id", (u."created_at" AT TIME ZONE 'UTC')::date, COALESCE(u."agent_id", '00000000-0000-0000-0000-000000000000'::uuid);

      INSERT INTO "dougbot_rollups"."usage_cap_rollups"
        ("org_id", "period_kind", "period_start", "agent_key", "cost_nano_usd", "tokens", "row_count")
      SELECT
        "org_id",
        'm',
        date_trunc('month', "period_start"::timestamp)::date,
        "agent_key",
        SUM("cost_nano_usd")::bigint,
        SUM("tokens")::bigint,
        SUM("row_count")::bigint
      FROM "dougbot_rollups"."usage_cap_rollups"
      WHERE "period_kind" = 'd'
      GROUP BY "org_id", date_trunc('month', "period_start"::timestamp)::date, "agent_key";
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgname = 'usage_records_cap_rollups_trunc_trg'
        AND tgrelid = 'public.usage_records'::regclass
    ) THEN
      CREATE TRIGGER "usage_records_cap_rollups_trunc_trg"
        AFTER TRUNCATE ON "public"."usage_records"
        FOR EACH STATEMENT EXECUTE FUNCTION "dougbot_rollups"."truncate_usage_cap_rollups"();
    END IF;
  END;
  $usage_cap_rollup_init$`,
];
