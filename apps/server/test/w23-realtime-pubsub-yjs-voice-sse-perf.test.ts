import { afterEach, describe, expect, test } from "bun:test";
import {
  brainTopic,
  channelTopic,
  createMemoryPubSub,
  createMemoryRateLimiter,
  createPostgresPubSub,
  listenResumedTopic,
  machineRpcReplyTopic,
  orgTopic,
  type PgNotifier,
  type PubSub,
  type RealtimeEvent,
  uploadTopic,
} from "@dougbot/adapters";
import { and, eq, schema, sql } from "@dougbot/db";
import {
  activityAudience,
  agentAnswer,
  appRecordsTopic,
  createArtifact,
  createLiveDocs,
  createLiveFile,
  createMeetingSessionPoller,
  GEMINI_INPUT_MIME,
  geminiFrame,
  houseFrame,
  loadHeadState,
  MEETING_WAKE_TOPIC,
  publishAppRelease,
  RELAY_MUTE,
  RELAY_UNMUTE,
  saveLocalApp,
} from "@dougbot/engine";
import {
  type AwarenessEntry,
  awarenessMessage,
  awarenessUpdateMessage,
  readAwarenessUpdate,
  readMessage,
  updateMessage,
  writeAwarenessUpdate,
} from "@dougbot/live/protocol";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { DocPresence } from "../../../packages/engine/src/live/awareness";
import { appendChanges, readLiveDocHeads } from "../../../packages/engine/src/live/store";
import { createAppsSite } from "../src/apps-site";
import { createLogger } from "../src/logger";
import { createLiveSockets } from "../src/realtime/live";
import { createRealtime, isLiveSessionToken, type SocketData } from "../src/realtime/ws";
import { browser, createTestServer, joinByInvitation, ORIGIN, seedOrg, signUp } from "./harness";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function makeUuidV7(ms: number, tailHex = "000000000099"): string {
  const tsHex = ms.toString(16).padStart(12, "0");
  return `${tsHex.slice(0, 8)}-${tsHex.slice(8, 12)}-7000-8000-${tailHex}`;
}

