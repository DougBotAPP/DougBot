import { afterEach, describe, expect, test } from "bun:test";
import { noPlatformCredentials } from "@dougbot/adapters";
import { applyExtraSchema, type Database, EXTRA_COLUMNS, eq, rowsOf, schema, sql } from "@dougbot/db";
import { W21_PG18_INDEXES } from "../../db/src/w21-pg18-indexes";
import {
  assertLiveVoiceAllowed,
  BudgetExceededError,
  caches,
  createAgent,
  createModelGateway,
  holdUsageCap,
  MissingCredentialError,
  NotFoundError,
  OrgPausedError,
  orgUsageCapTotals,
  PaidApiBlockedError,
  PersonLimitError,
  setOrgStanding,
  setPersonLimits,
  setUsageCaps,
  UsageCapExceededError,
  updateGuardrailPolicies,
  ValidationError,
  WEB_USAGE_PROVIDER,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

interface ExplainStats {
  planText: string;
  buffersHit: number;
  buffersRead: number;
  totalBuffers: number;
  execMs: number;
}

async function explainAnalyzeBuffers(db: Database, query: ReturnType<typeof sql>): Promise<ExplainStats> {
  const rows = rowsOf<{ "QUERY PLAN": string }>(await db.execute(sql`explain (analyze, buffers) ${query}`));
  const planText = rows.map((r) => r["QUERY PLAN"]).join("\n");
  // Sum buffers from top-level planning/execution lines or root node's `Buffers: shared hit=... read=...`.
  // In PG EXPLAIN (ANALYZE, BUFFERS), the root plan node reports cumulative buffers for the entire plan tree.
  const firstBuf = /Buffers:\s*shared([^\n]+)/.exec(planText)?.[1] ?? "";
  const hit = Number(/hit=(\d+)/.exec(firstBuf)?.[1] ?? 0);
  const read = Number(/read=(\d+)/.exec(firstBuf)?.[1] ?? 0);
  const execMs = Number(/Execution Time:\s*([0-9.]+)\s*ms/.exec(planText)?.[1] ?? 0);
  return { planText, buffersHit: hit, buffersRead: read, totalBuffers: hit + read, execMs };
}

describe("PG 18 / PGlite indexes and O(1) usage-cap rollup DDL", () => {
  test("W21_PG18_INDEXES has no forbidden clauses and is 2x idempotent without double-counting", async () => {
    for (const stmt of W21_PG18_INDEXES) {
      expect(stmt).not.toMatch(/\bconcurrently\b/i);
      expect(stmt).not.toMatch(/\blz4\b/i);
      expect(stmt).not.toMatch(/\bpg_trgm\b/i);
    }
    expect(EXTRA_COLUMNS.filter((s) => /\bconcurrently\b/i.test(s))).toEqual([]);

    f = await setup();
    const day = new Date("2026-08-15T12:00:00.000Z");
    await f.db.insert(schema.usageRecords).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      credentialId: f.credential.id,
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      requestedModel: "claude-sonnet-5-5",
      inputTokens: 1200,
      outputTokens: 300,
      costNanoUsd: 2_500_000_000,
      createdAt: day,
    });

    // Re-apply full EXTRA_COLUMNS twice (simulating schema hash changes across upgrades).
    await applyExtraSchema(f.db, "w21-reapply-1");
    await applyExtraSchema(f.db, "w21-reapply-2");

    const indexes = rowsOf<{ indexname: string }>(
      await f.db.execute(sql`
        select indexname from pg_indexes
        where schemaname = 'public'
          and indexname in (
            'agent_run_steps_org_tool_result_idx',
            'agent_run_steps_run_tool_result_idx',
            'artifact_versions_org_sha256_idx',
            'video_review_versions_org_artifact_idx'
          )
        order by indexname
      `),
    ).map((r) => r.indexname);
    expect(indexes).toEqual([
      "agent_run_steps_org_tool_result_idx",
      "agent_run_steps_run_tool_result_idx",
      "artifact_versions_org_sha256_idx",
      "video_review_versions_org_artifact_idx",
    ]);

    // Rollups were NOT double-counted across 2x re-application.
    const totals = await orgUsageCapTotals(f.db, f.org.id, day);
    expect(totals.workspace).toEqual({ dayUsd: 2.5, monthUsd: 2.5, dayTokens: 1500, monthTokens: 1500 });
  });

  test("EXPLAIN (ANALYZE, BUFFERS) BEFORE -> AFTER on all 3 new indexes", async () => {
    f = await setup();

    // 1. Seed agent_run_steps: 1 run with 600 non-tool_result steps + 5 tool_result steps (plus 30 other runs).
    const [msg] = await f.db
      .insert(schema.messages)
      .values({
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "benchmark",
      })
      .returning();
    if (!msg) throw new Error("no message");
    const [targetRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: msg.id,
        triggerMessageId: msg.id,
        trigger: "mention",
        hop: 1,
      })
      .returning();
    if (!targetRun) throw new Error("no run");

    await f.db.execute(sql`
      insert into agent_run_steps (id, org_id, run_id, seq, kind, data, created_at)
      select
        gen_random_uuid(),
        ${f.org.id}::uuid,
        ${targetRun.id}::uuid,
        g,
        case when g % 4 = 0 then 'tool_result'::agent_run_step_kind else 'model_call'::agent_run_step_kind end,
        jsonb_build_object('name', 'search', 'content', repeat('x', 400)),
        now() - ((2400 - g) * interval '1 second')
      from generate_series(1, 2400) g
    `);

    // 2. Seed 2,500 artifact_versions rows for the org.
    const [artifact] = await f.db
      .insert(schema.artifacts)
      .values({
        orgId: f.org.id,
        kind: "file",
        title: "report.pdf",
        channelId: f.general.id,
        createdByType: "person",
        createdById: f.owner.id,
        updatedByType: "person",
        updatedById: f.owner.id,
      })
      .returning();
    if (!artifact) throw new Error("no artifact");
    const targetSha = "a".repeat(64);
    await f.db.execute(sql`
      insert into artifact_versions
        (id, org_id, artifact_id, version, blob_key, content_type, size, sha256, author_type, author_id, created_at)
      select
        gen_random_uuid(),
        ${f.org.id}::uuid,
        ${artifact.id}::uuid,
        g,
        'blobs/' || g,
        'application/octet-stream',
        1024,
        case when g = 2500 then ${targetSha} else md5(g::text) || md5((g + 1)::text) end,
        'person',
        ${f.owner.id},
        now() - ((2500 - g) * interval '1 second')
      from generate_series(1, 2500) g
    `);

    // 3. Seed 2,500 video_review_versions rows for the org.
    const [review] = await f.db
      .insert(schema.videoReviews)
      .values({
        orgId: f.org.id,
        channelId: f.general.id,
        title: "Launch Cut",
      })
      .returning();
    if (!review) throw new Error("no review");
    const targetArtifactId = Bun.randomUUIDv7();
    await f.db.execute(sql`
      insert into video_review_versions (id, org_id, review_id, version, artifact_id, note, created_at)
      select
        gen_random_uuid(),
        ${f.org.id}::uuid,
        ${review.id}::uuid,
        g,
        case when g = 2500 then ${targetArtifactId}::uuid else gen_random_uuid() end,
        '',
        now()
      from generate_series(1, 2500) g
    `);

    await f.db.execute(sql`analyze agent_run_steps`);
    await f.db.execute(sql`analyze artifact_versions`);
    await f.db.execute(sql`analyze video_review_versions`);

    const qSteps = sql`
      select s.id, s.created_at
      from agent_run_steps s
      where s.run_id = ${targetRun.id}::uuid and s.kind = 'tool_result'
      order by s.created_at desc
      limit 40
    `;
    // Query for an org with zero tool_result steps (the negative check `hasOrgResource` runs on first cold read)
    const emptyOrgId = Bun.randomUUIDv7();
    const qHasToolSteps = sql`
      select id
      from agent_run_steps
      where org_id = ${emptyOrgId}::uuid and kind = 'tool_result'
      limit 1
    `;
    const qArtifact = sql`
      select id, artifact_id, version
      from artifact_versions
      where org_id = ${f.org.id}::uuid and sha256 = ${targetSha}
    `;
    const qVideo = sql`
      select id, review_id, version
      from video_review_versions
      where org_id = ${f.org.id}::uuid and artifact_id = ${targetArtifactId}::uuid
    `;

    // Measure AFTER (with the new indexes active)
    const stepsAfter = await explainAnalyzeBuffers(f.db, qSteps);
    const hasStepsAfter = await explainAnalyzeBuffers(f.db, qHasToolSteps);
    const artifactAfter = await explainAnalyzeBuffers(f.db, qArtifact);
    const videoAfter = await explainAnalyzeBuffers(f.db, qVideo);

    expect(stepsAfter.planText).toContain("agent_run_steps_run_tool_result_idx");
    expect(stepsAfter.planText).not.toContain("Sort Key:");
    expect(hasStepsAfter.planText).toContain("agent_run_steps_org_tool_result_idx");
    expect(artifactAfter.planText).toContain("artifact_versions_org_sha256_idx");
    expect(videoAfter.planText).toContain("video_review_versions_org_artifact_idx");

    // Drop the new indexes temporarily to measure exact BEFORE baseline on identical data
    await f.db.execute(sql`drop index agent_run_steps_run_tool_result_idx`);
    await f.db.execute(sql`drop index agent_run_steps_org_tool_result_idx`);
    await f.db.execute(sql`drop index artifact_versions_org_sha256_idx`);
    await f.db.execute(sql`drop index video_review_versions_org_artifact_idx`);

    const stepsBefore = await explainAnalyzeBuffers(f.db, qSteps);
    const hasStepsBefore = await explainAnalyzeBuffers(f.db, qHasToolSteps);
    const artifactBefore = await explainAnalyzeBuffers(f.db, qArtifact);
    const videoBefore = await explainAnalyzeBuffers(f.db, qVideo);

    expect(stepsAfter.totalBuffers).toBeLessThan(stepsBefore.totalBuffers / 4);
    expect(hasStepsAfter.totalBuffers).toBeLessThan(hasStepsBefore.totalBuffers / 10);
    expect(artifactAfter.totalBuffers).toBeLessThan(artifactBefore.totalBuffers / 5);
    expect(videoAfter.totalBuffers).toBeLessThan(videoBefore.totalBuffers / 5);
  });
});

