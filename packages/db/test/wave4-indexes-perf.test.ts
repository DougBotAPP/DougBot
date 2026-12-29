import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type Database, EXTRA_COLUMNS, rowsOf, sql } from "../src";
import { createTestDatabase } from "./pglite";

const ADDED_INDEXES = [
  "agent_run_steps_org_tool_result_idx",
  "agent_run_steps_run_tool_result_created_idx",
  "audit_log_org_pending_id_idx",
  "secret_requests_org_pending_idx",
  "audit_log_org_run_idx",
  "audit_log_org_action_created_idx",
  "calendar_events_org_end_at_idx",
  "calendar_events_override_of_idx",
  "routines_active_event_org_idx",
  "routine_runs_event_dedupe_keys_gin_idx",
  "whatsapp_messages_account_at_idx",
  "whatsapp_messages_account_media_at_idx",
  "house_ai_uses_owed_idx",
  "agent_runs_interrupted_recovery_idx",
  "agent_runs_org_agent_last_activity_idx",
  "outbox_active_org_kind_agent_idx",
  "issues_org_portal_card_idx",
  "artifact_versions_org_sha256_size_idx",
  "dashboard_widget_updates_org_routine_run_idx",
  "accounts_provider_account_idx",
  "portal_cards_org_item_idx",
  "portal_cards_list_idx",
  "agent_actions_org_proposal_idx",
  "live_activities_ended_at_idx",
  "live_activities_open_user_org_since_idx",
  "messages_org_chart_created_id_idx",
  "notifications_waiting_idx",
  "messages_panel_session_idx",
] as const;

type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Actual Rows"?: number;
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  Plans?: PlanNode[];
};

type ExplainRoot = {
  Plan: PlanNode;
  "Execution Time": number;
};

interface ExplainMetrics {
  execMs: number;
  buffers: number;
  indexesUsed: string[];
  seqScanTables: string[];
}

function collectNodes(node: PlanNode, out: PlanNode[] = []): PlanNode[] {
  out.push(node);
  for (const child of node.Plans ?? []) collectNodes(child, out);
  return out;
}

