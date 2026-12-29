import { afterEach, describe, expect, test } from "bun:test";
import { createMemoryBlobStore, type PubSub, type RealtimeEvent, userTopic } from "@dougbot/adapters";
import { and, type Database, eq, rowsOf, schema, sql } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  addChannelMember,
  addRunStep,
  answerNow,
  createAgent,
  createChannel,
  createScheduleToolSource,
  insertMessage,
  listNotifications,
  notifyRunFailed,
  postPauseCards,
  recordLiveVoiceUsage,
  registerApp,
  resetAppDocumentFailures,
  resolveApp,
  resolveRunFailed,
  runActsForMission,
  saveSkill,
  setUsageCaps,
  type ToolContext,
  touchApp,
  updateSkill,
} from "../src";
import { addMember, everyoneWithout, type Fixture, SECRET, setup } from "./fixtures";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label}`);
  return value;
}

const openFixtures: Fixture[] = [];
afterEach(async () => {
  resetAppDocumentFailures();
  while (openFixtures.length > 0) {
    const cur = openFixtures.pop();
    await cur?.close();
  }
});

async function openFixture(options?: Parameters<typeof setup>[0]): Promise<Fixture> {
  const f = await setup(options);
  openFixtures.push(f);
  return f;
}

describe("resolveApp CIMD caching and single-flight coalescing", () => {
  const CLIENT_ID = "https://claude.ai/oauth/w28-test-client";
  const makeDoc = (name = "Claude") => ({
    contentType: "application/json",
    body: Buffer.from(
      JSON.stringify({
        client_id: CLIENT_ID,
        client_name: name,
        redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        token_endpoint_auth_method: "none",
      }),
    ),
  });

  test("50 concurrent cold CIMD resolutions coalesce into 1 fetch and 1 DB select with 0 busy rejections, and warm lookups do 0 selects", async () => {
    const f = await openFixture();
    let fetchCount = 0;
    const mockFetch = async () => {
      fetchCount++;
      await Bun.sleep(15);
      return makeDoc();
    };

    let results: Awaited<ReturnType<typeof resolveApp>>[] = [];
    const coldStmts = await statementsDuring(async () => {
      results = await Promise.all(Array.from({ length: 50 }, () => resolveApp(f.db, CLIENT_ID, mockFetch)));
    });
    expect(fetchCount).toBe(1);
    expect(results.filter((r) => r === "busy")).toHaveLength(0);
    expect(results).toHaveLength(50);
    for (const r of results) {
      expect(r).toMatchObject({ id: CLIENT_ID, kind: "cimd", name: "Claude" });
    }
    const coldSelects = coldStmts.filter((s) => /select\b.*oauth_app_clients/i.test(s));
    expect(coldSelects).toHaveLength(1);

    const warmStmts = await statementsDuring(async () => {
      for (let i = 0; i < 50; i++) {
        const hit = await resolveApp(f.db, CLIENT_ID, mockFetch);
        expect(hit).toMatchObject({ id: CLIENT_ID, kind: "cimd", name: "Claude" });
      }
    });
    expect(fetchCount).toBe(1);
    expect(warmStmts.filter((s) => /oauth_app_clients/i.test(s))).toHaveLength(0);
  });

  test("per-Database WeakMap prevents cross-contamination across separate DBs and respects CIMD expiry and touchApp invalidation", async () => {
    const f1 = await openFixture();
    const f2 = await openFixture();

    let fetches1 = 0;
    let fetches2 = 0;
    const r1 = await resolveApp(f1.db, CLIENT_ID, async () => {
      fetches1++;
      return makeDoc("From DB1");
    });
    expect(r1).toMatchObject({ name: "From DB1" });
    expect(fetches1).toBe(1);

    // Separate DB must not see DB1's cached client.
    const r2 = await resolveApp(f2.db, CLIENT_ID, async () => {
      fetches2++;
      return makeDoc("From DB2");
    });
    expect(r2).toMatchObject({ name: "From DB2" });
    expect(fetches2).toBe(1);

    // Custom `now` past CIMD.cacheMs (5 minutes) bypasses memory cache and refetches.
    const afterExpiry = new Date(Date.now() + 305_000);
    const refreshed = await resolveApp(
      f1.db,
      CLIENT_ID,
      async () => {
        fetches1++;
        return makeDoc("Refreshed");
      },
      afterExpiry,
    );
    expect(refreshed).toMatchObject({ name: "Refreshed" });
    expect(fetches1).toBe(2);

    // Failed refetch past cacheMs still falls back to stale DB row.
    const staleFallback = await resolveApp(
      f1.db,
      CLIENT_ID,
      async () => {
        fetches1++;
        throw new Error("network down");
      },
      new Date(afterExpiry.getTime() + 305_000),
    );
    expect(staleFallback).toMatchObject({ name: "Refreshed" });
    expect(fetches1).toBe(3);

    // DCR client is cached on warm reads and invalidated when touchApp updates lastUsedAt.
    const reg = await registerApp(f1.db, {
      client_name: "Local Tool",
      redirect_uris: ["http://localhost:9000/callback"],
    });
    if (!reg.ok) throw new Error("registerApp failed");
    const dcrId = reg.client.client_id;
    const beforeTouch = await resolveApp(f1.db, dcrId);
    expect(beforeTouch).toMatchObject({ id: dcrId, kind: "dcr", lastUsedAt: null });

    await touchApp(f1.db, dcrId);
    const afterTouch = await resolveApp(f1.db, dcrId);
    expect(afterTouch && afterTouch !== "busy" ? afterTouch.lastUsedAt : null).not.toBeNull();
  });

  test("distinct uncached CIMD URLs past slot concurrency + queue still return busy", async () => {
    const f = await openFixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowFetch = async (url: URL) => {
      await gate;
      return {
        contentType: "application/json",
        body: Buffer.from(
          JSON.stringify({
            client_id: url.toString(),
            client_name: "Distinct",
            redirect_uris: ["https://example.test/cb"],
          }),
        ),
      };
    };

    const promises = Array.from({ length: 12 }, (_, i) =>
      resolveApp(f.db, `https://example.test/oauth/client-${i}`, slowFetch),
    );
    await Bun.sleep(10);
    release();
    const results = await Promise.all(promises);
    expect(results.filter((r) => r === "busy").length).toBeGreaterThanOrEqual(1);
    expect(results.filter((r) => r && r !== "busy").length).toBe(9);
  });
});

