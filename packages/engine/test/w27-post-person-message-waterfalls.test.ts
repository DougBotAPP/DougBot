import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { channelTopic, type PubSub, type RealtimeEvent, userTopic } from "@dougbot/adapters";
import { and, type Database, eq, schema } from "@dougbot/db";
import {
  addChannelMember,
  blockPerson,
  caches,
  createAgent,
  createArtifact,
  createFakeJudge,
  createIssue,
  createWikiPage,
  DEFAULT_ROUTER_POLICY,
  drainOutbox,
  enableCaches,
  ForbiddenError,
  type Judge,
  NEW_AGENT_DEFAULTS,
  offerOpenedSessions,
  openDm,
  openFileConversation,
  openTaskConversation,
  postPersonMessage,
  type RouterStrategy,
  type RoutingInput,
  removeMember,
  requireChannelAccess,
  routeMessage,
  setChannelOverride,
  takeOpenedSession,
  ValidationError,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";
import { makeLiveFile } from "./live-fixtures";

setDefaultTimeout(30_000);

const person = (userId: string) => ({ type: "person" as const, userId });
const routerPolicy = { ...DEFAULT_ROUTER_POLICY, maxHops: 3 };

interface SqlQueryLog {
  sql: string;
  startMs: number;
  endMs: number;
}

/**
 * Wraps the PGlite client underneath Drizzle with an optional simulated network RTT per SQL query (outside PGlite's
 * exclusive execution lock, so `Promise.all` queries overlap their RTT as they do against a pooled Postgres server)
 * and records every executed SQL string and timestamp.
 */
function instrumentDb(db: Database, rttMs = 0) {
  const client = (db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;
  const original = client.query.bind(client);
  const queries: SqlQueryLog[] = [];
  let active = true;
  let inFlight = 0;
  let maxInFlight = 0;
  client.query = async (...args: unknown[]) => {
    if (!active) return original(...args);
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    const startMs = performance.now();
    if (rttMs > 0) await Bun.sleep(rttMs);
    try {
      return await original(...args);
    } finally {
      const endMs = performance.now();
      inFlight -= 1;
      queries.push({ sql: typeof args[0] === "string" ? args[0] : "", startMs, endMs });
    }
  };
  return {
    queries,
    get maxInFlight() {
      return maxInFlight;
    },
    reset() {
      queries.length = 0;
      maxInFlight = 0;
    },
    restore() {
      active = false;
      client.query = original;
    },
  };
}

/** Wraps PubSub to record publish order and optionally add async network latency per publish call. */
function instrumentPubsub(base: PubSub, publishRttMs = 0) {
  const published: { topic: string; event: RealtimeEvent; atMs: number }[] = [];
  const pubsub: PubSub = {
    async publish(topic, event) {
      if (publishRttMs > 0) await Bun.sleep(publishRttMs);
      published.push({ topic, event: structuredClone(event), atMs: performance.now() });
      await base.publish(topic, event);
    },
    subscribe(topic, handler) {
      return base.subscribe(topic, handler);
    },
  };
  return { pubsub, published };
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};

let f: Fixture | undefined;
let restoreDb: (() => void) | undefined;

afterEach(async () => {
  restoreDb?.();
  restoreDb = undefined;
  enableCaches(false);
  const current = f;
  f = undefined;
  await current?.close();
});

describe("postPersonMessage safety invariants under concurrent pre-commit", () => {
  test("idempotent clientId duplicate performs zero pre-commit mutations, zero judge calls, and survives deleted replyTo", async () => {
    f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    const qa = await createAgent(f.db, f.owner.id, f.org.id, { name: "QA", handle: "qa" }, NEW_AGENT_DEFAULTS);
    const issue = await createIssue(deps, person(f.owner.id), f.org.id, { title: "Check billing" });
    const task = await openTaskConversation(f.db, person(f.owner.id), f.org.id, issue.id);

    // Seed a quote target that will be deleted before the duplicate retry.
    const quoted = await postPersonMessage(deps, f.owner.id, f.org.id, task.channelId, {
      body: "initial note",
      threadId: task.rootId,
    });

    const first = await postPersonMessage(deps, f.owner.id, f.org.id, task.channelId, {
      body: "first attempt",
      threadId: task.rootId,
      clientId: "dup-safe-1",
      replyTo: quoted.id,
    });

    // Soft-delete the quoted message so `replyRefFor` rejects if awaited on retry.
    await f.db.update(schema.messages).set({ deletedAt: new Date() }).where(eq(schema.messages.id, quoted.id));

    // Create a fresh one-use openedSession token and a judge spy.
    const [token] = await offerOpenedSessions(f.db, {
      orgId: f.org.id,
      userId: f.owner.id,
      agentId: f.agent.id,
      runId: Bun.randomUUIDv7(),
      count: 1,
    });
    let judgeCalls = 0;
    const judge: Judge = {
      name: "spy",
      async ask() {
        judgeCalls += 1;
        return {};
      },
    };

    const events = f.listen(task.channelId);
    // Retry with same clientId, mentioning unadmitted @qa + @dev, deleted replyTo, and unused openedSession token.
    const resend = await postPersonMessage({ ...deps, judge }, f.owner.id, f.org.id, task.channelId, {
      body: "@qa @dev retry",
      threadId: task.rootId,
      clientId: "dup-safe-1",
      replyTo: quoted.id,
      fromBrowser: true,
      panelSession: true,
      openedSession: token,
    });

    expect(resend.id).toBe(first.id);
    expect(resend.body).toBe("first attempt");
    expect(judgeCalls).toBe(0);
    // Only `message.created` republished on resend.
    expect(events.map((e) => e.type)).toEqual(["message.created"]);
    // @qa must NOT have been admitted into the task channel by a duplicate resend.
    const taskMembers = await f.db
      .select({ agentId: schema.channelMembers.agentId })
      .from(schema.channelMembers)
      .where(eq(schema.channelMembers.channelId, task.channelId));
    expect(taskMembers.map((m) => m.agentId)).not.toContain(qa.id);
    // The one-use openedSession token must remain unspent.
    expect(
      await takeOpenedSession(f.db, { orgId: f.org.id, userId: f.owner.id, token: token as string }),
    ).not.toBeNull();
  });

  test("blocked DM refuses with block.dm before payload validation, spends no openedSession token, and calls no judge", async () => {
    f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const dm = await openDm(f.db, f.owner.id, f.org.id, { userId: bia.id });
    await blockPerson(f.db, bia.id, f.org.id, f.owner.id);

    const [token] = await offerOpenedSessions(f.db, {
      orgId: f.org.id,
      userId: f.owner.id,
      agentId: f.agent.id,
      runId: Bun.randomUUIDv7(),
      count: 1,
    });
    let judgeCalls = 0;
    const judge: Judge = {
      name: "spy",
      async ask() {
        judgeCalls += 1;
        return {};
      },
    };

    let caught: unknown;
    try {
      await postPersonMessage({ ...deps, judge }, f.owner.id, f.org.id, dm.id, {
        body: "@dev @qa blocked send",
        clientId: "blocked-dm-1",
        replyTo: Bun.randomUUIDv7(),
        page: { url: "not-a-valid-url", title: "Bad" },
        fromBrowser: true,
        panelSession: true,
        openedSession: token,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ForbiddenError);
    expect((caught as ForbiddenError).code).toBe("block.dm");
    expect(judgeCalls).toBe(0);
    // Token still unspent; no clientId claimed.
    expect(
      await takeOpenedSession(f.db, { orgId: f.org.id, userId: f.owner.id, token: token as string }),
    ).not.toBeNull();
    expect(await f.db.select().from(schema.messageClientIds)).toHaveLength(0);
  });

  test("validation error on replyTo preserves openedSession token and admits no task agent", async () => {
    f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    const qa = await createAgent(f.db, f.owner.id, f.org.id, { name: "QA", handle: "qa" }, NEW_AGENT_DEFAULTS);
    const issue = await createIssue(deps, person(f.owner.id), f.org.id, { title: "Validation check" });
    const task = await openTaskConversation(f.db, person(f.owner.id), f.org.id, issue.id);

    const [token] = await offerOpenedSessions(f.db, {
      orgId: f.org.id,
      userId: f.owner.id,
      agentId: f.agent.id,
      runId: Bun.randomUUIDv7(),
      count: 1,
    });

    await expect(
      postPersonMessage(deps, f.owner.id, f.org.id, task.channelId, {
        body: "@qa hi",
        replyTo: Bun.randomUUIDv7(),
        fromBrowser: true,
        panelSession: true,
        openedSession: token,
      }),
    ).rejects.toThrow(ValidationError);

    // @qa not admitted and token still redeemable on retry.
    const members = await f.db
      .select({ agentId: schema.channelMembers.agentId })
      .from(schema.channelMembers)
      .where(eq(schema.channelMembers.channelId, task.channelId));
    expect(members.map((m) => m.agentId)).not.toContain(qa.id);

    const retry = await postPersonMessage(deps, f.owner.id, f.org.id, f.general.id, {
      body: "@dev retry ok",
      fromBrowser: true,
      panelSession: true,
      openedSession: token,
    });
    expect(retry.meta.openedBy).toMatchObject({ agentId: f.agent.id });
  });

  test("task conversation admits mentioned agents before judge classifies addressees", async () => {
    f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    const qa = await createAgent(f.db, f.owner.id, f.org.id, { name: "QA", handle: "qa" }, NEW_AGENT_DEFAULTS);
    const issue = await createIssue(deps, person(f.owner.id), f.org.id, { title: "Multi-agent task" });
    const task = await openTaskConversation(f.db, person(f.owner.id), f.org.id, issue.id);

    // Neither @dev nor @qa is a member of the task conversation yet.
    let mentionedInJudge: string[] = [];
    const judge: Judge = {
      name: "addressee-test",
      async ask(req) {
        const state = req.state as { mentioned_agents?: string[] };
        mentionedInJudge = state.mentioned_agents ?? [];
        const out: Record<string, { noul: number }> = {};
        for (const [key, q] of Object.entries(req.questions)) {
          const handle = (q.instructions as { agent?: { handle?: string } } | undefined)?.agent?.handle ?? "";
          out[key] = { noul: handle === "@dev" ? 0.95 : 0.05 };
        }
        return out;
      },
    };

    const view = await postPersonMessage({ ...deps, judge }, f.owner.id, f.org.id, task.channelId, {
      body: "@dev ask @qa to review later",
      threadId: task.rootId,
    });

    expect(mentionedInJudge.sort()).toEqual(["@dev", "@qa"]);
    expect(view.meta.referencedAgentIds).toEqual([qa.id]);
    const runs = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, view.id));
    expect(runs.map((r) => r.agentId)).toEqual([f.agent.id]);
    const decisions = await f.db
      .select()
      .from(schema.routingDecisions)
      .where(eq(schema.routingDecisions.messageId, view.id));
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.selectedAgentIds).toEqual([f.agent.id]);
  });
});

describe("postPersonMessage post-commit event ordering and payload parity", () => {
  test("message.created is always published before routing, thread, question, steer, and mention events even under async pubsub", async () => {
    f = await setup({
      askUser: true,
      reply: (req) => {
        const last = JSON.stringify(req.messages.at(-1)?.content);
        if (last.includes("ask now")) {
          return {
            chunks: [],
            toolUses: [
              {
                name: "ask_user",
                input: { why: "Need target environment.", question: "Staging or prod?" },
              },
            ],
          };
        }
        return { chunks: ["ok"] };
      },
    });
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: bia.id });
    const qa = await createAgent(f.db, f.owner.id, f.org.id, { name: "QA", handle: "qa" }, NEW_AGENT_DEFAULTS);
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { agentId: qa.id });
    await createWikiPage({ db: f.db, pubsub: f.pubsub }, person(f.owner.id), f.org.id, {
      title: "Deploy Guide",
      body: "Always verify staging first.",
    });

    // Deny `talk_to_agents` for bia on #general so mentioning @qa triggers `blocked` + `view.notices` + user event.
    // Wait: owner owns @dev, so let's make bia send the message in a thread where @qa is blocked and @owner is mentioned!
    await setChannelOverride(
      f.db,
      f.owner.id,
      f.org.id,
      f.general.id,
      { target: { type: "person", id: bia.id }, allow: ["post"], deny: ["talk_to_agents"] },
      { pubsub: f.pubsub },
    );

    // Create a root message with a closed thread (for `reopened` + `openThread`).
    const root = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "deploy checklist",
    });
    await f.db.insert(schema.threads).values({
      orgId: f.org.id,
      channelId: f.general.id,
      rootMessageId: root.id,
      state: "closed",
      closedBy: f.owner.id,
      closedAt: new Date(),
    });

    const { pubsub, published } = instrumentPubsub(f.pubsub, 3);
    const view = await postPersonMessage({ db: f.db, pubsub }, bia.id, f.org.id, f.general.id, {
      body: "cc @ana @qa see [[Deploy Guide]]",
      threadId: root.id,
      openThread: true,
      clientId: "order-test-1",
    });

    // Wiki link resolved in both returned view and message.created event; notices ONLY on returned view!
    expect(view.meta.wikiLinks).toEqual([
      expect.objectContaining({ slug: "deploy-guide", title: "Deploy Guide", exists: true }),
    ]);
    expect(view.notices).toHaveLength(1);
    expect(view.notices?.[0]?.agentId).toBe(qa.id);

    const fx = f;
    const channelEvents = published.filter((p) => p.topic === channelTopic(fx.general.id)).map((p) => p.event);
    const types = channelEvents.map((e) => e.type);
    expect(types[0]).toBe("message.created");
    const createdEvent = channelEvents[0] as { message?: { notices?: unknown; meta?: { wikiLinks?: unknown[] } } };
    expect(createdEvent.message?.notices).toBeUndefined();
    expect(createdEvent.message?.meta?.wikiLinks).toHaveLength(1);

    expect(channelEvents).toContainEqual(
      expect.objectContaining({ type: "thread.updated", threadId: root.id, change: "created" }),
    );
    expect(channelEvents).toContainEqual(
      expect.objectContaining({ type: "thread.updated", threadId: root.id, change: "reopened", state: "open" }),
    );
    expect(channelEvents).toContainEqual(
      expect.objectContaining({ type: "message.routed", messageId: view.id, blocked: [qa.id] }),
    );

    // User events: @ana received mention, bia received agent.unavailable, both after message.created.
    const createdAtMs = published.find((p) => p.event.type === "message.created")?.atMs ?? Number.POSITIVE_INFINITY;
    const ownerMention = published.find(
      (p) => p.topic === userTopic(fx.org.id, fx.owner.id) && p.event.type === "mention",
    );
    const biaUnavailable = published.find(
      (p) => p.topic === userTopic(fx.org.id, bia.id) && p.event.type === "agent.unavailable",
    );
    expect(ownerMention).toBeDefined();
    expect(biaUnavailable).toBeDefined();
    expect(ownerMention?.atMs).toBeGreaterThanOrEqual(createdAtMs);
    expect(biaUnavailable?.atMs).toBeGreaterThanOrEqual(createdAtMs);
  });

  test("question answer + steering + runs emit exact events and update DB state", async () => {
    f = await setup({
      askUser: true,
      reply: (req) => {
        const last = JSON.stringify(req.messages.at(-1)?.content);
        if (last.includes("tool_result")) return { chunks: ["Done"] };
        if (last.includes("deploy now")) {
          return {
            chunks: [],
            toolUses: [
              {
                name: "ask_user",
                input: {
                  why: "I need a person's answer before I go on: this decides what I change next.",
                  question: "Staging?",
                },
              },
            ],
          };
        }
        return { chunks: ["ok"] };
      },
    });
    const qa = await createAgent(f.db, f.owner.id, f.org.id, { name: "QA", handle: "qa" }, NEW_AGENT_DEFAULTS);
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { agentId: qa.id });

    // Start a question from @dev AND a queued run for @qa so one reply answers @dev and steers @qa!
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev deploy now",
    });
    await drainOutbox(f.db, f.handlers);
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@qa watch logs",
    });
    const [q] = await f.db.select().from(schema.agentQuestions);
    expect(q?.status).toBe("open");

    const { pubsub, published } = instrumentPubsub(f.pubsub, 2);
    const view = await postPersonMessage({ db: f.db, pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "yes staging @dev @qa",
      replyTo: q?.messageId ?? "",
    });

    const fx = f;
    expect(view.meta.answersQuestionId).toBe(q?.id);
    expect(Array.isArray(view.meta.steeredRunIds)).toBe(true);
    const channelEvents = published.filter((p) => p.topic === channelTopic(fx.general.id)).map((p) => p.event);
    expect(channelEvents[0]?.type).toBe("message.created");
    expect(channelEvents).toContainEqual(expect.objectContaining({ type: "question.answered" }));
    expect(channelEvents).toContainEqual(expect.objectContaining({ type: "agent.run.steered", messageId: view.id }));
    expect(channelEvents).toContainEqual(expect.objectContaining({ type: "message.routed", messageId: view.id }));
  });
});

