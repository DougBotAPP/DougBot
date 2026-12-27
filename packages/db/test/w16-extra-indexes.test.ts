import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { applyExtraSchema, type Database, rowsOf } from "../src/client";
import { createTestDatabase } from "./pglite";

const EXPECTED_INDEXES = [
  // routine_runs
  { table: "routine_runs", name: "routine_runs_ronda_until_idx" },
  { table: "routine_runs", name: "routine_runs_routine_opening_at_idx" },
  { table: "routine_runs", name: "routine_runs_routine_judge_down_at_idx" },
  // outbox
  { table: "outbox", name: "outbox_scrub_due_idx" },
  { table: "outbox", name: "outbox_review_light_version_created_idx" },
  // whatsapp_messages
  { table: "whatsapp_messages", name: "whatsapp_messages_chat_auto_rule_idx" },
  { table: "whatsapp_messages", name: "whatsapp_messages_chat_auto_rule_key_idx" },
  { table: "whatsapp_messages", name: "whatsapp_messages_sent_by_agent_id_idx" },
  { table: "whatsapp_messages", name: "whatsapp_messages_sent_by_user_id_idx" },
  // wiki_pages, issue_activity, approvals
  { table: "wiki_pages", name: "wiki_pages_org_import_id_idx" },
  { table: "issue_activity", name: "issue_activity_work_update_idx" },
  { table: "approvals", name: "approvals_org_channel_slides_idx" },
  // agent_run_steps
  { table: "agent_run_steps", name: "agent_run_steps_run_work_recovered_idx" },
  { table: "agent_run_steps", name: "agent_run_steps_org_run_plan_idx" },
  // agents & skills
  { table: "agents", name: "agents_marketplace_listing_id_idx" },
  { table: "agents", name: "agents_marketplace_item_key_idx" },
  { table: "skills", name: "skills_marketplace_listing_id_idx" },
  { table: "skills", name: "skills_marketplace_item_key_idx" },
  // messages (partitioned)
  { table: "messages", name: "messages_org_read_outside_idx" },
  { table: "messages", name: "messages_org_channel_usage_wait_run_idx" },
  { table: "messages", name: "messages_org_channel_work_update_idx" },
  { table: "messages", name: "messages_org_channel_run_stopped_idx" },
  { table: "messages", name: "messages_org_channel_portal_card_thread_idx" },
  { table: "messages", name: "messages_channel_agent_greeting_idx" },
  { table: "messages", name: "messages_org_channel_device_wait_idx" },
  // routines, organization_invitations, notifications, audit_log, calendar_events, agent_runs, issues
  { table: "routines", name: "routines_org_target_channel_idx" },
  { table: "organization_invitations", name: "organization_invitations_org_lower_email_open_idx" },
  { table: "notifications", name: "notifications_company_request_id_idx" },
  { table: "notifications", name: "notifications_org_issue_id_idx" },
  { table: "notifications", name: "notifications_user_id_idx" },
  { table: "audit_log", name: "audit_log_apps_created_key_idx" },
  { table: "calendar_events", name: "calendar_events_org_issue_id_idx" },
  { table: "agent_runs", name: "agent_runs_waiting_brain_wait_key_idx" },
  { table: "issues", name: "issues_org_portal_client_idx" },
  // FK CASCADE/SET NULL + agent_consultations
  { table: "machine_access_requests", name: "machine_access_requests_run_id_idx" },
  { table: "machine_holds", name: "machine_holds_run_id_idx" },
  { table: "browser_handoffs", name: "browser_handoffs_run_id_idx" },
  { table: "voice_clips", name: "voice_clips_channel_id_idx" },
  { table: "thread_reads", name: "thread_reads_org_channel_idx" },
  { table: "thread_follows", name: "thread_follows_org_channel_idx" },
  { table: "message_reactions", name: "message_reactions_user_id_idx" },
  { table: "live_activities", name: "live_activities_user_id_idx" },
  { table: "agent_works", name: "agent_works_org_agent_idx" },
  { table: "proactive_initiatives", name: "proactive_initiatives_agent_id_idx" },
  { table: "wiki_page_reads", name: "wiki_page_reads_agent_id_idx" },
  { table: "agent_actions", name: "agent_actions_org_agent_idx" },
  { table: "agent_consultations", name: "agent_consultations_org_target_created_idx" },
] as const;