describe("dropRunFailure releases advisory lock before publishing", () => {
  test("zero PubSub publishes occur inside DB transactions while emitting exact per-user events and counts", async () => {
    const f = await openFixture();
    const members = [f.owner];
    for (let i = 0; i < 5; i++) {
      members.push(await addMember(f.db, f.org.id, "member", `member${i}`));
    }
    const now = new Date("2026-12-01T12:00:00Z");
    const runA = {
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: Bun.randomUUIDv7(),
      triggerMessageId: Bun.randomUUIDv7(),
    };
    const runB = {
      orgId: f.org.id,
      agentId: Bun.randomUUIDv7(),
      channelId: f.general.id,
      threadRootId: Bun.randomUUIDv7(),
      triggerMessageId: Bun.randomUUIDv7(),
    };

    for (let i = 0; i < members.length; i++) {
      const m = must(members[i], "member");
      await notifyRunFailed({ db: f.db, now: () => now }, runA, m.id, "brain_unavailable", {
        code: "not_logged_in",
        plan: "Claude",
      });
      if (i % 2 === 1) {
        await notifyRunFailed({ db: f.db, now: () => now }, runB, m.id, "brain_unavailable", {
          code: "not_logged_in",
          plan: "Claude",
        });
      }
    }

    let openTxs = 0;
    const session = (f.db as unknown as { session: Record<string, unknown> }).session;
    const origTx = session.transaction as (fn: (tx: unknown) => Promise<unknown>, cfg?: unknown) => Promise<unknown>;
    session.transaction = async function (fn: (tx: unknown) => Promise<unknown>, cfg?: unknown) {
      return origTx.call(
        this,
        async (tx: unknown) => {
          openTxs++;
          try {
            return await fn(tx);
          } finally {
            openTxs--;
          }
        },
        cfg,
      );
    };

    let publishesInsideTx = 0;
    const received = new Map<string, RealtimeEvent[]>();
    for (const m of members) {
      const list: RealtimeEvent[] = [];
      received.set(m.id, list);
      f.pubsub.subscribe(userTopic(f.org.id, m.id), (e) => list.push(e));
    }
    const observedPubsub: PubSub = {
      async publish(topic, event) {
        if (openTxs > 0) publishesInsideTx++;
        return f.pubsub.publish(topic, event);
      },
      subscribe: (t, h) => f.pubsub.subscribe(t, h),
      close: async () => {
        await f.pubsub.close?.();
      },
    };

    try {
      await resolveRunFailed({ db: f.db, pubsub: observedPubsub, now: () => now }, runA);
    } finally {
      session.transaction = origTx;
    }

    expect(publishesInsideTx).toBe(0);
    for (let i = 0; i < members.length; i++) {
      const m = must(members[i], "member");
      const evs = received.get(m.id) ?? [];
      if (i % 2 === 0) {
        // Single failure -> removed then counts (unread 0).
        expect(evs.map((e) => e.type)).toEqual(["notification.removed", "notification.counts"]);
        expect(evs[1]).toMatchObject({ type: "notification.counts", unread: 0 });
        expect((await listNotifications({ db: f.db, now: () => now }, m.id, f.org.id)).items).toHaveLength(0);
      } else {
        // Two failures -> upserted with count 1 then counts (unread 1).
        expect(evs.map((e) => e.type)).toEqual(["notification.upserted", "notification.counts"]);
        expect(evs[1]).toMatchObject({ type: "notification.counts", unread: 1 });
        const items = (await listNotifications({ db: f.db, now: () => now }, m.id, f.org.id)).items;
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({ count: 1, source: { agentId: runB.agentId } });
      }
    }
  });
});

