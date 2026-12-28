import { afterEach, describe, expect, test } from "bun:test";
import {
  createMemoryPubSub,
  listenResumedTopic,
  type PubSub,
  type RealtimeEvent,
  type ZimMedia,
} from "@dougbot/adapters";
import { CACHE_TOPIC, forgetMediaCatalog } from "@dougbot/engine";
import { Hono } from "hono";
import { createApp } from "../src/app";
import { COMPRESS_SYNC_MAX_BYTES } from "../src/http/compress";
import { routeOf } from "../src/http/errors";
import { createReadCache } from "../src/http/read-cache";
import { createLogger } from "../src/logger";
import { type BrowserSocketData, createRealtime, type FrameSocketData, type SocketData } from "../src/realtime/ws";
import {
  type InstallationHold,
  recordInstallationHold,
  WALLET_RELAY_JEV_HELD_SWEEP_THRESHOLD,
} from "../src/routes/wallet-relay/jev";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

const fakeAuth = {
  api: {
    getSession: async ({ headers }: { headers: Headers }) => {
      const uid = headers.get("x-test-user");
      return uid ? { user: { id: uid, email: `${uid}@example.com`, name: uid } } : null;
    },
  },
} as never;

describe("read-cache isolation, echo dedup, orgPeople cap, and async compression", () => {
  test("membership deletePrefix and op=org invalidate only the target org, never sibling orgs", async () => {
    const pubsub = createMemoryPubSub();
    const rc = createReadCache({ auth: fakeAuth, pubsub, enabled: () => true });
    try {
      const app = new Hono();
      app.use("/api/*", rc.middleware);
      app.get("/api/app/organizations/:orgId/channels", (c) => c.json({ org: c.req.param("orgId") }));
      app.get("/api/app/me", (c) => {
        const uid = c.req.header("x-test-user");
        return c.json({ user: { id: uid }, organizations: [{ id: uid === "u-a" ? "org-a" : "org-b" }] });
      });

      const get = (path: string, user: string) =>
        app.request(path, { headers: { cookie: "better-auth.session_token=ok", "x-test-user": user } });

      // Warm org-a, org-b, and both users' /me.
      expect((await get("/api/app/organizations/org-a/channels", "u-a")).headers.get("x-cache")).toBe("MISS");
      expect((await get("/api/app/organizations/org-b/channels", "u-b")).headers.get("x-cache")).toBe("MISS");
      expect((await get("/api/app/me", "u-a")).headers.get("x-cache")).toBe("MISS");
      expect((await get("/api/app/me", "u-b")).headers.get("x-cache")).toBe("MISS");
      expect((await get("/api/app/organizations/org-a/channels", "u-a")).headers.get("x-cache")).toBe("HIT");
      expect((await get("/api/app/organizations/org-b/channels", "u-b")).headers.get("x-cache")).toBe("HIT");

      // membership.deletePrefix on org-a must evict org-a (and u-a's /me) while leaving org-b untouched.
      await pubsub.publish(CACHE_TOPIC, {
        type: "cache.invalidate",
        cache: "membership",
        op: "deletePrefix",
        key: "org-a:",
      });
      expect((await get("/api/app/organizations/org-a/channels", "u-a")).headers.get("x-cache")).toBe("MISS");
      expect((await get("/api/app/me", "u-a")).headers.get("x-cache")).toBe("MISS");
      expect((await get("/api/app/organizations/org-b/channels", "u-b")).headers.get("x-cache")).toBe("HIT");
      expect((await get("/api/app/me", "u-b")).headers.get("x-cache")).toBe("HIT");

      // Coalesced op=org on org-a evicts org-a only.
      expect((await get("/api/app/organizations/org-a/channels", "u-a")).headers.get("x-cache")).toBe("HIT");
      await pubsub.publish(CACHE_TOPIC, { type: "cache.invalidate", op: "org", key: "org-a:" });
      expect((await get("/api/app/organizations/org-a/channels", "u-a")).headers.get("x-cache")).toBe("MISS");
      expect((await get("/api/app/organizations/org-b/channels", "u-b")).headers.get("x-cache")).toBe("HIT");

      // membership clear (or missing orgId) still falls back to invalidating all private reads.
      expect((await get("/api/app/organizations/org-a/channels", "u-a")).headers.get("x-cache")).toBe("HIT");
      await pubsub.publish(CACHE_TOPIC, { type: "cache.invalidate", cache: "membership", op: "clear", key: "" });
      expect((await get("/api/app/organizations/org-a/channels", "u-a")).headers.get("x-cache")).toBe("MISS");
      expect((await get("/api/app/organizations/org-b/channels", "u-b")).headers.get("x-cache")).toBe("MISS");
    } finally {
      rc.close();
    }
  });

  test("delayed local LISTEN echo does not double-evict fresh reads, while remote invalidations still apply", async () => {
    const subs = new Map<string, Set<(event: RealtimeEvent) => void>>();
    const pendingEchoes: (() => void)[] = [];
    const pubsub: PubSub = {
      async publish(topic, event) {
        const cloned = structuredClone(event);
        pendingEchoes.push(() => {
          for (const h of subs.get(topic) ?? []) h(cloned);
        });
      },
      subscribe(topic, handler) {
        let set = subs.get(topic);
        if (!set) {
          set = new Set();
          subs.set(topic, set);
        }
        set.add(handler);
        return () => void set?.delete(handler);
      },
    };
    const deliverRemote = (topic: string, event: RealtimeEvent) => {
      for (const h of subs.get(topic) ?? []) h(structuredClone(event));
    };

    const rc = createReadCache({ auth: fakeAuth, pubsub, enabled: () => true });
    try {
      const app = new Hono();
      app.use("/api/*", rc.middleware);
      app.get("/api/app/organizations/:orgId/channels", (c) => c.json({ ok: true }));

      const read = () =>
        app.request("/api/app/organizations/org-1/channels", {
          headers: { cookie: "better-auth.session_token=ok", "x-test-user": "u-1" },
        });

      await read();
      expect((await read()).headers.get("x-cache")).toBe("HIT");

      // Local publish invalidates immediately via listenToPublishes.
      await pubsub.publish(CACHE_TOPIC, {
        type: "cache.invalidate",
        cache: "membership",
        op: "deletePrefix",
        key: "org-1:",
      });
      // Fresh read repopulates cache before Postgres LISTEN echoes back.
      expect((await read()).headers.get("x-cache")).toBe("MISS");
      expect((await read()).headers.get("x-cache")).toBe("HIT");

      // Delayed LISTEN echo of our own publish arrives: must NOT evict the fresh read.
      for (const flush of pendingEchoes.splice(0)) flush();
      expect((await read()).headers.get("x-cache")).toBe("HIT");

      // A genuine remote invalidation (not published by this process) MUST still evict.
      deliverRemote(CACHE_TOPIC, {
        type: "cache.invalidate",
        cache: "membership",
        op: "deletePrefix",
        key: "org-1:",
      });
      expect((await read()).headers.get("x-cache")).toBe("MISS");

      // listenResumedTopic delivered remotely clears everything.
      expect((await read()).headers.get("x-cache")).toBe("HIT");
      deliverRemote(listenResumedTopic, { type: "pubsub.resumed" });
      expect((await read()).headers.get("x-cache")).toBe("MISS");
    } finally {
      rc.close();
    }
  });

  test("caps orgPeople growth per org and falls back to invalidating only that org", async () => {
    const rc = createReadCache({ auth: fakeAuth, enabled: () => true, maxOrgPeople: 3 });
    try {
      const app = new Hono();
      app.use("/api/*", rc.middleware);
      app.get("/api/app/me", (c) => {
        const uid = c.req.header("x-test-user") ?? "";
        const orgId = uid.startsWith("sib-") ? "org-sib" : "org-big";
        return c.json({ user: { id: uid }, organizations: [{ id: orgId }] });
      });

      const me = (uid: string) =>
        app.request("/api/app/me", { headers: { cookie: "better-auth.session_token=ok", "x-test-user": uid } });

      // Warm 3 users in org-big and 1 user in org-sib.
      for (const uid of ["u1", "u2", "u3", "sib-1"]) {
        expect((await me(uid)).headers.get("x-cache")).toBe("MISS");
        expect((await me(uid)).headers.get("x-cache")).toBe("HIT");
      }

      // 4th distinct user exceeds maxOrgPeople=3: flushes org-big (invalidating u1..u3) while keeping u4 and sib-1 warm.
      expect((await me("u4")).headers.get("x-cache")).toBe("MISS");
      expect((await me("u4")).headers.get("x-cache")).toBe("HIT");
      expect((await me("sib-1")).headers.get("x-cache")).toBe("HIT");
      expect((await me("u1")).headers.get("x-cache")).toBe("MISS");

      // Invalidating org-big still evicts the freshly tracked u4 without touching sib-1.
      rc.invalidateOrg("org-big");
      expect((await me("u4")).headers.get("x-cache")).toBe("MISS");
      expect((await me("sib-1")).headers.get("x-cache")).toBe("HIT");
    } finally {
      rc.close();
    }
  });

  test("compresses responses above 256 KiB asynchronously with per-(entry, coding) coalescing", async () => {
    const rc = createReadCache({ auth: fakeAuth, enabled: () => true });
    try {
      const largeBody = JSON.stringify({ data: "abcdefghij0123456789".repeat(16_000) });
      expect(Buffer.byteLength(largeBody)).toBeGreaterThan(COMPRESS_SYNC_MAX_BYTES);

      const app = new Hono();
      app.use("/api/*", rc.middleware);
      app.get(
        "/api/instance",
        () => new Response(largeBody, { status: 200, headers: { "content-type": "application/json", etag: '"v1"' } }),
      );

      // Warm plain entry first so variant() runs on concurrent HITs.
      const plain = await app.request("/api/instance", { headers: { "accept-encoding": "identity" } });
      expect(plain.headers.get("x-cache")).toBe("MISS");
      expect(await plain.text()).toBe(largeBody);

      const zstdReqs = await Promise.all(
        Array.from({ length: 6 }, () => app.request("/api/instance", { headers: { "accept-encoding": "zstd" } })),
      );
      for (const res of zstdReqs) {
        expect(res.headers.get("x-cache")).toBe("HIT");
        expect(res.headers.get("content-encoding")).toBe("zstd");
        expect(res.headers.get("etag")).toBe('W/"v1"');
        const buf = new Uint8Array(await res.arrayBuffer());
        expect(Number(res.headers.get("content-length"))).toBe(buf.byteLength);
        expect(new TextDecoder().decode(Bun.zstdDecompressSync(buf))).toBe(largeBody);
      }

      const gzipReqs = await Promise.all(
        Array.from({ length: 6 }, () =>
          app.request("/api/instance", { headers: { "accept-encoding": "zstd;q=0, gzip" } }),
        ),
      );
      for (const res of gzipReqs) {
        expect(res.headers.get("x-cache")).toBe("HIT");
        expect(res.headers.get("content-encoding")).toBe("gzip");
        const buf = new Uint8Array(await res.arrayBuffer());
        expect(Number(res.headers.get("content-length"))).toBe(buf.byteLength);
        expect(new TextDecoder().decode(Bun.gunzipSync(buf))).toBe(largeBody);
      }
    } finally {
      rc.close();
    }
  });
});

