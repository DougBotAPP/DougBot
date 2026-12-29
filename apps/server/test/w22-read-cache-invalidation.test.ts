import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createMemoryPubSub } from "@dougbot/adapters";
import {
  CACHE_TOPIC,
  caches,
  enableCaches,
  publishChannelEvent,
  publishOrgEvent,
  rememberChannelLatestOrg,
  shareCacheInvalidations,
} from "@dougbot/engine";
import { parseCookies } from "better-auth/cookies";
import { Hono } from "hono";
import { type Auth, authHandler, sessionCacheKey, sessionUser } from "../src/auth";
import { createReadCache } from "../src/http/read-cache";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

const cacheOf = (res: Response) => res.headers.get("x-cache");

function referenceSessionCacheKey(headers: Headers): string | null {
  const authz = headers.get("authorization");
  if (authz) {
    const hash = new Bun.CryptoHasher("sha256").update(authz).digest("hex");
    return `b:${hash}`;
  }
  const cookie = headers.get("cookie");
  if (!cookie) return null;
  const tokens: string[] = [];
  for (const [name, value] of parseCookies(cookie)) {
    if (/(?:^|\.)session_token$/.test(name)) tokens.push(`${name}=${value}`);
  }
  return tokens.length > 0 ? tokens.sort().join("; ") : null;
}