describe("O(1) trigger-maintained usage-cap rollups and single-check holds", () => {
  test("exact parity across INSERT, UPDATE, DELETE, ROLLBACK, TRUNCATE, web exclusion, null agent & initial backfill", async () => {
    const fx = await setup();
    f = fx;
    const infra = await createAgent(
      fx.db,
      fx.owner.id,
      fx.org.id,
      { name: "Infra", handle: "infra", credentialId: fx.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    const today = new Date("2026-09-14T15:00:00.000Z");
    const earlierMonth = new Date("2026-09-02T08:00:00.000Z");
    const prevMonth = new Date("2026-08-31T23:59:59.999Z");

    const rawTotalsFromUsageRecords = async (at: Date) => {
      const dayStart = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
      const dayEnd = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1));
      const monthStart = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
      const monthEnd = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1));
      const rows = rowsOf<{
        agent_id: string | null;
        day_nano: string;
        month_nano: string;
        day_tokens: string;
        month_tokens: string;
      }>(
        await fx.db.execute(sql`
          select
            agent_id,
            coalesce(sum(cost_nano_usd) filter (where created_at >= ${dayStart.toISOString()}::timestamptz and created_at < ${dayEnd.toISOString()}::timestamptz), 0)::text as day_nano,
            coalesce(sum(cost_nano_usd), 0)::text as month_nano,
            coalesce(sum(input_tokens + output_tokens) filter (where created_at >= ${dayStart.toISOString()}::timestamptz and created_at < ${dayEnd.toISOString()}::timestamptz), 0)::text as day_tokens,
            coalesce(sum(input_tokens + output_tokens), 0)::text as month_tokens
          from usage_records
          where org_id = ${fx.org.id}::uuid
            and created_at >= ${monthStart.toISOString()}::timestamptz
            and created_at < ${monthEnd.toISOString()}::timestamptz
            and provider <> ${WEB_USAGE_PROVIDER}
          group by agent_id
        `),
      );
      const workspace = { dayUsd: 0, monthUsd: 0, dayTokens: 0, monthTokens: 0 };
      const agents = new Map<string, { dayUsd: number; monthUsd: number; dayTokens: number; monthTokens: number }>();
      for (const r of rows) {
        const b = {
          dayUsd: Math.round(Number(r.day_nano)) / 1e9,
          monthUsd: Math.round(Number(r.month_nano)) / 1e9,
          dayTokens: Math.max(0, Math.round(Number(r.day_tokens))),
          monthTokens: Math.max(0, Math.round(Number(r.month_tokens))),
        };
        workspace.dayUsd = Math.round((workspace.dayUsd + b.dayUsd) * 1e9) / 1e9;
        workspace.monthUsd = Math.round((workspace.monthUsd + b.monthUsd) * 1e9) / 1e9;
        workspace.dayTokens += b.dayTokens;
        workspace.monthTokens += b.monthTokens;
        if (r.agent_id) agents.set(r.agent_id, b);
      }
      return { workspace, agents };
    };

    // 1. Direct INSERTs (agent, null agent/router, earlier month, prev month, web excluded)
    const inserted = await f.db
      .insert(schema.usageRecords)
      .values([
        {
          orgId: f.org.id,
          agentId: f.agent.id,
          provider: "anthropic",
          model: "claude-sonnet-5-5",
          requestedModel: "claude-sonnet-5-5",
          inputTokens: 1000,
          outputTokens: 250,
          costNanoUsd: 1_500_000_000,
          createdAt: today,
        },
        {
          orgId: f.org.id,
          agentId: null,
          kind: "router",
          provider: "anthropic",
          model: "claude-haiku-5-5",
          requestedModel: "claude-haiku-5-5",
          inputTokens: 400,
          outputTokens: 100,
          costNanoUsd: 500_000_000,
          createdAt: today,
        },
        {
          orgId: f.org.id,
          agentId: infra.id,
          provider: "anthropic",
          model: "claude-sonnet-5-5",
          requestedModel: "claude-sonnet-5-5",
          inputTokens: 3000,
          outputTokens: 500,
          costNanoUsd: 4_000_000_000,
          createdAt: earlierMonth,
        },
        {
          orgId: f.org.id,
          agentId: f.agent.id,
          provider: "anthropic",
          model: "claude-sonnet-5-5",
          requestedModel: "claude-sonnet-5-5",
          inputTokens: 9999,
          outputTokens: 1,
          costNanoUsd: 50_000_000_000,
          createdAt: prevMonth,
        },
        {
          orgId: f.org.id,
          agentId: f.agent.id,
          provider: WEB_USAGE_PROVIDER,
          model: "web",
          requestedModel: "web",
          inputTokens: 7777,
          outputTokens: 0,
          costNanoUsd: 9_000_000_000,
          createdAt: today,
        },
      ])
      .returning();

    expect(await orgUsageCapTotals(f.db, f.org.id, today)).toEqual(await rawTotalsFromUsageRecords(today));

    // 2. Rolled-back transaction must leave rollups completely unchanged
    await expect(
      fx.db.transaction(async (tx) => {
        await tx.insert(schema.usageRecords).values({
          orgId: fx.org.id,
          agentId: fx.agent.id,
          provider: "anthropic",
          model: "claude-sonnet-5-5",
          requestedModel: "claude-sonnet-5-5",
          inputTokens: 50_000,
          outputTokens: 50_000,
          costNanoUsd: 99_000_000_000,
          createdAt: today,
        });
        throw new Error("rollback_check");
      }),
    ).rejects.toThrow("rollback_check");
    expect(await orgUsageCapTotals(f.db, f.org.id, today)).toEqual(await rawTotalsFromUsageRecords(today));

    // 3. UPDATE cost, tokens, date, agent, and provider (to/from web)
    const firstId = inserted[0]?.id as string;
    await f.db
      .update(schema.usageRecords)
      .set({ costNanoUsd: 3_000_000_000, inputTokens: 2000, createdAt: earlierMonth })
      .where(eq(schema.usageRecords.id, firstId));
    expect(await orgUsageCapTotals(f.db, f.org.id, today)).toEqual(await rawTotalsFromUsageRecords(today));

    // Flip provider to 'web' (removes from rollups) and back (restores)
    await f.db
      .update(schema.usageRecords)
      .set({ provider: WEB_USAGE_PROVIDER })
      .where(eq(schema.usageRecords.id, firstId));
    expect(await orgUsageCapTotals(f.db, f.org.id, today)).toEqual(await rawTotalsFromUsageRecords(today));
    expect((await orgUsageCapTotals(f.db, f.org.id, today)).agents.has(f.agent.id)).toBe(false);

    await f.db.update(schema.usageRecords).set({ provider: "anthropic" }).where(eq(schema.usageRecords.id, firstId));
    expect(await orgUsageCapTotals(f.db, f.org.id, today)).toEqual(await rawTotalsFromUsageRecords(today));

    // 4. DELETE removes rows and cleans up zeroed agent buckets
    await f.db.delete(schema.usageRecords).where(eq(schema.usageRecords.id, firstId));
    expect(await orgUsageCapTotals(f.db, f.org.id, today)).toEqual(await rawTotalsFromUsageRecords(today));
    expect((await orgUsageCapTotals(f.db, f.org.id, today)).agents.has(f.agent.id)).toBe(false);

    // 5. Simulate pre-existing rows backfilled when trigger is installed on an upgraded DB
    await f.db.execute(sql`drop trigger usage_records_cap_rollups_trg on public.usage_records`);
    await f.db.execute(sql`delete from dougbot_rollups.usage_cap_rollups`);
    await f.db.insert(schema.usageRecords).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      requestedModel: "claude-sonnet-5-5",
      inputTokens: 600,
      outputTokens: 400,
      costNanoUsd: 1_250_000_000,
      createdAt: today,
    });
    await applyExtraSchema(f.db, "w21-backfill-check");
    expect(await orgUsageCapTotals(f.db, f.org.id, today)).toEqual(await rawTotalsFromUsageRecords(today));

    // 6. TRUNCATE empties rollups cleanly
    await f.db.execute(sql`truncate table public.usage_records`);
    expect(await orgUsageCapTotals(f.db, f.org.id, today)).toEqual({
      workspace: { dayUsd: 0, monthUsd: 0, dayTokens: 0, monthTokens: 0 },
      agents: new Map(),
    });
  });

  test("O(1) rollup scans >50x fewer buffers than full-month usage_records scan on 20,000 rows & collapses hold pre-check", async () => {
    f = await setup();
    const now = new Date("2026-09-20T12:00:00.000Z");

    // Seed 20,000 usage_records across the month via backfill (fast bulk insert, then atomic backfill via applyExtraSchema).
    await f.db.execute(sql`drop trigger usage_records_cap_rollups_trg on public.usage_records`);
    await f.db.execute(sql`
      insert into usage_records
        (id, org_id, agent_id, kind, provider, model, requested_model, input_tokens, output_tokens, cost_nano_usd, created_at)
      select
        gen_random_uuid(),
        ${f.org.id}::uuid,
        ${f.agent.id}::uuid,
        'agent'::usage_kind,
        'anthropic',
        'claude-sonnet-5-5',
        'claude-sonnet-5-5',
        10,
        5,
        1000,
        '2026-09-01T00:00:00Z'::timestamptz + ((g % 20) * interval '1 day') + ((g % 3600) * interval '1 second')
      from generate_series(1, 20000) g
    `);
    await applyExtraSchema(f.db, "w21-10k-backfill");
    // Seed multi-org rollup rows so the planner exercises the B-tree primary key index on usage_cap_rollups.
    await f.db.execute(sql`
      insert into dougbot_rollups.usage_cap_rollups
        (org_id, period_kind, period_start, agent_key, cost_nano_usd, tokens, row_count)
      select
        gen_random_uuid(),
        'd',
        '2026-09-20'::date,
        gen_random_uuid(),
        1000,
        15,
        1
      from generate_series(1, 1000) g
    `);
    await f.db.execute(sql`analyze usage_records`);
    await f.db.execute(sql`analyze dougbot_rollups.usage_cap_rollups`);

    // Compare BEFORE (legacy full-month scan of usage_records) vs AFTER (O(1) rollup PK index probe)
    const legacyScan = await explainAnalyzeBuffers(
      f.db,
      sql`
        select
          agent_id,
          coalesce(sum(cost_nano_usd) filter (where created_at >= '2026-09-20T00:00:00Z'::timestamptz and created_at < '2026-09-21T00:00:00Z'::timestamptz), 0),
          coalesce(sum(cost_nano_usd), 0),
          coalesce(sum(input_tokens + output_tokens) filter (where created_at >= '2026-09-20T00:00:00Z'::timestamptz and created_at < '2026-09-21T00:00:00Z'::timestamptz), 0),
          coalesce(sum(input_tokens + output_tokens), 0)
        from usage_records
        where org_id = ${f.org.id}::uuid
          and created_at >= '2026-09-01T00:00:00Z'::timestamptz
          and created_at < '2026-10-01T00:00:00Z'::timestamptz
          and provider <> 'web'
        group by agent_id
      `,
    );
    const o1Rollup = await explainAnalyzeBuffers(
      f.db,
      sql`
        select
          nullif(agent_key, '00000000-0000-0000-0000-000000000000'::uuid) as agent_id,
          coalesce(sum(cost_nano_usd) filter (where period_kind = 'd'), 0)::bigint as day_nano,
          coalesce(sum(cost_nano_usd) filter (where period_kind = 'm'), 0)::bigint as month_nano,
          coalesce(sum(tokens) filter (where period_kind = 'd'), 0)::bigint as day_tokens,
          coalesce(sum(tokens) filter (where period_kind = 'm'), 0)::bigint as month_tokens
        from (
          select period_kind, agent_key, cost_nano_usd, tokens
          from dougbot_rollups.usage_cap_rollups
          where org_id = ${f.org.id}::uuid and period_kind = 'd' and period_start = '2026-09-20'::date and row_count > 0
          union all
          select period_kind, agent_key, cost_nano_usd, tokens
          from dougbot_rollups.usage_cap_rollups
          where org_id = ${f.org.id}::uuid and period_kind = 'm' and period_start = '2026-09-01'::date and row_count > 0
        ) r
        group by agent_key
      `,
    );

    expect(o1Rollup.planText).toContain("usage_cap_rollups_pkey");
    expect(o1Rollup.totalBuffers).toBeLessThanOrEqual(8);
    expect(o1Rollup.totalBuffers).toBeLessThan(legacyScan.totalBuffers / 50);

    // Verify holdUsageCap enforces exact limits in 1 locked CTE without duplicate pre-check scans
    await setUsageCaps(f.db, f.owner.id, f.org.id, {
      stops: "everything",
      workspace: { monthlyTokens: 400_000 },
    });
    const held = await holdUsageCap(f.db, f.org.id, {
      agentId: f.agent.id,
      personWaiting: false,
      enforce: true,
      estimate: { nanoUsd: 1000, tokens: 100 },
      now: () => now,
      waitMs: 0,
    });
    expect(held).not.toBeNull();
    await held?.release();

    // Lower monthly cap below 300,000 used tokens: enforce=true refuses with byHolds=false
    await setUsageCaps(f.db, f.owner.id, f.org.id, {
      stops: "everything",
      workspace: { monthlyTokens: 300_000 },
    });
    const err = await holdUsageCap(f.db, f.org.id, {
      agentId: f.agent.id,
      personWaiting: false,
      enforce: true,
      estimate: { nanoUsd: 1000, tokens: 100 },
      now: () => now,
      waitMs: 0,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UsageCapExceededError);
    expect((err as UsageCapExceededError).byHolds).toBe(false);
    expect((err as UsageCapExceededError).used).toBe(300_000);
  });
});