describe("zero-alloc routeOf and monotonic process-prefixed requestId", () => {
  test("routeOf extracts registered route patterns across nested apps and 404s", async () => {
    const sub = new Hono();
    sub.get("/organizations/:orgId/channels/:channelId/messages", (c) => c.json({ route: routeOf(c) }));

    const app = new Hono();
    const seen: string[] = [];
    app.use("/api/*", async (c, next) => {
      await next();
      seen.push(routeOf(c));
    });
    app.route("/api/app", sub);
    app.notFound((c) => c.json({ route: routeOf(c) }, 404));

    const hit = await app.request("/api/app/organizations/org-123/channels/ch-456/messages");
    expect(hit.status).toBe(200);
    expect(await hit.json()).toEqual({ route: "/api/app/organizations/:orgId/channels/:channelId/messages" });

    const miss = await app.request("/api/does-not-exist/secret-id-999");
    expect(miss.status).toBe(404);
    expect(seen).toEqual(["/api/app/organizations/:orgId/channels/:channelId/messages", "/api/*"]);
    expect(JSON.stringify(seen)).not.toContain("org-123");
    expect(JSON.stringify(seen)).not.toContain("secret-id-999");
  });

  test("app requestId uses a monotonic process-prefixed id and preserves valid client X-Request-Id", async () => {
    const app = createApp({
      edition: "selfhost",
      version: "test",
      modules: [],
      pingDatabase: async () => {},
    });

    const r1 = await app.request("/api/health");
    const r2 = await app.request("/api/health");
    const id1 = r1.headers.get("x-request-id") ?? "";
    const id2 = r2.headers.get("x-request-id") ?? "";
    expect(id1).toMatch(/^[0-9a-f]{16}-[0-9a-z]+$/);
    expect(id2).toMatch(/^[0-9a-f]{16}-[0-9a-z]+$/);
    expect(id1.length).toBeLessThan(32);
    expect(id1.slice(0, 16)).toBe(id2.slice(0, 16));
    expect(Number.parseInt(id2.slice(17), 36)).toBe(Number.parseInt(id1.slice(17), 36) + 1);

    const custom = await app.request("/api/health", { headers: { "x-request-id": "client-trace-42" } });
    expect(custom.headers.get("x-request-id")).toBe("client-trace-42");
  });
});

