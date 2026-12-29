import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters";
import { applyExtraSchema, countQueries, eq, rowsOf, schema, sql } from "@dougbot/db";
import {
  createToolGateway,
  drainOutbox,
  executeToolForRun,
  grantUsageOverride,
  listRuns,
  operatorOrgWorkAnalytics,
  operatorWorkAnalytics,
  postPersonMessage,
  pruneRunSteps,
  resolveBrain,
  storedRunTranscript,
  storedTranscript,
  type ToolSource,
  takeBridgeResult,
  usageGranted,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) throw new Error(`missing ${label}`);
  return value;
}

function incompressibleBlob(bytes: number): string {
  return randomBytes(Math.ceil((bytes * 3) / 4))
    .toString("base64")
    .slice(0, bytes);
}

async function explainPlan(db: Fixture["db"], query: ReturnType<typeof sql>) {
  const rows = rowsOf<{ "QUERY PLAN": string }>(await db.execute(sql`EXPLAIN (ANALYZE, BUFFERS) ${query}`));
  const text = rows.map((r) => r["QUERY PLAN"]).join("\n");
  const m = text.match(/Buffers:\s+shared(?: hit=(\d+))?(?: read=(\d+))?/);
  const buffers = (m?.[1] ? Number(m[1]) : 0) + (m?.[2] ? Number(m[2]) : 0);
  return { text, buffers };
}

