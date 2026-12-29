import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type Database, EXTRA_COLUMNS, rowsOf, sql } from "../src";
import { createTestDatabase } from "./pglite";

const ADDED_INDEXES = [
  "wallet_relay_phone_calls_ended_at_idx",
  "wallet_relay_holds_expires_at_idx",
  "wallet_relay_phone_verifications_created_at_idx",
  "app_tokens_expires_at_idx",
  "app_tokens_revoked_at_idx",
  "mail_accounts_external_account_idx",
  "wallet_relay_phone_calls_open_created_idx",
  "verifications_expires_at_idx",
  "organization_join_requests_decided_at_idx",
  "organization_join_requests_pending_expires_idx",
  "machine_accounts_active_usage_idx",
  "mail_watches_external_trigger_idx",
  "issue_activity_org_agent_asked_msg_idx",
  "app_grants_revoked_at_idx",
  "wallet_relay_sessions_live_heartbeat_idx",
  "meeting_utterances_turn_kind_idx",
  "video_review_versions_org_artifact_idx",
  "vault_uses_org_run_idx",
  "meeting_usage_org_session_idx",
  "users_deletion_due_idx",
  "mission_events_mission_kind_created_idx",
  "organizations_reset_requested_idx",
  "organizations_deletion_due_idx",
  "mail_watches_poll_due_idx",
  "machine_accounts_id_idx",
  "portal_post_files_org_size_idx",
  "marketplace_installs_item_key_idx",
  "routines_ronda_org_agent_user_idx",
  "approvals_org_pending_thread_idx",
  "agent_questions_org_open_thread_idx",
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
  "Heap Fetches"?: number;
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
  heapFetches: number | null;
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
  const indexOnlyNode = nodes.find((n) => n["Node Type"] === "Index Only Scan");
  const buffers = (root.Plan["Shared Hit Blocks"] ?? 0) + (root.Plan["Shared Read Blocks"] ?? 0);
  return {
    execMs: root["Execution Time"],
    buffers,
    indexesUsed,
    nodeTypes,
    seqScanTables,
    heapFetches: indexOnlyNode?.["Heap Fetches"] ?? null,
  };
}

async function explainMedian(
  db: Database,
  query: ReturnType<typeof sql>,
  { mutate = false, runs = 3 }: { mutate?: boolean; runs?: number } = {},
): Promise<ExplainMetrics> {
  await explainOnce(db, query, mutate); // warm cache
  const samples: ExplainMetrics[] = [];
  for (let i = 0; i < runs; i++) samples.push(await explainOnce(db, query, mutate));
  samples.sort((a, b) => a.execMs - b.execMs);
  const median = samples[Math.floor(samples.length / 2)];
  if (!median) throw new Error("No EXPLAIN samples collected");
  return median;
}

const TARGET_TABLES = [
  "wallet_relay_phone_calls",
  "wallet_relay_holds",
  "wallet_relay_phone_verifications",
  "app_tokens",
  "app_grants",
  "mail_accounts",
  "verifications",
  "organization_join_requests",
  "machine_accounts",
  "mail_watches",
  "issue_activity",
  "wallet_relay_sessions",
  "meeting_utterances",
  "video_review_versions",
  "vault_uses",
  "meeting_usage",
  "users",
  "mission_events",
  "organizations",
  "portal_post_files",
  "marketplace_installs",
  "routines",
  "approvals",
  "agent_questions",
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
  targetAccountId: string;
  targetTurnId: string;
  targetArtifactId: string;
  targetRunId: string;
  targetSessionId: string;
  targetMissionId: string;
  targetApprovalThreadId: string;
  targetQuestionThreadId: string;
}

