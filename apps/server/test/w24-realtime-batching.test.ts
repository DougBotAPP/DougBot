import { afterEach, describe, expect, test } from "bun:test";
import { createContext, runInContext } from "node:vm";
import { createMemoryRateLimiter, STREAM_CLOSE } from "@dougbot/adapters";
import { APP_LIBRARY_FILES } from "@dougbot/client/lib/local-app-libs";
import { eq, schema } from "@dougbot/db";
import { createArtifact, publishAppRelease, type Stream, type StreamBroker, saveLocalApp } from "@dougbot/engine";
import { LIVE_CLOSE } from "@dougbot/live/protocol";
import { createAppsSite } from "../src/apps-site";
import { appLibrary, minifyThreeGlobal, threeFiles } from "../src/apps-site/libs";
import { createLiveSockets, type LiveSocketData } from "../src/realtime/live";
import { createStreamSockets, type ViewerSocketData } from "../src/realtime/streams";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer | undefined;
afterEach(async () => {
  const current = t;
  t = undefined;
  await current?.close();
});

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`missing ${label}`);
  return value;
}

/** Tracks active `setInterval` handles created while `fn` runs (restoring globals in `finally`). */
async function withIntervalTracker<T>(fn: (count: () => number) => Promise<T>): Promise<T> {
  const origSet = globalThis.setInterval;
  const origClear = globalThis.clearInterval;
  const active = new Set<unknown>();
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const id = origSet(...args);
    active.add(id);
    return id;
  }) as typeof setInterval;
  globalThis.clearInterval = ((id: Parameters<typeof clearInterval>[0]) => {
    active.delete(id);
    return origClear(id);
  }) as typeof clearInterval;
  try {
    return await fn(() => active.size);
  } finally {
    globalThis.setInterval = origSet;
    globalThis.clearInterval = origClear;
  }
}