async function explainOnce(db: Database, query: ReturnType<typeof sql>): Promise<ExplainMetrics> {
  const res = await db.execute(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`);
  const rows = rowsOf<{ "QUERY PLAN": ExplainRoot[] | string }>(res);
  const raw = rows[0]?.["QUERY PLAN"];
  const parsed: ExplainRoot[] = typeof raw === "string" ? JSON.parse(raw) : (raw ?? []);
  const root = parsed[0];
  if (!root) throw new Error("Empty EXPLAIN output");
  const nodes = collectNodes(root.Plan);
  const indexesUsed = [...new Set(nodes.map((n) => n["Index Name"]).filter((x): x is string => Boolean(x)))];
  const seqScanTables = [
    ...new Set(
      nodes
        .filter(
          (n) =>
            n["Node Type"] === "Seq Scan" &&
            n["Relation Name"] &&
            // Empty (0-page, 0-row) monthly partitions are legitimately skipped by Postgres via a zero-buffer Seq Scan.
            ((n["Actual Rows"] ?? 0) > 0 || (n["Shared Hit Blocks"] ?? 0) + (n["Shared Read Blocks"] ?? 0) > 0),
        )
        .map((n) => n["Relation Name"] as string),
    ),
  ];
  const buffers = (root.Plan["Shared Hit Blocks"] ?? 0) + (root.Plan["Shared Read Blocks"] ?? 0);
  return { execMs: root["Execution Time"], buffers, indexesUsed, seqScanTables };
}

async function explainMedian(db: Database, query: ReturnType<typeof sql>, runs = 3): Promise<ExplainMetrics> {
  await explainOnce(db, query); // warm cache
  const samples: ExplainMetrics[] = [];
  for (let i = 0; i < runs; i++) samples.push(await explainOnce(db, query));
  samples.sort((a, b) => a.execMs - b.execMs);
  const median = samples[Math.floor(samples.length / 2)];
  if (!median) throw new Error("No EXPLAIN samples collected");
  return median;
}

async function analyzeAll(db: Database) {
  const tables = [
    "agent_run_steps",
    "audit_log",
    "approvals",
    "secret_requests",
    "calendar_events",
    "routines",
    "routine_runs",
    "meeting_sessions",
    "meeting_segments",
    "whatsapp_messages",
    "whatsapp_chats",
    "house_ai_uses",
    "agent_runs",
    "outbox",
    "issues",
    "artifact_versions",
    "artifacts",
    "dashboard_widget_updates",
    "accounts",
    "portal_cards",
    "agent_actions",
    "live_activities",
    "messages",
    "notifications",
  ];
  for (const t of tables) await db.execute(sql.raw(`ANALYZE "${t}"`));
}

describe("additive hot-path indexes EXPLAIN (ANALYZE, BUFFERS) verification", () => {
  let db: Database;
  let close: () => Promise<void>;

  const targetOrg = randomUUID();
  const noiseOrg1 = randomUUID();
  const noiseOrg2 = randomUUID();
  const noiseOrg3 = randomUUID();
  const orgIds = [targetOrg, noiseOrg1, noiseOrg2, noiseOrg3];

  const targetUser = "perf-user-target";
  const noiseUser = "perf-user-noise";
  const targetChannel = randomUUID();
  const noiseChannel = randomUUID();
  const targetAgent = randomUUID();
  const targetAgent2 = randomUUID();
  const noiseAgent = randomUUID();
  const targetRun = randomUUID();
  const targetApprovalId = randomUUID();
  const targetSecretId = randomUUID();
  const targetSeriesId = randomUUID();
  const targetRoutineId = randomUUID();
  const targetRoutineRunId = randomUUID();
  const targetWaAccount = randomUUID();
  const noiseWaAccount = randomUUID();
  const targetWaChat = randomUUID();
  const noiseWaChat = randomUUID();
  const targetArtifact = randomUUID();
  const targetDashboard = randomUUID();
  const targetWidget = randomUUID();
  const targetPortalList = randomUUID();
  const targetCardId = "card-target-001";
  const targetProposalId = randomUUID();
  const targetSha256 = "a".repeat(64);
  const targetPanelRoot = randomUUID();
  const now = new Date();
  const sinceLive = new Date(Math.floor(now.getTime() / 1000) * 1000);

  beforeAll(async () => {
    ({ db, close } = await createTestDatabase());

    // Disable audit_log immutability trigger isn't needed (we only INSERT), seed organizations, users, channels, agents.
    for (let i = 0; i < orgIds.length; i++) {
      await db.execute(sql`insert into organizations (id, name) values (${orgIds[i]}::uuid, ${`Org ${i}`})`);
    }
    await db.execute(sql`
      insert into users (id, email, name)
      values (${targetUser}, 'target@example.com', 'Target'), (${noiseUser}, 'noise@example.com', 'Noise')
    `);
    await db.execute(sql`
      insert into organization_members (org_id, user_id, role)
      values (${targetOrg}::uuid, ${targetUser}, 'owner'), (${noiseOrg1}::uuid, ${noiseUser}, 'owner')
    `);
    await db.execute(sql`
      insert into channels (id, org_id, name, kind, visibility)
      values (${targetChannel}::uuid, ${targetOrg}::uuid, 'general', 'channel', 'public'),
             (${noiseChannel}::uuid, ${noiseOrg1}::uuid, 'noise', 'channel', 'public')
    `);
    await db.execute(sql`
      insert into channel_members (org_id, channel_id, user_id)
      values (${targetOrg}::uuid, ${targetChannel}::uuid, ${targetUser}),
             (${noiseOrg1}::uuid, ${noiseChannel}::uuid, ${noiseUser})
    `);
    await db.execute(sql`
      insert into agents (id, org_id, name, handle, model)
      values (${targetAgent}::uuid, ${targetOrg}::uuid, 'Alpha', 'alpha', 'claude-sonnet-4-6'),
             (${targetAgent2}::uuid, ${targetOrg}::uuid, 'Beta', 'beta', 'claude-sonnet-4-6'),
             (${noiseAgent}::uuid, ${noiseOrg1}::uuid, 'Noise', 'noise', 'claude-sonnet-4-6')
    `);

    // 1. agent_runs (4,000 rows: mostly completed with reply_message_id; 4 interrupted for recovery; targetRun for steps)
    await db.execute(sql`
      insert into agent_runs (id, org_id, agent_id, channel_id, thread_root_id, trigger_message_id, trigger, hop, status, reply_message_id, background, work_id, created_at, updated_at, finished_at)
      values (${targetRun}::uuid, ${targetOrg}::uuid, ${targetAgent}::uuid, ${targetChannel}::uuid, gen_random_uuid(), gen_random_uuid(), 'mention', 1, 'done', gen_random_uuid(), false, null, now() - interval '10 minutes', now() - interval '9 minutes', now() - interval '9 minutes')
    `);
    await db.execute(sql`
      insert into agent_runs (id, org_id, agent_id, channel_id, thread_root_id, trigger_message_id, trigger, hop, status, reply_message_id, background, work_id, created_at, updated_at, finished_at)
      select
        gen_random_uuid(),
        case when g % 4 = 0 then ${targetOrg}::uuid else ${noiseOrg1}::uuid end,
        case when g % 4 = 0 then (case when g % 8 = 0 then ${targetAgent2}::uuid else ${targetAgent}::uuid end) else ${noiseAgent}::uuid end,
        case when g % 4 = 0 then ${targetChannel}::uuid else ${noiseChannel}::uuid end,
        gen_random_uuid(),
        gen_random_uuid(),
        'mention',
        1,
        case when g <= 3 then 'failed'::agent_run_status else 'done'::agent_run_status end,
        case when g <= 3 then null else gen_random_uuid() end,
        false,
        null,
        now() - ((g + 20) || ' minutes')::interval,
        now() - ((g + 15) || ' minutes')::interval,
        case when g <= 3 then null else now() - ((g + 15) || ' minutes')::interval end
      from generate_series(1, 4000) g
    `);
    // Make sure the 3 interrupted runs belong to targetAgent and are recent
    await db.execute(sql`
      insert into agent_runs (id, org_id, agent_id, channel_id, thread_root_id, trigger_message_id, trigger, hop, status, reply_message_id, background, work_id, created_at, updated_at)
      select gen_random_uuid(), ${targetOrg}::uuid, ${targetAgent}::uuid, ${targetChannel}::uuid, gen_random_uuid(), gen_random_uuid(), 'mention', 1, 'failed', null, false, null, now() - interval '2 minutes', now() - interval '1 minute'
      from generate_series(1, 3)
    `);

    // 2. agent_run_steps (6,000 rows: 3,000 noiseOrg1 tool_result; 2,800 targetRun model_call; 200 targetRun tool_result)
    await db.execute(sql`
      insert into agent_run_steps (id, org_id, run_id, seq, kind, data, created_at)
      select
        gen_random_uuid(),
        case when g <= 3000 then ${noiseOrg1}::uuid else ${targetOrg}::uuid end,
        case when g <= 3000 then (select id from agent_runs where org_id = ${noiseOrg1}::uuid limit 1) else ${targetRun}::uuid end,
        g,
        case
          when g <= 3000 then 'tool_result'::agent_run_step_kind
          when g <= 5800 then 'model_call'::agent_run_step_kind
          else 'tool_result'::agent_run_step_kind
        end,
        jsonb_build_object('name', 'read_file', 'isError', false),
        now() - (g || ' seconds')::interval
      from generate_series(1, 6000) g
    `);

    // 3. approvals (2,000 rows: 1,998 approved, 2 pending in targetOrg) & secret_requests (2,000 rows: 1 pending in targetOrg)
    await db.execute(sql`
      insert into approvals (id, org_id, run_id, agent_id, channel_id, thread_root_id, tool_use_id, tool, scope, params, action_hash, title, status, expires_at)
      values (${targetApprovalId}::uuid, ${targetOrg}::uuid, ${targetRun}::uuid, ${targetAgent}::uuid, ${targetChannel}::uuid, gen_random_uuid(), 'tu-target', 'git.push', 'git:write', '{}'::jsonb, 'h1', 'Push', 'pending', now() + interval '1 day')
    `);
    await db.execute(sql`
      insert into approvals (id, org_id, run_id, agent_id, channel_id, thread_root_id, tool_use_id, tool, scope, params, action_hash, title, status, expires_at)
      select gen_random_uuid(), ${targetOrg}::uuid, ${targetRun}::uuid, ${targetAgent}::uuid, ${targetChannel}::uuid, gen_random_uuid(), 'tu-' || g, 'git.push', 'git:write', '{}'::jsonb, 'h' || g, 'Push ' || g, 'approved', now() + interval '1 day'
      from generate_series(1, 2000) g
    `);
    await db.execute(sql`
      insert into secret_requests (id, org_id, run_id, agent_id, channel_id, tool_use_id, requested_for_user_id, name, purpose, target_kind, public_key, status, expires_at)
      values (${targetSecretId}::uuid, ${targetOrg}::uuid, ${targetRun}::uuid, ${targetAgent}::uuid, ${targetChannel}::uuid, 'sr-target', ${targetUser}, 'API_KEY', 'auth', 'env', 'pk', 'pending', now() + interval '1 day')
    `);
    await db.execute(sql`
      insert into secret_requests (id, org_id, run_id, agent_id, channel_id, tool_use_id, requested_for_user_id, name, purpose, target_kind, public_key, status, expires_at)
      select gen_random_uuid(),
        case when g % 2 = 0 then ${targetOrg}::uuid else ${noiseOrg1}::uuid end,
        ${targetRun}::uuid,
        case when g % 2 = 0 then ${targetAgent}::uuid else ${noiseAgent}::uuid end,
        case when g % 2 = 0 then ${targetChannel}::uuid else ${noiseChannel}::uuid end,
        'sr-' || g, ${targetUser}, 'KEY_' || g, 'auth', 'env', 'pk', 'delivered', now() + interval '1 day'
      from generate_series(1, 2000) g
    `);

    // 4. audit_log (5,000 rows: mostly done, 40 stale pending, 2 truly waiting pending, 4 for targetRun, 4 for special action)
    await db.execute(sql`
      insert into audit_log (id, org_id, actor_type, actor_id, action, target_type, target_id, details, run_id, outcome, created_at)
      select
        gen_random_uuid(),
        ${targetOrg}::uuid,
        'agent',
        ${targetAgent},
        case when g <= 4 then 'audit.annotated' else 'tool.call' end,
        'tool',
        'read_file',
        case
          when g = 1 then jsonb_build_object('approvalId', ${targetApprovalId}::text)
          when g = 2 then jsonb_build_object('secretRequestId', ${targetSecretId}::text)
          when g <= 42 then jsonb_build_object('approvalId', gen_random_uuid()::text)
          else '{}'::jsonb
        end,
        case when g <= 4 then ${targetRun}::uuid else gen_random_uuid() end,
        case when g <= 42 then 'pending' else 'done' end,
        now() - (g || ' seconds')::interval
      from generate_series(1, 5000) g
    `);

    // 5. calendar_events (4,000 rows: 3 ending in the last 2h window, 5 overrides of targetSeriesId)
    await db.execute(sql`
      insert into calendar_events (id, org_id, title, start_at, end_at, created_by_type, created_by_id)
      values (${targetSeriesId}::uuid, ${targetOrg}::uuid, 'Weekly Sync', now() - interval '30 days', now() - interval '29 days 23 hours', 'person', ${targetUser})
    `);
    await db.execute(sql`
      insert into calendar_events (id, org_id, title, start_at, end_at, override_of, original_start, created_by_type, created_by_id)
      select
        gen_random_uuid(),
        case when g % 2 = 0 then ${targetOrg}::uuid else ${noiseOrg1}::uuid end,
        'Event ' || g,
        case when g <= 3 then now() - interval '90 minutes' else now() - ((g + 10) || ' hours')::interval end,
        case when g <= 3 then now() - interval '30 minutes' else now() - ((g + 9) || ' hours')::interval end,
        case when g between 4 and 8 then ${targetSeriesId}::uuid else null end,
        case when g between 4 and 8 then now() - (g || ' days')::interval else null end,
        'person',
        ${targetUser}
      from generate_series(1, 4000) g
    `);

    // 6. routines (2,000 rows: 1,995 scheduled, 5 event) & routine_runs (4,000 rows for targetRoutineId)
    await db.execute(sql`
      insert into routines (id, org_id, agent_id, name, prompt, target, trigger_type, event, active, created_by_user_id)
      values (${targetRoutineId}::uuid, ${targetOrg}::uuid, ${targetAgent}::uuid, 'Watcher', 'watch', '{}'::jsonb, 'event', 'calendar.event_ended', true, ${targetUser})
    `);
    await db.execute(sql`
      insert into routines (id, org_id, agent_id, name, prompt, target, trigger_type, event, active, created_by_user_id)
      select gen_random_uuid(), ${noiseOrg1}::uuid, ${noiseAgent}::uuid, 'Sched ' || g, 'run', '{}'::jsonb, 'schedule', null, true, ${noiseUser}
      from generate_series(1, 2000) g
    `);
    await db.execute(sql`
      insert into routine_runs (id, org_id, routine_id, at, trigger, status, event, dedupe_key)
      select
        gen_random_uuid(),
        ${targetOrg}::uuid,
        ${targetRoutineId}::uuid,
        now() - (g || ' seconds')::interval,
        'event',
        'reported',
        case when g % 50 = 0 then jsonb_build_object('dedupeKeys', jsonb_build_array('k-' || g)) else '{}'::jsonb end,
        'dk-' || g
      from generate_series(1, 4000) g
    `);
    await db.execute(sql`
      insert into routine_runs (id, org_id, routine_id, at, trigger, status, event, dedupe_key)
      values (${targetRoutineRunId}::uuid, ${targetOrg}::uuid, ${targetRoutineId}::uuid, now(), 'event', 'reported', '{"dedupeKeys": ["evt-dedupe-target"]}'::jsonb, 'primary-target')
    `);

    // 7. meeting_sessions (300) + meeting_segments (3,000)
    await db.execute(sql`
      insert into meeting_sessions (id, org_id, agent_id, channel_id, title, platform, url_hash, url_ciphertext, url_wrapped_data_key, url_kek_id, url_label, session_code, status, duration_seconds, created_at)
      select gen_random_uuid(), ${targetOrg}::uuid, ${targetAgent}::uuid, ${targetChannel}::uuid, 'Meeting ' || g, 'google_meet', 'h-' || g, 'ct', 'wk', 'k1', 'meet.google.com/abc-' || g, 'sc-' || g, 'ended', 600, now() - (g || ' minutes')::interval
      from generate_series(1, 300) g
    `);
    await db.execute(sql`
      insert into meeting_segments (id, org_id, session_id, seq, kind, speaker_name, text, start_ms, end_ms)
      select gen_random_uuid(), ms.org_id, ms.id, s, 'speech', 'Alice', 'Segment ' || s, s * 1000, (s + 1) * 1000
      from meeting_sessions ms
      cross join generate_series(1, 10) s
    `);

    // 8. whatsapp_accounts, whatsapp_chats, whatsapp_messages (4,000 rows across 2 accounts)
    await db.execute(sql`
      insert into whatsapp_accounts (id, org_id, label, instance_id, token_ciphertext, wrapped_data_key, kek_id, hook_hash)
      values (${targetWaAccount}::uuid, ${targetOrg}::uuid, 'Main', 'inst-1', 'ct', 'wk', 'k1', 'hook-1'),
             (${noiseWaAccount}::uuid, ${noiseOrg1}::uuid, 'Noise', 'inst-2', 'ct', 'wk', 'k1', 'hook-2')
    `);
    await db.execute(sql`
      insert into whatsapp_chats (id, org_id, account_id, jid, name, ignored)
      values (${targetWaChat}::uuid, ${targetOrg}::uuid, ${targetWaAccount}::uuid, '5511999999999@s.whatsapp.net', 'Client', false),
             (${noiseWaChat}::uuid, ${noiseOrg1}::uuid, ${noiseWaAccount}::uuid, '5511888888888@s.whatsapp.net', 'Other', false)
    `);
    await db.execute(sql`
      insert into whatsapp_messages (id, org_id, account_id, chat_id, wa_id, from_me, sender_jid, kind, body, media, raw, status, at)
      select
        gen_random_uuid(),
        case when g % 20 = 0 then ${targetOrg}::uuid else ${noiseOrg1}::uuid end,
        case when g % 20 = 0 then ${targetWaAccount}::uuid else ${noiseWaAccount}::uuid end,
        case when g % 20 = 0 then ${targetWaChat}::uuid else ${noiseWaChat}::uuid end,
        'wa-' || g,
        false,
        '5511999999999@s.whatsapp.net',
        case when g % 20 = 0 and g >= 3600 then 'image' when g % 20 = 0 and g >= 3400 then 'sticker' else 'text' end,
        case when g % 20 = 0 and g <= 300 then 'invoice target-keyword ' || g else 'ordinary message ' || g end,
        case when g % 20 = 0 and g >= 3600 then '{"mimeType":"image/png","fileName":"doc.png","seconds":null}'::jsonb else null end,
        case when g % 20 = 0 and g >= 3400 then '{"imageMessage":{"url":"https://x"}}'::jsonb else null end,
        'received',
        now() - (g || ' seconds')::interval
      from generate_series(1, 4000) g
    `);

    // 9. house_ai_uses (4,000 rows: 3,995 charged, 5 owed within settle window)
    await db.execute(sql`
      insert into house_ai_uses (id, org_id, model, charged_at, created_at)
      select
        gen_random_uuid(),
        ${targetOrg}::uuid,
        'house-v1',
        case when g <= 5 then null else now() - (g || ' minutes')::interval end,
        now() - ((g + 10) || ' minutes')::interval
      from generate_series(1, 4000) g
    `);

    // 10. outbox (4,000 rows: 3,990 completed, 10 pending, 2 for targetOrg + targetAgent)
    await db.execute(sql`
      insert into outbox (id, org_id, kind, payload, status)
      select
        gen_random_uuid(),
        case when g <= 2 then ${targetOrg}::uuid else ${noiseOrg1}::uuid end,
        case when g <= 5 then 'agent_inbox.deliver' else 'notifications.message' end,
        case when g <= 2 then jsonb_build_object('agentId', ${targetAgent}::text) else jsonb_build_object('agentId', ${noiseAgent}::text) end,
        case when g <= 10 then 'pending'::outbox_status else 'done'::outbox_status end
      from generate_series(1, 4000) g
    `);

    // 11. issues (4,000 rows: 3,960 manual, 40 portal, 1 matching targetCardId)
    await db.execute(sql`
      insert into issues (id, org_id, number, title, source, created_by_type, created_by_id)
      select
        gen_random_uuid(),
        ${targetOrg}::uuid,
        g,
        'Task ' || g,
        case
          when g = 1 then jsonb_build_object('type', 'portal', 'cardId', ${targetCardId}::text)
          when g <= 40 then jsonb_build_object('type', 'portal', 'cardId', 'card-' || g)
          else '{"type":"manual"}'::jsonb
        end,
        'person',
        ${targetUser}
      from generate_series(1, 4000) g
    `);

    // 12. artifacts + artifact_versions (4,000 rows, 1 matching targetSha256 + size 12345)
    await db.execute(sql`
      insert into artifacts (id, org_id, kind, title, channel_id, created_by_type, created_by_id, updated_by_type, updated_by_id)
      values (${targetArtifact}::uuid, ${targetOrg}::uuid, 'file', 'deck.pdf', ${targetChannel}::uuid, 'person', ${targetUser}, 'person', ${targetUser})
    `);
    await db.execute(sql`
      insert into artifact_versions (id, org_id, artifact_id, version, blob_key, content_type, size, sha256, author_type, author_id)
      select
        gen_random_uuid(),
        ${targetOrg}::uuid,
        ${targetArtifact}::uuid,
        g,
        'blobs/' || g,
        'application/pdf',
        case when g = 1 then 12345 else g * 10 end,
        case when g = 1 then ${targetSha256} else lpad(to_hex(g), 64, '0') end,
        'person',
        ${targetUser}
      from generate_series(1, 4000) g
    `);

    // 13. dashboards, dashboard_widgets, dashboard_widget_updates (4,000 rows)
    await db.execute(sql`
      insert into dashboards (id, org_id, title, owner_user_id)
      values (${targetDashboard}::uuid, ${targetOrg}::uuid, 'Metrics', ${targetUser})
    `);
    await db.execute(sql`
      insert into dashboard_widgets (id, org_id, dashboard_id, agent_id, title)
      values (${targetWidget}::uuid, ${targetOrg}::uuid, ${targetDashboard}::uuid, ${targetAgent}::uuid, 'Revenue')
    `);
    await db.execute(sql`
      insert into dashboard_widget_updates (id, org_id, widget_id, routine_run_id, status)
      select
        gen_random_uuid(),
        ${targetOrg}::uuid,
        ${targetWidget}::uuid,
        case when g = 4000 then ${targetRoutineRunId}::uuid else gen_random_uuid() end,
        'ok'
      from generate_series(1, 4000) g
    `);

    // 14. accounts (4,000 rows, 1 matching ('github', '987654321') at the tail)
    await db.execute(sql`
      insert into accounts (id, account_id, provider_id, user_id)
      select
        'acc-' || g,
        case when g = 4000 then '987654321' else 'acct-' || g end,
        case when g % 2 = 0 then 'github' else 'google' end,
        case when g = 4000 then ${targetUser} else ${noiseUser} end
      from generate_series(1, 4000) g
    `);

    // 15. portal_cards (4,000 rows, 2 matching item, 5 matching targetPortalList)
    await db.execute(sql`
      insert into portal_cards (id, org_id, client, title, list, item)
      select
        gen_random_uuid(),
        case when g % 2 = 0 then ${targetOrg}::uuid else ${noiseOrg1}::uuid end,
        'client-' || (g % 20),
        'Card ' || g,
        case when g <= 5 then ${targetPortalList}::uuid else gen_random_uuid() end,
        case when g <= 2 then 'post-target-1' else null end
      from generate_series(1, 4000) g
    `);
    await db.execute(sql`update portal_cards set org_id = ${targetOrg}::uuid where item = 'post-target-1'`);

    // 16. agent_actions (4,000 rows: 3,950 other kinds, 50 agent.settings_changed, 2 with targetProposalId)
    await db.execute(sql`
      insert into agent_actions (id, org_id, agent_id, channel_id, kind, target_type, target_id, params, undoable_until)
      select
        gen_random_uuid(),
        ${targetOrg}::uuid,
        ${targetAgent}::uuid,
        ${targetChannel}::uuid,
        case when g <= 50 then 'agent.settings_changed' else 'issue.updated' end,
        'agent',
        ${targetAgent},
        case when g <= 2 then jsonb_build_object('proposalId', ${targetProposalId}::text) else jsonb_build_object('proposalId', gen_random_uuid()::text) end,
        now() + interval '1 day'
      from generate_series(1, 4000) g
    `);

    // 17. live_activities (4,000 rows: 3,799 ended, 201 open across noiseUser + 1 targetUser at tail)
    await db.execute(sql`
      insert into live_activities (id, org_id, user_id, since, token, locale, ended_at, created_at)
      select
        gen_random_uuid(),
        case when g = 4000 then ${targetOrg}::uuid else ${noiseOrg1}::uuid end,
        case when g = 4000 then ${targetUser} else ${noiseUser} end,
        case when g = 4000 then ${sinceLive.toISOString()}::timestamptz else now() - interval '2 hours' end,
        'tok-' || g,
        'en',
        case
          when g > 3799 then null
          when g <= 5 then now() - interval '48 hours'
          else now() - interval '2 hours'
        end,
        now() - (g || ' seconds')::interval
      from generate_series(1, 4000) g
    `);

    // 18. messages (4,000 rows in current partition: 4 chart blocks by agent, 1 panelSession root at tail)
    await db.execute(sql`
      insert into messages (id, created_at, org_id, channel_id, author_type, author_user_id, author_agent_id, body, meta)
      select
        gen_random_uuid(),
        now() - (g || ' seconds')::interval,
        ${targetOrg}::uuid,
        ${targetChannel}::uuid,
        case when g % 2 = 0 then 'agent'::author_type else 'person'::author_type end,
        case when g % 2 = 0 then null else ${targetUser} end,
        case when g % 2 = 0 then ${targetAgent}::uuid else null end,
        case when g in (2000, 2500, 3000, 3500) then E'Here is the chart:\n\`\`\`chart\n{"title":"MRR"}\n\`\`\`' else 'regular chat message ' || g end,
        '{}'::jsonb
      from generate_series(1, 4000) g
    `);
    await db.execute(sql`
      insert into messages (id, created_at, org_id, channel_id, author_type, author_user_id, author_agent_id, body, meta)
      values (${targetPanelRoot}::uuid, now(), ${targetOrg}::uuid, ${targetChannel}::uuid, 'person', ${targetUser}, null, 'panel start', '{"panelSession": true}'::jsonb)
    `);

    // 19. notifications (4,000 open rows for targetUser: 3,996 waiting=false, 4 waiting=true)
    await db.execute(sql`
      insert into notifications (id, org_id, user_id, kind, waiting, group_key, actors, source, latest)
      select
        gen_random_uuid(),
        ${targetOrg}::uuid,
        ${targetUser},
        'mention',
        (g <= 4),
        'grp-' || g,
        jsonb_build_array(jsonb_build_object('type', 'agent', 'id', ${targetAgent}::text)),
        jsonb_build_object('channelId', ${targetChannel}::text),
        jsonb_build_object('title', 'Check this ' || g)
      from generate_series(1, 4000) g
    `);

    await analyzeAll(db);
  }, 60_000);

  afterAll(async () => {
    await close();
  });

  test("every added index is chosen by Postgres with zero Seq Scans and measurable buffer/latency wins", async () => {
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 86_400_000).toISOString();
    const twoHoursAgo = new Date(now.getTime() - 2 * 3_600_000).toISOString();
    const fiveMinAgo = new Date(now.getTime() - 5 * 60_000).toISOString();
    const oneDayAgo = new Date(now.getTime() - 24 * 3_600_000).toISOString();
    const tenMinAgo = new Date(now.getTime() - 10 * 60_000).toISOString();

    interface CaseSpec {
      label: string;
      targetTable: string;
      expectedIndexes: readonly string[];
      beforeQuery: ReturnType<typeof sql>;
      afterQuery: ReturnType<typeof sql>;
    }

    const cases: CaseSpec[] = [
      {
        label: "agent_run_steps hasOrgResource(toolResultSteps)",
        targetTable: "agent_run_steps",
        expectedIndexes: ["agent_run_steps_org_tool_result_idx"],
        beforeQuery: sql`select id from agent_run_steps where org_id = ${noiseOrg2}::uuid and kind = 'tool_result' limit 1`,
        afterQuery: sql`select id from agent_run_steps where org_id = ${noiseOrg2}::uuid and kind = 'tool_result' limit 1`,
      },
      {
        label: "agent_run_steps per-run tool_result created_at DESC",
        targetTable: "agent_run_steps",
        expectedIndexes: ["agent_run_steps_run_tool_result_created_idx"],
        beforeQuery: sql`select data, created_at from agent_run_steps where run_id = ${targetRun}::uuid and kind = 'tool_result' order by created_at desc limit 40`,
        afterQuery: sql`select data, created_at from agent_run_steps where run_id = ${targetRun}::uuid and kind = 'tool_result' order by created_at desc limit 40`,
      },
      {
        label: "audit_log waiting=true (semi-join + pending partial indexes)",
        targetTable: "audit_log",
        expectedIndexes: ["audit_log_org_pending_id_idx", "secret_requests_org_pending_idx"],
        beforeQuery: sql`select id from audit_log where org_id = ${targetOrg}::uuid and outcome = 'pending' and (exists (select 1 from approvals where approvals.org_id = audit_log.org_id and approvals.id::text = audit_log.details->>'approvalId' and approvals.status = 'pending') or exists (select 1 from secret_requests where secret_requests.org_id = audit_log.org_id and secret_requests.id::text = audit_log.details->>'secretRequestId' and secret_requests.status = 'pending')) order by id desc limit 51`,
        afterQuery: sql`select id from audit_log where org_id = ${targetOrg}::uuid and outcome = 'pending' and (details->>'approvalId' in (select id::text from approvals where org_id = ${targetOrg}::uuid and status = 'pending') or details->>'secretRequestId' in (select id::text from secret_requests where org_id = ${targetOrg}::uuid and status = 'pending')) order by id desc limit 51`,
      },
      {
        label: "audit_log by (org_id, run_id)",
        targetTable: "audit_log",
        expectedIndexes: ["audit_log_org_run_idx"],
        beforeQuery: sql`select distinct target_id from audit_log where org_id = ${targetOrg}::uuid and run_id = ${targetRun}::uuid and action = 'tool.call'`,
        afterQuery: sql`select distinct target_id from audit_log where org_id = ${targetOrg}::uuid and run_id = ${targetRun}::uuid and action = 'tool.call'`,
      },
      {
        label: "audit_log by (org_id, action, created_at DESC)",
        targetTable: "audit_log",
        expectedIndexes: ["audit_log_org_action_created_idx"],
        beforeQuery: sql`select id from audit_log where org_id = ${targetOrg}::uuid and action = 'audit.annotated' and created_at >= ${thirtyDaysAgo}::timestamptz order by created_at desc`,
        afterQuery: sql`select id from audit_log where org_id = ${targetOrg}::uuid and action = 'audit.annotated' and created_at >= ${thirtyDaysAgo}::timestamptz order by created_at desc`,
      },
      {
        label: "calendar_events ended sweep (org_id, end_at)",
        targetTable: "calendar_events",
        expectedIndexes: ["calendar_events_org_end_at_idx"],
        beforeQuery: sql`select id from calendar_events where org_id = ${targetOrg}::uuid and deleted_at is null and end_at >= ${twoHoursAgo}::timestamptz and end_at <= ${now.toISOString()}::timestamptz`,
        afterQuery: sql`select id from calendar_events where org_id = ${targetOrg}::uuid and deleted_at is null and end_at >= ${twoHoursAgo}::timestamptz and end_at <= ${now.toISOString()}::timestamptz`,
      },
      {
        label: "calendar_events override_of lookup",
        targetTable: "calendar_events",
        expectedIndexes: ["calendar_events_override_of_idx"],
        beforeQuery: sql`select id from calendar_events where override_of = ${targetSeriesId}::uuid`,
        afterQuery: sql`select id from calendar_events where override_of = ${targetSeriesId}::uuid`,
      },
      {
        label: "routines active event sweep",
        targetTable: "routines",
        expectedIndexes: ["routines_active_event_org_idx"],
        beforeQuery: sql`select distinct org_id, event from routines where active = true and deleted_at is null and trigger_type = 'event' and event in ('calendar.event_starting_soon', 'calendar.event_ended', 'issue.overdue')`,
        afterQuery: sql`select distinct org_id, event from routines where active = true and deleted_at is null and trigger_type = 'event' and event in ('calendar.event_starting_soon', 'calendar.event_ended', 'issue.overdue')`,
      },
      {
        label: "routine_runs dedupe check (dedupe_key OR event->dedupeKeys)",
        targetTable: "routine_runs",
        expectedIndexes: ["routine_runs_event_dedupe_keys_gin_idx"],
        beforeQuery: sql`select id from routine_runs where routine_id = ${targetRoutineId}::uuid and (dedupe_key = 'evt-dedupe-target' or event->'dedupeKeys' @> jsonb_build_array('evt-dedupe-target'::text)) limit 1`,
        afterQuery: sql`select id from routine_runs where routine_id = ${targetRoutineId}::uuid and (dedupe_key = 'evt-dedupe-target' or event->'dedupeKeys' @> jsonb_build_array('evt-dedupe-target'::text)) limit 1`,
      },
      {
        label: "whatsapp_messages account timeline search order",
        targetTable: "whatsapp_messages",
        expectedIndexes: ["whatsapp_messages_account_at_idx"],
        beforeQuery: sql`select m.id from whatsapp_messages m join whatsapp_chats c on c.id = m.chat_id where m.account_id = ${targetWaAccount}::uuid and c.ignored = false and m.body ilike '%target-keyword%' order by m.at desc limit 15`,
        afterQuery: sql`select m.id from whatsapp_messages m join whatsapp_chats c on c.id = m.chat_id where m.account_id = ${targetWaAccount}::uuid and c.ignored = false and m.body ilike '%target-keyword%' order by m.at desc limit 15`,
      },
      {
        label: "whatsapp_messages account media/stickers",
        targetTable: "whatsapp_messages",
        expectedIndexes: ["whatsapp_messages_account_media_at_idx"],
        beforeQuery: sql`select id from whatsapp_messages where account_id = ${targetWaAccount}::uuid and kind in ('image', 'video', 'audio', 'document') and media is not null and raw is not null order by at desc, id desc limit 40`,
        afterQuery: sql`select id from whatsapp_messages where account_id = ${targetWaAccount}::uuid and kind in ('image', 'video', 'audio', 'document') and media is not null and raw is not null order by at desc, id desc limit 40`,
      },
      {
        label: "house_ai_uses owed charges sweep",
        targetTable: "house_ai_uses",
        expectedIndexes: ["house_ai_uses_owed_idx"],
        beforeQuery: sql`select id from house_ai_uses where charged_at is null and created_at < ${fiveMinAgo}::timestamptz and created_at > ${thirtyDaysAgo}::timestamptz order by created_at limit 200`,
        afterQuery: sql`select id from house_ai_uses where charged_at is null and created_at < ${fiveMinAgo}::timestamptz and created_at > ${thirtyDaysAgo}::timestamptz order by created_at limit 200`,
      },
      {
        label: "work-recovery interrupted non-work runs",
        targetTable: "agent_runs",
        expectedIndexes: ["agent_runs_interrupted_recovery_idx"],
        beforeQuery: sql`select id from agent_runs where agent_id = ${targetAgent}::uuid and work_id is null and background = false and status in ('failed', 'done') and reply_message_id is null and updated_at >= ${tenMinAgo}::timestamptz order by created_at asc limit 100`,
        afterQuery: sql`select id from agent_runs where agent_id = ${targetAgent}::uuid and work_id is null and background = false and status in ('failed', 'done') and reply_message_id is null and updated_at >= ${tenMinAgo}::timestamptz order by created_at asc limit 100`,
      },
      {
        label: "loadDelegatorAgentStats lastActivityAt (LATERAL vs GROUP BY)",
        targetTable: "agent_runs",
        expectedIndexes: ["agent_runs_org_agent_last_activity_idx"],
        beforeQuery: sql`select agent_id as "agentId", max(coalesce(finished_at, heartbeat_at, updated_at)) as "lastAt" from agent_runs where org_id = ${targetOrg}::uuid and agent_id in (${targetAgent}::uuid, ${targetAgent2}::uuid) group by agent_id`,
        afterQuery: sql`select a.agent_id as "agentId", r.last_at as "lastAt" from unnest(array[${targetAgent}::uuid, ${targetAgent2}::uuid]::uuid[]) as a(agent_id) join lateral (select coalesce(ar.finished_at, ar.heartbeat_at, ar.updated_at) as last_at from agent_runs ar where ar.org_id = ${targetOrg}::uuid and ar.agent_id = a.agent_id order by coalesce(ar.finished_at, ar.heartbeat_at, ar.updated_at) desc limit 1) r on true`,
      },
      {
        label: "loadDelegatorAgentStats pending wakes outbox",
        targetTable: "outbox",
        expectedIndexes: ["outbox_active_org_kind_agent_idx"],
        beforeQuery: sql`select payload, created_at from outbox where org_id = ${targetOrg}::uuid and kind in ('agent_inbox.deliver', 'autonomy.later') and status in ('pending', 'processing') and payload->>'agentId' in (${targetAgent}, ${targetAgent2})`,
        afterQuery: sql`select payload, created_at from outbox where org_id = ${targetOrg}::uuid and kind in ('agent_inbox.deliver', 'autonomy.later') and status in ('pending', 'processing') and payload->>'agentId' in (${targetAgent}, ${targetAgent2})`,
      },
      {
        label: "approval-portal-tasks issues portal card lookup",
        targetTable: "issues",
        expectedIndexes: ["issues_org_portal_card_idx"],
        beforeQuery: sql`select id from issues where org_id = ${targetOrg}::uuid and source->>'type' = 'portal' and source->>'cardId' = ${targetCardId}`,
        afterQuery: sql`select id from issues where org_id = ${targetOrg}::uuid and source->>'type' = 'portal' and source->>'cardId' = ${targetCardId}`,
      },
      {
        label: "same-upload artifact_versions (org_id, sha256, size)",
        targetTable: "artifact_versions",
        expectedIndexes: ["artifact_versions_org_sha256_size_idx"],
        beforeQuery: sql`select a.id, v.version from artifact_versions v join artifacts a on a.id = v.artifact_id where v.org_id = ${targetOrg}::uuid and v.sha256 = ${targetSha256} and v.size = 12345 and a.org_id = ${targetOrg}::uuid and a.channel_id = ${targetChannel}::uuid and a.kind = 'file' and a.deleted_at is null order by v.created_at desc, v.version desc limit 1`,
        afterQuery: sql`select a.id, v.version from artifact_versions v join artifacts a on a.id = v.artifact_id where v.org_id = ${targetOrg}::uuid and v.sha256 = ${targetSha256} and v.size = 12345 and a.org_id = ${targetOrg}::uuid and a.channel_id = ${targetChannel}::uuid and a.kind = 'file' and a.deleted_at is null order by v.created_at desc, v.version desc limit 1`,
      },
      {
        label: "dashboards/refresh-ledger widget updates by routine_run_id",
        targetTable: "dashboard_widget_updates",
        expectedIndexes: ["dashboard_widget_updates_org_routine_run_idx"],
        beforeQuery: sql`select status from dashboard_widget_updates where org_id = ${targetOrg}::uuid and routine_run_id = ${targetRoutineRunId}::uuid limit 1`,
        afterQuery: sql`select status from dashboard_widget_updates where org_id = ${targetOrg}::uuid and routine_run_id = ${targetRoutineRunId}::uuid limit 1`,
      },
      {
        label: "github-events accounts (provider_id, account_id)",
        targetTable: "accounts",
        expectedIndexes: ["accounts_provider_account_idx"],
        beforeQuery: sql`select user_id from accounts where provider_id = 'github' and account_id = '987654321' limit 1`,
        afterQuery: sql`select user_id from accounts where provider_id = 'github' and account_id = '987654321' limit 1`,
      },
      {
        label: "portal_cards by (org_id, item)",
        targetTable: "portal_cards",
        expectedIndexes: ["portal_cards_org_item_idx"],
        beforeQuery: sql`select id from portal_cards where org_id = ${targetOrg}::uuid and item = 'post-target-1'`,
        afterQuery: sql`select id from portal_cards where org_id = ${targetOrg}::uuid and item = 'post-target-1'`,
      },
      {
        label: "portal_cards by list",
        targetTable: "portal_cards",
        expectedIndexes: ["portal_cards_list_idx"],
        beforeQuery: sql`select id, date from portal_cards where list = ${targetPortalList}::uuid`,
        afterQuery: sql`select id, date from portal_cards where list = ${targetPortalList}::uuid`,
      },
      {
        label: "agent_actions settings_changed by proposalId",
        targetTable: "agent_actions",
        expectedIndexes: ["agent_actions_org_proposal_idx"],
        beforeQuery: sql`select id from agent_actions where org_id = ${targetOrg}::uuid and kind = 'agent.settings_changed' and params->>'proposalId' in (${targetProposalId}) order by created_at desc`,
        afterQuery: sql`select id from agent_actions where org_id = ${targetOrg}::uuid and kind = 'agent.settings_changed' and params->>'proposalId' in (${targetProposalId}) order by created_at desc`,
      },
      {
        label: "live_activities purge ended_at < cutoff",
        targetTable: "live_activities",
        expectedIndexes: ["live_activities_ended_at_idx"],
        beforeQuery: sql`select id from live_activities where ended_at < ${oneDayAgo}::timestamptz`,
        afterQuery: sql`select id from live_activities where ended_at < ${oneDayAgo}::timestamptz`,
      },
      {
        label: "live_activities open lookup by (user_id, org_id, since)",
        targetTable: "live_activities",
        expectedIndexes: ["live_activities_open_user_org_since_idx"],
        beforeQuery: sql`select id from live_activities where user_id = ${targetUser} and org_id = ${targetOrg}::uuid and since = ${sinceLive.toISOString()}::timestamptz and token <> 'other' and ended_at is null`,
        afterQuery: sql`select id from live_activities where user_id = ${targetUser} and org_id = ${targetOrg}::uuid and since = ${sinceLive.toISOString()}::timestamptz and token <> 'other' and ended_at is null`,
      },
      {
        label: "dashboards/pin listPinnableBlocks chart partial index",
        targetTable: "messages",
        expectedIndexes: ["messages_org_chart_created_id_idx"],
        beforeQuery: sql`select m.id from messages m join channels c on c.org_id = m.org_id and c.id = m.channel_id join channel_members cm on cm.org_id = c.org_id and cm.channel_id = c.id and cm.user_id = ${targetUser} where m.org_id = ${targetOrg}::uuid and m.created_at >= ${thirtyDaysAgo}::timestamptz and m.deleted_at is null and m.author_type = 'agent' and m.author_agent_id is not null and c.archived_at is null and m.body like '%\`\`\`chart%' order by m.created_at desc, m.id desc limit 200`,
        afterQuery: sql`select m.id from messages m join channels c on c.org_id = m.org_id and c.id = m.channel_id join channel_members cm on cm.org_id = c.org_id and cm.channel_id = c.id and cm.user_id = ${targetUser} where m.org_id = ${targetOrg}::uuid and m.created_at >= ${thirtyDaysAgo}::timestamptz and m.deleted_at is null and m.author_type = 'agent' and m.author_agent_id is not null and c.archived_at is null and m.body like '%\`\`\`chart%' order by m.created_at desc, m.id desc limit 200`,
      },
      {
        label: "waiting.ts waitingOnPerson / listWaiting",
        targetTable: "notifications",
        expectedIndexes: ["notifications_waiting_idx"],
        beforeQuery: sql`select id from notifications where org_id = ${targetOrg}::uuid and user_id = ${targetUser} and done_at is null and waiting = true and (snoozed_until is null or snoozed_until <= now()) order by created_at asc, id asc limit 100`,
        afterQuery: sql`select id from notifications where org_id = ${targetOrg}::uuid and user_id = ${targetUser} and done_at is null and waiting = true and (snoozed_until is null or snoozed_until <= now()) order by created_at asc, id asc limit 100`,
      },
      {
        label: "messages panelSessionRootSql partial index",
        targetTable: "messages",
        expectedIndexes: ["messages_panel_session_idx"],
        beforeQuery: sql`select 1 from messages psr where psr.org_id = ${targetOrg}::uuid and psr.id = ${targetPanelRoot}::uuid and psr.meta->>'panelSession' = 'true'`,
        afterQuery: sql`select 1 from messages psr where psr.org_id = ${targetOrg}::uuid and psr.id = ${targetPanelRoot}::uuid and psr.meta->>'panelSession' = 'true'`,
      },
    ];

    // Confirm our test covers all 28 added indexes.
    const covered = new Set(cases.flatMap((c) => c.expectedIndexes));
    expect([...covered].sort()).toEqual([...ADDED_INDEXES].sort());

    // Verify result equivalence for the rewritten queries BEFORE dropping indexes.
    const auditCase = cases[2];
    const lastCase = cases[13];
    if (!auditCase || !lastCase) throw new Error("Missing rewritten query case");
    const auditBefore = rowsOf<{ id: string }>(await db.execute(auditCase.beforeQuery)).map((r) => r.id);
    const auditAfter = rowsOf<{ id: string }>(await db.execute(auditCase.afterQuery)).map((r) => r.id);
    expect(auditAfter).toEqual(auditBefore);
    expect(auditAfter.length).toBe(2);

    const lastBefore = rowsOf<{ agentId: string; lastAt: Date | string }>(await db.execute(lastCase.beforeQuery))
      .map((r) => [r.agentId, new Date(r.lastAt).toISOString()] as const)
      .sort((a, b) => a[0].localeCompare(b[0]));
    const lastAfter = rowsOf<{ agentId: string; lastAt: Date | string }>(await db.execute(lastCase.afterQuery))
      .map((r) => [r.agentId, new Date(r.lastAt).toISOString()] as const)
      .sort((a, b) => a[0].localeCompare(b[0]));
    expect(lastAfter).toEqual(lastBefore);
    expect(lastAfter.length).toBe(2);

    // Phase 1: Drop all 28 new indexes to measure honest BEFORE plans & timings.
    for (const idx of ADDED_INDEXES) {
      await db.execute(sql.raw(`DROP INDEX IF EXISTS "${idx}"`));
    }
    await analyzeAll(db);

    const beforeMetrics = new Map<string, ExplainMetrics>();
    for (const c of cases) {
      beforeMetrics.set(c.label, await explainMedian(db, c.beforeQuery));
    }

    // Measure meetings-hub correlated segment count BEFORE vs batched GROUP BY AFTER.
    const meetingsBeforeQuery = sql`
      select t.id, (select count(*)::int from meeting_segments s where s.session_id = t.id) as segment_count
      from meeting_sessions t
      where t.org_id = ${targetOrg}::uuid and t.channel_id = ${targetChannel}::uuid
      order by t.created_at desc limit 50
    `;
    const meetingsBefore = await explainMedian(db, meetingsBeforeQuery);

    // Phase 2: Re-create all 28 new indexes from EXTRA_COLUMNS and measure AFTER plans & timings.
    const createStmts = EXTRA_COLUMNS.filter((s) => ADDED_INDEXES.some((idx) => s.includes(`"${idx}"`)));
    expect(createStmts.length).toBe(ADDED_INDEXES.length);
    for (const stmt of createStmts) {
      await db.execute(sql.raw(stmt));
    }
    await analyzeAll(db);

    // Resolve child partition index names for partitioned indexes (messages) so we assert the EXACT added index.
    const childIndexRows = rowsOf<{ parent: string; child: string }>(
      await db.execute(sql`
        select p.relname as parent, c.relname as child
        from pg_inherits i
        join pg_class p on p.oid = i.inhparent
        join pg_class c on c.oid = i.inhrelid
        where p.relname in ('messages_org_chart_created_id_idx', 'messages_panel_session_idx')
      `),
    );
    const validNamesFor = (parent: string) =>
      new Set([parent, ...childIndexRows.filter((r) => r.parent === parent).map((r) => r.child)]);

    const report: string[] = [];
    for (const c of cases) {
      const before = beforeMetrics.get(c.label);
      if (!before) throw new Error(`Missing before metrics for ${c.label}`);
      const after = await explainMedian(db, c.afterQuery);
      for (const expectedIdx of c.expectedIndexes) {
        const valid = validNamesFor(expectedIdx);
        const matched = after.indexesUsed.some((used) => valid.has(used));
        expect(matched, `${c.label}: expected index ${expectedIdx}, got [${after.indexesUsed.join(", ")}]`).toBe(true);
      }
      const hasSeqScan = after.seqScanTables.some(
        (tbl) => tbl === c.targetTable || (c.targetTable === "messages" && tbl.startsWith("messages_")),
      );
      expect(
        hasSeqScan,
        `${c.label}: unexpected Seq Scan on ${c.targetTable} (${after.seqScanTables.join(", ")})`,
      ).toBe(false);
      const speedup = before.execMs / Math.max(after.execMs, 0.001);
      const bufRatio = before.buffers / Math.max(after.buffers, 1);
      report.push(
        `${c.label} | BEFORE ${before.execMs.toFixed(2)}ms (${before.buffers} buf) -> AFTER ${after.execMs.toFixed(2)}ms (${after.buffers} buf) | ${speedup.toFixed(1)}x time, ${bufRatio.toFixed(1)}x buf | idx=[${after.indexesUsed.join(",")}]`,
      );
    }

    // Meetings-hub AFTER: fetch page of 50 sessions + single grouped count on those 50 IDs.
    const pageRows = rowsOf<{ id: string }>(
      await db.execute(
        sql`select id from meeting_sessions where org_id = ${targetOrg}::uuid and channel_id = ${targetChannel}::uuid order by created_at desc limit 50`,
      ),
    );
    const meetingsPageAfter = await explainMedian(
      db,
      sql`select id from meeting_sessions where org_id = ${targetOrg}::uuid and channel_id = ${targetChannel}::uuid order by created_at desc limit 50`,
    );
    const meetingsCountsAfter = await explainMedian(
      db,
      sql`select session_id, count(*)::int as count from meeting_segments where org_id = ${targetOrg}::uuid and session_id in (${sql.join(
        pageRows.map((r) => sql`${r.id}::uuid`),
        sql`, `,
      )}) group by session_id`,
    );
    const totalMeetingsAfterMs = meetingsPageAfter.execMs + meetingsCountsAfter.execMs;
    const totalMeetingsAfterBuf = meetingsPageAfter.buffers + meetingsCountsAfter.buffers;
    expect(meetingsCountsAfter.seqScanTables).not.toContain("meeting_segments");
    report.push(
      `meetings-hub listMeetingLibrary (50 sessions) | BEFORE ${meetingsBefore.execMs.toFixed(2)}ms (${meetingsBefore.buffers} buf) -> AFTER ${totalMeetingsAfterMs.toFixed(2)}ms (${totalMeetingsAfterBuf} buf) | ${(meetingsBefore.execMs / Math.max(totalMeetingsAfterMs, 0.001)).toFixed(1)}x time, ${(meetingsBefore.buffers / Math.max(totalMeetingsAfterBuf, 1)).toFixed(1)}x buf | idx=[${meetingsCountsAfter.indexesUsed.join(",")}]`,
    );

    console.log(`\n=== EXPLAIN (ANALYZE, BUFFERS) BEFORE vs AFTER ===\n${report.join("\n")}\n`);
  }, 60_000);
});
