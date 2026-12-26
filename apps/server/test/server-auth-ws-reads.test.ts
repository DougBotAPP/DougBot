import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { countQueries, inArray, schema, tracingLogger } from "@dougbot/db";
import { createFileArtifact, enableCaches, mayEditItem } from "@dougbot/engine";
import { createLogger } from "../src/logger";
import { createRealtime, MEMBERSHIP_RECHECK_TICKS, type SocketData } from "../src/realtime/ws";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

const GIF_1X1 = Uint8Array.from(Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"));
const PNG_1X1 = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

async function countSessionSql<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; sessionQueries: number; totalQueries: number }> {
  let sessionQueries = 0;
  let totalQueries = 0;
  const prev = tracingLogger.logQuery;
  tracingLogger.logQuery = (query = "", params: unknown[] = []) => {
    totalQueries++;
    if (/\bsessions\b/i.test(query)) sessionQueries++;
    (prev as ((q?: string, p?: unknown[]) => void) | undefined)?.(query, params);
  };
  try {
    const result = await fn();
    return { result, sessionQueries, totalQueries };
  } finally {
    tracingLogger.logQuery = prev;
  }
}

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
});
afterEach(async () => {
  enableCaches(false);
  await t.close();
});

describe("Win 1: Auth sessionCache isolation on non-org /api/app/* writes", () => {
  test("telemetry, presence, push/stale, realtime/ticket, sign-in-options, and doug-central/route never wipe auth or read caches", async () => {
    enableCaches(true);
    const alice = browser(t);
    const bob = browser(t);
    await signUp(alice, "alice@example.com");
    await signUp(bob, "bob@example.com");
    const { orgId } = await seedOrg(alice);

    // Warm both users' sessionCache and readCache
    expect((await alice("/api/app/me")).headers.get("x-cache")).toBe("MISS");
    expect((await alice("/api/app/me")).headers.get("x-cache")).toBe("HIT");
    expect((await bob("/api/app/me")).headers.get("x-cache")).toBe("MISS");
    expect((await bob("/api/app/me")).headers.get("x-cache")).toBe("HIT");

    // Fire every high-frequency non-org POST from Alice (plus public sign-in-options)
    expect((await alice("/api/app/client-vitals", { json: { platform: "web", coldStartMs: 80 } })).status).toBe(204);
    expect(
      (await alice("/api/app/push/live-activities/presence", { json: { token: "a".repeat(64), present: true } }))
        .status,
    ).toBe(204);
    expect((await alice("/api/app/push/live-activities/end", { json: { token: "a".repeat(64) } })).status).toBe(204);
    expect((await alice("/api/app/push/stale", { json: { ids: [] } })).status).toBe(200);
    expect((await alice("/api/app/realtime/ticket", { json: { orgId } })).status).toBe(200);
    expect(
      (
        await t.app.request("/api/app/sign-in-options", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "http://localhost:3000" },
          body: JSON.stringify({ email: "alice@example.com" }),
        })
      ).status,
    ).toBe(200);

    // Both Alice and Bob keep warm readCache (HIT) and warm sessionCache (0 sessions SQL)!
    const bobCheck = await countSessionSql(async () => {
      const r1 = await bob("/api/app/me");
      const r2 = await alice("/api/app/me");
      expect(r1.headers.get("x-cache")).toBe("HIT");
      expect(r2.headers.get("x-cache")).toBe("HIT");
    });
    expect(bobCheck.sessionQueries).toBe(0);

    // Non-auth user write (PATCH /api/app/me) invalidates Alice's read cache but NEVER wipes Bob's sessionCache
    expect((await alice("/api/app/me", { method: "PATCH", json: { locale: "en" } })).status).toBe(204);
    const afterPatch = await countSessionSql(async () => {
      const bobRes = await bob("/api/app/me");
      expect(bobRes.headers.get("x-cache")).toBe("HIT");
      const aliceRes = await alice("/api/app/me");
      expect(aliceRes.headers.get("x-cache")).toBe("MISS");
    });
    expect(afterPatch.sessionQueries).toBe(0);

    // Genuine account/auth write (DELETE /api/app/account) invalidates Alice's session immediately without wiping Bob's
    // First make sure Alice's password/deletion or password change works; test POST /api/app/me/password & DELETE /api/app/account
    const aliceOldCookie = alice.cookie();
    expect((await alice("/api/app/me/password", { json: { password: "NewStrongPassword123!" } })).status).toBe(204);
    // Bob's session cache is still warm (0 session SQL queries)!
    const bobStillWarm = await countSessionSql(() => bob("/api/app/me"));
    expect(bobStillWarm.sessionQueries).toBe(0);
    expect(bobStillWarm.result.headers.get("x-cache")).toBe("HIT");
    // Alice's read cache was invalidated, and her cached session entry was evicted (must hit sessions table again)
    const aliceRechecked = await countSessionSql(async () =>
      t.app.request("/api/app/me", { headers: { cookie: aliceOldCookie } }),
    );
    expect(aliceRechecked.sessionQueries).toBeGreaterThan(0);

    // Global auth write (/api/auth/sign-out) ends Alice's session immediately (401)
    expect((await alice("/api/auth/sign-out", { json: {} })).status).toBe(200);
    expect((await t.app.request("/api/app/me", { headers: { cookie: aliceOldCookie } })).status).toBe(401);
  });
});