describe("runActsForMission parallel read parity", () => {
  test("preserves owner, participant, non-participant, and mission self-wake semantics", async () => {
    const f = await openFixture();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const carol = await addMember(f.db, f.org.id, "member", "carol");
    const rootMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "mission root",
    });
    const [missionRow] = await f.db
      .insert(schema.missions)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        ownerId: f.owner.id,
        channelId: f.general.id,
        threadRootId: rootMsg.id,
        title: "Mission Parity",
        goal: "Verify mission access checks",
        mainSessionId: Bun.randomUUIDv7(),
        status: "active",
      })
      .returning();
    const mission = must(missionRow, "mission");
    await f.db.insert(schema.missionParticipants).values({
      orgId: f.org.id,
      missionId: mission.id,
      userId: bia.id,
      role: "decide",
    });

    const makeCtx = async (trigger: typeof rootMsg): Promise<ToolContext> => {
      const [runRow] = await f.db
        .insert(schema.agentRuns)
        .values({
          orgId: f.org.id,
          agentId: f.agent.id,
          channelId: f.general.id,
          threadRootId: rootMsg.id,
          triggerMessageId: trigger.id,
          trigger: "mention",
          hop: 0,
          status: "running",
        })
        .returning();
      const run = must(runRow, "run");
      return {
        db: f.db,
        orgId: f.org.id,
        agentId: f.agent.id,
        runId: run.id,
        channelId: f.general.id,
        threadRootId: rootMsg.id,
        triggerMessageId: trigger.id,
      };
    };

    // Owner -> true
    expect(await runActsForMission(await makeCtx(rootMsg), mission)).toBe(true);

    // Decide participant -> true
    const biaMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: rootMsg.id,
      author: { type: "person", userId: bia.id },
      body: "bia step",
    });
    expect(await runActsForMission(await makeCtx(biaMsg), mission)).toBe(true);

    // Non-participant -> false
    const carolMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: rootMsg.id,
      author: { type: "person", userId: carol.id },
      body: "carol step",
    });
    expect(await runActsForMission(await makeCtx(carolMsg), mission)).toBe(false);

    // Mission self-woke trigger (agent author, authorUserId null) -> true
    const inboxWake = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: rootMsg.id,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 0, stretchId: null },
      body: "inbox wake",
      meta: { missionInbox: { missionId: mission.id } },
    });
    expect(await runActsForMission(await makeCtx(inboxWake), mission)).toBe(true);
  });
});

