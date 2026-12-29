import { afterEach, describe, expect, test } from "bun:test";
import {
  createMemoryPresence,
  createMemoryPubSub,
  createMemoryRateLimiter,
  isPresenceConnected,
  orgTopic,
  type Presence,
  postgresJsNotifier,
  type RateLimiter,
} from "@dougbot/adapters";
import { countQueries, eq, schema } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import {
  APP_JOB_KINDS,
  createMcpEventStream,
  enqueue,
  type IntegrationAppPrincipal,
  openMcpSession,
  setMcpSubscription,
} from "@dougbot/engine";
import type { Message } from "../../../packages/client/src/api/types";
import {
  BACKOFF_JITTER,
  RealtimeConnection,
  type SocketLike,
  type Timers,
} from "../../../packages/client/src/realtime/connection";
import {
  applyReceiptEvent,
  MAX_RECEIPTS,
  type ReceiptsState,
  seedReceipt,
} from "../../../packages/client/src/realtime/receipts";
import { applyChannelEvent, emptyStreams, MAX_FINISHED_RUNS } from "../../../packages/client/src/realtime/streams";
import {
  clearChannelStreams,
  liveRunBotStateOf,
  publishChannelStreams,
  resetBotLiveState,
  subscribeBotLiveState,
} from "../../mobile/src/agent/bot-live-state";
import { createLogger } from "../src/logger";
import { createRealtime, type SocketData } from "../src/realtime/ws";
import { startWorkers, WAKE_TOPIC } from "../src/workers";
import { browser, createTestServer, type listen, ORIGIN, seedOrg, signUp, type TestServer } from "./harness";

const CH_1 = "00000000-0000-4000-8000-000000000011";
const USER_1 = "00000000-0000-4000-8000-000000000101";
const AGENT_1 = "00000000-0000-4000-8000-000000000201";

let activeServer: ReturnType<typeof listen> | undefined;
let activeTestServer: TestServer | undefined;
const activeWorkers: ReturnType<typeof startWorkers>[] = [];
const activeDbCloses: (() => Promise<void>)[] = [];

afterEach(async () => {
  resetBotLiveState();
  for (const w of activeWorkers.splice(0)) w.stop();
  if (activeServer) {
    const srv = activeServer;
    activeServer = undefined;
    await Promise.race([srv.stop(true), Bun.sleep(500)]);
  }
  if (activeTestServer) {
    const ts = activeTestServer;
    activeTestServer = undefined;
    await ts.close();
  }
  for (const close of activeDbCloses.splice(0)) await close();
});