describe("gateway pre-LLM parallel waterfall & exact error precedence", () => {
  test("executes pre-flight checks concurrently in Promise.all (key unwrap overlaps standing/budget/guardrails/person)", async () => {
    const fx = await setup({ reply: () => ({ chunks: ["ok"], usage: { inputTokens: 10, outputTokens: 5 } }) });
    f = fx;
    const member = await addMember(fx.db, fx.org.id, "member", "Caio");
    // Delay KMS key unwrap AND pre-LLM DB reads by 40ms each to prove true Promise.all concurrency
    // and measure exact pre-LLM latency (`providerStart - callStart`) vs cumulative serial work.
    const DELAY_MS = 60;
    let inFlight = 0;
    let maxConcurrent = 0;
    let preFlightOpCount = 0;
    let opElapsedSumMs = 0;
    let providerReachedAt = 0;

    const track = async <T>(fn: () => Promise<T>): Promise<T> => {
      const counting = providerReachedAt === 0;
      const opStart = counting ? performance.now() : 0;
      if (counting) {
        inFlight++;
        preFlightOpCount++;
        if (inFlight > maxConcurrent) maxConcurrent = inFlight;
      }
      try {
        if (counting) await Bun.sleep(DELAY_MS);
        return await fn();
      } finally {
        if (counting) {
          opElapsedSumMs += performance.now() - opStart;
          inFlight--;
        }
      }
    };

    const delayedWrapper = {
      id: fx.keyWrapper.id,
      wrap: (dek: Uint8Array, aad: string) => fx.keyWrapper.wrap(dek, aad),
      unwrap: (wrapped: string, aad: string) => track(() => fx.keyWrapper.unwrap(wrapped, aad)),
    };

    const proxiedDb = new Proxy(fx.db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return (...args: unknown[]) => {
            const builder = (target.select as (...a: unknown[]) => unknown)(...args);
            const wrapPromise = (obj: unknown): unknown =>
              new Proxy(obj as object, {
                get(t, p, r) {
                  if (p === "then") {
                    return (onFulfilled: (v: unknown) => unknown, onRejected: (e: unknown) => unknown) =>
                      track(() => Promise.resolve(t as PromiseLike<unknown>)).then(onFulfilled, onRejected);
                  }
                  const val = Reflect.get(t, p, r);
                  return typeof val === "function" ? (...a: unknown[]) => wrapPromise(val.apply(t, a)) : val;
                },
              });
            return wrapPromise(builder);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as Database;

    await setPersonLimits(fx.db, fx.owner.id, fx.org.id, {
      default: 500_000_000_000,
      roles: {},
      people: {},
      onLimit: "block",
      warn: true,
    });
    caches.orgs.clear();
    caches.credentials.clear();
    caches.agents.clear();

    const gateway = createModelGateway({
      db: proxiedDb,
      keyWrappers: [delayedWrapper],
      platformCredentials: noPlatformCredentials,
      providers: {
        anthropic: {
          ...fx.provider,
          stream: async (req, io) => {
            providerReachedAt = performance.now();
            return fx.provider.stream(req, io);
          },
        },
      },
    });

    const t0 = performance.now();
    const res = await gateway.stream({
      orgId: fx.org.id,
      agentId: fx.agent.id,
      agent: { ...fx.agent, monthlyBudgetNanoUsd: null },
      personId: member.id,
      system: "sys",
      messages: [{ role: "user", content: "hello" }],
      maxTokens: 50,
      onDelta: () => {},
    });
    const preLlmMs = providerReachedAt - t0;

    expect(res.text).toBe("ok");
    // At least 5 independent pre-flight reads execute concurrently in Wave 1!
    expect(maxConcurrent).toBeGreaterThanOrEqual(5);
    expect(preFlightOpCount).toBeGreaterThanOrEqual(6);
    // Wall-clock pre-LLM latency is far below the sum of individual pre-flight durations (serial = ~1.0x; parallel < 0.65x),
    // invariant to CPU load or timer jitter.
    expect(preLlmMs).toBeLessThan(opElapsedSumMs * 0.65);
  });

  test("preserves exact error precedence across standing, archived agent, model, key, guardrails, person limit, usage cap and budget", async () => {
    const fx = await setup({ budgetNanoUsd: 1 });
    f = fx;
    const member = await addMember(fx.db, fx.org.id, "member", "Bia");
    const budgetAlerts: string[] = [];
    const gateway = createModelGateway({
      db: fx.db,
      keyWrappers: [fx.keyWrapper],
      platformCredentials: noPlatformCredentials,
      providers: { anthropic: fx.provider },
      onBudgetThreshold: (e) => {
        budgetAlerts.push(e.level);
      },
    });

    const call = (overrides: Partial<Parameters<typeof gateway.stream>[0]> = {}) =>
      gateway.stream({
        orgId: fx.org.id,
        agentId: fx.agent.id,
        agent: fx.agent,
        personId: member.id,
        system: "sys",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 50,
        onDelta: () => {},
        ...overrides,
      });

    // Stack EVERY failure simultaneously:
    // - Budget is 0 (BudgetExceededError)
    // - Usage cap is reached (UsageCapExceededError)
    await fx.db.insert(schema.usageRecords).values({
      orgId: fx.org.id,
      agentId: fx.agent.id,
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      requestedModel: "claude-sonnet-5-5",
      inputTokens: 1000,
      outputTokens: 0,
      costNanoUsd: 5_000_000_000,
    });
    await setUsageCaps(fx.db, fx.owner.id, fx.org.id, { stops: "everything", workspace: { dailyTokens: 100 } });
    // - Person limit is reached (PersonLimitError; owners are exempt per ADR 0141 so we test with a member)
    await fx.db.insert(schema.personUsageMonths).values({
      orgId: fx.org.id,
      personId: member.id,
      periodStart: `${new Date().toISOString().slice(0, 8)}01`,
      spentNanoUsd: 5_000_000_000,
    });
    await setPersonLimits(fx.db, fx.owner.id, fx.org.id, {
      default: 1_000_000_000,
      roles: {},
      people: {},
      onLimit: "block",
      warn: true,
    });
    // - Paid APIs blocked (PaidApiBlockedError)
    await updateGuardrailPolicies(fx.db, fx.owner.id, fx.org.id, {
      aiSources: { blockPaidApis: true, allowFreeModels: true },
    });
    // - Standing on hold (OrgPausedError)
    await setOrgStanding({ db: fx.db }, fx.org.id, { state: "hold", reason: "test", note: null, notice: "silent" });

    // 1. Standing (OrgPausedError) beats archived agent, unknown model, missing key, guardrails, person, cap, budget!
    await expect(
      call({ agent: { ...fx.agent, archivedAt: new Date(), model: "unknown-model", credentialId: null } }),
    ).rejects.toBeInstanceOf(OrgPausedError);

    // Lift standing -> 2. Archived agent (NotFoundError) beats unknown model / key / guardrails / person / cap / budget!
    await setOrgStanding({ db: fx.db }, fx.org.id, { state: "active", reason: null, note: null, notice: "silent" });
    await expect(
      call({ agent: { ...fx.agent, archivedAt: new Date(), model: "unknown-model", credentialId: null } }),
    ).rejects.toBeInstanceOf(NotFoundError);

    // 3. Unknown model (ValidationError) beats missing key / guardrails / person / cap / budget!
    await expect(call({ agent: { ...fx.agent, model: "not-in-catalog" } })).rejects.toBeInstanceOf(ValidationError);

    // 4. Missing provider / key (MissingCredentialError) beats guardrails / person / cap / budget!
    await expect(call({ agent: { ...fx.agent, credentialId: crypto.randomUUID() } })).rejects.toBeInstanceOf(
      MissingCredentialError,
    );

    // 5. PaidApiBlockedError beats PersonLimitError / UsageCapExceededError / BudgetExceededError!
    await expect(call()).rejects.toBeInstanceOf(PaidApiBlockedError);

    // Lift paid API block -> 6. PersonLimitError beats UsageCapExceededError / BudgetExceededError!
    await updateGuardrailPolicies(fx.db, fx.owner.id, fx.org.id, {
      aiSources: { blockPaidApis: false, allowFreeModels: true },
    });
    await expect(call()).rejects.toBeInstanceOf(PersonLimitError);
    await expect(assertLiveVoiceAllowed(fx.db, fx.org.id, fx.agent, member.id)).rejects.toBeInstanceOf(
      PersonLimitError,
    );

    // Lift person limit -> 7. UsageCapExceededError beats BudgetExceededError (and does NOT emit budget alert)!
    await setPersonLimits(fx.db, fx.owner.id, fx.org.id, {
      default: null,
      roles: {},
      people: {},
      onLimit: "notify",
      warn: true,
    });
    await expect(call()).rejects.toBeInstanceOf(UsageCapExceededError);
    expect(budgetAlerts).toEqual([]);
    await expect(assertLiveVoiceAllowed(fx.db, fx.org.id, fx.agent, member.id)).rejects.toBeInstanceOf(
      UsageCapExceededError,
    );

    // Lift usage cap -> 8. BudgetExceededError fires cleanly!
    await setUsageCaps(fx.db, fx.owner.id, fx.org.id, { stops: "everything", workspace: {} });
    await expect(call()).rejects.toBeInstanceOf(BudgetExceededError);
    expect(budgetAlerts).toEqual(["exhausted"]);

    // Also verify complete() standing > unknown model > missing key > paid API block precedence
    await updateGuardrailPolicies(fx.db, fx.owner.id, fx.org.id, {
      aiSources: { blockPaidApis: true, allowFreeModels: true },
    });
    await expect(
      gateway.complete({
        orgId: fx.org.id,
        kind: "summary",
        model: "claude-sonnet-5-5",
        system: "s",
        messages: [{ role: "user", content: "x" }],
        maxTokens: 10,
      }),
    ).rejects.toBeInstanceOf(PaidApiBlockedError);

    await setOrgStanding({ db: fx.db }, fx.org.id, { state: "hold", reason: "test", note: null, notice: "silent" });
    await expect(
      gateway.complete({
        orgId: fx.org.id,
        kind: "summary",
        model: "not-in-catalog",
        system: "s",
        messages: [{ role: "user", content: "x" }],
        maxTokens: 10,
      }),
    ).rejects.toBeInstanceOf(OrgPausedError);
  });
});