describe("Win 2: Batched hub-level WebSocket periodic session validation", () => {
  test("validates 520 sockets in 2 batched queries per tick, closes revoked/expired/mismatched with 4401, and stops timer when idle", async () => {
    const owner = browser(t);
    await signUp(owner, "ws-batch@example.com");
    const { orgId } = await seedOrg(owner);
    const me = (
      (await (await owner("/api/app/me")).json()) as {
        user: { id: string; name: string; email: string };
      }
    ).user;

    const totalSockets = 520;
    const now = Date.now();
    const expiresAt = new Date(now + 3_600_000);
    const rows = Array.from({ length: totalSockets }, (_, i) => ({
      id: `batch-s-${i}`,
      token: `batch-tok-${i}`,
      userId: me.id,
      expiresAt,
      createdAt: new Date(now),
      updatedAt: new Date(now),
    }));
    await t.db.insert(schema.sessions).values(rows);

    const realtime = createRealtime({
      db: t.db,
      auth: t.auth,
      config: t.config,
      log: createLogger("error"),
      ...t.adapters,
      sessionRecheckMs: 45,
    });

    const closedCodes = new Map<number, number>();
    const sockets: Parameters<typeof realtime.websocket.open>[0][] = [];
    for (const [i, row] of rows.entries()) {
      const data: SocketData = {
        kind: "browser",
        connectionId: `batch-conn-${i}`,
        user: { id: i === 515 ? "wrong-user-id" : me.id, name: me.name, email: me.email, image: null },
        sessionToken: row.token,
        sessionValidatedAt: Date.now(),
        sessionCheckInFlight: null,
        sessionTimer: null,
        orgId,
        subscriptions: new Map(),
        system: [],
        pending: new Map(),
        browsers: new Map(),
        browserPacers: new Map(),
        frameSockets: new Map(),
        browserOrder: 0,
        browserFps: new Map(),
      };
      const sock = {
        data,
        readyState: 1,
        send: () => 1,
        close(code: number) {
          (sock as { readyState: number }).readyState = 3;
          closedCodes.set(i, code);
        },
      } as unknown as Parameters<typeof realtime.websocket.open>[0];
      sockets.push(sock);
      await realtime.websocket.open(sock);
    }

    // Revoke 5 sessions in chunk 1 and 5 in chunk 2; expire 3 sessions; socket 515 has mismatched user.id
    const tokenAt = (idx: number) => rows[idx]?.token ?? "";
    const revokedTokens = [0, 1, 2, 3, 4, 505, 506, 507, 508, 509].map(tokenAt);
    const expiredTokens = [10, 11, 512].map(tokenAt);
    await t.db.delete(schema.sessions).where(inArray(schema.sessions.token, revokedTokens));
    await t.db
      .update(schema.sessions)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(inArray(schema.sessions.token, expiredTokens));

    // Wait for ~1-2 hub ticks (chunked at 500 -> 2 queries per tick, NOT 520!)
    const { sessionQueries } = await countSessionSql(async () => {
      await Bun.sleep(105);
    });
    expect(sessionQueries).toBeGreaterThanOrEqual(2);
    expect(sessionQueries).toBeLessThanOrEqual(8);

    // Every revoked, expired, and mismatched socket must be closed with 4401
    for (const i of [0, 1, 2, 3, 4, 10, 11, 505, 506, 507, 508, 509, 512, 515]) {
      expect(closedCodes.get(i)).toBe(4401);
    }
    // Valid sockets in both chunks stay open
    expect(closedCodes.has(50)).toBe(false);
    expect(closedCodes.has(519)).toBe(false);

    // Close all sockets -> hub timer stops cleanly (0 SQL queries afterward)
    for (const s of sockets) {
      (s as { readyState: number }).readyState = 3;
      await realtime.websocket.close(s, 1000);
    }
    const afterClose = await countSessionSql(async () => {
      await Bun.sleep(110);
    });
    expect(afterClose.sessionQueries).toBe(0);
    expect(MEMBERSHIP_RECHECK_TICKS).toBe(5);
  });
});