/** Wraps `db.select` to count queries targeting each table. */
function countSelects(db: TestServer["db"]) {
  const counts = { total: 0, sessions: 0, localAppSites: 0, localAppSessions: 0 };
  const origSelect = db.select.bind(db);
  const proxy = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "select") {
        return (...args: Parameters<typeof db.select>) => {
          const builder = origSelect(...args);
          const origFrom = builder.from.bind(builder);
          builder.from = ((table: unknown, ...rest: unknown[]) => {
            counts.total++;
            if (table === schema.sessions) counts.sessions++;
            if (table === schema.localAppSites) counts.localAppSites++;
            if (table === schema.localAppSessions) counts.localAppSessions++;
            return (origFrom as (...a: unknown[]) => unknown)(table, ...rest);
          }) as typeof builder.from;
          return builder;
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { db: proxy, counts };
}

describe("live WebSocket hub batching", () => {
  test("50 concurrent /api/live sockets use 2 shared timers and 1 batched session query per tick", async () => {
    const srv = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    t = srv;
    const users: { userId: string; token: string }[] = [];
    const owner = browser(srv);
    await signUp(owner, "live-batch-0@example.com");
    const org = await seedOrg(owner);
    for (let i = 1; i < 5; i++) {
      const b = browser(srv);
      await signUp(b, `live-batch-${i}@example.com`);
    }
    const sessionRows = await srv.db.select().from(schema.sessions);
    for (const row of sessionRows) users.push({ userId: row.userId, token: row.token });
    expect(users.length).toBe(5);

    const { db: countedDb, counts } = countSelects(srv.db);
    let pings = 0;

    await withIntervalTracker(async (activeTimers) => {
      const live = createLiveSockets({
        db: countedDb,
        auth: srv.auth,
        config: srv.config,
        pubsub: srv.adapters.pubsub,
        rateLimiter: createMemoryRateLimiter(),
        docs: {
          join: async () => ({
            mode: "edit" as const,
            setMode() {},
            message() {},
            drained() {},
            allStored: () => true,
            leave() {},
          }),
        } as unknown as typeof srv.engine.live,
        artifacts: srv.engine.artifacts,
        limits: {
          perPerson: 100,
          sessionRecheckMs: 110,
          accessRecheckMs: 60_000,
          pingMs: 80,
        },
      });

      const sockets: {
        ws: Bun.ServerWebSocket<LiveSocketData>;
        closed: { code: number; reason: string } | null;
      }[] = [];

      const baseTimers = activeTimers();
      for (let i = 0; i < 50; i++) {
        const u = must(users[i % users.length], "user");
        const entry: { ws: Bun.ServerWebSocket<LiveSocketData>; closed: { code: number; reason: string } | null } = {
          ws: null as unknown as Bun.ServerWebSocket<LiveSocketData>,
          closed: null,
        };
        const ws = {
          readyState: 1,
          send: () => 1,
          ping: () => {
            pings++;
          },
          close: (code: number, reason: string) => {
            entry.closed = { code, reason };
            ws.readyState = 3;
            live.close(ws as unknown as Bun.ServerWebSocket<LiveSocketData>);
          },
          getBufferedAmount: () => 0,
          data: {
            kind: "live" as const,
            orgId: org.orgId,
            fileId: crypto.randomUUID(),
            userId: u.userId,
            sessionToken: u.token,
            text: false,
            mode: "edit" as const,
            channelId: null,
            trashed: false,
            sharing: "org::",
            session: null,
            queue: [],
            waiting: 0,
            pinged: false,
            slowed: false,
            credit: 1024,
            creditAt: Date.now(),
            pumping: false,
            wake: null,
            lastPong: 0,
            sessionValidatedAt: 0,
            sessionCheck: null,
            sessionCheckStartedAt: 0,
            checking: false,
            checkStartedAt: 0,
            checkAgain: false,
            soon: null,
            nextPingAt: 0,
            nextAccessCheckAt: 0,
            listeners: [],
            channelOff: null,
            counted: false,
            ended: false,
            cleaned: false,
          },
        };
        entry.ws = ws as unknown as Bun.ServerWebSocket<LiveSocketData>;
        sockets.push(entry);
        await live.open(entry.ws);
      }

      // 50 concurrent sockets share exactly 2 hub timers (1 session sweep + 1 ping/access sweep) instead of 150.
      expect(activeTimers() - baseTimers).toBe(2);

      // Verify ±25% jitter spread on nextAccessCheckAt across the 50 sockets.
      const accessOffsets = sockets.map((s) => s.ws.data.nextAccessCheckAt);
      const minOffset = Math.min(...accessOffsets);
      const maxOffset = Math.max(...accessOffsets);
      expect(maxOffset - minOffset).toBeGreaterThan(5_000);

      // Wait for one session sweep tick: all 50 sockets checked in ONE DB query and all 50 pinged.
      counts.sessions = 0;
      await Bun.sleep(140);
      expect(counts.sessions).toBe(1);
      expect(pings).toBeGreaterThanOrEqual(50);
      expect(sockets.every((s) => s.closed === null)).toBe(true);

      // Revoke user 0's session and expire user 1's session: ONLY their 20 sockets close with 4403.
      await srv.db.delete(schema.sessions).where(eq(schema.sessions.token, must(users[0], "user 0").token));
      await srv.db
        .update(schema.sessions)
        .set({ expiresAt: new Date(Date.now() - 10_000) })
        .where(eq(schema.sessions.token, must(users[1], "user 1").token));

      await Bun.sleep(140);
      const revokedClosed = sockets.filter((_, idx) => idx % 5 === 0 || idx % 5 === 1);
      const validOpen = sockets.filter((_, idx) => idx % 5 >= 2);
      expect(revokedClosed.every((s) => s.closed?.code === LIVE_CLOSE.forbidden)).toBe(true);
      expect(validOpen.every((s) => s.closed === null)).toBe(true);
      expect(live.count()).toBe(30);

      // Disconnecting the last socket stops both hub timers cleanly.
      for (const s of validOpen) s.ws.close(1000, "done");
      expect(live.count()).toBe(0);
      expect(activeTimers() - baseTimers).toBe(0);
      live.stop();
    });
  });

  test("a database error during batched session sweep closes open /api/live sockets with 1011", async () => {
    const srv = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    t = srv;
    const owner = browser(srv);
    await signUp(owner, "live-err@example.com");
    const org = await seedOrg(owner);
    const [sessRow] = await srv.db.select().from(schema.sessions);
    const sess = must(sessRow, "session");

    let failDb = false;
    const failingDb = new Proxy(srv.db, {
      get(target, prop, receiver) {
        if (prop === "select" && failDb) {
          return () => {
            throw new Error("db unavailable");
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const live = createLiveSockets({
      db: failingDb,
      auth: srv.auth,
      config: srv.config,
      pubsub: srv.adapters.pubsub,
      rateLimiter: createMemoryRateLimiter(),
      docs: {
        join: async () => ({
          mode: "edit" as const,
          setMode() {},
          message() {},
          drained() {},
          allStored: () => true,
          leave() {},
        }),
      } as unknown as typeof srv.engine.live,
      artifacts: srv.engine.artifacts,
      limits: { sessionRecheckMs: 60, accessRecheckMs: 60_000, pingMs: 60_000 },
    });

    const closed: { code: number | null } = { code: null };
    const ws = {
      readyState: 1,
      send: () => 1,
      ping: () => {},
      close: (code: number) => {
        closed.code = code;
        ws.readyState = 3;
        live.close(ws as unknown as Bun.ServerWebSocket<LiveSocketData>);
      },
      getBufferedAmount: () => 0,
      data: {
        kind: "live" as const,
        orgId: org.orgId,
        fileId: crypto.randomUUID(),
        userId: sess.userId,
        sessionToken: sess.token,
        text: false,
        mode: "edit" as const,
        channelId: null,
        trashed: false,
        sharing: "org::",
        session: null,
        queue: [],
        waiting: 0,
        pinged: false,
        slowed: false,
        credit: 1024,
        creditAt: Date.now(),
        pumping: false,
        wake: null,
        lastPong: 0,
        sessionValidatedAt: 0,
        sessionCheck: null,
        sessionCheckStartedAt: 0,
        checking: false,
        checkStartedAt: 0,
        checkAgain: false,
        soon: null,
        nextPingAt: 0,
        nextAccessCheckAt: 0,
        listeners: [],
        channelOff: null,
        counted: false,
        ended: false,
        cleaned: false,
      },
    };
    await live.open(ws as unknown as Bun.ServerWebSocket<LiveSocketData>);
    failDb = true;
    await Bun.sleep(100);
    expect(closed.code).toBe(LIVE_CLOSE.internal);
    live.stop();
  });
});

describe("stream viewer batched session checks", () => {
  test("30 concurrent stream viewers share 1 hub session timer and 1 batched DB query per tick", async () => {
    const srv = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    t = srv;
    const owner = browser(srv);
    await signUp(owner, "stream-0@example.com");
    const org = await seedOrg(owner);
    const other = browser(srv);
    await signUp(other, "stream-1@example.com");
    const sessions = await srv.db.select().from(schema.sessions);
    expect(sessions.length).toBe(2);

    const { db: countedDb, counts } = countSelects(srv.db);
    const brokerCloses: { id: string; code: number }[] = [];
    const fakeBroker = {
      open: (_sock: unknown, input: ViewerSocketData["input"]) =>
        ({ id: crypto.randomUUID(), ...input, closed: false }) as unknown as Stream,
      close: (stream: Stream, code: number) => {
        brokerCloses.push({ id: stream.id, code });
      },
    } as unknown as StreamBroker;

    await withIntervalTracker(async (activeTimers) => {
      const streams = createStreamSockets({
        db: countedDb,
        auth: srv.auth,
        config: srv.config,
        broker: fakeBroker,
        sessionRecheckMs: 90,
      });

      const baseTimers = activeTimers();
      const viewers: { ws: Bun.ServerWebSocket<ViewerSocketData>; closedCode: number | null }[] = [];

      for (let i = 0; i < 30; i++) {
        const s = must(sessions[i % 2], "session");
        const entry = {
          ws: null as unknown as Bun.ServerWebSocket<ViewerSocketData>,
          closedCode: null as number | null,
        };
        const ws = {
          readyState: 1,
          send: () => 1,
          ping: () => {},
          getBufferedAmount: () => 0,
          close: (code: number) => {
            entry.closedCode = code;
            ws.readyState = 3;
            streams.close(ws as unknown as Bun.ServerWebSocket<ViewerSocketData>, code);
          },
          data: {
            kind: "stream.viewer" as const,
            input: {
              userId: s.userId,
              orgId: org.orgId,
              agentId: org.agentId,
              request: { kind: "desktop" as const, mode: "watch" as const },
              sessionToken: s.token,
            },
            stream: null,
            sessionValidatedAt: 0,
            sessionCheckInFlight: null,
            sessionCheckStartedAt: 0,
          },
        };
        entry.ws = ws as unknown as Bun.ServerWebSocket<ViewerSocketData>;
        viewers.push(entry);
        await streams.open(entry.ws);
      }

      expect(activeTimers() - baseTimers).toBe(1);

      counts.sessions = 0;
      await Bun.sleep(125);
      expect(counts.sessions).toBe(1);
      expect(viewers.every((v) => v.closedCode === null)).toBe(true);

      // Revoke session 0: only the 15 viewers on session 0 close with STREAM_CLOSE.forbidden.
      await srv.db.delete(schema.sessions).where(eq(schema.sessions.token, must(sessions[0], "session 0").token));
      await Bun.sleep(125);
      const revoked = viewers.filter((_, idx) => idx % 2 === 0);
      const kept = viewers.filter((_, idx) => idx % 2 === 1);
      expect(revoked.every((v) => v.closedCode === STREAM_CLOSE.forbidden)).toBe(true);
      expect(kept.every((v) => v.closedCode === null)).toBe(true);
      expect(brokerCloses.filter((c) => c.code === STREAM_CLOSE.forbidden)).toHaveLength(15);

      for (const v of kept) v.ws.close(1000, "done");
      expect(activeTimers() - baseTimers).toBe(0);
      streams.stop();
    });
  });
});

describe("published-app SSE per-slug heartbeat hub", () => {
  test("50 concurrent guest SSE viewers on 1 slug share 1 timer, 1 loadHostedApp, and 0 session queries", async () => {
    const srv = await createTestServer({ env: { APPS_DOMAIN: "example.net", ALLOW_SIGNUP: "true" } });
    t = srv;
    const owner = browser(srv);
    await signUp(owner, "sse-owner@example.com");
    const org = await seedOrg(owner);
    const [ownerRow] = await srv.db.select().from(schema.users);
    const ownerId = must(ownerRow, "owner").id;
    const src = await createArtifact(
      srv.engine.artifacts,
      { type: "agent", agentId: org.agentId, channelId: org.channelId },
      org.orgId,
      { title: "Public App", channelId: org.channelId, content: { kind: "html", html: "<p>hello</p>" } },
    );
    const appDeps = { db: srv.db, pubsub: srv.adapters.pubsub, artifacts: srv.engine.artifacts };
    const { app } = await saveLocalApp(appDeps, ownerId, org.orgId, {
      artifactId: src.id,
      manifest: { version: 1, collections: [{ name: "prices", preset: "published", fields: { label: "string" } }] },
    });
    await publishAppRelease(appDeps, ownerId, org.orgId, app.id, {
      visibility: "public",
      acknowledgeWarnings: true,
      slug: "public-hub-app",
    });

    const { db: countedDb, counts } = countSelects(srv.db);

    await withIntervalTracker(async (activeTimers) => {
      const site = createAppsSite({
        db: countedDb,
        config: srv.config,
        adapters: { ...srv.adapters, rateLimiter: createMemoryRateLimiter() },
        heartbeatMs: 120,
      });

      const baseTimers = activeTimers();
      const readers: { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<unknown> }[] = [];
      for (let i = 0; i < 50; i++) {
        const res = await site.fetch(
          new Request("https://public-hub-app.example.net/_doug/db/changes", {
            headers: { host: "public-hub-app.example.net", "x-forwarded-for": `198.51.100.${i + 1}` },
          }),
        );
        expect(res.status).toBe(200);
        const reader = must(res.body?.getReader(), "stream reader");
        const first = await reader.read();
        expect(new TextDecoder().decode(first.value)).toContain("retry:");
        readers.push(reader);
      }

      // 50 concurrent SSE viewers on 1 slug use 1 shared hub timer (not 50).
      expect(activeTimers() - baseTimers).toBe(1);

      counts.localAppSites = 0;
      counts.localAppSessions = 0;
      const beats = await Promise.all(readers.map((r) => r.read()));
      expect(beats.every((b) => new TextDecoder().decode(b.value) === ": ok\n\n")).toBe(true);
      expect(counts.localAppSites).toBe(1);
      expect(counts.localAppSessions).toBe(0);

      await Promise.all(readers.map((r) => r.cancel()));
      expect(activeTimers() - baseTimers).toBe(0);
    });
  });

  test("deduplicates resolveAppSession by unique cookie across signed-in viewers and drops only revoked sessions", async () => {
    const srv = await createTestServer({ env: { APPS_DOMAIN: "example.net", ALLOW_SIGNUP: "true" } });
    t = srv;
    const owner = browser(srv);
    await signUp(owner, "sse-dedup@example.com");
    const org = await seedOrg(owner);
    const [ownerRow] = await srv.db.select().from(schema.users);
    const ownerId = must(ownerRow, "owner").id;
    const src = await createArtifact(
      srv.engine.artifacts,
      { type: "agent", agentId: org.agentId, channelId: org.channelId },
      org.orgId,
      { title: "Dedup App", channelId: org.channelId, content: { kind: "html", html: "<p>hi</p>" } },
    );
    const appDeps = { db: srv.db, pubsub: srv.adapters.pubsub, artifacts: srv.engine.artifacts };
    const { app } = await saveLocalApp(appDeps, ownerId, org.orgId, {
      artifactId: src.id,
      manifest: { version: 1, collections: [{ name: "prices", preset: "published", fields: { label: "string" } }] },
    });
    await publishAppRelease(appDeps, ownerId, org.orgId, app.id, {
      visibility: "public",
      acknowledgeWarnings: true,
      slug: "dedup-hub-app",
    });

    const { db: countedDb, counts } = countSelects(srv.db);
    const site = createAppsSite({
      db: countedDb,
      config: srv.config,
      adapters: { ...srv.adapters, rateLimiter: createMemoryRateLimiter() },
      heartbeatMs: 120,
    });

    const signInVisitor = async (email: string, ip: string) => {
      const origin = "https://dedup-hub-app.example.net";
      const reqRes = await site.fetch(
        new Request(`${origin}/_doug/auth/otp/request`, {
          method: "POST",
          headers: {
            host: "dedup-hub-app.example.net",
            origin,
            "content-type": "application/json",
            "x-forwarded-for": ip,
          },
          body: JSON.stringify({ email }),
        }),
      );
      expect(reqRes.status).toBe(200);
      const jobs = await srv.db.select({ payload: schema.outbox.payload }).from(schema.outbox);
      const match = jobs
        .map((j) => JSON.stringify(j.payload))
        .filter((s) => s.includes(email))
        .at(-1);
      const code = /"code"\s*:\s*"(\d{6})"/.exec(match ?? "")?.[1];
      if (!code) throw new Error(`missing otp for ${email}`);
      const verRes = await site.fetch(
        new Request(`${origin}/_doug/auth/otp/verify`, {
          method: "POST",
          headers: {
            host: "dedup-hub-app.example.net",
            origin,
            "content-type": "application/json",
            "x-forwarded-for": ip,
          },
          body: JSON.stringify({ email, code }),
        }),
      );
      expect(verRes.status).toBe(200);
      const setCookie = verRes.headers.getSetCookie().find((c) => c.startsWith("__Host-doug_app=")) ?? "";
      return setCookie.split(";")[0] ?? "";
    };

    const cookieA = await signInVisitor("alpha@example.org", "198.51.100.201");
    const cookieB = await signInVisitor("beta@example.org", "198.51.100.202");

    const openFeed = async (cookie: string | null, ip: string) => {
      const headers: Record<string, string> = { host: "dedup-hub-app.example.net", "x-forwarded-for": ip };
      if (cookie) headers.cookie = cookie;
      const res = await site.fetch(new Request("https://dedup-hub-app.example.net/_doug/db/changes", { headers }));
      expect(res.status).toBe(200);
      const reader = must(res.body?.getReader(), "stream reader");
      await reader.read();
      return reader;
    };

    // 5 viewers share cookieA, 5 share cookieB, and 4 are guests (14 viewers total).
    const readersA = await Promise.all(Array.from({ length: 5 }, (_, i) => openFeed(cookieA, `198.51.100.${10 + i}`)));
    const readersB = await Promise.all(Array.from({ length: 5 }, (_, i) => openFeed(cookieB, `198.51.100.${20 + i}`)));
    const guestReaders = await Promise.all(Array.from({ length: 4 }, (_, i) => openFeed(null, `198.51.100.${30 + i}`)));

    try {
      counts.localAppSites = 0;
      counts.localAppSessions = 0;
      const allBeats = await Promise.all([...readersA, ...readersB, ...guestReaders].map((r) => r.read()));
      expect(allBeats.every((b) => new TextDecoder().decode(b.value) === ": ok\n\n")).toBe(true);
      // 1 loadHostedApp + 2 deduplicated resolveAppSession queries (for 2 unique cookies, 0 for 4 guests).
      expect(counts.localAppSites).toBe(1);
      expect(counts.localAppSessions).toBe(2);

      // Logout cookieA: only readersA close on the next beat; readersB and guestReaders keep beating.
      await site.fetch(
        new Request("https://dedup-hub-app.example.net/_doug/auth/logout", {
          method: "POST",
          headers: {
            host: "dedup-hub-app.example.net",
            origin: "https://dedup-hub-app.example.net",
            "content-type": "application/json",
            cookie: cookieA,
          },
          body: "{}",
        }),
      );
      const nextA = await Promise.all(readersA.map((r) => r.read()));
      expect(nextA.every((r) => r.done)).toBe(true);
      const nextOthers = await Promise.all([...readersB, ...guestReaders].map((r) => r.read()));
      expect(nextOthers.every((r) => !r.done && new TextDecoder().decode(r.value) === ": ok\n\n")).toBe(true);
    } finally {
      await Promise.all([...readersA, ...readersB, ...guestReaders].map((r) => r.cancel()));
    }
  });
});

describe("Three.js served library minification", () => {
  test("serves minified Three.js (~2.8x smaller raw, ~2.2x smaller gzip), caches synchronously, and preserves all exports", async () => {
    const rawGlobal = threeFiles().global;
    const rawBytes = Buffer.byteLength(rawGlobal);
    const rawGzipBytes = Bun.gzipSync(rawGlobal).byteLength;

    const res = must(await appLibrary(APP_LIBRARY_FILES.threeGlobal, null), "threeGlobal response");
    const minified = await res.text();
    const minBytes = Buffer.byteLength(minified);

    const gzRes = appLibrary(APP_LIBRARY_FILES.threeGlobal, "gzip");
    // Cached in `texts`: subsequent calls return synchronously, not a Promise.
    expect(gzRes).toBeInstanceOf(Response);
    const minGzipBytes = (await (gzRes as Response).arrayBuffer()).byteLength;

    expect(minBytes).toBeLessThan(850_000);
    expect(rawBytes / minBytes).toBeGreaterThan(2.5);
    expect(minGzipBytes).toBeLessThan(210_000);
    expect(rawGzipBytes / minGzipBytes).toBeGreaterThan(2.0);

    // Unknown library still returns null synchronously (for `serveAppLibrary(...) ?? c.text("Not found", 404)`).
    expect(appLibrary("nonexistent.js", null)).toBeNull();

    // Verify exact runtime exports and zero leaked globals.
    const ctxRaw = createContext({ console });
    runInContext(rawGlobal, ctxRaw);
    const ctxMin = createContext({ console });
    runInContext(minified, ctxMin);
    const leaked = Object.keys(ctxMin).filter((k) => k !== "console" && k !== "THREE");
    expect(leaked).toEqual([]);
    const rawKeys = Object.keys(ctxRaw.THREE as Record<string, unknown>).sort();
    const minKeys = Object.keys(ctxMin.THREE as Record<string, unknown>).sort();
    expect(minKeys).toEqual(rawKeys);
    const check = runInContext(
      "const v = new THREE.Vector3(3, 4, 0); [THREE.REVISION, v.length(), typeof THREE.WebGLRenderer].join()",
      ctxMin,
    );
    expect(check).toBe(`${(ctxRaw.THREE as { REVISION: string }).REVISION},5,function`);
  });

  test("falls back safely to raw threeFiles().global if minification throws or fails", async () => {
    const rawGlobal = threeFiles().global;
    const thrown = await minifyThreeGlobal(undefined, undefined, (() => {
      throw new Error("bundler disabled");
    }) as unknown as typeof Bun.build);
    expect(thrown).toBe(rawGlobal);

    const failed = await minifyThreeGlobal(undefined, undefined, (async () => ({
      success: false,
      outputs: [],
      logs: [],
    })) as unknown as typeof Bun.build);
    expect(failed).toBe(rawGlobal);
  });
});