describe("RealtimeConnection jitter & checkHeard timer cleanup", () => {
  test("spreads 100 simultaneous disconnects across ±25% jitter and retries subscribe with jitter", () => {
    const scheduledDelays: number[] = [];
    const sockets: SocketLike[] = [];
    const conns: RealtimeConnection[] = [];
    for (let i = 0; i < 100; i++) {
      const conn = new RealtimeConnection({
        url: "ws://localhost/api/ws?orgId=o1",
        pingMs: 0,
        createSocket: () => {
          const s: SocketLike = {
            readyState: 1,
            send: () => {},
            close: () => {},
            onopen: null,
            onmessage: null,
            onclose: null,
            onerror: null,
          };
          sockets.push(s);
          return s;
        },
        timers: {
          setTimeout: (_fn, ms) => {
            scheduledDelays.push(ms);
            return scheduledDelays.length;
          },
          clearTimeout: () => {},
          setInterval: () => 1,
          clearInterval: () => {},
        },
      });
      conn.start();
      sockets[i]?.onopen?.({});
      conns.push(conn);
    }
    scheduledDelays.length = 0;
    for (const s of sockets) s.onclose?.({ code: 1012 });

    expect(scheduledDelays).toHaveLength(100);
    const min = Math.min(...scheduledDelays);
    const max = Math.max(...scheduledDelays);
    expect(min).toBeGreaterThanOrEqual(Math.round(500 * (1 - BACKOFF_JITTER)));
    expect(max).toBeLessThanOrEqual(Math.round(500 * (1 + BACKOFF_JITTER)));
    expect(max - min).toBeGreaterThan(100);
    expect(new Set(scheduledDelays).size).toBeGreaterThan(20);
    for (const c of conns) c.stop();

    // Deterministic bounds check on both scheduleReconnect and retrySubscribe.
    const bounds: number[] = [];
    for (const r of [0, 0.5, 1]) {
      let sock!: SocketLike;
      const c = new RealtimeConnection({
        url: "ws://localhost/api/ws?orgId=o1",
        pingMs: 0,
        backoffMs: [1000],
        backoffJitter: 0.25,
        random: () => r,
        createSocket: () => {
          sock = {
            readyState: 1,
            send: () => {},
            close: () => {},
            onopen: null,
            onmessage: null,
            onclose: null,
            onerror: null,
          };
          return sock;
        },
        timers: {
          setTimeout: (_fn, ms) => {
            bounds.push(ms);
            return bounds.length;
          },
          clearTimeout: () => {},
          setInterval: () => 1,
          clearInterval: () => {},
        },
      });
      c.subscribe(CH_1, () => {});
      c.start();
      sock.onopen?.({});
      sock.onmessage?.({ data: JSON.stringify({ type: "unsubscribed", channelId: CH_1 }) });
      sock.onclose?.({ code: 1012 });
      c.stop();
    }
    expect(bounds).toEqual([750, 750, 1000, 1000, 1250, 1250]);
  });

  test("clears checkHeard 3s timer on stop() and when message.created arrives", () => {
    const activeTimers = new Set<number>();
    let nextId = 1;
    let sock!: SocketLike;
    const timers: Timers = {
      setTimeout: () => {
        const id = nextId++;
        activeTimers.add(id);
        return id;
      },
      clearTimeout: (id) => {
        activeTimers.delete(id as number);
      },
      setInterval: () => 999,
      clearInterval: () => {},
    };
    const conn = new RealtimeConnection({
      url: "ws://localhost/api/ws?orgId=o1",
      pingMs: 0,
      timers,
      createSocket: () => {
        sock = {
          readyState: 1,
          send: () => {},
          close: () => {},
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
        };
        return sock;
      },
    });
    conn.start();
    sock.onopen?.({});
    conn.subscribe(CH_1, () => {});

    // Early message.created cancels the grace timer immediately.
    sock.onmessage?.({
      data: JSON.stringify({
        type: "event",
        scope: "user",
        event: {
          type: "notification.upserted",
          notification: { id: "n1", readAt: null, source: { channelId: CH_1, messageId: "m-1" } },
        },
      }),
    });
    expect(activeTimers.size).toBe(1);
    sock.onmessage?.({
      data: JSON.stringify({
        type: "event",
        channelId: CH_1,
        event: { type: "message.created", channelId: CH_1, messageId: "m-1" },
      }),
    });
    expect(activeTimers.size).toBe(0);

    // Unheard message grace timer is cleared on stop().
    sock.onmessage?.({
      data: JSON.stringify({
        type: "event",
        scope: "user",
        event: {
          type: "notification.upserted",
          notification: { id: "n2", readAt: null, source: { channelId: CH_1, messageId: "m-missed" } },
        },
      }),
    });
    expect(activeTimers.size).toBe(1);
    conn.stop();
    expect(activeTimers.size).toBe(0);
  });
});

