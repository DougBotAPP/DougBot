/**
 * Extra schema statements applied outside Drizzle's numbered migrations (docs/adr/doug-0203-boot-schema-guard.md).
 * Kept in its own module so processes that import `@dougbot/db` without migrating never parse or allocate it.
 */

export interface ExtraSchemaBundle {
  readonly statements: readonly string[];
  /**
   * Completed historical one-time backfills inside `statements`. They still execute on fresh databases and on
   * any schema-hash change (version upgrade), and stay verbatim in `EXTRA_COLUMNS`, while warm restarts on the
   * same hash skip them instead of rescanning full tables on every boot. Any new `UPDATE`/`WITH` added to
   * `statements` without being listed here continues to run on warm boot by default.
   */
  readonly oneTimeRepairs: ReadonlySet<string>;
}

const BACKFILL_MACHINE_ACCOUNT_USE_ORDER = `UPDATE "machine_accounts" SET "use_order" = COALESCE("use_order", "stand_in_rank"), "stand_in_rank" = NULL WHERE "stand_in_rank" IS NOT NULL`;

const BACKFILL_ROUTINE_NAMES = String.raw`UPDATE "routines" SET "name" = regexp_replace(
      regexp_replace(left(split_part("prompt", E'\n', 1), 59), '\s+\S*$', ''), '[\s,;:.\u2013\u2014-]+$', ''
    ) || chr(8230)
    WHERE "trigger_type" <> 'once' AND length(split_part("prompt", E'\n', 1)) > 60
      AND "name" = left(split_part("prompt", E'\n', 1), 60)`;

const BACKFILL_AGENT_FALLBACK_MODE = `UPDATE "agents" SET "fallback_mode" = 'pinned' WHERE "brain_account_pinned" = true AND "fallback_mode" = 'inherit'`;

const BACKFILL_COMPANY_REQUESTS_CONFIRMED = `UPDATE "company_requests" SET "confirmed_at" = "created_at", "confirmed_updated_at" = "created_at"
     WHERE "confirmed_at" IS NULL`;

const BACKFILL_ONBOARDING_STEP = `UPDATE "organizations" SET "onboarding_step" = CASE "onboarding_step"
     WHEN 'context' THEN 'workspace' WHEN 'import' THEN 'workspace' WHEN 'brand' THEN 'agents' WHEN 'computer' THEN 'plan'
     END
   WHERE "onboarding_step" IN ('context', 'import', 'brand', 'computer')`;

const BACKFILL_LOCAL_APPS_UNIQUE_ARTIFACT = `WITH copies AS (
    SELECT org_id, id, row_number() OVER (PARTITION BY org_id, artifact_id ORDER BY created_at, id) AS position
    FROM local_apps WHERE artifact_id IS NOT NULL
  ) UPDATE local_apps a SET artifact_id = NULL FROM copies c
    WHERE a.org_id = c.org_id AND a.id = c.id AND c.position > 1`;

const BACKFILL_DESKTOP_CONVERSATIONS = `UPDATE "channels" d SET
     "dm_key" = CASE
       WHEN NOT EXISTS (SELECT 1 FROM "channels" o
         WHERE o."org_id" = d."org_id" AND o."dm_key" = replace(d."dm_key", '|x:desktop', ''))
       THEN replace(d."dm_key", '|x:desktop', '')
       -- A client may already have used the channel id as a tab id, even on a desktop tab moving in this update.
       ELSE split_part(d."dm_key", '|x:desktop', 1) || '|x:tab:' ||
         CASE WHEN EXISTS (SELECT 1 FROM "channels" t WHERE t."org_id" = d."org_id" AND t."dm_key" IN (
           split_part(d."dm_key", '|x:desktop', 1) || '|x:tab:' || d."id",
           split_part(d."dm_key", '|x:desktop', 1) || '|x:desktop|x:tab:' || d."id"
         )) THEN gen_random_uuid() ELSE d."id" END
     END,
     "name" = 'dm-' || left(replace(d."id"::text, '-', ''), 20)
   WHERE d."kind" = 'dm' AND d."dm_key" LIKE '%|x:desktop%'`;

const ONE_TIME_REPAIRS: ReadonlySet<string> = new Set([
  BACKFILL_MACHINE_ACCOUNT_USE_ORDER,
  BACKFILL_ROUTINE_NAMES,
  BACKFILL_AGENT_FALLBACK_MODE,
  BACKFILL_COMPANY_REQUESTS_CONFIRMED,
  BACKFILL_ONBOARDING_STEP,
  BACKFILL_LOCAL_APPS_UNIQUE_ARTIFACT,
  BACKFILL_DESKTOP_CONVERSATIONS,
]);

