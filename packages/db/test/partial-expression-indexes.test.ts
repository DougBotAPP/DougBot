import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { applyExtraSchema, type Database, rowsOf, sql } from "../src";
import { createTestDatabase } from "./pglite";

const ADDED_INDEXES = [
  "agent_run_steps_held_lane_idx",
  "agent_run_steps_cards_idx",
  "agent_run_steps_connector_first_idx",
  "agent_run_steps_browser_url_idx",
  "agent_run_steps_computer_call_idx",
  "agent_runs_catch_up_closed_idx",
  "agent_runs_catch_up_overruled_idx",
  "agent_runs_key_line_active_idx",
  "wiki_pages_org_agent_context_idx",
  "audit_log_org_target_id_idx",
  "audit_log_telemetry_session_idx",
  "meeting_sessions_org_channel_created_idx",
  "routines_org_widget_idx",
  "team_actions_org_run_created_idx",
  "team_actions_second_brain_idx",
  "agent_actions_second_brain_idx",
  "team_incidents_org_open_idx",
  "verifications_value_identifier_idx",
  "messages_org_plan_hold_idx",
  "messages_org_channel_agent_media_idx",
  "messages_channel_wait_result_task_idx",
  "approvals_org_channel_docs_idx",
  "approvals_approved_mail_reply_idx",
  "video_reviews_org_delivery_item_idx",
  "video_review_dismissals_review_id_idx",
  "brain_sessions_org_channel_main_idx",
] as const;

type PlanNode = {
  "Node Type"?: string;
  "Index Name"?: string;
  Plans?: PlanNode[];
};

function collectPlanIndexes(node: PlanNode | undefined, out: string[] = []): string[] {
  if (!node) return out;
  if (node["Index Name"]) out.push(node["Index Name"]);
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) collectPlanIndexes(child, out);
  }
  return out;
}

let db: Database;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db, close } = await createTestDatabase());
});

afterEach(() => close());