describe("postPauseCards memoizes reader and consultationCardThread", () => {
  test("queries readableChannelIds once per user across many questions and consultationOrigin once per thread across many approvals", async () => {
    const f = await openFixture();
    const otherChannel = await createChannel(f.db, f.owner.id, f.org.id, { name: "origin-room" });
    const otherRoot = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: otherChannel.id,
      author: { type: "person", userId: f.owner.id },
      body: "origin",
    });
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "trigger",
    });
    const [runRow] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();
    const run = must(runRow, "run");

    const approvals: (typeof schema.approvals.$inferSelect)[] = [];
    for (let i = 0; i < 8; i++) {
      const [a] = await f.db
        .insert(schema.approvals)
        .values({
          orgId: f.org.id,
          runId: run.id,
          agentId: f.agent.id,
          channelId: otherChannel.id,
          threadRootId: otherRoot.id,
          toolUseId: `toolu_app_${i}`,
          tool: `action_${i}`,
          scope: "",
          params: { i },
          actionHash: `h_${i}`,
          title: `Approve ${i}`,
          why: "test",
          expiresAt: new Date(Date.now() + 3600_000),
        })
        .returning();
      approvals.push(must(a, "approval"));
    }
    const questions = Array.from({ length: 8 }, (_, i) => ({
      id: Bun.randomUUIDv7(),
      toolUseId: `toolu_q_${i}`,
      text: `Question ${i}?`,
      choices: null,
      requestedForUserId: f.owner.id,
    }));

    let posted: Awaited<ReturnType<typeof postPauseCards>> | undefined;
    const stmts = await statementsDuring(async () => {
      posted = await f.db.transaction((tx) => postPauseCards(tx, run, { approvals, questions, secretRequestIds: [] }));
    });
    const postedCards = must(posted, "posted pause cards");

    expect(postedCards.questions).toHaveLength(8);
    expect(postedCards.questions.every((q) => q.requestedForUserId === f.owner.id)).toBe(true);
    expect(postedCards.approvals).toHaveLength(8);

    // `readableChannelIds` hits `channel_members` once (memoized for all 8 questions).
    const readableQueries = stmts.filter((s) => /from "channel_members"/i.test(s));
    expect(readableQueries).toHaveLength(1);

    // `consultationCardThread` -> `consultationOrigin` hits `agent_consultations` once (memoized for all 8 approvals).
    const consultQueries = stmts.filter((s) => /agent_consultations/i.test(s));
    expect(consultQueries).toHaveLength(1);
  });
});