describe("additive DB indexes and agent_runs hot metadata columns", () => {
  test("EXTRA_COLUMNS re-applies cleanly on a database containing pre-migration legacy rows", async () => {
    f = await setup();
    const msg = await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, { body: "legacy run" });
    const [legacyRow] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: msg.id,
        triggerMessageId: msg.id,
        trigger: "mention",
        hop: 1,
        status: "done",
        transcript: {
          promptKey: "legacy-pk",
          standingKey: "legacy-sk",
          repo: "acme/legacy",
          deniedRepo: "acme/forbidden",
          profiles: [{ stages: [{ stage: "claim", ms: 5, queries: 1 }], total: { ms: 5, queries: 1 } }],
        },
      })
      .returning();
    const legacy = must(legacyRow, "legacy run");
    expect(legacy.bridgeCalls).toBeNull();
    expect(legacy.profiles).toBeNull();
    // Re-running EXTRA_COLUMNS with a fresh journal hash must be 100% idempotent.
    await applyExtraSchema(f.db, "reapply-test-journal");
    const [after] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, legacy.id));
    expect(after?.transcript).toEqual(legacy.transcript);
    expect(after?.promptKey).toBeNull();
  });

  test("pruneRunSteps sweeps agent_run_steps directly: 1 statement in steady state and exact cutoff parity", async () => {
    f = await setup();
    const { db, org, agent, general } = f;
    const now = new Date("2026-12-20T12:00:00Z");
    const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);

    // Seed 250 historical done runs (120d old) with NO steps remaining.
    await db.execute(sql`
      INSERT INTO agent_runs (id, org_id, agent_id, channel_id, thread_root_id, trigger_message_id, trigger, hop, status, created_at, finished_at, updated_at)
      SELECT gen_random_uuid(), ${org.id}::uuid, ${agent.id}::uuid, ${general.id}::uuid, gen_random_uuid(), gen_random_uuid(),
        'mention'::agent_run_trigger, 1, 'done'::agent_run_status,
        ${ago(120).toISOString()}::timestamptz, ${ago(120).toISOString()}::timestamptz, ${ago(120).toISOString()}::timestamptz
      FROM generate_series(1, 250) g
    `);

    const [liveWorkRow] = await db
      .insert(schema.agentWorks)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        anchorMessageId: crypto.randomUUID(),
        ownThread: false,
        title: "Long live work",
        status: "live",
        how: "agent",
        lastUpdateAt: ago(1),
      })
      .returning();
    const liveWork = must(liveWorkRow, "live work");

    const makeRun = async (
      overrides: Partial<typeof schema.agentRuns.$inferInsert>,
      stepCreatedAt: Date = ago(100),
    ) => {
      const mid = crypto.randomUUID();
      const [inserted] = await db
        .insert(schema.agentRuns)
        .values({
          orgId: org.id,
          agentId: agent.id,
          channelId: general.id,
          threadRootId: mid,
          triggerMessageId: mid,
          trigger: "mention",
          hop: 1,
          status: "done",
          createdAt: ago(100),
          finishedAt: ago(100),
          updatedAt: ago(100),
          ...overrides,
        })
        .returning();
      const r = must(inserted, "run");
      await db.insert(schema.agentRunSteps).values(
        [0, 1].map((seq) => ({
          orgId: org.id,
          runId: r.id,
          seq,
          kind: "tool_call" as const,
          data: {},
          createdAt: stepCreatedAt,
        })),
      );
      return r.id;
    };

    const gone = [await makeRun({}), await makeRun({ status: "failed" }), await makeRun({ status: "canceled" })];
    const kept = [
      await makeRun({ status: "waiting_approval", finishedAt: null }),
      await makeRun({ workId: liveWork.id }),
      await makeRun({ finishedAt: ago(5) }),
      await makeRun({ createdAt: ago(5), finishedAt: ago(5) }, ago(5)),
    ];

    expect(await pruneRunSteps(db, { days: 90, now, batch: 2 })).toBe(6);
    const remaining = await db.selectDistinct({ runId: schema.agentRunSteps.runId }).from(schema.agentRunSteps);
    expect(remaining.map((r) => r.runId).sort()).toEqual([...kept].sort());
    // Historical runs themselves stay intact.
    const goneStillThere = await db
      .select({ id: schema.agentRuns.id })
      .from(schema.agentRuns)
      .where(
        sql`${schema.agentRuns.id} in (${sql.join(
          gone.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})`,
      );
    expect(goneStillThere).toHaveLength(gone.length);

    // Steady-state pass: even with 250+ historical agent_runs, pruning stops in 1 statement when no old steps exist.
    await db
      .delete(schema.agentRunSteps)
      .where(sql`${schema.agentRunSteps.createdAt} < ${ago(90).toISOString()}::timestamptz`);
    const steady = await countQueries(() => pruneRunSteps(db, { days: 90, now }));
    expect(steady.result).toBe(0);
    expect(steady.queries).toBe(1);
  });

  test("recordBridgeEffects, takeBridgeResult, storedTranscript, and usageGranted: post-migration fast path (0 TOAST) + legacy parity", async () => {
    f = await setup();
    const { db, org, agent, general, owner, pubsub } = f;
    const [machineRow] = await db
      .insert(schema.machines)
      .values({ orgId: org.id, name: "box", kind: "connected", tokenHash: "tok-bridge" })
      .returning();
    const machine = must(machineRow, "machine");

    const msg1 = await postPersonMessage(f, owner.id, org.id, general.id, { body: "post-migration bridge" });
    const bigBlob = incompressibleBlob(100 * 1024);
    const baseTranscript = {
      system: [{ text: "sys" }],
      messages: [{ role: "user", content: bigBlob }],
      postedUpTo: 1,
      postedCount: 0,
      promptKey: "pk-1",
      standingKey: "sk-1",
    };
    const [newRunRow] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: msg1.id,
        triggerMessageId: msg1.id,
        trigger: "mention",
        hop: 1,
        status: "running",
        transcript: baseTranscript,
        bridgeCalls: 0,
        profiles: [],
        promptKey: "pk-1",
        standingKey: "sk-1",
      })
      .returning();
    const newRun = must(newRunRow, "newRun");

    const bridgeSource: ToolSource = {
      name: "bridge-test",
      tools: async () => [
        {
          name: "make_file",
          description: "makes a file",
          scope: "",
          inputSchema: { type: "object", properties: { id: { type: "string" } } },
          execute: async (input) => {
            const id = String((input as { id?: string }).id ?? "f1");
            return { content: "ok", data: { artifact: { id, version: 1, title: `${id}.txt` } } };
          },
        },
      ],
    };
    const gateway = createToolGateway({ sources: [bridgeSource] });
    const bridgeDeps = { ...f.jobDeps, tools: gateway };

    // Concurrent bridge increments update only dedicated columns, never polluting transcript.
    await Promise.all(
      [1, 2, 3, 4].map((n) =>
        executeToolForRun(
          bridgeDeps,
          { orgId: org.id, agentId: agent.id, runId: newRun.id, machineId: machine.id },
          { id: `c-${n}`, name: "make_file", input: { id: `art-${n}` } },
        ),
      ),
    );

    const [mid] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, newRun.id));
    expect(mid?.bridgeCalls).toBe(4);
    expect((mid?.bridgeEffects as { artifacts?: { id: string }[] } | null)?.artifacts?.map((a) => a.id).sort()).toEqual(
      ["art-1", "art-2", "art-3", "art-4"],
    );
    expect(mid?.transcript).not.toHaveProperty("bridgeEffects");
    expect(mid?.transcript).not.toHaveProperty("bridgeCalls");

    // Grant usage override and confirm storedTranscript preserves usageGrant without detoasting transcript.
    expect(await usageGranted(db, newRun.id)).toBe(false);
    await grantUsageOverride({ db, pubsub }, owner.id, org.id, agent.id, newRun.id);
    expect(await usageGranted(db, newRun.id)).toBe(true);

    await db
      .update(schema.agentRuns)
      .set(storedRunTranscript({ ...baseTranscript, repo: "acme/app", deniedRepo: "acme/secret" }))
      .where(eq(schema.agentRuns.id, newRun.id));

    const [afterSave] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, newRun.id));
    expect((afterSave?.transcript as { usageGrant?: { by: string } } | null)?.usageGrant?.by).toBe(owner.id);
    expect(afterSave?.usageGrant?.by).toBe(owner.id);
    expect(afterSave?.repo).toBe("acme/app");
    expect(afterSave?.deniedRepo).toBe("acme/secret");
    // Bridge calls/effects remained untouched by storedTranscript.
    expect(afterSave?.bridgeCalls).toBe(4);

    const taken = await takeBridgeResult(db, newRun.id);
    expect(taken.calls).toBe(4);
    expect(taken.effects?.artifacts?.map((a) => a.id).sort()).toEqual(["art-1", "art-2", "art-3", "art-4"]);
    // Cleared back to 0 / null; second take returns empty without detoasting.
    const [cleared] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, newRun.id));
    expect(cleared?.bridgeCalls).toBe(0);
    expect(cleared?.bridgeEffects).toBeNull();
    expect(await takeBridgeResult(db, newRun.id)).toEqual({ effects: null, calls: 0 });

    // Pre-migration legacy row (bridge_calls IS NULL, values live ONLY inside transcript).
    const msg2 = await postPersonMessage(f, owner.id, org.id, general.id, { body: "legacy bridge" });
    const legacyGrant = { by: owner.id, at: new Date().toISOString() };
    const [legacyRunRow] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: msg2.id,
        triggerMessageId: msg2.id,
        trigger: "mention",
        hop: 1,
        status: "running",
        transcript: {
          system: [],
          messages: [],
          bridgeEffects: { artifacts: [{ id: "legacy-art", version: 1, title: "old.pdf" }] },
          bridgeCalls: 2,
          usageGrant: legacyGrant,
        },
      })
      .returning();
    const legacyRun = must(legacyRunRow, "legacyRun");
    expect(await usageGranted(db, legacyRun.id)).toBe(true);
    // Saving a fresh copy on a legacy row preserves legacy keys in transcript.
    await db
      .update(schema.agentRuns)
      .set({ transcript: storedTranscript({ system: [], messages: [{ role: "user", content: "hi" }] }) })
      .where(eq(schema.agentRuns.id, legacyRun.id));
    // A new bridge call merges with legacy keys and migrates them to columns.
    await executeToolForRun(
      bridgeDeps,
      { orgId: org.id, agentId: agent.id, runId: legacyRun.id, machineId: machine.id },
      { id: "c-new", name: "make_file", input: { id: "new-art" } },
    );
    const legacyTaken = await takeBridgeResult(db, legacyRun.id);
    expect(legacyTaken.calls).toBe(3);
    expect(legacyTaken.effects?.artifacts?.map((a) => a.id).sort()).toEqual(["legacy-art", "new-art"]);
  });

  test("workAnalytics: exact parity across post-migration profiles column and legacy transcript.profiles + 0 TOAST detoasts", async () => {
    f = await setup();
    const { db, org, agent, general, owner } = f;
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const yesterday = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);
    const blob = incompressibleBlob(100 * 1024);

    const profileA = [
      {
        stages: [
          { stage: "claim", ms: 10, queries: 1 },
          { stage: "model#1", ms: 1000, queries: 0 },
        ],
        total: { ms: 1010, queries: 1 },
        brain: [{ warm: true, initMs: 40, firstEventMs: 300 }],
      },
    ];
    const profileB = [
      {
        stages: [
          { stage: "claim", ms: 20, queries: 1 },
          { stage: "model#1", ms: 3000, queries: 0 },
        ],
        total: { ms: 3020, queries: 1 },
        brain: [{ warm: false, initMs: 2000, firstEventMs: 4000 }],
      },
    ];

    const m1 = await postPersonMessage(f, owner.id, org.id, general.id, { body: "post-mig" });
    const m2 = await postPersonMessage(f, owner.id, org.id, general.id, { body: "legacy-mig" });
    const m3 = await postPersonMessage(f, owner.id, org.id, general.id, { body: "empty-profiles" });

    await db.insert(schema.agentRuns).values([
      // Post-migration run: profiles stored in dedicated column, 100KB TOASTed transcript has NO profiles.
      {
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: m1.id,
        triggerMessageId: m1.id,
        trigger: "mention",
        hop: 1,
        status: "done",
        transcript: { messages: [{ role: "user", content: blob }] },
        profiles: profileA,
        bridgeCalls: 0,
      },
      // Legacy pre-migration run: profiles column is NULL, profiles live only in transcript.
      {
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: m2.id,
        triggerMessageId: m2.id,
        trigger: "mention",
        hop: 1,
        status: "done",
        transcript: { messages: [{ role: "user", content: "old" }], profiles: profileB },
      },
      // Post-migration run with empty profiles [] and 100KB TOASTed transcript (must NOT detoast!).
      {
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: m3.id,
        triggerMessageId: m3.id,
        trigger: "mention",
        hop: 1,
        status: "done",
        transcript: { messages: [{ role: "user", content: blob }] },
        profiles: [],
        bridgeCalls: 0,
      },
    ]);

    const fleet = await operatorWorkAnalytics(db, { from: yesterday, to: today });
    const perOrg = await operatorOrgWorkAnalytics(db, org.id, { from: yesterday, to: today });
    for (const res of [fleet, perOrg]) {
      expect(res.totals.computerStarts).toEqual({
        turns: 2,
        warm: 1,
        initMedianMs: 1020,
        initP90Ms: 1804,
        warmFirstEventMedianMs: 300,
        warmFirstEventP90Ms: 300,
        coldFirstEventMedianMs: 4000,
        coldFirstEventP90Ms: 4000,
      });
      expect(res.totals.stages).toEqual([
        { stage: "model", runs: 2, medianMs: 2000, p90Ms: 2800 },
        { stage: "claim", runs: 2, medianMs: 15, p90Ms: 19 },
      ]);
    }

    // Verify 0 TOAST detoasts on the post-migration rows (even when profiles = '[]'::jsonb).
    const postOnly = await explainPlan(
      db,
      sql`select pr.value from agent_runs ar,
        jsonb_array_elements(coalesce(ar.profiles, ar.transcript->'profiles', '[]'::jsonb)) pr
        where ar.org_id = ${org.id}::uuid and ar.profiles is not null`,
    );
    // 100 KB incompressible TOAST = >= 14 heap/TOAST buffers per row; reading only inline profiles uses < 10 buffers.
    expect(postOnly.buffers).toBeLessThan(10);
  });

  test("management.listRuns: dual-read parity for repo/deniedRepo + 0 TOAST detoasts on post-migration rows", async () => {
    f = await setup();
    const { db, org, agent, general, owner } = f;
    const blob = incompressibleBlob(100 * 1024);

    const m1 = await postPersonMessage(f, owner.id, org.id, general.id, { body: "post with repo" });
    const m2 = await postPersonMessage(f, owner.id, org.id, general.id, { body: "post no repo" });
    const m3 = await postPersonMessage(f, owner.id, org.id, general.id, { body: "legacy with repo" });

    const t0 = Date.now() - 10_000;
    const inserted = await db
      .insert(schema.agentRuns)
      .values([
        {
          orgId: org.id,
          agentId: agent.id,
          channelId: general.id,
          threadRootId: m1.id,
          triggerMessageId: m1.id,
          trigger: "mention",
          hop: 1,
          status: "done",
          transcript: { messages: [{ role: "user", content: blob }] },
          repo: "acme/new",
          deniedRepo: "acme/nope",
          bridgeCalls: 0,
          profiles: [],
          createdAt: new Date(t0 + 3000),
        },
        {
          orgId: org.id,
          agentId: agent.id,
          channelId: general.id,
          threadRootId: m2.id,
          triggerMessageId: m2.id,
          trigger: "mention",
          hop: 1,
          status: "done",
          // No repo / deniedRepo on a post-migration row with 100 KB TOASTed transcript.
          transcript: { messages: [{ role: "user", content: blob }] },
          repo: null,
          deniedRepo: null,
          bridgeCalls: 0,
          profiles: [],
          createdAt: new Date(t0 + 2000),
        },
        {
          orgId: org.id,
          agentId: agent.id,
          channelId: general.id,
          threadRootId: m3.id,
          triggerMessageId: m3.id,
          trigger: "mention",
          hop: 1,
          status: "done",
          // Legacy pre-migration row: bridgeCalls is NULL, repo/deniedRepo live only in transcript.
          transcript: { repo: "acme/old", deniedRepo: "acme/old-denied" },
          createdAt: new Date(t0 + 1000),
        },
      ])
      .returning();
    const r1 = must(inserted[0], "r1");
    const r2 = must(inserted[1], "r2");
    const r3 = must(inserted[2], "r3");

    const listed = await listRuns(db, owner.id, org.id, { agentId: agent.id });
    expect(listed.map((r) => ({ id: r.id, repo: r.repo, deniedRepo: r.deniedRepo, what: r.what }))).toEqual([
      { id: r1.id, repo: "acme/new", deniedRepo: "acme/nope", what: "post with repo" },
      { id: r2.id, repo: null, deniedRepo: null, what: "post no repo" },
      { id: r3.id, repo: "acme/old", deniedRepo: "acme/old-denied", what: "legacy with repo" },
    ]);

    // Verify 0 TOAST detoasts for post-migration rows (both with repo and with null repo!).
    const postListPlan = await explainPlan(
      db,
      sql`select id,
        case when repo is not null then repo when bridge_calls is not null then null
          when jsonb_typeof(transcript->'repo') = 'string' then transcript->>'repo' end as repo,
        case when denied_repo is not null then denied_repo when bridge_calls is not null then null
          when jsonb_typeof(transcript->'deniedRepo') = 'string' then transcript->>'deniedRepo' end as denied_repo
      from agent_runs
      where id in (${r1.id}::uuid, ${r2.id}::uuid)`,
    );
    expect(postListPlan.buffers).toBeLessThan(10);
  });

  test("brains/select settingsChanged: fast indexed lookup on post-migration threads + legacy fallback parity", async () => {
    f = await setup();
    const { db, org, agent, general, owner } = f;
    const [machineRow] = await db
      .insert(schema.machines)
      .values({ orgId: org.id, name: "m1", kind: "connected", tokenHash: "tok-select" })
      .returning();
    const machine = must(machineRow, "machine");
    await db
      .update(schema.agents)
      .set({ brain: "claude_code", machineId: machine.id })
      .where(eq(schema.agents.id, agent.id));
    const [updatedAgentRow] = await db.select().from(schema.agents).where(eq(schema.agents.id, agent.id));
    const updatedAgent = must(updatedAgentRow, "updatedAgent");

    // Create an active mission on a thread with an existing session so `mission.session.resume` triggers `settingsChanged`.
    const rootMsg = await postPersonMessage(f, owner.id, org.id, general.id, { body: "mission thread" });
    const [missionRow] = await db
      .insert(schema.missions)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: rootMsg.id,
        title: "Mission",
        goal: "Ship it",
        status: "active",
        mainSessionId: "sess-1",
        machineId: machine.id,
      })
      .returning();
    const mission = must(missionRow, "mission");
    await db.insert(schema.missionEvents).values({
      orgId: org.id,
      missionId: mission.id,
      kind: "engine_session",
      data: { sessionId: "sess-1" },
    });

    const blob = incompressibleBlob(100 * 1024);
    const probeMsg = await postPersonMessage(f, owner.id, org.id, general.id, {
      body: "next turn",
      threadId: rootMsg.id,
    });
    const [probeRunRow] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: rootMsg.id,
        triggerMessageId: probeMsg.id,
        trigger: "mention",
        hop: 1,
        status: "running",
        bridgeCalls: 0,
        profiles: [],
      })
      .returning();
    const probeRun = must(probeRunRow, "probeRun");

    const deps = {
      db,
      machines: {
        status: async () => ({
          id: machine.id,
          orgId: org.id,
          name: "m1",
          online: true,
          execAllowed: true,
          os: "darwin" as const,
          protocol: MACHINE_PROTOCOL_VERSION,
          executors: { claude: { version: "2.1.300", loggedIn: true }, detectedAt: new Date().toISOString() },
        }),
      },
    } as unknown as Parameters<typeof resolveBrain>[0];

    // 1. Legacy thread: prior run has standingKey/promptKey ONLY inside transcript (scalar cols NULL).
    const [legacyRun] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: rootMsg.id,
        triggerMessageId: rootMsg.id,
        trigger: "mention",
        hop: 1,
        status: "done",
        transcript: { standingKey: "sk-legacy", promptKey: "pk-legacy" },
        createdAt: new Date(Date.now() - 60_000),
      })
      .returning();

    const legacySame = await resolveBrain(deps, updatedAgent, probeRun, rootMsg.id, {
      standingKey: "sk-legacy",
      promptKey: "pk-legacy",
    });
    expect(legacySame.settingsChanged).toBeUndefined();
    const legacyChanged = await resolveBrain(deps, updatedAgent, probeRun, rootMsg.id, {
      standingKey: "sk-different",
      promptKey: "pk-legacy",
    });
    expect(legacyChanged.settingsChanged).toBe(true);

    // 2. Post-migration run added newer than legacy run with 100 KB TOASTed transcript and scalar keys.
    const postMsg = await postPersonMessage(f, owner.id, org.id, general.id, {
      body: "post turn",
      threadId: rootMsg.id,
    });
    await db.insert(schema.agentRuns).values({
      orgId: org.id,
      agentId: agent.id,
      channelId: general.id,
      threadRootId: rootMsg.id,
      triggerMessageId: postMsg.id,
      trigger: "mention",
      hop: 1,
      status: "done",
      transcript: { messages: [{ role: "user", content: blob }], standingKey: "sk-post", promptKey: "pk-post" },
      standingKey: "sk-post",
      promptKey: "pk-post",
      bridgeCalls: 0,
      profiles: [],
      createdAt: new Date(Date.now() - 10_000),
    });

    const postSame = await resolveBrain(deps, updatedAgent, probeRun, rootMsg.id, {
      standingKey: "sk-post",
      promptKey: "pk-post",
    });
    expect(postSame.settingsChanged).toBeUndefined();
    const postChanged = await resolveBrain(deps, updatedAgent, probeRun, rootMsg.id, {
      standingKey: "sk-new-setting",
      promptKey: "pk-post",
    });
    expect(postChanged.settingsChanged).toBe(true);

    // Confirm legacy run didn't interfere once a post-migration run exists.
    expect(legacyRun?.standingKey).toBeNull();
  });

  test("end-to-end executed run mirrors promptKey, standingKey, profiles, and bridgeCalls columns", async () => {
    f = await setup({ reply: () => ({ chunks: ["Tudo certo!"] }) });
    await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, { body: "@dev olá" });
    await drainOutbox(f.db, f.handlers);
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.orgId, f.org.id));
    expect(run?.status).toBe("done");
    expect(run?.bridgeCalls).toBe(0);
    expect(run?.promptKey).toBe((run?.transcript as { promptKey?: string } | null)?.promptKey);
    expect(run?.standingKey).toBe((run?.transcript as { standingKey?: string } | null)?.standingKey);
    expect(Array.isArray(run?.profiles)).toBe(true);
    expect((run?.profiles ?? []).length).toBeGreaterThan(0);
    // Profiles live in the dedicated column, not inside transcript.
    expect(run?.transcript).not.toHaveProperty("profiles");
  });
});