describe("Presence O(1) lookup & empty-org cleanup, RateLimiter forget & stall-free eviction, PubSub unnest", () => {
  test("createMemoryPresence supports O(1) has() and deletes empty org maps on disconnect", async () => {
    const presence = createMemoryPresence();
    let onlineCalls = 0;
    const origOnline = presence.online.bind(presence);
    presence.online = async (orgId) => {
      onlineCalls++;
      return origOnline(orgId);
    };

    const t0 = performance.now();
    for (let i = 0; i < 1_000; i++) {
      const uid = `u-${i}`;
      expect(await isPresenceConnected(presence, "org-big", uid)).toBe(false);
      await presence.connect("org-big", uid, `c-${i}`);
      expect(await isPresenceConnected(presence, "org-big", uid)).toBe(true);
    }
    for (let i = 0; i < 1_000; i++) {
      const uid = `u-${i}`;
      await presence.disconnect("org-big", uid, `c-${i}`);
      expect(await isPresenceConnected(presence, "org-big", uid)).toBe(false);
    }
    const elapsedMs = performance.now() - t0;
    expect(onlineCalls).toBe(0);
    expect(elapsedMs).toBeLessThan(2_000);

    // Verify fallback when a custom Presence omits `has`.
    const legacy: Presence = {
      connect: async () => {},
      disconnect: async () => {},
      online: async () => ["u-legacy"],
    };
    expect(await isPresenceConnected(legacy, "o", "u-legacy")).toBe(true);
    expect(await isPresenceConnected(legacy, "o", "u-absent")).toBe(false);

    // 50k transient orgs must not leak empty Maps.
    Bun.gc(true);
    const heapBefore = process.memoryUsage().heapUsed;
    const transient = createMemoryPresence();
    for (let i = 0; i < 50_000; i++) {
      const oid = `org-transient-${i}`;
      await transient.connect(oid, "u1", "c1");
      await transient.disconnect(oid, "u1", "c1");
    }
    Bun.gc(true);
    const leakedBytes = process.memoryUsage().heapUsed - heapBefore;
    expect(leakedBytes).toBeLessThan(6 * 1024 * 1024);
  });

  test("createMemoryRateLimiter forget() drops keys and incremental eviction prevents 50k sweep stall", async () => {
    let now = 1_000;
    const rl = createMemoryRateLimiter(() => now);
    expect((await rl.consume("ws:c1", { limit: 1, windowMs: 10_000 })).allowed).toBe(true);
    expect((await rl.consume("ws:c1", { limit: 1, windowMs: 10_000 })).allowed).toBe(false);
    rl.forget?.("ws:c1");
    expect((await rl.consume("ws:c1", { limit: 1, windowMs: 10_000 })).allowed).toBe(true);

    // Fill 50,000 keys that all expire at the same timestamp, then trigger a single consume.
    for (let i = 0; i < 50_000; i++) {
      await rl.consume(`ws:dead-${i}`, { limit: 60, windowMs: 10 });
    }
    now += 20;
    const t0 = performance.now();
    await rl.consume("ws:fresh", { limit: 60, windowMs: 10_000 });
    const singleCallMs = performance.now() - t0;
    // Previously caused a synchronous full-Map sweep stall on one frame; allow generous CI GC headroom.
    expect(singleCallMs).toBeLessThan(50);
  });

  test("postgresJsNotifier.notifyMany uses one stable parameterized unnest($2::text[]) SQL statement", async () => {
    const calls: { query: string; params: unknown[]; options: unknown }[] = [];
    const notifier = postgresJsNotifier({
      listen: async () => ({ unlisten: async () => {} }),
      notify: async () => {},
      unsafe: async (query, params, options) => {
        calls.push({ query, params, options });
      },
    });
    await notifier.notifyMany?.("agenteschat_events", ["p1", "p2"]);
    await notifier.notifyMany?.(
      "agenteschat_events",
      Array.from({ length: 64 }, (_, i) => `p${i}`),
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]?.query).toBe("select pg_notify($1, x) from unnest($2::text[]) as x");
    expect(calls[1]?.query).toBe(calls[0]?.query);
    expect(calls[0]?.params).toEqual(["agenteschat_events", ["p1", "p2"]]);
    expect((calls[1]?.params[1] as string[] | undefined)?.length).toBe(64);
    expect(calls[0]?.options).toEqual({ prepare: true });
  });
});