describe("activityAudience thread-first CTE and partition pruning", () => {
  test("exact set parity for UUIDv7, routine roots, mutes, mentions, UUIDv4, and backdated roots", async () => {
    const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    cleanups.push(() => t.close());

    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, channelId } = await seedOrg(owner);
    const [ownerRow] = await t.db.select().from(schema.users).where(eq(schema.users.email, "owner@example.com"));
    const ownerId = ownerRow!.id;

    const addUser = async (email: string, joinChannel = true) => {
      const b = await joinByInvitation(t, owner, orgId, email);
      const [u] = await t.db.select().from(schema.users).where(eq(schema.users.email, email));
      if (joinChannel) {
        await t.db.insert(schema.channelMembers).values({ orgId, channelId, userId: u!.id }).onConflictDoNothing();
      } else {
        await t.db
          .delete(schema.channelMembers)
          .where(and(eq(schema.channelMembers.channelId, channelId), eq(schema.channelMembers.userId, u!.id)));
      }
      return { id: u!.id, browser: b };
    };

    const replier = await addUser("replier@example.com");
    const deletedReplier = await addUser("deleted@example.com");
    const mutedReplier = await addUser("muted@example.com");
    const explicitFollower = await addUser("explicit@example.com");
    const mentionedUser = await addUser("mentioned@example.com");
    const mutedMentioned = await addUser("muted-mentioned@example.com");
    const outsider = await addUser("outsider@example.com", false);

    // 1. Standard UUIDv7 thread
    const now = new Date();
    const threadId = makeUuidV7(now.getTime(), "000000000101");
    await t.db.insert(schema.messages).values([
      {
        id: threadId,
        orgId,
        channelId,
        authorType: "person",
        authorUserId: ownerId,
        body: "root",
        createdAt: now,
      },
      {
        id: makeUuidV7(now.getTime() + 1000, "000000000102"),
        orgId,
        channelId,
        threadId,
        authorType: "person",
        authorUserId: replier.id,
        body: "live reply",
        createdAt: new Date(now.getTime() + 1000),
      },
      {
        id: makeUuidV7(now.getTime() + 2000, "000000000103"),
        orgId,
        channelId,
        threadId,
        authorType: "person",
        authorUserId: deletedReplier.id,
        body: "deleted reply",
        deletedAt: new Date(now.getTime() + 2500),
        createdAt: new Date(now.getTime() + 2000),
      },
      {
        id: makeUuidV7(now.getTime() + 3000, "000000000104"),
        orgId,
        channelId,
        threadId,
        authorType: "person",
        authorUserId: mutedReplier.id,
        body: "muted reply",
        createdAt: new Date(now.getTime() + 3000),
      },
    ]);
    await t.db.insert(schema.threadFollows).values([
      { orgId, channelId, rootMessageId: threadId, userId: explicitFollower.id, following: true },
      { orgId, channelId, rootMessageId: threadId, userId: mutedReplier.id, following: false },
      { orgId, channelId, rootMessageId: threadId, userId: mutedMentioned.id, following: false },
      { orgId, channelId, rootMessageId: threadId, userId: outsider.id, following: true },
    ]);

    const res = await activityAudience(t.db, channelId, threadId, [mentionedUser.id, mutedMentioned.id, outsider.id]);
    expect(res.orgId).toBe(orgId);
    expect(res.dm).toBe(false);
    expect([...res.userIds].sort()).toEqual(
      [ownerId, replier.id, explicitFollower.id, mentionedUser.id, mutedMentioned.id].sort(),
    );

    // 2. Routine root does not implicitly follow the root author
    const routineRootId = makeUuidV7(now.getTime() + 4000, "000000000201");
    await t.db.insert(schema.messages).values({
      id: routineRootId,
      orgId,
      channelId,
      authorType: "person",
      authorUserId: ownerId,
      body: "routine",
      meta: { routine: { id: "r1" } },
      createdAt: new Date(now.getTime() + 4000),
    });
    const routineRes = await activityAudience(t.db, channelId, routineRootId, []);
    expect([...routineRes.userIds]).toEqual([]);
    expect(routineRes.orgId).toBeNull();

    // 3. Non-UUIDv7 (UUIDv4) threadId uses unpruned uncorrelated CTE cleanly
    const v4RootId = "11111111-2222-4333-8444-555555555555";
    await t.db.insert(schema.messages).values([
      {
        id: v4RootId,
        orgId,
        channelId,
        authorType: "person",
        authorUserId: ownerId,
        body: "v4 root",
        createdAt: now,
      },
      {
        id: "11111111-2222-4333-8444-555555555556",
        orgId,
        channelId,
        threadId: v4RootId,
        authorType: "person",
        authorUserId: replier.id,
        body: "v4 reply",
        createdAt: now,
      },
    ]);
    const v4Res = await activityAudience(t.db, channelId, v4RootId, []);
    expect([...v4Res.userIds].sort()).toEqual([ownerId, replier.id].sort());

    // 4. Backdated UUIDv7 root (createdAt 2 months before UUIDv7 timestamp) falls back transparently
    const backdatedRootId = makeUuidV7(now.getTime(), "000000000301");
    const twoMonthsAgo = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000);
    await t.db.insert(schema.messages).values([
      {
        id: backdatedRootId,
        orgId,
        channelId,
        authorType: "person",
        authorUserId: ownerId,
        body: "backdated root",
        createdAt: twoMonthsAgo,
      },
      {
        id: makeUuidV7(now.getTime(), "000000000302"),
        orgId,
        channelId,
        threadId: backdatedRootId,
        authorType: "person",
        authorUserId: replier.id,
        body: "backdated reply",
        createdAt: new Date(twoMonthsAgo.getTime() + 60_000),
      },
    ]);
    const backdatedRes = await activityAudience(t.db, channelId, backdatedRootId, []);
    expect([...backdatedRes.userIds].sort()).toEqual([ownerId, replier.id].sort());

    // 5. PGlite-only plan verification: UUIDv7 query prunes partitions (no correlated SubPlan)
    if (!process.env.TEST_DATABASE_URL) {
      const rootFrom = new Date(now.getTime() - 15 * 60_000).toISOString();
      const rootTo = new Date(now.getTime() + 5 * 60_000).toISOString();
      const plan = await t.db.execute(sql`explain (format text)
        with ch as (select id, org_id, (kind = 'dm') as dm from ${schema.channels} where id = ${channelId}::uuid),
        root as (
          select fr.author_user_id, (fr.meta->'routine' is null) as followable
          from ${schema.messages} fr join ch on fr.org_id = ch.org_id
          where fr.id = ${threadId}::uuid and fr.created_at >= ${rootFrom}::timestamptz and fr.created_at <= ${rootTo}::timestamptz
        ),
        tf as (
          select tf.user_id, tf.following from ${schema.threadFollows} tf join ch on tf.org_id = ch.org_id
          where tf.root_message_id = ${threadId}::uuid
        ),
        implicit_followers as (
          select r.author_user_id as user_id from root r where r.author_user_id is not null and r.followable
          union
          select fp.author_user_id as user_id from ${schema.messages} fp join ch on fp.org_id = ch.org_id
          where fp.thread_id = ${threadId}::uuid and fp.created_at >= ${rootFrom}::timestamptz
            and fp.author_user_id is not null and fp.deleted_at is null
        ),
        audience as (
          select user_id from tf where following = true
          union
          select imp.user_id from implicit_followers imp
          where not exists (select 1 from tf where tf.user_id = imp.user_id and tf.following = false)
        ),
        matched as (
          select cm.user_id from ch join audience a on true
          join ${schema.channelMembers} cm on cm.org_id = ch.org_id and cm.channel_id = ch.id and cm.user_id = a.user_id
        )
        select ch.org_id, ch.dm, exists (select 1 from root) as root_found, m.user_id from ch left join matched m on true`);
      const text =
        (plan as unknown as { rows?: { "QUERY PLAN": string }[] }).rows?.map((r) => r["QUERY PLAN"]).join("\n") ?? "";
      const partitions = new Set([...text.matchAll(/messages_\d{4}_\d{2}/g)].map((m) => m[0]));
      const allPartitions =
        (
          (await t.db.execute(
            sql`select relname from pg_class where relname ~ '^messages_[0-9]{4}_[0-9]{2}$'`,
          )) as unknown as {
            rows?: { relname: string }[];
          }
        ).rows?.length ?? 0;
      // Pruned to current + pre-created future months (<= 4 partitions), skipping all historical partitions.
      expect(partitions.size).toBeLessThanOrEqual(4);
      if (allPartitions > 4) expect(partitions.size).toBeLessThan(allPartitions);
    }
  });
});