async function seedDataset(db: Database): Promise<SeedIds> {
  const targetOrgId = randomUUID();
  const targetUserId = "u-target";
  const targetAgentId = randomUUID();
  const targetChannelId = randomUUID();
  const targetMachineId = randomUUID();
  const targetAccountId = randomUUID();
  const targetIssueId = randomUUID();
  const targetMeetingSessionId = randomUUID();
  const targetTurnId = randomUUID();
  const targetArtifactId = randomUUID();
  const targetVaultItemId = randomUUID();
  const targetRunId = randomUUID();
  const targetSessionId = randomUUID();
  const targetMissionId = randomUUID();
  const targetApprovalThreadId = randomUUID();
  const targetQuestionThreadId = randomUUID();

  // 1. organizations: 2,500 normal + 3 overdue resets + 3 overdue deletions (plus targetOrgId).
  await db.execute(sql`
    INSERT INTO organizations (id, name, reset_requested_at, deletion_due_at)
    VALUES (${targetOrgId}::uuid, 'Target Org', NULL, NULL)
  `);
  await db.execute(sql`
    INSERT INTO organizations (id, name, reset_requested_at, deletion_due_at)
    SELECT
      gen_random_uuid(),
      'Org ' || i,
      CASE WHEN i <= 3 THEN now() - interval '2 hours' ELSE NULL END,
      CASE WHEN i BETWEEN 4 AND 6 THEN now() - interval '2 hours' ELSE NULL END
    FROM generate_series(1, 2500) AS g(i)
  `);

  // Grab 50 org IDs (including targetOrgId as index 1) for realistic multi-tenant spread.
  const orgRows = rowsOf<{ id: string }>(
    await db.execute(sql`
      SELECT id FROM organizations
      WHERE id <> ${targetOrgId}::uuid
      LIMIT 49
    `),
  );
  const fiftyOrgs = [targetOrgId, ...orgRows.map((r) => r.id)];

  // 2. users: 2,500 normal + 20 future deletion + 3 overdue deletion (plus targetUserId).
  await db.execute(sql`
    INSERT INTO users (id, name, email, deletion_due_at)
    VALUES (${targetUserId}, 'Target User', 'target@example.test', NULL)
  `);
  await db.execute(sql`
    INSERT INTO users (id, name, email, deletion_due_at)
    SELECT
      'u-' || i,
      'User ' || i,
      'u-' || i || '@example.test',
      CASE
        WHEN i <= 3 THEN now() - interval '2 hours'
        WHEN i <= 23 THEN now() + interval '5 days'
        ELSE NULL
      END
    FROM generate_series(1, 2500) AS g(i)
  `);

  // Base agent, channel, machine, issue, meeting_session, vault_item, mission in targetOrgId.
  await db.execute(sql`
    INSERT INTO agents (id, org_id, name, handle, model)
    VALUES (${targetAgentId}::uuid, ${targetOrgId}::uuid, 'Dev', 'dev', 'claude-sonnet-4-5')
  `);
  await db.execute(sql`
    INSERT INTO channels (id, org_id, name)
    VALUES (${targetChannelId}::uuid, ${targetOrgId}::uuid, 'general')
  `);
  // 50 machines (1 per org across fiftyOrgs) so machine_accounts has realistic multi-tenant cardinality (ndistinct=50).
  await db.execute(sql`
    INSERT INTO machines (id, org_id, name)
    SELECT
      CASE WHEN o.org_id = ${targetOrgId}::uuid THEN ${targetMachineId}::uuid ELSE gen_random_uuid() END,
      o.org_id,
      'mac-' || o.rn
    FROM unnest(ARRAY[${sql.join(
      fiftyOrgs.map((id) => sql`${id}::uuid`),
      sql`, `,
    )}]) WITH ORDINALITY AS o(org_id, rn)
  `);
  await db.execute(sql`
    INSERT INTO issues (id, org_id, number, title, source, created_by_type, created_by_id)
    VALUES (${targetIssueId}::uuid, ${targetOrgId}::uuid, 1, 'Portal task', '{"type":"portal"}'::jsonb, 'person', ${targetUserId})
  `);
  await db.execute(sql`
    INSERT INTO meeting_sessions (
      id, org_id, agent_id, channel_id, platform, url_hash, url_ciphertext, url_wrapped_data_key, url_kek_id, url_label, session_code
    )
    VALUES (
      ${targetMeetingSessionId}::uuid, ${targetOrgId}::uuid, ${targetAgentId}::uuid, ${targetChannelId}::uuid,
      'google_meet', 'hash-1', 'ct', 'wdk', 'kek', 'meet.google.com/abc', 'sc-1'
    )
  `);
  await db.execute(sql`
    INSERT INTO vault_items (id, org_id, kind, title)
    VALUES (${targetVaultItemId}::uuid, ${targetOrgId}::uuid, 'login', 'Example Login')
  `);
  await db.execute(sql`
    INSERT INTO missions (id, org_id, thread_root_id, channel_id, agent_id, title, goal, main_session_id)
    VALUES (
      ${targetMissionId}::uuid, ${targetOrgId}::uuid, gen_random_uuid(), ${targetChannelId}::uuid,
      ${targetAgentId}::uuid, 'Ship feature', 'Ship it', 'sess-1'
    )
  `);

  // 50 agent_runs in targetOrgId (targetRunId + 49 others).
  await db.execute(sql`
    INSERT INTO agent_runs (id, org_id, agent_id, channel_id, thread_root_id, trigger_message_id, trigger, hop, status)
    VALUES (
      ${targetRunId}::uuid, ${targetOrgId}::uuid, ${targetAgentId}::uuid, ${targetChannelId}::uuid,
      gen_random_uuid(), gen_random_uuid(), 'mention', 1, 'done'
    )
  `);
  await db.execute(sql`
    INSERT INTO agent_runs (id, org_id, agent_id, channel_id, thread_root_id, trigger_message_id, trigger, hop, status)
    SELECT
      gen_random_uuid(), ${targetOrgId}::uuid, ${targetAgentId}::uuid, ${targetChannelId}::uuid,
      gen_random_uuid(), gen_random_uuid(), 'mention', 1, 'done'
    FROM generate_series(1, 49)
  `);
  const runRows = rowsOf<{ id: string }>(
    await db.execute(sql`SELECT id FROM agent_runs WHERE org_id = ${targetOrgId}::uuid AND id <> ${targetRunId}::uuid`),
  );
  const otherRunIds = runRows.map((r) => r.id);

  // 3. wallet_relay_phone_calls (#1 ended_at, #7 open created_at):
  // 2,800 recently ended + 1 old ended + 10 recent open + 1 stale open.
  await db.execute(sql`
    INSERT INTO wallet_relay_phone_calls (
      id, installation_id, remote_org_id, wallet, engine, hook_hash, max_seconds, status, created_at, ended_at
    )
    SELECT
      gen_random_uuid(),
      gen_random_uuid(),
      'org-' || (i % 50),
      'w-' || (i % 50),
      'qwen',
      'hh-' || i,
      600,
      CASE WHEN i <= 11 THEN 'live' ELSE 'ended' END,
      CASE
        WHEN i = 1 THEN now() - interval '60 days'
        WHEN i <= 11 THEN now() - interval '1 minute'
        WHEN i = 12 THEN now() - interval '60 days'
        ELSE now() - interval '1 hour'
      END,
      CASE
        WHEN i <= 11 THEN NULL
        WHEN i = 12 THEN now() - interval '60 days'
        ELSE now() - interval '30 minutes'
      END
    FROM generate_series(1, 2812) AS g(i)
  `);

  // 4. wallet_relay_holds (#2 expires_at): 2,500 active + 1 old expired.
  await db.execute(sql`
    INSERT INTO wallet_relay_holds (id, wallet, credits, expires_at)
    SELECT
      gen_random_uuid(),
      'w-' || (i % 50),
      100,
      CASE WHEN i = 2501 THEN now() - interval '48 hours' ELSE now() + interval '1 hour' END
    FROM generate_series(1, 2501) AS g(i)
  `);

  // 5. wallet_relay_phone_verifications (#3 created_at): 2,500 recent + 1 old.
  await db.execute(sql`
    INSERT INTO wallet_relay_phone_verifications (
      id, installation_id, remote_org_id, number, hook_hash, status, created_at
    )
    SELECT
      gen_random_uuid(),
      gen_random_uuid(),
      'org-' || (i % 50),
      '+55119' || lpad(i::text, 8, '0'),
      'vh-' || i,
      'verified',
      CASE WHEN i = 2501 THEN now() - interval '60 days' ELSE now() - interval '1 hour' END
    FROM generate_series(1, 2501) AS g(i)
  `);

  // 6. app_grants (#14 revoked_at) & app_tokens (#4 expires_at, #5 revoked_at):
  // 2,500 active grants + 25 recently revoked + 1 old revoked (no tokens attached to old revoked grant).
  await db.execute(sql`
    INSERT INTO app_grants (id, org_id, user_id, kind, display_kind, display_name, scopes, revoked_at)
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      ${targetUserId},
      'token',
      'token',
      'Token ' || i,
      ARRAY['read'],
      CASE
        WHEN i = 2526 THEN now() - interval '60 days'
        WHEN i > 2500 THEN now() - interval '1 day'
        ELSE NULL
      END
    FROM generate_series(1, 2526) AS g(i)
  `);
  // Spread 2,502 tokens across 250 active grants so app_tokens.grant_id has realistic cardinality.
  const grantRows = rowsOf<{ id: string }>(
    await db.execute(sql`
      SELECT id FROM app_grants WHERE org_id = ${targetOrgId}::uuid AND revoked_at IS NULL LIMIT 250
    `),
  );
  const activeGrantIds = grantRows.map((r) => r.id);
  await db.execute(sql`
    INSERT INTO app_tokens (id, org_id, grant_id, kind, token_hash, family_id, expires_at, revoked_at)
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      (ARRAY[${sql.join(
        activeGrantIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}])[((i - 1) % ${activeGrantIds.length}) + 1],
      'access',
      'th-' || i,
      gen_random_uuid(),
      CASE WHEN i = 2501 THEN now() - interval '60 days' ELSE now() + interval '30 days' END,
      CASE WHEN i = 2502 THEN now() - interval '60 days' ELSE NULL END
    FROM generate_series(1, 2502) AS g(i)
  `);

  // 7. mail_accounts (#6 external_account_id): 2,500 rows + 1 active target composio row at tail.
  await db.execute(sql`
    INSERT INTO mail_accounts (id, org_id, provider, via, address, external_account_id, revoked_at)
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      CASE WHEN i % 2 = 0 THEN 'gmail' ELSE 'imap' END,
      CASE WHEN i % 2 = 0 THEN 'composio' ELSE 'imap' END,
      'box-' || i || '@example.test',
      CASE WHEN i % 2 = 0 THEN 'ca_' || i ELSE NULL END,
      CASE WHEN i % 10 = 0 THEN now() - interval '5 days' ELSE NULL END
    FROM generate_series(1, 2500) AS g(i)
  `);
  const mailAccountId = randomUUID();
  await db.execute(sql`
    INSERT INTO mail_accounts (id, org_id, provider, via, address, external_account_id, revoked_at)
    VALUES (${mailAccountId}::uuid, ${targetOrgId}::uuid, 'gmail', 'composio', 'target-mail@example.test', 'ca_target_webhook', NULL)
  `);

  // 8. verifications (#8 expires_at): 2,500 unexpired ws-ticket rows + 1 expired row.
  await db.execute(sql`
    INSERT INTO verifications (id, identifier, value, expires_at)
    SELECT
      'ver-' || i,
      'ws-ticket:' || i,
      '{}',
      CASE WHEN i = 2501 THEN now() - interval '5 minutes' ELSE now() + interval '5 minutes' END
    FROM generate_series(1, 2501) AS g(i)
  `);

  // 9. organization_join_requests (#9 decided_at, #10 pending expires_at):
  // 2,400 recent approved + 100 recent pending + 1 old denied + 1 old pending.
  await db.execute(sql`
    INSERT INTO organization_join_requests (id, org_id, email, name, status, decided_at, expires_at)
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      'req-' || i || '@example.test',
      'Person ' || i,
      CASE
        WHEN i = 2501 THEN 'denied'
        WHEN i > 2400 THEN 'pending'
        ELSE 'approved'
      END,
      CASE
        WHEN i = 2501 THEN now() - interval '120 days'
        WHEN i > 2400 THEN NULL
        ELSE now() - interval '1 day'
      END,
      CASE
        WHEN i = 2502 THEN now() - interval '120 days'
        ELSE now() + interval '14 days'
      END
    FROM generate_series(1, 2502) AS g(i)
  `);

  // 10. machine_accounts (#11 active usage, #25 id):
  // 50 orgs × 50 accounts = 2,500 rows (ndistinct(org_id) = 50, preventing PK skip-scan ambiguity on PG 18);
  // 8 active with usage (3 limited) + targetAccountId at tail.
  await db.execute(sql`
    INSERT INTO machine_accounts (id, org_id, machine_id, kind, label, status, provider, usage)
    SELECT
      gen_random_uuid(),
      m.org_id,
      m.id,
      'claude_code',
      'Acct ' || m.rn || '-' || a.idx,
      CASE WHEN m.rn = 50 AND a.idx > 42 THEN 'active' ELSE 'signed_out' END,
      'claude',
      CASE
        WHEN m.rn = 50 AND a.idx > 47 THEN '{"limited":true,"windows":[{"usedPercent":95}]}'::jsonb
        WHEN m.rn = 50 AND a.idx > 42 THEN '{"limited":false,"windows":[{"usedPercent":10}]}'::jsonb
        ELSE NULL
      END
    FROM (
      SELECT id, org_id, row_number() OVER (ORDER BY id) AS rn FROM machines
    ) m
    CROSS JOIN generate_series(1, 50) AS a(idx)
  `);
  await db.execute(sql`
    INSERT INTO machine_accounts (id, org_id, machine_id, kind, label, status, provider, usage)
    VALUES (
      ${targetAccountId}::uuid, ${targetOrgId}::uuid, ${targetMachineId}::uuid,
      'claude_code', 'Target Account', 'active', 'claude',
      '{"limited":true,"windows":[{"usedPercent":95}]}'::jsonb
    )
  `);

  // 11. routines (#28 ronda) & mail_watches (#12 external_trigger_id, #24 poll_due):
  // 2,500 routines in targetOrgId: 2,450 non-ronda + 49 ronda for other users + 1 target ronda at tail.
  await db.execute(sql`
    INSERT INTO routines (id, org_id, agent_id, name, prompt, target, trigger_type, created_by_user_id)
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      ${targetAgentId}::uuid,
      'Routine ' || i,
      'Check updates',
      CASE
        WHEN i > 2450 THEN '{"type":"dm","ronda":true}'::jsonb
        ELSE '{"type":"dm"}'::jsonb
      END,
      'schedule',
      CASE
        WHEN i = 2500 THEN ${targetUserId}
        ELSE 'u-' || ((i % 200) + 1)
      END
    FROM generate_series(1, 2500) AS g(i)
  `);
  // Seed 2,500 mail_watches referencing those 2,500 routines:
  // 1,500 needs_reconnect, 990 active recently checked, 5 active due, 5 error due; 1 target external_trigger_id at tail.
  await db.execute(sql`
    INSERT INTO mail_watches (id, org_id, routine_id, account_id, external_trigger_id, status, last_checked_at)
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      r.id,
      ${mailAccountId}::uuid,
      CASE
        WHEN r.rn = 2500 THEN 'trg_target_hook'
        WHEN r.rn > 2000 THEN 'trg_' || r.rn
        ELSE NULL
      END,
      CASE
        WHEN r.rn > 2495 THEN 'active'
        WHEN r.rn > 2490 THEN 'error'
        WHEN r.rn > 1500 THEN 'active'
        ELSE 'needs_reconnect'
      END,
      CASE
        WHEN r.rn > 2495 THEN now() - interval '1 hour'
        WHEN r.rn > 2490 THEN now() - interval '2 hours'
        ELSE now()
      END
    FROM (
      SELECT id, row_number() OVER (ORDER BY id) AS rn
      FROM routines
      WHERE org_id = ${targetOrgId}::uuid
    ) r
  `);

  // 12. issue_activity (#13 org_id, data->>'messageId', created_at WHERE event = 'agent_asked'):
  // 2,200 comments/other events + 300 agent_asked + 1 target messageId at tail.
  await db.execute(sql`
    INSERT INTO issue_activity (id, org_id, issue_id, kind, author_type, author_id, text, event, data, created_at)
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      ${targetIssueId}::uuid,
      CASE WHEN i > 2200 THEN 'event' ELSE 'comment' END,
      'agent',
      ${targetAgentId},
      'Activity ' || i,
      CASE WHEN i > 2200 THEN 'agent_asked' ELSE 'status_changed' END,
      CASE
        WHEN i = 2500 THEN '{"messageId":"msg-target-portal"}'::jsonb
        WHEN i > 2200 THEN jsonb_build_object('messageId', 'msg-' || i)
        ELSE '{}'::jsonb
      END,
      now() - (i || ' seconds')::interval
    FROM generate_series(1, 2500) AS g(i)
  `);

  // 13. wallet_relay_sessions (#15 coalesce(watched_at, started_at) WHERE ended_at IS NULL):
  // 2,400 ended & charged + 500 live healthy + 5 lost (ended_at IS NULL, watched_at old) at tail.
  await db.execute(sql`
    INSERT INTO wallet_relay_sessions (
      id, installation_id, wallet, key, service, max_seconds, started_at, watched_at, ended_at, charged_at
    )
    SELECT
      gen_random_uuid(),
      gen_random_uuid(),
      'w-' || (i % 50),
      'sess-key-' || i,
      'house-voice',
      600,
      now() - interval '30 minutes',
      CASE
        WHEN i > 2900 THEN now() - interval '15 minutes'
        ELSE now()
      END,
      CASE WHEN i > 2400 THEN NULL ELSE now() - interval '5 minutes' END,
      CASE WHEN i > 2400 THEN NULL ELSE now() - interval '5 minutes' END
    FROM generate_series(1, 2905) AS g(i)
  `);

  // 14. meeting_utterances (#16 turn_id, kind WHERE turn_id IS NOT NULL):
  // 2,500 utterances (1,500 with turn_id NULL, 999 with random turn_id, 1 target turn_id + kind='notice' at tail).
  await db.execute(sql`
    INSERT INTO meeting_utterances (id, org_id, session_id, turn_id, kind, text, status)
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      ${targetMeetingSessionId}::uuid,
      CASE
        WHEN i = 2500 THEN ${targetTurnId}::uuid
        WHEN i > 1500 THEN gen_random_uuid()
        ELSE NULL
      END,
      CASE WHEN i = 2500 THEN 'notice' ELSE 'answer' END,
      'Utterance ' || i,
      'spoken'
    FROM generate_series(1, 2500) AS g(i)
  `);

  // 15. video_review_versions (#17 org_id, artifact_id):
  // 50 orgs × 1 review × 50 versions = 2,500 rows (50 in targetOrgId, 1 with targetArtifactId).
  await db.execute(sql`
    INSERT INTO video_reviews (id, org_id, channel_id, title)
    SELECT gen_random_uuid(), o.org_id, gen_random_uuid(), 'Review ' || o.rn
    FROM unnest(ARRAY[${sql.join(
      fiftyOrgs.map((id) => sql`${id}::uuid`),
      sql`, `,
    )}]) WITH ORDINALITY AS o(org_id, rn)
  `);
  await db.execute(sql`
    INSERT INTO video_review_versions (id, org_id, review_id, version, artifact_id)
    SELECT
      gen_random_uuid(),
      r.org_id,
      r.id,
      v.ver,
      CASE WHEN r.org_id = ${targetOrgId}::uuid AND v.ver = 1 THEN ${targetArtifactId}::uuid ELSE gen_random_uuid() END
    FROM video_reviews r
    CROSS JOIN generate_series(1, 50) AS v(ver)
  `);

  // 16. vault_uses (#18 org_id, run_id WHERE run_id IS NOT NULL):
  // 2,500 rows in targetOrgId: 2,000 with run_id IS NULL + 497 across 49 other runs + 3 on targetRunId.
  await db.execute(sql`
    INSERT INTO vault_uses (id, org_id, item_id, action, run_id)
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      ${targetVaultItemId}::uuid,
      CASE WHEN i <= 500 THEN 'fill' ELSE 'show' END,
      CASE
        WHEN i <= 3 THEN ${targetRunId}::uuid
        WHEN i <= 500 THEN (ARRAY[${sql.join(
          otherRunIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )}])[((i - 4) % ${otherRunIds.length}) + 1]
        ELSE NULL
      END
    FROM generate_series(1, 2500) AS g(i)
  `);

  // 17. meeting_usage (#19 org_id, session_id):
  // 2,500 rows in targetOrgId with distinct session_id + 1 targetSessionId.
  await db.execute(sql`
    INSERT INTO meeting_usage (id, org_id, session_id, platform)
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      CASE WHEN i = 1 THEN ${targetSessionId}::uuid ELSE gen_random_uuid() END,
      'google_meet'
    FROM generate_series(1, 2500) AS g(i)
  `);

  // 18. mission_events (#21 mission_id, kind, created_at):
  // 2,500 rows for the SAME targetMissionId: 2,495 'step' + 5 'file_edited_on_machine'.
  await db.execute(sql`
    INSERT INTO mission_events (id, org_id, mission_id, kind, data, created_at)
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      ${targetMissionId}::uuid,
      CASE WHEN i <= 5 THEN 'file_edited_on_machine' ELSE 'step' END,
      '{}'::jsonb,
      now() - (i || ' seconds')::interval
    FROM generate_series(1, 2500) AS g(i)
  `);

  // 19. portal_post_files (#26 org_id INCLUDE size, storage_config_id):
  // 50 orgs × 1 post × 50 files = 2,500 rows (2% in targetOrgId).
  await db.execute(sql`
    INSERT INTO portal_posts (id, org_id, client, title)
    SELECT gen_random_uuid(), o.org_id, 'client-' || o.rn, 'Post ' || o.rn
    FROM unnest(ARRAY[${sql.join(
      fiftyOrgs.map((id) => sql`${id}::uuid`),
      sql`, `,
    )}]) WITH ORDINALITY AS o(org_id, rn)
  `);
  await db.execute(sql`
    INSERT INTO portal_post_files (id, org_id, post_id, version, position, role, name, content_type, size, blob_key, storage_config_id)
    SELECT
      gen_random_uuid(),
      p.org_id,
      p.id,
      1,
      f.pos,
      'media',
      'file-' || f.pos || '.jpg',
      'image/jpeg',
      1024 * f.pos,
      'blob-' || p.id || '-' || f.pos,
      CASE WHEN f.pos % 2 = 0 THEN NULL ELSE gen_random_uuid() END
    FROM portal_posts p
    CROSS JOIN generate_series(1, 50) AS f(pos)
  `);

  // 20. marketplace_installs (#27 item_key):
  // 2,500 installs across 50 orgs and 500 distinct item_keys.
  await db.execute(sql`
    INSERT INTO marketplace_installs (id, org_id, item_key, kind)
    SELECT
      gen_random_uuid(),
      (ARRAY[${sql.join(
        fiftyOrgs.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}])[((i - 1) % ${fiftyOrgs.length}) + 1],
      'bot-' || (i % 500),
      'bot'
    FROM generate_series(1, 2500) AS g(i)
  `);

  // 21. approvals (#29 org_id, thread_root_id WHERE status = 'pending'):
  // 2,500 approvals in targetOrgId: 1,500 approved + 999 pending across other threads + 1 pending at tail.
  await db.execute(sql`
    INSERT INTO approvals (
      id, org_id, run_id, agent_id, channel_id, thread_root_id, tool_use_id, tool, scope, params, action_hash, title, status, expires_at
    )
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      ${targetRunId}::uuid,
      ${targetAgentId}::uuid,
      ${targetChannelId}::uuid,
      CASE WHEN i = 2500 THEN ${targetApprovalThreadId}::uuid ELSE gen_random_uuid() END,
      'appr-' || i,
      'send_email',
      'mail:send',
      '{}'::jsonb,
      'hash-' || i,
      'Approval ' || i,
      CASE WHEN i > 1500 THEN 'pending'::approval_status ELSE 'approved'::approval_status END,
      now() + interval '1 hour'
    FROM generate_series(1, 2500) AS g(i)
  `);

  // 22. agent_questions (#30 org_id, thread_id WHERE status = 'open' AND thread_id IS NOT NULL):
  // 2,500 questions in targetOrgId: 1,500 answered + 999 open across other threads + 1 open at tail.
  await db.execute(sql`
    INSERT INTO agent_questions (
      id, org_id, run_id, agent_id, channel_id, thread_id, tool_use_id, text, status, expires_at
    )
    SELECT
      gen_random_uuid(),
      ${targetOrgId}::uuid,
      ${targetRunId}::uuid,
      ${targetAgentId}::uuid,
      ${targetChannelId}::uuid,
      CASE
        WHEN i = 2500 THEN ${targetQuestionThreadId}::uuid
        WHEN i > 1500 THEN gen_random_uuid()
        ELSE NULL
      END,
      'q-' || i,
      'Question ' || i,
      CASE WHEN i > 1500 THEN 'open'::agent_question_status ELSE 'answered'::agent_question_status END,
      now() + interval '1 hour'
    FROM generate_series(1, 2500) AS g(i)
  `);

  return {
    targetOrgId,
    targetUserId,
    targetAgentId,
    targetAccountId,
    targetTurnId,
    targetArtifactId,
    targetRunId,
    targetSessionId,
    targetMissionId,
    targetApprovalThreadId,
    targetQuestionThreadId,
  };
}