describe("schedule_reminder and create_routine preserve exact error precedence", () => {
  async function makeTools(f: Fixture, opts: { author?: "person" | "agent"; body?: string; origin?: "whatsapp" } = {}) {
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author:
        opts.author === "agent"
          ? { type: "agent", agentId: f.agent.id, runId: null, hop: 0, stretchId: null }
          : { type: "person", userId: f.owner.id },
      body: opts.body ?? "me lembra amanhã às 9h",
      ...(opts.origin ? { origin: opts.origin } : {}),
    });
    const [runRow] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();
    const run = must(runRow, "run");
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: run.id,
      channelId: f.general.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
    };
    const defs = await createScheduleToolSource({
      pubsub: f.pubsub,
      context: f.context,
      hooks: { publicUrl: "https://example.test", secret: SECRET },
    }).tools(ctx);
    return (name: string, input: Record<string, unknown>) =>
      must(
        defs.find((t) => t.name === name),
        name,
      ).execute(input, ctx);
  }

  test("schedule_reminder error precedence: noRequester > UNSAID_TIME > parseWhen > unknown @handle", async () => {
    const f = await openFixture();
    const unattended = await makeTools(f, { author: "agent", body: "auto" });
    const res1 = await unattended("schedule_reminder", { message: "x", for: "@ghost" });
    expect(res1.isError).toBe(true);
    expect(res1.content).toContain("Only a person's request");

    const person = await makeTools(f, { body: "me lembra amanhã às 9h" });
    // Unsaid time takes precedence over unknown @handle.
    const res2 = await person("schedule_reminder", {
      when: "in 2 hours",
      said: "words never said",
      message: "x",
      for: "@ghost",
    });
    expect(res2.isError).toBe(true);
    expect(res2.content).toContain("The person never said when");

    // Unreadable `when` (with valid `said`) takes precedence over unknown @handle.
    const res3 = await person("schedule_reminder", {
      when: "whenever maybe later",
      said: "amanhã às 9h",
      message: "x",
      for: "@ghost",
    });
    expect(res3.isError).toBe(true);
    expect(res3.content).toContain("ask_user");

    // Valid `when` + `said` reaches unknown @handle refusal.
    const res4 = await person("schedule_reminder", {
      when: "in 2 hours",
      said: "amanhã às 9h",
      message: "x",
      for: "@ghost",
    });
    expect(res4).toEqual({ content: "No one is @ghost here.", isError: true });

    // Valid @handle creates reminder cleanly.
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    await f.db
      .update(schema.organizationMembers)
      .set({ handle: "bia" })
      .where(and(eq(schema.organizationMembers.orgId, f.org.id), eq(schema.organizationMembers.userId, bia.id)));
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: bia.id });
    const ok = await person("schedule_reminder", {
      when: "in 2 hours",
      said: "amanhã às 9h",
      message: "Check deployment",
      for: "@bia",
    });
    expect(ok.isError).toBeFalsy();
    expect(ok.content).toContain("Scheduled reminder");
  });

  test("create_routine error precedence: noRequester > relayed > trigger/goal > neverFires > performer > channel", async () => {
    const f = await openFixture();
    const unattended = await makeTools(f, { author: "agent" });
    const r1 = await unattended("create_routine", {
      schedule: "0 9 * * 1-5",
      prompt: "do work",
      agent: "@ghost",
      channel: "#nope",
    });
    expect(r1.isError).toBe(true);
    expect(r1.content).toContain("Only a person's request");

    const relayed = await makeTools(f, { origin: "whatsapp" });
    const r2 = await relayed("create_routine", {
      schedule: "0 9 * * 1-5",
      prompt: "do work",
      agent: "@ghost",
      channel: "#nope",
    });
    expect(r2.isError).toBe(true);
    expect(r2.data).toMatchObject({ code: "request.relayed" });

    const person = await makeTools(f);
    // Invalid lasting goal wins over unknown agent and unknown channel.
    const r3 = await person("create_routine", {
      goal: { result: "Ship", done_when: ["Done"], until: "2020-01-01" },
      prompt: "do work",
      agent: "@ghost",
      channel: "#nope",
    });
    expect(r3.isError).toBe(true);
    expect(r3.content).toContain("until");

    // neverFires (no sentry webhook) wins over unknown agent and unknown channel.
    const r4 = await person("create_routine", {
      trigger: { type: "event", event: "sentry.issue_created" },
      prompt: "do work",
      agent: "@ghost",
      channel: "#nope",
    });
    expect(r4.isError).toBe(true);
    expect(r4.content).toContain("No Sentry webhook");

    // Unknown performer wins over unknown channel.
    const r5 = await person("create_routine", {
      schedule: "0 9 * * 1-5",
      prompt: "do work",
      agent: "@ghost",
      channel: "#nope",
    });
    expect(r5.isError).toBe(true);
    expect(r5.content).not.toContain("#nope");

    // Unknown channel fails cleanly when trigger and performer are valid.
    const r6 = await person("create_routine", {
      schedule: "0 9 * * 1-5",
      prompt: "do work",
      channel: "#nope",
    });
    expect(r6.isError).toBe(true);
    expect(r6.content).toContain("#nope");

    // Happy path with lasting goal + other agent + target channel records routine & receipt.
    const reports = await createChannel(f.db, f.owner.id, f.org.id, { name: "reports" });
    const theo = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Theo", handle: "theo", role: "Ops", instructions: "Post.", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    await addChannelMember(f.db, f.owner.id, f.org.id, reports.id, { agentId: theo.id });
    const until = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
    const ok = await person("create_routine", {
      goal: { result: "Close launch checklist", done_when: ["All PRs merged"], until },
      prompt: "Track open PRs.",
      title: "Launch tracking",
      agent: "@theo",
      channel: "#reports",
    });
    expect(ok.isError).toBeFalsy();
    expect(ok.content).toContain("Created routine");
    expect(ok.content).toContain("@theo");
  });
});