describe("synchronous WS frame dispatch and shared pinger", () => {
  test("binary, relay, and sync browser frames allocate zero Promises and guarded catches sync + async errors", async () => {
    const logged: Record<string, unknown>[] = [];
    const log = {
      ...createLogger("error"),
      error: (msg: string, fields?: Record<string, unknown>) => {
        logged.push({ msg, ...fields });
      },
    };
    let liveCalls = 0;
    let voiceCalls = 0;
    let ackCalls = 0;
    let fpsSet = 0;
    const realtime = createRealtime({
      db: {} as never,
      auth: {} as never,
      config: { PUBLIC_URL: "http://localhost:3000", NODE_ENV: "test" } as never,
      pubsub: createMemoryPubSub(),
      presence: {} as never,
      rateLimiter: {} as never,
      log,
      browserLive: {} as never,
      live: {
        paths: new Set(["/api/live"]),
        upgrade: () => undefined,
        open: () => {},
        message: (_ws: unknown, raw: string | Buffer) => {
          if (String(raw) === "throw-sync") throw new Error("sync boom");
          liveCalls++;
        },
        close: () => {},
      } as never,
      machines: {
        path: "/api/machines/connect",
        upgrade: () => undefined,
        open: () => {},
        message: async () => {
          throw new Error("async boom");
        },
        close: () => {},
      } as never,
      walletRelayVoice: {
        matches: () => true,
        upgrade: () => undefined,
        open: () => {},
        message: () => {
          voiceCalls++;
        },
        close: () => {},
      } as never,
    });

    const liveSock = {
      readyState: 1,
      data: { kind: "live", orgId: "o1", userId: "u1", fileId: "f1" },
    } as unknown as Bun.ServerWebSocket<SocketData>;
    expect(realtime.websocket.message(liveSock, Buffer.from([1, 2, 3]))).toBeUndefined();
    expect(liveCalls).toBe(1);

    const voiceSock = {
      readyState: 1,
      data: { kind: "wallet.voice" },
    } as unknown as Bun.ServerWebSocket<SocketData>;
    expect(realtime.websocket.message(voiceSock, Buffer.from([4, 5]))).toBeUndefined();
    expect(voiceCalls).toBe(1);

    const pacer = {
      ack: () => void ackCalls++,
      reset: () => {},
      setMinInterval: (ms: number) => {
        fpsSet = ms;
      },
      close: () => {},
      room: () => true,
      send: () => {},
    };
    const browserData: Partial<BrowserSocketData> = {
      kind: "browser",
      orgId: "o1",
      user: { id: "u1", name: "u1", email: "u1@example.com", image: null },
      browserOrder: 0,
      browserFps: new Map(),
      browserPacers: new Map([["a1", pacer as never]]),
      frameSockets: new Map(),
    };
    const browserSock = { readyState: 1, data: browserData } as unknown as Bun.ServerWebSocket<SocketData>;
    const frameSock = {
      readyState: 1,
      data: { kind: "browser.frames", owner: browserSock, agentId: "a1", pacer },
    } as unknown as Bun.ServerWebSocket<SocketData>;
    browserData.frameSockets?.set("a1", frameSock as unknown as Bun.ServerWebSocket<FrameSocketData>);

    expect(realtime.websocket.message(frameSock, '{"type":"ack"}')).toBeUndefined();
    expect(ackCalls).toBe(1);

    const agentUuid = "0193a2b4-0000-7000-8000-000000000001";
    browserData.browserPacers?.set(agentUuid, pacer as never);
    expect(
      realtime.websocket.message(browserSock, JSON.stringify({ type: "browser.ack", agentId: agentUuid })),
    ).toBeUndefined();
    expect(ackCalls).toBe(2);
    expect(
      realtime.websocket.message(browserSock, JSON.stringify({ type: "browser.fps", agentId: agentUuid, maxFps: 10 })),
    ).toBeUndefined();
    expect(fpsSet).toBe(100);

    // Sync throw is caught without returning a Promise.
    expect(realtime.websocket.message(liveSock, "throw-sync")).toBeUndefined();
    expect(logged.some((l) => l.msg === "socket handler failed" && String(l.error).includes("sync boom"))).toBe(true);

    // Async rejection is also caught and logged.
    const machineSock = {
      readyState: 1,
      data: { kind: "machine", conn: null },
    } as unknown as Bun.ServerWebSocket<SocketData>;
    const pending = realtime.websocket.message(machineSock, "hi");
    expect(pending).toBeInstanceOf(Promise);
    await pending;
    expect(logged.some((l) => l.msg === "socket handler failed" && String(l.error).includes("async boom"))).toBe(true);
  });

  test("shared pinger uses one interval across multiple frame sockets and clears it when all close", async () => {
    const realtime = createRealtime({
      db: {} as never,
      auth: {} as never,
      config: { PUBLIC_URL: "http://localhost:3000", NODE_ENV: "test" } as never,
      pubsub: createMemoryPubSub(),
      presence: {} as never,
      rateLimiter: {} as never,
      log: createLogger("error"),
    });

    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    let createdTimers = 0;
    let clearedTimers = 0;
    const ticks: (() => void)[] = [];
    globalThis.setInterval = ((fn: () => void) => {
      createdTimers++;
      ticks.push(fn);
      return { id: createdTimers, unref() {} } as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    globalThis.clearInterval = (() => {
      clearedTimers++;
      ticks.length = 0;
    }) as typeof clearInterval;

    try {
      const makeFrameSock = (agentId: string) => {
        let pings = 0;
        let readyState = 1;
        const pacer = { ack: () => {}, reset: () => {} };
        const owner = {
          readyState: 1,
          data: {
            kind: "browser",
            browserPacers: new Map([[agentId, pacer]]),
            frameSockets: new Map(),
          },
        };
        const sock = {
          get readyState() {
            return readyState;
          },
          data: { kind: "browser.frames", owner, agentId, pacer },
          ping: () => void pings++,
          close: () => {
            readyState = 3;
          },
        } as unknown as Bun.ServerWebSocket<SocketData>;
        return { sock, getPings: () => pings };
      };

      const s1 = makeFrameSock("agent-1");
      const s2 = makeFrameSock("agent-2");
      await realtime.websocket.open(s1.sock);
      await realtime.websocket.open(s2.sock);
      expect(createdTimers).toBe(1);
      expect(clearedTimers).toBe(0);

      ticks[0]?.();
      expect(s1.getPings()).toBe(1);
      expect(s2.getPings()).toBe(1);

      await realtime.websocket.close(s1.sock, 1000);
      expect(clearedTimers).toBe(0);

      ticks[0]?.();
      expect(s1.getPings()).toBe(1);
      expect(s2.getPings()).toBe(2);

      await realtime.websocket.close(s2.sock, 1000);
      expect(clearedTimers).toBe(1);
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }
  });
});

describe("media ref header sniffing avoids full-file buffering on rejected uploads", () => {
  let t: TestServer | undefined;
  afterEach(async () => {
    forgetMediaCatalog();
    await t?.close();
    t = undefined;
  });

  test("rejects oversized image and invalid type from leading 64 KiB slice", async () => {
    const uploads: Uint8Array[] = [];
    const zim: ZimMedia = {
      mode: "direct",
      takeOver: async () => ({ credits: 0, wallets: 0, balance: 0 }),
      catalog: async () => ({ models: [], packs: [] }),
      quote: async () => ({
        model: "m",
        kind: "image",
        quality: "1K",
        aspect: "1:1",
        seconds: 0,
        audio: false,
        credits: 1,
      }),
      balance: async () => ({ balance: 100, ledger: [] }),
      uploadRef: async (_org, bytes, contentType) => {
        uploads.push(bytes);
        return { ref: `ref_${"a".repeat(48)}`, kind: contentType.startsWith("image/") ? "image" : "video" };
      },
      generate: async () => {
        throw new Error("unused");
      },
      generation: async () => {
        throw new Error("unused");
      },
      generations: async () => [],
      file: async () => ({ bytes: new Uint8Array(), contentType: "image/png" }),
      topup: async () => {
        throw new Error("unused");
      },
      topupStatus: async () => {
        throw new Error("unused");
      },
      topups: async () => [],
      chargeCall: async () => {
        throw new Error("unused");
      },
      chargeAi: async () => {
        throw new Error("unused");
      },
      chargeUsage: async () => {
        throw new Error("unused");
      },
      usage: async () => ({ since: new Date().toISOString(), credits: 0, services: [] }),
    };

    t = await createTestServer({ zimMedia: zim, env: { ALLOW_SIGNUP: "true" } });
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId } = await seedOrg(owner);

    const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 1, 2, 3, 4]);
    const bigPng = new Uint8Array(12 * 1024 * 1024 + 1024);
    bigPng.set(pngHeader);
    const badForm = new FormData();
    badForm.append("file", new File([bigPng], "huge.png", { type: "image/png" }));
    const tooLarge = await owner(`/api/app/organizations/${orgId}/media/refs`, { method: "POST", body: badForm });
    expect(tooLarge.status).toBe(413);
    expect(uploads).toHaveLength(0);

    // Small valid PNG (<= 64 KiB) uploads intact via the sniffed buffer.
    const smallForm = new FormData();
    smallForm.append("file", new File([pngHeader], "tiny.png", { type: "image/png" }));
    const okSmall = await owner(`/api/app/organizations/${orgId}/media/refs`, { method: "POST", body: smallForm });
    expect(okSmall.status).toBe(200);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toEqual(pngHeader);

    // Valid PNG larger than 64 KiB still uploads its full byte payload.
    const mediumPng = new Uint8Array(100 * 1024);
    mediumPng.set(pngHeader);
    mediumPng[mediumPng.length - 1] = 0x7f;
    const medForm = new FormData();
    medForm.append("file", new File([mediumPng], "medium.png", { type: "image/png" }));
    const okMed = await owner(`/api/app/organizations/${orgId}/media/refs`, { method: "POST", body: medForm });
    expect(okMed.status).toBe(200);
    expect(uploads).toHaveLength(2);
    expect(uploads[1]?.byteLength).toBe(100 * 1024);
    expect(uploads[1]?.[mediumPng.length - 1]).toBe(0x7f);
  });
});