interface BenchCase {
  label: string;
  table: string;
  expectedIndexes: readonly AddedIndex[];
  query: ReturnType<typeof sql>;
  mutate?: boolean;
  expectIndexOnly?: boolean;
}

function buildCases(ids: SeedIds): BenchCase[] {
  return [
    {
      label: "wallet_relay_phone_calls purge (ended_at OR open created_at)",
      table: "wallet_relay_phone_calls",
      expectedIndexes: ["wallet_relay_phone_calls_ended_at_idx", "wallet_relay_phone_calls_open_created_idx"],
      mutate: true,
      query: sql`
        DELETE FROM wallet_relay_phone_calls
        WHERE ended_at < now() - interval '30 days'
           OR (ended_at IS NULL AND created_at < now() - interval '30 days')
      `,
    },
    {
      label: "wallet_relay_phone_calls stale open sweep",
      table: "wallet_relay_phone_calls",
      expectedIndexes: ["wallet_relay_phone_calls_open_created_idx"],
      query: sql`
        SELECT id FROM wallet_relay_phone_calls
        WHERE ended_at IS NULL
          AND created_at + make_interval(secs => max_seconds + 3600) < now()
        LIMIT 100
      `,
    },
    {
      label: "wallet_relay_holds expired sweep",
      table: "wallet_relay_holds",
      expectedIndexes: ["wallet_relay_holds_expires_at_idx"],
      mutate: true,
      query: sql`DELETE FROM wallet_relay_holds WHERE expires_at < now() - interval '1 day'`,
    },
    {
      label: "wallet_relay_phone_verifications old purge",
      table: "wallet_relay_phone_verifications",
      expectedIndexes: ["wallet_relay_phone_verifications_created_at_idx"],
      mutate: true,
      query: sql`DELETE FROM wallet_relay_phone_verifications WHERE created_at < now() - interval '30 days'`,
    },
    {
      label: "app_tokens expired or revoked purge",
      table: "app_tokens",
      expectedIndexes: ["app_tokens_expires_at_idx", "app_tokens_revoked_at_idx"],
      mutate: true,
      query: sql`
        DELETE FROM app_tokens
        WHERE expires_at < now() - interval '30 days'
           OR revoked_at < now() - interval '30 days'
      `,
    },
    {
      label: "mail_accounts active external_account_id lookup",
      table: "mail_accounts",
      expectedIndexes: ["mail_accounts_external_account_idx"],
      query: sql`
        SELECT id FROM mail_accounts
        WHERE external_account_id = 'ca_target_webhook' AND revoked_at IS NULL
      `,
    },
    {
      label: "verifications ws-ticket expiry sweep",
      table: "verifications",
      expectedIndexes: ["verifications_expires_at_idx"],
      mutate: true,
      query: sql`
        DELETE FROM verifications
        WHERE identifier LIKE 'ws-ticket:%' AND expires_at < now()
      `,
    },
    {
      label: "organization_join_requests decided + expired pending purge",
      table: "organization_join_requests",
      expectedIndexes: ["organization_join_requests_decided_at_idx", "organization_join_requests_pending_expires_idx"],
      mutate: true,
      query: sql`
        DELETE FROM organization_join_requests
        WHERE (status <> 'pending' AND decided_at < now() - interval '90 days')
           OR (status = 'pending' AND expires_at < now() - interval '90 days')
      `,
    },
    {
      label: "machine_accounts active usage sweep",
      table: "machine_accounts",
      expectedIndexes: ["machine_accounts_active_usage_idx"],
      query: sql`
        SELECT id, org_id, machine_id FROM machine_accounts
        WHERE status = 'active' AND usage IS NOT NULL AND (usage ->> 'limited') = 'true'
      `,
    },
    {
      label: "mail_watches external_trigger_id webhook lookup",
      table: "mail_watches",
      expectedIndexes: ["mail_watches_external_trigger_idx"],
      query: sql`SELECT id, account_id FROM mail_watches WHERE external_trigger_id = 'trg_target_hook'`,
    },
    {
      label: "issue_activity agent_asked messageId lookup",
      table: "issue_activity",
      expectedIndexes: ["issue_activity_org_agent_asked_msg_idx"],
      query: sql`
        SELECT issue_id, created_at FROM issue_activity
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND event = 'agent_asked'
          AND (data ->> 'messageId') = 'msg-target-portal'
        ORDER BY created_at DESC
        LIMIT 1
      `,
    },
    {
      label: "app_grants revoked purge",
      table: "app_grants",
      expectedIndexes: ["app_grants_revoked_at_idx"],
      mutate: true,
      query: sql`
        DELETE FROM app_grants
        WHERE revoked_at < now() - interval '30 days'
          AND NOT EXISTS (SELECT 1 FROM app_tokens t WHERE t.grant_id = app_grants.id)
      `,
    },
    {
      label: "wallet_relay_sessions live heartbeat sweep",
      table: "wallet_relay_sessions",
      expectedIndexes: ["wallet_relay_sessions_live_heartbeat_idx"],
      query: sql`
        SELECT id FROM wallet_relay_sessions
        WHERE ended_at IS NULL
          AND coalesce(watched_at, started_at) < now() - interval '2 minutes'
        LIMIT 100
      `,
    },
    {
      label: "meeting_utterances turn_id + kind lookup",
      table: "meeting_utterances",
      expectedIndexes: ["meeting_utterances_turn_kind_idx"],
      query: sql`
        SELECT id FROM meeting_utterances
        WHERE turn_id = ${ids.targetTurnId}::uuid AND kind = 'notice'
        LIMIT 1
      `,
    },
    {
      label: "video_review_versions (org_id, artifact_id) lookup",
      table: "video_review_versions",
      expectedIndexes: ["video_review_versions_org_artifact_idx"],
      query: sql`
        SELECT review_id, version FROM video_review_versions
        WHERE org_id = ${ids.targetOrgId}::uuid AND artifact_id = ${ids.targetArtifactId}::uuid
      `,
    },
    {
      label: "vault_uses (org_id, run_id) secret-guard lookup",
      table: "vault_uses",
      expectedIndexes: ["vault_uses_org_run_idx"],
      query: sql`
        SELECT item_id FROM vault_uses
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND run_id = ${ids.targetRunId}::uuid
          AND action IN ('key', 'fill')
      `,
    },
    {
      label: "meeting_usage (org_id, session_id) metering update",
      table: "meeting_usage",
      expectedIndexes: ["meeting_usage_org_session_idx"],
      mutate: true,
      query: sql`
        UPDATE meeting_usage
        SET tts_chars = tts_chars + 10
        WHERE org_id = ${ids.targetOrgId}::uuid AND session_id = ${ids.targetSessionId}::uuid
      `,
    },
    {
      label: "users overdue deletion sweep",
      table: "users",
      expectedIndexes: ["users_deletion_due_idx"],
      query: sql`SELECT id FROM users WHERE deletion_due_at <= now() AND blocked_at IS NULL`,
    },
    {
      label: "mission_events (mission_id, kind, created_at) recent edits",
      table: "mission_events",
      expectedIndexes: ["mission_events_mission_kind_created_idx"],
      query: sql`
        SELECT id, data, created_at FROM mission_events
        WHERE mission_id = ${ids.targetMissionId}::uuid AND kind = 'file_edited_on_machine'
        ORDER BY created_at DESC
        LIMIT 20
      `,
    },
    {
      label: "organizations pending reset sweep",
      table: "organizations",
      expectedIndexes: ["organizations_reset_requested_idx"],
      query: sql`
        SELECT id FROM organizations
        WHERE reset_requested_at IS NOT NULL
          AND reset_requested_at <= now() - interval '10 minutes'
          AND deletion_hold_at IS NULL
      `,
    },
    {
      label: "organizations overdue deletion sweep",
      table: "organizations",
      expectedIndexes: ["organizations_deletion_due_idx"],
      query: sql`
        SELECT id FROM organizations
        WHERE deletion_due_at <= now() AND deletion_hold_at IS NULL
      `,
    },
    {
      label: "mail_watches poll-due sweep",
      table: "mail_watches",
      expectedIndexes: ["mail_watches_poll_due_idx"],
      query: sql`
        SELECT id FROM mail_watches
        WHERE (status = 'active' AND (last_checked_at IS NULL OR last_checked_at < now() - interval '5 minutes'))
           OR (status = 'error' AND last_checked_at < now() - interval '15 minutes')
        ORDER BY last_checked_at ASC NULLS FIRST
        LIMIT 100
      `,
    },
    {
      label: "machine_accounts id-only lookup",
      table: "machine_accounts",
      expectedIndexes: ["machine_accounts_id_idx"],
      query: sql`SELECT provider FROM machine_accounts WHERE id = ${ids.targetAccountId}::uuid`,
    },
    {
      label: "portal_post_files org storage sum (covering INCLUDE)",
      table: "portal_post_files",
      expectedIndexes: ["portal_post_files_org_size_idx"],
      expectIndexOnly: true,
      query: sql`
        SELECT
          coalesce(sum(size) FILTER (WHERE storage_config_id IS NULL), 0) AS platform,
          coalesce(sum(size) FILTER (WHERE storage_config_id IS NOT NULL), 0) AS own
        FROM portal_post_files
        WHERE org_id = ${ids.targetOrgId}::uuid
      `,
    },
    {
      label: "marketplace_installs cross-org item_key counts",
      table: "marketplace_installs",
      expectedIndexes: ["marketplace_installs_item_key_idx"],
      query: sql`
        SELECT item_key, count(*) FROM marketplace_installs
        WHERE item_key IN ('bot-1', 'bot-2', 'bot-3')
        GROUP BY item_key
      `,
    },
    {
      label: "routines ronda (org_id, agent_id, created_by_user_id) lookup",
      table: "routines",
      expectedIndexes: ["routines_ronda_org_agent_user_idx"],
      query: sql`
        SELECT id FROM routines
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND agent_id = ${ids.targetAgentId}::uuid
          AND created_by_user_id = ${ids.targetUserId}
          AND (target ->> 'ronda') = 'true'
        LIMIT 1
      `,
    },
    {
      label: "approvals pending thread lookup",
      table: "approvals",
      expectedIndexes: ["approvals_org_pending_thread_idx"],
      query: sql`
        SELECT 1 FROM approvals
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND thread_root_id = ${ids.targetApprovalThreadId}::uuid
          AND status = 'pending'
        LIMIT 1
      `,
    },
    {
      label: "agent_questions open thread lookup",
      table: "agent_questions",
      expectedIndexes: ["agent_questions_org_open_thread_idx"],
      query: sql`
        SELECT 1 FROM agent_questions
        WHERE org_id = ${ids.targetOrgId}::uuid
          AND thread_id = ${ids.targetQuestionThreadId}::uuid
          AND status = 'open'
          AND expires_at > now()
        LIMIT 1
      `,
    },
  ];
}