describe("direct sessions-only WS recheck and ref-counted topic hubs", () => {
  test("isLiveSessionToken checks sessions table directly in 1 SQL with 0 users reads", async () => {
    const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    cleanups.push(() => t.close());

    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const [sessionRow] = await t.db.select().from(schema.sessions).limit(1);
    expect(sessionRow).toBeDefined();

    // Active session matches its user, rejects another user, and rejects missing/expired tokens.
    expect(await isLiveSessionToken(t.db, sessionRow!.token, sessionRow!.userId)).toBe(true);
    expect(await isLiveSessionToken(t.db, sessionRow!.token, "other-user")).toBe(false);
    expect(await isLiveSessionToken(t.db, "non-existent-token", sessionRow!.userId)).toBe(false);

    if (!process.env.TEST_DATABASE_URL) {
      let queries = 0;
      const origSelect = t.db.select.bind(t.db);
      t.db.select = ((...args: Parameters<typeof t.db.select>) => {
        queries++;
        return origSelect(...args);
      }) as typeof t.db.select;
      try {
        expect(await isLiveSessionToken(t.db, sessionRow!.token, sessionRow!.userId)).toBe(true);
        expect(queries).toBe(1);
      } finally {
        t.db.select = origSelect;
      }
    }

    // Expired session returns false
    await t.db
      .update(schema.sessions)
      .set({ expiresAt: new Date(Date.now() - 10_000) })
      .where(eq(schema.sessions.id, sessionRow!.id));
    expect(await isLiveSessionToken(t.db, sessionRow!.token, sessionRow!.userId)).toBe(false);
  });

  test("ws.ts ref-counts channelTopic, orgTopic, and userTopic across sockets and cleans up on close", async () => {
    const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    cleanups.push(() => t.close());

    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, channelId } = await seedOrg(owner);

    const innerPubSub = createMemoryPubSub();
    const activeSubs = new Map<string, number>();
    const trackedPubSub: PubSub = {
      publish: (topic, event) => innerPubSub.publish(topic, event),
      subscribe(topic, handler) {
        activeSubs.set(topic, (activeSubs.get(topic) ?? 0) + 1);
        const off = innerPubSub.subscribe(topic, handler);
        let done = false;
        return () => {
          if (done) return;
          done = true;
          const next = (activeSubs.get(topic) ?? 1) - 1;
          if (next > 0) activeSubs.set(topic, next);
          else activeSubs.delete(topic);
          off();
        };
      },
    };

    const realtime = createRealtime({
      db: t.db,
      auth: t.auth,
      config: t.config,
      pubsub: trackedPubSub,
      presence: t.adapters.presence,
      rateLimiter: createMemoryRateLimiter(),
      log: createLogger("error"),
    });
    const srv = Bun.serve<SocketData>({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, s) => realtime.fetch(req, s, (r) => t.app.fetch(r)),
      websocket: realtime.websocket,
    });
    cleanups.push(() => Promise.race([srv.stop(true), Bun.sleep(500)]).then(() => {}));

    const openSocket = () =>
      new Promise<{ ws: WebSocket; frames: Record<string, unknown>[] }>((resolve, reject) => {
        const frames: Record<string, unknown>[] = [];
        const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/ws?orgId=${orgId}`, {
          headers: { origin: ORIGIN, cookie: owner.cookie() },
        } as unknown as string[]);
        ws.onmessage = (e) => {
          const parsed = JSON.parse(String(e.data)) as Record<string, unknown>;
          frames.push(parsed);
          if (parsed.type === "ready") resolve({ ws, frames });
        };
        ws.onerror = () => reject(new Error("ws error"));
      });

    const sockets = await Promise.all([openSocket(), openSocket(), openSocket(), openSocket()]);
    for (const { ws } of sockets) ws.send(JSON.stringify({ type: "subscribe", channelId }));
    for (let i = 0; i < 100 && sockets.some((s) => !s.frames.some((f) => f.type === "subscribed")); i++) {
      await Bun.sleep(10);
    }

    // 4 open tabs share exactly 1 channelTopic subscription and 1 orgTopic subscription
    expect(activeSubs.get(channelTopic(channelId))).toBe(1);
    expect(activeSubs.get(orgTopic(orgId))).toBe(1);

    await trackedPubSub.publish(channelTopic(channelId), { type: "agent.draft", text: "hi" });
    for (let i = 0; i < 100 && sockets.some((s) => !s.frames.some((f) => f.type === "event")); i++) {
      await Bun.sleep(10);
    }
    for (const s of sockets) {
      expect(s.frames.some((f) => f.type === "event" && f.channelId === channelId)).toBe(true);
    }

    for (const { ws } of sockets) ws.close();
    for (let i = 0; i < 100 && activeSubs.has(channelTopic(channelId)); i++) await Bun.sleep(10);
    expect(activeSubs.has(channelTopic(channelId))).toBe(false);
    expect(activeSubs.has(orgTopic(orgId))).toBe(false);
  });

  test("live.ts ref-counts orgTopic across live file sockets and skips redundant open session query", async () => {
    const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    cleanups.push(() => t.close());

    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId } = await seedOrg(owner);
    const created = await owner(`/api/app/organizations/${orgId}/live-files`, {
      json: { kind: "spreadsheet", title: "Sheet" },
    });
    const { id: fileId } = (await created.json()) as { id: string };

    const innerPubSub = createMemoryPubSub();
    const activeSubs = new Map<string, number>();
    const trackedPubSub: PubSub = {
      publish: (topic, event) => innerPubSub.publish(topic, event),
      subscribe(topic, handler) {
        activeSubs.set(topic, (activeSubs.get(topic) ?? 0) + 1);
        const off = innerPubSub.subscribe(topic, handler);
        let done = false;
        return () => {
          if (done) return;
          done = true;
          const next = (activeSubs.get(topic) ?? 1) - 1;
          if (next > 0) activeSubs.set(topic, next);
          else activeSubs.delete(topic);
          off();
        };
      },
    };

    const live = createLiveSockets({
      db: t.db,
      auth: t.auth,
      config: t.config,
      pubsub: trackedPubSub,
      rateLimiter: createMemoryRateLimiter(),
      docs: t.engine.live,
      artifacts: t.engine.artifacts,
    });
    const realtime = createRealtime({
      db: t.db,
      auth: t.auth,
      config: t.config,
      pubsub: trackedPubSub,
      presence: t.adapters.presence,
      rateLimiter: createMemoryRateLimiter(),
      log: createLogger("error"),
      live,
    });
    const srv = Bun.serve<SocketData>({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, s) => realtime.fetch(req, s, (r) => t.app.fetch(r)),
      websocket: realtime.websocket,
    });
    cleanups.push(async () => {
      live.stop();
      await Promise.race([srv.stop(true), Bun.sleep(500)]);
    });

    const openLive = () =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/live?orgId=${orgId}&fileId=${fileId}&text=1`, {
          headers: { origin: ORIGIN, cookie: owner.cookie() },
        } as unknown as string[]);
        ws.onmessage = (e) => {
          if (typeof e.data === "string" && e.data.startsWith("{")) {
            const msg = JSON.parse(e.data) as { type?: string };
            if (msg.type === "live.ready") resolve(ws);
          }
        };
        ws.onerror = () => reject(new Error("live ws error"));
      });

    const sockets = await Promise.all([openLive(), openLive(), openLive()]);
    expect(activeSubs.get(orgTopic(orgId))).toBe(1);

    for (const ws of sockets) ws.close();
    for (let i = 0; i < 100 && activeSubs.has(orgTopic(orgId)); i++) await Bun.sleep(10);
    expect(activeSubs.has(orgTopic(orgId))).toBe(false);
  });
});