/** Fake Better Auth instance that tracks every `getSession` DB lookup across N active users. */
function makeTrackedAuth(users: { id: string; token: string }[]) {
  const byToken = new Map(users.map((u) => [u.token, u]));
  const revoked = new Set<string>();
  let dbLookups = 0;
  const auth = {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        dbLookups++;
        const cookie = headers.get("cookie") ?? "";
        const match = /better-auth\.session_token=([^;]+)/.exec(cookie);
        const token = match?.[1];
        if (!token || revoked.has(token)) return null;
        const user = byToken.get(token);
        if (!user) return null;
        return {
          user: { id: user.id, name: user.id, email: `${user.id}@example.com` },
          session: { id: `sess-${user.id}`, token, expiresAt: new Date(Date.now() + 3600_000) },
        };
      },
    },
    handler: async (request: Request) => {
      const url = new URL(request.url);
      if (url.pathname === "/api/auth/sign-out") {
        const cookie = request.headers.get("cookie") ?? "";
        const match = /better-auth\.session_token=([^;]+)/.exec(cookie);
        if (match?.[1]) revoked.add(match[1]);
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (url.pathname === "/api/auth/reset-password") {
        const body = (await request.json().catch(() => ({}))) as { valid?: boolean };
        return new Response(JSON.stringify({ ok: Boolean(body.valid) }), { status: body.valid ? 200 : 400 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  } as unknown as Auth;
  return {
    auth,
    lookups: () => dbLookups,
    resetLookups: () => {
      dbLookups = 0;
    },
    revokeToken: (token: string) => revoked.add(token),
  };
}

describe("W22-PR1: read-cache & session-cache invalidation scoping", () => {
  beforeEach(() => {
    enableCaches(true);
  });
  afterEach(() => {
    enableCaches(false);
  });

  test("50-user benchmark: telemetry, unauthenticated sign-in-options, push/ticket & read-only org POSTs preserve 100% cache hit rate", async () => {
    const users = Array.from({ length: 50 }, (_, i) => ({ id: `user-${i}`, token: `tok-${i}` }));
    const tracked = makeTrackedAuth(users);
    const pubsub = createMemoryPubSub();
    const rc = createReadCache({ auth: tracked.auth, pubsub, enabled: () => true });
    let routeExecutions = 0;

    const app = new Hono();
    app.use("/api/*", rc.middleware);
    app.get("/api/app/me", (c) => {
      routeExecutions++;
      return c.json({ user: { id: (c.var as { user?: { id: string } }).user?.id }, organizations: [{ id: "org-1" }] });
    });
    app.get("/api/app/me/unread", (c) => {
      routeExecutions++;
      return c.json({ organizations: [{ orgId: "org-1", unread: 1, waiting: 0 }] });
    });
    app.get("/api/app/organizations/:orgId/boot", (c) => {
      routeExecutions++;
      return c.json({ parts: { channels: { status: 200, body: { channels: [{ id: "ch-1" }] } } } });
    });
    app.get("/api/app/organizations/:orgId/channels", (c) => {
      routeExecutions++;
      return c.json({ channels: [{ id: "ch-1" }] });
    });
    app.get("/api/app/organizations/:orgId/channels/:ch/messages", (c) => {
      routeExecutions++;
      return c.json({ messages: [{ id: "m-1" }] });
    });
    app.get("/api/app/organizations/:orgId/people", (c) => {
      routeExecutions++;
      return c.json({ people: [{ id: "user-0", presence: "online" }] });
    });
    app.get("/api/app/organizations/:orgId/agents", (c) => {
      routeExecutions++;
      return c.json({ agents: [{ id: "ag-1" }] });
    });
    app.get("/api/app/organizations/:orgId/notifications/count", (c) => {
      routeExecutions++;
      return c.json({ unread: 1, waiting: 0 });
    });
    app.get("/api/app/organizations/:orgId/unread-threads", (c) => {
      routeExecutions++;
      return c.json({ count: 1, waiting: 0 });
    });

    // Helper middleware setting c.var.user for authenticated POSTs.
    const authed = async (c: { req: { raw: Request }; set: (k: never, v: never) => void }) => {
      const u = await sessionUser(tracked.auth, c.req.raw.headers);
      if (u) c.set("user" as never, u as never);
    };

    // Unauthenticated & authenticated non-mutating endpoints
    app.post("/api/app/sign-in-options", (c) => c.json({ account: true }));
    app.post("/api/app/companies", (c) => c.json({ ok: true }, 202));
    app.post("/api/app/invitations/:tok/code", (c) => c.json({ resendIn: 60 }, 202));
    app.post("/api/app/invitations/:tok/code/check", (c) => c.json({ verified: true }));
    app.post("/api/app/invitations/:tok/requests", (c) => c.json({ status: "pending" }, 201));
    app.post("/api/app/invitations/:tok/requests/claim", (c) => c.json({ status: "pending" }));
    app.post("/api/app/marketplace-share/:id/report", (c) => c.body(null, 204));
    for (const p of [
      "/api/app/client-vitals",
      "/api/app/realtime/ticket",
      "/api/app/push/live-activities/presence",
      "/api/app/push/live-activities/end",
      "/api/app/push/stale",
      "/api/app/push/devices",
      "/api/app/push/devices/forget",
      "/api/app/phone-sign-in",
      "/api/app/feedback",
      "/api/app/jev/check",
      "/api/app/organizations/:orgId/channels/:ch/links/check",
      "/api/app/organizations/:orgId/promise-check",
      "/api/app/organizations/:orgId/live-rooms/:room/signal",
      "/api/app/organizations/:orgId/live-rooms/:room/lines",
      "/api/app/organizations/:orgId/live-rooms/:room/floor",
      "/api/app/organizations/:orgId/live-rooms/:room/screen",
      "/api/app/organizations/:orgId/live-rooms/:room/next",
      "/api/app/organizations/:orgId/live-voice/sessions/:sid/screen",
      "/api/app/organizations/:orgId/local-apps/:aid/errors",
      "/api/app/organizations/:orgId/roles/:rid/members/preview",
      "/api/app/organizations/:orgId/routines/parse-schedule",
      "/api/app/organizations/:orgId/routines/parse-rule",
      "/api/app/organizations/:orgId/governance/dlp/test",
      "/api/app/organizations/:orgId/storage/test",
      "/api/app/organizations/:orgId/whatsapp/accounts/:acc/chats/:chat/typing",
      "/api/app/organizations/:orgId/channels/:ch/threads/read",
      "/api/app/organizations/:orgId/threads/:tid/read",
      "/api/app/organizations/:orgId/notifications/:nid/read",
      "/api/app/organizations/:orgId/notifications/read-all",
      "/api/app/me/password",
      "/api/app/organizations",
    ]) {
      app.post(p, async (c) => {
        await authed(c);
        return c.body(null, 204);
      });
    }
    app.patch("/api/app/me", async (c) => {
      await authed(c);
      return c.body(null, 204);
    });
    app.delete("/api/app/push/devices/:tok", async (c) => {
      await authed(c);
      return c.body(null, 204);
    });
    app.delete("/api/app/account", async (c) => {
      await authed(c);
      return c.body(null, 204);
    });
    app.post("/api/app/email-undo", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { valid?: boolean };
      return c.json({ ok: Boolean(body.valid) }, body.valid ? 200 : 404);
    });
    app.post("/api/v1/messages", async (c) => {
      const orgId = c.req.header("x-test-org");
      if (!orgId) return c.json({ error: "unauthorized" }, 401);
      c.set("app" as never, { orgId } as never);
      return c.json({ ok: true }, 201);
    });
    const handleAuth = authHandler(tracked.auth, {} as never);
    app.on(["GET", "POST"], "/api/auth/*", (c) => handleAuth(c.req.raw));

    const cookieOf = (i: number) => ({ cookie: `better-auth.session_token=${users[i]?.token ?? ""}` });

    // Warm all 50 users on /me and /boot (100 cached reads + 50 cached sessions).
    for (let i = 0; i < users.length; i++) {
      await app.request("/api/app/me", { headers: cookieOf(i) });
      await app.request("/api/app/organizations/org-1/boot", { headers: cookieOf(i) });
    }
    await app.request("/api/app/organizations/org-1/channels/ch-1/messages", { headers: cookieOf(0) });
    await app.request("/api/app/organizations/org-1/people", { headers: cookieOf(0) });
    await app.request("/api/app/organizations/org-1/agents", { headers: cookieOf(0) });
    await app.request("/api/app/organizations/org-1/notifications/count", { headers: cookieOf(0) });
    await app.request("/api/app/organizations/org-1/unread-threads", { headers: cookieOf(0) });
    await app.request("/api/app/me/unread", { headers: cookieOf(0) });

    const measureAll50 = async () => {
      tracked.resetLookups();
      routeExecutions = 0;
      let hits = 0;
      for (let i = 0; i < users.length; i++) {
        if (cacheOf(await app.request("/api/app/me", { headers: cookieOf(i) })) === "HIT") hits++;
        if (cacheOf(await app.request("/api/app/organizations/org-1/boot", { headers: cookieOf(i) })) === "HIT") hits++;
      }
      return { hits, authDbLookups: tracked.lookups(), routeExecutions };
    };

    // Baseline warm check
    expect(await measureAll50()).toEqual({ hits: 100, authDbLookups: 0, routeExecutions: 0 });

    // 1. Unauthenticated POST /api/app/sign-in-options (BEFORE: 0/100 hits, 50/50 session DB wipes!)
    expect((await app.request("/api/app/sign-in-options", { method: "POST" })).status).toBe(200);
    expect(await measureAll50()).toEqual({ hits: 100, authDbLookups: 0, routeExecutions: 0 });

    // 2. Authenticated POST /api/app/client-vitals (BEFORE: 98/100 hits, 50/50 session DB wipes!)
    expect((await app.request("/api/app/client-vitals", { method: "POST", headers: cookieOf(0) })).status).toBe(204);
    expect(await measureAll50()).toEqual({ hits: 100, authDbLookups: 0, routeExecutions: 0 });

    // 3. All other non-mutating non-org POST/DELETE paths
    for (const [method, path, headers] of [
      ["POST", "/api/app/realtime/ticket", cookieOf(0)],
      ["POST", "/api/app/push/live-activities/presence", cookieOf(0)],
      ["POST", "/api/app/push/live-activities/end", cookieOf(0)],
      ["POST", "/api/app/push/stale", cookieOf(0)],
      ["POST", "/api/app/push/devices", cookieOf(0)],
      ["POST", "/api/app/push/devices/forget", cookieOf(0)],
      ["DELETE", "/api/app/push/devices/abc", cookieOf(0)],
      ["POST", "/api/app/phone-sign-in", cookieOf(0)],
      ["POST", "/api/app/feedback", cookieOf(0)],
      ["POST", "/api/app/jev/check", cookieOf(0)],
      ["POST", "/api/app/companies", {}],
      ["POST", "/api/app/invitations/tok1/code", {}],
      ["POST", "/api/app/invitations/tok1/code/check", {}],
      ["POST", "/api/app/invitations/tok1/requests", {}],
      ["POST", "/api/app/invitations/tok1/requests/claim", {}],
      ["POST", "/api/app/marketplace-share/sh1/report", {}],
    ] as const) {
      await app.request(path, { method, headers });
    }
    expect(await measureAll50()).toEqual({ hits: 100, authDbLookups: 0, routeExecutions: 0 });

    // 4. All read-only / ephemeral org POSTs (BEFORE: 0/100 hits = 100% org + /me wipe!)
    for (const path of [
      "/api/app/organizations/org-1/channels/ch-1/links/check",
      "/api/app/organizations/org-1/promise-check",
      "/api/app/organizations/org-1/live-rooms/r1/signal",
      "/api/app/organizations/org-1/live-rooms/r1/lines",
      "/api/app/organizations/org-1/live-rooms/r1/floor",
      "/api/app/organizations/org-1/live-rooms/r1/screen",
      "/api/app/organizations/org-1/live-rooms/r1/next",
      "/api/app/organizations/org-1/live-voice/sessions/s1/screen",
      "/api/app/organizations/org-1/local-apps/la_1234567890123456/errors",
      "/api/app/organizations/org-1/roles/role-1/members/preview",
      "/api/app/organizations/org-1/routines/parse-schedule",
      "/api/app/organizations/org-1/routines/parse-rule",
      "/api/app/organizations/org-1/governance/dlp/test",
      "/api/app/organizations/org-1/storage/test",
      "/api/app/organizations/org-1/whatsapp/accounts/a1/chats/c1/typing",
    ]) {
      await app.request(path, { method: "POST", headers: cookieOf(0) });
    }
    expect(await measureAll50()).toEqual({ hits: 100, authDbLookups: 0, routeExecutions: 0 });
    expect(
      cacheOf(await app.request("/api/app/organizations/org-1/channels/ch-1/messages", { headers: cookieOf(0) })),
    ).toBe("HIT");
    expect(cacheOf(await app.request("/api/app/organizations/org-1/people", { headers: cookieOf(0) }))).toBe("HIT");
    expect(cacheOf(await app.request("/api/app/organizations/org-1/agents", { headers: cookieOf(0) }))).toBe("HIT");

    // 5. User-scoped read-receipt POSTs only invalidate caller's list/unread reads (not /messages, /agents, or other 49 users)
    await app.request("/api/app/organizations/org-1/notifications/n-1/read", { method: "POST", headers: cookieOf(0) });
    expect(
      cacheOf(await app.request("/api/app/organizations/org-1/notifications/count", { headers: cookieOf(0) })),
    ).toBe("MISS");
    expect(cacheOf(await app.request("/api/app/me/unread", { headers: cookieOf(0) }))).toBe("MISS");
    expect(
      cacheOf(await app.request("/api/app/organizations/org-1/channels/ch-1/messages", { headers: cookieOf(0) })),
    ).toBe("HIT");
    expect(cacheOf(await app.request("/api/app/organizations/org-1/agents", { headers: cookieOf(0) }))).toBe("HIT");
    expect(cacheOf(await app.request("/api/app/organizations/org-1/boot", { headers: cookieOf(1) }))).toBe("HIT");
    // Re-warm user-0
    await app.request("/api/app/me", { headers: cookieOf(0) });
    await app.request("/api/app/organizations/org-1/boot", { headers: cookieOf(0) });

    // 6. Genuine user-scoped mutation (PATCH /api/app/me): invalidates ONLY user-0's readCache, 0 auth session wipes!
    tracked.resetLookups();
    await app.request("/api/app/me", { method: "PATCH", headers: cookieOf(0) });
    expect(cacheOf(await app.request("/api/app/me", { headers: cookieOf(0) }))).toBe("MISS");
    expect(cacheOf(await app.request("/api/app/me", { headers: cookieOf(1) }))).toBe("HIT");
    expect(tracked.lookups()).toBe(0);
    await app.request("/api/app/organizations/org-1/boot", { headers: cookieOf(0) });

    // 7. Genuine user-session mutation (POST /api/app/me/password): invalidates ONLY user-0's session & readCache, NOT users 1..49!
    tracked.resetLookups();
    await app.request("/api/app/me/password", { method: "POST", headers: cookieOf(0) });
    expect(cacheOf(await app.request("/api/app/me", { headers: cookieOf(0) }))).toBe("MISS");
    expect(tracked.lookups()).toBe(1); // Only user-0 re-verified!
    for (let i = 1; i < users.length; i++) {
      expect(cacheOf(await app.request("/api/app/me", { headers: cookieOf(i) }))).toBe("HIT");
    }
    expect(tracked.lookups()).toBe(1); // Still only 1 DB lookup out of 50 users!

    // 8. Single-user POST /api/auth/sign-out: invalidates ONLY user-2's session (not users 0,1,3..49!)
    tracked.resetLookups();
    await app.request("/api/auth/sign-out", { method: "POST", headers: cookieOf(2) });
    expect(tracked.lookups()).toBe(0); // beforeUser hit warm sessionCache!
    // Replaying user-2's revoked cookie hits DB -> null -> 401/uncached
    expect(await sessionUser(tracked.auth, new Headers(cookieOf(2)))).toBeNull();
    expect(tracked.lookups()).toBe(1);
    // Users 0,1,3..49 remain 100% cached in sessionCache & readCache!
    for (let i = 0; i < users.length; i++) {
      if (i === 2) continue;
      expect(cacheOf(await app.request("/api/app/me", { headers: cookieOf(i) }))).toBe("HIT");
    }
    expect(tracked.lookups()).toBe(1);

    // 9. Bogus unauthenticated 4xx probes on /api/app/email-undo, /api/auth/reset-password, /api/v1/messages wipe NOTHING
    tracked.resetLookups();
    await app.request("/api/app/email-undo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ valid: false }),
    });
    await app.request("/api/auth/reset-password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ valid: false }),
    });
    await app.request("/api/v1/messages", { method: "POST" });
    for (let i = 0; i < users.length; i++) {
      if (i === 2) continue;
      expect(cacheOf(await app.request("/api/app/me", { headers: cookieOf(i) }))).toBe("HIT");
    }
    expect(tracked.lookups()).toBe(0);

    // 10. Valid /api/v1/messages for org-2 scopes invalidation to org-2 and preserves org-1!
    await app.request("/api/v1/messages", { method: "POST", headers: { "x-test-org": "org-2" } });
    expect(cacheOf(await app.request("/api/app/organizations/org-1/boot", { headers: cookieOf(1) }))).toBe("HIT");

    // 11. Valid 200 POST /api/app/email-undo DOES invalidate sessions & private cache (security preserved!)
    await app.request("/api/app/email-undo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ valid: true }),
    });
    tracked.resetLookups();
    expect(cacheOf(await app.request("/api/app/me", { headers: cookieOf(1) }))).toBe("MISS");
    expect(tracked.lookups()).toBe(1);

    rc.close();
  });

  test("ReadCache.onEvent: unwraps org.broadcast for member.status & agent.status, skips ephemeral streaming, and prevents cross-tenant wipes", async () => {
    const users = [
      { id: "user-a", token: "tok-a" },
      { id: "user-b", token: "tok-b" },
    ];
    const tracked = makeTrackedAuth(users);
    const pubsub = createMemoryPubSub();
    const rc = createReadCache({ auth: tracked.auth, pubsub, enabled: () => true });

    const app = new Hono();
    app.use("/api/*", rc.middleware);
    app.get("/api/app/me", (c) =>
      c.json({
        user: { id: (c.var as { user?: { id: string } }).user?.id },
        organizations: [{ id: "org-a" }, { id: "org-b" }],
      }),
    );
    app.get("/api/app/organizations/:orgId/boot", (c) => c.json({ orgId: c.req.param("orgId") }));
    app.get("/api/app/organizations/:orgId/people", (c) => c.json({ people: [] }));
    app.get("/api/app/organizations/:orgId/agents", (c) => c.json({ agents: [] }));
    app.get("/api/app/organizations/:orgId/agent-status", (c) => c.json({ agents: [] }));
    app.get("/api/app/organizations/:orgId/channels/:ch/messages", (c) => c.json({ messages: [] }));

    const hA = { cookie: "better-auth.session_token=tok-a" };
    const hB = { cookie: "better-auth.session_token=tok-b" };

    const warmAll = async () => {
      for (const p of [
        "/api/app/me",
        "/api/app/organizations/org-a/boot",
        "/api/app/organizations/org-a/people",
        "/api/app/organizations/org-a/agents",
        "/api/app/organizations/org-a/agent-status",
        "/api/app/organizations/org-a/channels/ch-a1/messages",
      ]) {
        await app.request(p, { headers: hA });
        expect(cacheOf(await app.request(p, { headers: hA }))).toBe("HIT");
      }
      for (const p of ["/api/app/organizations/org-b/boot", "/api/app/organizations/org-b/channels/ch-b1/messages"]) {
        await app.request(p, { headers: hB });
        expect(cacheOf(await app.request(p, { headers: hB }))).toBe("HIT");
      }
    };

    await warmAll();

    // 1. Wrapped `member.status` (every WS connect/disconnect): ONLY invalidates Org A `/people`!
    // BEFORE: wiped 4/4 (/me, /boot, /people, /messages)!
    await publishOrgEvent(pubsub, {
      type: "org.broadcast",
      orgId: "org-a",
      event: { type: "member.status", orgId: "org-a", userId: "user-a" },
    });
    expect(cacheOf(await app.request("/api/app/organizations/org-a/people", { headers: hA }))).toBe("MISS");
    expect(cacheOf(await app.request("/api/app/me", { headers: hA }))).toBe("HIT");
    expect(cacheOf(await app.request("/api/app/organizations/org-a/boot", { headers: hA }))).toBe("HIT");
    expect(cacheOf(await app.request("/api/app/organizations/org-a/agents", { headers: hA }))).toBe("HIT");
    expect(cacheOf(await app.request("/api/app/organizations/org-a/channels/ch-a1/messages", { headers: hA }))).toBe(
      "HIT",
    );
    expect(cacheOf(await app.request("/api/app/organizations/org-b/boot", { headers: hB }))).toBe("HIT");

    // 100 reconnect wave emitting member.status: 300/300 HITs on /me, /boot, /messages!
    let reconnectHits = 0;
    for (let i = 0; i < 100; i++) {
      await publishOrgEvent(pubsub, {
        type: "org.broadcast",
        orgId: "org-a",
        event: { type: "member.status", orgId: "org-a", userId: "user-a" },
      });
      if (cacheOf(await app.request("/api/app/me", { headers: hA })) === "HIT") reconnectHits++;
      if (cacheOf(await app.request("/api/app/organizations/org-a/boot", { headers: hA })) === "HIT") reconnectHits++;
      if (
        cacheOf(await app.request("/api/app/organizations/org-a/channels/ch-a1/messages", { headers: hA })) === "HIT"
      ) {
        reconnectHits++;
      }
    }
    expect(reconnectHits).toBe(300);

    // 2. Wrapped `agent.status`: unwraps & hits orgListEpochs fast path (invalidates /boot & /agent-status, keeps /me, /people, /agents, /messages!)
    await warmAll();
    await publishOrgEvent(pubsub, {
      type: "org.broadcast",
      orgId: "org-a",
      event: { type: "agent.status", orgId: "org-a", agentId: "ag-1" },
    });
    expect(cacheOf(await app.request("/api/app/organizations/org-a/boot", { headers: hA }))).toBe("MISS");
    expect(cacheOf(await app.request("/api/app/organizations/org-a/agent-status", { headers: hA }))).toBe("MISS");
    expect(cacheOf(await app.request("/api/app/me", { headers: hA }))).toBe("HIT");
    expect(cacheOf(await app.request("/api/app/organizations/org-a/people", { headers: hA }))).toBe("HIT");
    expect(cacheOf(await app.request("/api/app/organizations/org-a/agents", { headers: hA }))).toBe("HIT");
    expect(cacheOf(await app.request("/api/app/organizations/org-a/channels/ch-a1/messages", { headers: hA }))).toBe(
      "HIT",
    );

    // 3. Wrapped `member.removed` STILL invalidates org, user, and auth session cache!
    await warmAll();
    tracked.resetLookups();
    await publishOrgEvent(pubsub, {
      type: "org.broadcast",
      orgId: "org-a",
      event: { type: "member.removed", orgId: "org-a", userId: "user-a" },
    });
    expect(cacheOf(await app.request("/api/app/organizations/org-a/people", { headers: hA }))).toBe("MISS");
    expect(tracked.lookups()).toBe(1); // user-a session invalidated!

    // 4. High-frequency ephemeral streaming on KNOWN channel ch-a1: 0 misses on /boot & /messages (110/110 HITs!)
    await warmAll();
    let streamHits = 0;
    for (let i = 0; i < 55; i++) {
      await publishChannelEvent(pubsub, {
        type: "agent.reasoning",
        channelId: "ch-a1",
        threadId: null,
        agentId: "ag-1",
        runId: "r-1",
        text: "thinking...",
      });
      await publishChannelEvent(pubsub, {
        type: "agent.tool",
        channelId: "ch-a1",
        threadId: null,
        agentId: "ag-1",
        runId: "r-1",
        tool: "search",
      });
      await publishChannelEvent(pubsub, {
        type: "agent.tool.output",
        channelId: "ch-a1",
        threadId: null,
        agentId: "ag-1",
        runId: "r-1",
        stream: "stdout",
        text: "chunk",
      });
      if (cacheOf(await app.request("/api/app/organizations/org-a/boot", { headers: hA })) === "HIT") streamHits++;
      if (
        cacheOf(await app.request("/api/app/organizations/org-a/channels/ch-a1/messages", { headers: hA })) === "HIT"
      ) {
        streamHits++;
      }
    }
    expect(streamHits).toBe(110);

    // 5. Cross-tenant isolation: streaming on UNKNOWN Org A channel `ch-a2` (absent from channelOrgs) NEVER wipes Org B!
    for (const ev of [
      { type: "agent.reasoning", channelId: "ch-a2", threadId: null, agentId: "ag-1", runId: "r-2", text: "step" },
      { type: "agent.tool", channelId: "ch-a2", threadId: null, agentId: "ag-1", runId: "r-2", tool: "read" },
      {
        type: "agent.tool.output",
        channelId: "ch-a2",
        threadId: null,
        agentId: "ag-1",
        runId: "r-2",
        stream: "stdout",
        text: "ok",
      },
      { type: "agent.thinking", channelId: "ch-a2", threadId: null, agentId: "ag-1", runId: "r-2" },
      { type: "agent.step", channelId: "ch-a2", threadId: null, agentId: "ag-1", runId: "r-2", tool: "grep" },
      { type: "agent.plan", channelId: "ch-a2", threadId: null, agentId: "ag-1", runId: "r-2", plan: [] },
      {
        type: "agent.consulting",
        channelId: "ch-a2",
        threadId: null,
        agentId: "ag-1",
        runId: "r-2",
        consultedAgentId: "ag-2",
      },
      {
        type: "agent.consulted",
        channelId: "ch-a2",
        threadId: null,
        agentId: "ag-1",
        runId: "r-2",
        consultedAgentId: "ag-2",
        status: "answered",
      },
      { type: "agent.retrying", channelId: "ch-a2", threadId: null, agentId: "ag-1", runId: "r-2", retry: null },
      { type: "agent.browser.waiting", channelId: "ch-a2", threadId: null, agentId: "ag-1", runId: "r-2", wait: null },
      { type: "agent.idle", channelId: "ch-a2", threadId: null, agentId: "ag-1", runId: "r-2" },
      { type: "message.routing", channelId: "ch-a2", messageId: "m-2", step: "plan" },
      { type: "live.presence", channelId: "ch-a2", artifactId: "art-1" },
    ] as const) {
      await publishChannelEvent(pubsub, ev as never);
    }
    // Live-room user events also do not evict cached HTTP reads
    await pubsub.publish("user:org-a:user-a", { type: "live.signal", roomId: "r1", from: "user-b", data: {} });
    await pubsub.publish("user:org-a:user-a", { type: "live.lines", roomId: "r1", lines: [] });
    await pubsub.publish("user:org-a:user-a", { type: "live.floor", roomId: "r1", holder: null });
    await pubsub.publish("user:org-a:user-a", { type: "live.screen", roomId: "r1", agentId: "ag-1", on: true });

    expect(cacheOf(await app.request("/api/app/me", { headers: hA }))).toBe("HIT");
    expect(cacheOf(await app.request("/api/app/organizations/org-a/boot", { headers: hA }))).toBe("HIT");
    expect(cacheOf(await app.request("/api/app/organizations/org-b/boot", { headers: hB }))).toBe("HIT");
    expect(cacheOf(await app.request("/api/app/organizations/org-b/channels/ch-b1/messages", { headers: hB }))).toBe(
      "HIT",
    );

    // 6. Real persisted mutation (`message.created`) on `ch-a1` STILL invalidates Org A while keeping Org B warm!
    await publishChannelEvent(pubsub, { type: "message.created", channelId: "ch-a1", messageId: "m-99" });
    expect(cacheOf(await app.request("/api/app/organizations/org-a/channels/ch-a1/messages", { headers: hA }))).toBe(
      "MISS",
    );
    expect(cacheOf(await app.request("/api/app/organizations/org-a/boot", { headers: hA }))).toBe("MISS");
    expect(cacheOf(await app.request("/api/app/organizations/org-b/boot", { headers: hB }))).toBe("HIT");
    expect(cacheOf(await app.request("/api/app/organizations/org-b/channels/ch-b1/messages", { headers: hB }))).toBe(
      "HIT",
    );

    rc.close();
  });

  test("EPHEMERAL_CHANNEL_EVENTS: 0 spurious CACHE_TOPIC PG NOTIFYs for agent.tool / agent.consulting / agent.retrying", async () => {
    const pubsub = createMemoryPubSub();
    const stopSharing = shareCacheInvalidations(pubsub);
    let cacheNotifyCount = 0;
    const off = pubsub.subscribe(CACHE_TOPIC, () => {
      cacheNotifyCount++;
    });

    try {
      rememberChannelLatestOrg("org-1", "ch-1");
      caches.channelLatest.set("org-1:ch-1", { messages: [] });

      // BEFORE: 50 agent.tool + 50 agent.consulting produced 100 spurious CACHE_TOPIC broadcasts!
      for (let i = 0; i < 50; i++) {
        await publishChannelEvent(pubsub, {
          type: "agent.tool",
          channelId: "ch-1",
          threadId: null,
          agentId: "ag-1",
          runId: "r-1",
          tool: "search",
        });
        await publishChannelEvent(pubsub, {
          type: "agent.consulting",
          channelId: "ch-1",
          threadId: null,
          agentId: "ag-1",
          runId: "r-1",
          consultedAgentId: "ag-2",
        });
        await publishChannelEvent(pubsub, {
          type: "agent.retrying",
          channelId: "ch-1",
          threadId: null,
          agentId: "ag-1",
          runId: "r-1",
          retry: { attempt: 1, delayMs: 1000, at: new Date().toISOString() },
        });
        await publishChannelEvent(pubsub, {
          type: "agent.browser.waiting",
          channelId: "ch-1",
          threadId: null,
          agentId: "ag-1",
          runId: "r-1",
          wait: null,
        });
      }
      expect(cacheNotifyCount).toBe(0);
      expect(caches.channelLatest.get("org-1:ch-1")).toBeDefined();

      // Genuine message mutation STILL emits CACHE_TOPIC and invalidates channelLatest!
      await publishChannelEvent(pubsub, {
        type: "message.reactions",
        channelId: "ch-1",
        messageId: "m-1",
        reactions: [],
      });
      expect(cacheNotifyCount).toBeGreaterThanOrEqual(1);
      expect(caches.channelLatest.get("org-1:ch-1")).toBeUndefined();
    } finally {
      off();
      stopSharing();
    }
  });

  test("sessionCacheKey fast path matches parseCookies reference identically and beats it in throughput", () => {
    const cases: Record<string, string>[] = [
      {},
      { cookie: "" },
      { cookie: "a=1" },
      { cookie: "theme=dark; locale=pt-BR; _ga=GA1.2.123456" },
      { cookie: "better-auth.session_token=abc.def.123" },
      { cookie: "theme=dark; better-auth.session_token=abc.def.123; better-auth.session_token_multi-xyz=999" },
      { cookie: "  __Secure-better-auth.session_token = tok_123%2B456%3D ; other=val " },
      { cookie: '\t__Host-better-auth.session_token="quoted_tok==123"\t; foo=bar' },
      { cookie: "session_token=bare_token" },
      { cookie: "session_token=" },
      { cookie: "my_session_token=ignored; foo.session_token=kept" },
      { cookie: "better-auth.session_token=first; better-auth.session_token=second" },
      { cookie: "better-auth.session_token=b_tok; __Secure-better-auth.session_token=a_tok" },
      { cookie: "better-auth.session_token=bad%ZZval" },
      { cookie: "bad name.session_token=abc; better-auth.session_token=good" },
      { cookie: "better-auth.session_token=bad\x01val" },
      { cookie: "novalue; better-auth.session_token=after_novalue; trailing" },
      { authorization: "Bearer agi_secret_token_123" },
      { authorization: "Bearer agi_1", cookie: "better-auth.session_token=ignored_when_authz" },
    ];

    for (const init of cases) {
      const headers = new Headers(init);
      expect(sessionCacheKey(headers)).toBe(referenceSessionCacheKey(headers));
    }

    // Benchmark realistic authenticated browser Cookie header (50,000 iterations)
    const realistic = new Headers({
      cookie:
        "theme=dark; locale=pt-BR; sidebar=open; better-auth.session_token=eyJhbGciOiJIUzI1NiJ9.payload.sig1234567890; better-auth.session_token_multi-abc=other_token_xyz; cf_clearance=1234567890abcdef",
    });
    const N = 50_000;
    // Warm up JIT
    for (let i = 0; i < 2_000; i++) {
      referenceSessionCacheKey(realistic);
      sessionCacheKey(realistic);
    }
    const t0 = performance.now();
    for (let i = 0; i < N; i++) referenceSessionCacheKey(realistic);
    const beforeMs = performance.now() - t0;

    const t1 = performance.now();
    for (let i = 0; i < N; i++) sessionCacheKey(realistic);
    const afterMs = performance.now() - t1;

    // Fast path avoids Map + split + regex-per-cookie + array + sort on every request.
    expect(afterMs).toBeLessThan(beforeMs);
    console.info(
      `[W22-PR1 bench] sessionCacheKey (${N} calls): BEFORE=${beforeMs.toFixed(2)}ms -> AFTER=${afterMs.toFixed(2)}ms (${(beforeMs / afterMs).toFixed(2)}x faster)`,
    );
  });
});