let db: Database;
let close: () => Promise<void>;
let cases: BenchCase[];
const beforeResults = new Map<string, ExplainMetrics>();
const afterResults = new Map<string, ExplainMetrics>();

beforeAll(async () => {
  ({ db, close } = await createTestDatabase());
  const ids = await seedDataset(db);
  cases = buildCases(ids);

  // Measure BEFORE: drop all 30 new indexes and analyze every table.
  for (const name of ADDED_INDEXES) {
    await db.execute(sql.raw(`DROP INDEX IF EXISTS "${name}"`));
  }
  await analyzeAll(db);
  for (const c of cases) {
    beforeResults.set(c.label, await explainMedian(db, c.query, { mutate: c.mutate }));
  }

  // Measure AFTER: install all 30 indexes via EXTRA_COLUMNS, vacuum covering table, analyze all.
  for (const stmt of INDEX_STATEMENTS) {
    await db.execute(sql.raw(stmt));
  }
  await db.execute(sql.raw(`VACUUM ANALYZE "portal_post_files"`));
  await analyzeAll(db);
  for (const c of cases) {
    afterResults.set(c.label, await explainMedian(db, c.query, { mutate: c.mutate }));
  }

  if (process.env.PRINT_PERF_TABLE === "1") {
    const lines = [
      "| Query | BEFORE (ms / bufs) | AFTER (ms / bufs) | Time Speedup | Buffer Reduction | Index(es) Chosen |",
      "|---|---:|---:|---:|---:|---|",
    ];
    for (const c of cases) {
      const b = beforeResults.get(c.label);
      const a = afterResults.get(c.label);
      if (!b || !a) continue;
      const timeRatio = a.execMs > 0 ? b.execMs / a.execMs : 0;
      const bufRatio = a.buffers > 0 ? b.buffers / a.buffers : 0;
      lines.push(
        `| ${c.label} | ${b.execMs.toFixed(3)}ms / ${b.buffers} | ${a.execMs.toFixed(3)}ms / ${a.buffers} | ${timeRatio.toFixed(1)}x | ${bufRatio.toFixed(1)}x | \`${a.indexesUsed.join("`, `")}\` |`,
      );
    }
    console.log(`\n${lines.join("\n")}\n`);
  }
}, 120_000);