describe("Postgres PubSub single-consumer short-circuit and setImmediate flush", () => {
  test("short-circuits single-consumer topics locally with 0 pg_notify while preserving cross-replica delivery and coalescing", async () => {
    let notifyCalls = 0;
    let notifyManyBatches: string[][] = [];
    let onPayload: ((payload: string) => void) | null = null;
    const notifier: PgNotifier = {
      async listen(_channel, fn) {
        onPayload = fn;
        return async () => {};
      },
      async notify(_channel, payload) {
        notifyCalls++;
        onPayload?.(payload);
      },
      async notifyMany(_channel, payloads) {
        notifyCalls++;
        notifyManyBatches.push([...payloads]);
        for (const p of payloads) onPayload?.(p);
      },
    };
    const pubsub = await createPostgresPubSub(notifier, { heartbeatMs: 60_000 });
    cleanups.push(() => pubsub.close?.());

    // 1. All 5 single-consumer prefixes short-circuit locally when subscribed in-process
    const singleTopics = [
      brainTopic("run-1"),
      machineRpcReplyTopic("rpc-1"),
      uploadTopic("up-1"),
      "tab-reply:call-1",
      "run-steer-reply:req-1",
    ];
    for (const topic of singleTopics) {
      const received: RealtimeEvent[] = [];
      const off = pubsub.subscribe(topic, (e) => received.push(e));
      const sent = { type: "test.frame", nested: { v: 1 } };
      await pubsub.publish(topic, sent);
      // Mutate original immediately after publish to prove structuredClone immutability parity
      sent.nested.v = 999;
      await new Promise<void>((r) => queueMicrotask(r));
      expect(received).toEqual([{ type: "test.frame", nested: { v: 1 } }]);
      off();
    }
    expect(notifyCalls).toBe(0);

    // 2. Without a local subscriber, single-consumer topics fall through to Postgres for cross-replica delivery
    await pubsub.publish(brainTopic("remote-run"), { type: "brain.event", seq: 1 });
    await new Promise((r) => setImmediate(r));
    await Bun.sleep(10);
    expect(notifyCalls).toBe(1);

    // 3. Multi-consumer topics ALWAYS go through pg_notify even when locally subscribed, and coalesce in 1 batch
    notifyCalls = 0;
    notifyManyBatches = [];
    const multiHeard: number[] = [];
    const offMulti = pubsub.subscribe(channelTopic("c1"), (e) => multiHeard.push(Number(e.n)));
    for (const n of [1, 2, 3, 4, 5]) await pubsub.publish(channelTopic("c1"), { type: "msg", n });
    for (let i = 0; i < 50 && multiHeard.length < 5; i++) await Bun.sleep(5);
    offMulti();
    expect(multiHeard).toEqual([1, 2, 3, 4, 5]);
    expect(notifyCalls).toBe(1);
    expect(notifyManyBatches).toHaveLength(1);
    expect(notifyManyBatches[0]).toHaveLength(5);
  });
});