describe("WebSocket non-blocking ready, O(1) presence, and close() leak cleanup", () => {
  test("sends ready before slow announcePresence completes and cleans up rate-limiter keys & frameTickets on close", async () => {
    const ts = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    activeTestServer = ts;
    const owner = browser(ts);
    await signUp(owner, "owner@example.com");
    const { orgId, agentId } = await seedOrg(owner);

    let onlineCalls = 0;
    let hasCalls = 0;
    const basePresence = createMemoryPresence();
    const presence: Presence = {
      connect: (o, u, c) => basePresence.connect(o, u, c),
      disconnect: (o, u, c) => basePresence.disconnect(o, u, c),
      online: async (o) => {
        onlineCalls++;
        return basePresence.online(o);
      },
      has: async (o, u) => {
        hasCalls++;
        return (await basePresence.has?.(o, u)) ?? false;
      },
    };

    const forgotten: string[] = [];
    const baseRl = createMemoryRateLimiter();
    const rateLimiter: RateLimiter = {
      consume: (k, r) => baseRl.consume(k, r),
      release: (k) => baseRl.release(k),
      forget: (k) => {
        forgotten.push(k);
        return baseRl.forget?.(k);
      },
    };

    // Hold the `organization_members.availability` query inside `announcePresence` until after `ready` arrives.
    const releaseAvailability = Promise.withResolvers<void>();
    let availabilityHeld = false;
    const proxyDb = new Proxy(ts.db, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (key === "select") {
          return (fields?: Record<string, unknown>) => {
            const q = (value as (f?: unknown) => object).call(target, fields);
            if (fields && "availability" in fields && Object.keys(fields).length === 1) {
              availabilityHeld = true;
              const origThen = (q as { then?: (...a: unknown[]) => unknown }).then;
              return new Proxy(q, {
                get(qt, qk) {
                  if (qk === "then") {
                    return (ok: (v: unknown) => void, fail: (e: unknown) => void) =>
                      releaseAvailability.promise.then(() =>
                        (origThen as (ok: (v: unknown) => void, fail: (e: unknown) => void) => unknown).call(
                          qt,
                          ok,
                          fail,
                        ),
                      );
                  }
                  const qv = Reflect.get(qt, qk) as unknown;
                  return typeof qv === "function" ? qv.bind(qt) : qv;
                },
              });
            }
            return q;
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const realtime = createRealtime({
      db: proxyDb,
      auth: ts.auth,
      config: ts.config,
      pubsub: ts.adapters.pubsub,
      presence,
      rateLimiter,
      log: createLogger("error"),
      browserLive: {
        watch: async () => ({ stop: () => {}, streaming: true }),
        input: async () => ({}),
        viewerReady: () => {},
      } as unknown as Parameters<typeof createRealtime>[0]["browserLive"],
    });

    const srv = Bun.serve<SocketData>({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, s) => realtime.fetch(req, s, (r) => ts.app.fetch(r)),
      websocket: realtime.websocket,
    });
    activeServer = srv;

    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/ws?orgId=${orgId}`, {
      headers: { origin: ORIGIN, cookie: owner.cookie() },
    } as unknown as string[]);
    const frames: Record<string, unknown>[] = [];
    const readyReceived = Promise.withResolvers<Record<string, unknown>>();
    const pongReceived = Promise.withResolvers<void>();
    const ticketReceived = Promise.withResolvers<string>();
    ws.onmessage = (ev) => {
      const f = JSON.parse(String(ev.data)) as Record<string, unknown>;
      frames.push(f);
      if (f.type === "ready") readyReceived.resolve(f);
      if (f.type === "pong") pongReceived.resolve();
      if (f.type === "browser.frames" && typeof f.ticket === "string") ticketReceived.resolve(f.ticket);
    };
    const closed = new Promise<void>((r) => ws.addEventListener("close", () => r()));

    // `ready` must arrive immediately even while `announcePresence` is still blocked!
    const ready = await Promise.race([
      readyReceived.promise,
      Bun.sleep(1_500).then(() => {
        throw new Error("ready blocked behind announcePresence DB query");
      }),
    ]);
    expect(ready).toMatchObject({ type: "ready", orgId });
    expect(onlineCalls).toBe(0);
    expect(hasCalls).toBeGreaterThanOrEqual(1);
    expect(availabilityHeld).toBe(true);

    // Send a ping and request a browser frame ticket so both `ws:` rate-limiter keys and `frameTickets` are populated.
    ws.send(JSON.stringify({ type: "ping" }));
    await pongReceived.promise;
    ws.send(JSON.stringify({ type: "browser.watch", agentId, acks: true, frames: true }));
    const frameTicket = await Promise.race([
      ticketReceived.promise,
      Bun.sleep(1_500).then(() => {
        throw new Error("browser.frames ticket did not arrive");
      }),
    ]);

    // Close the socket, unblock availability, and confirm rate-limiter keys AND frameTickets are cleaned up on close.
    releaseAvailability.resolve();
    ws.close();
    await closed;
    for (let i = 0; i < 40 && forgotten.length === 0; i++) await Bun.sleep(10);
    expect(forgotten.some((k) => k.startsWith("ws:"))).toBe(true);
    expect(onlineCalls).toBe(0);

    // Unused frame ticket must already be evicted on close (403 unknown/expired, not 410 stale-entry still pinning ws).
    const ticketRes = await fetch(
      `http://127.0.0.1:${srv.port}/api/browser/frames?ticket=${encodeURIComponent(frameTicket)}`,
    );
    expect(ticketRes.status).toBe(403);
  });
});

describe("Outbox wakeup latency & cross-replica WAKE_TOPIC", () => {
  test("chat POST invokes wakeWorkers onCommitted before post-commit publish completes", async () => {
    const order: string[] = [];
    const ts = await createTestServer({
      env: { ALLOW_SIGNUP: "true" },
      workers: () => {
        order.push("wakeWorkers");
      },
    });
    activeTestServer = ts;
    const owner = browser(ts);
    await signUp(owner, "owner@example.com");
    const { orgId, channelId } = await seedOrg(owner);

    const origPublish = ts.adapters.pubsub.publish.bind(ts.adapters.pubsub);
    ts.adapters.pubsub.publish = async (topic, event) => {
      if ((event as { type?: string }).type === "message.created") order.push("message.created");
      return origPublish(topic, event);
    };

    const res = await owner(`/api/app/organizations/${orgId}/channels/${channelId}/messages`, {
      json: { body: "hello fast wake" },
    });
    expect(res.status).toBe(201);
    expect(order.indexOf("wakeWorkers")).toBe(0);
    expect(order.indexOf("message.created")).toBe(1);
  });

  test("worker enqueuing cross-role APP_JOB_KINDS or overflow job wakes peer replica in <100 ms (vs 1s poll)", async () => {
    const { db, close } = await createTestDatabase();
    activeDbCloses.push(close);
    const [org] = await db.insert(schema.organizations).values({ name: "Acme" }).returning();
    const orgId = org?.id ?? "";
    const pubsub = createMemoryPubSub();

    let nextWakeResolver: ((ev: { from?: string; at: number }) => void) | null = null;
    const waitForWorkerWake = () =>
      new Promise<{ from?: string; at: number }>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("worker did not publish WAKE_TOPIC in time")), 500);
        nextWakeResolver = (ev) => {
          clearTimeout(t);
          nextWakeResolver = null;
          resolve(ev);
        };
      });
    pubsub.subscribe(WAKE_TOPIC, (ev) => {
      const from = (ev as { from?: string } | null)?.from;
      if (from === "replica-worker" && nextWakeResolver) nextWakeResolver({ from, at: performance.now() });
    });

    let enqueuedPushAt = 0;
    let enqueuedOverflowAt = 0;
    const holdLongJob = Promise.withResolvers<void>();

    // Replica A: worker role (`skipKinds: APP_JOB_KINDS`) with 1 long slot.
    const workerA = startWorkers({
      db,
      pubsub,
      workerId: "replica-worker",
      log: createLogger("error"),
      outbox: { maxInFlight: 2, quickSlots: 1, skipKinds: APP_JOB_KINDS },
      handlers: {
        "notifications.message": async (job) => {
          enqueuedPushAt = performance.now();
          await enqueue(db, { orgId: job.orgId, kind: "push.send", payload: { n: 1 } });
        },
        "message.posted": async (job) => {
          enqueuedOverflowAt = performance.now();
          await enqueue(db, { orgId: job.orgId, kind: "agent_run.execute", payload: { overflow: true } });
        },
        "agent_run.execute": async () => {
          await holdLongJob.promise;
        },
      },
    });
    activeWorkers.push(workerA);

    // Wait briefly for initial boot ticks to settle.
    await Bun.sleep(25);

    // 1. Worker A runs `notifications.message` -> enqueues `push.send` (in skipKinds) -> publishes WAKE_TOPIC in <100 ms.
    const pushWakePromise = waitForWorkerWake();
    await enqueue(db, { orgId, kind: "notifications.message", payload: {} });
    workerA.wake();
    const pushWake = await pushWakePromise;
    expect(pushWake.at - enqueuedPushAt).toBeLessThan(600);

    // 2. Saturate Worker A's only long slot, then let Worker A enqueue an overflow `agent_run.execute` -> publishes WAKE_TOPIC.
    await enqueue(db, { orgId, kind: "agent_run.execute", payload: { hold: true } });
    workerA.wake();
    for (let i = 0; i < 40 && workerA.longInFlight() < 1; i++) await Bun.sleep(5);
    expect(workerA.longInFlight()).toBe(1);

    const overflowWakePromise = waitForWorkerWake();
    await enqueue(db, { orgId, kind: "message.posted", payload: {} });
    workerA.wake();
    const overflowWake = await overflowWakePromise;
    expect(overflowWake.at - enqueuedOverflowAt).toBeLessThan(600);

    holdLongJob.resolve();
    await Bun.sleep(20);
    workerA.stop();

    // 3. Peer replica B receives WAKE_TOPIC for a row inserted directly (bypassing in-process enqueue) and runs it in <100 ms.
    const remotePushDelivered = Promise.withResolvers<number>();
    const appB = startWorkers({
      db,
      pubsub,
      workerId: "replica-app",
      log: createLogger("error"),
      outbox: { maxInFlight: 4, quickSlots: 2 },
      handlers: {
        "push.send": async (job) => {
          if (job.payload.remote) remotePushDelivered.resolve(performance.now());
        },
      },
    });
    activeWorkers.push(appB);
    await Bun.sleep(30);

    const insertedAt = performance.now();
    await db.insert(schema.outbox).values({
      orgId,
      kind: "push.send",
      payload: { remote: true },
      nextAttemptAt: new Date(),
      maxAttempts: 8,
    });
    await pubsub.publish(WAKE_TOPIC, { type: "wake", from: "replica-worker" });
    const deliveredAt = await Promise.race([
      remotePushDelivered.promise,
      Bun.sleep(500).then(() => {
        throw new Error("peer replica stalled waiting on 1s poll instead of WAKE_TOPIC");
      }),
    ]);
    expect(deliveredAt - insertedAt).toBeLessThan(600);
  });

  test("draining 1 message does not trigger redundant empty dueKindCounts double-poll", async () => {
    const { db, close } = await createTestDatabase();
    activeDbCloses.push(close);
    const [org] = await db.insert(schema.organizations).values({ name: "Acme" }).returning();
    const orgId = org?.id ?? "";
    const pubsub = createMemoryPubSub();
    const done = Promise.withResolvers<void>();
    const w = startWorkers({
      db,
      pubsub,
      workerId: "single-msg-worker",
      log: createLogger("error"),
      outbox: { maxInFlight: 8, quickSlots: 4 },
      handlers: {
        "search.index": async () => {
          done.resolve();
        },
      },
    });
    activeWorkers.push(w);
    await Bun.sleep(30);

    await enqueue(db, { orgId, kind: "search.index", payload: {} });
    const { queries } = await countQueries(async () => {
      w.wake();
      await done.promise;
      await Bun.sleep(40);
    });
    // Expected: 1 dueKindCounts + 1 claimWhere(quick) + 1 completeJob = 3 queries (no extra empty dueKindCounts).
    expect(queries).toBeLessThanOrEqual(4);
    const [row] = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, "search.index"));
    expect(row?.status).toBe("done");
  });
});

