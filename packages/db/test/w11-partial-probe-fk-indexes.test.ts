import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type Database, EXTRA_COLUMNS, ensureMessagePartitions, rowsOf, sql } from "../src";
import { createTestDatabase } from "./pglite";

const ADDED_INDEXES = [
  "agent_run_steps_org_run_steered_idx",
  "agent_run_steps_run_reach_idx",
  "messages_org_steered_idx",
  "messages_org_pending_follow_up_idx",
  "context_items_org_team_wide_created_idx",
  "context_items_org_agent_person_rules_idx",
  "context_items_org_howto_idx",
  "approvals_approved_run_at_idx",
  "approvals_pending_unreminded_created_idx",
  "approvals_org_channel_created_idx",
  "verifications_identifier_pattern_expires_idx",
  "artifacts_org_file_channel_idx",
  "routines_org_once_active_idx",
  "whatsapp_messages_portal_key_idx",
  "block_actions_whatsapp_is_me_idx",
  "whatsapp_chats_account_member_idx",
  "skills_org_brand_idx",
  "mail_accounts_active_via_idx",
  "mail_accounts_connector_conn_idx",
  "agent_skills_skill_id_idx",
  "marketplace_feed_remote_listed_pub_idx",
  "approval_rules_org_action_created_idx",
  "agent_scopes_org_scope_idx",
  "agent_scopes_org_conn_idx",
  "notifications_org_channel_user_idx",
  "notifications_active_actors_gin_idx",
  "usage_records_credential_id_idx",
  "message_reactions_agent_id_idx",
  "agent_work_events_agent_id_idx",
  "machine_holds_active_until_idx",
  "machines_own_usage_idx",
  "agent_runs_waiting_brain_limit_idx",
] as const;

type AddedIndex = (typeof ADDED_INDEXES)[number];

const INDEX_STATEMENTS = ADDED_INDEXES.map((name) => {
  const stmt = EXTRA_COLUMNS.find((s) => s.includes(`"${name}"`));
  if (!stmt) throw new Error(`Missing EXTRA_COLUMNS statement for index ${name}`);
  return stmt;
});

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
  nodeTypes: string[];
  seqScanTables: string[];
}

const ROLLBACK = Symbol("explain-rollback");

function collectNodes(node: PlanNode, out: PlanNode[] = []): PlanNode[] {
  out.push(node);
  for (const child of node.Plans ?? []) collectNodes(child, out);
  return out;
}

