import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "@dougbot/db";
import { and, eq, isNull, ne, or, rowsOf, type SQL, schema, sql } from "@dougbot/db";
import { createChannel } from "../src";
import { ACTION_RUN_WINDOW } from "../src/context";
import { postedBySql } from "../src/message-place";
import { siblingRuns } from "../src/parallel-work";
import { othersHere, SIBLING_RUN_COLUMNS } from "../src/run-inbox";
import { mainTimelineSql } from "../src/run-scope";
import { type Fixture, setup } from "./fixtures";

/**
 * BEFORE-vs-AFTER PostgreSQL execution-plan, buffer, wire-size, and latency benchmark for the four
 * context hot-path SQL optimizations. Uses real Postgres (PGlite) with monthly partitions on `messages`,
 * TOASTed `agent_runs.transcript` JSONB rows, and `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`.
 *
 * Set `BENCH_FULL=1` for full production-scale datasets (27 monthly partitions / 96k messages,
 * 20k single-partition channel, 5k runs / 60k steps, 20x120KB TOASTed transcripts). Default mode runs
 * a smaller scale so the regression assertions stay fast in CI.
 */

const FULL = process.env.BENCH_FULL === "1";
const SIMULATED_RTT_MS = 2;

setDefaultTimeout(FULL ? 180_000 : 60_000);

type PlanMetrics = {
  planMs: number;
  execMs: number;
  totalMs: number;
  buffers: number;
  seqScans: number;
  rows: number;
};

type ExplainNode = {
  "Node Type"?: string;
  "Relation Name"?: string;
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  "Actual Rows"?: number;
  Plans?: ExplainNode[];
};

function sumSeqScans(node: ExplainNode, relationPrefix?: string): number {
  let count =
    node["Node Type"] === "Seq Scan" && (!relationPrefix || (node["Relation Name"] ?? "").startsWith(relationPrefix))
      ? 1
      : 0;
  for (const child of node.Plans ?? []) count += sumSeqScans(child, relationPrefix);
  return count;
}

async function explainSql(db: Database, query: SQL, seqScanRelationPrefix?: string): Promise<PlanMetrics> {
  const res = await db.execute(sql`explain (analyze, buffers, format json) ${query}`);
  const raw = rowsOf<{ "QUERY PLAN": unknown }>(res)[0]?.["QUERY PLAN"];
  const arr = (typeof raw === "string" ? JSON.parse(raw) : raw) as Array<{
    Plan: ExplainNode;
    "Planning Time": number;
    "Execution Time": number;
  }>;
  const top = arr[0];
  if (!top) throw new Error("missing EXPLAIN plan");
  const planMs = top["Planning Time"];
  const execMs = top["Execution Time"];
  const buffers = (top.Plan["Shared Hit Blocks"] ?? 0) + (top.Plan["Shared Read Blocks"] ?? 0);
  return {
    planMs,
    execMs,
    totalMs: planMs + execMs,
    buffers,
    seqScans: sumSeqScans(top.Plan, seqScanRelationPrefix),
    rows: top.Plan["Actual Rows"] ?? 0,
  };
}

/** Deterministic incompressible JSON transcript of roughly `targetBytes` so PostgreSQL genuinely TOASTs it. */
function makeRealisticTranscript(seed: number, targetBytes: number): Record<string, unknown> {
  const words: string[] = [];
  let state = (seed * 2654435761 + 1013904223) >>> 0;
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-_";
  let bytes = 0;
  while (bytes < targetBytes) {
    let token = "";
    for (let i = 0; i < 48; i++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      token += alphabet[state & 63];
    }
    words.push(token);
    bytes += 51;
  }
  return {
    request: `analyze quarterly metrics batch #${seed}`,
    messages: [
      { role: "user", content: `Batch ${seed} context` },
      { role: "assistant", content: words.join(" ") },
    ],
  };
}

/** Ensures `count` consecutive monthly partitions exist ending at the current UTC month. */
async function ensurePastMonthPartitions(db: Database, monthsBack: number) {
  const now = new Date();
  const baseYear = now.getUTCFullYear();
  const baseMonth = now.getUTCMonth();
  for (let i = monthsBack - 1; i >= 0; i--) {
    const start = new Date(Date.UTC(baseYear, baseMonth - i, 1, 0, 0, 0));
    const end = new Date(Date.UTC(baseYear, baseMonth - i + 1, 1, 0, 0, 0));
    const ym = `${start.getUTCFullYear()}_${String(start.getUTCMonth() + 1).padStart(2, "0")}`;
    const name = `messages_${ym}`;
    await db.execute(
      sql.raw(
        `CREATE TABLE IF NOT EXISTS "${name}" PARTITION OF "messages" FOR VALUES FROM ('${start.toISOString()}') TO ('${end.toISOString()}')`,
      ),
    );
  }
}

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