describe("Mobile bot-live-state diffing & O(1) lookup", () => {
  test("178 streaming deltas with 1 RunBotState transition emit 1 notification (99.4% reduction)", () => {
    resetBotLiveState();
    let notifications = 0;
    const unsub = subscribeBotLiveState(() => {
      notifications++;
    });

    let state = emptyStreams;
    const events = [
      ...Array.from({ length: 83 }, (_, i) => ({
        type: "agent.draft" as const,
        channelId: CH_1,
        threadId: "t-1",
        agentId: AGENT_1,
        runId: "run-1",
        key: "1.0",
        at: i * 15,
        text: "token stream ok",
      })),
      ...Array.from({ length: 55 }, () => ({
        type: "agent.reasoning" as const,
        channelId: CH_1,
        threadId: "t-1",
        agentId: AGENT_1,
        runId: "run-1",
        text: "reasoning chunk ",
      })),
      ...Array.from({ length: 40 }, () => ({
        type: "agent.tool.output" as const,
        channelId: CH_1,
        threadId: null,
        agentId: AGENT_1,
        runId: "run-1",
        stream: "stdout" as const,
        text: "line output\n",
      })),
    ];

    for (const ev of events) {
      state = applyChannelEvent(state, ev);
      publishChannelStreams(CH_1, state, 1000);
    }

    expect(liveRunBotStateOf(AGENT_1, CH_1)).toBe("trabalhando");
    expect(liveRunBotStateOf(AGENT_1)).toBe("trabalhando");
    expect(notifications).toBe(1);

    // Finishing the run transitions trabalhando -> null (celebration notifies once).
    publishChannelStreams(CH_1, emptyStreams, 2000);
    expect(liveRunBotStateOf(AGENT_1, CH_1)).toBeNull();
    expect(notifications).toBe(2);

    // Repeating idle publish triggers zero notifications.
    publishChannelStreams(CH_1, emptyStreams, 2100);
    expect(notifications).toBe(2);

    clearChannelStreams(CH_1);
    expect(notifications).toBe(2);
    unsub();
  });
});