describe("recordLiveVoiceUsage concurrent writes and post-insert cap check", () => {
  test("writes usage_records, agent_budget_periods, person_usage_months and evaluates usage cap after usage_records insert", async () => {
    const f = await openFixture();
    await setUsageCaps(f.db, f.owner.id, f.org.id, {
      stops: "unattended",
      workspace: { dailyUsd: 1 },
    });

    const at = new Date("2026-12-15T15:00:00Z");
    await recordLiveVoiceUsage(
      f.db,
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        personId: f.owner.id,
        model: "gpt-live-1",
        costNanoUsd: 1_500_000_000, // $1.50 > $1.00 daily cap
      },
      at,
    );

    const [usage] = await f.db.select().from(schema.usageRecords).where(eq(schema.usageRecords.orgId, f.org.id));
    expect(usage).toMatchObject({
      agentId: f.agent.id,
      personId: f.owner.id,
      model: "gpt-live-1",
      costNanoUsd: 1_500_000_000,
    });

    const [budget] = await f.db
      .select()
      .from(schema.agentBudgetPeriods)
      .where(and(eq(schema.agentBudgetPeriods.orgId, f.org.id), eq(schema.agentBudgetPeriods.agentId, f.agent.id)));
    expect(budget?.spentNanoUsd).toBe(1_500_000_000);

    const [personMonth] = await f.db
      .select()
      .from(schema.personUsageMonths)
      .where(and(eq(schema.personUsageMonths.orgId, f.org.id), eq(schema.personUsageMonths.personId, f.owner.id)));
    expect(personMonth?.spentNanoUsd).toBe(1_500_000_000);

    // Cap evaluation MUST see the just-inserted usage row and enqueue the cap reached job.
    const capJobs = await f.db
      .select()
      .from(schema.outbox)
      .where(and(eq(schema.outbox.orgId, f.org.id), eq(schema.outbox.kind, "usage.cap_reached")));
    expect(capJobs).toHaveLength(1);
  });
});