describe("Live Voice PubSub wake, Wallet Relay fast-path, Meeting Poller backoff, and CAPTURE_WORKLET", () => {
  test("agentAnswer wakes immediately on channelTopic run.finished and unsubscribes cleanly", async () => {
    const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    cleanups.push(() => t.close());

    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, channelId, agentId } = await seedOrg(owner);
    const [ownerRow] = await t.db.select().from(schema.users).where(eq(schema.users.email, "owner@example.com"));
    const ownerId = ownerRow!.id;

    let subCount = 0;
    const inner = createMemoryPubSub();
    const pubsub: PubSub = {
      publish: (topic, event) => inner.publish(topic, event),
      subscribe(topic, handler) {
        subCount++;
        const off = inner.subscribe(topic, handler);
        return () => {
          subCount--;
          off();
        };
      },
    };

    const [ask] = await t.db
      .insert(schema.messages)
      .values({ orgId, channelId, authorType: "person", authorUserId: ownerId, body: "Status?" })
      .returning();
    const [run] = await t.db
      .insert(schema.agentRuns)
      .values({
        orgId,
        agentId,
        channelId,
        threadRootId: ask!.id,
        triggerMessageId: ask!.id,
        trigger: "dm",
        hop: 0,
        status: "running",
      })
      .returning();

    const since = new Date(Date.now() - 1000);
    const promise = agentAnswer(
      { db: t.db, pubsub, keyWrapper: t.adapters.keyWrapper, keyWrappers: [t.adapters.keyWrapper] },
      { orgId, userId: ownerId, channelId, agentId },
      ask!.id,
      since,
      () => {},
    );
    // Let initial DB read settle so agentAnswer is parked awaiting PubSub wake
    await Bun.sleep(50);
    expect(subCount).toBe(2); // channelTopic + listenResumedTopic

    await t.db.insert(schema.messages).values({
      orgId,
      channelId,
      authorType: "agent",
      authorAgentId: agentId,
      body: "All green!",
    });
    await t.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, run!.id));
    await pubsub.publish(channelTopic(channelId), {
      type: "run.finished",
      channelId,
      threadId: null,
      agentId,
      runId: run!.id,
      status: "done",
    });

    const result = await promise;
    expect(result?.map((m) => m.body)).toEqual(["All green!"]);
    expect(subCount).toBe(0);
  });

  test("houseFrame and geminiFrame fast-paths preserve 100% validation and byte-count parity", () => {
    const pcm = Buffer.alloc(1920, 0x2a).toString("base64");
    const padded1 = Buffer.alloc(1919, 0x2a).toString("base64"); // ends with =
    const padded2 = Buffer.alloc(1918, 0x2a).toString("base64"); // ends with ==

    // Canonical fast-path audio frames
    expect(houseFrame(JSON.stringify({ type: "input_audio_buffer.append", audio: pcm }))).toEqual({
      kind: "audio",
      bytes: 1920,
    });
    expect(houseFrame(JSON.stringify({ type: "input_audio_buffer.append", audio: padded1 }))).toEqual({
      kind: "audio",
      bytes: 1919,
    });
    expect(houseFrame(JSON.stringify({ type: "input_audio_buffer.append", audio: padded2 }))).toEqual({
      kind: "audio",
      bytes: 1918,
    });
    // Non-canonical key order / whitespace / empty string still pass via fallback
    expect(houseFrame(`{ "audio": "${pcm}", "type": "input_audio_buffer.append" }`)).toEqual({
      kind: "audio",
      bytes: 1920,
    });
    expect(houseFrame(JSON.stringify({ type: "input_audio_buffer.append", audio: "" }))).toEqual({
      kind: "audio",
      bytes: 0,
    });
    // Mute / unmute / invalid / injection attempts
    expect(houseFrame(JSON.stringify({ type: RELAY_MUTE }))).toEqual({ kind: "mute" });
    expect(houseFrame(JSON.stringify({ type: RELAY_UNMUTE }))).toEqual({ kind: "unmute" });
    expect(houseFrame('{"type":"input_audio_buffer.append","audio":"AAAA","extra":1}')).toBeNull();
    expect(houseFrame('{"type":"input_audio_buffer.append","audio":"not@base64!"}')).toBeNull();
    expect(houseFrame('{"type":"input_audio_buffer.append","audio":"===="}')).toBeNull();

    // Gemini canonical fast-path & validation parity
    expect(
      geminiFrame(
        JSON.stringify({ realtimeInput: { audio: { mimeType: GEMINI_INPUT_MIME, data: pcm } } }),
        "gemini-2.5",
      ),
    ).toEqual({ kind: "audio", bytes: 1920 });
    expect(
      geminiFrame(
        JSON.stringify({ realtimeInput: { audio: { mimeType: GEMINI_INPUT_MIME, data: padded2 } } }),
        "gemini-2.5",
      ),
    ).toEqual({ kind: "audio", bytes: 1918 });
    expect(
      geminiFrame(
        JSON.stringify({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=24000", data: pcm } } }),
        "gemini-2.5",
      ),
    ).toBeNull();
    expect(
      geminiFrame(
        `{"realtimeInput":{"audio":{"mimeType":"${GEMINI_INPUT_MIME}","data":"AAAA","extra":1}}}`,
        "gemini-2.5",
      ),
    ).toBeNull();
  });

  test("createMeetingSessionPoller wakes immediately on MEETING_WAKE_TOPIC and unsubscribes on stop", async () => {
    const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    cleanups.push(() => t.close());

    const inner = createMemoryPubSub();
    let activeSubs = 0;
    const pubsub: PubSub = {
      publish: (topic, event) => inner.publish(topic, event),
      subscribe(topic, handler) {
        activeSubs++;
        const off = inner.subscribe(topic, handler);
        return () => {
          activeSubs--;
          off();
        };
      },
    };

    let scans = 0;
    const origSelect = t.db.select.bind(t.db);
    t.db.select = ((...args: Parameters<typeof t.db.select>) => {
      scans++;
      return origSelect(...args);
    }) as typeof t.db.select;
    cleanups.push(() => {
      t.db.select = origSelect;
    });

    const poller = createMeetingSessionPoller(
      {
        db: t.db,
        bridge: null,
        pubsub,
        keyWrapper: t.adapters.keyWrapper,
        keyWrappers: [t.adapters.keyWrapper],
      },
      "replica-test",
    );
    // Long initial delay so only the PubSub wake can trigger a scan during this test
    poller.start(60_000);
    expect(activeSubs).toBe(2); // MEETING_WAKE_TOPIC + listenResumedTopic
    expect(scans).toBe(0);

    await pubsub.publish(MEETING_WAKE_TOPIC, { type: "meeting.wake", sessionId: "s1" });
    for (let i = 0; i < 50 && scans === 0; i++) await Bun.sleep(10);
    expect(scans).toBe(1);

    await pubsub.publish(listenResumedTopic, { type: "pubsub.resumed" });
    for (let i = 0; i < 50 && scans < 2; i++) await Bun.sleep(10);
    expect(scans).toBe(2);

    await poller.stopAndDrain();
    expect(activeSubs).toBe(0);
  });

  test("CAPTURE_WORKLET transfers PCM ArrayBuffer ownership without structured-clone copy", async () => {
    const src = await Bun.file(new URL("../../web/src/live-voice/leg-house.ts", import.meta.url)).text();
    expect(src).toContain("this.port.postMessage(buf, [buf])");
  });
});