describe("W22-PR1: end-to-end server integration", () => {
  let t: TestServer;
  beforeEach(async () => {
    enableCaches(true);
    t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  });
  afterEach(async () => {
    enableCaches(false);
    await t.close();
  });

  test("unauth sign-in-options, client-vitals, links/check & promise-check preserve warm readCache; PATCH /me, sign-up & sign-out stay properly scoped", async () => {
    // Warm public auth-config before first user: firstRun is true, then sign-up must invalidate publicEpoch!
    const preAuthConfig = await t.app.request("/api/app/auth-config");
    expect(cacheOf(preAuthConfig)).toBe("MISS");
    expect(((await preAuthConfig.json()) as { firstRun: boolean }).firstRun).toBe(true);
    expect(cacheOf(await t.app.request("/api/app/auth-config"))).toBe("HIT");

    const alice = browser(t);
    await signUp(alice, "alice@example.com");
    const postAuthConfig = await t.app.request("/api/app/auth-config");
    expect(cacheOf(postAuthConfig)).toBe("MISS");
    expect(((await postAuthConfig.json()) as { firstRun: boolean }).firstRun).toBe(false);
    const { orgId, channelId } = await seedOrg(alice);

    const bob = browser(t);
    await signUp(bob, "bob@example.com");
    const bobOrg = await seedOrg(bob);

    const alicePaths = [
      "/api/app/me",
      `/api/app/organizations/${orgId}/boot`,
      `/api/app/organizations/${orgId}/channels`,
      `/api/app/organizations/${orgId}/people`,
      `/api/app/organizations/${orgId}/channels/${channelId}/messages`,
    ];
    for (const p of alicePaths) {
      await alice(p);
      expect(cacheOf(await alice(p))).toBe("HIT");
    }
    await bob("/api/app/me");
    expect(cacheOf(await bob("/api/app/me"))).toBe("HIT");
    await bob(`/api/app/organizations/${bobOrg.orgId}/boot`);
    expect(cacheOf(await bob(`/api/app/organizations/${bobOrg.orgId}/boot`))).toBe("HIT");

    // 1. Unauthenticated POST /api/app/sign-in-options -> 0 wipes!
    const probe = await t.app.request("/api/app/sign-in-options", {
      method: "POST",
      headers: { "content-type": "application/json", origin: new URL(t.config.PUBLIC_URL).origin },
      body: JSON.stringify({ email: "alice@example.com" }),
    });
    expect(probe.status).toBe(200);
    for (const p of alicePaths) expect(cacheOf(await alice(p))).toBe("HIT");
    expect(cacheOf(await bob("/api/app/me"))).toBe("HIT");
    expect(cacheOf(await bob(`/api/app/organizations/${bobOrg.orgId}/boot`))).toBe("HIT");

    // 2. Authenticated POST /api/app/client-vitals -> 0 wipes!
    const vitals = await alice("/api/app/client-vitals", {
      json: {
        platform: "web",
        getsPerReturn: 2,
      },
    });
    expect(vitals.status).toBe(204);
    for (const p of alicePaths) expect(cacheOf(await alice(p))).toBe("HIT");
    expect(cacheOf(await bob("/api/app/me"))).toBe("HIT");

    // 3. Authenticated read-only POST .../links/check, .../promise-check & /push/stale -> 0 wipes!
    expect(
      (
        await alice(`/api/app/organizations/${orgId}/channels/${channelId}/links/check`, {
          json: { urls: [`${t.config.PUBLIC_URL}/not-a-file`] },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await alice(`/api/app/organizations/${orgId}/promise-check`, {
          json: { day: "2027-01-15", timezone: "America/Sao_Paulo" },
        })
      ).status,
    ).toBe(200);
    expect((await alice("/api/app/push/stale", { json: { ids: [] } })).status).toBe(200);
    for (const p of alicePaths) expect(cacheOf(await alice(p))).toBe("HIT");
    expect(cacheOf(await bob("/api/app/me"))).toBe("HIT");

    // 4. Genuine PATCH /api/app/me invalidates ONLY Alice, NOT Bob!
    expect((await alice("/api/app/me", { method: "PATCH", json: { locale: "en" } })).status).toBe(204);
    expect(cacheOf(await alice("/api/app/me"))).toBe("MISS");
    expect(cacheOf(await bob("/api/app/me"))).toBe("HIT");

    // 5. Alice signs out -> Alice's old cookie immediately 401, Bob stays warm HIT!
    const aliceOldCookie = alice.cookie();
    expect((await alice("/api/auth/sign-out", { json: {} })).status).toBe(200);
    expect((await t.app.request("/api/app/me", { headers: { cookie: aliceOldCookie } })).status).toBe(401);
    expect(cacheOf(await bob("/api/app/me"))).toBe("HIT");
    expect(cacheOf(await bob(`/api/app/organizations/${bobOrg.orgId}/boot`))).toBe("HIT");
  });
});