describe("wallet-relay Jev installation hold sweeping", () => {
  test("sweeps expired holds once threshold is reached and bounds total active holds", () => {
    const held = new Map<string, InstallationHold>();
    const t0 = 1_000_000;
    for (let i = 0; i < WALLET_RELAY_JEV_HELD_SWEEP_THRESHOLD; i++) {
      recordInstallationHold(held, `expired-${i}`, { until: t0 + 10_000, why: "rate_limited" }, t0);
    }
    expect(held.size).toBe(WALLET_RELAY_JEV_HELD_SWEEP_THRESHOLD);

    // One active entry inserted after earlier holds expired sweeps all abandoned holds.
    recordInstallationHold(held, "fresh-1", { until: t0 + 50_000, why: "refused" }, t0 + 20_000);
    expect(held.size).toBe(1);
    expect(held.has("fresh-1")).toBe(true);

    // Active holds are kept while still valid, and hard cap evicts the oldest if exceeded.
    const capped = new Map<string, InstallationHold>();
    for (let i = 0; i < 6; i++) {
      recordInstallationHold(capped, `live-${i}`, { until: t0 + 60_000, why: "rate_limited" }, t0, 2, 4);
    }
    expect(capped.size).toBe(4);
    expect(capped.has("live-0")).toBe(false);
    expect(capped.has("live-1")).toBe(false);
    expect(capped.has("live-5")).toBe(true);
  });
});