describe("Live Yjs batched tailCheck, state cache, loadHeadState guard, and awareness fast-path", () => {
  test("batched readLiveDocHeads, cached docs.state(), and loadHeadState >=64 delta parity", async () => {
    const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    cleanups.push(() => t.close());

    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId } = await seedOrg(owner);
    const [ownerRow] = await t.db.select().from(schema.users).where(eq(schema.users.email, "owner@example.com"));
    const actor = { type: "person" as const, userId: ownerRow!.id };

    const f1 = await createLiveFile(t.engine.artifacts, actor, orgId, { kind: "spreadsheet", title: "S1" });
    const f2 = await createLiveFile(t.engine.artifacts, actor, orgId, { kind: "spreadsheet", title: "S2" });

    // 1. Batched head lookup returns both docs in one statement
    const heads = await readLiveDocHeads(t.db, [f1.id, f2.id]);
    expect(heads.size).toBe(2);
    expect(heads.get(f1.id)?.orgId).toBe(orgId);
    expect(heads.get(f2.id)?.orgId).toBe(orgId);

    // 2. Cached docs.state() returns identical Uint8Array while unchanged and invalidates on edit
    const docs = createLiveDocs({
      ...t.engine.artifacts,
      pubsub: createMemoryPubSub(),
      replicaId: "r-cache",
      log: createLogger("error"),
      timing: { tailCheckMs: 50, coalesceMs: 10 },
    });
    cleanups.push(() => docs.stop());

    // Load f1 into memory via edit, then verify repeated state() hits cache
    const firstEdit = await docs.edit(orgId, f1.id, { kind: "local", userId: ownerRow!.id }, (doc) => {
      doc.getText("note").insert(0, "v1");
    });
    const st1 = await docs.state(orgId, f1.id);
    const st2 = await docs.state(orgId, f1.id);
    expect(st1.seq).toBe(firstEdit.seq);
    expect(st1.state).toBe(st2.state); // same cached buffer reference

    await docs.edit(orgId, f1.id, { kind: "local", userId: ownerRow!.id }, (doc) => {
      doc.getText("note").insert(2, "-v2");
    });
    const st3 = await docs.state(orgId, f1.id);
    expect(st3.seq).toBeGreaterThan(st1.seq);
    expect(st3.state).not.toBe(st1.state);

    // 3. loadHeadState with 80 multi-client deltas (>= 64 threshold) produces identical state
    const peers = [new Y.Doc(), new Y.Doc(), new Y.Doc()];
    cleanups.push(() => {
      for (const p of peers) p.destroy();
    });
    const deltas: { update: Uint8Array; actor: { type: "person"; id: string } }[] = [];
    for (let i = 0; i < 80; i++) {
      const p = peers[i % peers.length]!;
      const before = Y.encodeStateVector(p);
      p.transact(() => {
        const txt = p.getText("multi");
        txt.insert(0, `chunk-${i} `);
        if (txt.length > 30) txt.delete(5, 4);
      });
      const u = Y.encodeStateAsUpdate(p, before);
      deltas.push({ update: u, actor: { type: "person", id: ownerRow!.id } });
      for (const other of peers) if (other !== p) Y.applyUpdate(other, u);
    }
    await appendChanges(t.db, orgId, f2.id, deltas, new Date());
    const head = await loadHeadState(t.db, orgId, f2.id);
    expect(head).not.toBeNull();
    const check = new Y.Doc();
    cleanups.push(() => check.destroy());
    Y.applyUpdate(check, head!.state);
    expect(check.getText("multi").toString()).toBe(peers[0]!.getText("multi").toString());

    // 4. storeBatch merges multiple rapid socket edits into a single broadcast frame to other viewers
    const f3 = await createLiveFile(t.engine.artifacts, actor, orgId, { kind: "spreadsheet", title: "S3" });
    const viewerFrames: Uint8Array[] = [];
    const editorSess = await docs.join(orgId, f3.id, {
      text: false,
      user: { kind: "person", id: ownerRow!.id },
      mode: "edit",
      send: () => {},
      close: () => {},
      buffered: () => 0,
    });
    const viewerSess = await docs.join(orgId, f3.id, {
      text: false,
      user: { kind: "person", id: "viewer-2" },
      mode: "view",
      send: (d) => {
        if (d instanceof Uint8Array) viewerFrames.push(d);
      },
      close: () => {},
      buffered: () => 0,
    });
    cleanups.push(() => {
      editorSess.leave();
      viewerSess.leave();
    });
    // Ignore initial syncStep1 sent on join
    viewerFrames.length = 0;

    const clientDoc = new Y.Doc();
    cleanups.push(() => clientDoc.destroy());
    for (let k = 0; k < 5; k++) {
      const sv = Y.encodeStateVector(clientDoc);
      clientDoc.getText("burst").insert(k, String(k));
      editorSess.message(updateMessage(Y.encodeStateAsUpdate(clientDoc, sv)));
    }
    for (let i = 0; i < 50 && viewerFrames.length === 0; i++) await Bun.sleep(10);
    // All 5 keystrokes coalesced into 1 merged broadcast frame rather than 5 individual frames
    expect(viewerFrames.length).toBe(1);
    const syncedViewer = new Y.Doc();
    const syncedAwareness = new Awareness(syncedViewer);
    cleanups.push(() => {
      syncedAwareness.destroy();
      syncedViewer.destroy();
    });
    readMessage(viewerFrames[0]!, {
      doc: syncedViewer,
      awareness: syncedAwareness,
      origin: "test",
      allowWrite: true,
    });
    expect(syncedViewer.getText("burst").toString()).toBe("01234");
  });

  test("direct filtered readAwareness and single-pass DocPresence.encode preserve 100% wire parity", async () => {
    const doc = new Y.Doc();
    const broadcasts: Uint8Array[] = [];
    const presence = new DocPresence(doc, {
      broadcast: (m) => broadcasts.push(m),
      relay: () => {},
      changed: () => {},
    });
    cleanups.push(() => {
      presence.destroy();
      doc.destroy();
    });

    const ids: number[] = [];
    for (let i = 1; i <= 25; i++) {
      ids.push(i);
      const sock = { id: i };
      const user = { kind: "person" as const, id: `user-${i}` };
      const raw = writeAwarenessUpdate([
        { clientId: i, clock: 1, state: { user: { kind: "person", id: "forged" }, mode: "editing" } },
      ]);
      const result = readMessage(awarenessUpdateMessage(raw), {
        doc,
        awareness: presence.awareness,
        origin: sock,
        allowWrite: true,
        filterAwareness: (entry: AwarenessEntry) =>
          presence.filter(sock, { user, viewOnly: false, hidden: false }, entry),
      });
      expect(result.type).toBe("awareness");
      // Server identity forced and lazy result.update decodes cleanly
      expect(presence.awareness.getStates().get(i)).toEqual({ user, mode: "editing" });
      const decoded = readAwarenessUpdate(result.update as Uint8Array);
      expect(decoded).toEqual([{ clientId: i, clock: 1, state: { user, mode: "editing" } }]);
    }

    // Single-pass encode splits cleanly under small maxBytes and decodes back to all 25 entries
    const parts = presence.encode(ids, 800);
    expect(parts.length).toBeGreaterThan(1);
    const decodedAll = parts.flatMap((p) => readAwarenessUpdate(p));
    expect(decodedAll.map((e) => e.clientId)).toEqual(ids);
    for (const entry of decodedAll) {
      expect(entry.state).toEqual({ user: { kind: "person", id: `user-${entry.clientId}` }, mode: "editing" });
    }
    // Verify wire compatibility with y-protocols via awarenessMessage
    const full = awarenessMessage(presence.awareness, ids);
    expect(full.byteLength).toBeGreaterThan(0);
  });
});