async function setupBenchOrg() {
  f = await setup();
  return f;
}

describe("context hot-path SQL benchmarks (BEFORE vs AFTER)", () => {
  test("1A + 4: 27 monthly partitions (top-level history + 3 hasOrgResource probes)", async () => {
    const { db, owner, org, general } = await setupBenchOrg();
    const partitions = FULL ? 27 : 12;
    const totalMessages = FULL ? 96_000 : 12_000;
    await ensurePastMonthPartitions(db, partitions);

    // Populate messages evenly across all `partitions` months (~20% ordinary thread replies, as in real workspaces).
    const spanDays = (partitions - 1) * 30;
    await db.execute(sql`
      insert into messages (id, created_at, org_id, channel_id, thread_id, author_type, author_user_id, body, meta, origin)
      select
        gen_random_uuid(),
        now() - (${spanDays}::double precision * interval '1 day')
          + ((g::double precision / ${totalMessages}::double precision) * (${spanDays}::double precision * interval '1 day'))
          - interval '3 hours',
        ${org.id}::uuid,
        ${general.id}::uuid,
        case when g % 5 = 0 then gen_random_uuid() else null end,
        'person'::author_type,
        ${owner.id},
        'historical message #' || g || ' — team discussion payload for realistic row width',
        '{}'::jsonb,
        'app'
      from generate_series(1, ${totalMessages}) as g
    `);
    // Add 40 recent messages in the current month inside the last 30 minutes (mix of top-level & ordinary replies).
    await db.execute(sql`
      insert into messages (id, created_at, org_id, channel_id, thread_id, author_type, author_user_id, body, meta, origin)
      select
        gen_random_uuid(),
        now() - ((41 - g) * interval '20 seconds'),
        ${org.id}::uuid,
        ${general.id}::uuid,
        case when g % 4 = 0 then gen_random_uuid() else null end,
        'person'::author_type,
        ${owner.id},
        'recent message #' || g || ' — active conversation line',
        '{}'::jsonb,
        'app'
      from generate_series(1, 40) as g
    `);
    const [trigger] = await db
      .insert(schema.messages)
      .values({
        orgId: org.id,
        channelId: general.id,
        authorType: "person",
        authorUserId: owner.id,
        body: "@dev benchmark trigger",
        origin: "app",
      })
      .returning();
    if (!trigger) throw new Error("missing trigger");
    await db.execute(sql`analyze messages`);

    const scope = and(
      eq(schema.messages.orgId, org.id),
      eq(schema.messages.channelId, general.id),
      isNull(schema.messages.deletedAt),
    );
    const upToTrigger = postedBySql(schema.messages, trigger);
    const maxMessages = 40;
    const beforeCap = maxMessages - 1;

    // ── 1A: Top-level history BEFORE vs AFTER (hasPanelSessions=false & bad condition hasPanelSessions=true) ──
    const beforeHistorySql = sql`
      select * from messages
      where ${and(
        scope,
        upToTrigger,
        ne(schema.messages.id, trigger.id),
        or(
          eq(schema.messages.threadId, trigger.id),
          and(sql`${schema.messages.threadId} is distinct from ${trigger.id}::uuid`, mainTimelineSql(true)),
        ),
      )}
      order by (${schema.messages.threadId} is not distinct from ${trigger.id}::uuid) desc, created_at desc, id desc
      limit ${maxMessages}
    `;
    const afterHistoryWarmSql = sql`
      (select * from messages
       where ${and(scope, upToTrigger, ne(schema.messages.id, trigger.id), eq(schema.messages.threadId, trigger.id))}
       order by created_at desc, id desc limit ${maxMessages})
      union all
      (select * from messages
       where ${and(scope, upToTrigger, ne(schema.messages.id, trigger.id), sql`${schema.messages.threadId} is distinct from ${trigger.id}::uuid`)}
       order by created_at desc, id desc limit ${beforeCap})
      order by created_at desc, id desc
    `;
    const afterHistoryWithPanelSql = sql`
      (select * from messages
       where ${and(scope, upToTrigger, ne(schema.messages.id, trigger.id), eq(schema.messages.threadId, trigger.id))}
       order by created_at desc, id desc limit ${maxMessages})
      union all
      (select * from messages
       where ${and(scope, upToTrigger, ne(schema.messages.id, trigger.id), sql`${schema.messages.threadId} is distinct from ${trigger.id}::uuid`, mainTimelineSql(true))}
       order by created_at desc, id desc limit ${beforeCap})
      order by created_at desc, id desc
    `;

    // Verify 100% row-ID parity between BEFORE and AFTER.
    const beforeIds = rowsOf<{ id: string }>(await db.execute(beforeHistorySql)).map((r) => r.id);
    const afterIds = rowsOf<{ id: string }>(await db.execute(afterHistoryWarmSql)).map((r) => r.id);
    expect(afterIds).toEqual(beforeIds.slice(0, beforeCap));

    const histBefore = await explainSql(db, beforeHistorySql);
    const histAfterWarm = await explainSql(db, afterHistoryWarmSql);
    const histAfterPanel = await explainSql(db, afterHistoryWithPanelSql);

    expect(histAfterWarm.buffers).toBeLessThan(histBefore.buffers / 5);
    expect(histAfterWarm.execMs).toBeLessThan(histBefore.execMs);

    // ── 4A: portal-card-links BEFORE (org-wide LIKE) vs AFTER (2h channel-scoped) ──
    const portalBeforeSql = sql`
      select id from messages
      where org_id = ${org.id}::uuid and deleted_at is null and body like '%card=%'
      limit 1
    `;
    const portalAfterSql = sql`
      select body from messages
      where org_id = ${org.id}::uuid and channel_id = ${general.id}::uuid
        and deleted_at is null and created_at >= ${new Date(Date.now() - 2 * 60 * 60_000).toISOString()}::timestamptz
        and body like '%card=%'
      order by created_at desc limit 25
    `;
    const portalBefore = await explainSql(db, portalBeforeSql);
    const portalAfter = await explainSql(db, portalAfterSql);
    expect(portalAfter.buffers).toBeLessThan(portalBefore.buffers / 5);

    // ── 4B: outside.ts BEFORE (org-wide readOutside probe) vs AFTER (bounded 30-row derived table) ──
    const outsideBeforeSql = sql`
      select id from messages
      where org_id = ${org.id}::uuid and deleted_at is null and meta->>'readOutside' = 'true'
      limit 1
    `;
    const outsideAfterSql = sql`
      select recent.id from (
        select id, deleted_at, meta from messages
        where org_id = ${org.id}::uuid and channel_id = ${general.id}::uuid and thread_id is null
          and ${upToTrigger}
        order by created_at desc limit 30
      ) recent
      where recent.deleted_at is null and recent.meta->>'readOutside' = 'true'
      limit 1
    `;
    const outsideBefore = await explainSql(db, outsideBeforeSql);
    const outsideAfter = await explainSql(db, outsideAfterSql);
    expect(outsideAfter.buffers).toBeLessThan(outsideBefore.buffers / 5);

    // ── 4C: follow-through.ts BEFORE (unbounded org probe) vs AFTER (25h partition-pruned probe) ──
    const followBeforeSql = sql`
      select id from messages
      where org_id = ${org.id}::uuid and deleted_at is null
        and meta->'notice'->>'kind' = 'follow_up'
        and meta->'notice'->'refs'->>'state' = 'pending'
      limit 1
    `;
    const followAfterSql = sql`
      select id from messages
      where org_id = ${org.id}::uuid and deleted_at is null
        and created_at > ${new Date(Date.now() - 25 * 60 * 60_000).toISOString()}::timestamptz
        and meta->'notice'->>'kind' = 'follow_up'
        and meta->'notice'->'refs'->>'state' = 'pending'
      limit 1
    `;
    const followBefore = await explainSql(db, followBeforeSql);
    const followAfter = await explainSql(db, followAfterSql);
    expect(followAfter.buffers).toBeLessThan(followBefore.buffers / 3);

    if (FULL) {
      console.log(
        JSON.stringify(
          {
            scenario: `1A+4 (${partitions} partitions, ${totalMessages} msgs)`,
            history: {
              before: histBefore,
              afterWarm: histAfterWarm,
              afterPanelTrue: histAfterPanel,
              execSpeedup: +(histBefore.execMs / Math.max(0.001, histAfterWarm.execMs)).toFixed(1),
              totalSpeedup: +(histBefore.totalMs / Math.max(0.001, histAfterWarm.totalMs)).toFixed(1),
              rtt2msSpeedup: +(
                (histBefore.totalMs + SIMULATED_RTT_MS) /
                (histAfterWarm.totalMs + SIMULATED_RTT_MS)
              ).toFixed(1),
              bufferReduction: +(histBefore.buffers / Math.max(1, histAfterWarm.buffers)).toFixed(1),
            },
            portalCardLinks: {
              before: portalBefore,
              after: portalAfter,
              execSpeedup: +(portalBefore.execMs / Math.max(0.001, portalAfter.execMs)).toFixed(1),
              bufferReduction: +(portalBefore.buffers / Math.max(1, portalAfter.buffers)).toFixed(1),
            },
            outside: {
              before: outsideBefore,
              after: outsideAfter,
              execSpeedup: +(outsideBefore.execMs / Math.max(0.001, outsideAfter.execMs)).toFixed(1),
              bufferReduction: +(outsideBefore.buffers / Math.max(1, outsideAfter.buffers)).toFixed(1),
            },
            followThrough: {
              before: followBefore,
              after: followAfter,
              execSpeedup: +(followBefore.execMs / Math.max(0.001, followAfter.execMs)).toFixed(1),
              bufferReduction: +(followBefore.buffers / Math.max(1, followAfter.buffers)).toFixed(1),
            },
          },
          null,
          2,
        ),
      );
    }
  });

  test("1B: single-partition large channel (20k messages in one channel)", async () => {
    const { db, owner, org, general } = await setupBenchOrg();
    const count = FULL ? 20_000 : 4_000;
    await db.execute(sql`
      insert into messages (id, created_at, org_id, channel_id, thread_id, author_type, author_user_id, body, meta, origin)
      select
        gen_random_uuid(),
        now() - ((${count + 1} - g) * interval '1 second'),
        ${org.id}::uuid,
        ${general.id}::uuid,
        case when g % 5 = 0 then gen_random_uuid() else null end,
        'person'::author_type,
        ${owner.id},
        'single-partition message #' || g || ' — team discussion payload for realistic row width',
        '{}'::jsonb,
        'app'
      from generate_series(1, ${count}) as g
    `);
    const [trigger] = await db
      .insert(schema.messages)
      .values({
        orgId: org.id,
        channelId: general.id,
        authorType: "person",
        authorUserId: owner.id,
        body: "@dev single partition trigger",
        origin: "app",
      })
      .returning();
    if (!trigger) throw new Error("missing trigger");
    await db.execute(sql`analyze messages`);

    const scope = and(
      eq(schema.messages.orgId, org.id),
      eq(schema.messages.channelId, general.id),
      isNull(schema.messages.deletedAt),
    );
    const upToTrigger = postedBySql(schema.messages, trigger);
    const beforeSql = sql`
      select * from messages
      where ${and(
        scope,
        upToTrigger,
        ne(schema.messages.id, trigger.id),
        or(
          eq(schema.messages.threadId, trigger.id),
          and(sql`${schema.messages.threadId} is distinct from ${trigger.id}::uuid`, mainTimelineSql(true)),
        ),
      )}
      order by (${schema.messages.threadId} is not distinct from ${trigger.id}::uuid) desc, created_at desc, id desc
      limit 40
    `;
    const afterSql = sql`
      (select * from messages
       where ${and(scope, upToTrigger, ne(schema.messages.id, trigger.id), eq(schema.messages.threadId, trigger.id))}
       order by created_at desc, id desc limit 40)
      union all
      (select * from messages
       where ${and(scope, upToTrigger, ne(schema.messages.id, trigger.id), sql`${schema.messages.threadId} is distinct from ${trigger.id}::uuid`)}
       order by created_at desc, id desc limit 39)
      order by created_at desc, id desc
    `;

    const beforeIds = rowsOf<{ id: string }>(await db.execute(beforeSql)).map((r) => r.id);
    const afterIds = rowsOf<{ id: string }>(await db.execute(afterSql)).map((r) => r.id);
    expect(afterIds).toEqual(beforeIds.slice(0, 39));

    const before = await explainSql(db, beforeSql);
    const after = await explainSql(db, afterSql);
    expect(after.buffers).toBeLessThan(before.buffers / 5);
    expect(after.execMs).toBeLessThan(before.execMs);

    if (FULL) {
      console.log(
        JSON.stringify(
          {
            scenario: `1B (single-partition, ${count} msgs)`,
            before,
            after,
            execSpeedup: +(before.execMs / Math.max(0.001, after.execMs)).toFixed(1),
            totalSpeedup: +(before.totalMs / Math.max(0.001, after.totalMs)).toFixed(1),
            rtt2msSpeedup: +((before.totalMs + SIMULATED_RTT_MS) / (after.totalMs + SIMULATED_RTT_MS)).toFixed(1),
            bufferReduction: +(before.buffers / Math.max(1, after.buffers)).toFixed(1),
          },
          null,
          2,
        ),
      );
    }
  });

  test("2: actionRows bounded CTE vs unbounded join (5k runs / 60k steps)", async () => {
    const { db, owner, org, general, agent } = await setupBenchOrg();
    const other = await createChannel(db, owner.id, org.id, { name: "ops-bench", visibility: "public" });
    const runsPerChannel = FULL ? 2_500 : 400;
    const stepsPerRun = 12;

    // Insert runs in both #general and #ops-bench across the last 10 days.
    for (const channelId of [general.id, other.id]) {
      await db.execute(sql`
        with inserted as (
          insert into agent_runs (id, org_id, agent_id, channel_id, thread_root_id, reply_in_thread, trigger_message_id, trigger, hop, status, created_at)
          select
            gen_random_uuid(),
            ${org.id}::uuid,
            ${agent.id}::uuid,
            ${channelId}::uuid,
            r_msg,
            false,
            r_msg,
            'mention'::agent_run_trigger,
            1,
            'done'::agent_run_status,
            now() - ((${runsPerChannel + 1} - g) * interval '3 minutes')
          from (
            select g, gen_random_uuid() as r_msg from generate_series(1, ${runsPerChannel}) as g
          ) src
          returning id, created_at
        )
        insert into agent_run_steps (id, org_id, run_id, seq, kind, data, created_at)
        select
          gen_random_uuid(),
          ${org.id}::uuid,
          i.id,
          s,
          case when s % 3 = 0 then 'tool_result'::agent_run_step_kind else 'tool_call'::agent_run_step_kind end,
          jsonb_build_object('name', 'deploy_step', 'content', 'step ok #' || s, 'isError', false),
          i.created_at + (s * interval '1 second')
        from inserted i
        cross join generate_series(1, ${stepsPerRun}) as s
      `);
    }
    const [curRun] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: Bun.randomUUIDv7(),
        triggerMessageId: Bun.randomUUIDv7(),
        trigger: "mention",
        hop: 1,
        status: "running",
      })
      .returning();
    if (!curRun) throw new Error("missing curRun");
    await db.execute(sql`analyze agent_runs`);
    await db.execute(sql`analyze agent_run_steps`);

    const beforeSql = sql`
      (select s.data, s.created_at, a.handle, false as elsewhere, c.kind, c.name, r.id as run_id
        from agent_run_steps s
        join agent_runs r on r.id = s.run_id
        join agents a on a.id = r.agent_id
        join channels c on c.id = r.channel_id
        where r.org_id = ${org.id}::uuid and r.channel_id = ${general.id}::uuid
          and (r.thread_root_id = r.trigger_message_id and not r.reply_in_thread)
          and r.id <> ${curRun.id}::uuid and s.kind = 'tool_result'
        order by s.created_at desc limit 40)
      union all
      (select s.data, s.created_at, null as handle, true as elsewhere, c.kind, c.name, r.id as run_id
        from agent_run_steps s
        join agent_runs r on r.id = s.run_id
        join channels c on c.id = r.channel_id
        where r.org_id = ${org.id}::uuid and r.agent_id = ${agent.id}::uuid
          and r.created_at > now() - interval '14 days'
          and s.kind = 'tool_result'
          and coalesce((s.data->>'isError')::boolean, false) = false
          and not (r.channel_id = ${general.id}::uuid and (r.thread_root_id = r.trigger_message_id and not r.reply_in_thread))
          and exists (select 1 from channel_members m where m.channel_id = r.channel_id and m.user_id = ${owner.id})
          and (c.kind = 'channel' and c.visibility = 'public')
        order by s.created_at desc limit 30)
    `;

    const afterSql = sql`
      with here_runs as materialized (
        select r.id, r.agent_id, r.channel_id
        from agent_runs r
        where r.org_id = ${org.id}::uuid and r.channel_id = ${general.id}::uuid
          and (r.thread_root_id = r.trigger_message_id and not r.reply_in_thread)
          and r.id <> ${curRun.id}::uuid
        order by r.created_at desc limit ${ACTION_RUN_WINDOW}
      ),
      elsewhere_runs as materialized (
        select r.id, c.kind, c.name
        from agent_runs r
        join channels c on c.id = r.channel_id
        where r.org_id = ${org.id}::uuid and r.agent_id = ${agent.id}::uuid
          and r.created_at > now() - interval '14 days'
          and not (r.channel_id = ${general.id}::uuid and (r.thread_root_id = r.trigger_message_id and not r.reply_in_thread))
          and exists (select 1 from channel_members m where m.channel_id = r.channel_id and m.user_id = ${owner.id})
          and (c.kind = 'channel' and c.visibility = 'public')
        order by r.created_at desc limit ${ACTION_RUN_WINDOW}
      )
      (select s.data, s.created_at, a.handle, false as elsewhere, c.kind, c.name, r.id as run_id
        from here_runs r
        join agent_run_steps s on s.run_id = r.id and s.kind = 'tool_result'
        join agents a on a.id = r.agent_id
        join channels c on c.id = r.channel_id
        order by s.created_at desc limit 40)
      union all
      (select s.data, s.created_at, null as handle, true as elsewhere, r.kind, r.name, r.id as run_id
        from elsewhere_runs r
        join agent_run_steps s on s.run_id = r.id and s.kind = 'tool_result'
        where coalesce((s.data->>'isError')::boolean, false) = false
        order by s.created_at desc limit 30)
      union all
      select jsonb_build_object(
          'hereRuns', (select count(*)::int from here_runs),
          'elsewhereRuns', (select count(*)::int from elsewhere_runs)
        ) as data,
        now() as created_at, null as handle, null::boolean as elsewhere, null as kind, null as name, null::uuid as run_id
    `;

    // Parity check: exact same 40 here + 30 elsewhere actions returned.
    const beforeRows = rowsOf<{ run_id: string; elsewhere: boolean }>(await db.execute(beforeSql));
    const afterRows = rowsOf<{ run_id: string; elsewhere: boolean | null }>(await db.execute(afterSql)).filter(
      (r) => r.elsewhere !== null,
    );
    expect(afterRows.map((r) => `${r.elsewhere}:${r.run_id}`)).toEqual(
      beforeRows.map((r) => `${r.elsewhere}:${r.run_id}`),
    );

    const before = await explainSql(db, beforeSql, "agent_run_steps");
    const after = await explainSql(db, afterSql, "agent_run_steps");

    expect(after.seqScans).toBe(0);
    expect(after.buffers).toBeLessThan(before.buffers / 3);
    expect(after.execMs).toBeLessThan(before.execMs);

    // Bad condition: 55 recent empty runs (0 tool calls) trigger the widen fallback for the channel branch.
    const badChannel = await createChannel(db, owner.id, org.id, { name: "empty-burst-bench", visibility: "public" });
    const badOldMsgId = Bun.randomUUIDv7();
    await db.execute(sql`
      with old_run as (
        insert into agent_runs (id, org_id, agent_id, channel_id, thread_root_id, reply_in_thread, trigger_message_id, trigger, hop, status, created_at)
        values (gen_random_uuid(), ${org.id}::uuid, ${agent.id}::uuid, ${badChannel.id}::uuid, ${badOldMsgId}::uuid, false, ${badOldMsgId}::uuid, 'mention'::agent_run_trigger, 1, 'done'::agent_run_status, now() - interval '2 hours')
        returning id, created_at
      )
      insert into agent_run_steps (id, org_id, run_id, seq, kind, data, created_at)
      select gen_random_uuid(), ${org.id}::uuid, id, 1, 'tool_result'::agent_run_step_kind,
        jsonb_build_object('name', 'deploy_step', 'content', 'old action kept', 'isError', false), created_at + interval '1 second'
      from old_run
    `);
    await db.execute(sql`
      insert into agent_runs (id, org_id, agent_id, channel_id, thread_root_id, reply_in_thread, trigger_message_id, trigger, hop, status, created_at)
      select gen_random_uuid(), ${org.id}::uuid, ${agent.id}::uuid, ${badChannel.id}::uuid, r_msg, false, r_msg,
        'mention'::agent_run_trigger, 1, 'done'::agent_run_status, now() - ((56 - g) * interval '1 minute')
      from (select g, gen_random_uuid() as r_msg from generate_series(1, 55) as g) src
    `);
    const badBoundedSql = sql`
      with here_runs as materialized (
        select r.id, r.agent_id, r.channel_id
        from agent_runs r
        where r.org_id = ${org.id}::uuid and r.channel_id = ${badChannel.id}::uuid
          and (r.thread_root_id = r.trigger_message_id and not r.reply_in_thread)
        order by r.created_at desc limit ${ACTION_RUN_WINDOW}
      )
      (select s.data, s.created_at, a.handle, false as elsewhere, c.kind, c.name, r.id as run_id
        from here_runs r
        join agent_run_steps s on s.run_id = r.id and s.kind = 'tool_result'
        join agents a on a.id = r.agent_id
        join channels c on c.id = r.channel_id
        order by s.created_at desc limit 40)
      union all
      select jsonb_build_object('hereRuns', (select count(*)::int from here_runs), 'elsewhereRuns', 0) as data,
        now() as created_at, null as handle, null::boolean as elsewhere, null as kind, null as name, null::uuid as run_id
    `;
    const badWidenSql = sql`
      select s.data, s.created_at, a.handle, false as elsewhere, c.kind, c.name, r.id as run_id
      from agent_run_steps s
      join agent_runs r on r.id = s.run_id
      join agents a on a.id = r.agent_id
      join channels c on c.id = r.channel_id
      where r.org_id = ${org.id}::uuid and r.channel_id = ${badChannel.id}::uuid
        and (r.thread_root_id = r.trigger_message_id and not r.reply_in_thread)
        and s.kind = 'tool_result'
      order by s.created_at desc limit 40
    `;
    const badBounded = await explainSql(db, badBoundedSql, "agent_run_steps");
    const badWiden = await explainSql(db, badWidenSql, "agent_run_steps");
    expect(badWiden.rows).toBe(1);

    if (FULL) {
      console.log(
        JSON.stringify(
          {
            scenario: `2 (${runsPerChannel * 2} runs, ${runsPerChannel * 2 * stepsPerRun} steps)`,
            before,
            after,
            badCondition55EmptyRuns: {
              bounded: badBounded,
              widen: badWiden,
              combinedExecMs: +(badBounded.execMs + badWiden.execMs).toFixed(3),
              combinedTotalMs: +(badBounded.totalMs + badWiden.totalMs).toFixed(3),
              combinedRtt2ms: +(badBounded.totalMs + badWiden.totalMs + 2 * SIMULATED_RTT_MS).toFixed(3),
              combinedBuffers: badBounded.buffers + badWiden.buffers,
            },
            execSpeedup: +(before.execMs / Math.max(0.001, after.execMs)).toFixed(1),
            totalSpeedup: +(before.totalMs / Math.max(0.001, after.totalMs)).toFixed(1),
            rtt2msSpeedup: +((before.totalMs + SIMULATED_RTT_MS) / (after.totalMs + SIMULATED_RTT_MS)).toFixed(1),
            bufferReduction: +(before.buffers / Math.max(1, after.buffers)).toFixed(1),
          },
          null,
          2,
        ),
      );
    }
  });

  test("3: othersHere & siblingRuns with 20 active sibling runs carrying 120KB TOASTed transcripts", async () => {
    const { db, owner, org, general, agent } = await setupBenchOrg();
    const rootMsg = (
      await db
        .insert(schema.messages)
        .values({
          orgId: org.id,
          channelId: general.id,
          authorType: "person",
          authorUserId: owner.id,
          body: "@dev root",
          origin: "app",
        })
        .returning()
    )[0];
    if (!rootMsg) throw new Error("missing rootMsg");

    const siblingCount = 20;
    const transcriptTargetBytes = FULL ? 120_000 : 60_000;
    const runs: (typeof schema.agentRuns.$inferSelect)[] = [];
    for (let i = 0; i <= siblingCount; i++) {
      const [m] = await db
        .insert(schema.messages)
        .values({
          orgId: org.id,
          channelId: general.id,
          threadId: rootMsg.id,
          authorType: "person",
          authorUserId: owner.id,
          body: `sibling task ${i}`,
          origin: "app",
        })
        .returning();
      if (!m) throw new Error("missing msg");
      const [r] = await db
        .insert(schema.agentRuns)
        .values({
          orgId: org.id,
          agentId: agent.id,
          channelId: general.id,
          threadRootId: rootMsg.id,
          triggerMessageId: m.id,
          trigger: "mention",
          hop: 1,
          status: i === 0 ? "running" : i % 4 === 0 ? "waiting_approval" : "running",
          transcript: makeRealisticTranscript(i + 1, transcriptTargetBytes),
        })
        .returning();
      if (!r) throw new Error("missing run");
      runs.push(r);
    }
    const selfRun = runs[0];
    if (!selfRun) throw new Error("missing selfRun");
    await db.execute(sql`analyze agent_runs`);

    // Measure BEFORE (`SELECT *` for 20 sibling runs) vs AFTER (`othersHere` minimal column projection).
    const beforeOthersSql = sql`
      select r.*
      from agent_runs r
      left join approvals a on a.run_id = r.id and a.org_id = ${org.id}::uuid and a.agent_id = ${agent.id}::uuid
        and a.channel_id = ${general.id}::uuid and a.status = 'pending'
      where r.org_id = ${org.id}::uuid and r.agent_id = ${agent.id}::uuid
        and r.id <> ${selfRun.id}::uuid
        and r.status in ('queued', 'running', 'waiting_approval', 'waiting_input')
        and r.channel_id = ${general.id}::uuid
        and r.thread_root_id = ${rootMsg.id}::uuid
      order by a.created_at asc nulls last, r.created_at asc
      limit 20
    `;
    const afterOthersSql = sql`
      select r.id, r.org_id, r.agent_id, r.channel_id, r.thread_root_id, r.reply_in_thread,
        r.trigger_message_id, r.status, r.background, r.brain, r.waiting_machine_id, r.created_at
      from agent_runs r
      left join approvals a on a.run_id = r.id and a.org_id = ${org.id}::uuid and a.agent_id = ${agent.id}::uuid
        and a.channel_id = ${general.id}::uuid and a.status = 'pending'
      where r.org_id = ${org.id}::uuid and r.agent_id = ${agent.id}::uuid
        and r.id <> ${selfRun.id}::uuid
        and r.status in ('queued', 'running', 'waiting_approval', 'waiting_input')
        and r.channel_id = ${general.id}::uuid
        and r.thread_root_id = ${rootMsg.id}::uuid
      order by a.created_at asc nulls last, r.created_at asc
      limit 20
    `;

    // Measure real wire payload size & apples-to-apples JS execution time (exact same join/filter, SELECT * vs projected).
    const iterations = FULL ? 10 : 3;
    const tBefore0 = performance.now();
    let beforeWireBytes = 0;
    for (let i = 0; i < iterations; i++) {
      const beforeRows = await db
        .select({
          run: schema.agentRuns,
          title: schema.approvals.title,
          params: schema.approvals.params,
          status: schema.approvals.status,
        })
        .from(schema.agentRuns)
        .leftJoin(
          schema.approvals,
          and(
            eq(schema.approvals.runId, schema.agentRuns.id),
            eq(schema.approvals.orgId, org.id),
            eq(schema.approvals.agentId, agent.id),
            eq(schema.approvals.channelId, general.id),
            eq(schema.approvals.status, "pending"),
          ),
        )
        .where(
          and(
            eq(schema.agentRuns.orgId, org.id),
            eq(schema.agentRuns.agentId, agent.id),
            eq(schema.agentRuns.channelId, general.id),
            eq(schema.agentRuns.threadRootId, rootMsg.id),
            ne(schema.agentRuns.id, selfRun.id),
          ),
        )
        .limit(20);
      beforeWireBytes = Buffer.byteLength(JSON.stringify(beforeRows.map((r) => r.run)), "utf8");
    }
    const beforeWallMs = (performance.now() - tBefore0) / iterations;

    const tAfter0 = performance.now();
    let afterWireBytes = 0;
    for (let i = 0; i < iterations; i++) {
      const res = await othersHere(db, selfRun);
      expect(res.runs).toHaveLength(siblingCount);
      afterWireBytes = Buffer.byteLength(JSON.stringify(res.runs), "utf8");
    }
    const afterWallMs = (performance.now() - tAfter0) / iterations;

    // Also measure `siblingRuns` direct call wire bytes.
    const beforeSiblingRows = await db
      .select()
      .from(schema.agentRuns)
      .where(
        and(
          eq(schema.agentRuns.orgId, org.id),
          eq(schema.agentRuns.agentId, agent.id),
          eq(schema.agentRuns.channelId, general.id),
          eq(schema.agentRuns.threadRootId, rootMsg.id),
          ne(schema.agentRuns.id, selfRun.id),
        ),
      )
      .limit(3);
    const afterSiblingProjected = await db
      .select(SIBLING_RUN_COLUMNS)
      .from(schema.agentRuns)
      .where(
        and(
          eq(schema.agentRuns.orgId, org.id),
          eq(schema.agentRuns.agentId, agent.id),
          eq(schema.agentRuns.channelId, general.id),
          eq(schema.agentRuns.threadRootId, rootMsg.id),
          ne(schema.agentRuns.id, selfRun.id),
        ),
      )
      .limit(3);
    const siblingBeforeWire = Buffer.byteLength(JSON.stringify(beforeSiblingRows), "utf8");
    const siblingAfterWire = Buffer.byteLength(JSON.stringify(afterSiblingProjected), "utf8");
    const resolvedSiblings = await siblingRuns(db, selfRun);
    expect(resolvedSiblings.length).toBeGreaterThan(0);

    const planBefore = await explainSql(db, beforeOthersSql);
    const planAfter = await explainSql(db, afterOthersSql);

    expect(beforeWireBytes / afterWireBytes).toBeGreaterThan(50);
    expect(siblingBeforeWire / siblingAfterWire).toBeGreaterThan(50);

    if (FULL) {
      console.log(
        JSON.stringify(
          {
            scenario: `3 (${siblingCount} sibling runs x ${Math.round(transcriptTargetBytes / 1000)}KB TOASTed transcripts)`,
            othersHere: {
              beforeWallMs: +beforeWallMs.toFixed(2),
              afterWallMs: +afterWallMs.toFixed(2),
              wallSpeedup: +(beforeWallMs / Math.max(0.01, afterWallMs)).toFixed(1),
              rtt2msSpeedup: +((beforeWallMs + SIMULATED_RTT_MS) / (afterWallMs + SIMULATED_RTT_MS)).toFixed(1),
              beforeWireBytes,
              afterWireBytes,
              wireReduction: +(beforeWireBytes / afterWireBytes).toFixed(1),
              planBefore,
              planAfter,
            },
            siblingRuns: {
              beforeWireBytes: siblingBeforeWire,
              afterWireBytes: siblingAfterWire,
              wireReduction: +(siblingBeforeWire / siblingAfterWire).toFixed(1),
            },
          },
          null,
          2,
        ),
      );
    }
  });
});