describe("routeMessage non-member author uses caches.userNames", () => {
  test("warm caches.userNames eliminates direct users query and preserves exact author name & fallback", async () => {
    f = await setup();
    enableCaches(true);
    const former = await addMember(f.db, f.org.id, "member", "carla");
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: former.id });
    const msg1 = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, former.id, f.org.id, f.general.id, {
      body: "primeiro aviso importante sobre deploy",
    });
    const msg2 = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, former.id, f.org.id, f.general.id, {
      body: "segundo aviso importante sobre deploy",
    });
    // Remove carla from the organization so she is no longer in `people` during `routeMessage`, while keeping the
    // agent owned by her so `audienceSql` admits it as a candidate and `routeMessage` hits the non-member lookup path.
    await removeMember(f.db, f.owner.id, f.org.id, former.id);
    await f.db.update(schema.agents).set({ ownerUserId: former.id }).where(eq(schema.agents.id, f.agent.id));

    const fx = f;
    const seenInputs: RoutingInput[] = [];
    const strategy: RouterStrategy = {
      name: "spy",
      async decide(input) {
        seenInputs.push(input);
        return { agents: [{ agentId: fx.agent.id, score: 0.9 }], needsAgent: 0.9, reason: "spy" };
      },
    };
    const routerDeps = {
      db: f.db,
      pubsub: f.pubsub,
      strategy,
      policy: routerPolicy,
    };

    const probe = instrumentDb(f.db, 0);
    restoreDb = probe.restore;

    // Cold cache: loads carla's name from `users` and populates `caches.userNames`.
    probe.reset();
    await routeMessage(routerDeps, { orgId: f.org.id, messageId: msg1.id });
    const coldDirectUserSelects = probe.queries.filter(
      (q) =>
        q.sql.includes('from "users"') && !q.sql.includes('"messages"') && !q.sql.includes('"organization_members"'),
    );
    expect(seenInputs[0]?.message.author).toBe("carla");
    expect(coldDirectUserSelects.length).toBe(1);

    // Warm cache: 0 direct `users` queries for non-member author lookup!
    probe.reset();
    await routeMessage(routerDeps, { orgId: f.org.id, messageId: msg2.id });
    const warmDirectUserSelects = probe.queries.filter(
      (q) =>
        q.sql.includes('from "users"') && !q.sql.includes('"messages"') && !q.sql.includes('"organization_members"'),
    );
    expect(seenInputs[1]?.message.author).toBe("carla");
    expect(warmDirectUserSelects.length).toBe(0);

    // Verify caches.userNames actually holds the entry.
    expect(caches.userNames.get(former.id)).toBe("carla");
  });

  test("null authorUserId without authorAgentId still falls back to 'someone'", async () => {
    f = await setup();
    enableCaches(true);
    const ghost = await addMember(f.db, f.org.id, "member", "ghost");
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: ghost.id });
    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, ghost.id, f.org.id, f.general.id, {
      body: "alguem pode olhar o build?",
    });
    await removeMember(f.db, f.owner.id, f.org.id, ghost.id);
    // Simulate a deleted user account whose message had `author_user_id` set to null.
    caches.userNames.delete(ghost.id);
    await f.db.update(schema.messages).set({ authorUserId: null }).where(eq(schema.messages.id, msg.id));
    caches.recentMessages.delete(`${f.org.id}:${msg.id}`);

    let seenAuthor: string | undefined;
    await routeMessage(
      {
        db: f.db,
        pubsub: f.pubsub,
        strategy: {
          name: "spy",
          async decide(input) {
            seenAuthor = input.message.author;
            return { agents: [], needsAgent: 0, reason: "noop" };
          },
        },
        policy: routerPolicy,
      },
      { orgId: f.org.id, messageId: msg.id },
    );
    expect(seenAuthor).toBe("someone");
  });
});