describe("answerNow multi-run retry deduplication and error precedence", () => {
  test("batches didWork and deduplicates trigger/speaker lookups across 5 failed runs while preserving order and mixed worked handling", async () => {
    const f = await openFixture();
    const agents = [f.agent];
    for (let i = 0; i < 4; i++) {
      agents.push(
        await createAgent(
          f.db,
          f.owner.id,
          f.org.id,
          { name: `Helper${i}`, handle: `helper${i}`, role: "", instructions: "", credentialId: f.credential.id },
          { model: "claude-sonnet-5-5" },
        ),
      );
    }
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "all agents respond",
    });
    const insertedRuns: (typeof schema.agentRuns.$inferSelect)[] = [];
    for (const a of agents) {
      const [r] = await f.db
        .insert(schema.agentRuns)
        .values({
          orgId: f.org.id,
          agentId: a.id,
          channelId: f.general.id,
          threadRootId: trigger.id,
          triggerMessageId: trigger.id,
          trigger: "mention",
          hop: 0,
          status: "failed",
          error: "no_ai",
        })
        .returning();
      insertedRuns.push(must(r, "inserted run"));
    }
    const workedRun = must(insertedRuns[1], "worked run");
    // Mark run #1 as having done work; the other 4 should restart cleanly.
    await addRunStep(f.db, workedRun, "tool_call", { toolUseId: "t1", name: "create_issue", input: {} });

    let result: Awaited<ReturnType<typeof answerNow>> | undefined;
    const stmts = await statementsDuring(async () => {
      result = await answerNow({ db: f.db, pubsub: f.pubsub, gateway: f.gateway }, f.owner.id, f.org.id, trigger.id);
    });
    const answered = must(result, "answerNow result");

    const expectedAgentIds = agents
      .filter((_, idx) => idx !== 1)
      .map((a) => a.id)
      .sort();
    expect(answered.runs.map((r) => r.agentId).sort()).toEqual(expectedAgentIds);
    const [workedRow] = await f.db
      .select({ status: schema.agentRuns.status })
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, workedRun.id));
    expect(workedRow?.status).toBe("failed");

    // Single batched `didWork` query against `agent_run_steps` instead of 5 per-run queries.
    const stepQueries = stmts.filter((s) => /select\b.*from "agent_run_steps"/i.test(s));
    expect(stepQueries).toHaveLength(1);
  });

  test("preserves ai.still_missing precedence over channel.agents_denied when no AI is connected", async () => {
    const f = await openFixture();
    await f.db
      .update(schema.providerCredentials)
      .set({ revokedAt: new Date() })
      .where(eq(schema.providerCredentials.orgId, f.org.id));
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: bia.id });
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: bia.id },
      body: "@dev help",
    });
    await f.db.insert(schema.agentRuns).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "mention",
      hop: 0,
      status: "failed",
      error: "no_ai",
    });
    await everyoneWithout(f.db, f.org.id, "talk_to_agents");

    const err = await answerNow({ db: f.db, pubsub: f.pubsub, gateway: f.gateway }, bia.id, f.org.id, trigger.id).catch(
      (e) => e,
    );
    expect(err).toMatchObject({ name: "ConflictError", code: "ai.still_missing" });
  });
});

describe("updateSkill skips already-null installed_revision rows", () => {
  test("updates only rows with non-null installed_revision and leaves null-revision rows untouched", async () => {
    const f = await openFixture();
    const store = createMemoryBlobStore();
    const blobs = {
      forOrg: async () => ({ storageConfigId: null, store, prefix: "" }),
      forConfig: async () => store,
    };
    const saved = await saveSkill({ db: f.db, blobs }, f.owner.id, f.org.id, {
      name: "shared-guide",
      description: "Guide v1",
      body: "# Guide\n1. First",
      metadata: {},
      source: "manual",
    });

    const agentIds: string[] = [];
    for (let i = 0; i < 25; i++) {
      const [a] = await f.db
        .insert(schema.agents)
        .values({
          orgId: f.org.id,
          name: `Worker${i}`,
          handle: `worker${i}`,
          model: "claude-sonnet-4-6",
          ownerUserId: f.owner.id,
        })
        .returning({ id: schema.agents.id });
      agentIds.push(must(a, "agent").id);
    }

    await f.db.insert(schema.agentSkills).values(
      agentIds.map((agentId, i) => ({
        orgId: f.org.id,
        agentId,
        skillId: saved.id,
        enabled: true,
        installedRevision: i < 3 ? 1 : null,
      })),
    );

    const readXmins = async (db: Database) =>
      new Map(
        rowsOf<{ agent_id: string; x: string; rev: number | null }>(
          await db.execute(
            sql`select agent_id, xmin::text as x, installed_revision as rev from agent_skills where org_id = ${f.org.id}::uuid and skill_id = ${saved.id}::uuid`,
          ),
        ).map((r) => [r.agent_id, { x: r.x, rev: r.rev }]),
      );

    const before = await readXmins(f.db);
    await updateSkill({ db: f.db, blobs }, f.owner.id, f.org.id, saved.id, {
      body: "# Guide\n1. First\n2. Second",
    });
    const after = await readXmins(f.db);

    let touched = 0;
    for (const [agentId, row] of after) {
      expect(row.rev).toBeNull();
      if (before.get(agentId)?.x !== row.x) touched++;
    }
    expect(touched).toBe(3);
  });
});