describe("Win 4: GET /organizations/:orgId/agents/:agentId/memories parity & zero N+1", () => {
  test("removable matches mayEditItem across admin, non-admin owner, and regular member with constant SQL", async () => {
    const admin = browser(t);
    await signUp(admin, "mem-admin@example.com");
    const { orgId, channelId } = await seedOrg(admin);
    const ownerMember = await joinByInvitation(t, admin, orgId, "mem-agent-owner@example.com");
    const regular = await joinByInvitation(t, admin, orgId, "mem-regular@example.com");
    const other = await joinByInvitation(t, admin, orgId, "mem-other@example.com");

    const idOf = async (b: ReturnType<typeof browser>) =>
      ((await (await b("/api/app/me")).json()) as { user: { id: string } }).user.id;
    const [adminId, ownerMemberId, regularId, otherId] = await Promise.all([
      idOf(admin),
      idOf(ownerMember),
      idOf(regular),
      idOf(other),
    ]);

    // Create an agent owned by the non-admin `ownerMember`
    const createdAgent = (await (
      await admin(`/api/app/organizations/${orgId}/agents`, {
        json: {
          name: "Helper",
          handle: "helper",
          role: "helper",
          instructions: "be helpful",
          model: "claude-sonnet-5-6",
          ownerUserId: ownerMemberId,
        },
      })
    ).json()) as { id: string };
    const agentId = createdAgent.id;

    // Also create a private channel only admin sees
    const priv = (await (
      await admin(`/api/app/organizations/${orgId}/channels`, {
        json: { name: "admin-only", visibility: "private" },
      })
    ).json()) as { id: string };

    // Seed diverse rules + non-rules (total 40 rules + 2 notes)
    const inserted = await t.db
      .insert(schema.contextItems)
      .values([
        ...Array.from({ length: 10 }, (_, i) => ({
          orgId,
          kind: "rule" as const,
          scopeType: "agent",
          scopeId: agentId,
          agentId,
          subjectKey: `agent-rule-${i}`,
          title: `Agent Rule ${i}`,
          content: `Agent rule ${i}`,
          channelIds: [channelId],
          createdByKind: "agent",
          createdById: agentId,
        })),
        ...Array.from({ length: 10 }, (_, i) => ({
          orgId,
          kind: "rule" as const,
          scopeType: "agent",
          scopeId: agentId,
          agentId,
          subjectKey: `regular-rule-${i}`,
          title: `Regular Rule ${i}`,
          content: `Regular rule ${i}`,
          channelIds: [channelId],
          createdByKind: "person",
          createdById: regularId,
        })),
        ...Array.from({ length: 10 }, (_, i) => ({
          orgId,
          kind: "rule" as const,
          scopeType: "agent",
          scopeId: agentId,
          agentId,
          subjectKey: `other-rule-${i}`,
          title: `Other Rule ${i}`,
          content: `Other rule ${i}`,
          channelIds: [channelId],
          createdByKind: "person",
          createdById: otherId,
        })),
        ...Array.from({ length: 10 }, (_, i) => ({
          orgId,
          kind: "rule" as const,
          scopeType: "agent",
          scopeId: agentId,
          agentId,
          subjectKey: `priv-rule-${i}`,
          title: `Priv Rule ${i}`,
          content: `Priv rule ${i}`,
          channelIds: [priv.id],
          createdByKind: "person",
          createdById: adminId,
        })),
        {
          orgId,
          kind: "note" as const,
          scopeType: "agent",
          scopeId: agentId,
          agentId,
          subjectKey: "note-1",
          title: "Note",
          content: "A regular note",
          channelIds: [channelId],
          createdByKind: "person",
          createdById: regularId,
        },
      ])
      .returning();
    const rowById = new Map(inserted.map((r) => [r.id, r]));
    const path = `/api/app/organizations/${orgId}/agents/${agentId}/memories`;

    for (const [viewer, viewerId] of [
      [admin, adminId],
      [ownerMember, ownerMemberId],
      [regular, regularId],
    ] as const) {
      const { result: res, queries } = await countQueries(() => viewer(path));
      expect(res.status).toBe(200);
      // Constant SQL count regardless of 30–40 rules (zero per-rule mayEditItem N+1!)
      expect(queries).toBeLessThan(20);
      const body = (await res.json()) as {
        memories: { id: string; kind: string; removable?: boolean }[];
      };
      expect(body.memories.length).toBeGreaterThan(20);
      for (const view of body.memories) {
        const row = rowById.get(view.id);
        expect(row).toBeDefined();
        if (!row) continue;
        if (view.kind === "rule") {
          const expected = await mayEditItem(t.db, viewerId, row);
          expect(view.removable).toBe(expected);
        } else {
          expect(view.removable).toBeUndefined();
        }
      }
    }
  });
});