afterAll(async () => {
  await close?.();
});

describe("additive ASC hot-path & sweep indexes EXPLAIN verification", () => {
  test("every single one of the 30 indexes is chosen with zero target Seq Scans and reduced buffers", () => {
    const verifiedIndexes = new Set<string>();
    for (const c of cases) {
      const before = beforeResults.get(c.label);
      const after = afterResults.get(c.label);
      expect(before).toBeDefined();
      expect(after).toBeDefined();
      if (!before || !after) continue;

      for (const expectedIndex of c.expectedIndexes) {
        expect(
          after.indexesUsed,
          `[${c.label}] expected planner to choose ${expectedIndex}, got [${after.indexesUsed.join(", ")}]`,
        ).toContain(expectedIndex);
        verifiedIndexes.add(expectedIndex);
      }

      expect(after.seqScanTables, `[${c.label}] unexpected Seq Scan on ${c.table} after indexing`).not.toContain(
        c.table,
      );

      expect(
        after.buffers,
        `[${c.label}] expected fewer buffers after (${after.buffers}) than before (${before.buffers})`,
      ).toBeLessThan(before.buffers);

      if (c.expectIndexOnly) {
        expect(after.nodeTypes, `[${c.label}] expected Index Only Scan`).toContain("Index Only Scan");
        expect(after.heapFetches, `[${c.label}] expected 0 heap fetches`).toBe(0);
      }
    }

    expect([...verifiedIndexes].sort()).toEqual([...ADDED_INDEXES].sort());
  });
});