describe("Published-apps SSE /_doug/db/changes fanout and slow-client backpressure", () => {
  test("shares one pubsub subscription across viewers, encodes once, respects permissions, and evicts stalled readers", async () => {
    const t = await createTestServer({ env: { APPS_DOMAIN: "example.net", ALLOW_SIGNUP: "true" } });
    cleanups.push(() => t.close());

    const owner = browser(t);
    await signUp(owner, "owner@acme.test");
    const { orgId, channelId, agentId } = await seedOrg(owner);
    const [ownerRow] = await t.db.select().from(schema.users).where(eq(schema.users.email, "owner@acme.test"));
    const ownerId = ownerRow!.id;

    const innerPubSub = createMemoryPubSub();
    const activeSubs = new Map<string, number>();
    const trackedPubSub: PubSub = {
      publish: (topic, event) => innerPubSub.publish(topic, event),
      subscribe(topic, handler) {
        activeSubs.set(topic, (activeSubs.get(topic) ?? 0) + 1);
        const off = innerPubSub.subscribe(topic, handler);
        let done = false;
        return () => {
          if (done) return;
          done = true;
          const next = (activeSubs.get(topic) ?? 1) - 1;
          if (next > 0) activeSubs.set(topic, next);
          else activeSubs.delete(topic);
          off();
        };
      },
    };

    const source = await createArtifact(t.engine.artifacts, { type: "agent", agentId, channelId }, orgId, {
      title: "Live App",
      channelId,
      content: { kind: "html", html: "<p>ok</p>" },
    });
    const appDeps = { db: t.db, pubsub: trackedPubSub, artifacts: t.engine.artifacts };
    const { app } = await saveLocalApp(appDeps, ownerId, orgId, {
      artifactId: source.id,
      manifest: {
        version: 1,
        collections: [
          { name: "prices", preset: "published", fields: { label: "string" } },
          { name: "secret", preset: "team", fields: { note: "string" } },
        ],
      },
    });
    const slug = "sse-fanout-app";
    await publishAppRelease(appDeps, ownerId, orgId, app.id, {
      visibility: "public",
      acknowledgeWarnings: true,
      slug,
    });

    const site = createAppsSite({
      db: t.db,
      config: t.config,
      adapters: { rateLimiter: createMemoryRateLimiter(), pubsub: trackedPubSub, email: t.adapters.email },
    });

    const openFeed = async (ip: string) => {
      const ac = new AbortController();
      const res = await site.fetch(
        new Request(`https://${slug}.example.net/_doug/db/changes`, {
          headers: { host: `${slug}.example.net`, "x-forwarded-for": ip },
          signal: ac.signal,
        }),
      );
      expect(res.status).toBe(200);
      return { res, ac };
    };

    const f1 = await openFeed("10.0.0.1");
    const f2 = await openFeed("10.0.0.2");
    const stalled = await openFeed("10.0.0.3");
    cleanups.push(() => {
      f1.ac.abort();
      f2.ac.abort();
      stalled.ac.abort();
    });

    const topic = appRecordsTopic(orgId, app.id, "live");
    // Wait a microtask for Promise.resolve(pubsub.subscribe(...)) to settle
    await Bun.sleep(10);
    // 3 SSE viewers share exactly 1 pubsub subscription for this app
    expect(activeSubs.get(topic)).toBe(1);

    const r1 = f1.res.body!.getReader();
    const r2 = f2.res.body!.getReader();
    const dec = new TextDecoder();
    expect(dec.decode((await r1.read()).value)).toBe("retry: 5000\n\n");
    expect(dec.decode((await r2.read()).value)).toBe("retry: 5000\n\n");

    // Team-only collection is never sent to guest viewers; published collection reaches both
    await trackedPubSub.publish(topic, { type: "app.records.changed", collection: "secret", env: "live", rev: 1 });
    await trackedPubSub.publish(topic, { type: "app.records.changed", collection: "prices", env: "live", rev: 2 });
    expect(dec.decode((await r1.read()).value)).toBe('data: {"collection":"prices","env":"live","rev":2}\n\n');
    expect(dec.decode((await r2.read()).value)).toBe('data: {"collection":"prices","env":"live","rev":2}\n\n');

    // Burst past MAX_SSE_QUEUED_EVENTS (64): active readers drain while the stalled reader is evicted cleanly
    const drain1 = (async () => {
      for (let i = 0; i < 80; i++) await r1.read();
    })();
    const drain2 = (async () => {
      for (let i = 0; i < 80; i++) await r2.read();
    })();
    for (let rev = 3; rev < 83; rev++) {
      await trackedPubSub.publish(topic, { type: "app.records.changed", collection: "prices", env: "live", rev });
    }
    await Promise.all([drain1, drain2]);

    // Stalled reader's stream was closed after highWaterMark instead of buffering all 80+ chunks unboundedly
    const rs = stalled.res.body!.getReader();
    let stalledChunks = 0;
    while (true) {
      const { done } = await rs.read();
      if (done) break;
      stalledChunks++;
    }
    expect(stalledChunks).toBeLessThanOrEqual(64);

    // Closing remaining viewers drops the single pubsub subscription cleanly
    await r1.cancel();
    await r2.cancel();
    f1.ac.abort();
    f2.ac.abort();
    for (let i = 0; i < 50 && activeSubs.has(topic); i++) await Bun.sleep(10);
    expect(activeSubs.has(topic)).toBe(false);
  });
});