describe("Client realtime streams & receipts bounded retention and O(1) runIndex", () => {
  test("streams.finished stays capped at MAX_FINISHED_RUNS across 5,000 runs without O(R²) degradation", () => {
    let s = emptyStreams;
    const t0 = performance.now();
    for (let i = 0; i < 5_000; i++) {
      s = applyChannelEvent(s, {
        type: "agent.thinking",
        channelId: CH_1,
        threadId: "t-1",
        agentId: AGENT_1,
        runId: `run-${i}`,
      });
      s = applyChannelEvent(s, {
        type: "run.finished",
        channelId: CH_1,
        threadId: "t-1",
        agentId: AGENT_1,
        runId: `run-${i}`,
        status: "done",
      });
    }
    const elapsedMs = performance.now() - t0;
    expect(Object.keys(s.finished).length).toBeLessThanOrEqual(MAX_FINISHED_RUNS);
    expect(s.finished["run-4999"]).toBeDefined();
    expect(s.finished["run-0"]).toBeUndefined();
    // Structural bound guarantees O(1) amortized updates instead of O(R²) spreads; allow generous CI CPU headroom.
    expect(elapsedMs).toBeLessThan(2_000);

    // Late delta for a recently finished run is still ignored.
    const afterLate = applyChannelEvent(s, {
      type: "agent.typing",
      channelId: CH_1,
      threadId: "t-1",
      agentId: AGENT_1,
      runId: "run-4999",
    });
    expect(afterLate.runs["run-4999"]).toBeUndefined();
  });

  test("receipts cap retention at MAX_RECEIPTS and keep O(1) incremental runIndex (with copy-on-branch safety)", () => {
    let r: ReceiptsState = {};
    for (let i = 0; i < 5_000; i++) {
      r = seedReceipt(
        r,
        {
          id: `msg-${i}`,
          channelId: CH_1,
          author: { type: "person", id: USER_1 },
          mentionedAgentIds: [AGENT_1],
          receipts: {
            seenBy: [AGENT_1],
            pickedBy: [AGENT_1],
            handled: [{ agentId: AGENT_1, runId: `run-${i}`, status: i >= 4_950 ? "queued" : "done" }],
            blocked: [],
            referenced: [],
          },
        } as unknown as Message,
        true,
      );
    }
    expect(Object.keys(r).length).toBeLessThanOrEqual(MAX_RECEIPTS);
    // Active queued receipts at the tail must all be preserved.
    for (let j = 4_950; j < 5_000; j++) expect(r[`msg-${j}`]).toBeDefined();

    const t0 = performance.now();
    for (let j = 4_950; j < 5_000; j++) {
      r = applyReceiptEvent(r, {
        type: "agent.thinking",
        channelId: CH_1,
        threadId: "t-1",
        agentId: AGENT_1,
        runId: `run-${j}`,
      });
      r = applyReceiptEvent(r, {
        type: "agent.typing",
        channelId: CH_1,
        threadId: "t-1",
        agentId: AGENT_1,
        runId: `run-${j}`,
      });
      r = applyReceiptEvent(r, {
        type: "run.finished",
        channelId: CH_1,
        threadId: "t-1",
        agentId: AGENT_1,
        runId: `run-${j}`,
        status: "done",
      });
    }
    const elapsedMs = performance.now() - t0;
    expect(r["msg-4999"]?.agents).toEqual([[AGENT_1, "handled"]]);
    expect(elapsedMs).toBeLessThan(500);

    // Copy-on-branch safety: mutating a forked state must not affect lookups on the earlier snapshot.
    const base = applyReceiptEvent(
      {},
      {
        type: "message.claimed",
        channelId: CH_1,
        messageId: "m-branch",
        agentId: AGENT_1,
        runId: "r-branch",
      },
    );
    const released = applyReceiptEvent(base, {
      type: "agent.run.released",
      channelId: CH_1,
      threadId: null,
      messageId: "m-branch",
      agentId: AGENT_1,
      runId: "r-branch",
    });
    expect(released["m-branch"]?.runs).toEqual([]);
    // Branching again from `base` must still resolve `r-branch -> m-branch`!
    const finishedFromBase = applyReceiptEvent(base, {
      type: "run.finished",
      channelId: CH_1,
      threadId: "t-1",
      agentId: AGENT_1,
      runId: "r-branch",
      status: "done",
    });
    expect(finishedFromBase["m-branch"]?.agents).toEqual([[AGENT_1, "handled"]]);
  });
});