describe("additive partial, expression, composite, and FK indexes", () => {
  test("all 26 indexes exist, are valid in pg_index, propagate to message partitions, and reinstall idempotently", async () => {
    const names = [...ADDED_INDEXES];
    const present = rowsOf<{ indexname: string }>(
      await db.execute(sql`
        select indexname
        from pg_indexes
        where schemaname = 'public'
          and indexname = any(array[${sql.join(
            names.map((n) => sql`${n}`),
            sql`, `,
          )}]::text[])
        order by indexname
      `),
    );
    expect(present.map((r) => r.indexname)).toEqual([...names].sort());

    const invalid = rowsOf<{ relname: string }>(
      await db.execute(sql`
        select c.relname
        from pg_index i
        join pg_class c on c.oid = i.indexrelid
        where c.relname = any(array[${sql.join(
          names.map((n) => sql`${n}`),
          sql`, `,
        )}]::text[])
          and not i.indisvalid
      `),
    );
    expect(invalid).toEqual([]);

    // Partitioned indexes on `messages` propagate to child partitions (at least messages_default + current month).
    const partChildren = rowsOf<{ parent: string; child_count: number }>(
      await db.execute(sql`
        select p.relname as parent, count(i.inhrelid)::int as child_count
        from pg_class p
        left join pg_inherits i on i.inhparent = p.oid
        where p.relname in (
          'messages_org_plan_hold_idx',
          'messages_org_channel_agent_media_idx',
          'messages_channel_wait_result_task_idx'
        )
        group by p.relname
        order by p.relname
      `),
    );
    expect(partChildren).toHaveLength(3);
    for (const row of partChildren) {
      expect(row.child_count).toBeGreaterThanOrEqual(4);
    }

    // Re-running EXTRA_COLUMNS with a different journal key must stay idempotent.
    await applyExtraSchema(db, "reinstall-check");
  });

  test("PostgreSQL planner selects the new indexes via EXPLAIN (FORMAT JSON) on representative queries", async () => {
    const orgId = "11111111-1111-4111-8111-111111111111";
    const org2Id = "22222222-2222-4222-8222-222222222222";
    const userId = "user-1";
    const agentId = "33333333-3333-4333-8333-333333333333";
    const agent2Id = "33333333-3333-4333-8333-333333333334";
    const channelId = "55555555-5555-4555-8555-555555555555";
    const channel2Id = "66666666-6666-4666-8666-666666666666";
    const runId = "88888888-8888-4888-8888-888888888888";
    const connId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const routineId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const reviewId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

    await db.execute(
      sql`insert into organizations (id, name, context) values (${orgId}::uuid, 'Acme', ''), (${org2Id}::uuid, 'Beta', '')`,
    );
    await db.execute(
      sql`insert into users (id, name, email, email_verified) values (${userId}, 'Alice', 'alice@acme.test', true)`,
    );
    await db.execute(sql`
      insert into agents (id, org_id, name, handle, role, instructions, model) values
        (${agentId}::uuid, ${orgId}::uuid, 'Doug', 'doug', 'ops', '', 'claude-sonnet'),
        (${agent2Id}::uuid, ${org2Id}::uuid, 'BetaBot', 'beta', 'ops', '', 'claude-sonnet')
    `);
    await db.execute(sql`
      insert into channels (id, org_id, name, topic, kind) values
        (${channelId}::uuid, ${orgId}::uuid, 'general', '', 'channel'),
        (${channel2Id}::uuid, ${org2Id}::uuid, 'beta', '', 'channel')
    `);

    await db.execute(sql`
      insert into agent_runs (id, org_id, agent_id, channel_id, thread_root_id, trigger_message_id, trigger, hop, status, transcript, created_at, updated_at, finished_at)
      select
        case when g = 400 then ${runId}::uuid else gen_random_uuid() end,
        case when g <= 200 then ${orgId}::uuid else ${org2Id}::uuid end,
        case when g <= 200 then ${agentId}::uuid else ${agent2Id}::uuid end,
        case when g <= 200 then ${channelId}::uuid else ${channel2Id}::uuid end,
        gen_random_uuid(), gen_random_uuid(), 'mention'::agent_run_trigger, 0,
        case when g > 380 then 'waiting_input'::agent_run_status else 'done'::agent_run_status end,
        case
          when g = 1 then '{"catchUpTriage":{"outcome":"closed","overruledAt":"2026-12-26T12:00:00Z"}}'::jsonb
          when g = 399 then '{"outage":{"line":"default:anthropic","at":1798351200000,"since":1798350000000,"people":true,"waitId":"w1"}}'::jsonb
          else '{}'::jsonb
        end,
        now() - (g || ' minute')::interval,
        now() - (g || ' minute')::interval,
        case when g <= 380 then now() - (g || ' minute')::interval else null end
      from generate_series(1, 400) g
    `);

    await db.execute(sql`
      insert into agent_run_steps (id, org_id, run_id, seq, kind, data, created_at)
      select gen_random_uuid(), ${orgId}::uuid, ${runId}::uuid, g,
        case when g % 2 = 0 then 'tool_result'::agent_run_step_kind else 'tool_call'::agent_run_step_kind end,
        case
          when g = 1 then '{"heldLane":"task-limit"}'::jsonb
          when g = 2 then '{"name":"web_search","data":{"cards":[{"id":"w1"}]}}'::jsonb
          when g = 4 then '{"name":"browser_open","data":{"code":"browser.connector_first","connectors":{"github":true}}}'::jsonb
          when g = 6 then '{"name":"browser_open","toolUseId":"tu-1","data":{"url":"https://example.com"}}'::jsonb
          when g = 7 then '{"name":"browser_open","toolUseId":"tu-2","input":{"computer":"mac-1"}}'::jsonb
          else '{}'::jsonb
        end,
        now() - (g || ' second')::interval
      from generate_series(1, 400) g
    `);

    await db.execute(sql`
      insert into wiki_pages (id, org_id, slug, aliases, title, body, folder, tags, created_by_type, created_by_id, updated_by_type, updated_by_id, agent_context)
      select gen_random_uuid(), ${orgId}::uuid, 'p-' || g, '{}'::text[], 'Page ' || g, 'Body', '', '{}'::text[], 'person', ${userId}, 'person', ${userId}, g = 1
      from generate_series(1, 300) g
    `);

    await db.execute(sql`
      insert into audit_log (id, org_id, actor_type, action, target_type, target_id, details, created_at)
      select gen_random_uuid(), ${orgId}::uuid, 'agent',
        case when g = 1 then 'desktop.watched' else 'message.sent' end,
        case when g = 1 then 'agent' else 'message' end,
        case when g = 1 then ${agentId} else 'm-' || g end,
        '{"seconds":60}'::jsonb, now() - (g || ' minute')::interval
      from generate_series(1, 300) g
    `);

    await db.execute(sql`
      insert into meeting_sessions (
        id, org_id, agent_id, channel_id, source, platform, url_hash, url_ciphertext,
        url_wrapped_data_key, url_kek_id, url_label, title, display_name, egress_mode,
        speech_mode, status, session_code, last_event_seq, participants, duration_seconds,
        speech_cost_nano_usd, created_at, updated_at, template_id, action_tasks_created,
        interactive, assistant_state
      )
      select gen_random_uuid(),
        case when g <= 10 then ${orgId}::uuid else ${org2Id}::uuid end,
        case when g <= 10 then ${agentId}::uuid else ${agent2Id}::uuid end,
        case when g <= 10 then ${channelId}::uuid else ${channel2Id}::uuid end,
        'manual', 'google_meet', 'uh-' || g, 'ct', 'wk', 'k1', 'lbl', 'M ' || g, 'Doug', 'direct',
        'off', 'ended', 'c-' || g, 0, '[]'::jsonb, 60, 0, now() - (g || ' minute')::interval, now(),
        'default', false, false, 'idle'
      from generate_series(1, 300) g
    `);

    await db.execute(sql`
      insert into routines (id, org_id, agent_id, created_by_user_id, name, prompt, target, trigger_type, active, created_at, updated_at)
      select gen_random_uuid(), ${orgId}::uuid, ${agentId}::uuid, ${userId}, 'R ' || g, 'Prompt',
        case when g = 1 then '{"type":"widget","widgetId":"w-1"}'::jsonb else '{}'::jsonb end,
        'schedule', false, now(), now()
      from generate_series(1, 300) g
    `);

    await db.execute(sql`
      insert into team_actions (id, org_id, agent_id, run_id, channel_id, source, tool, summary, targets, ref, created_at)
      select gen_random_uuid(), ${orgId}::uuid, ${agentId}::uuid,
        case when g = 1 then ${runId}::uuid else gen_random_uuid() end,
        case when g <= 5 then ${channelId}::uuid else ${channel2Id}::uuid end,
        case when g = 1 then 'tool' else 'system' end,
        'send_mail', 'Summary', array['t1'],
        case when g = 1 then null else 'r-' || g end, now() - (g || ' minute')::interval
      from generate_series(1, 300) g
    `);

    await db.execute(sql`
      insert into agent_actions (id, org_id, agent_id, channel_id, kind, target_type, target_id, target, params, state, undoable_until, undone_at, created_at)
      select gen_random_uuid(), ${orgId}::uuid, ${agentId}::uuid,
        case when g = 1 then ${channelId}::uuid else ${channel2Id}::uuid end,
        'issue.created', case when g = 1 then 'issue' else 'memory' end, 't-' || g, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
        now(), null, now() - (g || ' minute')::interval
      from generate_series(1, 300) g
    `);

    await db.execute(sql`
      insert into team_incidents (id, org_id, target_agent_id, channel_id, routine_id, kind, detail, non_retryable, status, woke_right_hand, retry_count, created_at, updated_at)
      select gen_random_uuid(), ${orgId}::uuid, ${agentId}::uuid, ${channelId}::uuid,
        case when g = 1 then ${routineId}::uuid else null end,
        'run_failed', 'err', false, case when g = 1 then 'reported' else 'resolved' end, false, 0, now(), now()
      from generate_series(1, 300) g
    `);

    await db.execute(sql`
      insert into verifications (id, identifier, value, expires_at)
      select 'v-' || g, 'reset-password:' || g, case when g = 1 then ${userId} else 'u-' || g end, now() + interval '1 day'
      from generate_series(1, 300) g
    `);

    await db.execute(sql`
      insert into messages (id, created_at, org_id, channel_id, author_type, author_agent_id, body, meta)
      select gen_random_uuid(), now() - (g || ' minute')::interval,
        case when g <= 500 then ${orgId}::uuid else ${org2Id}::uuid end,
        case when g <= 500 then ${channelId}::uuid else ${channel2Id}::uuid end,
        'agent'::author_type,
        case when g <= 500 then ${agentId}::uuid else ${agent2Id}::uuid end,
        'Body ' || g,
        case
          when g = 1 then '{"noAi":{"reason":"plan_hold"}}'::jsonb
          when g = 2 then '{"media":{"kind":"gif","id":"g1"}}'::jsonb
          when g = 3 then '{"notice":{"kind":"wait_result","refs":{"task":"task-1","state":"done"}}}'::jsonb
          else '{}'::jsonb
        end
      from generate_series(1, 1000) g
    `);

    await db.execute(sql`
      insert into approvals (id, org_id, agent_id, channel_id, thread_root_id, tool_use_id, tool, scope, params, action_hash, title, detail, status, expires_at, connection_id, result, created_at)
      select gen_random_uuid(), ${orgId}::uuid, ${agentId}::uuid, ${channelId}::uuid, gen_random_uuid(), 'tu-' || g,
        case when g = 1 then 'google_docs_edit' when g = 2 then 'mail_gmail_reply' else 'bash_run' end,
        'mail',
        case when g = 1 then '{"document":"doc-1"}'::jsonb when g = 2 then '{"message_id":"msg-1"}'::jsonb else '{}'::jsonb end,
        'ah-' || g, 't', 'd', 'approved'::approval_status, now() + interval '1 day',
        case when g = 2 then ${connId}::uuid else null end,
        case when g = 2 then null else '{"ok":true}'::jsonb end,
        now() - (g || ' minute')::interval
      from generate_series(1, 300) g
    `);

    await db.execute(sql`
      insert into video_reviews (id, org_id, channel_id, title, client, status, version, delivery, updated_at)
      select case when g = 1 then ${reviewId}::uuid else gen_random_uuid() end,
        ${orgId}::uuid, ${channelId}::uuid, 'Rev ' || g, 'acme', 'approved', 1,
        case when g = 1 then '{"item":"item-1"}'::jsonb else null end, now() - (g || ' minute')::interval
      from generate_series(1, 300) g
    `);

    await db.execute(sql`
      insert into video_review_dismissals (org_id, user_id, review_id, version)
      select ${orgId}::uuid, ${userId}, ${reviewId}::uuid, g from generate_series(1, 50) g
    `);

    await db.execute(sql`
      insert into brain_sessions (id, org_id, agent_id, channel_id, thread_root_id, provider, updated_at)
      select 'bs-' || g, ${orgId}::uuid, ${agentId}::uuid, ${channelId}::uuid,
        case when g = 300 then null else gen_random_uuid() end, 'claude_code', now() - (g || ' second')::interval
      from generate_series(1, 300) g
    `);
    await db.execute(sql`analyze`);

    const planIndexes = async (query: ReturnType<typeof sql>) => {
      const rows = rowsOf<{ "QUERY PLAN": Array<{ Plan: PlanNode }> }>(
        await db.transaction(async (tx) => {
          // Small test fixtures fit on a few pages; disabling seqscan proves PG predicate implication & index match.
          await tx.execute(sql`set local enable_seqscan = off`);
          return tx.execute(sql`explain (format json) ${query}`);
        }),
      );
      return collectPlanIndexes(rows[0]?.["QUERY PLAN"]?.[0]?.Plan);
    };

    const checks: Array<{ label: string; expectMatch: string; query: ReturnType<typeof sql> }> = [
      {
        label: "agent_run_steps_held_lane_idx",
        expectMatch: "agent_run_steps_held_lane_idx",
        query: sql`select data->>'heldLane' from agent_run_steps where run_id = ${runId}::uuid and data ? 'heldLane' order by created_at desc limit 1`,
      },
      {
        label: "agent_run_steps_cards_idx",
        expectMatch: "agent_run_steps_cards_idx",
        query: sql`select data->'data'->'cards' from agent_run_steps where org_id = ${orgId}::uuid and run_id = ${runId}::uuid and kind = 'tool_result' and jsonb_typeof(data->'data'->'cards') = 'array' order by seq asc`,
      },
      {
        label: "agent_run_steps_connector_first_idx",
        expectMatch: "agent_run_steps_connector_first_idx",
        query: sql`select id from agent_run_steps where run_id = ${runId}::uuid and kind = 'tool_result' and data->'data'->>'code' = 'browser.connector_first' limit 1`,
      },
      {
        label: "agent_run_steps_browser_url_idx",
        expectMatch: "agent_run_steps_browser_url_idx",
        query: sql`select data->'data'->>'url' from agent_run_steps where run_id = ${runId}::uuid and kind = 'tool_result' and starts_with(data->>'name', 'browser_') and data->'data'->>'code' is null and data->'data'->>'url' ~* '^https?://' order by created_at desc, seq desc limit 1`,
      },
      {
        label: "agent_run_steps_computer_call_idx",
        expectMatch: "agent_run_steps_computer_call_idx",
        query: sql`select 1 from agent_run_steps where run_id = ${runId}::uuid and kind = 'tool_call' and data->>'toolUseId' = 'tu-2' and coalesce(data->'input'->>'computer', '') <> '' limit 1`,
      },
      {
        label: "agent_runs_catch_up_closed_idx",
        expectMatch: "agent_runs_catch_up_closed_idx",
        query: sql`select (transcript->'catchUpTriage' ? 'overruledAt') from agent_runs where org_id = ${orgId}::uuid and status = 'done' and finished_at > now() - interval '30 days' and transcript->'catchUpTriage'->>'outcome' = 'closed' order by finished_at desc limit 20`,
      },
      {
        label: "agent_runs_catch_up_overruled_idx",
        expectMatch: "agent_runs_catch_up_overruled_idx",
        query: sql`select id from agent_runs where org_id = ${orgId}::uuid and agent_id = ${agentId}::uuid and channel_id = ${channelId}::uuid and id <> ${runId}::uuid and finished_at > now() - interval '9 days' and (transcript->'catchUpTriage'->>'overruledAt')::timestamptz > now() - interval '7 days' limit 1`,
      },
      {
        label: "agent_runs_key_line_active_idx",
        expectMatch: "agent_runs_key_line_active_idx",
        query: sql`select id from agent_runs where org_id = ${orgId}::uuid and status = 'waiting_input' and transcript->'outage'->>'line' = 'default:anthropic' limit 1`,
      },
      {
        label: "wiki_pages_org_agent_context_idx",
        expectMatch: "wiki_pages_org_agent_context_idx",
        query: sql`select id from wiki_pages where org_id = ${orgId}::uuid and agent_context = true and deleted_at is null order by title asc limit 20`,
      },
      {
        label: "audit_log_org_target_id_idx",
        expectMatch: "audit_log_org_target_id_idx",
        query: sql`select id from audit_log where org_id = ${orgId}::uuid and target_type = 'agent' and target_id = ${agentId} order by id desc limit 50`,
      },
      {
        label: "audit_log_telemetry_session_idx",
        expectMatch: "audit_log_telemetry_session_idx",
        query: sql`select coalesce(sum((details->>'seconds')::numeric), 0) from audit_log where action in ('desktop.watched', 'desktop.controlled') and created_at >= now() - interval '1 day'`,
      },
      {
        label: "meeting_sessions_org_channel_created_idx",
        expectMatch: "meeting_sessions_org_channel_created_idx",
        query: sql`select id from meeting_sessions where org_id = ${orgId}::uuid and channel_id = ${channelId}::uuid order by created_at desc limit 20`,
      },
      {
        label: "routines_org_widget_idx",
        expectMatch: "routines_org_widget_idx",
        query: sql`select id from routines where org_id = ${orgId}::uuid and deleted_at is null and target->>'type' = 'widget' and target->>'widgetId' = 'w-1'`,
      },
      {
        label: "team_actions_org_run_created_idx",
        expectMatch: "team_actions_org_run_created_idx",
        query: sql`select tool from team_actions where org_id = ${orgId}::uuid and run_id = ${runId}::uuid order by created_at asc`,
      },
      {
        label: "team_actions_second_brain_idx",
        expectMatch: "team_actions_second_brain_idx",
        query: sql`select id from team_actions where org_id = ${orgId}::uuid and channel_id = ${channelId}::uuid and ref is null and source in ('approval', 'tool') order by created_at desc limit 80`,
      },
      {
        label: "agent_actions_second_brain_idx",
        expectMatch: "agent_actions_second_brain_idx",
        query: sql`select id from agent_actions where org_id = ${orgId}::uuid and channel_id = ${channelId}::uuid and undone_at is null and target_type in ('issue', 'routine', 'wiki_page', 'thread') order by created_at desc limit 60`,
      },
      {
        label: "team_incidents_org_open_idx",
        expectMatch: "team_incidents_org_open_idx",
        query: sql`select id from team_incidents where org_id = ${orgId}::uuid and routine_id = ${routineId}::uuid and status in ('reported', 'retried', 'muted')`,
      },
      {
        label: "verifications_value_identifier_idx",
        expectMatch: "verifications_value_identifier_idx",
        query: sql`select id from verifications where value = ${userId} and identifier like 'reset-password:%'`,
      },
      {
        label: "messages_org_plan_hold_idx",
        expectMatch: "_org_id_created_at_idx",
        query: sql`select channel_id from messages where org_id = ${orgId}::uuid and deleted_at is null and meta->'noAi'->>'reason' = 'plan_hold' order by created_at desc limit 1`,
      },
      {
        label: "messages_org_channel_agent_media_idx",
        expectMatch: "_org_id_channel_id_author_agent_id_created_",
        query: sql`select id from messages where org_id = ${orgId}::uuid and channel_id = ${channelId}::uuid and author_agent_id = ${agentId}::uuid and deleted_at is null and created_at > now() - interval '20 minutes' and meta->'media' is not null limit 1`,
      },
      {
        label: "messages_channel_wait_result_task_idx",
        expectMatch: "_channel_id_expr_created_at_idx",
        query: sql`select 1 from messages where channel_id = ${channelId}::uuid and created_at >= now() - interval '7 days' and meta->'notice'->>'kind' = 'wait_result' and meta->'notice'->'refs'->>'task' = 'task-1' and meta->'notice'->'refs'->>'state' in ('done', 'canceled') limit 1`,
      },
      {
        label: "approvals_org_channel_docs_idx",
        expectMatch: "approvals_org_channel_docs_idx",
        query: sql`select id from approvals where org_id = ${orgId}::uuid and channel_id = ${channelId}::uuid and ((tool like '%docs_edit' and position('doc-1' in coalesce(params->>'document', '')) > 0) or (tool like '%docs_undo' and params->>'edit_id' = 'e1')) order by created_at desc limit 50`,
      },
      {
        label: "approvals_approved_mail_reply_idx",
        expectMatch: "approvals_approved_mail_reply_idx",
        query: sql`select run_id from approvals where org_id = ${orgId}::uuid and agent_id = ${agentId}::uuid and channel_id = ${channelId}::uuid and connection_id = ${connId}::uuid and tool ~ '^mail_.+_reply$' and params->>'message_id' = 'msg-1' and status = 'approved' and run_at is null and result is null and expires_at > now() order by decided_at asc, id asc limit 1`,
      },
      {
        label: "video_reviews_org_delivery_item_idx",
        expectMatch: "video_reviews_org_delivery_item_idx",
        query: sql`select id from video_reviews where org_id = ${orgId}::uuid and delivery->>'item' = 'item-1' order by updated_at desc limit 1`,
      },
      {
        label: "video_review_dismissals_review_id_idx",
        expectMatch: "video_review_dismissals_review_id_idx",
        query: sql`select user_id from video_review_dismissals where review_id = ${reviewId}::uuid`,
      },
      {
        label: "brain_sessions_org_channel_main_idx",
        expectMatch: "brain_sessions_org_channel_main_idx",
        query: sql`select id from brain_sessions where org_id = ${orgId}::uuid and channel_id = ${channelId}::uuid and thread_root_id is null order by updated_at desc limit 1`,
      },
    ];

    for (const check of checks) {
      const used = await planIndexes(check.query);
      expect(
        used.some((name) => name.includes(check.expectMatch)),
        `${check.label}: expected plan to use index matching ${check.expectMatch}, got [${used.join(", ")}]`,
      ).toBe(true);
    }
  });
});
