import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import { createFakeJudge, createJobHandlers, insertMessage, type JobDeps, type OutboxJob } from "../src";
import { uuidV7Floor, uuidV7TimestampMs, uuidV7Window } from "../src/message-place";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const open = f;
  f = undefined as unknown as Fixture;
  await open?.close();
});

function spySql(db: Fixture["db"]) {
  const queries: string[] = [];
  const client = (db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;
  const orig = client.query.bind(client);
  client.query = async (text: unknown, ...rest: unknown[]) => {
    queries.push(typeof text === "string" ? text : String((text as { text?: string })?.text ?? ""));
    return orig(text, ...rest);
  };
  return {
    queries,
    reset: () => {
      queries.length = 0;
    },
    restore: () => {
      client.query = orig;
    },
  };
}

const jobOf = (orgId: string, kind: string, payload: Record<string, unknown>): OutboxJob => ({
  id: Bun.randomUUIDv7(),
  orgId,
  kind,
  payload,
  status: "processing",
  attempts: 1,
  maxAttempts: 8,
  nextAttemptAt: new Date(),
  lockedUntil: null,
  lockedBy: null,
  lastError: null,
  lastErrorStatus: null,
  dedupeKey: null,
  createdAt: new Date(),
  completedAt: null,
});

describe("UUIDv7 message partition helpers", () => {
  test("extracts timestamp floor and window for UUIDv7 and returns null for UUIDv4 or invalid strings", () => {
    const before = Date.now();
    const v7 = Bun.randomUUIDv7();
    const after = Date.now();
    const ts = uuidV7TimestampMs(v7);
    expect(ts).not.toBeNull();
    expect(ts!).toBeGreaterThanOrEqual(before - 2);
    expect(ts!).toBeLessThanOrEqual(after + 2);

    const floor = uuidV7Floor(v7);
    expect(floor).not.toBeNull();
    expect(floor!.getTime()).toBeLessThan(ts!);

    const win = uuidV7Window(v7);
    expect(win).not.toBeNull();
    expect(win!.from.getTime()).toBeLessThan(ts!);
    expect(win!.to.getTime()).toBeGreaterThan(ts!);

    // UUIDv4 and malformed strings must safely return null so callers fall back without pruning.
    const v4 = crypto.randomUUID();
    expect(uuidV7TimestampMs(v4)).toBeNull();
    expect(uuidV7Floor(v4)).toBeNull();
    expect(uuidV7Window(v4)).toBeNull();
    expect(uuidV7TimestampMs("not-a-uuid")).toBeNull();
  });
});

describe("jobs.ts message partition pruning and fast paths", () => {
  test("refusedReach skips the messages query when agent_run_steps has no reach refusal, and prunes when present", async () => {
    f = await setup();
    const spy = spySql(f.db);
    try {
      const trigger = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "person", userId: f.owner.id },
        body: "Oi @dev checa isso",
      });
      const [run] = await f.db
        .insert(schema.agentRuns)
        .values({
          orgId: f.org.id,
          agentId: f.agent.id,
          channelId: f.general.id,
          threadRootId: trigger.id,
          triggerMessageId: trigger.id,
          trigger: "mention",
          hop: 1,
          status: "done",
        })
        .returning();
      const [reply] = await f.db
        .insert(schema.messages)
        .values({
          orgId: f.org.id,
          channelId: f.general.id,
          threadId: trigger.id,
          authorType: "agent",
          authorAgentId: f.agent.id,
          agentRunId: run!.id,
          hop: 1,
          body: "Concluído!",
          meta: { work: { steps: 2 } },
        })
        .returning();
      const handlers = createJobHandlers({
        db: f.db,
        pubsub: f.pubsub,
        gateway: f.gateway,
        tools: f.tools,
        artifacts: f.artifactDeps,
        maxHops: 4,
      } as unknown as JobDeps);

      // 1. No reach refusal in agent_run_steps -> zero messages `? 'reach'` queries.
      spy.reset();
      await handlers["message.posted"]!(jobOf(f.org.id, "message.posted", { messageId: reply!.id }), {
        finalAttempt: false,
      });
      const reachMsgSqlNone = spy.queries.filter((q) => q.includes('from "messages"') && q.includes("? 'reach'"));
      expect(reachMsgSqlNone).toHaveLength(0);

      // 2. With a reach refusal step -> queries messages WITH `created_at >=` floor and records the refusal.
      const blockedAgentId = Bun.randomUUIDv7();
      await f.db.insert(schema.agentRunSteps).values({
        orgId: f.org.id,
        runId: run!.id,
        seq: 1,
        kind: "tool_result",
        data: { data: { reach: { agentId: blockedAgentId } } },
      });
      spy.reset();
      await handlers["message.posted"]!(jobOf(f.org.id, "message.posted", { messageId: reply!.id }), {
        finalAttempt: false,
      });
      const reachMsgSqlSome = spy.queries.filter((q) => q.includes('from "messages"') && q.includes("? 'reach'"));
      expect(reachMsgSqlSome).toHaveLength(1);
      expect(reachMsgSqlSome[0]).toContain("created_at");
    } finally {
      spy.restore();
    }
  });

  test("maybeEnqueueReflection adds createdAt floor for UUIDv7 threads and falls back cleanly for UUIDv4 threads", async () => {
    f = await setup();
    const spy = spySql(f.db);
    try {
      const v7Root = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "person", userId: f.owner.id },
        body: "root v7",
      });
      const v7Reply = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: f.general.id,
        threadId: v7Root.id,
        author: { type: "person", userId: f.owner.id },
        body: "reply v7",
      });
      // Legacy UUIDv4 thread id: must NOT apply a UUIDv7 createdAt filter.
      const v4RootId = crypto.randomUUID();
      await f.db.insert(schema.messages).values({
        id: v4RootId,
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "root v4",
      });
      const [v4Reply] = await f.db
        .insert(schema.messages)
        .values({
          orgId: f.org.id,
          channelId: f.general.id,
          threadId: v4RootId,
          authorType: "person",
          authorUserId: f.owner.id,
          body: "reply v4",
        })
        .returning();

      const handlers = createJobHandlers({
        db: f.db,
        pubsub: f.pubsub,
        gateway: f.gateway,
        tools: f.tools,
        artifacts: f.artifactDeps,
        context: { reflect: { everyMessages: 1 } },
        maxHops: 4,
      } as unknown as JobDeps);

      spy.reset();
      await handlers["message.posted"]!(jobOf(f.org.id, "message.posted", { messageId: v7Reply.id }), {
        finalAttempt: false,
      });
      const v7CountSql = spy.queries.filter((q) => q.includes("count(*)") && q.includes('"thread_id"'));
      expect(v7CountSql.length).toBeGreaterThanOrEqual(1);
      expect(v7CountSql.some((q) => q.includes("created_at"))).toBe(true);

      spy.reset();
      await handlers["message.posted"]!(jobOf(f.org.id, "message.posted", { messageId: v4Reply!.id }), {
        finalAttempt: false,
      });
      const v4CountSql = spy.queries.filter((q) => q.includes("count(*)") && q.includes('"thread_id"'));
      expect(v4CountSql.length).toBeGreaterThanOrEqual(1);
      expect(v4CountSql.every((q) => !q.includes("created_at"))).toBe(true);
    } finally {
      spy.restore();
    }
  });

  test("answeredBy uses pruned 2-step lookup for UUIDv7 triggers and falls back for backdated triggers", async () => {
    f = await setup();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const spy = spySql(f.db);
    try {
      const judge = createFakeJudge();
      const [otherAgent] = await f.db
        .insert(schema.agents)
        .values({
          orgId: f.org.id,
          handle: "helper",
          name: "Helper",
          role: "helper",
          instructions: "help",
          model: f.agent.model,
        })
        .returning();
      await f.db.insert(schema.channelMembers).values({
        orgId: f.org.id,
        channelId: f.general.id,
        agentId: otherAgent!.id,
      });

      // Normal UUIDv7 trigger
      const normalTrigger = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "person", userId: bia.id },
        body: "Normal trigger prompt",
      });
      const [normalRun] = await f.db
        .insert(schema.agentRuns)
        .values({
          orgId: f.org.id,
          agentId: f.agent.id,
          channelId: f.general.id,
          threadRootId: normalTrigger.id,
          triggerMessageId: normalTrigger.id,
          trigger: "mention",
          hop: 1,
          status: "done",
        })
        .returning();
      const [normalReply] = await f.db
        .insert(schema.messages)
        .values({
          orgId: f.org.id,
          channelId: f.general.id,
          threadId: normalTrigger.id,
          authorType: "agent",
          authorAgentId: f.agent.id,
          agentRunId: normalRun!.id,
          mentionedAgentIds: [otherAgent!.id],
          hop: 1,
          body: "FYI @helper já concluí",
          meta: { work: { steps: 0 } },
        })
        .returning();

      // Backdated trigger (UUIDv7 id generated now, but createdAt backdated 2 days earlier -> exercises fallback!)
      const backdatedId = Bun.randomUUIDv7();
      await f.db.insert(schema.messages).values({
        id: backdatedId,
        createdAt: new Date(Date.now() - 2 * 24 * 3600_000),
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: bia.id,
        body: "Backdated trigger prompt",
      });
      const [backdatedRun] = await f.db
        .insert(schema.agentRuns)
        .values({
          orgId: f.org.id,
          agentId: f.agent.id,
          channelId: f.general.id,
          threadRootId: backdatedId,
          triggerMessageId: backdatedId,
          trigger: "mention",
          hop: 1,
          status: "done",
        })
        .returning();
      const [backdatedReply] = await f.db
        .insert(schema.messages)
        .values({
          orgId: f.org.id,
          channelId: f.general.id,
          threadId: backdatedId,
          authorType: "agent",
          authorAgentId: f.agent.id,
          agentRunId: backdatedRun!.id,
          mentionedAgentIds: [otherAgent!.id],
          hop: 1,
          body: "FYI @helper sobre o antigo",
          meta: { work: { steps: 0 } },
        })
        .returning();

      const handlers = createJobHandlers({
        db: f.db,
        pubsub: f.pubsub,
        gateway: f.gateway,
        tools: f.tools,
        artifacts: f.artifactDeps,
        context: { judge },
        maxHops: 4,
      } as unknown as JobDeps);

      spy.reset();
      await handlers["message.posted"]!(jobOf(f.org.id, "message.posted", { messageId: normalReply!.id }), {
        finalAttempt: false,
      });
      // Must NOT join agent_runs directly to messages without created_at bounds; uses pruned 2-step lookup.
      expect(
        spy.queries.some(
          (q) => q.includes('from "messages"') && q.includes('left join "agents"') && q.includes("created_at"),
        ),
      ).toBe(true);
      expect(JSON.stringify(judge.calls)).toContain("Normal trigger prompt");

      await handlers["message.posted"]!(jobOf(f.org.id, "message.posted", { messageId: backdatedReply!.id }), {
        finalAttempt: false,
      });
      expect(JSON.stringify(judge.calls)).toContain("Backdated trigger prompt");
      expect(
        await f.db
          .select()
          .from(schema.agentRuns)
          .where(and(eq(schema.agentRuns.orgId, f.org.id), eq(schema.agentRuns.triggerMessageId, backdatedReply!.id))),
      ).toHaveLength(0);
    } finally {
      spy.restore();
    }
  });
});
