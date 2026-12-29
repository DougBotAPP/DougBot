import { expect, test } from "bun:test";
import {
  createPostgresPubSub,
  listenResumedTopic,
  type PgNotifier,
  postgresJsNotifier,
  type RealtimeEvent,
  replicaOf,
  topicOf,
} from "../src/pubsub";

test("replicaOf extracts the replica id without parsing and preserves topicOf compatibility", () => {
  const stamped = JSON.stringify({ t: "channel:abc", r: "0123456789abcdef", e: { type: "message.created", n: 1 } });
  expect(topicOf(stamped)).toBe("channel:abc");
  expect(replicaOf(stamped)).toBe("0123456789abcdef");

  // Internal payloads (heartbeat / missed) and legacy payloads without `"r"` return null.
  expect(
    replicaOf(JSON.stringify({ t: "pubsub.heartbeat", e: { type: "heartbeat", replica: "abc", n: 1 } })),
  ).toBeNull();
  expect(replicaOf(JSON.stringify({ t: "channel:abc", e: { type: "x" } }))).toBeNull();
  expect(replicaOf(JSON.stringify({ t: 'a"b', r: "abc", e: {} }))).toBeNull();
  expect(replicaOf(JSON.stringify({ t: "channel:abc", r: 'a"b', e: {} }))).toBeNull();
  expect(replicaOf("not json")).toBeNull();

  // Escapes inside `"e"` do not confuse `replicaOf`.
  const withEscapedBody = JSON.stringify({
    t: "channel:abc",
    r: "deadbeef12345678",
    e: { type: "msg", body: 'quote " and slash \\' },
  });
  expect(replicaOf(withEscapedBody)).toBe("deadbeef12345678");
});

test("publish delivers locally on a microtask before NOTIFY and skips own-replica echo with zero JSON.parse", async () => {
  const listeners: ((payload: string) => void)[] = [];
  const sent: string[] = [];
  const notifier: PgNotifier = {
    listen: async (_channel, on, onListen) => {
      listeners.push(on);
      onListen?.();
      return async () => {};
    },
    notify: async (_channel, payload) => {
      sent.push(payload);
      for (const on of listeners) on(payload);
    },
    notifyMany: async (_channel, payloads) => {
      sent.push(...payloads);
      for (const p of payloads) for (const on of listeners) on(p);
    },
  };

  const pubsub = await createPostgresPubSub(notifier, { heartbeatMs: 60_000 });
  const heard: RealtimeEvent[] = [];
  pubsub.subscribe("channel:fast", (event) => heard.push(event));

  const origParse = JSON.parse;
  let parses = 0;
  JSON.parse = ((text: string, reviver?: (key: string, value: unknown) => unknown) => {
    parses++;
    return origParse(text, reviver);
  }) as typeof JSON.parse;

  try {
    const outgoing: RealtimeEvent = { type: "message.created", n: 1 };
    await pubsub.publish("channel:fast", outgoing);
    // Mutating caller object immediately after publish must not corrupt the queued local delivery.
    outgoing.n = 999;

    // Microtask runs before setTimeout(flush, 0) sends NOTIFY.
    await Promise.resolve();
    expect(heard).toEqual([{ type: "message.created", n: 1 }]);
    expect(sent).toEqual([]);

    // Now let NOTIFY flush and echo back through LISTEN.
    await Bun.sleep(20);
    expect(sent).toHaveLength(1);
    expect(heard).toEqual([{ type: "message.created", n: 1 }]);
    expect(parses).toBe(0);
  } finally {
    JSON.parse = origParse;
    await pubsub.close?.();
  }
});