async function explainOnce(db: Database, query: ReturnType<typeof sql>, mutate = false): Promise<ExplainMetrics> {
  let raw: ExplainRoot[] | string | undefined;
  if (mutate) {
    await db
      .transaction(async (tx) => {
        const res = await tx.execute(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`);
        raw = rowsOf<{ "QUERY PLAN": ExplainRoot[] | string }>(res)[0]?.["QUERY PLAN"];
        throw ROLLBACK;
      })
      .catch((error) => {
        if (error !== ROLLBACK) throw error;
      });
  } else {
    const res = await db.execute(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`);
    raw = rowsOf<{ "QUERY PLAN": ExplainRoot[] | string }>(res)[0]?.["QUERY PLAN"];
  }
  const parsed: ExplainRoot[] = typeof raw === "string" ? JSON.parse(raw) : (raw ?? []);
  const root = parsed[0];
  if (!root) throw new Error("Empty EXPLAIN output");
  const nodes = collectNodes(root.Plan);
  const indexesUsed = [...new Set(nodes.map((n) => n["Index Name"]).filter((x): x is string => Boolean(x)))];
  const nodeTypes = [...new Set(nodes.map((n) => n["Node Type"]))];
  const seqScanTables = [
    ...new Set(
      nodes
        .filter(
          (n) =>
            n["Node Type"] === "Seq Scan" &&
            n["Relation Name"] &&
            ((n["Actual Rows"] ?? 0) > 0 || (n["Shared Hit Blocks"] ?? 0) + (n["Shared Read Blocks"] ?? 0) > 0),
        )
        .map((n) => n["Relation Name"] as string),
    ),
  ];
  const buffers = (root.Plan["Shared Hit Blocks"] ?? 0) + (root.Plan["Shared Read Blocks"] ?? 0);
  return {
    execMs: root["Execution Time"],
    buffers,
    indexesUsed,
    nodeTypes,
    seqScanTables,
  };
}

async function explainMedian(
  db: Database,
  query: ReturnType<typeof sql>,
  { mutate = false, runs = 3 }: { mutate?: boolean; runs?: number } = {},
): Promise<ExplainMetrics> {
  await explainOnce(db, query, mutate);
  const samples: ExplainMetrics[] = [];
  for (let i = 0; i < runs; i++) samples.push(await explainOnce(db, query, mutate));
  samples.sort((a, b) => a.execMs - b.execMs);
  const median = samples[Math.floor(samples.length / 2)];
  if (!median) throw new Error("No EXPLAIN samples collected");
  return median;
}

const TARGET_TABLES = [
  "agent_run_steps",
  "messages",
  "context_items",
  "approvals",
  "verifications",
  "artifacts",
  "routines",
  "whatsapp_messages",
  "block_actions",
  "whatsapp_chats",
  "skills",
  "mail_accounts",
  "agent_skills",
  "marketplace_feed_remote",
  "approval_rules",
  "agent_scopes",
  "notifications",
  "usage_records",
  "message_reactions",
  "agent_work_events",
  "machine_holds",
  "machines",
  "agent_runs",
] as const;

async function analyzeAll(db: Database) {
  for (const table of TARGET_TABLES) {
    await db.execute(sql.raw(`ANALYZE "${table}"`));
  }
}

interface SeedIds {
  targetOrgId: string;
  targetUserId: string;
  targetAgentId: string;
  targetChannelId: string;
  targetRunId: string;
  targetAccountId: string;
  targetChatId: string;
  targetConnId: string;
  targetSkillId: string;
  targetCredentialId: string;
}

async function seedDataset(db: Database): Promise<SeedIds> {
  const targetOrgId = randomUUID();
  const targetUserId = "u-target";
  const targetAgentId = randomUUID();
  const targetChannelId = randomUUID();
  const targetRunId = randomUUID();
  const targetAccountId = randomUUID();
  const targetChatId = randomUUID();
  const targetConnId = randomUUID();
  const targetSkillId = randomUUID();
  const targetCredentialId = randomUUID();
  const targetArtifactId = randomUUID();
  const targetMachineId = randomUUID();

  // Base orgs (25 orgs for realistic multi-tenant cardinality).
  await db.execute(sql`INSERT INTO organizations (id, name) VALUES (${targetOrgId}::uuid, 'Target Org')`);
  await db.execute(sql`
    INSERT INTO organizations (id, name)
    SELECT gen_random_uuid(), 'Org ' || i FROM generate_series(1, 24) AS g(i)
  `);
  const otherOrgRows = rowsOf<{ id: string }>(
    await db.execute(sql`SELECT id FROM organizations WHERE id <> ${targetOrgId}::uuid LIMIT 24`),
  );
  const otherOrgs = otherOrgRows.map((r) => r.id);
  const orgs = [targetOrgId, ...otherOrgs];
  const orgArray = sql`ARRAY[${sql.join(
    orgs.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]`;
  const otherOrgArray = sql`ARRAY[${sql.join(
    otherOrgs.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]`;

  // Users (100 users including targetUserId).
  await db.execute(sql`
    INSERT INTO users (id, name, email) VALUES (${targetUserId}, 'Target User', 'target@example.test')
  `);
  await db.execute(sql`
    INSERT INTO users (id, name, email)
    SELECT 'u-' || i, 'User ' || i, 'u-' || i || '@example.test'
    FROM generate_series(1, 99) AS g(i)
  `);

  // Agents: 30 agents in targetOrgId (targetAgentId + 29 others) + 1 agent per other org (24).
  await db.execute(sql`
    INSERT INTO agents (id, org_id, name, handle, model)
    VALUES (${targetAgentId}::uuid, ${targetOrgId}::uuid, 'Target Agent', 'target-agent', 'claude-sonnet-4-5')
  `);
  await db.execute(sql`
    INSERT INTO agents (id, org_id, name, handle, model)
    SELECT gen_random_uuid(), ${targetOrgId}::uuid, 'Agent ' || i, 'agent-' || i, 'claude-sonnet-4-5'
    FROM generate_series(1, 29) AS g(i)
  `);
  await db.execute(sql`
    INSERT INTO agents (id, org_id, name, handle, model)
    SELECT gen_random_uuid(), o.org_id, 'OrgAgent ' || o.rn, 'org-agent-' || o.rn, 'claude-sonnet-4-5'
    FROM unnest(${otherOrgArray}) WITH ORDINALITY AS o(org_id, rn)
  `);
  const agentRows = rowsOf<{ id: string }>(
    await db.execute(sql`SELECT id FROM agents WHERE org_id = ${targetOrgId}::uuid AND id <> ${targetAgentId}::uuid`),
  );
  const otherAgentIds = agentRows.map((r) => r.id);
  const otherAgentArray = sql`ARRAY[${sql.join(
    otherAgentIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]`;
  const otherOrgAgents = rowsOf<{ org_id: string; id: string }>(
    await db.execute(sql`SELECT org_id, id FROM agents WHERE org_id <> ${targetOrgId}::uuid`),
  );

  // Channels: 40 channels in targetOrgId (targetChannelId + 39 others) + 800 channels across other orgs for file artifacts.
  await db.execute(sql`
    INSERT INTO channels (id, org_id, name) VALUES (${targetChannelId}::uuid, ${targetOrgId}::uuid, 'target-channel')
  `);
  await db.execute(sql`
    INSERT INTO channels (id, org_id, name)
    SELECT gen_random_uuid(), ${targetOrgId}::uuid, 'ch-' || i FROM generate_series(1, 39) AS g(i)
  `);
  await db.execute(sql`
    INSERT INTO channels (id, org_id, name)
    SELECT gen_random_uuid(), (${otherOrgArray})[1 + (i % 24)], 'file-ch-' || i
    FROM generate_series(1, 800) AS g(i)
  `);
  const channelRows = rowsOf<{ id: string }>(
    await db.execute(
      sql`SELECT id FROM channels WHERE org_id = ${targetOrgId}::uuid AND id <> ${targetChannelId}::uuid`,
    ),
  );
  const otherChannelIds = channelRows.map((r) => r.id);
  const otherChannelArray = sql`ARRAY[${sql.join(
    otherChannelIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]`;

  // Provider credentials (target + 10 others).
  await db.execute(sql`
    INSERT INTO provider_credentials (id, org_id, provider, label, secret_ciphertext, wrapped_data_key, kek_id, key_hint)
    VALUES (${targetCredentialId}::uuid, ${targetOrgId}::uuid, 'anthropic', 'Primary', 'ct', 'wdk', 'kek', '1234')
  `);
  await db.execute(sql`
    INSERT INTO provider_credentials (id, org_id, provider, label, secret_ciphertext, wrapped_data_key, kek_id, key_hint)
    SELECT gen_random_uuid(), ${targetOrgId}::uuid, 'anthropic', 'Cred ' || i, 'ct', 'wdk', 'kek', '0000'
    FROM generate_series(1, 10) AS g(i)
  `);

  // Connector connections (targetConnId + 10 others).
  await db.execute(sql`
    INSERT INTO connector_connections (id, org_id, connector, label, server_url, auth_type, tool_prefix)
    VALUES (${targetConnId}::uuid, ${targetOrgId}::uuid, 'google-workspace', 'Google', 'https://mcp.example', 'oauth', 'google')
  `);
  await db.execute(sql`
    INSERT INTO connector_connections (id, org_id, connector, label, server_url, auth_type, tool_prefix)
    SELECT gen_random_uuid(), ${targetOrgId}::uuid, 'custom-' || i, 'Conn ' || i, 'https://mcp.example/' || i, 'oauth', 'conn_' || i
    FROM generate_series(1, 10) AS g(i)
  `);

  // 1. machines: 3,000 rows (half active, half soft-deleted, wide executors), 3 active with executors->'ownUsage' at the end.
  await db.execute(sql`
    INSERT INTO machines (id, org_id, name, executors, deleted_at)
    SELECT
      gen_random_uuid(),
      (${orgArray})[1 + (i % 25)],
      'mac-' || i,
      CASE
        WHEN i >= 2999 THEN '{"ownUsage":{"codex":{"at":"2026-12-26T00:00:00Z"}}}'::jsonb
        ELSE jsonb_build_object('pad', repeat('x', 500))
      END,
      CASE WHEN i <= 1500 THEN now() - interval '1 day' ELSE NULL END
    FROM generate_series(1, 3000) AS g(i)
  `);
  await db.execute(sql`
    INSERT INTO machines (id, org_id, name, executors)
    VALUES (
      ${targetMachineId}::uuid,
      ${targetOrgId}::uuid,
      'mac-target',
      '{"ownUsage":{"claude_code":{"at":"2026-12-26T00:00:00Z","limited":true}}}'::jsonb
    )
  `);

  // 2. agent_runs: 3,000 rows in targetOrgId; 250 waiting_input (mostly machine_offline), only 3 with plan_limit/usage_pause at the end.
  await db.execute(sql`
    INSERT INTO agent_runs (id, org_id, agent_id, channel_id, thread_root_id, trigger_message_id, trigger, hop, status, transcript)
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      ${targetAgentId}::uuid,
      ${targetChannelId}::uuid,
      gen_random_uuid(),
      gen_random_uuid(),
      'mention',
      1,
      CASE WHEN i >= 2750 THEN 'waiting_input'::agent_run_status ELSE 'done'::agent_run_status END,
      CASE
        WHEN i >= 2999 THEN '{"waitingForBrain":{"code":"usage_pause","kind":"claude_code"}}'::jsonb
        WHEN i >= 2750 THEN jsonb_build_object('waitingForBrain', jsonb_build_object('code', 'machine_offline'), 'pad', repeat('x', 400))
        ELSE jsonb_build_object('pad', repeat('x', 300))
      END
    FROM generate_series(1, 3000) AS g(i)
  `);
  await db.execute(sql`
    INSERT INTO agent_runs (id, org_id, agent_id, channel_id, thread_root_id, trigger_message_id, trigger, hop, status, transcript)
    VALUES (
      ${targetRunId}::uuid,
      ${targetOrgId}::uuid,
      ${targetAgentId}::uuid,
      ${targetChannelId}::uuid,
      gen_random_uuid(),
      gen_random_uuid(),
      'mention',
      1,
      'waiting_input',
      '{"waitingForBrain":{"code":"plan_limit","kind":"claude_code"}}'::jsonb
    )
  `);

  // 3. agent_run_steps: 3,100 steps on targetRunId: 2,498 context + 600 tool_result (1 reach at end) + 1 steered at end.
  await db.execute(sql`
    INSERT INTO agent_run_steps (id, org_id, run_id, seq, kind, data)
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      ${targetRunId}::uuid,
      i,
      CASE
        WHEN i <= 2498 THEN 'context'::agent_run_step_kind
        WHEN i <= 3099 THEN 'tool_result'::agent_run_step_kind
        ELSE 'context'::agent_run_step_kind
      END,
      CASE
        WHEN i = 3099 THEN '{"data":{"reach":{"agentId":"00000000-0000-0000-0000-000000000001"}}}'::jsonb
        WHEN i = 3100 THEN '{"steeredMessageIds":["00000000-0000-0000-0000-000000000002"]}'::jsonb
        WHEN i > 2498 THEN jsonb_build_object('data', jsonb_build_object('output', repeat('r', 1200)))
        ELSE jsonb_build_object('memoryItems', '[]'::jsonb, 'pad', repeat('c', 400))
      END
    FROM generate_series(1, 3100) AS g(i)
  `);

  // 4. messages: 3,000 rows in targetOrgId; steeredRunIds and pending follow_up placed at the very end so Seq Scan reads all pages.
  await db.execute(sql`
    INSERT INTO messages (id, created_at, org_id, channel_id, author_type, body, meta)
    SELECT
      gen_random_uuid(),
      now() - ((3001 - i) || ' seconds')::interval,
      ${targetOrgId}::uuid,
      CASE WHEN i = 3000 THEN ${targetChannelId}::uuid ELSE (${otherChannelArray})[1 + (i % 39)] END,
      'person'::author_type,
      'msg ' || i || ' ' || repeat('m', 250),
      CASE
        WHEN i = 3000 THEN jsonb_build_object('steeredRunIds', jsonb_build_array(${targetRunId}::text))
        WHEN i = 2999 THEN '{"notice":{"kind":"follow_up","refs":{"state":"pending"}}}'::jsonb
        WHEN i >= 2950 THEN '{"notice":{"kind":"follow_up","refs":{"state":"done"}}}'::jsonb
        ELSE '{}'::jsonb
      END
    FROM generate_series(1, 3000) AS g(i)
  `);

  // 5. context_items: 3,000 rows in targetOrgId with target subsets placed at the very end:
  //    - 1..1000: active notes (non-howto), 1001..1600: active facts on targetAgentId,
  //    - 1601..2200: active rules on other agents or agent-authored (so org_id+kind+status index is noisy),
  //    - 2201..2991: channel-scoped preferences/rules,
  //    - 2992..2994: active howto notes, 2995..2997: agent person rules, 2998..3000: team-wide person rules.
  await db.execute(sql`
    INSERT INTO context_items (
      id, org_id, kind, scope_type, agent_id, subject_key, content, channel_ids, status, superseded_by, created_by_kind, created_at
    )
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      CASE
        WHEN i <= 1000 THEN 'note'::context_kind
        WHEN i <= 1600 THEN 'fact'::context_kind
        WHEN i <= 2200 THEN 'rule'::context_kind
        WHEN i <= 2991 THEN 'preference'::context_kind
        WHEN i <= 2994 THEN 'note'::context_kind
        ELSE 'rule'::context_kind
      END,
      'org',
      CASE
        WHEN i <= 1600 THEN ${targetAgentId}::uuid
        WHEN i <= 2200 THEN (${otherAgentArray})[1 + (i % 29)]
        WHEN i BETWEEN 2995 AND 2997 THEN ${targetAgentId}::uuid
        ELSE NULL
      END,
      CASE
        WHEN i BETWEEN 2992 AND 2994 THEN 'howto deploy release ' || i
        ELSE 'subject ' || i
      END,
      'content ' || i || ' ' || repeat('x', 200),
      CASE
        WHEN i BETWEEN 2201 AND 2991 THEN ARRAY[${targetChannelId}::uuid]
        ELSE '{}'::uuid[]
      END,
      'active'::context_status,
      NULL,
      CASE WHEN i >= 2995 THEN 'person' ELSE 'job' END,
      now() - ((3001 - i) || ' minutes')::interval
    FROM generate_series(1, 3000) AS g(i)
  `);

  // 6. approvals: 3,000 rows in targetOrgId:
  //    - 1..1000: approved + already executed with past run_at (so routine_id/run_at index is noisy)
  //    - 1001..2000: pending + already reminded
  //    - 2001..2994: approved + executed + null run_at
  //    - 2995..2997: pending + unreminded + >24h old
  //    - 2998..3000: approved + unexecuted + overdue run_at (also the 3 rows in targetChannelId)
  await db.execute(sql`
    INSERT INTO approvals (
      id, org_id, agent_id, channel_id, thread_root_id, tool_use_id, tool, scope, params, action_hash, title,
      status, expires_at, reminded_at, executed_at, run_at, created_at
    )
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      ${targetAgentId}::uuid,
      CASE WHEN i >= 2998 THEN ${targetChannelId}::uuid ELSE (${otherChannelArray})[1 + (i % 39)] END,
      gen_random_uuid(),
      'tu-' || i,
      'github_merge',
      'github:pr.merge',
      jsonb_build_object('pad', repeat('a', 150)),
      'hash-' || i,
      'Approve ' || i,
      CASE
        WHEN i BETWEEN 1001 AND 2000 OR i BETWEEN 2995 AND 2997 THEN 'pending'::approval_status
        ELSE 'approved'::approval_status
      END,
      now() + interval '1 day',
      CASE
        WHEN i BETWEEN 2995 AND 2997 THEN NULL
        ELSE now() - interval '1 hour'
      END,
      CASE
        WHEN i BETWEEN 1001 AND 2000 OR i >= 2995 THEN NULL
        ELSE now() - interval '1 hour'
      END,
      CASE
        WHEN i <= 1000 THEN now() - interval '2 hours'
        WHEN i >= 2998 THEN now() - interval '2 hours'
        ELSE NULL
      END,
      CASE
        WHEN i BETWEEN 2995 AND 2997 THEN now() - interval '48 hours'
        ELSE now() - ((3001 - i) || ' minutes')::interval
      END
    FROM generate_series(1, 3000) AS g(i)
  `);

  // 7. verifications: 2,400 email-verify + 596 live ws-ticket + 4 expired ws-ticket at the end.
  await db.execute(sql`
    INSERT INTO verifications (id, identifier, value, expires_at)
    SELECT
      'ver-' || i,
      CASE WHEN i > 2400 THEN 'ws-ticket:' || i ELSE 'email-verify:' || i || ':' || repeat('v', 40) END,
      repeat('v', 160),
      CASE WHEN i >= 2997 THEN now() - interval '10 minutes' ELSE now() + interval '1 day' END
    FROM generate_series(1, 3000) AS g(i)
  `);

  // 8. artifacts: multi-tenant across 25 orgs: 800 file-channel + 1,600 normal artifacts in other orgs,
  //    plus 200 normal + 3 file-channel artifacts in targetOrgId.
  await db.execute(sql`
    INSERT INTO artifacts (
      id, org_id, kind, title, conversation_channel_id, created_by_type, created_by_id, updated_by_type, updated_by_id
    )
    SELECT
      gen_random_uuid(),
      c.org_id,
      'document'::artifact_kind,
      'Other File Doc ' || repeat('d', 120),
      c.id,
      'person',
      ${targetUserId},
      'person',
      ${targetUserId}
    FROM channels c
    WHERE c.org_id <> ${targetOrgId}::uuid
  `);
  await db.execute(sql`
    INSERT INTO artifacts (
      id, org_id, kind, title, conversation_channel_id, created_by_type, created_by_id, updated_by_type, updated_by_id
    )
    SELECT
      gen_random_uuid(),
      CASE WHEN i <= 1600 THEN (${otherOrgArray})[1 + (i % 24)] ELSE ${targetOrgId}::uuid END,
      'document'::artifact_kind,
      'Doc ' || i || ' ' || repeat('d', 120),
      CASE WHEN i >= 1799 THEN (${otherChannelArray})[1801 - i] ELSE NULL END,
      'person',
      ${targetUserId},
      'person',
      ${targetUserId}
    FROM generate_series(1, 1800) AS g(i)
  `);
  await db.execute(sql`
    INSERT INTO artifacts (
      id, org_id, kind, title, conversation_channel_id, created_by_type, created_by_id, updated_by_type, updated_by_id
    )
    VALUES (
      ${targetArtifactId}::uuid, ${targetOrgId}::uuid, 'document', 'Target Artifact', ${targetChannelId}::uuid,
      'person', ${targetUserId}, 'person', ${targetUserId}
    )
  `);

  // 9. routines: 2,500 rows in targetOrgId (mostly schedule or deleted once), only 3 active once routines at the end.
  await db.execute(sql`
    INSERT INTO routines (id, org_id, agent_id, name, prompt, target, trigger_type, deleted_at)
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      ${targetAgentId}::uuid,
      'Routine ' || i,
      'Prompt ' || repeat('p', 150),
      '{"type":"dm"}'::jsonb,
      CASE WHEN i >= 2491 THEN 'once' ELSE 'schedule' END,
      CASE WHEN i BETWEEN 2491 AND 2497 THEN now() - interval '1 day' ELSE NULL END
    FROM generate_series(1, 2500) AS g(i)
  `);

  // 10. whatsapp_accounts, whatsapp_chats, whatsapp_messages.
  await db.execute(sql`
    INSERT INTO whatsapp_accounts (id, org_id, label, instance_id, token_ciphertext, wrapped_data_key, kek_id, hook_hash)
    VALUES (${targetAccountId}::uuid, ${targetOrgId}::uuid, 'Main WA', 'inst-1', 'ct', 'wdk', 'kek', 'hook-1')
  `);
  await db.execute(sql`
    INSERT INTO whatsapp_chats (id, org_id, account_id, jid, member_user_id, notes)
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      ${targetAccountId}::uuid,
      '55119' || lpad(i::text, 8, '0') || '@s.whatsapp.net',
      CASE WHEN i >= 2499 THEN 'u-' || (2501 - i) ELSE NULL END,
      repeat('n', 150)
    FROM generate_series(1, 2500) AS g(i)
  `);
  await db.execute(sql`
    INSERT INTO whatsapp_chats (id, org_id, account_id, jid, member_user_id)
    VALUES (${targetChatId}::uuid, ${targetOrgId}::uuid, ${targetAccountId}::uuid, '5511999990000@s.whatsapp.net', ${targetUserId})
  `);
  await db.execute(sql`
    INSERT INTO whatsapp_messages (
      id, org_id, account_id, chat_id, wa_id, from_me, sender_jid, status, raw, at, created_at
    )
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      ${targetAccountId}::uuid,
      ${targetChatId}::uuid,
      'wa-' || i,
      (i % 2 = 0),
      '5511999990000@s.whatsapp.net',
      'sent',
      CASE
        WHEN i = 3000 THEN '{"portalKey":"pk-target"}'::jsonb
        WHEN i = 2998 THEN '{"portalKey":"pk-other"}'::jsonb
        ELSE jsonb_build_object('pad', repeat('w', 200))
      END,
      now() - ((3001 - i) || ' seconds')::interval,
      now() - ((3001 - i) || ' seconds')::interval
    FROM generate_series(1, 3000) AS g(i)
  `);

  // 11. block_actions: 2,500 rows in targetOrgId (mostly ask_agent), 20 whatsapp_is_me with targetChatId at i = 2500.
  await db.execute(sql`
    INSERT INTO block_actions (id, org_id, artifact_id, act, kind, payload)
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      ${targetArtifactId}::uuid,
      'act-' || i,
      CASE WHEN i >= 2481 THEN 'whatsapp_is_me' ELSE 'ask_agent' END,
      CASE
        WHEN i = 2500 THEN jsonb_build_object('chatId', ${targetChatId}::text)
        WHEN i >= 2481 THEN jsonb_build_object('chatId', gen_random_uuid()::text)
        ELSE jsonb_build_object('text', repeat('b', 180))
      END
    FROM generate_series(1, 2500) AS g(i)
  `);

  // 12. skills & agent_skills: 2,000 non-brand skills + 1 brand skill at the end; 2,500 agent_skills + 2 for targetSkillId at the end.
  await db.execute(sql`
    INSERT INTO skills (id, org_id, slug, name, description, body, metadata, source)
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      'skill-' || i,
      'Skill ' || i,
      'Desc ' || i,
      repeat('s', 200),
      '{}'::jsonb,
      'manual'
    FROM generate_series(1, 2000) AS g(i)
  `);
  await db.execute(sql`
    INSERT INTO skills (id, org_id, slug, name, description, body, metadata, source)
    VALUES (
      ${targetSkillId}::uuid, ${targetOrgId}::uuid, 'brand-main', 'Brand', 'Brand guidelines', 'Body',
      '{"brand":"true"}'::jsonb, 'manual'
    )
  `);
  const skillRows = rowsOf<{ id: string }>(
    await db.execute(
      sql`SELECT id FROM skills WHERE org_id = ${targetOrgId}::uuid AND id <> ${targetSkillId}::uuid LIMIT 100`,
    ),
  );
  const otherSkillIds = skillRows.map((r) => r.id);
  const otherSkillArray = sql`ARRAY[${sql.join(
    otherSkillIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]`;
  await db.execute(sql`
    INSERT INTO agent_skills (id, org_id, agent_id, skill_id, enabled)
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      (${otherAgentArray})[1 + ((i - 1) / 100)],
      (${otherSkillArray})[1 + ((i - 1) % 100)],
      true
    FROM generate_series(1, 2500) AS g(i)
    ON CONFLICT DO NOTHING
  `);
  await db.execute(sql`
    INSERT INTO agent_skills (id, org_id, agent_id, skill_id, enabled)
    VALUES
      (gen_random_uuid(), ${targetOrgId}::uuid, ${targetAgentId}::uuid, ${targetSkillId}::uuid, true),
      (gen_random_uuid(), ${targetOrgId}::uuid, (${otherAgentArray})[1], ${targetSkillId}::uuid, true)
  `);

  // 13. mail_accounts: 2,500 rows across orgs; 5 active composio & 2 targetConnId rows placed at the very end.
  await db.execute(sql`
    INSERT INTO mail_accounts (id, org_id, provider, via, address, label, connector_connection_id, revoked_at)
    SELECT
      gen_random_uuid(),
      (${orgArray})[1 + (i % 25)],
      'imap',
      CASE WHEN i >= 2496 THEN 'composio' WHEN i >= 2494 THEN 'google' ELSE 'imap' END,
      'mail-' || i || '@example.test',
      repeat('m', 120),
      CASE WHEN i IN (2494, 2495) THEN ${targetConnId}::uuid ELSE NULL END,
      CASE WHEN i < 2400 AND i % 3 = 0 THEN now() - interval '1 day' ELSE NULL END
    FROM generate_series(1, 2500) AS g(i)
  `);

  // 14. marketplace_feed_remote: 2,500 rows (2,460 unlisted = true, 40 unlisted = false at the end).
  await db.execute(sql`
    INSERT INTO marketplace_feed_remote (
      id, kind, slug, name, description, payload, version, release_hash, published_at, unlisted
    )
    SELECT
      gen_random_uuid(),
      'skill',
      'remote-' || i,
      'Remote ' || i,
      repeat('f', 200),
      '{}'::jsonb,
      1,
      'rh-' || i,
      now() - ((2501 - i) || ' minutes')::interval,
      (i <= 2460)
    FROM generate_series(1, 2500) AS g(i)
  `);

  // 15. approval_rules: 2,500 rows in targetOrgId; 2 with action = 'google-doc:doc-target' at the end.
  await db.execute(sql`
    INSERT INTO approval_rules (id, org_id, agent_id, tool, action, created_at)
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      CASE WHEN i >= 2499 THEN (${otherAgentArray})[2501 - i] ELSE (${otherAgentArray})[1 + (i % 29)] END,
      'google_docs_edit',
      CASE WHEN i >= 2499 THEN 'google-doc:doc-target' ELSE 'action-' || i || '-' || repeat('x', 80) END,
      now() - ((2501 - i) || ' seconds')::interval
    FROM generate_series(1, 2500) AS g(i)
  `);

  // 16. agent_scopes: multi-tenant across 25 orgs: 3,200 connection-scoped rows in other orgs + 200 rows in targetOrgId
  //     (mostly builtin, 3 with scope='database:query', 3 with targetConnId at the end).
  const otherOrgAgentOrgIds = otherOrgAgents.map((a) => a.org_id);
  const otherOrgAgentIds = otherOrgAgents.map((a) => a.id);
  await db.execute(sql`
    INSERT INTO agent_scopes (id, org_id, agent_id, connection_id, scope)
    SELECT
      gen_random_uuid(),
      (ARRAY[${sql.join(
        otherOrgAgentOrgIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}])[1 + (i % ${otherOrgAgents.length})],
      (ARRAY[${sql.join(
        otherOrgAgentIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}])[1 + (i % ${otherOrgAgents.length})],
      gen_random_uuid(),
      'other:scope-' || i || ':' || repeat('s', 40)
    FROM generate_series(1, 3200) AS g(i)
  `);
  await db.execute(sql`
    INSERT INTO agent_scopes (id, org_id, agent_id, connection_id, scope)
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      CASE WHEN i >= 195 THEN (${otherAgentArray})[201 - i] ELSE (${otherAgentArray})[1 + (i % 29)] END,
      CASE WHEN i >= 198 THEN ${targetConnId}::uuid ELSE NULL END,
      CASE
        WHEN i BETWEEN 195 AND 197 THEN 'database:query'
        WHEN i >= 198 THEN 'google:scope-' || i
        ELSE 'scope:' || i || ':' || repeat('s', 60)
      END
    FROM generate_series(1, 200) AS g(i)
  `);

  // 17. notifications: 3,000 open rows in targetOrgId for targetUserId; 3 matching targetChannelId & targetAgentId at the end.
  await db.execute(sql`
    INSERT INTO notifications (id, org_id, user_id, kind, waiting, group_key, actors, source, done_at)
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      ${targetUserId},
      'approval',
      true,
      'gk-' || i,
      CASE
        WHEN i >= 2998 THEN jsonb_build_array(jsonb_build_object('type', 'agent', 'id', ${targetAgentId}::text))
        ELSE jsonb_build_array(jsonb_build_object('type', 'user', 'id', 'u-' || (1 + (i % 99))))
      END,
      CASE
        WHEN i >= 2998 THEN jsonb_build_object('channelId', ${targetChannelId}::text)
        ELSE jsonb_build_object('channelId', (${otherChannelArray})[1 + (i % 39)]::text, 'pad', repeat('n', 120))
      END,
      NULL
    FROM generate_series(1, 3000) AS g(i)
  `);

  // 18. usage_records: 3,000 rows in targetOrgId; 2 referencing targetCredentialId at the end.
  await db.execute(sql`
    INSERT INTO usage_records (
      id, org_id, agent_id, credential_id, provider, model, requested_model, input_tokens, output_tokens, cost_nano_usd
    )
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      ${targetAgentId}::uuid,
      CASE WHEN i >= 2999 THEN ${targetCredentialId}::uuid ELSE NULL END,
      'anthropic',
      'claude-sonnet-4-5',
      'claude-sonnet-4-5',
      100,
      50,
      1000
    FROM generate_series(1, 3000) AS g(i)
  `);

  // 19. message_reactions: 1,800 user reactions + 1,198 other-agent reactions + 2 for targetAgentId at the end.
  await db.execute(sql`
    INSERT INTO message_reactions (org_id, message_id, user_id, agent_id, reaction)
    SELECT
      ${targetOrgId}::uuid,
      gen_random_uuid(),
      CASE WHEN i <= 1800 THEN 'u-' || (1 + (i % 99)) ELSE NULL END,
      CASE
        WHEN i <= 1800 THEN NULL
        WHEN i >= 2999 THEN ${targetAgentId}::uuid
        ELSE (${otherAgentArray})[1 + (i % 29)]
      END,
      '+1'
    FROM generate_series(1, 3000) AS g(i)
  `);

  // 20. agent_work_events: 3,000 rows spread across all 25 orgs; 2 for targetAgentId at the end.
  await db.execute(sql`
    INSERT INTO agent_work_events (id, org_id, agent_id, run_id, seq, type, payload)
    SELECT
      gen_random_uuid(),
      CASE
        WHEN i >= 2999 THEN ${targetOrgId}::uuid
        ELSE (ARRAY[${sql.join(
          otherOrgAgentOrgIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )}])[1 + (i % ${otherOrgAgents.length})]
      END,
      CASE
        WHEN i >= 2999 THEN ${targetAgentId}::uuid
        ELSE (ARRAY[${sql.join(
          otherOrgAgentIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )}])[1 + (i % ${otherOrgAgents.length})]
      END,
      gen_random_uuid(),
      i,
      'turn_started',
      jsonb_build_object('pad', repeat('e', 140))
    FROM generate_series(1, 3000) AS g(i)
  `);

  // 21. machine_holds: 2,500 rows (1,897 ended, 600 active future holds, 3 active expired holds at the end).
  await db.execute(sql`
    INSERT INTO machine_holds (id, org_id, agent_id, machine_id, what, why, until, ended_at)
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      ${targetAgentId}::uuid,
      ${targetMachineId}::uuid,
      'Hold ' || i || ' ' || repeat('h', 120),
      'Background service',
      CASE
        WHEN i >= 2498 THEN now() - interval '10 minutes'
        WHEN i >= 1898 THEN now() + interval '1 day'
        ELSE now() - interval '2 days'
      END,
      CASE
        WHEN i >= 1898 THEN NULL
        ELSE now() - interval '1 day'
      END
    FROM generate_series(1, 2500) AS g(i)
  `);

  return {
    targetOrgId,
    targetUserId,
    targetAgentId,
    targetChannelId,
    targetRunId,
    targetAccountId,
    targetChatId,
    targetConnId,
    targetSkillId,
    targetCredentialId,
  };
}

interface BenchCase {
  label: string;
  table: string;
  expectedIndex: AddedIndex;
  query: ReturnType<typeof sql>;
  mutate?: boolean;
}

function buildCases(ids: SeedIds): BenchCase[] {
  const actorJson = JSON.stringify([{ type: "agent", id: ids.targetAgentId }]);
  return [
    {
      label: "agent_run_steps steered probe",
      table: "agent_run_steps",
      expectedIndex: "agent_run_steps_org_run_steered_idx",
      query: sql`
        SELECT id FROM agent_run_steps
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND kind = 'context'
          AND data ? 'steeredMessageIds'
        LIMIT 1
      `,
    },
    {
      label: "agent_run_steps refusedReach lookup",
      table: "agent_run_steps",
      expectedIndex: "agent_run_steps_run_reach_idx",
      query: sql`
        SELECT data -> 'data' -> 'reach' ->> 'agentId'
        FROM agent_run_steps
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND run_id = ANY(ARRAY[${ids.targetRunId}::uuid])
          AND kind = 'tool_result'
          AND data -> 'data' ? 'reach'
      `,
    },
    {
      label: "messages steeredRunIds probe",
      table: "messages",
      expectedIndex: "messages_org_steered_idx",
      query: sql`
        SELECT id FROM messages
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND meta ? 'steeredRunIds'
        LIMIT 1
      `,
    },
    {
      label: "messages pending follow_up probe",
      table: "messages",
      expectedIndex: "messages_org_pending_follow_up_idx",
      query: sql`
        SELECT id FROM messages
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND deleted_at IS NULL
          AND (meta->'notice'->>'kind') = 'follow_up'
          AND (meta->'notice'->'refs'->>'state') = 'pending'
        LIMIT 1
      `,
    },
    {
      label: "context_items team-wide prompt memories",
      table: "context_items",
      expectedIndex: "context_items_org_team_wide_created_idx",
      query: sql`
        SELECT id, content FROM context_items
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND status = 'active'
          AND superseded_by IS NULL
          AND agent_id IS NULL
          AND created_by_kind = 'person'
          AND kind IN ('rule', 'preference')
          AND channel_ids = '{}'
        ORDER BY created_at ASC
        LIMIT 60
      `,
    },
    {
      label: "context_items agent person rules",
      table: "context_items",
      expectedIndex: "context_items_org_agent_person_rules_idx",
      query: sql`
        SELECT id, content FROM context_items
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND agent_id = ${ids.targetAgentId}::uuid
          AND status = 'active'
          AND superseded_by IS NULL
          AND kind = 'rule'
          AND created_by_kind = 'person'
        ORDER BY created_at DESC, id DESC
        LIMIT 20
      `,
    },
    {
      label: "context_items howto presence probe",
      table: "context_items",
      expectedIndex: "context_items_org_howto_idx",
      query: sql`
        SELECT id FROM context_items
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND status = 'active'
          AND kind = 'note'
          AND 'howto' = ANY(string_to_array(subject_key, ' '))
        LIMIT 1
      `,
    },
    {
      label: "approvals expire approved ahead (run_at)",
      table: "approvals",
      expectedIndex: "approvals_approved_run_at_idx",
      mutate: true,
      query: sql`
        UPDATE approvals SET status = 'expired'
        WHERE status = 'approved'
          AND executed_at IS NULL
          AND run_at < now()
      `,
    },
    {
      label: "approvals pending unreminded digest sweep",
      table: "approvals",
      expectedIndex: "approvals_pending_unreminded_created_idx",
      query: sql`
        SELECT id FROM approvals
        WHERE status = 'pending'
          AND reminded_at IS NULL
          AND created_at < now() - interval '24 hours'
        LIMIT 500
      `,
    },
    {
      label: "approvals channel timeline lookup",
      table: "approvals",
      expectedIndex: "approvals_org_channel_created_idx",
      query: sql`
        SELECT id FROM approvals
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND channel_id = ${ids.targetChannelId}::uuid
        ORDER BY created_at DESC
        LIMIT 20
      `,
    },
    {
      label: "verifications prefix LIKE + expires_at sweep",
      table: "verifications",
      expectedIndex: "verifications_identifier_pattern_expires_idx",
      mutate: true,
      query: sql`
        DELETE FROM verifications
        WHERE identifier LIKE 'ws-ticket:%'
          AND expires_at < now()
      `,
    },
    {
      label: "artifacts with file conversation channel",
      table: "artifacts",
      expectedIndex: "artifacts_org_file_channel_idx",
      query: sql`
        SELECT id, conversation_channel_id FROM artifacts
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND conversation_channel_id IS NOT NULL
      `,
    },
    {
      label: "routines active once lookup",
      table: "routines",
      expectedIndex: "routines_org_once_active_idx",
      query: sql`
        SELECT id FROM routines
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND trigger_type = 'once'
          AND deleted_at IS NULL
      `,
    },
    {
      label: "whatsapp_messages portalKey dedupe",
      table: "whatsapp_messages",
      expectedIndex: "whatsapp_messages_portal_key_idx",
      query: sql`
        SELECT id FROM whatsapp_messages
        WHERE account_id = ${ids.targetAccountId}::uuid
          AND from_me = true
          AND (raw->>'portalKey') = 'pk-target'
          AND created_at > now() - interval '7 days'
        ORDER BY created_at DESC
        LIMIT 1
      `,
    },
    {
      label: "block_actions whatsapp_is_me chat lookup",
      table: "block_actions",
      expectedIndex: "block_actions_whatsapp_is_me_idx",
      query: sql`
        SELECT id FROM block_actions
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND kind = 'whatsapp_is_me'
          AND (payload->>'chatId') = ${ids.targetChatId}::text
        LIMIT 1
      `,
    },
    {
      label: "whatsapp_chats account + member lookup",
      table: "whatsapp_chats",
      expectedIndex: "whatsapp_chats_account_member_idx",
      query: sql`
        SELECT id FROM whatsapp_chats
        WHERE account_id = ${ids.targetAccountId}::uuid
          AND member_user_id = ${ids.targetUserId}
        LIMIT 1
      `,
    },
    {
      label: "skills org brand lookup",
      table: "skills",
      expectedIndex: "skills_org_brand_idx",
      query: sql`
        SELECT id FROM skills
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND owner_user_id IS NULL
          AND deleted_at IS NULL
          AND (metadata->>'brand') = 'true'
        LIMIT 1
      `,
    },
    {
      label: "mail_accounts active via sweep",
      table: "mail_accounts",
      expectedIndex: "mail_accounts_active_via_idx",
      query: sql`
        SELECT org_id, address FROM mail_accounts
        WHERE via = 'composio'
          AND revoked_at IS NULL
      `,
    },
    {
      label: "mail_accounts connector_connection_id lookup",
      table: "mail_accounts",
      expectedIndex: "mail_accounts_connector_conn_idx",
      query: sql`
        SELECT id FROM mail_accounts
        WHERE connector_connection_id = ${ids.targetConnId}::uuid
          AND revoked_at IS NULL
      `,
    },
    {
      label: "agent_skills skill_id reverse lookup",
      table: "agent_skills",
      expectedIndex: "agent_skills_skill_id_idx",
      query: sql`
        SELECT agent_id FROM agent_skills
        WHERE skill_id = ${ids.targetSkillId}::uuid
          AND enabled = true
        LIMIT 1
      `,
    },
    {
      label: "marketplace_feed_remote listed catalog order",
      table: "marketplace_feed_remote",
      expectedIndex: "marketplace_feed_remote_listed_pub_idx",
      query: sql`
        SELECT id, slug FROM marketplace_feed_remote
        WHERE unlisted = false
        ORDER BY published_at DESC
      `,
    },
    {
      label: "approval_rules org + action delete",
      table: "approval_rules",
      expectedIndex: "approval_rules_org_action_created_idx",
      mutate: true,
      query: sql`
        DELETE FROM approval_rules
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND action = 'google-doc:doc-target'
      `,
    },
    {
      label: "agent_scopes org + scope lookup",
      table: "agent_scopes",
      expectedIndex: "agent_scopes_org_scope_idx",
      query: sql`
        SELECT agent_id, connection_id FROM agent_scopes
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND scope = 'database:query'
      `,
    },
    {
      label: "agent_scopes org + connection_id scoped listing",
      table: "agent_scopes",
      expectedIndex: "agent_scopes_org_conn_idx",
      query: sql`
        SELECT agent_id, connection_id FROM agent_scopes
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND connection_id IS NOT NULL
      `,
    },
    {
      label: "notifications org + source.channelId + user_id resolve",
      table: "notifications",
      expectedIndex: "notifications_org_channel_user_idx",
      mutate: true,
      query: sql`
        UPDATE notifications SET done_at = now()
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND done_at IS NULL
          AND user_id = ${ids.targetUserId}
          AND (source->>'channelId') = ${ids.targetChannelId}::text
      `,
    },
    {
      label: "notifications active actors jsonb_path_ops @>",
      table: "notifications",
      expectedIndex: "notifications_active_actors_gin_idx",
      query: sql`
        SELECT DISTINCT group_key FROM notifications
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND done_at IS NULL
          AND waiting = true
          AND actors @> ${actorJson}::jsonb
      `,
    },
    {
      label: "usage_records credential_id FK cascade lookup",
      table: "usage_records",
      expectedIndex: "usage_records_credential_id_idx",
      query: sql`
        SELECT id FROM usage_records
        WHERE credential_id = ${ids.targetCredentialId}::uuid
      `,
    },
    {
      label: "message_reactions agent_id FK cascade lookup",
      table: "message_reactions",
      expectedIndex: "message_reactions_agent_id_idx",
      query: sql`
        SELECT message_id FROM message_reactions
        WHERE agent_id = ${ids.targetAgentId}::uuid
      `,
    },
    {
      label: "agent_work_events agent_id FK cascade lookup",
      table: "agent_work_events",
      expectedIndex: "agent_work_events_agent_id_idx",
      query: sql`
        SELECT id FROM agent_work_events
        WHERE agent_id = ${ids.targetAgentId}::uuid
      `,
    },
    {
      label: "machine_holds active until expiry sweep",
      table: "machine_holds",
      expectedIndex: "machine_holds_active_until_idx",
      query: sql`
        SELECT id FROM machine_holds
        WHERE ended_at IS NULL
          AND until IS NOT NULL
          AND until <= now()
      `,
    },
    {
      label: "machines ownUsage active scan",
      table: "machines",
      expectedIndex: "machines_own_usage_idx",
      query: sql`
        SELECT id, org_id, executors FROM machines
        WHERE deleted_at IS NULL
          AND (executors->'ownUsage') IS NOT NULL
      `,
    },
    {
      label: "agent_runs waiting brain limit lookup",
      table: "agent_runs",
      expectedIndex: "agent_runs_waiting_brain_limit_idx",
      query: sql`
        SELECT id FROM agent_runs
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND status = 'waiting_input'
          AND (transcript->'waitingForBrain'->>'code') IN ('plan_limit', 'usage_pause')
        LIMIT 100
      `,
    },
  ];
}

let db: Database;
let close: () => Promise<void>;
let cases: BenchCase[];
const beforeResults = new Map<string, ExplainMetrics>();
const afterResults = new Map<string, ExplainMetrics>();
const childToParentIndex = new Map<string, string>();

beforeAll(async () => {
  ({ db, close } = await createTestDatabase());
  const ids = await seedDataset(db);
  cases = buildCases(ids);

  // Measure BEFORE: drop all 32 new indexes and analyze every table.
  for (const name of ADDED_INDEXES) {
    await db.execute(sql.raw(`DROP INDEX IF EXISTS "${name}"`));
  }
  await analyzeAll(db);
  for (const c of cases) {
    beforeResults.set(c.label, await explainMedian(db, c.query, { mutate: c.mutate }));
  }

  // Measure AFTER: install all 32 indexes via EXTRA_COLUMNS statements and analyze all tables.
  for (const stmt of INDEX_STATEMENTS) {
    await db.execute(sql.raw(stmt));
  }
  await analyzeAll(db);

  // Map partitioned child index names back to their parent index name via pg_inherits.
  const inherited = rowsOf<{ parent: string; child: string }>(
    await db.execute(sql`
      select p.relname as parent, c.relname as child
      from pg_inherits i
      join pg_class c on c.oid = i.inhrelid
      join pg_class p on p.oid = i.inhparent
      where p.relname = any(array[${sql.join(
        ADDED_INDEXES.map((n) => sql`${n}`),
        sql`, `,
      )}]::text[])`),
  );
  for (const row of inherited) childToParentIndex.set(row.child, row.parent);

  for (const c of cases) {
    afterResults.set(c.label, await explainMedian(db, c.query, { mutate: c.mutate }));
  }

  if (process.env.PRINT_PERF_TABLE === "1") {
    const lines = [
      "| # | Query | BEFORE (ms / bufs) | AFTER (ms / bufs) | Time Speedup | Buffer Reduction | Index Chosen |",
      "|---:|---|---:|---:|---:|---:|---|",
    ];
    cases.forEach((c, idx) => {
      const b = beforeResults.get(c.label);
      const a = afterResults.get(c.label);
      if (!b || !a) return;
      const timeRatio = a.execMs > 0 ? b.execMs / a.execMs : 0;
      const bufRatio = a.buffers > 0 ? b.buffers / a.buffers : 0;
      const canonical = a.indexesUsed.map((name) => childToParentIndex.get(name) ?? name);
      lines.push(
        `| ${idx + 1} | ${c.label} | ${b.execMs.toFixed(3)}ms / ${b.buffers} | ${a.execMs.toFixed(3)}ms / ${a.buffers} | ${timeRatio.toFixed(1)}x | ${bufRatio.toFixed(1)}x | \`${[...new Set(canonical)].join("`, `")}\` |`,
      );
    });
    console.log(`\n${lines.join("\n")}\n`);
  }
}, 120_000);

afterAll(async () => {
  await close?.();
});

describe("partial, probe, expression, GIN, and FK cascade indexes", () => {
  test("all 32 indexes exist in pg_indexes, propagate to new message partitions, and use immutable expressions", async () => {
    const rows = rowsOf<{ indexname: string; indexdef: string }>(
      await db.execute(sql`
        select indexname, indexdef from pg_indexes
        where schemaname = 'public'
          and indexname = any(array[${sql.join(
            ADDED_INDEXES.map((n) => sql`${n}`),
            sql`, `,
          )}]::text[])
        order by indexname`),
    );
    expect(rows.map((r) => r.indexname)).toEqual([...ADDED_INDEXES].sort());

    // Confirm PostgreSQL marks predicate functions immutable (matches PG 18 requirements).
    const procs = rowsOf<{ proname: string; provolatile: string }>(
      await db.execute(sql`
        select proname, provolatile::text from pg_proc
        where proname in ('string_to_array', 'jsonb_exists', 'jsonb_object_field', 'jsonb_object_field_text')
          and pronamespace = 'pg_catalog'::regnamespace`),
    );
    expect(procs.length).toBeGreaterThanOrEqual(4);
    for (const p of procs) {
      expect(p.provolatile).toBe("i");
    }

    // Confirm partitioned messages indexes propagate to newly created monthly partitions.
    const added = await ensureMessagePartitions(db, 3);
    expect(added).toBe(1);
    const partIndexes = rowsOf<{ relname: string }>(
      await db.execute(sql`
        select c.relname from pg_inherits i
        join pg_class c on c.oid = i.inhrelid
        join pg_class p on p.oid = i.inhparent
        where p.relname in ('messages_org_steered_idx', 'messages_org_pending_follow_up_idx')`),
    );
    // 5 partitions (default + current + 3 ahead) x 2 partitioned indexes = 10 child indexes.
    expect(partIndexes.length).toBe(10);
  });

  test("every single one of the 32 indexes is chosen by the planner with reduced buffers", () => {
    const verifiedIndexes = new Set<string>();
    for (const c of cases) {
      const before = beforeResults.get(c.label);
      const after = afterResults.get(c.label);
      expect(before).toBeDefined();
      expect(after).toBeDefined();
      if (!before || !after) continue;

      const canonicalIndexes = after.indexesUsed.map((idx) => childToParentIndex.get(idx) ?? idx);
      expect(
        canonicalIndexes,
        `[${c.label}] expected planner to choose ${c.expectedIndex}, got [${canonicalIndexes.join(", ")}] (nodes: ${after.nodeTypes.join(", ")})`,
      ).toContain(c.expectedIndex);
      verifiedIndexes.add(c.expectedIndex);

      const usesIndexNode = after.nodeTypes.some((t) =>
        ["Index Scan", "Index Only Scan", "Bitmap Index Scan"].includes(t),
      );
      expect(usesIndexNode, `[${c.label}] expected an index scan node, got [${after.nodeTypes.join(", ")}]`).toBe(true);

      expect(after.seqScanTables, `[${c.label}] unexpected Seq Scan on ${c.table} after indexing`).not.toContain(
        c.table,
      );

      expect(
        after.buffers,
        `[${c.label}] expected fewer buffers after (${after.buffers}) than before (${before.buffers})`,
      ).toBeLessThan(before.buffers);
    }

    expect([...verifiedIndexes].sort()).toEqual([...ADDED_INDEXES].sort());
  });
});