export function buildExtraSchema({
  driveFilesShared,
  egressShareNotice,
}: {
  driveFilesShared: string;
  egressShareNotice: string;
}): ExtraSchemaBundle {
  const statements: readonly string[] = [
    `DO $partition_setup$
  BEGIN
    IF to_regprocedure('dougbot_ensure_message_partitions(integer)') IS NULL THEN
      IF to_regprocedure('agenteschat_ensure_message_partitions(integer)') IS NOT NULL THEN
        CREATE FUNCTION dougbot_ensure_message_partitions(months_ahead integer DEFAULT 2)
          RETURNS integer LANGUAGE sql AS 'SELECT agenteschat_ensure_message_partitions($1)';
      ELSE
        CREATE FUNCTION dougbot_ensure_message_partitions(months_ahead integer DEFAULT 2)
        RETURNS integer
        LANGUAGE plpgsql
        AS $$
        DECLARE
          first_month timestamp := date_trunc('month', now() AT TIME ZONE 'UTC');
          month_start timestamp;
          partition_name text;
          created integer := 0;
        BEGIN
          PERFORM pg_advisory_xact_lock(hashtext('dougbot.message_partitions'));
          FOR i IN 0..months_ahead LOOP
            month_start := first_month + make_interval(months => i);
            partition_name := format('messages_%s', to_char(month_start, 'YYYY_MM'));
            IF to_regclass(partition_name) IS NULL THEN
              EXECUTE format(
                'CREATE TABLE %I PARTITION OF "messages" FOR VALUES FROM (%L) TO (%L)',
                partition_name,
                (month_start AT TIME ZONE 'UTC'),
                ((month_start + interval '1 month') AT TIME ZONE 'UTC')
              );
              created := created + 1;
            END IF;
          END LOOP;
          RETURN created;
        END;
        $$;
      END IF;
    END IF;
  END;
  $partition_setup$`,
    `CREATE TABLE IF NOT EXISTS "tunnel_relay_installations" (
    "id" uuid PRIMARY KEY NOT NULL,
    "secret_hash" text NOT NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "reserved_at" timestamp with time zone,
    "suspended_at" timestamp with time zone,
    "tunnel_id" uuid,
    "last_connected_at" timestamp with time zone,
    "checked_at" timestamp with time zone,
    "busy_until" timestamp with time zone,
    "deleting" boolean NOT NULL DEFAULT false
  )`,
    `ALTER TABLE "tunnel_relay_installations" ADD COLUMN IF NOT EXISTS "alias" text UNIQUE`,
    `CREATE TABLE IF NOT EXISTS "instance_tunnel" (
    "id" integer PRIMARY KEY NOT NULL DEFAULT 1,
    "relay_url" text NOT NULL,
    "instance_id" uuid NOT NULL,
    "secret" text NOT NULL,
    "public_url" text,
    "tunnel_token" text,
    "active" boolean NOT NULL DEFAULT false,
    CONSTRAINT "instance_tunnel_one_row" CHECK ("id" = 1)
  )`,
    `ALTER TABLE "instance_tunnel" ADD COLUMN IF NOT EXISTS "local_fallback" boolean NOT NULL DEFAULT true`,
    `ALTER TABLE "instance_tunnel" ADD COLUMN IF NOT EXISTS "alias" text`,
    // A voice take from the DougBot panel keeps where it was said: its tab and session (docs/adr/doug-0079-person-browser.md,
    // addendum 2026-12-11), passed to its message once its words are read.
    `ALTER TABLE "voice_clips" ADD COLUMN IF NOT EXISTS "browser" jsonb`,
    `ALTER TABLE "channels" ADD COLUMN IF NOT EXISTS "display_name" text`,
    `ALTER TABLE "channels" ADD COLUMN IF NOT EXISTS "icon" text`,
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "photo" text`,
    // When a background work expects to be done (`agent_works.estimate_at`, docs/adr/doug-0066-background-line.md).
    `ALTER TABLE "agent_works" ADD COLUMN IF NOT EXISTS "estimate_at" timestamp with time zone`,
    // Review a correction of the exact item cited by an answer (ADR 0017).
    `ALTER TYPE "proposal_target" ADD VALUE IF NOT EXISTS 'memory'`,
    // An idea that is a routine to make (`context_proposals.routine`, docs/adr/doug-0055-redesign-vidro.md).
    `ALTER TABLE "context_proposals" ADD COLUMN IF NOT EXISTS "routine" jsonb`,
    // An AI account's place in its owner's stand-in order (ADR doug-0003, addendum 2026-11-14); read only by the next line.
    `ALTER TABLE "machine_accounts" ADD COLUMN IF NOT EXISTS "stand_in_rank" integer`,
    // Its place in the order of use (official migration 0288_next_account_order, ADR 0041 §6), one order with the
    // stand-in one (ADR doug-0003, addendum 2026-11-20): a stand-in place moves over once and leaves the old column.
    `ALTER TABLE "machine_accounts" ADD COLUMN IF NOT EXISTS "use_order" integer`,
    BACKFILL_MACHINE_ACCOUNT_USE_ORDER,
    // How hard an account thinks while it stands in (ADR doug-0003, addendum 2026-12-03); null: automatic.
    `ALTER TABLE "machine_accounts" ADD COLUMN IF NOT EXISTS "stand_in_effort" text`,
    // Surgical plan roles, stand-in model and per-account guardrails (docs/adr/doug-0171-surgical-plan-control.md).
    `ALTER TABLE "machine_accounts" ADD COLUMN IF NOT EXISTS "stand_in_model" text`,
    `ALTER TABLE "machine_accounts" ADD COLUMN IF NOT EXISTS "account_role" text NOT NULL DEFAULT 'queue'`,
    `ALTER TABLE "machine_accounts" ADD COLUMN IF NOT EXISTS "policy" jsonb`,
    // A routine named from its instructions was cut at 60 characters mid-word ("…nesta DM privada com"): the same name cut
    // at its last whole word with "…" (`routineNameOf` in packages/engine/src/routines.ts). Once: the new name no longer
    // matches its instructions' first 60 characters. Reminders (`once`) keep theirs: the app shows their text.
    BACKFILL_ROUTINE_NAMES,
    // "Só esta conta": at its plan's limit the agent waits for its own account (official migration 0288, ADR 0041 §6).
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "brain_account_pinned" boolean NOT NULL DEFAULT false`,
    // Per-agent multi-LLM priority and independent fallback mode (`inherit` | `custom` | `pinned`).
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "fallback_mode" text NOT NULL DEFAULT 'inherit'`,
    BACKFILL_AGENT_FALLBACK_MODE,
    `CREATE TABLE IF NOT EXISTS "agent_ai_fallbacks" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "agent_id" uuid NOT NULL,
    "position" integer NOT NULL,
    "kind" text NOT NULL,
    "provider" text,
    "credential_id" uuid REFERENCES "provider_credentials"("id") ON DELETE CASCADE,
    "machine_id" uuid,
    "machine_account_id" uuid,
    "model" text,
    "effort" text,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    UNIQUE ("agent_id", "position"),
    CONSTRAINT "agent_ai_fallbacks_agent_fk" FOREIGN KEY ("org_id", "agent_id") REFERENCES "agents"("org_id", "id") ON DELETE CASCADE,
    CONSTRAINT "agent_ai_fallbacks_machine_fk" FOREIGN KEY ("org_id", "machine_id") REFERENCES "machines"("org_id", "id") ON DELETE CASCADE,
    CONSTRAINT "agent_ai_fallbacks_account_fk" FOREIGN KEY ("org_id", "machine_account_id") REFERENCES "machine_accounts"("org_id", "id") ON DELETE CASCADE
  )`,
    `CREATE INDEX IF NOT EXISTS "agent_ai_fallbacks_org_agent_idx" ON "agent_ai_fallbacks" ("org_id", "agent_id", "position")`,
    // Per-agent routine/handoff AI and deterministic reserve chain (docs/adr/doug-0171-surgical-plan-control.md).
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "routine_brain" jsonb`,
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "handoff_brain" jsonb`,
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "brain_chain" jsonb`,
    // Ordered backup API models for turn-level failover on model brains (docs/adr/doug-0094-turn-failover-and-recovery.md).
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "backup_models" jsonb`,
    // The agent as a CLI session (docs/adr/doug-0068-agent-as-cli-session.md): off for every agent until turned on.
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "cli_session" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "cli_access" text NOT NULL DEFAULT 'full'`,
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "cli_session_default" boolean`,
    // docs/adr/doug-0109-cheap-models-lab-path.md: a cheap API model run as OpenCode on the agent's computer.
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "lab_from" jsonb`,
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "lab_optout" boolean NOT NULL DEFAULT false`,
    // docs/adr/doug-0162-agent-goal.md: what the agent is for and how its work is known done, inferred by the Doug.
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "goal" jsonb`,
    // docs/adr/doug-0172-composer-slash-commands.md: per-agent automatic context compaction switch.
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "auto_compact" boolean NOT NULL DEFAULT true`,
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "lab_path" text`,
    // The sidebar's tools an admin took out of a workspace (`organization_settings.hidden_tools`).
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "hidden_tools" text[] NOT NULL DEFAULT '{}'::text[]`,
    // The Doug team made here (`organization_settings.doug_team`, docs/adr/doug-0030-time-doug.md).
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "doug_team" jsonb`,
    // A separate operation: its agents' copies elsewhere carry only their craft (docs/adr/doug-0035-separate-operation.md).
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "separate_operation" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "return_rates" jsonb`,
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "kept_names" text[] NOT NULL DEFAULT '{}'::text[]`,
    // WhatsApp numbers and their conversations (`schema/whatsapp.ts`).
    `CREATE TABLE IF NOT EXISTS "whatsapp_accounts" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "label" text NOT NULL,
    "status" text NOT NULL DEFAULT 'pending',
    "jid" text,
    "phone" text,
    "push_name" text NOT NULL DEFAULT '',
    "instance_id" text NOT NULL,
    "token_ciphertext" text NOT NULL,
    "wrapped_data_key" text NOT NULL,
    "kek_id" text NOT NULL,
    "hook_hash" text NOT NULL,
    "qr_image" text,
    "qr_at" timestamp with time zone,
    "people" text[] NOT NULL DEFAULT '{}'::text[],
    "agent_id" uuid REFERENCES "agents"("id") ON DELETE SET NULL,
    "last_error" text,
    "created_by" text REFERENCES "users"("id") ON DELETE SET NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `ALTER TABLE "whatsapp_accounts" ADD COLUMN IF NOT EXISTS "instructions" text NOT NULL DEFAULT ''`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_accounts_hook" ON "whatsapp_accounts" ("hook_hash")`,
    `CREATE INDEX IF NOT EXISTS "whatsapp_accounts_org" ON "whatsapp_accounts" ("org_id")`,
    `CREATE TABLE IF NOT EXISTS "whatsapp_chats" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "account_id" uuid NOT NULL REFERENCES "whatsapp_accounts"("id") ON DELETE CASCADE,
    "jid" text NOT NULL,
    "name" text NOT NULL DEFAULT '',
    "group" boolean NOT NULL DEFAULT false,
    "last_at" timestamp with time zone,
    "last_text" text NOT NULL DEFAULT '',
    "last_kind" text NOT NULL DEFAULT 'text',
    "last_from_me" boolean NOT NULL DEFAULT false,
    "unread" integer NOT NULL DEFAULT 0,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_chats_jid" ON "whatsapp_chats" ("account_id", "jid")`,
    `CREATE INDEX IF NOT EXISTS "whatsapp_chats_recent" ON "whatsapp_chats" ("account_id", "last_at")`,
    `CREATE TABLE IF NOT EXISTS "whatsapp_messages" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "account_id" uuid NOT NULL REFERENCES "whatsapp_accounts"("id") ON DELETE CASCADE,
    "chat_id" uuid NOT NULL REFERENCES "whatsapp_chats"("id") ON DELETE CASCADE,
    "wa_id" text NOT NULL,
    "from_me" boolean NOT NULL,
    "sender_jid" text NOT NULL,
    "sender_name" text NOT NULL DEFAULT '',
    "kind" text NOT NULL DEFAULT 'text',
    "body" text NOT NULL DEFAULT '',
    "reply_to_wa_id" text,
    "media" jsonb,
    "raw" jsonb,
    "status" text NOT NULL,
    "sent_by_user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
    "at" timestamp with time zone NOT NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_messages_wa" ON "whatsapp_messages" ("account_id", "wa_id")`,
    `CREATE INDEX IF NOT EXISTS "whatsapp_messages_chat" ON "whatsapp_messages" ("chat_id", "at")`,
    // Connections brought from one workspace to another (ADR 9002).
    `CREATE TABLE IF NOT EXISTS "connector_sign_ins" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
    "user_id" text REFERENCES "users"("id") ON DELETE set null,
    "refreshing_until" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
    `ALTER TABLE "connector_connections" ADD COLUMN IF NOT EXISTS "sign_in_id" uuid REFERENCES "connector_sign_ins"("id") ON DELETE set null`,
    `ALTER TABLE "connector_connections" ADD COLUMN IF NOT EXISTS "carried_from_id" uuid`,
    `ALTER TABLE "connector_connections" ADD COLUMN IF NOT EXISTS "composio_user_org_id" uuid`,
    `CREATE INDEX IF NOT EXISTS "connector_connections_sign_in_id_index" ON "connector_connections" ("sign_in_id")`,
    // The number's agent answering (docs/adr/doug-0002-whatsapp-agent.md): added to tables that may already exist.
    `ALTER TABLE "whatsapp_accounts" ADD COLUMN IF NOT EXISTS "agent_on" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "whatsapp_chats" ADD COLUMN IF NOT EXISTS "ignored" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "whatsapp_chats" ADD COLUMN IF NOT EXISTS "restored_at" timestamp with time zone`,
    `ALTER TABLE "whatsapp_chats" ADD COLUMN IF NOT EXISTS "agent_off" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "whatsapp_chats" ADD COLUMN IF NOT EXISTS "person_at" timestamp with time zone`,
    `ALTER TABLE "whatsapp_chats" ADD COLUMN IF NOT EXISTS "needs_person" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "whatsapp_chats" ADD COLUMN IF NOT EXISTS "agent_note" text NOT NULL DEFAULT ''`,
    `ALTER TABLE "whatsapp_messages" ADD COLUMN IF NOT EXISTS "sent_by_agent_id" uuid REFERENCES "agents"("id") ON DELETE SET NULL`,
    `ALTER TABLE "whatsapp_accounts" ADD COLUMN IF NOT EXISTS "agent_wait_seconds" integer NOT NULL DEFAULT 8`,
    `ALTER TABLE "whatsapp_accounts" ADD COLUMN IF NOT EXISTS "agent_pace" text NOT NULL DEFAULT 'natural'`,
    `ALTER TABLE "whatsapp_accounts" ADD COLUMN IF NOT EXISTS "agent_messages" integer NOT NULL DEFAULT 3`,
    `ALTER TABLE "whatsapp_accounts" ADD COLUMN IF NOT EXISTS "agent_quiet_minutes" integer NOT NULL DEFAULT 60`,
    `ALTER TABLE "whatsapp_chats" ADD COLUMN IF NOT EXISTS "lid" text`,
    // The number's own AI and the bridge to its agent's work (docs/adr/doug-0004-whatsapp-bridge.md).
    `ALTER TABLE "whatsapp_accounts" ADD COLUMN IF NOT EXISTS "brain" jsonb`,
    // Conversations' profile photos (whatsappChatPhoto).
    `ALTER TABLE "whatsapp_chats" ADD COLUMN IF NOT EXISTS "photo_url" text`,
    `ALTER TABLE "whatsapp_chats" ADD COLUMN IF NOT EXISTS "photo_at" timestamp with time zone`,
    // Who a contact is: a member, or a portal client (docs/adr/doug-0004-whatsapp-bridge.md, addendum 2026-11-15).
    `ALTER TABLE "whatsapp_chats" ADD COLUMN IF NOT EXISTS "member_user_id" text`,
    // The team talks with the Doug on a number (docs/adr/doug-0043-doug-on-whatsapp.md).
    `ALTER TABLE "whatsapp_accounts" ADD COLUMN IF NOT EXISTS "team_doug" boolean NOT NULL DEFAULT false`,
    // Agents write first from a number when a person asks (docs/adr/doug-0004-whatsapp-bridge.md, addendum 2026-12-20).
    `ALTER TABLE "whatsapp_accounts" ADD COLUMN IF NOT EXISTS "agents_start_chats" boolean NOT NULL DEFAULT true`,
    // The agent's voice notes (docs/adr/doug-0004-whatsapp-bridge.md, addendum 2026-11-15).
    `ALTER TABLE "whatsapp_accounts" ADD COLUMN IF NOT EXISTS "agent_voice_notes" boolean NOT NULL DEFAULT true`,
    `ALTER TABLE "whatsapp_accounts" ADD COLUMN IF NOT EXISTS "agent_voice" text`,
    `ALTER TABLE "whatsapp_chats" ADD COLUMN IF NOT EXISTS "portal_client" text`,
    // The number's agent in groups, when called (docs/adr/doug-0007-whatsapp-groups.md).
    `ALTER TABLE "whatsapp_accounts" ADD COLUMN IF NOT EXISTS "lid" text`,
    `ALTER TABLE "whatsapp_chats" ADD COLUMN IF NOT EXISTS "agent_session_until" timestamp with time zone`,
    // Files received on a number, understood for its agent (docs/adr/doug-0034-whatsapp-files.md): what one shows or
    // says, and the Drive file it became for a member's conversation with the agent.
    `ALTER TABLE "whatsapp_messages" ADD COLUMN IF NOT EXISTS "seen" text`,
    `ALTER TABLE "whatsapp_messages" ADD COLUMN IF NOT EXISTS "artifact_id" uuid`,
    // Reactions on a message, by who reacted (docs/adr/doug-0034-whatsapp-files.md, addendum 2026-11-21).
    `ALTER TABLE "whatsapp_messages" ADD COLUMN IF NOT EXISTS "reactions" jsonb`,
    // Replies by rule, Pix, boards, what people keep about a conversation and quick replies (`schema/whatsapp.ts`;
    // outside the numbered migrations like every WhatsApp table, docs/adr/doug-0001-whatsapp-numbers.md).
    `ALTER TABLE "whatsapp_accounts" ADD COLUMN IF NOT EXISTS "provider" text NOT NULL DEFAULT 'evolution'`,
    `ALTER TABLE "whatsapp_accounts" ADD COLUMN IF NOT EXISTS "auto_reply" jsonb`,
    `ALTER TABLE "whatsapp_accounts" ADD COLUMN IF NOT EXISTS "pix_config" jsonb`,
    `ALTER TABLE "whatsapp_accounts" ADD COLUMN IF NOT EXISTS "kanban_board_id" uuid`,
    `ALTER TABLE "whatsapp_chats" ADD COLUMN IF NOT EXISTS "tags" text[] NOT NULL DEFAULT '{}'::text[]`,
    `ALTER TABLE "whatsapp_chats" ADD COLUMN IF NOT EXISTS "notes" text NOT NULL DEFAULT ''`,
    `ALTER TABLE "whatsapp_chats" ADD COLUMN IF NOT EXISTS "checklist" jsonb NOT NULL DEFAULT '[]'::jsonb`,
    `ALTER TABLE "whatsapp_chats" ADD COLUMN IF NOT EXISTS "dossier" jsonb`,
    // The number's own sales funnel (docs/adr/doug-0246-whatsapp-funnel.md).
    `ALTER TABLE "whatsapp_accounts" ADD COLUMN IF NOT EXISTS "funnel" jsonb`,
    `ALTER TABLE "whatsapp_chats" ADD COLUMN IF NOT EXISTS "deal" jsonb`,
    `ALTER TABLE "whatsapp_chats" ADD COLUMN IF NOT EXISTS "deal_due_at" timestamp with time zone`,
    `CREATE INDEX IF NOT EXISTS "whatsapp_chats_deal_due" ON "whatsapp_chats" ("deal_due_at") WHERE "deal_due_at" IS NOT NULL`,
    `ALTER TABLE "whatsapp_chats" ADD COLUMN IF NOT EXISTS "kanban_card_id" uuid`,
    `ALTER TABLE "whatsapp_chats" ADD COLUMN IF NOT EXISTS "paused_until" timestamp with time zone`,
    `ALTER TABLE "whatsapp_messages" ADD COLUMN IF NOT EXISTS "error_text" text`,
    `ALTER TABLE "whatsapp_messages" ADD COLUMN IF NOT EXISTS "mentions" text[]`,
    // The ad a contact wrote from (docs/adr/doug-0236-whatsapp-ad-origin.md).
    `ALTER TABLE "whatsapp_messages" ADD COLUMN IF NOT EXISTS "ad_origin" jsonb`,
    `CREATE INDEX IF NOT EXISTS "whatsapp_messages_first_ad" ON "whatsapp_messages" ("chat_id", "at", "id") WHERE "ad_origin" IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS "whatsapp_messages_ad_origin" ON "whatsapp_messages" ("account_id", "at" DESC) WHERE "ad_origin" IS NOT NULL`,
    // Agent suggest mode & per-chat reply suggestion (docs/adr/doug-0141-whatsapp-suggest-mode.md).
    `ALTER TABLE "whatsapp_accounts" ADD COLUMN IF NOT EXISTS "agent_mode" text NOT NULL DEFAULT 'auto'`,
    `ALTER TABLE "whatsapp_chats" ADD COLUMN IF NOT EXISTS "suggestion" jsonb`,
    `CREATE TABLE IF NOT EXISTS "whatsapp_quick_replies" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "account_id" uuid REFERENCES "whatsapp_accounts"("id") ON DELETE CASCADE,
    "shortcut" text NOT NULL,
    "title" text NOT NULL DEFAULT '',
    "body" text NOT NULL,
    "created_by" text REFERENCES "users"("id") ON DELETE SET NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "whatsapp_quick_replies_org_account" ON "whatsapp_quick_replies" ("org_id", "account_id")`,
    // A WhatsApp group's autopilot, opted into one group at a time (docs/adr/doug-0161-whatsapp-group-autopilot.md).
    `CREATE TABLE IF NOT EXISTS "whatsapp_group_configs" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "account_id" uuid NOT NULL REFERENCES "whatsapp_accounts"("id") ON DELETE CASCADE,
    "chat_id" uuid NOT NULL REFERENCES "whatsapp_chats"("id") ON DELETE CASCADE,
    "autopilot_mode" text NOT NULL DEFAULT 'off',
    "trigger_mode" text NOT NULL DEFAULT 'mention',
    "sender_policy" text NOT NULL DEFAULT 'team_only',
    "allowed_sender_jids" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "agent_id" uuid REFERENCES "agents"("id") ON DELETE SET NULL,
    "linked_channel_id" uuid REFERENCES "channels"("id") ON DELETE SET NULL,
    "instructions" text,
    "quiet_minutes" integer,
    "relayed_until" timestamptz,
    "updated_by_user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_group_configs_chat" ON "whatsapp_group_configs" ("chat_id")`,
    `CREATE INDEX IF NOT EXISTS "whatsapp_group_configs_org" ON "whatsapp_group_configs" ("org_id")`,
    `CREATE INDEX IF NOT EXISTS "whatsapp_group_configs_channel" ON "whatsapp_group_configs" ("linked_channel_id")`,
    // Shared Doug WhatsApp number across workspaces (docs/adr/doug-0172-shared-doug-whatsapp.md).
    `CREATE TABLE IF NOT EXISTS "whatsapp_account_shares" (
    "id" uuid PRIMARY KEY NOT NULL,
    "account_id" uuid NOT NULL REFERENCES "whatsapp_accounts"("id") ON DELETE CASCADE,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "shared_by" text REFERENCES "users"("id") ON DELETE SET NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_account_shares_account_org" ON "whatsapp_account_shares" ("account_id", "org_id")`,
    `CREATE INDEX IF NOT EXISTS "whatsapp_account_shares_org" ON "whatsapp_account_shares" ("org_id")`,
    `CREATE TABLE IF NOT EXISTS "whatsapp_shared_member_routes" (
    "id" uuid PRIMARY KEY NOT NULL,
    "account_id" uuid NOT NULL REFERENCES "whatsapp_accounts"("id") ON DELETE CASCADE,
    "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_shared_member_routes_account_user" ON "whatsapp_shared_member_routes" ("account_id", "user_id")`,
    `CREATE INDEX IF NOT EXISTS "whatsapp_shared_member_routes_org" ON "whatsapp_shared_member_routes" ("org_id")`,
    `CREATE TABLE IF NOT EXISTS "whatsapp_shared_group_routes" (
    "id" uuid PRIMARY KEY NOT NULL,
    "account_id" uuid NOT NULL REFERENCES "whatsapp_accounts"("id") ON DELETE CASCADE,
    "chat_id" uuid NOT NULL REFERENCES "whatsapp_chats"("id") ON DELETE CASCADE,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "linked_by" text REFERENCES "users"("id") ON DELETE SET NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_shared_group_routes_chat" ON "whatsapp_shared_group_routes" ("chat_id")`,
    `CREATE INDEX IF NOT EXISTS "whatsapp_shared_group_routes_org" ON "whatsapp_shared_group_routes" ("org_id")`,
    `CREATE INDEX IF NOT EXISTS "whatsapp_shared_group_routes_account_org" ON "whatsapp_shared_group_routes" ("account_id", "org_id")`,
    // Live voice: calls with agents and messages told by voice (ADR doug-0006).
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "voice" text`,
    `CREATE TABLE IF NOT EXISTS "live_voice_keys" (
    "org_id" uuid PRIMARY KEY NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "ciphertext" text NOT NULL,
    "wrapped_data_key" text NOT NULL,
    "kek_id" text NOT NULL,
    "key_hint" text NOT NULL,
    "updated_by" text REFERENCES "users"("id") ON DELETE set null,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
    `CREATE TABLE IF NOT EXISTS "live_voice_sessions" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "user_id" text REFERENCES "users"("id") ON DELETE set null,
    "kind" text NOT NULL,
    "agent_id" uuid,
    "channel_id" uuid,
    "message_id" uuid,
    "call_id" uuid,
    "provider_session_id" text,
    "voice" text NOT NULL,
    "started_at" timestamp with time zone DEFAULT now() NOT NULL,
    "ended_at" timestamp with time zone,
    "end_reason" text,
    "seconds" integer DEFAULT 0 NOT NULL,
    "cost_nano_usd" bigint DEFAULT 0 NOT NULL
  )`,
    `CREATE INDEX IF NOT EXISTS "live_voice_sessions_org_id_started_at_index" ON "live_voice_sessions" ("org_id", "started_at")`,
    `CREATE INDEX IF NOT EXISTS "live_voice_sessions_user_id_started_at_index" ON "live_voice_sessions" ("user_id", "started_at")`,
    `CREATE TABLE IF NOT EXISTS "live_voice_rooms" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "channel_id" uuid NOT NULL,
    "host_user_id" text,
    "agent_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
    "people" jsonb DEFAULT '[]'::jsonb NOT NULL,
    "lines" jsonb DEFAULT '[]'::jsonb NOT NULL,
    "status" text DEFAULT 'live' NOT NULL,
    "report_message_id" uuid,
    "started_at" timestamp with time zone DEFAULT now() NOT NULL,
    "ended_at" timestamp with time zone
  )`,
    `CREATE INDEX IF NOT EXISTS "live_voice_rooms_org_id_channel_id_status_index" ON "live_voice_rooms" ("org_id", "channel_id", "status")`,
    // One live room per conversation: a second start joins the first.
    `CREATE UNIQUE INDEX IF NOT EXISTS "live_voice_rooms_live_channel" ON "live_voice_rooms" ("channel_id") WHERE "status" = 'live'`,
    // A room run by the maestro (docs/adr/doug-0006-live-voice.md §11): its mode, the topic it opens on, how the team's
    // agents behave on calls (the workspace's and each agent's notes on top of the base) and each agent's call voice.
    `ALTER TABLE "live_voice_rooms" ADD COLUMN IF NOT EXISTS "mode" text NOT NULL DEFAULT 'live'`,
    `ALTER TABLE "live_voice_rooms" ADD COLUMN IF NOT EXISTS "topic" text`,
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "live_call_notes" text`,
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "live_call_notes" text`,
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "call_voice" text`,
    // The house voice (docs/adr/doug-0036-house-voice.md): each agent's voice of it, the workspace's engine and monthly
    // limit, and each session's engine and the credits it was charged.
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "house_voice" text`,
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "live_voice_engine" text`,
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "live_voice_monthly_credits" integer`,
    `ALTER TABLE "live_voice_sessions" ADD COLUMN IF NOT EXISTS "engine" text NOT NULL DEFAULT 'gpt-live'`,
    `ALTER TABLE "live_voice_sessions" ADD COLUMN IF NOT EXISTS "credits" integer NOT NULL DEFAULT 0`,
    // Gemini Live (docs/adr/doug-0157-gemini-live-voice.md): each agent's voice of it.
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "gemini_voice" text`,
    // Call screen sharing and live-file stage (ADR doug-0006): which agents share their desktop and which live file sits
    // on the call's stage, in rooms and 1:1 agent calls.
    `ALTER TABLE "live_voice_rooms" ADD COLUMN IF NOT EXISTS "screen_agent_ids" jsonb NOT NULL DEFAULT '[]'::jsonb`,
    `ALTER TABLE "live_voice_rooms" ADD COLUMN IF NOT EXISTS "stage_agent_id" uuid`,
    `ALTER TABLE "live_voice_rooms" ADD COLUMN IF NOT EXISTS "stage_file_id" uuid`,
    `ALTER TABLE "live_voice_rooms" ADD COLUMN IF NOT EXISTS "stage_kind" text`,
    `ALTER TABLE "live_voice_sessions" ADD COLUMN IF NOT EXISTS "screen_on" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "live_voice_sessions" ADD COLUMN IF NOT EXISTS "stage_file_id" uuid`,
    `ALTER TABLE "live_voice_sessions" ADD COLUMN IF NOT EXISTS "stage_kind" text`,
    // Videos agents send for the team's review, their versions and the notes on them (docs/adr/doug-0007-video-review.md).
    `CREATE TABLE IF NOT EXISTS "video_productions" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "client_key" text NOT NULL,
    "revision" integer NOT NULL DEFAULT 1,
    "state" jsonb NOT NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "video_productions_owner" ON "video_productions" ("org_id","user_id","updated_at")`,
    `CREATE INDEX IF NOT EXISTS "video_productions_history" ON "video_productions" ("org_id","user_id","client_key","updated_at")`,
    `CREATE TABLE IF NOT EXISTS "video_reviews" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "agent_id" uuid REFERENCES "agents"("id") ON DELETE SET NULL,
    "channel_id" uuid NOT NULL,
    "thread_id" uuid,
    "title" text NOT NULL,
    "client" text NOT NULL DEFAULT '',
    "status" text NOT NULL DEFAULT 'in_review',
    "version" integer NOT NULL DEFAULT 1,
    "decided_by" text REFERENCES "users"("id") ON DELETE SET NULL,
    "decided_at" timestamp with time zone,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "video_reviews_org_id_status_updated_at_index" ON "video_reviews" ("org_id", "status", "updated_at")`,
    `CREATE TABLE IF NOT EXISTS "video_review_dismissals" (
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "review_id" uuid NOT NULL REFERENCES "video_reviews"("id") ON DELETE CASCADE,
    "version" integer NOT NULL,
    PRIMARY KEY ("org_id", "user_id", "review_id", "version")
  )`,
    `CREATE TABLE IF NOT EXISTS "video_review_versions" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "review_id" uuid NOT NULL REFERENCES "video_reviews"("id") ON DELETE CASCADE,
    "version" integer NOT NULL,
    "artifact_id" uuid NOT NULL,
    "note" text NOT NULL DEFAULT '',
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "video_review_versions_review_id_version_index" ON "video_review_versions" ("review_id", "version")`,
    `CREATE TABLE IF NOT EXISTS "video_review_notes" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "review_id" uuid NOT NULL REFERENCES "video_reviews"("id") ON DELETE CASCADE,
    "version" integer NOT NULL,
    "at_ms" integer,
    "body" text NOT NULL,
    "voice" boolean NOT NULL DEFAULT false,
    "author_user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
    "sent_at" timestamp with time zone,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "video_review_notes_review_id_version_index" ON "video_review_notes" ("review_id", "version")`,
    `ALTER TABLE "video_review_notes" ADD COLUMN IF NOT EXISTS "end_ms" integer`,
    `ALTER TABLE "video_review_notes" ADD COLUMN IF NOT EXISTS "kind" text`,
    `ALTER TABLE "video_review_notes" ADD COLUMN IF NOT EXISTS "x" real`,
    `ALTER TABLE "video_review_notes" ADD COLUMN IF NOT EXISTS "y" real`,
    `ALTER TABLE "video_review_notes" ADD COLUMN IF NOT EXISTS "area_width" real`,
    `ALTER TABLE "video_review_notes" ADD COLUMN IF NOT EXISTS "area_height" real`,
    `ALTER TABLE "video_reviews" ADD COLUMN IF NOT EXISTS "brief" text NOT NULL DEFAULT ''`,
    `ALTER TABLE "video_reviews" ADD COLUMN IF NOT EXISTS "links" jsonb NOT NULL DEFAULT '[]'::jsonb`,
    `ALTER TABLE "video_review_notes" ADD COLUMN IF NOT EXISTS "attachments" jsonb NOT NULL DEFAULT '[]'::jsonb`,
    `ALTER TABLE "video_review_versions" ADD COLUMN IF NOT EXISTS "light_state" text NOT NULL DEFAULT ''`,
    // Design pieces in the same review (docs/adr/doug-0010-design-review.md): the medium, each version's slides and
    // editable page, who edited it by hand, and the slide a note is on.
    `ALTER TABLE "video_reviews" ADD COLUMN IF NOT EXISTS "medium" text NOT NULL DEFAULT 'video'`,
    `ALTER TABLE "video_review_versions" ADD COLUMN IF NOT EXISTS "pages" jsonb NOT NULL DEFAULT '[]'::jsonb`,
    `ALTER TABLE "video_review_versions" ADD COLUMN IF NOT EXISTS "source_artifact_id" uuid`,
    `ALTER TABLE "video_review_versions" ADD COLUMN IF NOT EXISTS "edited_by" text`,
    `ALTER TABLE "video_review_notes" ADD COLUMN IF NOT EXISTS "page" integer`,
    // What follows an approval of a design piece at the approval portal (docs/adr/doug-0010-design-review.md §8).
    `ALTER TABLE "video_reviews" ADD COLUMN IF NOT EXISTS "portal_client" text`,
    `ALTER TABLE "video_reviews" ADD COLUMN IF NOT EXISTS "portal_card" text`,
    `ALTER TABLE "video_reviews" ADD COLUMN IF NOT EXISTS "delivery" jsonb`,
    `CREATE TABLE IF NOT EXISTS "portal_client_settings" (
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "client" text NOT NULL,
    "after_approve" text NOT NULL DEFAULT 'portal',
    "updated_by" text REFERENCES "users"("id") ON DELETE SET NULL,
    "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
    PRIMARY KEY ("org_id", "client")
  )`,
    // A client's name as the team shows it and whether the team hid it (ADR 9001, addendum 2026-11-18): the portal
    // itself has no rename or delete for a client.
    `ALTER TABLE "portal_client_settings" ADD COLUMN IF NOT EXISTS "display_name" text`,
    `ALTER TABLE "portal_client_settings" ADD COLUMN IF NOT EXISTS "hidden_at" timestamp with time zone`,
    // A client's board kind (ADR 9001 §21): null is the strategic schedule, by week and date; "production" a board of
    // the work's states, with no dates.
    `ALTER TABLE "portal_client_settings" ADD COLUMN IF NOT EXISTS "board_mode" text`,
    // Made in Gestão de projetos itself (docs/adr/doug-0111-project-management-name.md): a client or a project.
    `ALTER TABLE "portal_client_settings" ADD COLUMN IF NOT EXISTS "made_as" text`,
    // Whether client portal sending is optional or required before moving past production (docs/adr/doug-0202-portal-manual-stages.md).
    `ALTER TABLE "portal_client_settings" ADD COLUMN IF NOT EXISTS "portal_policy" text NOT NULL DEFAULT 'optional'`,
    // A person's video sent from a task, and the post around it (docs/adr/doug-0012-editor-delivery.md): who sent it,
    // the task it delivers, the post's cover and caption, the final kept and backed up, and each version's post copy.
    `ALTER TABLE "video_reviews" ADD COLUMN IF NOT EXISTS "sender_user_id" text`,
    `ALTER TABLE "video_reviews" ADD COLUMN IF NOT EXISTS "task_id" uuid`,
    `ALTER TABLE "video_reviews" ADD COLUMN IF NOT EXISTS "post" jsonb NOT NULL DEFAULT '{}'::jsonb`,
    `ALTER TABLE "video_reviews" ADD COLUMN IF NOT EXISTS "final" jsonb`,
    `CREATE INDEX IF NOT EXISTS "video_reviews_task_id_index" ON "video_reviews" ("task_id")`,
    `ALTER TABLE "video_review_versions" ADD COLUMN IF NOT EXISTS "post_state" text NOT NULL DEFAULT ''`,
    // A version's edit as a multi-track timeline (docs/adr/doug-0007-video-review.md, `video-timeline.ts`).
    `ALTER TABLE "video_review_versions" ADD COLUMN IF NOT EXISTS "timeline" jsonb`,
    // Reference videos measured once and bound where the work is, the reference a review follows and each version's QA
    // (docs/adr/doug-0007-video-review.md, addendum 2026-12-15).
    `CREATE TABLE IF NOT EXISTS "video_reference_blueprints" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "artifact_id" uuid NOT NULL,
    "artifact_version" integer NOT NULL DEFAULT 1,
    "sha256" text NOT NULL,
    "analyzer_version" text NOT NULL,
    "coverage" text NOT NULL,
    "blueprint" jsonb NOT NULL,
    "channel_id" uuid,
    "thread_id" uuid,
    "task_id" uuid,
    "review_id" uuid,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "video_reference_blueprints_org_id_sha256_analyzer_version_index" ON "video_reference_blueprints" ("org_id", "sha256", "analyzer_version")`,
    `CREATE INDEX IF NOT EXISTS "video_reference_blueprints_org_id_channel_id_updated_at_index" ON "video_reference_blueprints" ("org_id", "channel_id", "updated_at")`,
    `CREATE INDEX IF NOT EXISTS "video_reference_blueprints_org_id_task_id_index" ON "video_reference_blueprints" ("org_id", "task_id")`,
    `CREATE INDEX IF NOT EXISTS "video_reference_blueprints_org_id_review_id_index" ON "video_reference_blueprints" ("org_id", "review_id")`,
    `ALTER TABLE "video_reviews" ADD COLUMN IF NOT EXISTS "reference_id" uuid`,
    `ALTER TABLE "video_review_versions" ADD COLUMN IF NOT EXISTS "qa" jsonb`,
    `ALTER TABLE "video_review_versions" ADD COLUMN IF NOT EXISTS "scenes" jsonb`,
    // Rounds of changes asked of a person, their log, the client's own notes and where each person is told
    // (docs/adr/doug-0012-editor-delivery.md §10–§12).
    `ALTER TABLE "video_reviews" ADD COLUMN IF NOT EXISTS "portal_versions" jsonb NOT NULL DEFAULT '{}'::jsonb`,
    // Several videos in one task (doug-0012 §13): each its own review, numbered in the task.
    `ALTER TABLE "video_reviews" ADD COLUMN IF NOT EXISTS "task_part" integer`,
    `ALTER TABLE "video_reviews" ADD COLUMN IF NOT EXISTS "film" jsonb`,
    // Why a review was archived automatically (docs/adr/doug-0010-design-review.md: `files_removed` when all files were trashed).
    `ALTER TABLE "video_reviews" ADD COLUMN IF NOT EXISTS "archived_reason" text`,
    `ALTER TABLE "video_review_notes" ADD COLUMN IF NOT EXISTS "author_name" text`,
    `ALTER TABLE "video_review_notes" ADD COLUMN IF NOT EXISTS "external_id" text`,
    `ALTER TABLE "video_review_notes" ADD COLUMN IF NOT EXISTS "from_client" boolean NOT NULL DEFAULT false`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "video_review_notes_review_id_external_id_index" ON "video_review_notes" ("review_id", "external_id")`,
    `CREATE TABLE IF NOT EXISTS "video_review_rounds" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "review_id" uuid NOT NULL REFERENCES "video_reviews"("id") ON DELETE CASCADE,
    "version" integer NOT NULL,
    "for_user_id" text,
    "asked_by_user_id" text,
    "asked_by_name" text NOT NULL DEFAULT '',
    "from_client" boolean NOT NULL DEFAULT false,
    "notes" integer NOT NULL DEFAULT 0,
    "asked_at" timestamp with time zone NOT NULL DEFAULT now(),
    "notified" jsonb,
    "seen_at" timestamp with time zone,
    "answered_at" timestamp with time zone,
    "answered_version" integer
  )`,
    `CREATE INDEX IF NOT EXISTS "video_review_rounds_review_id_index" ON "video_review_rounds" ("review_id", "asked_at")`,
    `CREATE INDEX IF NOT EXISTS "video_review_rounds_org_id_for_user_id_index" ON "video_review_rounds" ("org_id", "for_user_id")`,
    `CREATE TABLE IF NOT EXISTS "review_whatsapp" (
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "user_id" text NOT NULL,
    "account_id" uuid NOT NULL,
    "chat_id" uuid NOT NULL,
    "updated_by" text,
    "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
    PRIMARY KEY ("org_id", "user_id")
  )`,
    // Media generation paid in credits (ADR doug-0011, `schema/media.ts`).
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "media_monthly_credits" integer NOT NULL DEFAULT 5000`,
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "media_ask_above" integer DEFAULT 500`,
    // Where its `generate_image` draws (docs/adr/doug-0159-images-from-a-plan.md): the wallet, or a ChatGPT or Gemini plan.
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "media_image_via" text NOT NULL DEFAULT 'wallet'`,
    `CREATE TABLE IF NOT EXISTS "media_generations" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "kind" text NOT NULL,
    "model" text NOT NULL,
    "prompt" text NOT NULL,
    "options" jsonb NOT NULL DEFAULT '{}'::jsonb,
    "credits" integer NOT NULL,
    "status" text NOT NULL DEFAULT 'running',
    "error" text,
    "user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
    "agent_id" uuid REFERENCES "agents"("id") ON DELETE SET NULL,
    "run_id" uuid,
    "channel_id" uuid,
    "thread_id" uuid,
    "artifact_id" uuid,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "finished_at" timestamp with time zone
  )`,
    `CREATE INDEX IF NOT EXISTS "media_generations_org" ON "media_generations" ("org_id", "created_at")`,
    `CREATE INDEX IF NOT EXISTS "media_generations_agent" ON "media_generations" ("agent_id", "created_at")`,
    // A Drive file's generation, read with the file (`generationOfArtifact`).
    `CREATE INDEX IF NOT EXISTS "media_generations_artifact" ON "media_generations" ("artifact_id") WHERE "artifact_id" IS NOT NULL`,
    // An agent's photo animated by state and the pictures made for it (docs/adr/doug-0167-animated-agent-pictures.md).
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "photo_moods" jsonb`,
    `CREATE TABLE IF NOT EXISTS "agent_pictures" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "agent_id" uuid NOT NULL REFERENCES "agents"("id") ON DELETE CASCADE,
    "user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
    "kind" text NOT NULL,
    "mood" text,
    "prompt" text NOT NULL,
    "style" text,
    "model" text NOT NULL,
    "credits" integer NOT NULL,
    "status" text NOT NULL DEFAULT 'running',
    "error" text,
    "source_photo" text,
    "loop" text,
    "file" text,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "finished_at" timestamp with time zone
  )`,
    `CREATE INDEX IF NOT EXISTS "agent_pictures_agent" ON "agent_pictures" ("agent_id", "created_at")`,
    `CREATE INDEX IF NOT EXISTS "agent_pictures_org" ON "agent_pictures" ("org_id")`,
    // Each connected computer's measurements and the level applied there (docs/adr/doug-0076-computer-calibration.md).
    `CREATE TABLE IF NOT EXISTS "machine_calibrations" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "machine_id" uuid NOT NULL REFERENCES "machines"("id") ON DELETE CASCADE,
    "status" text NOT NULL DEFAULT 'running',
    "area" text NOT NULL,
    "mode" text NOT NULL,
    "cause" text,
    "error" text,
    "recommendation" jsonb,
    "recommended_level" text,
    "applied_level" text,
    "applied_limits" jsonb,
    "previous_limits" jsonb,
    "applied_at" timestamp with time zone,
    "requested_by" text REFERENCES "users"("id") ON DELETE SET NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "finished_at" timestamp with time zone
  )`,
    `CREATE INDEX IF NOT EXISTS "machine_calibrations_machine" ON "machine_calibrations" ("machine_id", "created_at")`,
    // The companies that asked for DougBot on the page ("Quero o DougBot na minha empresa"), and the team's list of them.
    `CREATE TABLE IF NOT EXISTS "company_requests" (
    "id" uuid PRIMARY KEY,
    "name" text NOT NULL,
    "email" text NOT NULL,
    "whatsapp" text NOT NULL,
    "company" text NOT NULL,
    "team_size" text NOT NULL,
    "interests" text[] NOT NULL DEFAULT '{}'::text[],
    "message" text NOT NULL DEFAULT '',
    "locale" text NOT NULL DEFAULT 'en',
    "source" text NOT NULL DEFAULT 'companies',
    "consent_at" timestamp with time zone NOT NULL,
    "consent_version" text NOT NULL,
    "confirmed_at" timestamp with time zone,
    "confirm_token_hash" text,
    "confirm_sent_at" timestamp with time zone,
    "confirm_sends" integer NOT NULL DEFAULT 0,
    "resend_at" timestamp with time zone,
    "resend_token_hash" text,
    "resend_data" jsonb,
    "confirmed_updated_at" timestamp with time zone,
    "delete_token_hash" text,
    "delete_token_at" timestamp with time zone,
    "status" text NOT NULL DEFAULT 'new',
    "client_code" text,
    "notes" text NOT NULL DEFAULT '',
    "invited_at" timestamp with time zone,
    "invited_by_user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    // A server that already has the table gets the double opt-in's columns, and its requests as confirmed (the
    // confirmation came after them: an owner's list of companies is not emptied by an update).
    `ALTER TABLE "company_requests" ADD COLUMN IF NOT EXISTS "confirmed_at" timestamp with time zone`,
    `ALTER TABLE "company_requests" ADD COLUMN IF NOT EXISTS "confirm_token_hash" text`,
    `ALTER TABLE "company_requests" ADD COLUMN IF NOT EXISTS "confirm_sent_at" timestamp with time zone`,
    `ALTER TABLE "company_requests" ADD COLUMN IF NOT EXISTS "confirm_sends" integer NOT NULL DEFAULT 0`,
    `ALTER TABLE "company_requests" ADD COLUMN IF NOT EXISTS "resend_at" timestamp with time zone`,
    `ALTER TABLE "company_requests" ADD COLUMN IF NOT EXISTS "resend_token_hash" text`,
    `ALTER TABLE "company_requests" ADD COLUMN IF NOT EXISTS "resend_data" jsonb`,
    `ALTER TABLE "company_requests" ADD COLUMN IF NOT EXISTS "confirmed_updated_at" timestamp with time zone`,
    // The delete link the confirmation email carries (the person's own erasure, apart from the team's token).
    `ALTER TABLE "company_requests" ADD COLUMN IF NOT EXISTS "delete_token_hash" text`,
    `ALTER TABLE "company_requests" ADD COLUMN IF NOT EXISTS "delete_token_at" timestamp with time zone`,
    // A request written before the confirmation existed counts as confirmed at its own date.
    BACKFILL_COMPANY_REQUESTS_CONFIRMED,
    `CREATE UNIQUE INDEX IF NOT EXISTS "company_requests_email" ON "company_requests" ("email")`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "company_requests_client_code"
     ON "company_requests" ("client_code") WHERE "client_code" IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "company_requests_confirm_token" ON "company_requests" ("confirm_token_hash")`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "company_requests_delete_token"
     ON "company_requests" ("delete_token_hash") WHERE "delete_token_hash" IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS "company_requests_status" ON "company_requests" ("status", "created_at", "id")`,
    `CREATE INDEX IF NOT EXISTS "company_requests_created" ON "company_requests" ("created_at", "id")`,
    `CREATE INDEX IF NOT EXISTS "company_requests_retention" ON "company_requests" ("status", "updated_at")`,
    // What the buttons of the server's cards do (docs/adr/doug-0020-doug-sector-cards.md, `schema/sector-cards.ts`).
    `CREATE TABLE IF NOT EXISTS "block_actions" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "artifact_id" uuid NOT NULL REFERENCES "artifacts"("id") ON DELETE CASCADE,
    "act" text NOT NULL,
    "kind" text NOT NULL,
    "payload" jsonb NOT NULL DEFAULT '{}'::jsonb,
    "for_user_id" text REFERENCES "users"("id") ON DELETE CASCADE,
    "done_at" timestamp with time zone,
    "done_by_user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "block_actions_act" ON "block_actions" ("artifact_id", "act")`,
    `CREATE INDEX IF NOT EXISTS "block_actions_org" ON "block_actions" ("org_id", "created_at")`,
    // One agent in several workspaces, trained as one (ADR doug-0013).
    `CREATE TABLE IF NOT EXISTS "agent_twins" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
    "created_by_user_id" text REFERENCES "users"("id") ON DELETE set null,
    "base" jsonb DEFAULT '{}'::jsonb NOT NULL,
    "fingerprint" text,
    "syncing_until" timestamp with time zone,
    "synced_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "twin_id" uuid REFERENCES "agent_twins"("id") ON DELETE set null`,
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "twin_off" boolean DEFAULT false NOT NULL`,
    `CREATE INDEX IF NOT EXISTS "agents_twin_id_index" ON "agents" ("twin_id")`,
    `ALTER TABLE "context_items" ADD COLUMN IF NOT EXISTS "twin_key" uuid`,
    // How far a memory goes among an agent's copies (ADR doug-0013 addendum 2026-11-19): `all`, `here`, null by its kind.
    `ALTER TABLE "context_items" ADD COLUMN IF NOT EXISTS "reach" text`,
    // Where agents working for a person use the browser: the server's computers or their own (ADR doug-0021).
    `ALTER TABLE "organization_members" ADD COLUMN IF NOT EXISTS "browser_computer_id" uuid`,
    `CREATE INDEX IF NOT EXISTS "context_items_twin_key_index" ON "context_items" ("twin_key")`,
    // An MCP server's OAuth client per redirect URI and name it was registered with (`schema/connectors.ts`): a new
    // registration when either changes, the old one kept for the connections that renew with it. Rows registered before
    // carry nulls, which never collide.
    `ALTER TABLE "oauth_clients" ADD COLUMN IF NOT EXISTS "redirect_uri" text`,
    `ALTER TABLE "oauth_clients" ADD COLUMN IF NOT EXISTS "client_name" text`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "oauth_clients_org_issuer_client" ON "oauth_clients" ("org_id", "issuer", "redirect_uri", "client_name")`,
    `DROP INDEX IF EXISTS "oauth_clients_org_issuer"`,
    // The project's indexes for lookups that scanned whole tables (its migrations 0283_run_id_indexes and
    // 0285_query_sweep), built here ahead of them: Drizzle never runs a migration older than the last one it ran, so
    // those two can't come before the project's 0281 and 0282. Same names and IF NOT EXISTS, so when the migrations
    // arrive they find them built and leave them as they are.
    `CREATE INDEX IF NOT EXISTS "usage_records_run_id_index" ON "usage_records" USING btree ("run_id")`,
    `CREATE INDEX IF NOT EXISTS "routine_runs_agent_run_id_index" ON "routine_runs" USING btree ("agent_run_id")`,
    `CREATE INDEX IF NOT EXISTS "messages_agent_run_id_index" ON "messages" USING btree ("agent_run_id") WHERE "messages"."agent_run_id" is not null`,
    `CREATE INDEX IF NOT EXISTS "agent_budget_periods_org_id_period_start_index" ON "agent_budget_periods" USING btree ("org_id","period_start")`,
    `CREATE INDEX IF NOT EXISTS "agent_run_steps_tool_call_run_idx" ON "agent_run_steps" USING btree ("run_id","seq") WHERE "agent_run_steps"."kind" = 'tool_call'`,
    `CREATE INDEX IF NOT EXISTS "agent_runs_org_id_brain_session_id_index" ON "agent_runs" USING btree ("org_id","brain_session_id") WHERE "agent_runs"."brain_session_id" is not null`,
    `CREATE INDEX IF NOT EXISTS "agent_scopes_connection_id_index" ON "agent_scopes" USING btree ("connection_id") WHERE "agent_scopes"."connection_id" is not null`,
    // The approval portal kept in this server (docs/adr/doug-0031-embedded-approval-portal.md, `schema/portal.ts`).
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "portal_brand" jsonb`,
    // The WhatsApp number its notices go out as, and how long two notices of the same client wait to become one.
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "portal_notice_number" uuid`,
    // Who chose that number: a person's id, with no foreign key here as its number's own added column has none.
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "portal_notice_number_by" text`,
    `CREATE TABLE IF NOT EXISTS "portal_notices" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "client" text NOT NULL,
    "channel" text NOT NULL,
    "contact_id" text,
    "post_id" uuid,
    "version" integer,
    "at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "portal_notices_client" ON "portal_notices" ("org_id", "client", "at")`,
    `CREATE INDEX IF NOT EXISTS "portal_notices_outcome" ON "portal_notices" ("org_id", "client", "channel", "contact_id", "at")`,
    `CREATE TABLE IF NOT EXISTS "portal_clients" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "client" text NOT NULL,
    "name" text NOT NULL,
    "contacts" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "color" text,
    "logo" text,
    "created_by" text REFERENCES "users"("id") ON DELETE SET NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "portal_clients_org_client" ON "portal_clients" ("org_id", "client")`,
    // The language a client's notices are written in (docs/adr/doug-0031-embedded-approval-portal.md §8): null is the
    // workspace owner's own.
    `ALTER TABLE "portal_clients" ADD COLUMN IF NOT EXISTS "locale" text`,
    `CREATE TABLE IF NOT EXISTS "portal_client_links" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "client_id" uuid NOT NULL REFERENCES "portal_clients"("id") ON DELETE CASCADE,
    "token_hash" text NOT NULL,
    "created_by" text REFERENCES "users"("id") ON DELETE SET NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "last_used_at" timestamp with time zone,
    "revoked_at" timestamp with time zone
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "portal_client_links_token" ON "portal_client_links" ("token_hash")`,
    `CREATE INDEX IF NOT EXISTS "portal_client_links_client" ON "portal_client_links" ("org_id", "client_id")`,
    `CREATE TABLE IF NOT EXISTS "portal_posts" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "client" text NOT NULL,
    "title" text NOT NULL DEFAULT '',
    "type" text NOT NULL DEFAULT 'image',
    "status" text NOT NULL DEFAULT 'sent',
    "caption" text NOT NULL DEFAULT '',
    "editor" text,
    "video" boolean NOT NULL DEFAULT false,
    "version" integer NOT NULL DEFAULT 1,
    "scheduled_for" timestamp with time zone,
    "released" boolean NOT NULL DEFAULT false,
    "published_at" timestamp with time zone,
    "post_url" text,
    "card" text,
    "seen_at" timestamp with time zone,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "portal_posts_client" ON "portal_posts" ("org_id", "client", "updated_at")`,
    `CREATE TABLE IF NOT EXISTS "portal_post_archive" (
    "post_id" uuid PRIMARY KEY REFERENCES "portal_posts"("id") ON DELETE CASCADE,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "client" text NOT NULL,
    "archived_by" text,
    "reason" text,
    "archived_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "portal_post_archive_org_client" ON "portal_post_archive" ("org_id", "client", "archived_at")`,
    `CREATE TABLE IF NOT EXISTS "portal_post_files" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "post_id" uuid NOT NULL REFERENCES "portal_posts"("id") ON DELETE CASCADE,
    "version" integer NOT NULL DEFAULT 1,
    "position" integer NOT NULL DEFAULT 0,
    "role" text NOT NULL DEFAULT 'media',
    "name" text NOT NULL,
    "content_type" text NOT NULL,
    "size" integer NOT NULL DEFAULT 0,
    "blob_key" text NOT NULL,
    "storage_config_id" uuid,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "portal_post_files_post" ON "portal_post_files" ("post_id", "version", "role", "position")`,
    `CREATE TABLE IF NOT EXISTS "portal_post_notes" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "post_id" uuid NOT NULL REFERENCES "portal_posts"("id") ON DELETE CASCADE,
    "version" integer NOT NULL DEFAULT 1,
    "at_seconds" real,
    "page" integer,
    "x" real,
    "y" real,
    "text" text NOT NULL,
    "files" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "by" text,
    "kind" text,
    "at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "portal_post_notes_post" ON "portal_post_notes" ("post_id", "at")`,
    // The client's marks as drafts, said aloud, with prints and links (docs/adr/doug-0105-client-portal-loop.md §4).
    `ALTER TABLE "portal_post_notes" ADD COLUMN IF NOT EXISTS "draft" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "portal_post_notes" ADD COLUMN IF NOT EXISTS "voice" jsonb`,
    `ALTER TABLE "portal_post_notes" ADD COLUMN IF NOT EXISTS "attachments" jsonb NOT NULL DEFAULT '[]'::jsonb`,
    `ALTER TABLE "portal_post_notes" ADD COLUMN IF NOT EXISTS "links" jsonb NOT NULL DEFAULT '[]'::jsonb`,
    `ALTER TABLE "portal_clients" ADD COLUMN IF NOT EXISTS "handle" text`,
    // A post's history and the client's notices (doug-0105 §4).
    `CREATE TABLE IF NOT EXISTS "portal_post_events" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "post_id" uuid NOT NULL REFERENCES "portal_posts"("id") ON DELETE CASCADE,
    "client" text NOT NULL,
    "kind" text NOT NULL,
    "version" integer NOT NULL DEFAULT 1,
    "by" text,
    "text" text,
    "at" timestamp with time zone NOT NULL DEFAULT now(),
    "client_read_at" timestamp with time zone
  )`,
    `CREATE INDEX IF NOT EXISTS "portal_post_events_post" ON "portal_post_events" ("post_id", "at")`,
    `CREATE INDEX IF NOT EXISTS "portal_post_events_client" ON "portal_post_events" ("org_id", "client", "at")`,
    `CREATE TABLE IF NOT EXISTS "portal_cards" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "client" text NOT NULL,
    "title" text NOT NULL DEFAULT '',
    "type" text NOT NULL DEFAULT 'image',
    "state" text NOT NULL DEFAULT 'todo',
    "caption" text NOT NULL DEFAULT '',
    "date" text,
    "produce_on" text,
    "editor" text,
    "owner" text,
    "note" text NOT NULL DEFAULT '',
    "files" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "list" uuid,
    "order" integer NOT NULL DEFAULT 0,
    "description" text NOT NULL DEFAULT '',
    "labels" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "members" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "checklist" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "comments" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "item" text,
    "task" text,
    "done" boolean NOT NULL DEFAULT false,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "portal_cards_org_client" ON "portal_cards" ("org_id", "client", "order")`,
    // Per-card manual workflow state and history (docs/adr/doug-0202-portal-manual-stages.md).
    `CREATE TABLE IF NOT EXISTS "portal_card_workflow" (
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "client" text NOT NULL,
    "card_id" text NOT NULL,
    "stage" text NOT NULL,
    "approval_channel" text,
    "approval_note" text,
    "approved_by_user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
    "approved_at" timestamp with time zone,
    "delivered_by_user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
    "delivered_at" timestamp with time zone,
    "updated_by_user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
    "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
    PRIMARY KEY ("org_id", "card_id")
  )`,
    `CREATE INDEX IF NOT EXISTS "portal_card_workflow_org_client" ON "portal_card_workflow" ("org_id", "client")`,
    `CREATE TABLE IF NOT EXISTS "portal_card_events" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "client" text NOT NULL,
    "card_id" text NOT NULL,
    "kind" text NOT NULL,
    "from_stage" text,
    "to_stage" text,
    "channel" text,
    "note" text,
    "by_user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "portal_card_events_org_card" ON "portal_card_events" ("org_id", "card_id", "created_at")`,
    `CREATE TABLE IF NOT EXISTS "portal_card_archives" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "card_id" text NOT NULL,
    "client" text NOT NULL,
    "title" text NOT NULL DEFAULT '',
    "type" text NOT NULL DEFAULT 'image',
    "item" text,
    "task" text,
    "files" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "snapshot" jsonb NOT NULL DEFAULT '{}'::jsonb,
    "archived_by" text,
    "archived_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "portal_card_archives_org_card" ON "portal_card_archives" ("org_id", "card_id")`,
    `CREATE INDEX IF NOT EXISTS "portal_card_archives_org_item" ON "portal_card_archives" ("org_id", "item")`,
    // Recoverable backup of card files: a card's files are never permanently dropped when removed, replaced or deleted.
    `CREATE TABLE IF NOT EXISTS "portal_card_file_backups" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "client" text NOT NULL,
    "card_id" text NOT NULL,
    "card_title" text NOT NULL DEFAULT '',
    "card_type" text NOT NULL DEFAULT 'image',
    "card_snapshot" jsonb NOT NULL DEFAULT '{}'::jsonb,
    "artifact_id" text NOT NULL,
    "file_name" text NOT NULL DEFAULT '',
    "blob_key" text,
    "reason" text NOT NULL,
    "by" text,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "restored_at" timestamp with time zone
  )`,
    `CREATE INDEX IF NOT EXISTS "portal_card_file_backups_org_card" ON "portal_card_file_backups" ("org_id", "card_id", "created_at")`,
    `CREATE INDEX IF NOT EXISTS "portal_card_file_backups_org_client" ON "portal_card_file_backups" ("org_id", "client", "created_at")`,
    `CREATE TABLE IF NOT EXISTS "portal_lists" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "client" text NOT NULL,
    "name" text NOT NULL,
    "kind" text NOT NULL DEFAULT 'plan',
    "position" integer NOT NULL DEFAULT 0,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "portal_lists_org_client" ON "portal_lists" ("org_id", "client", "position")`,
    // A schedule list's own week (docs/adr/doug-0057-redesign-vidro-celular.md, addendum 2026-11-22).
    `ALTER TABLE "portal_lists" ADD COLUMN IF NOT EXISTS "starts_on" text`,
    `ALTER TABLE "portal_lists" ADD COLUMN IF NOT EXISTS "ends_on" text`,
    // Whether the workers' one pass gave a list made before weeks existed its week (`backfillListWeeks`, never at boot:
    // a card's date is tenant data). Null: not yet; lists made from now on are born marked.
    `ALTER TABLE "portal_lists" ADD COLUMN IF NOT EXISTS "week_backfilled" boolean`,
    `ALTER TABLE "portal_lists" ALTER COLUMN "week_backfilled" SET DEFAULT true`,
    `CREATE TABLE IF NOT EXISTS "portal_labels" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "name" text NOT NULL,
    "color" text NOT NULL DEFAULT 'gray',
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "portal_labels_org" ON "portal_labels" ("org_id", "created_at")`,
    `CREATE TABLE IF NOT EXISTS "portal_jobs" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "state" text NOT NULL DEFAULT 'done',
    "client" text NOT NULL,
    "item" text,
    "title" text,
    "missing" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "error" text,
    "key" text,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "portal_jobs_key" ON "portal_jobs" ("org_id", "key")`,
    `CREATE TABLE IF NOT EXISTS "portal_uploads" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "name" text NOT NULL,
    "content_type" text NOT NULL,
    "size" integer NOT NULL DEFAULT 0,
    "blob_key" text NOT NULL,
    "storage_config_id" uuid,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "portal_uploads_org" ON "portal_uploads" ("org_id", "created_at")`,
    // Phone calls (docs/adr/doug-0035-phone-calls.md): each owner's line to their calling service, and each call an agent
    // made, so what was said comes back to the conversation that asked for it.
    `CREATE TABLE IF NOT EXISTS "phone_lines" (
    "user_id" text PRIMARY KEY NOT NULL REFERENCES "users"("id") ON DELETE cascade,
    "url" text NOT NULL,
    "from_number" text NOT NULL DEFAULT '',
    "ciphertext" text NOT NULL,
    "wrapped_data_key" text NOT NULL,
    "kek_id" text NOT NULL,
    "token_hint" text NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
    `CREATE TABLE IF NOT EXISTS "phone_calls" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "agent_id" uuid NOT NULL REFERENCES "agents"("id") ON DELETE cascade,
    "run_id" uuid,
    "channel_id" uuid NOT NULL,
    "thread_id" uuid,
    "trigger_message_id" uuid,
    "requested_by" text REFERENCES "users"("id") ON DELETE set null,
    "line_user_id" text,
    "to" text NOT NULL,
    "brief" text NOT NULL,
    "status" text NOT NULL DEFAULT 'calling',
    "hook_hash" text NOT NULL,
    "provider_call_id" text,
    "seconds" integer,
    "lines" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "ended_at" timestamp with time zone
  )`,
    `CREATE INDEX IF NOT EXISTS "phone_calls_org_id_created_at_index" ON "phone_calls" ("org_id", "created_at")`,
    // Each person's own number for "Me ligue" (docs/adr/doug-0055-redesign-vidro.md).
    `CREATE TABLE IF NOT EXISTS "person_phones" (
    "user_id" text PRIMARY KEY NOT NULL REFERENCES "users"("id") ON DELETE cascade,
    "number" text NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
    // One conversation's long-lived CLI session per agent (docs/adr/doug-0068-agent-as-cli-session.md §2).
    `CREATE TABLE IF NOT EXISTS "agent_cli_sessions" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "agent_id" uuid NOT NULL REFERENCES "agents"("id") ON DELETE cascade,
    "conversation" uuid NOT NULL,
    "brain" text NOT NULL,
    "session_id" text NOT NULL,
    "machine_id" uuid NOT NULL,
    "account_id" uuid,
    "state" text NOT NULL DEFAULT 'live',
    "delivered" jsonb,
    "turns" integer NOT NULL DEFAULT 0,
    "reviewed_turns" integer NOT NULL DEFAULT 0,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "last_turn_at" timestamp with time zone DEFAULT now() NOT NULL,
    "unloaded_at" timestamp with time zone
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "agent_cli_sessions_org_id_agent_id_conversation_brain_index" ON "agent_cli_sessions" ("org_id", "agent_id", "conversation", "brain")`,
    `CREATE INDEX IF NOT EXISTS "agent_cli_sessions_state_last_turn_at_index" ON "agent_cli_sessions" ("state", "last_turn_at")`,
    // Per-session context budget, compaction brakes and standing key (docs/adr/doug-0093-stable-cli-session.md).
    `CREATE TABLE IF NOT EXISTS "brain_sessions" (
    "id" text PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "agent_id" uuid NOT NULL REFERENCES "agents"("id") ON DELETE cascade,
    "channel_id" uuid NOT NULL,
    "thread_root_id" uuid,
    "provider" text NOT NULL,
    "machine_id" uuid,
    "account_id" uuid,
    "pinned_model" text,
    "standing_key" text,
    "last_used_tokens" integer,
    "context_window" integer,
    "compaction_pending" boolean NOT NULL DEFAULT false,
    "compaction_instructions" text,
    "compaction_stopped_reason" text,
    "ineffective_compactions" integer NOT NULL DEFAULT 0,
    "failed_compactions" integer NOT NULL DEFAULT 0,
    "last_compacted_tokens" integer,
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "brain_sessions_org_id_agent_id_channel_id_thread_root_id_index" ON "brain_sessions" ("org_id", "agent_id", "channel_id", "thread_root_id")`,
    `ALTER TABLE "brain_sessions" ADD COLUMN IF NOT EXISTS "compaction_instructions" text`,
    // A CLI session's work as it happened (docs/adr/doug-0068-agent-as-cli-session.md §9).
    `CREATE TABLE IF NOT EXISTS "agent_work_events" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "agent_id" uuid NOT NULL REFERENCES "agents"("id") ON DELETE cascade,
    "run_id" uuid NOT NULL,
    "seq" integer NOT NULL,
    "type" text NOT NULL,
    "payload" jsonb NOT NULL DEFAULT '{}'::jsonb,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "agent_work_events_run_id_seq_index" ON "agent_work_events" ("run_id", "seq")`,
    `CREATE INDEX IF NOT EXISTS "agent_work_events_org_id_agent_id_created_at_index" ON "agent_work_events" ("org_id", "agent_id", "created_at")`,
    // A conversation's sessions, "Nova sessão" (docs/adr/doug-0056-conversation-sessions.md).
    `CREATE TABLE IF NOT EXISTS "conversation_sessions" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "channel_id" uuid NOT NULL,
    "started_by" text REFERENCES "users"("id") ON DELETE set null,
    "started_at" timestamp with time zone DEFAULT now() NOT NULL,
    "continues_id" uuid,
    "spans" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "held_run_ids" jsonb NOT NULL DEFAULT '[]'::jsonb
  )`,
    `CREATE INDEX IF NOT EXISTS "conversation_sessions_org_id_channel_id_started_at_index" ON "conversation_sessions" ("org_id", "channel_id", "started_at")`,
    // A tab's name a person chose (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-12-11).
    `CREATE TABLE IF NOT EXISTS "conversation_session_names" (
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "channel_id" uuid NOT NULL,
    "tab" text NOT NULL,
    "title" text NOT NULL,
    "named_by" text REFERENCES "users"("id") ON DELETE set null,
    "named_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "conversation_session_names_channel_id_tab_pk" PRIMARY KEY ("channel_id", "tab")
  )`,
    `CREATE INDEX IF NOT EXISTS "conversation_session_names_org_id_channel_id_index" ON "conversation_session_names" ("org_id", "channel_id")`,
    // A closed session compacted into knowledge (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-11-21).
    `CREATE TABLE IF NOT EXISTS "session_summaries" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "channel_id" uuid NOT NULL,
    "session_id" uuid,
    "closed_by" uuid NOT NULL,
    "from_at" timestamp with time zone,
    "until_at" timestamp with time zone NOT NULL,
    "status" text NOT NULL DEFAULT 'pending',
    "title" text,
    "summary" text,
    "digest" jsonb,
    "distilled" jsonb,
    "item_id" uuid,
    "items" integer NOT NULL DEFAULT 0,
    "last_error" text,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "session_summaries_closed_by_index" ON "session_summaries" ("closed_by")`,
    `CREATE INDEX IF NOT EXISTS "session_summaries_org_id_channel_id_until_at_index" ON "session_summaries" ("org_id", "channel_id", "until_at")`,
    // The voice of the calls (docs/adr/doug-0035-phone-calls.md, addendum 2026-11-19): chosen per workspace, offered by
    // the line, and kept on each call with what it cost in credits.
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "phone_engine" text`,
    `ALTER TABLE "organization_settings" ALTER COLUMN "phone_engine" DROP NOT NULL`,
    `ALTER TABLE "organization_settings" ALTER COLUMN "phone_engine" DROP DEFAULT`,
    `ALTER TABLE "phone_lines" ADD COLUMN IF NOT EXISTS "engines" jsonb NOT NULL DEFAULT '["gpt-live"]'::jsonb`,
    `ALTER TABLE "phone_calls" ADD COLUMN IF NOT EXISTS "engine" text NOT NULL DEFAULT 'gpt-live'`,
    `ALTER TABLE "phone_calls" ADD COLUMN IF NOT EXISTS "credits" integer`,
    // Native live call controls, recording and verified caller ID (docs/adr/doug-0035-phone-calls.md, addendum 2026-12-04).
    `ALTER TABLE "phone_lines" ADD COLUMN IF NOT EXISTS "capabilities" jsonb NOT NULL DEFAULT '[]'::jsonb`,
    `ALTER TABLE "phone_calls" ADD COLUMN IF NOT EXISTS "from_number" text`,
    `ALTER TABLE "phone_calls" ADD COLUMN IF NOT EXISTS "name" text`,
    `ALTER TABLE "phone_calls" ADD COLUMN IF NOT EXISTS "answered_at" timestamp with time zone`,
    `ALTER TABLE "phone_calls" ADD COLUMN IF NOT EXISTS "taken_over_by" text REFERENCES "users"("id") ON DELETE SET NULL`,
    `ALTER TABLE "phone_calls" ADD COLUMN IF NOT EXISTS "taken_over_at" timestamp with time zone`,
    `ALTER TABLE "phone_calls" ADD COLUMN IF NOT EXISTS "recording_blob_key" text`,
    `ALTER TABLE "phone_calls" ADD COLUMN IF NOT EXISTS "recording_storage_config_id" uuid`,
    `ALTER TABLE "phone_calls" ADD COLUMN IF NOT EXISTS "recording_mime" text`,
    `ALTER TABLE "person_phones" ADD COLUMN IF NOT EXISTS "verified_at" timestamp with time zone`,
    `ALTER TABLE "person_phones" ADD COLUMN IF NOT EXISTS "verify_line_url" text`,
    `ALTER TABLE "person_phones" ADD COLUMN IF NOT EXISTS "use_as_caller_id" boolean NOT NULL DEFAULT true`,
    `ALTER TABLE "person_phones" ADD COLUMN IF NOT EXISTS "verify_number" text`,
    `ALTER TABLE "person_phones" ADD COLUMN IF NOT EXISTS "verify_code" text`,
    `ALTER TABLE "person_phones" ADD COLUMN IF NOT EXISTS "verify_hook_hash" text`,
    `ALTER TABLE "person_phones" ADD COLUMN IF NOT EXISTS "verify_expires_at" timestamp with time zone`,
    // The Drive's folders, a file's folder and a draft's end (docs/adr/doug-0036-drive-folders.md).
    `CREATE TABLE IF NOT EXISTS "drive_folders" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "parent_id" uuid REFERENCES "drive_folders"("id") ON DELETE SET NULL,
    "name" text NOT NULL,
    "created_by_type" text NOT NULL,
    "created_by_id" text NOT NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "drive_folders_org" ON "drive_folders" ("org_id", "parent_id")`,
    // One name per place, whatever its case: an agent filing into "clientes" finds "Clientes".
    `CREATE UNIQUE INDEX IF NOT EXISTS "drive_folders_name" ON "drive_folders"
     ("org_id", coalesce("parent_id", '00000000-0000-0000-0000-000000000000'::uuid), lower("name"))`,
    `ALTER TABLE "artifacts" ADD COLUMN IF NOT EXISTS "folder_id" uuid REFERENCES "drive_folders"("id") ON DELETE SET NULL`,
    `ALTER TABLE "artifacts" ADD COLUMN IF NOT EXISTS "expires_at" timestamp with time zone`,
    `CREATE INDEX IF NOT EXISTS "artifacts_folder" ON "artifacts" ("org_id", "folder_id")`,
    `CREATE INDEX IF NOT EXISTS "artifacts_expires" ON "artifacts" ("expires_at") WHERE "expires_at" IS NOT NULL AND "deleted_at" IS NULL`,
    // Approved versions of a conversation's deliveries (docs/adr/doug-0195-delivery-kit.md).
    `CREATE TABLE IF NOT EXISTS "artifact_approvals" (
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "artifact_id" uuid NOT NULL REFERENCES "artifacts"("id") ON DELETE CASCADE,
    "version" integer NOT NULL,
    "approved_by_user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
    "approved_at" timestamp with time zone NOT NULL DEFAULT now(),
    PRIMARY KEY ("artifact_id", "version")
  )`,
    `CREATE INDEX IF NOT EXISTS "artifact_approvals_org" ON "artifact_approvals" ("org_id", "artifact_id")`,
    // Live Activities on iPhones (docs/adr/doug-0021-lock-screen.md): the run a person waits on, on their lock screen.
    `CREATE TABLE IF NOT EXISTS "live_activities" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
    "run_id" uuid NOT NULL,
    "agent_id" uuid NOT NULL,
    "token" text NOT NULL,
    "app_id" text,
    "apns_sandbox" boolean DEFAULT false NOT NULL,
    "locale" text NOT NULL,
    "state" jsonb,
    "sent_at" timestamp with time zone,
    "ended_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "live_activities_token_unique" UNIQUE("token")
  )`,
    `CREATE INDEX IF NOT EXISTS "live_activities_run_id_index" ON "live_activities" USING btree ("run_id")`,
    `CREATE INDEX IF NOT EXISTS "live_activities_open_idx" ON "live_activities" USING btree ("created_at") WHERE "live_activities"."ended_at" is null`,
    // One activity per person and workspace (docs/adr/doug-0021-lock-screen.md, addendum 2026-12-04): their work since
    // `since`, no single run; `present_until` while the app shows it itself.
    `ALTER TABLE "live_activities" ALTER COLUMN "run_id" DROP NOT NULL`,
    `ALTER TABLE "live_activities" ALTER COLUMN "agent_id" DROP NOT NULL`,
    `ALTER TABLE "live_activities" ADD COLUMN IF NOT EXISTS "since" timestamp with time zone`,
    `ALTER TABLE "live_activities" ADD COLUMN IF NOT EXISTS "present_until" timestamp with time zone`,
    // Each assignee's tasks in a queue, in the order they reached them (docs/adr/doug-0022-task-queue-order.md): lowest
    // first, null with no assignee. Open tasks already assigned line up once, when the column comes, by when they were
    // assigned (their last "assigned" event), or made when none.
    `DO $$ BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'issues' AND column_name = 'queue_position'
    ) THEN
      ALTER TABLE "issues" ADD COLUMN "queue_position" double precision;
      UPDATE "issues" AS i SET "queue_position" = q.position
      FROM (
        SELECT t.id, row_number() OVER (
          PARTITION BY t.org_id, t.assignee_type, t.assignee_id
          ORDER BY coalesce(
            (SELECT max(a.created_at) FROM "issue_activity" a WHERE a.issue_id = t.id AND a.event = 'assigned'),
            t.created_at
          ), t.number
        )::double precision AS position
        FROM "issues" t
        WHERE t.assignee_id IS NOT NULL AND t.status IN ('todo', 'in_progress', 'in_review')
      ) AS q
      WHERE i.id = q.id;
    END IF;
  END $$`,
    // Several assignees on a task (ADR 0188; the original project's migration 0281_issue_assignees, which this fork's
    // journal can't take): made once, when the table comes, carrying each task's assignee over as the first of its list
    // with its place in that assignee's queue (ADR doug-0022, addendum 2026-11-20); an archived agent or a person who
    // left is not carried. Only once: nothing writes the old columns after, so reading them again would bring back
    // someone taken off a task.
    `DO $$ BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'issue_assignees'
    ) THEN
      CREATE TABLE "issue_assignees" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
        "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
        "issue_id" uuid NOT NULL REFERENCES "issues"("id") ON DELETE cascade,
        "assignee_type" text NOT NULL,
        "assignee_id" text NOT NULL,
        "position" integer DEFAULT 0 NOT NULL,
        "queue_position" double precision,
        "created_at" timestamp with time zone DEFAULT now() NOT NULL,
        CONSTRAINT "issue_assignees_issueId_assigneeType_assigneeId_unique" UNIQUE("issue_id","assignee_type","assignee_id")
      );
      CREATE INDEX "issue_assignees_org_id_assignee_type_assignee_id_index"
        ON "issue_assignees" USING btree ("org_id","assignee_type","assignee_id");
      INSERT INTO "issue_assignees" ("org_id", "issue_id", "assignee_type", "assignee_id", "position", "queue_position")
      SELECT i."org_id", i."id", i."assignee_type", i."assignee_id", 0, i."queue_position"
      FROM "issues" i
      WHERE i."assignee_id" IS NOT NULL
        AND ((i."assignee_type" = 'agent' AND EXISTS (SELECT 1 FROM "agents" a
            WHERE a."id"::text = i."assignee_id" AND a."org_id" = i."org_id" AND a."archived_at" IS NULL))
          OR (i."assignee_type" = 'person' AND EXISTS (SELECT 1 FROM "organization_members" m
            WHERE m."user_id" = i."assignee_id" AND m."org_id" = i."org_id")));
    END IF;
  END $$`,
    // A separate request sent while a run worked, left for after its task (ADR 0112 addendum 2026-11-18): the
    // original project numbers it as a migration this fork's journal doesn't have yet.
    `ALTER TABLE "agent_runs" ADD COLUMN IF NOT EXISTS "after_message_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL`,
    // The onboarding in four steps (docs/adr/doug-0042-onboarding-curto.md): a workspace left on a step that is gone
    // resumes on the one that took its place (`LEGACY_ONBOARDING_STEPS` in schema/tenancy.ts says the same).
    BACKFILL_ONBOARDING_STEP,
    // An agent's request to connect a service its task needs, and the run that goes on once it is connected
    // (docs/adr/doug-0039-connect-and-continue.md).
    `CREATE TABLE IF NOT EXISTS "connection_requests" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "agent_id" uuid NOT NULL REFERENCES "agents"("id") ON DELETE cascade,
    "run_id" uuid NOT NULL,
    "channel_id" uuid NOT NULL,
    "thread_id" uuid,
    "message_id" uuid,
    "requested_for_user_id" text REFERENCES "users"("id") ON DELETE set null,
    "service" text NOT NULL,
    "label" text NOT NULL,
    "why" text NOT NULL,
    "next_step" text NOT NULL,
    "asked_user_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "state" text NOT NULL DEFAULT 'waiting',
    "connection_id" uuid,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "expires_at" timestamp with time zone NOT NULL,
    "ended_at" timestamp with time zone
  )`,
    `CREATE INDEX IF NOT EXISTS "connection_requests_org_id_state_index" ON "connection_requests" ("org_id", "state")`,
    `CREATE INDEX IF NOT EXISTS "connection_requests_run_id_index" ON "connection_requests" ("run_id")`,
    // An agent's request that a person draw their signature on a file, and the run that goes on once it is signed
    // (docs/adr/doug-0171-draw-to-sign.md).
    `CREATE TABLE IF NOT EXISTS "signature_requests" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "agent_id" uuid NOT NULL REFERENCES "agents"("id") ON DELETE cascade,
    "run_id" uuid NOT NULL,
    "channel_id" uuid NOT NULL,
    "thread_id" uuid,
    "message_id" uuid,
    "requested_for_user_id" text REFERENCES "users"("id") ON DELETE set null,
    "file_id" uuid NOT NULL,
    "file_kind" text NOT NULL,
    "file_title" text NOT NULL,
    "spot" jsonb,
    "at" text,
    "why" text NOT NULL,
    "next_step" text NOT NULL,
    "state" text NOT NULL DEFAULT 'waiting',
    "signed_file_id" uuid,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "expires_at" timestamp with time zone NOT NULL,
    "ended_at" timestamp with time zone
  )`,
    `CREATE INDEX IF NOT EXISTS "signature_requests_org_id_state_index" ON "signature_requests" ("org_id", "state")`,
    `CREATE INDEX IF NOT EXISTS "signature_requests_run_id_index" ON "signature_requests" ("run_id")`,
    // When an agent said "Aprendi a fazer isso" about a skill (ADR 0120, addendum 2026-11-20): once per skill.
    `ALTER TABLE "skills" ADD COLUMN IF NOT EXISTS "learned_said_at" timestamp with time zone`,
    // Boards (Quadros, docs/adr/doug-0050-boards.md): a workspace's lists of cards (`schema/kanban.ts`).
    `CREATE TABLE IF NOT EXISTS "kanban_boards" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "name" text NOT NULL,
    "description" text NOT NULL DEFAULT '',
    "labels" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "created_by_type" text NOT NULL,
    "created_by_id" text NOT NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "kanban_boards_org" ON "kanban_boards" ("org_id", "updated_at")`,
    `CREATE TABLE IF NOT EXISTS "kanban_lists" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "board_id" uuid NOT NULL REFERENCES "kanban_boards"("id") ON DELETE CASCADE,
    "name" text NOT NULL,
    "position" integer NOT NULL DEFAULT 0,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "kanban_lists_board" ON "kanban_lists" ("board_id", "position")`,
    `CREATE TABLE IF NOT EXISTS "kanban_cards" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "board_id" uuid NOT NULL REFERENCES "kanban_boards"("id") ON DELETE CASCADE,
    "list_id" uuid NOT NULL REFERENCES "kanban_lists"("id") ON DELETE CASCADE,
    "title" text NOT NULL,
    "description" text NOT NULL DEFAULT '',
    "position" integer NOT NULL DEFAULT 0,
    "due" text,
    "labels" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "members" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "checklist" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "comments" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "done" boolean NOT NULL DEFAULT false,
    "created_by_type" text NOT NULL,
    "created_by_id" text NOT NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "kanban_cards_list" ON "kanban_cards" ("list_id", "position")`,
    `CREATE INDEX IF NOT EXISTS "kanban_cards_board" ON "kanban_cards" ("board_id")`,
    // A computer's last runner sockets that closed, why it went offline (the original project's migration 0308).
    `ALTER TABLE "machines" ADD COLUMN IF NOT EXISTS "disconnects" jsonb DEFAULT '[]'::jsonb NOT NULL`,
    // Live files (ADR 0196, 0199, 0200; the original project's migration 0300_live_files, without its image requests,
    // since pictures are made by Zim Mídia here, docs/adr/doug-0048-live-files.md): the new kinds of file and channel,
    // the documents, their changes and their pictures.
    `ALTER TYPE "channel_kind" ADD VALUE IF NOT EXISTS 'file'`,
    `ALTER TYPE "artifact_kind" ADD VALUE IF NOT EXISTS 'spreadsheet'`,
    `ALTER TYPE "artifact_kind" ADD VALUE IF NOT EXISTS 'slides'`,
    `ALTER TYPE "artifact_kind" ADD VALUE IF NOT EXISTS 'canvas'`,
    `CREATE TABLE IF NOT EXISTS "live_docs" (
    "artifact_id" uuid PRIMARY KEY NOT NULL REFERENCES "artifacts"("id") ON DELETE CASCADE,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "kind" text NOT NULL,
    "state" text NOT NULL,
    "state_bytes" integer DEFAULT 0 NOT NULL,
    "head_seq" bigint DEFAULT 0 NOT NULL,
    "compacted_seq" bigint DEFAULT 0 NOT NULL,
    "preview" jsonb,
    "edited_at" timestamp with time zone,
    "edited_by_type" text,
    "edited_by_id" text,
    "edited_run_id" uuid,
    "checkpoint_at" timestamp with time zone,
    "checkpoint_seq" bigint DEFAULT 0 NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
    `CREATE INDEX IF NOT EXISTS "live_docs_org_id_index" ON "live_docs" USING btree ("org_id")`,
    `CREATE TABLE IF NOT EXISTS "live_doc_updates" (
    "artifact_id" uuid NOT NULL REFERENCES "artifacts"("id") ON DELETE CASCADE,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "seq" bigint NOT NULL,
    "update" text NOT NULL,
    "bytes" integer NOT NULL,
    "actor_type" text NOT NULL,
    "actor_id" text,
    "run_id" uuid,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "live_doc_updates_artifact_id_seq_pk" PRIMARY KEY("artifact_id","seq")
  )`,
    `CREATE INDEX IF NOT EXISTS "live_doc_updates_org_id_index" ON "live_doc_updates" USING btree ("org_id")`,
    `CREATE TABLE IF NOT EXISTS "live_assets" (
    "id" uuid NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "artifact_id" uuid NOT NULL REFERENCES "artifacts"("id") ON DELETE CASCADE,
    "storage_config_id" uuid,
    "blob_key" text NOT NULL,
    "content_type" text NOT NULL,
    "size" integer NOT NULL,
    "sha256" text NOT NULL,
    "width" integer,
    "height" integer,
    "source" text NOT NULL,
    "origin" jsonb,
    "created_by_type" text,
    "created_by_id" text,
    "run_id" uuid,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "live_assets_artifact_id_id_pk" PRIMARY KEY("artifact_id","id")
  )`,
    `CREATE INDEX IF NOT EXISTS "live_assets_org_id_index" ON "live_assets" USING btree ("org_id")`,
    // A live file's conversation (ADR 0199). Added together with the original project's 0301_drive_files_shared, run
    // once with the columns: a file of the Drive itself now lives with its maker (ADR 0157, amendment 2026-11-17), and
    // every Drive file made before says it is shared with everyone, as it always was.
    `DO $$ BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'artifacts' AND column_name = 'conversation_channel_id'
    ) THEN
      ALTER TABLE "artifacts" ADD COLUMN "conversation_channel_id" uuid
        REFERENCES "channels"("id") ON DELETE SET NULL;
      ALTER TABLE "artifacts" ADD COLUMN "conversation_root_id" uuid;
      ${driveFilesShared};
    END IF;
  END $$`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "artifacts_conversation_channel_id_index" ON "artifacts" USING btree ("conversation_channel_id")`,
    // An agent's "Quem pode editar" (ADR 0085 addendum 2026-11-17): the original project's migration 0302_agent_editors.
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "editor_user_ids" text[] DEFAULT '{}'::text[] NOT NULL`,
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "editor_role_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL`,
    // Personal connections (ADR 0099 addendum 2026-11-15): the original project's migration 0299_personal_connections.
    // A connection's person (null: the team's), a sign-in that makes a personal one, and one live connection per catalog
    // connector for the team and one for each person: the old index is swapped once, when it doesn't name the owner yet.
    `ALTER TABLE "connector_connections" ADD COLUMN IF NOT EXISTS "owner_user_id" text REFERENCES "users"("id") ON DELETE cascade`,
    `ALTER TABLE "oauth_states" ADD COLUMN IF NOT EXISTS "personal" boolean DEFAULT false NOT NULL`,
    `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'connector_connections_one_active'
        AND indexdef LIKE '%owner_user_id%') THEN
      DROP INDEX IF EXISTS "connector_connections_one_active";
      CREATE UNIQUE INDEX "connector_connections_one_active" ON "connector_connections" USING btree
        ("org_id", "connector", coalesce("owner_user_id", '')) WHERE "connector_connections"."revoked_at" is null;
    END IF;
  END $$`,
    // Resetting a workspace (ADR 0201): the original project's migration 0307_workspace_reset, the mark of a reset under
    // way and who asked for it.
    `ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "reset_requested_at" timestamp with time zone`,
    `ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "reset_requested_by" text REFERENCES "users"("id") ON DELETE set null`,
    // The house AI (docs/adr/doug-0047-house-ai.md): the workspace's switch and monthly limit, and each call's charge.
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "house_ai" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "house_ai_monthly_credits" integer`,
    `CREATE TABLE IF NOT EXISTS "house_ai_uses" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "agent_id" uuid,
    "model" text NOT NULL,
    "input_tokens" integer NOT NULL DEFAULT 0,
    "cached_input_tokens" integer NOT NULL DEFAULT 0,
    "output_tokens" integer NOT NULL DEFAULT 0,
    "credits" integer NOT NULL DEFAULT 0,
    "charged_at" timestamp with time zone,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "house_ai_uses_org_id_created_at_index" ON "house_ai_uses" USING btree ("org_id", "created_at")`,
    // The reserve AI's calls the wallet relay served for other installations, until their wallet took them
    // (docs/adr/doug-0135-doug-wallet.md §8.5).
    `CREATE TABLE IF NOT EXISTS "wallet_relay_ai_charges" (
    "id" uuid PRIMARY KEY NOT NULL,
    "wallet" text NOT NULL,
    "model" text NOT NULL,
    "input_tokens" integer NOT NULL DEFAULT 0,
    "cached_input_tokens" integer NOT NULL DEFAULT 0,
    "output_tokens" integer NOT NULL DEFAULT 0,
    "credits" integer,
    "charged_at" timestamp with time zone,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "wallet_relay_ai_charges_owed_index" ON "wallet_relay_ai_charges" ("created_at") WHERE "charged_at" IS NULL`,
    // The fixed Brazilian IP (docs/adr/doug-0075-ip-fixo.md): the workspace's switch, the wallet's last answer, the
    // proxy's sealed credentials and the next charge.
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "fixed_ip" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "fixed_ip_status" text`,
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "fixed_ip_proxy" jsonb`,
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "fixed_ip_renews_at" timestamp with time zone`,
    // A key its provider said it doesn't know (`provider_credentials.refused_at`): its agents read as having no AI, so
    // the "Conectar uma IA" card keeps its button instead of reading as connected (ADR 0007, addendum 2026-11-23).
    `ALTER TABLE "provider_credentials" ADD COLUMN IF NOT EXISTS "refused_at" timestamp with time zone`,
    // The Doug team's material kept by reference (docs/adr/doug-0063-protected-house-material.md): the template an agent
    // runs with and the house skill a row is, whose text only the server reads when it builds a prompt.
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "house_template" text`,
    `ALTER TABLE "skills" ADD COLUMN IF NOT EXISTS "house_skill" text`,
    // `/reportabug`'s invitations (docs/adr/doug-0064-report-a-bug.md, addendum "by invitation"): one link, one person,
    // only the token's hash kept.
    `CREATE TABLE IF NOT EXISTS "bug_report_invites" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "token_hash" text NOT NULL UNIQUE,
    "label" text,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "used_at" timestamp with time zone,
    "used_by_user_id" text REFERENCES "users"("id") ON DELETE set null,
    "revoked_at" timestamp with time zone,
    "last_seen_at" timestamp with time zone
  )`,
    `CREATE INDEX IF NOT EXISTS "bug_report_invites_org_id_index" ON "bug_report_invites" ("org_id")`,
    // The last media catalog the service answered (docs/adr/doug-0168-media-catalog-in-the-cloud.md): one row for the
    // whole installation, no tenant's.
    `CREATE TABLE IF NOT EXISTS "instance_media_catalog" (
    "id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
    "catalog" jsonb NOT NULL,
    "fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "instance_media_catalog_one_row" CHECK ("instance_media_catalog"."id" = 1)
  )`,
    // The workspace the approval portal's bridge belongs to (docs/adr/doug-0214-every-workspace-has-gestao.md): one row for
    // the whole installation, no tenant's.
    `CREATE TABLE IF NOT EXISTS "instance_portal_bridge" (
    "id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
    "workspace_id" uuid NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "instance_portal_bridge_one_row" CHECK ("id" = 1)
  )`,
    // The newest DougBot server as this installation last heard it (docs/adr/doug-0071-outdated-server-notice.md): one
    // row for the whole installation, no tenant's.
    `CREATE TABLE IF NOT EXISTS "instance_server_update" (
    "id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
    "checked_at" timestamp with time zone,
    "checked_for" text,
    "latest_commit" text,
    "latest_version" text,
    "latest_date" timestamp with time zone,
    "notes" jsonb,
    "guide_url" text,
    "command" text,
    CONSTRAINT "instance_server_update_one_row" CHECK ("instance_server_update"."id" = 1)
  )`,
    // DougBot's connector relay (docs/adr/doug-0072-connectors-via-dougbot.md): the relay's installations, their
    // Composio accounts, triggers and daily use on dougbot.app; on every other server, its own identity there.
    `CREATE TABLE IF NOT EXISTS "composio_relay_installations" (
    "id" uuid PRIMARY KEY NOT NULL,
    "secret_hash" text NOT NULL UNIQUE,
    "webhook_secret" text NOT NULL,
    "public_url" text,
    "version" text,
    "month" text,
    "month_calls" integer NOT NULL DEFAULT 0,
    "calls" integer NOT NULL DEFAULT 0,
    "connections" integer NOT NULL DEFAULT 0,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "last_seen_at" timestamp with time zone NOT NULL DEFAULT now(),
    "blocked_at" timestamp with time zone
  )`,
    `CREATE TABLE IF NOT EXISTS "composio_relay_accounts" (
    "connected_account_id" text PRIMARY KEY NOT NULL,
    "installation_id" uuid NOT NULL REFERENCES "composio_relay_installations"("id") ON DELETE cascade,
    "toolkit" text NOT NULL,
    "user_id" text NOT NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "composio_relay_accounts_installation_id_index" ON "composio_relay_accounts" ("installation_id")`,
    `CREATE TABLE IF NOT EXISTS "composio_relay_triggers" (
    "trigger_id" text PRIMARY KEY NOT NULL,
    "installation_id" uuid NOT NULL REFERENCES "composio_relay_installations"("id") ON DELETE cascade,
    "connected_account_id" text NOT NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "composio_relay_triggers_installation_id_index" ON "composio_relay_triggers" ("installation_id")`,
    `CREATE TABLE IF NOT EXISTS "composio_relay_usage_days" (
    "day" date NOT NULL,
    "installation_id" uuid NOT NULL REFERENCES "composio_relay_installations"("id") ON DELETE cascade,
    "toolkit" text NOT NULL,
    "executions" integer NOT NULL DEFAULT 0,
    "failures" integer NOT NULL DEFAULT 0,
    "connections" integer NOT NULL DEFAULT 0,
    "events" integer NOT NULL DEFAULT 0,
    PRIMARY KEY ("day", "installation_id", "toolkit")
  )`,
    `CREATE TABLE IF NOT EXISTS "instance_composio_relay" (
    "id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
    "relay_url" text NOT NULL,
    "instance_id" text NOT NULL,
    "secret" text NOT NULL,
    "webhook_secret" text NOT NULL,
    "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT "instance_composio_relay_one_row" CHECK ("id" = 1)
  )`,
    // Jev's courtesy week through DougBot (docs/adr/doug-0105-jev-courtesy-relay.md): one trial per DougBot account on
    // dougbot.app; on every other server, the trial this installation got.
    `CREATE TABLE IF NOT EXISTS "jev_relay_trials" (
    "id" uuid PRIMARY KEY NOT NULL,
    "user_id" text UNIQUE REFERENCES "users"("id") ON DELETE set null,
    "email" text NOT NULL UNIQUE,
    "secret_hash" text UNIQUE,
    "origin" text,
    "started_at" timestamp with time zone NOT NULL DEFAULT now(),
    "ends_at" timestamp with time zone NOT NULL,
    "calls" integer NOT NULL DEFAULT 0,
    "last_seen_at" timestamp with time zone,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "blocked_at" timestamp with time zone
  )`,
    `CREATE TABLE IF NOT EXISTS "instance_jev_trial" (
    "id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
    "relay_url" text NOT NULL,
    "token" text NOT NULL,
    "email" text NOT NULL,
    "ends_at" timestamp with time zone NOT NULL,
    "updated_by" text REFERENCES "users"("id") ON DELETE set null,
    "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT "instance_jev_trial_one_row" CHECK ("id" = 1)
  )`,
    // An AI account at its plan's limit with agents stopped on it, one row per episode (ADR doug-0003, addendum
    // 2026-11-27): the alert on its owner's screen and its one notice.
    `CREATE TABLE IF NOT EXISTS "ai_limit_alerts" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "account_id" uuid NOT NULL,
    "machine_id" uuid NOT NULL,
    "kind" text NOT NULL,
    "agent_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
    "started_at" timestamp with time zone DEFAULT now() NOT NULL,
    "seen_at" timestamp with time zone DEFAULT now() NOT NULL,
    "until" timestamp with time zone,
    "notified_at" timestamp with time zone,
    "ended_at" timestamp with time zone
  )`,
    `CREATE INDEX IF NOT EXISTS "ai_limit_alerts_org_id_account_id_index" ON "ai_limit_alerts" ("org_id", "account_id")`,
    // Whether Jev was right (docs/adr/doug-0135-jev-outcomes.md): every judgment as numbers, and each routing
    // decision's outcome read from what happened next.
    `CREATE TABLE IF NOT EXISTS "jev_judgments" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "kind" text NOT NULL,
    "judge" text NOT NULL,
    "error" text,
    "ms" integer NOT NULL,
    "answers" jsonb DEFAULT '{}'::jsonb NOT NULL,
    "agent_id" uuid,
    "run_id" uuid,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
    `CREATE INDEX IF NOT EXISTS "jev_judgments_created_at_index" ON "jev_judgments" ("created_at")`,
    `CREATE INDEX IF NOT EXISTS "jev_judgments_org_id_kind_created_at_index" ON "jev_judgments" ("org_id", "kind", "created_at")`,
    `ALTER TABLE "jev_judgments" ADD COLUMN IF NOT EXISTS "subject_id" uuid`,
    `ALTER TABLE "jev_judgments" ADD COLUMN IF NOT EXISTS "truth" jsonb`,
    `ALTER TABLE "jev_judgments" ADD COLUMN IF NOT EXISTS "truth_at" timestamp with time zone`,
    `ALTER TABLE "jev_judgments" ADD COLUMN IF NOT EXISTS "evidence" text[] DEFAULT '{}'::text[] NOT NULL`,
    `CREATE INDEX IF NOT EXISTS "jev_judgments_unlabeled_index" ON "jev_judgments" ("kind", "created_at") WHERE "truth" IS NULL AND "error" IS NULL`,
    `CREATE INDEX IF NOT EXISTS "jev_judgments_run_id_index" ON "jev_judgments" ("run_id") WHERE "run_id" IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS "jev_thresholds" (
    "kind" text PRIMARY KEY NOT NULL,
    "bar" real NOT NULL,
    "code_bar" real NOT NULL,
    "suggested" real NOT NULL,
    "labeled" integer NOT NULL,
    "tuned_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
    `ALTER TABLE "routing_decisions" ADD COLUMN IF NOT EXISTS "outcome" text`,
    `ALTER TABLE "routing_decisions" ADD COLUMN IF NOT EXISTS "outcome_at" timestamp with time zone`,
    `CREATE INDEX IF NOT EXISTS "routing_decisions_unlabeled_index" ON "routing_decisions" ("created_at") WHERE "outcome" IS NULL`,
    // Agents use a person's internet (ADR 0237, docs/adr/doug-0073-internet-emprestada.md): the original project's
    // migrations 0350_egress_share and 0351_egress_share_notice, the notice run once with the columns that add it, and
    // 0365_egress_lent_at. `egress_notice_due` stands for the original's once-only start task: the computers paired
    // before, whose owners a server that lends tells once (`noticeLendingComputers`).
    `DO $$ BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'machines' AND column_name = 'egress_share'
    ) THEN
      ALTER TABLE "machines" ADD COLUMN "egress_share" boolean DEFAULT true NOT NULL;
      ALTER TABLE "machines" ADD COLUMN "egress_share_at" timestamp with time zone;
      ALTER TABLE "machines" ADD COLUMN "egress_via" jsonb;
      ALTER TABLE "machines" ADD COLUMN "egress_notice_due" boolean DEFAULT false NOT NULL;
      UPDATE "machines" SET "egress_notice_due" = true WHERE "kind" = 'connected' AND "deleted_at" IS NULL;
      ${egressShareNotice};
    END IF;
  END $$`,
    `ALTER TABLE "machines" ADD COLUMN IF NOT EXISTS "egress_lent_at" timestamp with time zone`,
    // What a workspace's Telegram bot heard, 30 days (ADR 0170 §5; the original project's migration 0311).
    `CREATE TABLE IF NOT EXISTS "telegram_updates" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "connection_id" uuid NOT NULL REFERENCES "connector_connections"("id") ON DELETE cascade,
    "update_id" bigint,
    "chat_id" text NOT NULL,
    "chat_type" text NOT NULL,
    "chat_title" text,
    "sender_name" text,
    "sender_id" text,
    "message_id" bigint,
    "text" text,
    "kind" text NOT NULL,
    "status" text,
    "received_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "telegram_updates_connectionId_updateId_unique" UNIQUE("connection_id","update_id")
  )`,
    `CREATE INDEX IF NOT EXISTS "telegram_updates_connection_id_chat_id_received_at_index" ON "telegram_updates" ("connection_id", "chat_id", "received_at")`,
    `CREATE INDEX IF NOT EXISTS "telegram_updates_received_at_index" ON "telegram_updates" ("received_at")`,
    // What vendors bill for a connector's calls (X), and a workspace's monthly US$ limit on them (ADR 0170, ADR 0079;
    // the original project's migration 0316).
    `ALTER TABLE "connector_usage_days" ADD COLUMN IF NOT EXISTS "cost_nano_usd" bigint DEFAULT 0 NOT NULL`,
    `ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "limit_connector_nano_usd" bigint`,
    // Instinct mode (docs/adr/doug-0080-instinct-mode.md): on by default, a workspace's owners may turn it off.
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "instinct_mode" boolean NOT NULL DEFAULT true`,
    // Gestão de projetos per workspace, on by default (docs/adr/doug-0228-project-management-switch.md).
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "project_management" boolean NOT NULL DEFAULT true`,
    // Replies on X that call DougBot (docs/adr/doug-0148-x-replies.md): the workspace's X agent, null until set up.
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "x_replies_agent_id" uuid`,
    // The owner's purchase rule (docs/adr/doug-0080-instinct-mode.md): the limit of one purchase an agent makes alone, in
    // cents (null: every purchase asks), and every purchase declared before paying.
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "purchase_limit_cents" integer`,
    `CREATE TABLE IF NOT EXISTS "instinct_purchases" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "agent_id" uuid,
    "run_id" uuid,
    "item_key" text NOT NULL,
    "item" text NOT NULL,
    "store" text NOT NULL DEFAULT '',
    "url" text,
    "unit_cents" integer NOT NULL,
    "quantity" integer NOT NULL DEFAULT 1,
    "currency" text NOT NULL DEFAULT 'BRL',
    "decided" text NOT NULL,
    "decided_by_user_id" text,
    "used_at" timestamp with time zone,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "instinct_purchases_org_id_item_key_created_at_index" ON "instinct_purchases" USING btree ("org_id", "item_key", "created_at")`,
    `CREATE INDEX IF NOT EXISTS "instinct_purchases_org_id_run_id_index" ON "instinct_purchases" USING btree ("org_id", "run_id")`,
    // Proactive specialists & routines (docs/adr/doug-0089-proactive-specialists-and-events.md): per-agent and per-routine
    // proactivity level and watched sources.
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "proactivity" jsonb NOT NULL DEFAULT '{}'::jsonb`,
    `ALTER TABLE "routines" ADD COLUMN IF NOT EXISTS "proactivity" jsonb`,
    // The key belongs to a person across agents. A retry or a second agent cannot publish the same event twice.
    `CREATE TABLE IF NOT EXISTS proactive_initiatives (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id uuid NOT NULL, user_id text NOT NULL,
    FOREIGN KEY (org_id, user_id) REFERENCES organization_members(org_id, user_id) ON DELETE CASCADE,
    agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    routine_id uuid NOT NULL REFERENCES routines(id) ON DELETE CASCADE,
    run_id uuid NOT NULL,
    event_key text NOT NULL,
    topic text NOT NULL,
    source text,
    source_channel_id uuid,
    source_ref jsonb,
    plan_at timestamptz,
    task_id uuid,
    channel_id uuid NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    message_id uuid,
    body text NOT NULL,
    status text NOT NULL DEFAULT 'open',
    until_at timestamptz,
    expires_at timestamptz,
    digest_at timestamptz,
    sent_at timestamptz,
    snoozed_at timestamptz,
    acted_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE(org_id, user_id, event_key)
  )`,
    `CREATE INDEX IF NOT EXISTS proactive_recent ON proactive_initiatives (org_id, user_id, created_at)`,
    `CREATE INDEX IF NOT EXISTS proactive_due ON proactive_initiatives (until_at) WHERE status = 'snoozed'`,
    `CREATE INDEX IF NOT EXISTS proactive_by_message ON proactive_initiatives (org_id, message_id)`,
    // Future private notices. Store service codes, provider IDs and fingerprints, never message bodies.
    `CREATE TABLE IF NOT EXISTS mail_follow_ups (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id uuid NOT NULL, user_id text NOT NULL,
    FOREIGN KEY (org_id,user_id) REFERENCES organization_members(org_id,user_id) ON DELETE CASCADE,
    agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    account_id uuid NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    routine_id uuid NOT NULL REFERENCES routines(id) ON DELETE CASCADE,
    run_id uuid NOT NULL,
    event_key text NOT NULL, sender_key text NOT NULL, thread_key text, reference_key text,
    message_key text NOT NULL, source_ref jsonb NOT NULL,
    observed_at timestamptz NOT NULL,
    facts jsonb NOT NULL, starts_at timestamptz NOT NULL, due_at timestamptz,
    UNIQUE(org_id,user_id,routine_id,account_id,event_key)
  )`,
    `CREATE INDEX IF NOT EXISTS mail_follow_ups_due ON mail_follow_ups(due_at) WHERE due_at IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS mail_follow_ups_expiry ON mail_follow_ups(starts_at)`,
    // Flexible internal CRM & extended Boards (docs/adr/doug-0088-flexible-crm-boards.md): companies, contacts,
    // typed board fields, stage metadata, per-board audience, card links/values/archival, immutable card activity,
    // and WhatsApp chat contact link.
    `CREATE TABLE IF NOT EXISTS "crm_companies" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "name" text NOT NULL,
    "domain" text,
    "segment" text,
    "notes" text NOT NULL DEFAULT '',
    "values" jsonb NOT NULL DEFAULT '{}'::jsonb,
    "owner_user_id" text REFERENCES "users"("id") ON DELETE set null,
    "archived_at" timestamp with time zone,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "crm_companies_org" ON "crm_companies" ("org_id", "updated_at")`,
    `CREATE INDEX IF NOT EXISTS "crm_companies_domain" ON "crm_companies" ("org_id", "domain")`,
    `CREATE TABLE IF NOT EXISTS "crm_contacts" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "company_id" uuid REFERENCES "crm_companies"("id") ON DELETE set null,
    "name" text NOT NULL,
    "email" text,
    "phone" text,
    "whatsapp_jid" text,
    "role" text,
    "source" text,
    "tags" text[] NOT NULL DEFAULT '{}'::text[],
    "values" jsonb NOT NULL DEFAULT '{}'::jsonb,
    "owner_user_id" text REFERENCES "users"("id") ON DELETE set null,
    "archived_at" timestamp with time zone,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "crm_contacts_org" ON "crm_contacts" ("org_id", "updated_at")`,
    `CREATE INDEX IF NOT EXISTS "crm_contacts_company" ON "crm_contacts" ("org_id", "company_id")`,
    `CREATE INDEX IF NOT EXISTS "crm_contacts_email" ON "crm_contacts" ("org_id", lower("email")) WHERE "email" IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS "crm_contacts_phone" ON "crm_contacts" ("org_id", "phone") WHERE "phone" IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS "crm_contacts_whatsapp_jid" ON "crm_contacts" ("org_id", "whatsapp_jid") WHERE "whatsapp_jid" IS NOT NULL`,
    `ALTER TABLE "kanban_boards" ADD COLUMN IF NOT EXISTS "kind" text NOT NULL DEFAULT 'board'`,
    `ALTER TABLE "kanban_boards" ADD COLUMN IF NOT EXISTS "fields" jsonb NOT NULL DEFAULT '[]'::jsonb`,
    `ALTER TABLE "kanban_boards" ADD COLUMN IF NOT EXISTS "views" jsonb NOT NULL DEFAULT '[]'::jsonb`,
    `ALTER TABLE "kanban_boards" ADD COLUMN IF NOT EXISTS "audience_mode" text NOT NULL DEFAULT 'everyone'`,
    `ALTER TABLE "kanban_boards" ADD COLUMN IF NOT EXISTS "audience_user_ids" text[] NOT NULL DEFAULT '{}'::text[]`,
    `ALTER TABLE "kanban_boards" ADD COLUMN IF NOT EXISTS "audience_role_ids" uuid[] NOT NULL DEFAULT '{}'::uuid[]`,
    `ALTER TABLE "kanban_lists" ADD COLUMN IF NOT EXISTS "stage_kind" text`,
    `ALTER TABLE "kanban_lists" ADD COLUMN IF NOT EXISTS "wip_limit" integer`,
    `ALTER TABLE "kanban_lists" ADD COLUMN IF NOT EXISTS "stale_after_hours" integer`,
    `ALTER TABLE "kanban_cards" ADD COLUMN IF NOT EXISTS "values" jsonb NOT NULL DEFAULT '{}'::jsonb`,
    `ALTER TABLE "kanban_cards" ADD COLUMN IF NOT EXISTS "stage_entered_at" timestamp with time zone NOT NULL DEFAULT now()`,
    `ALTER TABLE "kanban_cards" ADD COLUMN IF NOT EXISTS "archived_at" timestamp with time zone`,
    `ALTER TABLE "kanban_cards" ADD COLUMN IF NOT EXISTS "contact_id" uuid REFERENCES "crm_contacts"("id") ON DELETE set null`,
    `ALTER TABLE "kanban_cards" ADD COLUMN IF NOT EXISTS "company_id" uuid REFERENCES "crm_companies"("id") ON DELETE set null`,
    `ALTER TABLE "kanban_cards" ADD COLUMN IF NOT EXISTS "links" jsonb NOT NULL DEFAULT '[]'::jsonb`,
    `CREATE INDEX IF NOT EXISTS "kanban_cards_contact" ON "kanban_cards" ("org_id", "contact_id")`,
    `CREATE INDEX IF NOT EXISTS "kanban_cards_company" ON "kanban_cards" ("org_id", "company_id")`,
    `CREATE INDEX IF NOT EXISTS "kanban_cards_board_archived" ON "kanban_cards" ("board_id", "archived_at")`,
    `CREATE TABLE IF NOT EXISTS "kanban_card_activity" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "board_id" uuid NOT NULL REFERENCES "kanban_boards"("id") ON DELETE cascade,
    "card_id" uuid NOT NULL REFERENCES "kanban_cards"("id") ON DELETE cascade,
    "actor_type" text NOT NULL,
    "actor_id" text NOT NULL,
    "kind" text NOT NULL,
    "diff" jsonb NOT NULL DEFAULT '{}'::jsonb,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "kanban_card_activity_card" ON "kanban_card_activity" ("card_id", "created_at")`,
    `CREATE INDEX IF NOT EXISTS "kanban_card_activity_board" ON "kanban_card_activity" ("org_id", "board_id", "created_at")`,
    `ALTER TABLE "whatsapp_chats" ADD COLUMN IF NOT EXISTS "crm_contact_id" uuid REFERENCES "crm_contacts"("id") ON DELETE set null`,
    `CREATE INDEX IF NOT EXISTS "whatsapp_chats_crm_contact" ON "whatsapp_chats" ("org_id", "crm_contact_id")`,
    // A routine's own AI when it isn't its agent's (docs/adr/doug-0085-routine-brain.md): kept outside `target`, which
    // `syncWidgetRoutine` rewrites whole.
    `ALTER TABLE "routines" ADD COLUMN IF NOT EXISTS "brain" jsonb`,
    // An event routine's cooldown (docs/adr/doug-0128-finite-routines-and-cooldown.md).
    `ALTER TABLE "routines" ADD COLUMN IF NOT EXISTS "cooldown_minutes" integer`,
    // A one-off task's moment, kept through a pause (docs/adr/doug-0153-one-off-scheduled-tasks.md).
    `ALTER TABLE "routines" ADD COLUMN IF NOT EXISTS "once_at" timestamptz`,
    // Common instructions across all agents and agent groups (docs/adr/doug-0086-common-agent-instructions.md).
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "common_instructions" text NOT NULL DEFAULT ''`,
    `ALTER TABLE "agent_groups" ADD COLUMN IF NOT EXISTS "instructions" text NOT NULL DEFAULT ''`,
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "skip_common_instructions" boolean NOT NULL DEFAULT false`,
    // Native integrated Google Workspace connector (docs/adr/doug-0099-native-google-workspace.md): incremental
    // OAuth bundle scopes held across round trips, unified Gmail mail_accounts link and historyId/watch push state.
    `ALTER TABLE "oauth_states" ADD COLUMN IF NOT EXISTS "oauth_scopes" text`,
    `ALTER TABLE "mail_accounts" ADD COLUMN IF NOT EXISTS "connector_connection_id" uuid REFERENCES "connector_connections"("id") ON DELETE set null`,
    `ALTER TABLE "mail_watches" ADD COLUMN IF NOT EXISTS "cursor" text`,
    `ALTER TABLE "mail_watches" ADD COLUMN IF NOT EXISTS "push_expires_at" timestamp with time zone`,
    // Agents' own mailboxes (docs/adr/doug-0134-agent-mailbox.md): whose mailbox it is, one address per server, and the
    // messages the Email Worker handed over.
    `ALTER TABLE "mail_accounts" ADD COLUMN IF NOT EXISTS "agent_id" uuid`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "mail_accounts_agent_mail_address" ON "mail_accounts" ("address")
     WHERE "via" = 'agentmail' AND "revoked_at" IS NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "mail_accounts_agent_mailbox" ON "mail_accounts" ("agent_id")
     WHERE "via" = 'agentmail' AND "revoked_at" IS NULL`,
    // The workspace's own part of its agents' addresses (`rosa.<part>@…`, doug-0134 addendum 2026-12-06): one per
    // workspace, never another's, kept once chosen so the addresses don't move when the workspace is renamed.
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "agent_mail_name" text`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "organization_settings_agent_mail_name" ON "organization_settings" ("agent_mail_name")
     WHERE "agent_mail_name" IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS "agent_mail_messages" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "account_id" uuid NOT NULL REFERENCES "mail_accounts"("id") ON DELETE cascade,
    "delivery_id" text NOT NULL,
    "folder" text DEFAULT 'inbox' NOT NULL,
    "from_address" text,
    "from_name" text,
    "to" jsonb DEFAULT '[]'::jsonb NOT NULL,
    "cc" jsonb DEFAULT '[]'::jsonb NOT NULL,
    "reply_to" jsonb DEFAULT '[]'::jsonb NOT NULL,
    "subject" text DEFAULT '' NOT NULL,
    "sent_at" timestamp with time zone NOT NULL,
    "text" text DEFAULT '' NOT NULL,
    "snippet" text DEFAULT '' NOT NULL,
    "message_id_header" text,
    "references" text[] DEFAULT '{}'::text[] NOT NULL,
    "attachments" jsonb DEFAULT '[]'::jsonb NOT NULL,
    "raw_key" text,
    "size" integer DEFAULT 0 NOT NULL,
    "unread" boolean DEFAULT true NOT NULL,
    "flagged" boolean DEFAULT false NOT NULL,
    "received_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "agent_mail_messages_delivery" ON "agent_mail_messages" ("account_id", "delivery_id")`,
    `CREATE INDEX IF NOT EXISTS "agent_mail_messages_box" ON "agent_mail_messages" ("account_id", "folder", "received_at")`,
    `CREATE INDEX IF NOT EXISTS "agent_mail_messages_org_id_index" ON "agent_mail_messages" ("org_id")`,
    // DougBot's mail relay (docs/adr/doug-0134-agent-mailbox.md, addendum 2026-12-11): on dougbot.app, the installations
    // whose agents have addresses at its domain, what each holds and the mail waiting for it; elsewhere, this server's
    // own identity there. An installation's workspace is `remote_org_id`, never `org_id`: none of these is a tenant's.
    `CREATE TABLE IF NOT EXISTS "agent_mail_relay_installations" (
    "id" uuid PRIMARY KEY NOT NULL,
    "secret_hash" text NOT NULL UNIQUE,
    "public_url" text,
    "version" text,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "last_seen_at" timestamp with time zone NOT NULL DEFAULT now(),
    "blocked_at" timestamp with time zone
  )`,
    `CREATE TABLE IF NOT EXISTS "agent_mail_relay_workspaces" (
    "id" uuid PRIMARY KEY NOT NULL,
    "installation_id" uuid NOT NULL REFERENCES "agent_mail_relay_installations"("id") ON DELETE cascade,
    "remote_org_id" text NOT NULL,
    "workspace_part" text NOT NULL UNIQUE,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT "agent_mail_relay_workspaces_org" UNIQUE ("installation_id", "remote_org_id")
  )`,
    `CREATE TABLE IF NOT EXISTS "agent_mail_relay_addresses" (
    "id" uuid PRIMARY KEY NOT NULL,
    "installation_id" uuid NOT NULL REFERENCES "agent_mail_relay_installations"("id") ON DELETE cascade,
    "remote_org_id" text NOT NULL,
    "address" text NOT NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "revoked_at" timestamp with time zone
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "agent_mail_relay_addresses_active" ON "agent_mail_relay_addresses" ("address")
     WHERE "revoked_at" IS NULL`,
    `CREATE INDEX IF NOT EXISTS "agent_mail_relay_addresses_installation" ON "agent_mail_relay_addresses" ("installation_id", "revoked_at")`,
    `CREATE TABLE IF NOT EXISTS "agent_mail_relay_inbox" (
    "id" uuid PRIMARY KEY NOT NULL,
    "installation_id" uuid NOT NULL REFERENCES "agent_mail_relay_installations"("id") ON DELETE cascade,
    "address" text NOT NULL,
    "delivery_id" text NOT NULL,
    "from_address" text,
    "raw_key" text NOT NULL,
    "size" integer NOT NULL,
    "received_at" timestamp with time zone NOT NULL DEFAULT now(),
    "acked_at" timestamp with time zone,
    "expires_at" timestamp with time zone NOT NULL,
    CONSTRAINT "agent_mail_relay_inbox_delivery" UNIQUE ("installation_id", "address", "delivery_id")
  )`,
    `CREATE INDEX IF NOT EXISTS "agent_mail_relay_inbox_pending" ON "agent_mail_relay_inbox" ("installation_id", "received_at")
     WHERE "acked_at" IS NULL`,
    `CREATE INDEX IF NOT EXISTS "agent_mail_relay_inbox_expires" ON "agent_mail_relay_inbox" ("expires_at")`,
    `CREATE TABLE IF NOT EXISTS "instance_agent_mail_relay" (
    "id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
    "relay_url" text NOT NULL,
    "instance_id" text NOT NULL,
    "secret" text NOT NULL,
    "domain" text NOT NULL,
    "sends" boolean NOT NULL DEFAULT false,
    "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT "instance_agent_mail_relay_one_row" CHECK ("id" = 1)
  )`,
    // Conversation-bound history recall and session handoff (docs/adr/doug-0092-history-recall-and-session-handoff.md):
    // per-partition anchor lookup and reverse keyset scan on `messages` (no CONCURRENTLY: `messages` is partitioned),
    // plus `replaced_from` on `agent_cli_sessions` to track the previous session id across replacements.
    `CREATE INDEX IF NOT EXISTS "messages_org_channel_id_idx" ON "messages" USING btree ("org_id", "channel_id", "id") WHERE "messages"."deleted_at" IS NULL`,
    `CREATE INDEX IF NOT EXISTS "messages_org_channel_created_id_idx" ON "messages" USING btree ("org_id", "channel_id", "created_at" DESC, "id" DESC) WHERE "messages"."deleted_at" IS NULL`,
    `ALTER TABLE "agent_cli_sessions" ADD COLUMN IF NOT EXISTS "replaced_from" text`,
    // Agent-to-agent hand-off contract (docs/adr/doug-0090-agent-handoff-contract.md): reply expectation, per-thread lane,
    // synthetic failure marker, handled tracking, and concurrent task limit (`backup_models` is added above for ADR doug-0094).
    `ALTER TABLE "agent_consultations" ADD COLUMN IF NOT EXISTS "expects_reply" boolean NOT NULL DEFAULT true`,
    `ALTER TABLE "agent_consultations" ADD COLUMN IF NOT EXISTS "lane_key" text`,
    `ALTER TABLE "agent_consultations" ADD COLUMN IF NOT EXISTS "synthetic_failure" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "agent_consultations" ADD COLUMN IF NOT EXISTS "handled_by_run_id" uuid`,
    `ALTER TABLE "agent_consultations" ADD COLUMN IF NOT EXISTS "handled_at" timestamp with time zone`,
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "task_limit" integer`,
    // Busy-message steering mode (docs/adr/doug-0091-steer-like-lab.md): workspace default and per-agent override.
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "busy_message_mode" text NOT NULL DEFAULT 'steer'`,
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "busy_message_mode" text`,
    // Background memory and skill reviewer (docs/adr/doug-0096-memory-reviewer.md): workspace settings, memory
    // inclusion/user control, review epoch, per-conversation state, immutable skill revisions and reversible cleanup.
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "memory_review_interval" integer`,
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "skill_learning_mode" text`,
    `ALTER TABLE "context_items" ADD COLUMN IF NOT EXISTS "inclusion" text`,
    `ALTER TABLE "context_items" ADD COLUMN IF NOT EXISTS "user_controlled" boolean NOT NULL DEFAULT false`,
    // The strategy in force per client (docs/adr/doug-0173-strategy-in-force.md).
    `ALTER TABLE "context_items" ADD COLUMN IF NOT EXISTS "strategy" jsonb`,
    `CREATE INDEX IF NOT EXISTS "context_items_strategy_idx" ON "context_items" ("org_id", "subject_key") WHERE "strategy" IS NOT NULL`,
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "memory_review_epoch" integer NOT NULL DEFAULT 0`,
    `ALTER TABLE "agent_skills" ADD COLUMN IF NOT EXISTS "installed_revision" integer`,
    `CREATE TABLE IF NOT EXISTS "memory_review_state" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "agent_id" uuid NOT NULL REFERENCES "agents"("id") ON DELETE cascade,
    "channel_id" uuid NOT NULL,
    "thread_id" uuid,
    "turns_since_review" integer NOT NULL DEFAULT 0,
    "last_reviewed_message_id" uuid,
    "last_turn_at" timestamp with time zone,
    "running_since" timestamp with time zone,
    "pending" boolean NOT NULL DEFAULT false,
    "pending_reason" text,
    "held_notices" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "memory_review_state_conversation_idx" ON "memory_review_state" ("org_id", "agent_id", "channel_id", coalesce("thread_id", '00000000-0000-0000-0000-000000000000'::uuid))`,
    `CREATE INDEX IF NOT EXISTS "memory_review_state_idle_idx" ON "memory_review_state" ("org_id", "turns_since_review", "last_turn_at")`,
    `CREATE INDEX IF NOT EXISTS "memory_review_state_agent_running_idx" ON "memory_review_state" ("org_id", "agent_id", "running_since")`,
    `CREATE TABLE IF NOT EXISTS "skill_revisions" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "skill_id" uuid NOT NULL REFERENCES "skills"("id") ON DELETE cascade,
    "revision" integer NOT NULL,
    "description" text NOT NULL,
    "body" text NOT NULL,
    "metadata" jsonb NOT NULL DEFAULT '{}'::jsonb,
    "created_by_kind" text NOT NULL,
    "created_by_id" text,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "skill_revisions_skill_id_revision_idx" ON "skill_revisions" ("skill_id", "revision")`,
    `CREATE INDEX IF NOT EXISTS "skill_revisions_org_id_idx" ON "skill_revisions" ("org_id")`,
    `CREATE TABLE IF NOT EXISTS "memory_cleanup_proposals" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "agent_id" uuid NOT NULL REFERENCES "agents"("id") ON DELETE cascade,
    "status" text NOT NULL,
    "plan" jsonb NOT NULL,
    "snapshot" jsonb,
    "decided_by" text REFERENCES "users"("id") ON DELETE set null,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "applied_at" timestamp with time zone,
    "reverted_at" timestamp with time zone
  )`,
    `CREATE INDEX IF NOT EXISTS "memory_cleanup_proposals_org_agent_idx" ON "memory_cleanup_proposals" ("org_id", "agent_id", "created_at")`,
    // Channel lead, isolated memory and per-channel browser policy (docs/adr/doug-0097-channel-lead-and-context.md).
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "channel_lead_mode" text NOT NULL DEFAULT 'off'`,
    `ALTER TABLE "channels" ADD COLUMN IF NOT EXISTS "lead_mode" text NOT NULL DEFAULT 'inherit'`,
    `ALTER TABLE "channels" ADD COLUMN IF NOT EXISTS "lead_agent_id" uuid REFERENCES "agents"("id") ON DELETE SET NULL`,
    `ALTER TABLE "channels" ADD COLUMN IF NOT EXISTS "isolated" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "channels" ADD COLUMN IF NOT EXISTS "browser_mode" text NOT NULL DEFAULT 'members'`,
    `ALTER TABLE "channels" ADD COLUMN IF NOT EXISTS "browser_agent_id" uuid REFERENCES "agents"("id") ON DELETE SET NULL`,
    // Reporting a message and blocking a person (docs/adr/doug-0120-report-and-block.md).
    `CREATE TABLE IF NOT EXISTS "content_reports" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "channel_id" uuid NOT NULL,
    "message_id" uuid NOT NULL,
    "author_type" text NOT NULL,
    "author_id" text,
    "reporter_user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
    "reason" text NOT NULL,
    "note" text,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "content_reports_reporter_message_idx" ON "content_reports" ("org_id", "reporter_user_id", "message_id")`,
    `CREATE INDEX IF NOT EXISTS "content_reports_org_created_idx" ON "content_reports" ("org_id", "created_at")`,
    `CREATE TABLE IF NOT EXISTS "user_blocks" (
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "blocker_user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
    "blocked_user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    PRIMARY KEY ("org_id", "blocker_user_id", "blocked_user_id")
  )`,
    `CREATE INDEX IF NOT EXISTS "user_blocks_org_blocked_idx" ON "user_blocks" ("org_id", "blocked_user_id")`,
    // Marketplace of bots and skills (docs/adr/doug-0114-marketplace-bots-skills.md, `schema/marketplace.ts`).
    `CREATE TABLE IF NOT EXISTS "marketplace_listings" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "kind" text NOT NULL,
    "slug" text NOT NULL,
    "name" text NOT NULL,
    "summary" text NOT NULL DEFAULT '',
    "description" text NOT NULL DEFAULT '',
    "category" text NOT NULL DEFAULT 'productivity',
    "tags" text[] NOT NULL DEFAULT '{}'::text[],
    "visibility" text NOT NULL DEFAULT 'org',
    "payload" jsonb NOT NULL,
    "author_name" text NOT NULL DEFAULT '',
    "source_agent_id" uuid REFERENCES "agents"("id") ON DELETE SET NULL,
    "source_skill_id" uuid REFERENCES "skills"("id") ON DELETE SET NULL,
    "created_by_user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
    "install_count" integer NOT NULL DEFAULT 0,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "marketplace_listings_org_kind_slug" ON "marketplace_listings" ("org_id", "kind", "slug")`,
    `CREATE INDEX IF NOT EXISTS "marketplace_listings_org_idx" ON "marketplace_listings" ("org_id")`,
    `CREATE INDEX IF NOT EXISTS "marketplace_listings_public_idx" ON "marketplace_listings" ("visibility", "kind")`,
    `CREATE TABLE IF NOT EXISTS "marketplace_installs" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "item_key" text NOT NULL,
    "kind" text NOT NULL,
    "listing_id" uuid REFERENCES "marketplace_listings"("id") ON DELETE SET NULL,
    "agent_id" uuid REFERENCES "agents"("id") ON DELETE SET NULL,
    "skill_id" uuid REFERENCES "skills"("id") ON DELETE SET NULL,
    "target_agent_ids" text[] NOT NULL DEFAULT '{}'::text[],
    "installed_by_user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "marketplace_installs_org_idx" ON "marketplace_installs" ("org_id")`,
    `CREATE INDEX IF NOT EXISTS "marketplace_installs_item_idx" ON "marketplace_installs" ("org_id", "item_key")`,
    // Calmer defaults (ADR 0261 / PR #1841): channels reply inline by default; a run's turn thread tracks reply_in_thread.
    `ALTER TABLE "channels" ADD COLUMN IF NOT EXISTS "reply_in_threads" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "agent_runs" ADD COLUMN IF NOT EXISTS "reply_in_thread" boolean NOT NULL DEFAULT false`,
    // Marketplace 3-way hash stamping and versioned sync (docs/adr/doug-0114-marketplace-bots-skills.md).
    `ALTER TABLE "marketplace_listings" ADD COLUMN IF NOT EXISTS "version" integer NOT NULL DEFAULT 1`,
    `ALTER TABLE "marketplace_listings" ADD COLUMN IF NOT EXISTS "release_hash" text NOT NULL DEFAULT ''`,
    `ALTER TABLE "marketplace_installs" ADD COLUMN IF NOT EXISTS "version" integer NOT NULL DEFAULT 1`,
    `ALTER TABLE "marketplace_installs" ADD COLUMN IF NOT EXISTS "release_hash" text NOT NULL DEFAULT ''`,
    `ALTER TABLE "marketplace_installs" ADD COLUMN IF NOT EXISTS "part_hashes" jsonb`,
    `ALTER TABLE "marketplace_installs" ADD COLUMN IF NOT EXISTS "synced_at" timestamp with time zone`,
    `CREATE INDEX IF NOT EXISTS "marketplace_installs_listing_idx" ON "marketplace_installs" ("listing_id") WHERE "listing_id" IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS "marketplace_installs_agent_idx" ON "marketplace_installs" ("agent_id") WHERE "agent_id" IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS "marketplace_installs_skill_idx" ON "marketplace_installs" ("skill_id") WHERE "skill_id" IS NOT NULL`,
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "marketplace_source" jsonb`,
    `ALTER TABLE "skills" ADD COLUMN IF NOT EXISTS "marketplace_source" jsonb`,
    // A listing's public link (docs/adr/doug-0114-marketplace-bots-skills.md, addendum 2026-12-10).
    `ALTER TABLE "marketplace_listings" ADD COLUMN IF NOT EXISTS "share_id" text`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "marketplace_listings_share_id" ON "marketplace_listings" ("share_id")`,
    // Message origin (ADR 0250): how each message reached DougBot; pre-origin rows default to 'unknown'.
    `ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "origin" text DEFAULT 'unknown' NOT NULL`,
    // Integration apps (ADR 0251): apps post as author_type='app' with dedicated token & webhook tables.
    `ALTER TYPE "public"."author_type" ADD VALUE IF NOT EXISTS 'app'`,
    `CREATE TABLE IF NOT EXISTS "integration_apps" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "name" text NOT NULL,
    "color" text DEFAULT 'graphite' NOT NULL,
    "token_hash" text UNIQUE,
    "token_hint" text,
    "token_created_at" timestamp with time zone,
    "webhook_url" text,
    "webhook_secret_ciphertext" text,
    "webhook_wrapped_data_key" text,
    "webhook_kek_id" text,
    "webhook_last_at" timestamp with time zone,
    "webhook_last_error" text,
    "created_by_user_id" text REFERENCES "users"("id") ON DELETE set null,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    "last_used_at" timestamp with time zone,
    CONSTRAINT "integration_apps_name" CHECK (char_length("name") between 1 and 64)
  )`,
    `CREATE INDEX IF NOT EXISTS "integration_apps_org_id_index" ON "integration_apps" USING btree ("org_id")`,
    `CREATE TABLE IF NOT EXISTS "integration_app_channels" (
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "app_id" uuid NOT NULL REFERENCES "integration_apps"("id") ON DELETE cascade,
    "channel_id" uuid NOT NULL,
    "can_post" boolean DEFAULT false NOT NULL,
    CONSTRAINT "integration_app_channels_app_id_channel_id_pk" PRIMARY KEY("app_id","channel_id"),
    CONSTRAINT "integration_app_channels_org_id_channel_id_channels_org_id_id_fk" FOREIGN KEY ("org_id","channel_id") REFERENCES "channels"("org_id","id") ON DELETE cascade
  )`,
    `CREATE INDEX IF NOT EXISTS "integration_app_channels_channel_id_index" ON "integration_app_channels" USING btree ("channel_id")`,
    // Widen messages_author once so author_type = 'app' requires both author_user_id and author_agent_id to be null.
    `DO $$ BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'messages_author'
        AND conrelid = 'messages'::regclass
        AND pg_get_constraintdef(oid) LIKE '%''app''%'
    ) THEN
      ALTER TABLE "messages" DROP CONSTRAINT IF EXISTS "messages_author";
      ALTER TABLE "messages" ADD CONSTRAINT "messages_author" CHECK (
        ("author_type" = 'person' and "author_agent_id" is null)
        or ("author_type" = 'agent' and "author_user_id" is null)
        or ("author_type" = 'app' and "author_user_id" is null and "author_agent_id" is null)
      ) NOT VALID;
    END IF;
  END $$`,
    // External meeting bot (docs/adr/doug-0126-meeting-bot.md, `schema/meetings.ts`).
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "meeting_speech" text`,
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "meeting_egress_mode" text NOT NULL DEFAULT 'direct'`,
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "meeting_platforms" jsonb NOT NULL DEFAULT '{"google_meet":true,"microsoft_teams":true}'::jsonb`,
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "meeting_display_name" text NOT NULL DEFAULT 'DougBot Notes'`,
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "meeting_logo_camera" boolean NOT NULL DEFAULT true`,
    // DougBot's own bot for other servers' Google Meet calls (addendum 2026-12-15, `schema/wallet.ts`).
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "meeting_relay" boolean NOT NULL DEFAULT true`,
    `CREATE TABLE IF NOT EXISTS "meeting_relay_sessions" (
    "id" uuid PRIMARY KEY NOT NULL,
    "installation_id" uuid NOT NULL,
    "wallet" text NOT NULL,
    "key" text NOT NULL,
    "worker_url" text,
    "started_at" timestamp with time zone NOT NULL DEFAULT now(),
    "pulled_at" timestamp with time zone NOT NULL DEFAULT now(),
    "ended_at" timestamp with time zone,
    CONSTRAINT "meeting_relay_sessions_key" UNIQUE ("installation_id", "wallet", "key")
  )`,
    `CREATE INDEX IF NOT EXISTS "meeting_relay_sessions_started_index" ON "meeting_relay_sessions" ("installation_id", "started_at")`,
    `CREATE TABLE IF NOT EXISTS "meeting_sessions" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "agent_id" uuid NOT NULL REFERENCES "agents"("id") ON DELETE CASCADE,
    "channel_id" uuid NOT NULL,
    "thread_id" uuid,
    "trigger_message_id" uuid,
    "card_message_id" uuid,
    "summary_message_id" uuid,
    "transcript_artifact_id" uuid,
    "requested_by_user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
    "source" text NOT NULL DEFAULT 'tool',
    "platform" text NOT NULL,
    "url_hash" text NOT NULL,
    "url_ciphertext" text NOT NULL,
    "url_wrapped_data_key" text NOT NULL,
    "url_kek_id" text NOT NULL,
    "url_label" text NOT NULL,
    "title" text NOT NULL DEFAULT '',
    "display_name" text NOT NULL DEFAULT 'DougBot Notes',
    "egress_mode" text NOT NULL DEFAULT 'direct',
    "speech_mode" text NOT NULL DEFAULT 'local_only',
    "status" text NOT NULL DEFAULT 'requested',
    "failure_reason" text,
    "session_code" text NOT NULL,
    "transparency_posted_at" timestamp with time zone,
    "last_transparency_at" timestamp with time zone,
    "worker_id" text,
    "worker_url" text,
    "worker_boot_id" text,
    "lease_owner" text,
    "lease_expires_at" timestamp with time zone,
    "last_event_seq" integer NOT NULL DEFAULT 0,
    "participants" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "duration_seconds" integer NOT NULL DEFAULT 0,
    "speech_cost_nano_usd" bigint NOT NULL DEFAULT 0,
    "started_at" timestamp with time zone,
    "ended_at" timestamp with time zone,
    "finalized_at" timestamp with time zone,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "meeting_sessions_org_created_idx" ON "meeting_sessions" ("org_id", "created_at")`,
    `CREATE INDEX IF NOT EXISTS "meeting_sessions_org_status_idx" ON "meeting_sessions" ("org_id", "status")`,
    `CREATE INDEX IF NOT EXISTS "meeting_sessions_status_lease_idx" ON "meeting_sessions" ("status", "lease_expires_at")`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "meeting_sessions_active_worker_uidx" ON "meeting_sessions" ("worker_id") WHERE "worker_id" IS NOT NULL AND "status" NOT IN ('ended', 'interrupted', 'failed')`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "meeting_sessions_active_org_url_uidx" ON "meeting_sessions" ("org_id", "url_hash") WHERE "status" NOT IN ('ended', 'interrupted', 'failed')`,
    `CREATE TABLE IF NOT EXISTS "meeting_segments" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "session_id" uuid NOT NULL REFERENCES "meeting_sessions"("id") ON DELETE CASCADE,
    "seq" integer NOT NULL,
    "kind" text NOT NULL DEFAULT 'speech',
    "speaker_name" text NOT NULL DEFAULT '',
    "speaker_confidence" text NOT NULL DEFAULT 'medium',
    "text" text NOT NULL,
    "start_ms" integer NOT NULL DEFAULT 0,
    "end_ms" integer NOT NULL DEFAULT 0,
    "stt_provider" text,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "meeting_segments_session_seq_uidx" ON "meeting_segments" ("session_id", "seq")`,
    `CREATE INDEX IF NOT EXISTS "meeting_segments_org_session_idx" ON "meeting_segments" ("org_id", "session_id")`,
    `CREATE TABLE IF NOT EXISTS "meeting_usage" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "session_id" uuid NOT NULL,
    "platform" text NOT NULL,
    "duration_seconds" integer NOT NULL DEFAULT 0,
    "audio_seconds" integer NOT NULL DEFAULT 0,
    "speech_cost_nano_usd" bigint NOT NULL DEFAULT 0,
    "started_at" timestamp with time zone NOT NULL DEFAULT now(),
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "meeting_usage_org_started_idx" ON "meeting_usage" ("org_id", "started_at")`,
    // Meetings hub (docs/adr/doug-0127-meetings-hub.md, `schema/meetings.ts`).
    `ALTER TABLE "meeting_sessions" ADD COLUMN IF NOT EXISTS "template_id" text NOT NULL DEFAULT 'executive'`,
    `ALTER TABLE "meeting_sessions" ADD COLUMN IF NOT EXISTS "summary_json" jsonb`,
    `CREATE TABLE IF NOT EXISTS "meeting_calendar_rules" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "auto_join_mode" text NOT NULL DEFAULT 'manual',
    "skip_private" boolean NOT NULL DEFAULT true,
    "skip_one_on_one" boolean NOT NULL DEFAULT false,
    "lead_minutes" integer NOT NULL DEFAULT 2,
    "default_channel_id" uuid,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `ALTER TABLE "meeting_calendar_rules" ADD COLUMN IF NOT EXISTS "follow_up_days" integer NOT NULL DEFAULT 0`,
    `ALTER TABLE "meeting_sessions" ADD COLUMN IF NOT EXISTS "action_check_at" timestamp with time zone`,
    `ALTER TABLE "meeting_sessions" ADD COLUMN IF NOT EXISTS "action_tasks_created" boolean NOT NULL DEFAULT false`,
    `CREATE INDEX IF NOT EXISTS "meeting_sessions_action_check_idx" ON "meeting_sessions" ("action_check_at") WHERE "action_check_at" IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "meeting_calendar_rules_org_user_uidx" ON "meeting_calendar_rules" ("org_id", "user_id")`,
    `CREATE TABLE IF NOT EXISTS "meeting_scheduled_events" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "owner_user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "provider" text NOT NULL,
    "external_event_id" text NOT NULL,
    "title" text NOT NULL DEFAULT '',
    "description" text NOT NULL DEFAULT '',
    "start_at" timestamp with time zone NOT NULL,
    "end_at" timestamp with time zone NOT NULL,
    "platform" text,
    "meeting_url_label" text,
    "url_ciphertext" text,
    "url_wrapped_data_key" text,
    "url_kek_id" text,
    "url_hash" text,
    "attendees" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "is_private" boolean NOT NULL DEFAULT false,
    "auto_join_override" text NOT NULL DEFAULT 'inherit',
    "linked_session_id" uuid,
    "briefing_json" jsonb,
    "synced_at" timestamp with time zone NOT NULL DEFAULT now(),
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "meeting_scheduled_events_key_uidx" ON "meeting_scheduled_events" ("org_id", "owner_user_id", "provider", "external_event_id")`,
    `CREATE INDEX IF NOT EXISTS "meeting_scheduled_events_owner_start_idx" ON "meeting_scheduled_events" ("org_id", "owner_user_id", "start_at")`,
    `CREATE INDEX IF NOT EXISTS "meeting_scheduled_events_start_idx" ON "meeting_scheduled_events" ("start_at")`,
    // The Doug speaking and sharing a screen in a call (docs/adr/doug-0238-meeting-live-assistant.md, `schema/meetings.ts`).
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "meeting_interactive" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "meeting_voice" text`,
    `ALTER TABLE "meeting_sessions" ADD COLUMN IF NOT EXISTS "interactive" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "meeting_sessions" ADD COLUMN IF NOT EXISTS "assistant_state" text NOT NULL DEFAULT 'idle'`,
    `ALTER TABLE "meeting_sessions" ADD COLUMN IF NOT EXISTS "follow_up_until" timestamp with time zone`,
    `ALTER TABLE "meeting_sessions" ADD COLUMN IF NOT EXISTS "worker_epoch" text`,
    `ALTER TABLE "meeting_sessions" ADD COLUMN IF NOT EXISTS "media_capabilities" jsonb`,
    `ALTER TABLE "meeting_sessions" ADD COLUMN IF NOT EXISTS "screen_share" jsonb`,
    `ALTER TABLE "meeting_usage" ADD COLUMN IF NOT EXISTS "tts_chars" integer NOT NULL DEFAULT 0`,
    `ALTER TABLE "meeting_usage" ADD COLUMN IF NOT EXISTS "tts_cost_nano_usd" bigint NOT NULL DEFAULT 0`,
    `CREATE TABLE IF NOT EXISTS "meeting_turns" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "session_id" uuid NOT NULL REFERENCES "meeting_sessions"("id") ON DELETE CASCADE,
    "trigger_seq" integer NOT NULL,
    "kind" text NOT NULL,
    "status" text NOT NULL DEFAULT 'running',
    "request" text NOT NULL DEFAULT '',
    "speaker_name" text NOT NULL DEFAULT '',
    "notice_message_id" uuid,
    "spoken" boolean NOT NULL DEFAULT false,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "finished_at" timestamp with time zone
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "meeting_turns_session_seq_uidx" ON "meeting_turns" ("session_id", "trigger_seq")`,
    `CREATE INDEX IF NOT EXISTS "meeting_turns_org_status_idx" ON "meeting_turns" ("org_id", "status")`,
    `CREATE TABLE IF NOT EXISTS "meeting_utterances" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "session_id" uuid NOT NULL REFERENCES "meeting_sessions"("id") ON DELETE CASCADE,
    "turn_id" uuid,
    "kind" text NOT NULL DEFAULT 'answer',
    "text" text NOT NULL,
    "status" text NOT NULL DEFAULT 'queued',
    "reason" text,
    "segment_seq" integer,
    "chars" integer NOT NULL DEFAULT 0,
    "cost_nano_usd" bigint NOT NULL DEFAULT 0,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "started_at" timestamp with time zone,
    "ended_at" timestamp with time zone
  )`,
    `CREATE INDEX IF NOT EXISTS "meeting_utterances_org_session_idx" ON "meeting_utterances" ("org_id", "session_id")`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "meeting_utterances_speaking_uidx" ON "meeting_utterances" ("session_id") WHERE "status" = 'speaking'`,
    // Installable Mini-Apps (docs/adr/doug-0133-mini-apps.md, adapted from OpenMausBot)
    `CREATE TABLE IF NOT EXISTS "local_apps" (
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "id" text NOT NULL,
    "name" text NOT NULL,
    "icon" text,
    "agent_id" uuid REFERENCES "agents"("id") ON DELETE SET NULL,
    "channel_id" uuid,
    "thread_id" uuid,
    "artifact_id" uuid REFERENCES "artifacts"("id") ON DELETE SET NULL,
    "owner_user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
    "sample" boolean NOT NULL DEFAULT false,
    "pinned_rev" integer,
    "manifest" jsonb NOT NULL DEFAULT '{}'::jsonb,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
    PRIMARY KEY ("org_id", "id")
  )`,
    `CREATE INDEX IF NOT EXISTS "local_apps_org_updated_idx" ON "local_apps" ("org_id", "updated_at")`,
    `CREATE INDEX IF NOT EXISTS "local_apps_org_artifact_idx" ON "local_apps" ("org_id", "artifact_id")`,
    `CREATE TABLE IF NOT EXISTS "local_app_versions" (
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "app_id" text NOT NULL,
    "rev" integer NOT NULL,
    "html" text NOT NULL,
    "source_version" integer,
    "uses" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    PRIMARY KEY ("org_id", "app_id", "rev"),
    FOREIGN KEY ("org_id", "app_id") REFERENCES "local_apps"("org_id", "id") ON DELETE CASCADE
  )`,
    `CREATE TABLE IF NOT EXISTS "local_app_removed_starters" (
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "starter_id" text NOT NULL,
    "removed_at" timestamp with time zone NOT NULL DEFAULT now(),
    PRIMARY KEY ("org_id", "starter_id")
  )`,
    `CREATE TABLE IF NOT EXISTS "local_app_states" (
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "app_id" text NOT NULL,
    "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "key" text NOT NULL,
    "value" jsonb NOT NULL,
    "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
    PRIMARY KEY ("org_id", "app_id", "user_id", "key"),
    FOREIGN KEY ("org_id", "app_id") REFERENCES "local_apps"("org_id", "id") ON DELETE CASCADE
  )`,
    // Keep the first installation linked. Other copies keep their history, pins and user data.
    BACKFILL_LOCAL_APPS_UNIQUE_ARTIFACT,
    `CREATE UNIQUE INDEX IF NOT EXISTS local_apps_org_artifact_uniq ON local_apps (org_id, artifact_id)
    WHERE artifact_id IS NOT NULL`,
    `ALTER TABLE local_app_versions ADD COLUMN IF NOT EXISTS html_sha256 text,
    ADD COLUMN IF NOT EXISTS manifest jsonb NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS security_report jsonb`,
    `CREATE TABLE IF NOT EXISTS instance_app_slugs (
    slug text PRIMARY KEY, org_id uuid REFERENCES organizations(id) ON DELETE SET NULL, app_id text,
    status text NOT NULL DEFAULT 'active', claimed_at timestamptz NOT NULL DEFAULT now(), retired_at timestamptz
  )`,
    // A cascading org deletion may clear org_id before it removes the app.
    `CREATE OR REPLACE FUNCTION retire_app_slug() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_TABLE_NAME = 'local_apps' THEN
        UPDATE instance_app_slugs SET org_id = NULL WHERE org_id = OLD.org_id AND app_id = OLD.id;
        RETURN OLD;
      END IF;
      NEW.app_id := NULL;
      NEW.status := 'retired';
      NEW.retired_at := COALESCE(OLD.retired_at, now());
      RETURN NEW;
    END $$`,
    `CREATE OR REPLACE TRIGGER retire_detached_slug BEFORE UPDATE OF org_id ON instance_app_slugs
    FOR EACH ROW WHEN (NEW.org_id IS NULL) EXECUTE FUNCTION retire_app_slug()`,
    `CREATE OR REPLACE TRIGGER retire_deleted_app_slug AFTER DELETE ON local_apps
    FOR EACH ROW EXECUTE FUNCTION retire_app_slug()`,
    `CREATE TABLE IF NOT EXISTS local_app_sites (
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    app_id text NOT NULL,
    slug text,
    visibility text NOT NULL DEFAULT 'private',
    auth_policy text NOT NULL DEFAULT 'optional',
    allow_anon_inbox boolean NOT NULL DEFAULT false,
    searchable boolean NOT NULL DEFAULT false,
    current_release_id uuid,
    access_epoch integer NOT NULL DEFAULT 1,
    wakeups jsonb NOT NULL DEFAULT '[]',
    published_at timestamptz,
    paused_at timestamptz,
    suspended_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, app_id),
    FOREIGN KEY (org_id, app_id) REFERENCES local_apps(org_id, id) ON DELETE CASCADE
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS local_app_sites_slug_uniq ON local_app_sites (slug) WHERE slug IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS local_app_releases (
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    app_id text NOT NULL,
    id uuid NOT NULL,
    n integer NOT NULL,
    rev integer NOT NULL,
    html_sha256 text NOT NULL,
    manifest jsonb NOT NULL,
    scan jsonb NOT NULL,
    scanner_version integer NOT NULL,
    published_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, app_id, n),
    FOREIGN KEY (org_id, app_id) REFERENCES local_apps(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, app_id, rev) REFERENCES local_app_versions(org_id, app_id, rev)
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS local_app_releases_id_uniq ON local_app_releases (id)`,
    `CREATE TABLE IF NOT EXISTS local_app_collections (
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    app_id text NOT NULL,
    env text NOT NULL,
    name text NOT NULL,
    preset text NOT NULL,
    fields jsonb NOT NULL DEFAULT '{}',
    approved_write_fields jsonb NOT NULL DEFAULT '[]',
    records_count integer NOT NULL DEFAULT 0,
    bytes_used integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, app_id, env, name),
    FOREIGN KEY (org_id, app_id) REFERENCES local_apps(org_id, id) ON DELETE CASCADE
  )`,
    `CREATE TABLE IF NOT EXISTS local_app_records (
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    app_id text NOT NULL,
    id uuid NOT NULL,
    env text NOT NULL,
    collection text NOT NULL,
    owner_ref text,
    data jsonb NOT NULL,
    version integer NOT NULL DEFAULT 1,
    created_by text,
    updated_by text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, id),
    FOREIGN KEY (org_id, app_id) REFERENCES local_apps(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, app_id, env, collection) REFERENCES local_app_collections(org_id, app_id, env, name) ON DELETE CASCADE
  )`,
    `CREATE INDEX IF NOT EXISTS local_app_records_page_idx ON local_app_records (org_id, app_id, env, collection, created_at DESC, id DESC)`,
    `CREATE INDEX IF NOT EXISTS local_app_records_owner_page_idx ON local_app_records (org_id, app_id, env, collection, owner_ref, created_at DESC, id DESC)`,
    `CREATE TABLE IF NOT EXISTS local_app_access (
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    app_id text NOT NULL,
    subject_type text NOT NULL,
    subject_id text NOT NULL,
    role text NOT NULL DEFAULT 'use',
    created_by text,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, app_id, subject_type, subject_id),
    FOREIGN KEY (org_id, app_id) REFERENCES local_apps(org_id, id) ON DELETE CASCADE
  )`,
    `CREATE TABLE IF NOT EXISTS local_app_users (
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    app_id text NOT NULL,
    id uuid NOT NULL,
    kind text NOT NULL,
    member_user_id text REFERENCES users(id) ON DELETE CASCADE,
    email text,
    name text,
    role text NOT NULL DEFAULT 'user',
    blocked_at timestamptz,
    last_seen_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, id),
    FOREIGN KEY (org_id, app_id) REFERENCES local_apps(org_id, id) ON DELETE CASCADE
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS local_app_users_member_user_id_uniq ON local_app_users (org_id, app_id, member_user_id) WHERE member_user_id IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS local_app_users_email_uniq ON local_app_users (org_id, app_id, email) WHERE email IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS local_app_sessions (
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    app_id text NOT NULL,
    id uuid NOT NULL,
    app_user_id uuid NOT NULL,
    token_hash text NOT NULL,
    access_epoch integer NOT NULL,
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, id),
    FOREIGN KEY (org_id, app_id) REFERENCES local_apps(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, app_user_id) REFERENCES local_app_users(org_id, id) ON DELETE CASCADE
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS local_app_sessions_token_hash_uniq ON local_app_sessions (token_hash)`,
    `CREATE TABLE IF NOT EXISTS local_app_invites (
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    app_id text NOT NULL,
    id uuid NOT NULL,
    email text,
    domain text,
    token_hash text,
    invited_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
    accepted_at timestamptz,
    revoked_at timestamptz,
    expires_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, id),
    FOREIGN KEY (org_id, app_id) REFERENCES local_apps(org_id, id) ON DELETE CASCADE
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS local_app_invites_token_hash_uniq ON local_app_invites (token_hash) WHERE token_hash IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS local_app_bindings (
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    app_id text NOT NULL,
    id uuid NOT NULL,
    trigger_kind text NOT NULL,
    collection text,
    action_name text,
    routine_id uuid,
    agent_id uuid REFERENCES agents(id) ON DELETE SET NULL,
    enabled boolean NOT NULL DEFAULT true,
    last_triggered_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, id),
    FOREIGN KEY (org_id, app_id) REFERENCES local_apps(org_id, id) ON DELETE CASCADE
  )`,
    `CREATE INDEX IF NOT EXISTS local_app_bindings_trigger_kind_idx ON local_app_bindings (org_id, app_id, trigger_kind)`,
    `CREATE TABLE IF NOT EXISTS local_app_errors (
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    app_id text NOT NULL,
    id uuid NOT NULL,
    release_n integer,
    rev integer NOT NULL,
    fingerprint text NOT NULL,
    message text NOT NULL,
    stack text,
    occurrences integer NOT NULL DEFAULT 1,
    first_seen_at timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, id),
    FOREIGN KEY (org_id, app_id) REFERENCES local_apps(org_id, id) ON DELETE CASCADE
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS local_app_errors_fingerprint_uniq ON local_app_errors (org_id, app_id, rev, fingerprint)`,
    // Automatic team incident response and recovery limits (`schema/incidents.ts`).
    `CREATE TABLE IF NOT EXISTS "team_incidents" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "target_agent_id" uuid NOT NULL REFERENCES "agents"("id") ON DELETE CASCADE,
    "channel_id" uuid NOT NULL REFERENCES "channels"("id") ON DELETE CASCADE,
    "thread_root_id" uuid,
    "run_id" uuid,
    "routine_id" uuid,
    "routine_run_id" uuid,
    "kind" text NOT NULL,
    "error_code" text,
    "detail" text NOT NULL,
    "non_retryable" boolean NOT NULL DEFAULT false,
    "status" text NOT NULL DEFAULT 'reported',
    "woke_right_hand" boolean NOT NULL DEFAULT false,
    "retry_count" integer NOT NULL DEFAULT 0,
    "retried_run_id" uuid,
    "incident_channel_id" uuid,
    "incident_thread_id" uuid,
    "accountable_user_id" text,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "team_incidents_org_thread_idx" ON "team_incidents" ("org_id", "channel_id", "thread_root_id", "created_at")`,
    `CREATE INDEX IF NOT EXISTS "team_incidents_org_created_idx" ON "team_incidents" ("org_id", "created_at")`,
    `CREATE INDEX IF NOT EXISTS "team_incidents_org_run_idx" ON "team_incidents" ("org_id", "run_id")`,
    // Daily/monthly usage caps in USD or tokens per workspace and per agent (docs/adr/doug-0134-usage-caps.md).
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "usage_caps" jsonb NOT NULL DEFAULT '{}'::jsonb`,
    // What the model calls in flight may still use of those caps (docs/adr/doug-0134-usage-caps.md, addendum 2026-12-18).
    `CREATE TABLE IF NOT EXISTS "usage_cap_holds" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "agent_id" uuid,
    "nano_usd" bigint NOT NULL,
    "tokens" bigint NOT NULL,
    "expires_at" timestamp with time zone NOT NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "usage_cap_holds_org_id_expires_at_index" ON "usage_cap_holds" USING btree ("org_id", "expires_at")`,
    // Workspace guardrails and governance: the kill switch, domain and recipient policies, mandatory approvals and DLP
    // (docs/adr/doug-0136-guardrails-and-governance.md).
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "guardrails" jsonb NOT NULL DEFAULT '{}'::jsonb`,
    // The workspace's data catalog: domain, responsible person, classification, dictionary and retention per data
    // source (docs/adr/doug-0152-data-foundation.md).
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "data_catalog" jsonb NOT NULL DEFAULT '{}'::jsonb`,
    // Doug Wallet (docs/adr/doug-0135-doug-wallet.md §5, §6, §9): the wallet relay's installations on dougbot.app, this
    // installation's identity there, the metered calls not yet charged, and the services a workspace switched off.
    `CREATE TABLE IF NOT EXISTS "wallet_relay_installations" (
    "id" uuid PRIMARY KEY NOT NULL,
    "secret_hash" text NOT NULL UNIQUE,
    "public_url" text,
    "version" text,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "last_seen_at" timestamp with time zone NOT NULL DEFAULT now(),
    "blocked_at" timestamp with time zone
  )`,
    // When an installation first called the relay (docs/adr/doug-0135-doug-wallet.md §5): a registration never used is
    // forgotten after a day. Installations there before the column count as used, so none is lost when it comes.
    `DO $$ BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'wallet_relay_installations' AND column_name = 'used_at'
    ) THEN
      ALTER TABLE "wallet_relay_installations" ADD COLUMN "used_at" timestamp with time zone;
      UPDATE "wallet_relay_installations" SET "used_at" = "last_seen_at";
    END IF;
  END $$`,
    // Each unlock of the house craft, counted on the installation for the operator (docs/adr/doug-0135, addendum
    // 2026-12-05).
    `ALTER TABLE "wallet_relay_installations" ADD COLUMN IF NOT EXISTS "craft_unlocks" integer NOT NULL DEFAULT 0`,
    `ALTER TABLE "wallet_relay_installations" ADD COLUMN IF NOT EXISTS "craft_unlocked_at" timestamp with time zone`,
    // The credits of a server installed again from nothing (docs/adr/doug-0135, addendum 2026-12-23).
    `ALTER TABLE "wallet_relay_installations"
    ADD COLUMN IF NOT EXISTS "first_org_id" uuid,
    ADD COLUMN IF NOT EXISTS "recovery_hashes" text[],
    ADD COLUMN IF NOT EXISTS "succeeded_by" uuid,
    ADD COLUMN IF NOT EXISTS "succeeded_at" timestamp with time zone,
    ADD COLUMN IF NOT EXISTS "claim_attempts" integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS "claim_next_at" timestamp with time zone`,
    `CREATE INDEX IF NOT EXISTS "wallet_relay_installations_public_url_index"
    ON "wallet_relay_installations" ("public_url")`,
    `CREATE TABLE IF NOT EXISTS "instance_wallet_relay" (
    "id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
    "relay_url" text NOT NULL,
    "instance_id" text NOT NULL,
    "secret" text NOT NULL,
    "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT "instance_wallet_relay_one_row" CHECK ("id" = 1)
  )`,
    `CREATE TABLE IF NOT EXISTS "wallet_charges" (
    "id" uuid PRIMARY KEY NOT NULL,
    "wallet" text NOT NULL,
    "service" text NOT NULL,
    "cost_nano_usd" bigint NOT NULL,
    "calls" integer NOT NULL DEFAULT 1,
    "key" text NOT NULL UNIQUE,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "batch_id" uuid,
    "sent_at" timestamp with time zone,
    "credits" integer
  )`,
    `CREATE INDEX IF NOT EXISTS "wallet_charges_unsent_index" ON "wallet_charges" ("wallet", "service") WHERE "sent_at" IS NULL`,
    // The voices the wallet relay carries and who pays a live voice session (docs/adr/doug-0135-doug-wallet.md §8.2, §8.3).
    `CREATE TABLE IF NOT EXISTS "wallet_relay_sessions" (
    "id" uuid PRIMARY KEY NOT NULL,
    "installation_id" uuid NOT NULL,
    "wallet" text NOT NULL,
    "key" text NOT NULL,
    "service" text NOT NULL,
    "provider_session_id" text,
    "max_seconds" integer NOT NULL,
    "started_at" timestamp with time zone NOT NULL DEFAULT now(),
    "ended_at" timestamp with time zone,
    "seconds" integer NOT NULL DEFAULT 0,
    "cost_nano_usd" bigint NOT NULL DEFAULT 0,
    "credits" integer,
    "unpaid" integer NOT NULL DEFAULT 0,
    "charged_at" timestamp with time zone,
    CONSTRAINT "wallet_relay_sessions_installation_key" UNIQUE ("installation_id", "key")
  )`,
    `CREATE INDEX IF NOT EXISTS "wallet_relay_sessions_open_index" ON "wallet_relay_sessions" ("started_at") WHERE "charged_at" IS NULL`,
    `ALTER TABLE "live_voice_sessions" ADD COLUMN IF NOT EXISTS "paid_by" text NOT NULL DEFAULT 'own'`,
    // A batch the wallet service refused for good is parked, out of the next ticks and of what the wallet owes (§6).
    `ALTER TABLE "wallet_charges" ADD COLUMN IF NOT EXISTS "failed_at" timestamp with time zone`,
    // The same for a reserve AI call the relay served (§8.5): refused for good, parked, never sent again.
    `ALTER TABLE "wallet_relay_ai_charges" ADD COLUMN IF NOT EXISTS "failed_at" timestamp with time zone`,
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "wallet_off" text[] NOT NULL DEFAULT '{}'`,
    // What the wallet relay holds against a wallet while it serves (§6): each voice session's limit until it is charged,
    // and each AI call's most until its charge is written, so calls at once never spend the same credits.
    `ALTER TABLE "wallet_relay_sessions" ADD COLUMN IF NOT EXISTS "held_credits" integer NOT NULL DEFAULT 0`,
    `CREATE TABLE IF NOT EXISTS "wallet_relay_holds" (
    "id" uuid PRIMARY KEY NOT NULL,
    "wallet" text NOT NULL,
    "credits" integer NOT NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "expires_at" timestamp with time zone NOT NULL
  )`,
    `CREATE INDEX IF NOT EXISTS "wallet_relay_holds_wallet_index" ON "wallet_relay_holds" ("wallet")`,
    // A charge taken after a balance was read still counts against it (§6): a spending write through the passthrough
    // marks its hold taken, and the charges' rows are found by when they were taken.
    `ALTER TABLE "wallet_relay_holds" ADD COLUMN IF NOT EXISTS "taken_at" timestamp with time zone`,
    `CREATE INDEX IF NOT EXISTS "wallet_charges_sent_index" ON "wallet_charges" ("wallet", "sent_at")`,
    // A batch marked sent, found by its key instead of by reading every charge.
    `CREATE INDEX IF NOT EXISTS "wallet_charges_batch_index" ON "wallet_charges" ("batch_id") WHERE "batch_id" IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS "wallet_relay_ai_charges_charged_index" ON "wallet_relay_ai_charges" ("wallet", "charged_at")`,
    // A voice session's heartbeat, so the sweep picks up one a restart lost at its next tick, and a session whose charge
    // the wallet service refused for good, parked and holding nothing (docs/adr/doug-0135-doug-wallet.md §6, §8.2, §8.3).
    `ALTER TABLE "wallet_relay_sessions" ADD COLUMN IF NOT EXISTS "watched_at" timestamp with time zone DEFAULT now()`,
    `ALTER TABLE "wallet_relay_sessions" ADD COLUMN IF NOT EXISTS "failed_at" timestamp with time zone`,
    // The key of this installation's sealed house texts, kept sealed so a restart with the wallet relay out of reach
    // keeps the Doug team (docs/adr/doug-0136, addendum 2026-12-05).
    `CREATE TABLE IF NOT EXISTS "instance_house_key" (
    "id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
    "secret" text NOT NULL,
    "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT "instance_house_key_one_row" CHECK ("id" = 1)
  )`,
    // Whether a workspace's people heard its Doug Wallet runs low or ran out, once per crossing
    // (docs/adr/doug-0135-doug-wallet.md, addendum 2026-12-06).
    `CREATE TABLE IF NOT EXISTS "wallet_alerts" (
    "org_id" uuid PRIMARY KEY NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "low_at" timestamp with time zone,
    "empty_at" timestamp with time zone,
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    // The Marketplace's catalog over the internet (docs/adr/doug-0151-marketplace-feed.md, `schema/marketplace-feed.ts`):
    // the serving server's queue and items, every reading server's copy and its state, a listing's key and submission.
    `CREATE TABLE IF NOT EXISTS "marketplace_feed_submissions" (
    "id" uuid PRIMARY KEY NOT NULL,
    "key_hash" text NOT NULL,
    "item_id" uuid,
    "kind" text NOT NULL,
    "slug" text NOT NULL,
    "name" text NOT NULL,
    "summary" text NOT NULL DEFAULT '',
    "description" text NOT NULL DEFAULT '',
    "category" text NOT NULL DEFAULT 'productivity',
    "tags" text[] NOT NULL DEFAULT '{}'::text[],
    "locale" text,
    "author_name" text NOT NULL DEFAULT '',
    "payload" jsonb NOT NULL,
    "release_hash" text NOT NULL,
    "from_url" text,
    "state" text NOT NULL DEFAULT 'pending',
    "note" text,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "reviewed_at" timestamp with time zone,
    CONSTRAINT "marketplace_feed_submissions_kind" CHECK ("kind" in ('bot', 'skill'))
  )`,
    `CREATE INDEX IF NOT EXISTS "marketplace_feed_submissions_state_idx" ON "marketplace_feed_submissions" ("state", "created_at")`,
    `CREATE INDEX IF NOT EXISTS "marketplace_feed_submissions_key_idx" ON "marketplace_feed_submissions" ("key_hash")`,
    `CREATE TABLE IF NOT EXISTS "marketplace_feed_items" (
    "id" uuid PRIMARY KEY NOT NULL,
    "key_hash" text NOT NULL,
    "kind" text NOT NULL,
    "slug" text NOT NULL,
    "name" text NOT NULL,
    "summary" text NOT NULL DEFAULT '',
    "description" text NOT NULL DEFAULT '',
    "category" text NOT NULL DEFAULT 'productivity',
    "tags" text[] NOT NULL DEFAULT '{}'::text[],
    "locale" text,
    "author_name" text NOT NULL DEFAULT '',
    "payload" jsonb NOT NULL,
    "version" integer NOT NULL DEFAULT 1,
    "release_hash" text NOT NULL,
    "state" text NOT NULL DEFAULT 'live',
    "published_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "marketplace_feed_items_key" ON "marketplace_feed_items" ("key_hash")`,
    `CREATE INDEX IF NOT EXISTS "marketplace_feed_items_state_idx" ON "marketplace_feed_items" ("state")`,
    `CREATE TABLE IF NOT EXISTS "marketplace_feed_remote" (
    "id" uuid PRIMARY KEY NOT NULL,
    "kind" text NOT NULL,
    "slug" text NOT NULL,
    "name" text NOT NULL,
    "summary" text NOT NULL DEFAULT '',
    "description" text NOT NULL DEFAULT '',
    "category" text NOT NULL DEFAULT 'productivity',
    "tags" text[] NOT NULL DEFAULT '{}'::text[],
    "locale" text,
    "author_name" text NOT NULL DEFAULT '',
    "payload" jsonb NOT NULL,
    "version" integer NOT NULL,
    "release_hash" text NOT NULL,
    "published_at" timestamp with time zone NOT NULL,
    "fetched_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE TABLE IF NOT EXISTS "instance_marketplace_feed" (
    "id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
    "revision" text,
    "issued_at" timestamp with time zone,
    "fetched_at" timestamp with time zone,
    "due_at" timestamp with time zone NOT NULL DEFAULT now(),
    "last_error" text,
    CONSTRAINT "instance_marketplace_feed_one_row" CHECK ("id" = 1)
  )`,
    // The newest model list read from DougBot's site (docs/adr/doug-0225-model-list-feed.md): no tenant's.
    `CREATE TABLE IF NOT EXISTS "instance_model_feed" (
    "id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
    "revision" integer NOT NULL,
    "signed" jsonb NOT NULL,
    "fetched_at" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT "instance_model_feed_one_row" CHECK ("id" = 1)
  )`,
    `ALTER TABLE "marketplace_listings" ADD COLUMN IF NOT EXISTS "feed_key" text`,
    `ALTER TABLE "marketplace_listings" ADD COLUMN IF NOT EXISTS "feed_submission" jsonb`,
    // A bot's or skill's public link on the feed's site (docs/adr/doug-0151-marketplace-feed.md, addendum 2026-12-10).
    `ALTER TABLE "marketplace_feed_submissions" ADD COLUMN IF NOT EXISTS "unlisted" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "marketplace_feed_submissions" ADD COLUMN IF NOT EXISTS "share_id" text`,
    `ALTER TABLE "marketplace_feed_items" ADD COLUMN IF NOT EXISTS "withdrawn_by" text`,
    `ALTER TABLE "marketplace_feed_items" ADD COLUMN IF NOT EXISTS "share_id" text`,
    `ALTER TABLE "marketplace_feed_items" ADD COLUMN IF NOT EXISTS "unlisted" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "marketplace_feed_items" ADD COLUMN IF NOT EXISTS "report_count" integer NOT NULL DEFAULT 0`,
    `ALTER TABLE "marketplace_feed_items" ADD COLUMN IF NOT EXISTS "reported_at" timestamp with time zone`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "marketplace_feed_items_share_id" ON "marketplace_feed_items" ("share_id")`,
    `ALTER TABLE "marketplace_feed_remote" ADD COLUMN IF NOT EXISTS "unlisted" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "marketplace_feed_remote" ADD COLUMN IF NOT EXISTS "share_id" text`,
    // The coding CLIs' own MCP servers on a computer: what is turned off for the workspace, and the last list
    // (docs/adr/doug-0152-cli-mcps.md).
    `ALTER TABLE "machines" ADD COLUMN IF NOT EXISTS "cli_mcp_disabled" jsonb DEFAULT '{}'::jsonb NOT NULL`,
    `ALTER TABLE "machines" ADD COLUMN IF NOT EXISTS "cli_mcp_snapshot" jsonb`,
    // A connected computer's other disks, which its agents may ask for (docs/adr/doug-0219-the-computers-other-disks.md).
    `ALTER TABLE "machines" ADD COLUMN IF NOT EXISTS "disks" jsonb`,
    // doug-0152 part 1: the audit trail nobody can change unseen (docs/adr/doug-0152-auditable-ai-governance.md). Each
    // workspace's rows chained by `seq`, `prev_hash` and `hash`; bulk operations and causes; the head signed daily into
    // `audit_checkpoints` with the server's own key (`instance_secrets` `audit_signing`); and a trigger that refuses any
    // UPDATE or DELETE but inside a transaction that called `allowAuditPurge`, and the one UPDATE that chains a row
    // written before the chain (`chainBackfill`), its data unchanged.
    `ALTER TABLE "audit_log" ADD COLUMN IF NOT EXISTS "seq" bigint`,
    `ALTER TABLE "audit_log" ADD COLUMN IF NOT EXISTS "prev_hash" text`,
    `ALTER TABLE "audit_log" ADD COLUMN IF NOT EXISTS "hash" text`,
    `ALTER TABLE "audit_log" ADD COLUMN IF NOT EXISTS "operation_id" uuid`,
    `ALTER TABLE "audit_log" ADD COLUMN IF NOT EXISTS "cause" jsonb`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "audit_log_org_seq" ON "audit_log" ("org_id", "seq")`,
    `CREATE INDEX IF NOT EXISTS "audit_log_operation" ON "audit_log" ("org_id", "operation_id")`,
    `CREATE INDEX IF NOT EXISTS "audit_log_unchained" ON "audit_log" ("org_id") WHERE "seq" IS NULL`,
    `CREATE TABLE IF NOT EXISTS "audit_checkpoints" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "seq" bigint NOT NULL,
    "hash" text NOT NULL,
    "signed_at" timestamp with time zone NOT NULL DEFAULT now(),
    "signature" text NOT NULL,
    "key_id" text NOT NULL
  )`,
    `CREATE INDEX IF NOT EXISTS "audit_checkpoints_org_id_seq_index" ON "audit_checkpoints" ("org_id", "seq")`,
    `ALTER TABLE "instance_secrets" DROP CONSTRAINT IF EXISTS "instance_secrets_name"`,
    `ALTER TABLE "instance_secrets" ADD CONSTRAINT "instance_secrets_name"
    CHECK ("name" in ('typesafe', 'giphy', 'speech', 'github_app', 'audit_signing'))`,
    `CREATE OR REPLACE FUNCTION "dougbot_audit_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF coalesce(current_setting('dougbot.audit_purge', true), '') <> '' THEN
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND OLD."seq" IS NULL AND NEW."seq" IS NOT NULL
      AND (NEW."id", NEW."org_id", NEW."actor_type", NEW."actor_id", NEW."action", NEW."target_type", NEW."target_id",
        NEW."details", NEW."run_id", NEW."channel_id", NEW."on_behalf_of_user_id", NEW."outcome", NEW."created_at",
        NEW."operation_id", NEW."cause")
      IS NOT DISTINCT FROM (OLD."id", OLD."org_id", OLD."actor_type", OLD."actor_id", OLD."action", OLD."target_type",
        OLD."target_id", OLD."details", OLD."run_id", OLD."channel_id", OLD."on_behalf_of_user_id", OLD."outcome",
        OLD."created_at", OLD."operation_id", OLD."cause") THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'audit_log is append-only (docs/adr/doug-0152-auditable-ai-governance.md)'
      USING ERRCODE = 'insufficient_privilege';
  END $$`,
    `CREATE OR REPLACE TRIGGER "audit_log_append_only" BEFORE UPDATE OR DELETE ON "audit_log"
    FOR EACH ROW EXECUTE FUNCTION "dougbot_audit_append_only"()`,
    // doug-0152 part 2: the AI system in view (docs/adr/doug-0152-auditable-ai-governance.md, `schema/ai-governance.ts`):
    // impact assessments, access reviews, the incident register, why an agent never asks, and the review cadence.
    `ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "never_ask_reason" text`,
    `ALTER TABLE "organization_settings" ADD COLUMN IF NOT EXISTS "access_review_every_months" integer`,
    `CREATE TABLE IF NOT EXISTS "ai_impact_assessments" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "agent_id" uuid NOT NULL,
    "answers" jsonb NOT NULL,
    "risk_tier" text NOT NULL,
    "review_every_days" integer NOT NULL,
    "reach" jsonb NOT NULL,
    "assessed_by" text NOT NULL,
    "assessed_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "ai_impact_assessments_agent_fk" FOREIGN KEY ("org_id", "agent_id")
      REFERENCES "agents"("org_id", "id") ON DELETE cascade,
    CONSTRAINT "ai_impact_assessments_tier" CHECK ("risk_tier" in ('low', 'medium', 'high'))
  )`,
    `CREATE INDEX IF NOT EXISTS "ai_impact_assessments_org_id_agent_id_assessed_at_index" ON "ai_impact_assessments" ("org_id", "agent_id", "assessed_at")`,
    `CREATE TABLE IF NOT EXISTS "access_reviews" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "period" text NOT NULL,
    "status" text DEFAULT 'open' NOT NULL,
    "opened_at" timestamp with time zone DEFAULT now() NOT NULL,
    "opened_by" text,
    "closed_at" timestamp with time zone,
    "closed_by" text,
    CONSTRAINT "access_reviews_status" CHECK ("status" in ('open', 'done', 'cancelled'))
  )`,
    `ALTER TABLE "access_reviews" DROP CONSTRAINT IF EXISTS "access_reviews_status"`,
    `ALTER TABLE "access_reviews" ADD CONSTRAINT "access_reviews_status"
    CHECK ("status" in ('open', 'done', 'cancelled'))`,
    `CREATE INDEX IF NOT EXISTS "access_reviews_org_id_opened_at_index" ON "access_reviews" ("org_id", "opened_at")`,
    // One open review per workspace at a time.
    `CREATE UNIQUE INDEX IF NOT EXISTS "access_reviews_one_open" ON "access_reviews" ("org_id") WHERE "status" = 'open'`,
    `CREATE TABLE IF NOT EXISTS "access_review_items" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
    "review_id" uuid NOT NULL REFERENCES "access_reviews"("id") ON DELETE cascade,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "agent_id" uuid NOT NULL,
    "connection_id" uuid,
    "scope" text NOT NULL,
    "decision" text,
    "decided_by" text,
    "decided_at" timestamp with time zone,
    CONSTRAINT "access_review_items_agent_fk" FOREIGN KEY ("org_id", "agent_id")
      REFERENCES "agents"("org_id", "id") ON DELETE cascade,
    CONSTRAINT "access_review_items_decision" CHECK ("decision" is null or "decision" in ('keep', 'cut'))
  )`,
    `CREATE INDEX IF NOT EXISTS "access_review_items_review_id_index" ON "access_review_items" ("review_id")`,
    `CREATE INDEX IF NOT EXISTS "access_review_items_org_id_agent_id_index" ON "access_review_items" ("org_id", "agent_id")`,
    `CREATE TABLE IF NOT EXISTS "ai_incidents" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "title" text NOT NULL,
    "severity" text NOT NULL,
    "status" text DEFAULT 'open' NOT NULL,
    "cause" text DEFAULT '' NOT NULL,
    "fix" text DEFAULT '' NOT NULL,
    "prevention" text DEFAULT '' NOT NULL,
    "system_key" text,
    "opened_by" text,
    "opened_at" timestamp with time zone DEFAULT now() NOT NULL,
    "closed_by" text,
    "closed_at" timestamp with time zone,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "ai_incidents_severity" CHECK ("severity" in ('low', 'medium', 'high', 'critical')),
    CONSTRAINT "ai_incidents_status" CHECK ("status" in ('open', 'mitigated', 'closed'))
  )`,
    `CREATE INDEX IF NOT EXISTS "ai_incidents_org_id_opened_at_index" ON "ai_incidents" ("org_id", "opened_at")`,
    // A boot step's incident is filed once per workspace (`fileTwinLoopIncident`).
    `CREATE UNIQUE INDEX IF NOT EXISTS "ai_incidents_system_key" ON "ai_incidents" ("org_id", "system_key") WHERE "system_key" is not null`,
    `CREATE TABLE IF NOT EXISTS "ai_incident_audit_links" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
    "incident_id" uuid NOT NULL REFERENCES "ai_incidents"("id") ON DELETE cascade,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "audit_id" uuid,
    "operation_id" uuid,
    CONSTRAINT "ai_incident_audit_links_target" CHECK ("audit_id" is not null or "operation_id" is not null)
  )`,
    `CREATE INDEX IF NOT EXISTS "ai_incident_audit_links_incident_id_index" ON "ai_incident_audit_links" ("incident_id")`,
    // MCP events (docs/adr/doug-0159-mcp-events.md): routines listening to a connected MCP server, and the stateful
    // sessions of AI apps on this server's own `/mcp` (`schema/mcp-events.ts`).
    `CREATE TABLE IF NOT EXISTS "mcp_event_subscriptions" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "connection_id" uuid NOT NULL REFERENCES "connector_connections"("id") ON DELETE cascade,
    "routine_id" uuid NOT NULL REFERENCES "routines"("id") ON DELETE cascade,
    "method" text NOT NULL DEFAULT '*',
    "resource_uri" text,
    "filter" jsonb,
    "poll_tool" text,
    "poll_interval_seconds" integer,
    "poll_cursor" text,
    "poll_due_at" timestamp with time zone,
    "active" boolean NOT NULL DEFAULT true,
    "last_event_id" text,
    "lease_owner" text,
    "lease_until" timestamp with time zone,
    "last_connected_at" timestamp with time zone,
    "last_event_at" timestamp with time zone,
    "last_error" text,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
    `CREATE INDEX IF NOT EXISTS "mcp_event_subscriptions_org_id_routine_id_index" ON "mcp_event_subscriptions" ("org_id", "routine_id")`,
    `CREATE INDEX IF NOT EXISTS "mcp_event_subscriptions_connection_id_active_index" ON "mcp_event_subscriptions" ("connection_id", "active")`,
    `CREATE TABLE IF NOT EXISTS "mcp_sessions" (
    "id" text PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "grant_id" uuid NOT NULL REFERENCES "app_grants"("id") ON DELETE cascade,
    "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
    "scopes" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "subscribed_uris" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "last_event_id" text,
    "expires_at" timestamp with time zone NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
    `CREATE INDEX IF NOT EXISTS "mcp_sessions_grant_id_index" ON "mcp_sessions" ("grant_id")`,
    `CREATE INDEX IF NOT EXISTS "mcp_sessions_expires_at_index" ON "mcp_sessions" ("expires_at")`,
    // A person's own computer from another workspace brought into this one (docs/adr/doug-0160-cross-machine-agent-channels.md).
    `CREATE TABLE IF NOT EXISTS "account_machine_links" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "source_org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "source_machine_id" uuid NOT NULL REFERENCES "machines"("id") ON DELETE CASCADE,
    "owner_user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "label" text,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT "account_machine_links_org_machine" UNIQUE ("org_id", "source_machine_id"),
    CONSTRAINT "account_machine_links_other_org" CHECK ("org_id" <> "source_org_id")
  )`,
    `CREATE INDEX IF NOT EXISTS "account_machine_links_owner_idx" ON "account_machine_links" ("owner_user_id")`,
    // A yes said in words that covers the next calls of a kind in one conversation for a while
    // (docs/adr/doug-0162-approvals-in-words.md).
    `CREATE TABLE IF NOT EXISTS "approval_grants" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "agent_id" uuid NOT NULL,
    "channel_id" uuid NOT NULL,
    "connection_id" uuid REFERENCES "connector_connections"("id") ON DELETE CASCADE,
    "tool" text NOT NULL,
    "action" text NOT NULL DEFAULT '',
    "granted_by_user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "message_id" uuid,
    "expires_at" timestamp with time zone NOT NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT "approval_grants_agent_fk" FOREIGN KEY ("org_id", "agent_id") REFERENCES "agents"("org_id", "id") ON DELETE CASCADE
  )`,
    `CREATE INDEX IF NOT EXISTS "approval_grants_lookup" ON "approval_grants" ("org_id", "agent_id", "channel_id", "expires_at")`,
    // Per-conversation and per-section usage lookups (ADR 0063 addendum): `usage_records_run_id_index` is already above.
    `CREATE INDEX IF NOT EXISTS "agent_runs_org_channel_idx" ON "agent_runs" ("org_id", "channel_id")`,
    // The house line through DougBot's wallet relay (docs/adr/doug-0135-doug-wallet.md, addendum 2026-12-11): the relay's
    // calls, what the calling service reported on them and its number checks, read by the installation that asked; and,
    // on the installation, the last relayed event applied to a call and the relay's id of a number check.
    `CREATE TABLE IF NOT EXISTS "wallet_relay_phone_calls" (
    "id" uuid PRIMARY KEY NOT NULL,
    "installation_id" uuid NOT NULL,
    "remote_org_id" text NOT NULL,
    "wallet" text NOT NULL,
    "provider_call_id" text,
    "engine" text NOT NULL,
    "hook_hash" text NOT NULL,
    "max_seconds" integer NOT NULL,
    "held_credits" integer NOT NULL DEFAULT 0,
    "status" text NOT NULL DEFAULT 'calling',
    "recording_path" text,
    "billed_seconds" integer,
    "credits" integer,
    "charged_at" timestamp with time zone,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "ended_at" timestamp with time zone
  )`,
    `CREATE INDEX IF NOT EXISTS "wallet_relay_phone_calls_installation_index" ON "wallet_relay_phone_calls" ("installation_id", "created_at")`,
    `CREATE TABLE IF NOT EXISTS "wallet_relay_phone_events" (
    "id" uuid PRIMARY KEY NOT NULL,
    "seq" integer NOT NULL,
    "call_id" uuid NOT NULL REFERENCES "wallet_relay_phone_calls"("id") ON DELETE CASCADE,
    "kind" text NOT NULL,
    "payload" jsonb NOT NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT "wallet_relay_phone_events_call_seq" UNIQUE ("call_id", "seq")
  )`,
    `CREATE TABLE IF NOT EXISTS "wallet_relay_phone_verifications" (
    "id" uuid PRIMARY KEY NOT NULL,
    "installation_id" uuid NOT NULL,
    "remote_org_id" text NOT NULL,
    "number" text NOT NULL,
    "hook_hash" text NOT NULL,
    "status" text NOT NULL DEFAULT 'pending',
    "payload" jsonb,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "wallet_relay_phone_verifications_lookup" ON "wallet_relay_phone_verifications" ("installation_id", "remote_org_id", "number", "status")`,
    `ALTER TABLE "phone_calls" ADD COLUMN IF NOT EXISTS "relay_event_seq" integer`,
    `ALTER TABLE "person_phones" ADD COLUMN IF NOT EXISTS "verify_relay_id" uuid`,
    `ALTER TABLE "person_phones" ADD COLUMN IF NOT EXISTS "verify_relay_org" uuid`,
    // Partial/composite indexes for high-frequency relay polling and per-conversation usage queries (avoids full scans on PGlite).
    `CREATE INDEX IF NOT EXISTS "phone_calls_relay_active_index" ON "phone_calls" ("created_at") WHERE "relay_event_seq" IS NOT NULL AND "ended_at" IS NULL`,
    `CREATE INDEX IF NOT EXISTS "person_phones_verify_relay_index" ON "person_phones" ("user_id") WHERE "verify_relay_id" IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS "agent_runs_org_channel_created_index" ON "agent_runs" ("org_id", "channel_id", "created_at")`,
    // Hot-path partial/GIN/composite indexes for channel feeds, memory marks, outbox polls, active runs, read markers, and wiki links.
    `CREATE INDEX IF NOT EXISTS "context_items_source_ids_gin_idx" ON "context_items" USING gin ("source_ids") WHERE "status" = 'active' AND "agent_id" IS NOT NULL AND "superseded_by" IS NULL`,
    `CREATE INDEX IF NOT EXISTS "messages_org_channel_root_created_id_idx" ON "messages" USING btree ("org_id", "channel_id", "created_at" DESC, "id" DESC) WHERE "thread_id" IS NULL AND "deleted_at" IS NULL`,
    `CREATE INDEX IF NOT EXISTS "messages_org_channel_mentions_created_idx" ON "messages" USING btree ("org_id", "channel_id", "created_at" DESC) WHERE cardinality("mentioned_user_ids") > 0 AND "deleted_at" IS NULL`,
    `CREATE INDEX IF NOT EXISTS "agent_runs_active_org_channel_idx" ON "agent_runs" ("org_id", "channel_id", "status") WHERE "status" IN ('queued', 'running', 'waiting_approval', 'waiting_input')`,
    `CREATE INDEX IF NOT EXISTS "outbox_due_kind_idx" ON "outbox" ("next_attempt_at", "kind") WHERE "status" = 'pending'`,
    `CREATE INDEX IF NOT EXISTS "outbox_leased_kind_idx" ON "outbox" ("locked_until", "kind") WHERE "status" = 'processing'`,
    `CREATE INDEX IF NOT EXISTS "agent_run_steps_run_kind_seq_idx" ON "agent_run_steps" ("run_id", "kind", "seq")`,
    `CREATE INDEX IF NOT EXISTS "channel_reads_org_user_channel_idx" ON "channel_reads" ("org_id", "user_id", "channel_id")`,
    `CREATE INDEX IF NOT EXISTS "thread_reads_org_user_root_idx" ON "thread_reads" ("org_id", "user_id", "root_message_id")`,
    `CREATE INDEX IF NOT EXISTS "thread_follows_org_user_root_idx" ON "thread_follows" ("org_id", "user_id", "root_message_id")`,
    `CREATE INDEX IF NOT EXISTS "wiki_pages_aliases_gin_idx" ON "wiki_pages" USING gin ("aliases") WHERE "deleted_at" IS NULL`,
    `CREATE INDEX IF NOT EXISTS "artifacts_org_channel_drive_updated_idx" ON "artifacts" ("org_id", "channel_id", "updated_at" DESC, "id" DESC) WHERE "deleted_at" IS NULL AND "in_drive" = true`,
    `CREATE INDEX IF NOT EXISTS "artifacts_org_drive_updated_idx" ON "artifacts" ("org_id", "updated_at" DESC, "id" DESC) WHERE "deleted_at" IS NULL AND "in_drive" = true`,
    // WhatsApp hot paths (`lid` lookup, `@mention` sender-name resolution, DESC pagination) and idle background sweeps.
    `CREATE INDEX IF NOT EXISTS "whatsapp_chats_lid" ON "whatsapp_chats" ("account_id", "lid") WHERE "lid" IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS "whatsapp_messages_sender_name" ON "whatsapp_messages" ("account_id", "sender_jid", "at" DESC) WHERE "sender_name" <> ''`,
    `CREATE INDEX IF NOT EXISTS "whatsapp_messages_chat_order" ON "whatsapp_messages" ("chat_id", "at" DESC, "id" DESC)`,
    `CREATE INDEX IF NOT EXISTS "agent_runs_ended_inbox_idx" ON "agent_runs" ("updated_at") WHERE "status" IN ('done', 'failed', 'canceled') AND (cardinality("pending_message_ids") + cardinality("after_message_ids")) > 0`,
    `CREATE INDEX IF NOT EXISTS "portal_post_notes_draft_idx" ON "portal_post_notes" ("at") WHERE "draft" = true`,
    // Scroll tests (docs/adr/doug-0191-scroll-test.md): a piece of the conversation in a feed behind a link its maker
    // shares by hand, and the answers people gave. Only the link's token hash is kept.
    `CREATE TABLE IF NOT EXISTS "scroll_tests" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "created_by" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
    "artifact_id" uuid NOT NULL REFERENCES "artifacts"("id") ON DELETE cascade,
    "artifact_version" integer NOT NULL,
    "media" text NOT NULL,
    "caption" text DEFAULT '' NOT NULL,
    "offer" text NOT NULL,
    "token_hash" text NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "revoked_at" timestamp with time zone
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "scroll_tests_token" ON "scroll_tests" ("token_hash")`,
    `CREATE INDEX IF NOT EXISTS "scroll_tests_org_id_artifact_id_created_by_index" ON "scroll_tests" ("org_id", "artifact_id", "created_by")`,
    `CREATE TABLE IF NOT EXISTS "scroll_test_answers" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "test_id" uuid NOT NULL REFERENCES "scroll_tests"("id") ON DELETE cascade,
    "respondent" text NOT NULL,
    "recall" text,
    "seen" text NOT NULL,
    "understood" text,
    "dwell_ms" integer,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "scroll_test_answers_respondent" ON "scroll_test_answers" ("test_id", "respondent")`,
    `CREATE INDEX IF NOT EXISTS "scroll_test_answers_test_id_created_at_index" ON "scroll_test_answers" ("test_id", "created_at")`,
    // Douggy Widgets (docs/adr/doug-0191-douggy-widgets.md): private home widgets, versions, state, installs, requests.
    `CREATE TABLE IF NOT EXISTS "home_widgets" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "owner_user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "agent_id" uuid,
    "title" text NOT NULL,
    "prompt" text NOT NULL DEFAULT '',
    "spec" jsonb NOT NULL,
    "spec_rev" integer NOT NULL DEFAULT 1,
    "manifest" jsonb NOT NULL DEFAULT '{"uses":[],"ai":false,"actions":[]}'::jsonb,
    "data" jsonb NOT NULL DEFAULT '{}'::jsonb,
    "summary" text NOT NULL DEFAULT '',
    "sources" text[] NOT NULL DEFAULT '{}'::text[],
    "status" text NOT NULL DEFAULT 'ok',
    "failure_code" text,
    "failure_detail" text,
    "schedule" text NOT NULL DEFAULT 'manual',
    "alert_enabled" boolean NOT NULL DEFAULT false,
    "alert_condition" text NOT NULL DEFAULT '',
    "alert_user_id" text,
    "permission" text NOT NULL DEFAULT 'none',
    "permission_rev" integer NOT NULL DEFAULT 0,
    "permission_hash" text,
    "permission_at" timestamp with time zone,
    "pending_spec" jsonb,
    "pending_manifest" jsonb,
    "pending_prompt" text,
    "pending_note" text,
    "example" boolean NOT NULL DEFAULT false,
    "created_by_user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
    "created_by_run_id" uuid,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "home_widgets_org_owner_idx" ON "home_widgets" ("org_id", "owner_user_id", "created_at")`,
    `CREATE INDEX IF NOT EXISTS "home_widgets_org_updated_idx" ON "home_widgets" ("org_id", "updated_at")`,
    `CREATE TABLE IF NOT EXISTS "home_widget_versions" (
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "widget_id" uuid NOT NULL REFERENCES "home_widgets"("id") ON DELETE CASCADE,
    "rev" integer NOT NULL,
    "spec" jsonb NOT NULL,
    "prompt" text NOT NULL DEFAULT '',
    "manifest" jsonb NOT NULL DEFAULT '{"uses":[],"ai":false,"actions":[]}'::jsonb,
    "note" text NOT NULL DEFAULT '',
    "created_by_user_id" text,
    "created_by_run_id" uuid,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    PRIMARY KEY ("org_id", "widget_id", "rev")
  )`,
    `CREATE INDEX IF NOT EXISTS "home_widget_versions_widget_idx" ON "home_widget_versions" ("widget_id", "rev")`,
    `CREATE TABLE IF NOT EXISTS "home_widget_updates" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "widget_id" uuid NOT NULL REFERENCES "home_widgets"("id") ON DELETE CASCADE,
    "status" text NOT NULL DEFAULT 'ok',
    "summary" text NOT NULL DEFAULT '',
    "data" jsonb NOT NULL DEFAULT '{}'::jsonb,
    "alert" jsonb,
    "failure_code" text,
    "cost_nano_usd" bigint NOT NULL DEFAULT 0,
    "tokens" integer NOT NULL DEFAULT 0,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "home_widget_updates_widget_idx" ON "home_widget_updates" ("widget_id", "created_at")`,
    `CREATE TABLE IF NOT EXISTS "home_widget_state" (
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "widget_id" uuid PRIMARY KEY NOT NULL REFERENCES "home_widgets"("id") ON DELETE CASCADE,
    "values" jsonb NOT NULL DEFAULT '{}'::jsonb,
    "state_rev" bigint NOT NULL DEFAULT 0,
    "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_by_install_id" uuid
  )`,
    `CREATE TABLE IF NOT EXISTS "home_widget_state_ops" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "widget_id" uuid NOT NULL REFERENCES "home_widgets"("id") ON DELETE CASCADE,
    "actor_key" text NOT NULL,
    "op_id" text NOT NULL,
    "ops" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "received_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "home_widget_state_ops_unique" ON "home_widget_state_ops" ("org_id", "widget_id", "actor_key", "op_id")`,
    `CREATE INDEX IF NOT EXISTS "home_widget_state_ops_widget_idx" ON "home_widget_state_ops" ("org_id", "widget_id", "received_at")`,
    `CREATE TABLE IF NOT EXISTS "home_widget_installs" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "widget_id" uuid NOT NULL REFERENCES "home_widgets"("id") ON DELETE CASCADE,
    "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "device_id" text NOT NULL,
    "platform" text NOT NULL DEFAULT 'web',
    "app_version" text,
    "os_version" text,
    "size_pref" text,
    "theme_pref" text,
    "token_hash" text NOT NULL,
    "token_hint" text NOT NULL DEFAULT '',
    "permission_rev" integer NOT NULL DEFAULT 0,
    "last_seen_at" timestamp with time zone,
    "last_snapshot_at" timestamp with time zone,
    "removed_at" timestamp with time zone,
    "revoked_at" timestamp with time zone,
    "paused_at" timestamp with time zone,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "home_widget_installs_token_hash" ON "home_widget_installs" ("token_hash")`,
    `CREATE INDEX IF NOT EXISTS "home_widget_installs_org_token_idx" ON "home_widget_installs" ("org_id", "token_hash")`,
    `CREATE INDEX IF NOT EXISTS "home_widget_installs_widget_idx" ON "home_widget_installs" ("org_id", "widget_id")`,
    `ALTER TABLE "home_widget_installs" ADD COLUMN IF NOT EXISTS "paused_at" timestamp with time zone`,
    `CREATE TABLE IF NOT EXISTS "home_widget_requests" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "widget_id" uuid NOT NULL REFERENCES "home_widgets"("id") ON DELETE CASCADE,
    "install_id" uuid REFERENCES "home_widget_installs"("id") ON DELETE SET NULL,
    "user_id" text,
    "kind" text NOT NULL DEFAULT 'ask',
    "action_key" text,
    "question_hash" text,
    "request_hash" text,
    "status" text NOT NULL DEFAULT 'done',
    "answer" text,
    "answer_expires_at" timestamp with time zone,
    "cost_nano_usd" bigint NOT NULL DEFAULT 0,
    "tokens" integer NOT NULL DEFAULT 0,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    `CREATE INDEX IF NOT EXISTS "home_widget_requests_widget_idx" ON "home_widget_requests" ("org_id", "widget_id", "kind", "created_at")`,
    `CREATE TABLE IF NOT EXISTS "home_widget_routines" (
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "widget_id" uuid PRIMARY KEY NOT NULL REFERENCES "home_widgets"("id") ON DELETE CASCADE,
    "schedule" text NOT NULL DEFAULT 'hour',
    "next_run_at" timestamp with time zone,
    "paused_reason" text,
    "last_run_at" timestamp with time zone,
    "last_status" text,
    "last_failure_code" text,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
    // Doug Central's choices, the person's own across their workspaces (docs/adr/doug-0212-doug-central.md).
    `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "doug_central" jsonb NOT NULL DEFAULT '{}'::jsonb`,
    `CREATE TABLE IF NOT EXISTS "doug_councils" (
    "id" uuid PRIMARY KEY,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
    "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "status" text NOT NULL,
    "question" text NOT NULL,
    "share_opinions" boolean NOT NULL,
    "members" jsonb NOT NULL,
    "agreement" text,
    "disagreement" text,
    "conclusion" text
  )`,
    `CREATE INDEX IF NOT EXISTS "doug_councils_history" ON "doug_councils" ("user_id", "created_at")`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "doug_councils_active" ON "doug_councils" ("user_id") WHERE "status" IN ('queued','running')`,
    // The DEV area: a mission's GitHub repository and pull request, for its lists (docs/adr/doug-0217-dev-area.md).
    // When a person cleared a stalled task from the list above the board (`clearStalled` in the engine's issues).
    `ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "stall_cleared_at" timestamp with time zone`,
    `ALTER TABLE "missions" ADD COLUMN IF NOT EXISTS "dev_repo" text`,
    `ALTER TABLE "missions" ADD COLUMN IF NOT EXISTS "dev_pull" jsonb`,
    `ALTER TABLE "missions" ADD COLUMN IF NOT EXISTS "team" jsonb NOT NULL DEFAULT '[]'::jsonb`,
    `ALTER TABLE "missions" ADD COLUMN IF NOT EXISTS "ai" jsonb`,
    `CREATE INDEX IF NOT EXISTS "missions_org_branch_idx" ON "missions" ("org_id", "branch") WHERE "branch" IS NOT NULL`,
    // Agenda: when each person means to do a task, and the tasks that come back (docs/adr/doug-0222-agenda.md).
    `ALTER TABLE "issue_assignees" ADD COLUMN IF NOT EXISTS "plan_day" date`,
    `ALTER TABLE "issue_assignees" ADD COLUMN IF NOT EXISTS "plan_at" timestamp with time zone`,
    `ALTER TABLE "issue_assignees" ADD COLUMN IF NOT EXISTS "plan_minutes" integer`,
    `ALTER TABLE "issue_assignees" ADD COLUMN IF NOT EXISTS "plan_reminded_at" timestamp with time zone`,
    `CREATE INDEX IF NOT EXISTS "issue_assignees_plan_at_idx" ON "issue_assignees" ("plan_at") WHERE "plan_at" IS NOT NULL`,
    `ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "repeat" jsonb`,
    // The desktop app kept conversations of its own with each agent for a day, which the web and the phone never listed
    // (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-12-21 (2)): they join the ones every app shares. The
    // only one with its agent becomes the conversation; beside another it becomes one of its tabs, nothing lost.
    BACKFILL_DESKTOP_CONVERSATIONS,
    // What a call will change, shown on its card before anyone decides, and the Google Docs edits an agent made, kept to
    // undo them (docs/adr/doug-0233-google-docs-edits.md).
    `ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "preview" jsonb`,
    `ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "rule_id" uuid`,
    `CREATE TABLE IF NOT EXISTS "google_doc_edits" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "connection_id" uuid NOT NULL,
    "agent_id" uuid,
    "run_id" uuid,
    "document_id" text NOT NULL,
    "tab_id" text,
    "title" text NOT NULL,
    "account" text,
    "revision_before" text NOT NULL,
    "revision_after" text NOT NULL,
    "changes" jsonb NOT NULL,
    "inverse" jsonb NOT NULL,
    "undone_at" timestamp with time zone,
    "undo_revision" text,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
    `ALTER TABLE "google_doc_edits" ADD COLUMN IF NOT EXISTS "settled" jsonb DEFAULT '[]'::jsonb NOT NULL`,
    `CREATE INDEX IF NOT EXISTS "google_doc_edits_org_id_document_id_created_at_index" ON "google_doc_edits" ("org_id", "document_id", "created_at")`,
    `CREATE TABLE IF NOT EXISTS "google_file_edit_rules" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "kind" text NOT NULL,
    "file_id" text NOT NULL,
    "created_by_user_id" text NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    UNIQUE ("org_id", "kind", "file_id")
  )`,
    // The Google Slides edits an agent made, kept the same way (docs/adr/doug-0234-google-slides-edits.md).
    `CREATE TABLE IF NOT EXISTS "google_slide_edits" (
    "id" uuid PRIMARY KEY NOT NULL,
    "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
    "connection_id" uuid NOT NULL,
    "agent_id" uuid,
    "run_id" uuid,
    "presentation_id" text NOT NULL,
    "title" text NOT NULL,
    "account" text,
    "changes" jsonb NOT NULL,
    "settled" jsonb DEFAULT '[]'::jsonb NOT NULL,
    "redo_of" jsonb,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
    `CREATE INDEX IF NOT EXISTS "google_slide_edits_org_id_presentation_id_created_at_index" ON "google_slide_edits" ("org_id", "presentation_id", "created_at")`,
    // Hot-path partial, covering and pattern-ops indexes for sweeps, quotas, media, calibration, waitlist and auth.
    `CREATE INDEX IF NOT EXISTS "house_ai_uses_owed_index" ON "house_ai_uses" ("created_at") WHERE "charged_at" IS NULL`,
    `CREATE INDEX IF NOT EXISTS "live_assets_org_platform_created_idx" ON "live_assets" ("org_id", "created_at") INCLUDE ("size") WHERE "storage_config_id" IS NULL`,
    `CREATE INDEX IF NOT EXISTS "live_assets_artifact_sha256_size_idx" ON "live_assets" ("artifact_id", "sha256", "size")`,
    `CREATE INDEX IF NOT EXISTS "usage_cap_holds_org_expires_cov_idx" ON "usage_cap_holds" ("org_id", "expires_at") INCLUDE ("agent_id", "nano_usd", "tokens")`,
    `CREATE INDEX IF NOT EXISTS "ai_limit_alerts_org_account_active_idx" ON "ai_limit_alerts" ("org_id", "account_id") WHERE "ended_at" IS NULL`,
    `CREATE INDEX IF NOT EXISTS "session_summaries_org_channel_done_until_idx" ON "session_summaries" ("org_id", "channel_id", "until_at") WHERE "status" = 'done'`,
    `CREATE INDEX IF NOT EXISTS "media_generations_org_artifact_idx" ON "media_generations" ("org_id", "artifact_id") WHERE "artifact_id" IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS "media_generations_org_user_created_idx" ON "media_generations" ("org_id", "user_id", "created_at" DESC) WHERE "status" <> 'reserved'`,
    `CREATE INDEX IF NOT EXISTS "machine_calibrations_machine_applied_idx" ON "machine_calibrations" ("machine_id", "applied_at" DESC) WHERE "applied_at" IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS "waitlist_entries_confirmed_created_id_idx" ON "waitlist_entries" ("created_at", "id") WHERE "confirmed_at" IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS "verifications_identifier_pattern_expires_index" ON "verifications" ("identifier" text_pattern_ops, "expires_at")`,
  ];
  return { statements, oneTimeRepairs: ONE_TIME_REPAIRS };
}