test("own-replica echo advances gap on reconnect without parsing or duplicate delivery, and peer replicas receive once", async () => {
  const listeners: { on: (payload: string) => void; onListen?: () => void }[] = [];
  const notifier: PgNotifier = {
    listen: async (_channel, on, onListen) => {
      const entry = { on, onListen };
      listeners.push(entry);
      onListen?.();
      return async () => {
        const idx = listeners.indexOf(entry);
        if (idx >= 0) listeners.splice(idx, 1);
      };
    },
    notify: async (_channel, payload) => {
      for (const l of [...listeners]) l.on(payload);
    },
  };

  const a = await createPostgresPubSub(notifier, { heartbeatMs: 60_000 });
  const b = await createPostgresPubSub(notifier, { heartbeatMs: 60_000 });
  const aEvents: RealtimeEvent[] = [];
  const bEvents: RealtimeEvent[] = [];
  const aResumed: RealtimeEvent[] = [];
  a.subscribe("channel:shared", (e) => aEvents.push(e));
  b.subscribe("channel:shared", (e) => bEvents.push(e));
  a.subscribe(listenResumedTopic, (e) => aResumed.push(e));

  // Simulate postgres.js LISTEN reconnect on replica A.
  listeners[0]?.onListen?.();

  await a.publish("channel:shared", { type: "msg", id: "1" });
  // Escaped-quote topic also never double-delivers on A and reaches B once.
  const aEscaped: RealtimeEvent[] = [];
  const bEscaped: RealtimeEvent[] = [];
  a.subscribe('topic:"quoted"', (e) => aEscaped.push(e));
  b.subscribe('topic:"quoted"', (e) => bEscaped.push(e));
  await a.publish('topic:"quoted"', { type: "escaped", id: "2" });

  // Wait for Postgres round-trip to flush.
  await Bun.sleep(25);
  expect(aEvents).toEqual([{ type: "msg", id: "1" }]);
  expect(bEvents).toEqual([{ type: "msg", id: "1" }]);
  expect(aEscaped).toEqual([{ type: "escaped", id: "2" }]);
  expect(bEscaped).toEqual([{ type: "escaped", id: "2" }]);
  expect(aResumed).toEqual([{ type: "pubsub.resumed" }]);

  // Legacy payload from an older replica without `"r"` still delivers cleanly.
  const legacyPayload = JSON.stringify({ t: "channel:shared", e: { type: "legacy", id: "3" } });
  listeners[0]?.on(legacyPayload);
  expect(aEvents).toEqual([
    { type: "msg", id: "1" },
    { type: "legacy", id: "3" },
  ]);

  await Promise.all([a.close?.(), b.close?.()]);
});

test("postgresJsNotifier routes NOTIFY and notifyMany to dedicated notifyClient and closes it cleanly", async () => {
  const poolCalls: string[] = [];
  const notifyCalls: { kind: string; args: unknown[] }[] = [];
  const notifyEnded: unknown[] = [];
  let notifyCreated = 0;

  const pool = {
    listen: async () => {
      poolCalls.push("listen");
      return { unlisten: async () => {} };
    },
    notify: async () => {
      poolCalls.push("notify");
    },
    unsafe: async () => {
      poolCalls.push("unsafe");
    },
  };

  const notifyClient = () => {
    notifyCreated++;
    return {
      listen: async () => {
        throw new Error("notifyClient must not be used for LISTEN");
      },
      notify: async (channel: string, payload: string) => {
        notifyCalls.push({ kind: "notify", args: [channel, payload] });
      },
      unsafe: async (query: string, params: string[]) => {
        notifyCalls.push({ kind: "unsafe", args: [query, params] });
      },
      end: async (options?: { timeout?: number }) => {
        notifyEnded.push(options);
      },
    };
  };

  const notifier = postgresJsNotifier(pool, null, notifyClient);
  expect(notifier.restart).toBeUndefined();
  expect(notifier.close).toBeDefined();

  await notifier.notify("agenteschat_events", "p1");
  await notifier.notifyMany?.("agenteschat_events", ["p2", "p3"]);

  expect(poolCalls).toEqual([]);
  expect(notifyCreated).toBe(1);
  expect(notifyCalls).toEqual([
    { kind: "notify", args: ["agenteschat_events", "p1"] },
    { kind: "unsafe", args: ["select pg_notify($1, $2), pg_notify($1, $3)", ["agenteschat_events", "p2", "p3"]] },
  ]);

  await notifier.close?.();
  expect(notifyEnded).toEqual([{ timeout: 5 }]);

  // Without notifyClient, notifications fall back to the main pool client.
  const fallback = postgresJsNotifier(pool);
  await fallback.notify("agenteschat_events", "p4");
  expect(poolCalls).toEqual(["notify"]);
});