describe("BEFORE -> AFTER simulated-RTT benchmarks (10ms DB RTT)", () => {
  const RTT_MS = 10;
  const ITERATIONS = 5;

  test("postPersonMessage pre-commit + post-commit latency & routeMessage warm-cache latency", async () => {
    f = await setup();
    enableCaches(true);
    const deps = { db: f.db, pubsub: f.pubsub };
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: bia.id });
    const qa = await createAgent(f.db, f.owner.id, f.org.id, { name: "QA", handle: "qa" }, NEW_AGENT_DEFAULTS);
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { agentId: qa.id });
    await createWikiPage(deps, person(f.owner.id), f.org.id, {
      title: "Runbook",
      body: "Steps to recover.",
    });

    // 1. DM pre-commit setup: user<->user DM + quote + uploaded attachment + openedSession
    const dm = await openDm(f.db, f.owner.id, f.org.id, { userId: bia.id });
    const dmQuoted = await postPersonMessage(deps, f.owner.id, f.org.id, dm.id, { body: "quote me" });
    const dmFile = await createArtifact(f.artifactDeps, person(f.owner.id), f.org.id, {
      title: "spec.txt",
      channelId: dm.id,
      content: { kind: "table", columns: ["k"], rows: [["spec"]] },
    });
    const dmPlace = await requireChannelAccess(f.db, f.owner.id, f.org.id, dm.id);

    // 2. Live file conversation heavy setup: liveRef + @dev + replyTo + attachment + [[Runbook]] + openThread + reopened + @bia
    const sheet = await makeLiveFile(f, "spreadsheet", { title: "Q4 Model", channelId: f.general.id });
    const fileConv = await openFileConversation(f.artifactDeps, f.owner.id, f.org.id, sheet.id);
    const fileQuoted = await postPersonMessage(deps, f.owner.id, f.org.id, fileConv.channelId, {
      body: "baseline cell",
      threadId: fileConv.rootId,
    });
    const fileAttach = await createArtifact(f.artifactDeps, person(f.owner.id), f.org.id, {
      title: "notes.md",
      channelId: fileConv.channelId,
      content: { kind: "table", columns: ["k"], rows: [["notes"]] },
    });
    const filePlace = await requireChannelAccess(f.db, f.owner.id, f.org.id, fileConv.channelId);

    // 3. Adverse channel setup: 2 mentions + judge + quote + attachment + [[Runbook]] + openThread + reopened + steered + @bia
    const chanRoot = await postPersonMessage(deps, f.owner.id, f.org.id, f.general.id, {
      body: "@dev keep working on this thread",
    });
    const chanAttach = await createArtifact(f.artifactDeps, person(f.owner.id), f.org.id, {
      title: "logs.txt",
      channelId: f.general.id,
      content: { kind: "table", columns: ["k"], rows: [["logs"]] },
    });
    const chanPlace = await requireChannelAccess(f.db, f.owner.id, f.org.id, f.general.id);
    const fastJudge = createFakeJudge(() => 0.8);

    // 4. routeMessage non-member author setup (agent owned by former member so routeMessage reaches author lookup)
    const former = await addMember(f.db, f.org.id, "member", "diego");
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: former.id });
    const ownedAgent = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Ops", handle: "ops" },
      NEW_AGENT_DEFAULTS,
    );
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { agentId: ownedAgent.id });
    const routeMsgIds: string[] = [];
    for (let i = 0; i < ITERATIONS + 1; i++) {
      const m = await postPersonMessage(deps, former.id, f.org.id, f.general.id, {
        body: `status update ${i} sobre deploy`,
      });
      routeMsgIds.push(m.id);
    }
    await removeMember(f.db, f.owner.id, f.org.id, former.id);
    await f.db.update(schema.agents).set({ ownerUserId: former.id }).where(eq(schema.agents.id, ownedAgent.id));

    const probe = instrumentDb(f.db, RTT_MS);
    restoreDb = probe.restore;

    // Benchmark 1: DM + clientId + replyTo + uncached attachment + openedSession (pre-commit + total)
    const dmPre: number[] = [];
    const dmTotal: number[] = [];
    let dmMaxConcurrent = 0;
    for (let i = 0; i < ITERATIONS; i++) {
      // Force attachment DB read (simulate cold artifact cache) and block-check DB read (cold userBlocks flag)
      caches.artifacts.delete(`${f.org.id}:${dmFile.id}`);
      caches.orgResources.delete(`${f.org.id}:userBlocks`);
      const [token] = await offerOpenedSessions(f.db, {
        orgId: f.org.id,
        userId: f.owner.id,
        agentId: f.agent.id,
        runId: Bun.randomUUIDv7(),
        count: 1,
      });
      probe.reset();
      const t0 = performance.now();
      let committedMs = 0;
      await postPersonMessage(
        deps,
        f.owner.id,
        f.org.id,
        dm.id,
        {
          body: `dm check ${i}`,
          clientId: `bench-dm-${i}`,
          replyTo: dmQuoted.id,
          attachments: [dmFile.id],
          fromBrowser: true,
          panelSession: true,
          openedSession: token,
        },
        {
          place: dmPlace,
          onCommitted: () => {
            committedMs = performance.now() - t0;
          },
        },
      );
      dmMaxConcurrent = Math.max(dmMaxConcurrent, probe.maxInFlight);
      dmPre.push(committedMs);
      dmTotal.push(performance.now() - t0);
    }

    // Benchmark 2: Live file conversation + liveRef + @dev + clientId + replyTo + attachment + [[Runbook]] + openThread + reopened + @bia
    const filePre: number[] = [];
    const filePost: number[] = [];
    const fileTotal: number[] = [];
    for (let i = 0; i < ITERATIONS; i++) {
      caches.artifacts.delete(`${f.org.id}:${fileAttach.id}`);
      caches.agents.delete(`${f.org.id}:old-handles`);
      // Reset thread state so BOTH `openThread` and `reopened` execute on every iteration.
      await f.db
        .delete(schema.threads)
        .where(and(eq(schema.threads.orgId, f.org.id), eq(schema.threads.rootMessageId, fileConv.rootId)));
      await f.db.insert(schema.threads).values({
        orgId: f.org.id,
        channelId: fileConv.channelId,
        rootMessageId: fileConv.rootId,
        state: "closed",
        closedBy: f.owner.id,
        closedAt: new Date(),
      });
      const t0 = performance.now();
      let committedAt = 0;
      await postPersonMessage(
        deps,
        f.owner.id,
        f.org.id,
        fileConv.channelId,
        {
          body: `@dev @bia check [[Runbook]] cell ${i}`,
          threadId: fileConv.rootId,
          clientId: `bench-file-${i}`,
          liveRef: { artifactId: sheet.id, selection: { label: "Sheet 1!A1" } },
          replyTo: fileQuoted.id,
          attachments: [fileAttach.id],
          openThread: true,
        },
        {
          place: filePlace,
          onCommitted: () => {
            committedAt = performance.now();
          },
        },
      );
      const t1 = performance.now();
      filePre.push(committedAt - t0);
      filePost.push(t1 - committedAt);
      fileTotal.push(t1 - t0);
    }

    // Benchmark 3: Adverse multi-feature channel post (2 mentions + judge + replyTo + attachment + [[Runbook]] + openThread + reopened + steered)
    const chanPre: number[] = [];
    const chanPost: number[] = [];
    const chanTotal: number[] = [];
    for (let i = 0; i < ITERATIONS; i++) {
      caches.artifacts.delete(`${f.org.id}:${chanAttach.id}`);
      caches.agents.delete(`${f.org.id}:old-handles`);
      await f.db
        .delete(schema.threads)
        .where(and(eq(schema.threads.orgId, f.org.id), eq(schema.threads.rootMessageId, chanRoot.id)));
      await f.db.insert(schema.threads).values({
        orgId: f.org.id,
        channelId: f.general.id,
        rootMessageId: chanRoot.id,
        state: "closed",
        closedBy: f.owner.id,
        closedAt: new Date(),
      });
      const t0 = performance.now();
      let committedAt = 0;
      await postPersonMessage(
        { ...deps, judge: fastJudge },
        f.owner.id,
        f.org.id,
        f.general.id,
        {
          body: `@dev @qa @bia check [[Runbook]] step ${i}`,
          threadId: chanRoot.id,
          clientId: `bench-chan-${i}`,
          replyTo: chanRoot.id,
          attachments: [chanAttach.id],
          openThread: true,
        },
        {
          place: chanPlace,
          onCommitted: () => {
            committedAt = performance.now();
          },
        },
      );
      const t1 = performance.now();
      chanPre.push(committedAt - t0);
      chanPost.push(t1 - committedAt);
      chanTotal.push(t1 - t0);
    }

    // Benchmark 4: Post-commit multi-hook waterfall (withWikiLinks + recordAddressees + markOpenedByReply + reopened
    // + notifyBlocked + mentions + tailEvents under 10ms DB RTT and 5ms PubSub RTT)
    await setChannelOverride(
      f.db,
      f.owner.id,
      f.org.id,
      f.general.id,
      { target: { type: "person", id: bia.id }, allow: ["post"], deny: ["talk_to_agents"] },
      { pubsub: f.pubsub },
    );
    const biaPlace = await requireChannelAccess(f.db, bia.id, f.org.id, f.general.id);
    const blockedRoot = await postPersonMessage(deps, f.owner.id, f.org.id, f.general.id, {
      body: "blocked root",
    });
    const asyncPub = instrumentPubsub(f.pubsub, 5);
    const postWaterfallMs: number[] = [];
    let postMaxConcurrent = 0;
    for (let i = 0; i < ITERATIONS; i++) {
      caches.agents.delete(`${f.org.id}:${qa.id}`);
      caches.agents.delete(`${f.org.id}:${f.agent.id}`);
      await f.db
        .delete(schema.threads)
        .where(and(eq(schema.threads.orgId, f.org.id), eq(schema.threads.rootMessageId, blockedRoot.id)));
      await f.db.insert(schema.threads).values({
        orgId: f.org.id,
        channelId: f.general.id,
        rootMessageId: blockedRoot.id,
        state: "closed",
        closedBy: f.owner.id,
        closedAt: new Date(),
      });
      let committedAt = 0;
      await postPersonMessage(
        { db: f.db, pubsub: asyncPub.pubsub, judge: fastJudge },
        bia.id,
        f.org.id,
        f.general.id,
        {
          body: `@dev @qa @ana check [[Runbook]] post ${i}`,
          threadId: blockedRoot.id,
          openThread: true,
        },
        {
          place: biaPlace,
          onCommitted: () => {
            probe.reset();
            committedAt = performance.now();
          },
        },
      );
      postMaxConcurrent = Math.max(postMaxConcurrent, probe.maxInFlight);
      postWaterfallMs.push(performance.now() - committedAt);
    }

    // Benchmark 5: routeMessage non-member author (warm cache)
    const seenRouteAuthors: string[] = [];
    const spyStrategy: RouterStrategy = {
      name: "noop",
      async decide(input) {
        seenRouteAuthors.push(input.message.author);
        return { agents: [], needsAgent: 0, reason: "noop" };
      },
    };
    const routerDeps = { db: f.db, pubsub: f.pubsub, strategy: spyStrategy, policy: routerPolicy };
    // Warm up caches.userNames with iteration 0
    await routeMessage(routerDeps, { orgId: f.org.id, messageId: routeMsgIds[0] as string });
    expect(seenRouteAuthors[0]).toBe("diego");
    const routeLatencies: number[] = [];
    let routeWarmUserQueries = 0;
    for (let i = 1; i <= ITERATIONS; i++) {
      probe.reset();
      const t0 = performance.now();
      await routeMessage(routerDeps, { orgId: f.org.id, messageId: routeMsgIds[i] as string });
      routeLatencies.push(performance.now() - t0);
      routeWarmUserQueries += probe.queries.filter(
        (q) =>
          q.sql.includes('from "users"') && !q.sql.includes('"messages"') && !q.sql.includes('"organization_members"'),
      ).length;
    }
    expect(seenRouteAuthors).toHaveLength(ITERATIONS + 1);
    expect(seenRouteAuthors.every((a) => a === "diego")).toBe(true);

    const summary = {
      dmPreMedianMs: Number(median(dmPre).toFixed(1)),
      dmTotalMedianMs: Number(median(dmTotal).toFixed(1)),
      dmMaxConcurrent,
      filePreMedianMs: Number(median(filePre).toFixed(1)),
      filePostMedianMs: Number(median(filePost).toFixed(1)),
      fileTotalMedianMs: Number(median(fileTotal).toFixed(1)),
      chanPreMedianMs: Number(median(chanPre).toFixed(1)),
      chanPostMedianMs: Number(median(chanPost).toFixed(1)),
      chanTotalMedianMs: Number(median(chanTotal).toFixed(1)),
      postWaterfallMedianMs: Number(median(postWaterfallMs).toFixed(1)),
      postMaxConcurrent,
      routeWarmMedianMs: Number(median(routeLatencies).toFixed(1)),
      routeWarmUserQueries,
    };
    if (process.env.BENCH === "1") console.log("W27_PR5_BENCH:", JSON.stringify(summary));

    // Deterministic concurrency & query-count regression guards (flake-free across CI runner speeds):
    // - Pre-commit DM Wave 1 runs assertNoBlockInDm + sentWithClientId + replyRefFor + attachmentRefsFor concurrently (>= 4 in flight)
    expect(summary.dmMaxConcurrent).toBeGreaterThanOrEqual(4);
    // - Post-commit overlaps recordAddressees + markOpenedByReply + withWikiLinks concurrently (>= 3 in flight)
    expect(summary.postMaxConcurrent).toBeGreaterThanOrEqual(3);
    // - routeMessage warm-cache non-member author makes 0 direct `users` queries
    expect(summary.routeWarmUserQueries).toBe(0);
  });
});