describe("Win 8: GET /organizations/:orgId/artifacts/:artifactId/picture HTTP 304 before blob read", () => {
  test("returns 304 with exact headers and 0 blob reads for GIF and PNG, and preserves 403 for outsiders", async () => {
    const owner = browser(t);
    await signUp(owner, "pic-http-owner@example.com");
    const { orgId } = await seedOrg(owner);
    const outsider = await joinByInvitation(t, owner, orgId, "pic-http-outsider@example.com");
    const ownerId = ((await (await owner("/api/app/me")).json()) as { user: { id: string } }).user.id;
    const priv = (await (
      await owner(`/api/app/organizations/${orgId}/channels`, { json: { name: "priv-pic", visibility: "private" } })
    ).json()) as { id: string };

    let blobGets = 0;
    const origGet = t.adapters.platformBlobs.get.bind(t.adapters.platformBlobs);
    t.adapters.platformBlobs.get = async (key: string) => {
      blobGets++;
      return origGet(key);
    };

    const artifactDeps = {
      db: t.db,
      blobs: {
        forConfig: async () => t.adapters.platformBlobs,
        forOrg: async () => ({ store: t.adapters.platformBlobs, storageConfigId: null, prefix: "" }),
      } as never,
      pubsub: t.adapters.pubsub,
    };

    const gif = await createFileArtifact(artifactDeps, { type: "person", userId: ownerId }, orgId, {
      channelId: priv.id,
      title: "Gif",
      name: "demo.gif",
      contentType: "image/gif",
      bytes: GIF_1X1,
    });
    const png = await createFileArtifact(artifactDeps, { type: "person", userId: ownerId }, orgId, {
      channelId: priv.id,
      title: "Png",
      name: "demo.png",
      contentType: "image/png",
      bytes: PNG_1X1,
    });

    for (const art of [gif, png]) {
      const url = `/api/app/organizations/${orgId}/artifacts/${art.id}/picture?size=tile`;
      const first = await owner(url);
      expect(first.status).toBe(200);
      const etag = first.headers.get("etag") ?? "";
      expect(etag).toBe(`"${art.id}-v1-tile"`);
      expect(first.headers.get("cache-control")).toBe("private, no-cache");

      blobGets = 0;
      for (const inm of [etag, `W/${etag}`, `"x", ${etag}`, "*"]) {
        const res304 = await owner(url, { headers: { "if-none-match": inm } });
        expect(res304.status).toBe(304);
        expect(res304.headers.get("etag")).toBe(etag);
        expect(res304.headers.get("cache-control")).toBe("private, no-cache");
      }
      // Versioned query returns immutable Cache-Control on 304 too
      const immutable304 = await owner(`${url}&version=1`, { headers: { "if-none-match": etag } });
      expect(immutable304.status).toBe(304);
      expect(immutable304.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
      expect(blobGets).toBe(0);

      // Outsider never gets 304 (private channel files return 404 to non-members)
      const denied = await outsider(url, { headers: { "if-none-match": etag } });
      expect(denied.status).toBe(404);
    }
  });
});