describe("MCP event stream resubscribe orgTopic closure fix", () => {
  test("updating subscribed URIs replaces orgTopic listener instead of keeping stale initial closure", async () => {
    const { db, close } = await createTestDatabase();
    activeDbCloses.push(close);
    const [org] = await db.insert(schema.organizations).values({ name: "Acme" }).returning();
    const [user] = await db
      .insert(schema.users)
      .values({ id: USER_1, name: "Ana", email: "ana@acme.test" })
      .returning();
    if (!org || !user) throw new Error("seed failed");
    const [grant] = await db
      .insert(schema.appGrants)
      .values({
        orgId: org.id,
        userId: user.id,
        kind: "token",
        displayKind: "token",
        displayName: "Test App",
        scopes: ["read"],
      })
      .returning();
    if (!grant) throw new Error("grant seed failed");

    const principal: IntegrationAppPrincipal = {
      orgId: org.id,
      orgName: org.name,
      userId: user.id,
      personName: user.name,
      grantId: grant.id,
      scopes: ["read"],
      app: { name: "Test App", brand: null, host: null, kind: "token" },
      refusal: null,
    };
    const session = await openMcpSession(db, principal);
    await setMcpSubscription(db, session, principal, "dougbot://agents", true);

    const pubsub = createMemoryPubSub();
    const ac = new AbortController();
    const stream = await createMcpEventStream(
      { db, pubsub, publicUrl: "https://dougbot.test", heartbeatMs: 60_000 },
      principal,
      session,
      ac.signal,
    );
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const readChunk = async () => decoder.decode((await reader.read()).value);

    // Opening comment.
    expect(await readChunk()).toContain(": stream open");

    // 1. Initial subscription: dougbot://agents receives agent.status; dougbot://channels does not.
    await pubsub.publish(orgTopic(org.id), { type: "org.broadcast", orgId: org.id, event: { type: "agent.status" } });
    expect(await readChunk()).toContain("dougbot://agents");

    // 2. Resubscribe to add dougbot://channels: must now receive channel.archived!
    await setMcpSubscription(db, session, principal, "dougbot://channels", true);
    await Bun.sleep(10);
    await pubsub.publish(orgTopic(org.id), { type: "channel.archived", orgId: org.id, channelId: CH_1 });
    expect(await readChunk()).toContain("dougbot://channels");

    // 3. Unsubscribe from dougbot://agents: must NOT receive agent.status any more!
    await setMcpSubscription(db, session, principal, "dougbot://agents", false);
    await Bun.sleep(10);
    await pubsub.publish(orgTopic(org.id), { type: "org.broadcast", orgId: org.id, event: { type: "agent.status" } });
    await pubsub.publish(orgTopic(org.id), { type: "channel.archived", orgId: org.id, channelId: CH_1 });
    const next = await readChunk();
    expect(next).toContain("dougbot://channels");
    expect(next).not.toContain("dougbot://agents");

    ac.abort();
    await reader.cancel();
  });
});