const MESSAGES_INDEXES = EXPECTED_INDEXES.filter((idx) => idx.table === "messages").map((idx) => idx.name);

type PlanNode = {
  "Node Type"?: string;
  "Index Name"?: string;
  Plans?: PlanNode[];
};

function collectUsedIndexes(node: PlanNode | undefined, out = new Set<string>()): Set<string> {
  if (!node) return out;
  if (typeof node["Index Name"] === "string") out.add(node["Index Name"]);
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) collectUsedIndexes(child, out);
  }
  return out;
}

async function explainIndexes(db: Database, query: ReturnType<typeof sql>): Promise<Set<string>> {
  const rows = rowsOf<{ "QUERY PLAN": unknown }>(await db.execute(sql`EXPLAIN (FORMAT JSON) ${query}`));
  const raw = rows[0]?.["QUERY PLAN"];
  const parsed = (typeof raw === "string" ? JSON.parse(raw) : raw) as [{ Plan: PlanNode }];
  return collectUsedIndexes(parsed[0]?.Plan);
}

let db: Database;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db, close } = await createTestDatabase());
});

afterEach(() => close());

describe("additive extra indexes", () => {
  test("all 47 indexes exist in pg_indexes, including inherited partitions on messages", async () => {
    expect(EXPECTED_INDEXES).toHaveLength(47);

    const names = EXPECTED_INDEXES.map((idx) => idx.name);
    const pgRows = rowsOf<{ tablename: string; indexname: string }>(
      await db.execute(sql`
        SELECT tablename, indexname
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND indexname IN (${sql.join(
            names.map((name) => sql`${name}`),
            sql`, `,
          )})
        ORDER BY tablename, indexname`),
    );

    const found = new Map(pgRows.map((row) => [row.indexname, row.tablename]));
    for (const expected of EXPECTED_INDEXES) {
      expect(found.get(expected.name)).toBe(expected.table);
    }
    expect(pgRows).toHaveLength(47);

    // Every partition of `messages` must inherit each of the 7 partitioned partial indexes.
    const partitions = rowsOf<{ partition_name: string }>(
      await db.execute(sql`
        SELECT c.relname AS partition_name
        FROM pg_inherits i
        JOIN pg_class c ON c.oid = i.inhrelid
        JOIN pg_class p ON p.oid = i.inhparent
        WHERE p.relname = 'messages'
        ORDER BY c.relname`),
    ).map((row) => row.partition_name);
    expect(partitions.length).toBeGreaterThanOrEqual(4);

    const inherited = rowsOf<{ parent_index: string; partition_table: string; child_index: string }>(
      await db.execute(sql`
        SELECT
          parent_idx.relname AS parent_index,
          part_tbl.relname AS partition_table,
          child_idx.relname AS child_index
        FROM pg_inherits inh
        JOIN pg_class parent_idx ON parent_idx.oid = inh.inhparent
        JOIN pg_class child_idx ON child_idx.oid = inh.inhrelid
        JOIN pg_index idx ON idx.indexrelid = child_idx.oid
        JOIN pg_class part_tbl ON part_tbl.oid = idx.indrelid
        WHERE parent_idx.relname IN (${sql.join(
          MESSAGES_INDEXES.map((name) => sql`${name}`),
          sql`, `,
        )})
        ORDER BY parent_idx.relname, part_tbl.relname`),
    );

    for (const parentIndex of MESSAGES_INDEXES) {
      const coveredPartitions = inherited
        .filter((row) => row.parent_index === parentIndex)
        .map((row) => row.partition_table)
        .sort();
      expect(coveredPartitions).toEqual([...partitions].sort());
    }
  });

  test("re-applying applyExtraSchema is idempotent across all additive indexes", async () => {
    await applyExtraSchema(db, "reapply-extra-indexes-idempotency-check");

    const countRows = rowsOf<{ count: number }>(
      await db.execute(sql`
        SELECT count(*)::int AS count
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND indexname IN (${sql.join(
            EXPECTED_INDEXES.map((idx) => sql`${idx.name}`),
            sql`, `,
          )})`),
    );
    expect(countRows[0]?.count).toBe(47);
  });

  test("EXPLAIN (FORMAT JSON) uses the new indexes on key production query patterns", async () => {
    const orgId = randomUUID();
    const otherOrgId = randomUUID();
    const userId = `u_${randomUUID().slice(0, 8)}`;
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    const channelId = randomUUID();
    const routineId = randomUUID();
    const rootMsgId = randomUUID();
    const runId = randomUUID();
    const waAccountId = randomUUID();
    const waChatId = randomUUID();

    await db.execute(sql`
      INSERT INTO organizations (id, name) VALUES (${orgId}::uuid, 'Primary'), (${otherOrgId}::uuid, 'Other')`);
    await db.execute(sql`
      INSERT INTO users (id, name, email) VALUES (${userId}, 'Tester', 'tester@example.com')`);
    await db.execute(sql`
      INSERT INTO agents (id, org_id, name, handle, model) VALUES
        (${agentId}::uuid, ${orgId}::uuid, 'Alpha', 'alpha', 'gpt-4'),
        (${otherAgentId}::uuid, ${orgId}::uuid, 'Beta', 'beta', 'gpt-4')`);
    await db.execute(sql`
      INSERT INTO channels (id, org_id, name) VALUES (${channelId}::uuid, ${orgId}::uuid, 'general')`);
    await db.execute(sql`
      INSERT INTO channel_members (org_id, channel_id, user_id) VALUES (${orgId}::uuid, ${channelId}::uuid, ${userId})`);
    await db.execute(sql`
      INSERT INTO routines (id, org_id, agent_id, name, prompt, target, trigger_type)
        VALUES (${routineId}::uuid, ${orgId}::uuid, ${agentId}::uuid, 'Ronda', 'check', '{}'::jsonb, 'schedule')`);
    await db.execute(sql`
      INSERT INTO messages (id, org_id, channel_id, author_type, body, created_at)
        VALUES (${rootMsgId}::uuid, ${orgId}::uuid, ${channelId}::uuid, 'person', 'root', now())`);
    await db.execute(sql`
      INSERT INTO agent_runs (id, org_id, agent_id, channel_id, thread_root_id, trigger_message_id, trigger, hop, status)
        VALUES (${runId}::uuid, ${orgId}::uuid, ${agentId}::uuid, ${channelId}::uuid, ${rootMsgId}::uuid, gen_random_uuid(), 'mention'::agent_run_trigger, 1, 'running'::agent_run_status)`);
    await db.execute(sql`
      INSERT INTO whatsapp_accounts (id, org_id, label, instance_id, token_ciphertext, wrapped_data_key, kek_id, hook_hash)
        VALUES (${waAccountId}::uuid, ${orgId}::uuid, 'WA', 'inst-1', 'ct', 'wk', 'k1', 'hh-1')`);
    await db.execute(sql`
      INSERT INTO whatsapp_chats (id, org_id, account_id, jid)
        VALUES (${waChatId}::uuid, ${orgId}::uuid, ${waAccountId}::uuid, '551199999999@s.whatsapp.net')`);

    // 1. routine_runs ronda.changes (`routine_runs_ronda_until_idx`)
    await db.execute(sql`
      INSERT INTO routine_runs (id, org_id, routine_id, status, trigger, at, event, created_at)
      SELECT
        gen_random_uuid(),
        ${orgId}::uuid,
        ${routineId}::uuid,
        'reported',
        'schedule',
        now() - (g || ' minutes')::interval,
        jsonb_build_object('type', 'ronda.changes', 'until', to_char((now() - (g || ' minutes')::interval) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')),
        now() - (g || ' minutes')::interval
      FROM generate_series(1, 600) g`);
    await db.execute(sql`ANALYZE routine_runs`);
    const rondaPlan = await explainIndexes(
      db,
      sql`
        SELECT event ->> 'until' AS until, at
        FROM routine_runs
        WHERE routine_id = ${routineId}::uuid
          AND id <> ${randomUUID()}::uuid
          AND event ->> 'type' = 'ronda.changes'
          AND coalesce(status, '') <> 'failed'
          AND coalesce(event ->> 'judgeDown', '') <> 'true'
        ORDER BY event ->> 'until' DESC
        LIMIT 1`,
    );
    expect(rondaPlan.has("routine_runs_ronda_until_idx")).toBe(true);

    // 2. outbox scrub (`outbox_scrub_due_idx`)
    await db.execute(sql`
      INSERT INTO outbox (id, org_id, kind, status, payload, last_error, created_at, completed_at)
      SELECT
        gen_random_uuid(),
        ${orgId}::uuid,
        'message.posted',
        'done'::outbox_status,
        CASE WHEN g = 1 THEN '{"msg":"due"}'::jsonb ELSE '{}'::jsonb END,
        NULL,
        CASE WHEN g = 1 THEN now() - interval '60 days' ELSE now() - (g || ' minutes')::interval END,
        CASE WHEN g = 1 THEN now() - interval '60 days' ELSE now() - (g || ' minutes')::interval END
      FROM generate_series(1, 600) g`);
    await db.execute(sql`ANALYZE outbox`);
    const outboxScrubPlan = await explainIndexes(
      db,
      sql`
        UPDATE outbox
        SET payload = '{}'::jsonb, last_error = NULL
        WHERE status IN ('done', 'failed')
          AND coalesce(completed_at, created_at) < ${new Date(Date.now() - 30 * 86_400_000).toISOString()}::timestamptz
          AND (payload <> '{}'::jsonb OR last_error IS NOT NULL)`,
    );
    expect(outboxScrubPlan.has("outbox_scrub_due_idx")).toBe(true);

    // 3. whatsapp_messages _autoRule IS NOT NULL and ? (`whatsapp_messages_chat_auto_rule_idx` & `whatsapp_messages_chat_auto_rule_key_idx`)
    await db.execute(sql`
      INSERT INTO whatsapp_messages (id, org_id, account_id, chat_id, wa_id, from_me, sender_jid, status, at, raw)
      SELECT
        gen_random_uuid(),
        ${orgId}::uuid,
        ${waAccountId}::uuid,
        ${waChatId}::uuid,
        'wa-' || g,
        false,
        '551199999999@s.whatsapp.net',
        'received',
        now() - (g || ' seconds')::interval,
        CASE WHEN g = 600 THEN '{"_autoRule":"away"}'::jsonb ELSE jsonb_build_object('seq', g) END
      FROM generate_series(1, 600) g`);
    await db.execute(sql`ANALYZE whatsapp_messages`);
    const waAutoRulePlan = await explainIndexes(
      db,
      sql`
        SELECT at
        FROM whatsapp_messages
        WHERE chat_id = ${waChatId}::uuid
          AND raw->>'_autoRule' = 'away'
        ORDER BY at DESC
        LIMIT 1`,
    );
    expect(waAutoRulePlan.has("whatsapp_messages_chat_auto_rule_idx")).toBe(true);

    const waAutoRuleKeyPlan = await explainIndexes(
      db,
      sql`
        SELECT count(*)::int
        FROM whatsapp_messages
        WHERE chat_id = ${waChatId}::uuid
          AND raw ? '_autoRule'
          AND at > ${new Date(Date.now() - 24 * 3600_000).toISOString()}::timestamptz`,
    );
    expect(waAutoRuleKeyPlan.has("whatsapp_messages_chat_auto_rule_key_idx")).toBe(true);

    // 4. wiki_pages importId (`wiki_pages_org_import_id_idx`)
    await db.execute(sql`
      INSERT INTO wiki_pages (id, org_id, slug, title, body, created_by_type, created_by_id, updated_by_type, updated_by_id, source)
      SELECT
        gen_random_uuid(),
        ${orgId}::uuid,
        'page-' || g,
        'Page ' || g,
        'Body ' || g,
        'person',
        ${userId},
        'person',
        ${userId},
        CASE WHEN g = 600 THEN '{"importId":"imp-target"}'::jsonb ELSE '{}'::jsonb END
      FROM generate_series(1, 600) g`);
    await db.execute(sql`ANALYZE wiki_pages`);
    const wikiImportPlan = await explainIndexes(
      db,
      sql`
        SELECT id
        FROM wiki_pages
        WHERE org_id = ${orgId}::uuid
          AND deleted_at IS NULL
          AND source->>'importId' = 'imp-target'`,
    );
    expect(wikiImportPlan.has("wiki_pages_org_import_id_idx")).toBe(true);

    // 5. approvals slides_edit (`approvals_org_channel_slides_idx`)
    await db.execute(sql`
      INSERT INTO approvals (id, org_id, agent_id, channel_id, thread_root_id, tool_use_id, tool, scope, params, action_hash, title, status, expires_at, created_at)
      SELECT
        gen_random_uuid(),
        ${orgId}::uuid,
        ${agentId}::uuid,
        ${channelId}::uuid,
        ${rootMsgId}::uuid,
        'tu-' || g,
        CASE WHEN g = 600 THEN 'google_slides_edit' ELSE 'send_email' END,
        'scope',
        CASE WHEN g = 600 THEN '{"presentation":"pres-1"}'::jsonb ELSE '{}'::jsonb END,
        md5(g::text),
        'Approval',
        'approved'::approval_status,
        now() + interval '1 day',
        now() - (g || ' seconds')::interval
      FROM generate_series(1, 600) g`);
    await db.execute(sql`ANALYZE approvals`);
    const approvalsSlidesPlan = await explainIndexes(
      db,
      sql`
        SELECT id
        FROM approvals
        WHERE org_id = ${orgId}::uuid
          AND channel_id = ${channelId}::uuid
          AND tool LIKE '%slides_edit'
          AND position('pres-1' in coalesce(params->>'presentation', '')) > 0
        ORDER BY created_at DESC
        LIMIT 1`,
    );
    expect(approvalsSlidesPlan.has("approvals_org_channel_slides_idx")).toBe(true);

    // 6. agent_run_steps workRecovered & plan (`agent_run_steps_run_work_recovered_idx` & `agent_run_steps_org_run_plan_idx`)
    await db.execute(sql`
      INSERT INTO agent_run_steps (id, org_id, run_id, seq, kind, data, created_at)
      SELECT
        gen_random_uuid(),
        ${orgId}::uuid,
        ${runId}::uuid,
        g,
        'context'::agent_run_step_kind,
        CASE
          WHEN g = 599 THEN '{"workRecovered":true}'::jsonb
          WHEN g = 600 THEN '{"plan":[{"text":"step 1"}]}'::jsonb
          ELSE jsonb_build_object('step', g, 'pad', repeat('x', 80))
        END,
        now() - (g || ' seconds')::interval
      FROM generate_series(1, 600) g`);
    await db.execute(sql`ANALYZE agent_run_steps`);
    const workRecoveredPlan = await explainIndexes(
      db,
      sql`
        SELECT run_id
        FROM agent_run_steps
        WHERE run_id = ${runId}::uuid
          AND kind = 'context'
          AND data ? 'workRecovered'`,
    );
    expect(workRecoveredPlan.has("agent_run_steps_run_work_recovered_idx")).toBe(true);

    const runPlanStepsPlan = await explainIndexes(
      db,
      sql`
        SELECT DISTINCT ON (run_id) run_id, data->'plan' AS plan
        FROM agent_run_steps
        WHERE org_id = ${orgId}::uuid
          AND run_id = ${runId}::uuid
          AND kind = 'context'
          AND data->'plan' IS NOT NULL
        ORDER BY run_id, seq DESC`,
    );
    expect(runPlanStepsPlan.has("agent_run_steps_org_run_plan_idx")).toBe(true);

    // 7. messages readOutside (`messages_org_read_outside_idx` child partition index)
    await db.execute(sql`
      INSERT INTO messages (id, org_id, channel_id, author_type, body, meta, created_at)
      SELECT
        gen_random_uuid(),
        ${orgId}::uuid,
        ${channelId}::uuid,
        'person'::author_type,
        'msg ' || g,
        CASE WHEN g = 600 THEN '{"readOutside":"true"}'::jsonb ELSE jsonb_build_object('seq', g) END,
        now() - (g || ' seconds')::interval
      FROM generate_series(1, 600) g`);
    await db.execute(sql`ANALYZE messages`);
    const readOutsideChildren = new Set(
      rowsOf<{ child_index: string }>(
        await db.execute(sql`
          SELECT child_idx.relname AS child_index
          FROM pg_inherits inh
          JOIN pg_class parent_idx ON parent_idx.oid = inh.inhparent
          JOIN pg_class child_idx ON child_idx.oid = inh.inhrelid
          WHERE parent_idx.relname = 'messages_org_read_outside_idx'`),
      ).map((row) => row.child_index),
    );
    const readOutsidePlan = await explainIndexes(
      db,
      sql`
        SELECT id
        FROM messages
        WHERE org_id = ${orgId}::uuid
          AND deleted_at IS NULL
          AND meta->>'readOutside' = 'true'
        LIMIT 1`,
    );
    expect([...readOutsidePlan].some((name) => readOutsideChildren.has(name))).toBe(true);

    // 8. organization_invitations lower(email) (`organization_invitations_org_lower_email_open_idx`)
    await db.execute(sql`
      INSERT INTO organization_invitations (org_id, email, role, token_hash, expires_at, accepted_at)
      SELECT
        ${orgId}::uuid,
        CASE WHEN g = 600 THEN 'Target.User@Example.COM' ELSE 'user' || g || '@example.com' END,
        'member'::member_role,
        md5('inv-' || g),
        now() + interval '7 days',
        CASE WHEN g = 600 THEN NULL ELSE now() - interval '1 day' END
      FROM generate_series(1, 600) g`);
    await db.execute(sql`ANALYZE organization_invitations`);
    const inviteEmailPlan = await explainIndexes(
      db,
      sql`
        SELECT id
        FROM organization_invitations
        WHERE org_id = ${orgId}::uuid
          AND lower(email) = 'target.user@example.com'
          AND accepted_at IS NULL`,
    );
    expect(inviteEmailPlan.has("organization_invitations_org_lower_email_open_idx")).toBe(true);

    // 9. agent_consultations target_agent_id (`agent_consultations_org_target_created_idx`)
    await db.execute(sql`
      INSERT INTO agent_consultations (id, org_id, asker_run_id, asker_agent_id, target_agent_id, channel_id, message_id, wait_id, question, chain, status, expires_at, created_at)
      SELECT
        gen_random_uuid(),
        ${orgId}::uuid,
        ${runId}::uuid,
        ${otherAgentId}::uuid,
        CASE WHEN g = 600 THEN ${agentId}::uuid ELSE ${otherAgentId}::uuid END,
        ${channelId}::uuid,
        gen_random_uuid(),
        'w-' || g,
        'Question ' || g,
        ARRAY[${otherAgentId}::uuid],
        'answered'::agent_consultation_status,
        now() + interval '1 day',
        CASE WHEN g = 600 THEN now() - interval '1 hour' ELSE now() - interval '10 days' - (g || ' seconds')::interval END
      FROM generate_series(1, 600) g`);
    await db.execute(sql`ANALYZE agent_consultations`);
    const consultationsPlan = await explainIndexes(
      db,
      sql`
        SELECT id, created_at
        FROM agent_consultations
        WHERE org_id = ${orgId}::uuid
          AND target_agent_id = ${agentId}::uuid
          AND asker_agent_id <> ${agentId}::uuid
          AND created_at > now() - make_interval(hours => 24)
        ORDER BY created_at DESC
        LIMIT 6`,
    );
    expect(consultationsPlan.has("agent_consultations_org_target_created_idx")).toBe(true);
  });
});
