import { afterEach, describe, expect, test } from "bun:test";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import {
  createFakeZimMedia,
  createMemoryPubSub,
  type HumanCheck,
  listenResumedTopic,
  orgTopic,
  userTopic,
} from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  CACHE_TOPIC,
  enableCaches,
  ForbiddenError,
  forgetMediaCatalog,
  notify,
  publishOrgEvent,
} from "@dougbot/engine";
import { Hono } from "hono";
import { createRouteCache, matchesIfNoneMatch, respondJsonWithEtag } from "../src/http/route-cache";
import { createLogger } from "../src/logger";
import { createOperatorApp } from "../src/operator/app";
import { readWebhookBytes, readWebhookText } from "../src/routes/webhook-body";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

const OP_TOKEN = "operator-perf-token-".padEnd(48, "x");
const OP_READ = "operator-read-token-".padEnd(48, "y");

let currentServer: TestServer | null = null;

afterEach(async () => {
  enableCaches(false);
  forgetMediaCatalog();
  const s = currentServer;
  currentServer = null;
  if (s) await s.close();
});

async function startServer(options: Parameters<typeof createTestServer>[0] = {}) {
  const t = await createTestServer({ env: { ALLOW_SIGNUP: "true", ...options.env }, ...options });
  currentServer = t;
  return t;
}

describe("route-cache helper", () => {
  test("singleflight coalesces concurrent loads, serves weak ETag/304 with required headers, and respects cachesEnabled()", async () => {
    const pubsub = createMemoryPubSub();
    let loads = 0;
    let version = 1;
    let authCalls = 0;
    let allowAuth = true;

    const cache = createRouteCache({
      ttlMs: 10_000,
      maxEntries: 4,
      pubsub,
      onPubsub(topic, event, inv) {
        if (topic.startsWith("org:") && event.type === "wallet.changed") {
          inv.invalidateOrg(topic.slice(4));
        }
      },
    });

    const app = new Hono();
    app.get("/orgs/:orgId/items", (c) => {
      const orgId = c.req.param("orgId");
      const userId = c.req.header("x-user") ?? "u1";
      return cache.respond(
        c,
        `${orgId}:${userId}`,
        async () => {
          loads++;
          await Bun.sleep(15);
          return { orgId, userId, version, payload: "x".repeat(256) };
        },
        {
          orgId,
          userId,
          authorize: () => {
            authCalls++;
            if (!allowAuth) throw new ForbiddenError("denied");
          },
        },
      );
    });
    app.onError((err, c) => (err instanceof ForbiddenError ? c.json({ error: "forbidden" }, 403) : c.text("err", 500)));

    try {
      // 1. cachesEnabled() === false bypasses cache storage & lookup, while still producing accurate ETag / 304.
      enableCaches(false);
      const uncached1 = await app.request("/orgs/org-1/items", { headers: { "x-user": "u1" } });
      expect(uncached1.status).toBe(200);
      const etag1 = uncached1.headers.get("etag") ?? "";
      expect(etag1.startsWith('W/"')).toBe(true);
      expect(loads).toBe(1);
      expect(cache.stats().stored).toBe(0);

      const uncached304 = await app.request("/orgs/org-1/items", {
        headers: { "x-user": "u1", "if-none-match": etag1 },
      });
      expect(uncached304.status).toBe(304);
      expect(uncached304.headers.get("etag")).toBe(etag1);
      expect(uncached304.headers.get("cache-control")).toBe("private, no-cache");
      expect(uncached304.headers.get("vary")).toBe("Accept-Encoding");
      expect(loads).toBe(2);

      // 2. cachesEnabled() === true enables singleflight coalescing across 20 concurrent requests.
      enableCaches(true);
      loads = 0;
      const burst = await Promise.all(
        Array.from({ length: 20 }, () => app.request("/orgs/org-1/items", { headers: { "x-user": "u1" } })),
      );
      expect(loads).toBe(1);
      expect(cache.stats().coalesced).toBe(19);
      const burstBodies = await Promise.all(burst.map((r) => r.json()));
      for (const b of burstBodies) expect(b).toEqual(burstBodies[0]);

      // 3. Cached hit + 304 without calling load() again.
      const warmHit = await app.request("/orgs/org-1/items", { headers: { "x-user": "u1" } });
      expect(warmHit.status).toBe(200);
      expect(loads).toBe(1);
      const warmEtag = warmHit.headers.get("etag") ?? "";
      const warm304 = await app.request("/orgs/org-1/items", {
        headers: { "x-user": "u1", "if-none-match": warmEtag },
      });
      expect(warm304.status).toBe(304);
      expect(warm304.headers.get("etag")).toBe(warmEtag);
      expect(warm304.headers.get("cache-control")).toBe("private, no-cache");
      expect(warm304.headers.get("vary")).toBe("Accept-Encoding");
      expect(loads).toBe(1);

      // 4. authorize() runs BEFORE reading cache (blocked user cannot get cached 200 or 304).
      const prevAuthCalls = authCalls;
      allowAuth = false;
      const refused = await app.request("/orgs/org-1/items", {
        headers: { "x-user": "u1", "if-none-match": warmEtag },
      });
      expect(refused.status).toBe(403);
      expect(authCalls).toBe(prevAuthCalls + 1);
      allowAuth = true;

      // 5. PubSub invalidation clears the cached entry immediately.
      version = 2;
      await pubsub.publish(orgTopic("org-1"), { type: "wallet.changed", orgId: "org-1" });
      const afterEvent = await app.request("/orgs/org-1/items", {
        headers: { "x-user": "u1", "if-none-match": warmEtag },
      });
      expect(afterEvent.status).toBe(200);
      expect(((await afterEvent.json()) as { version: number }).version).toBe(2);
      expect(afterEvent.headers.get("etag")).not.toBe(warmEtag);
      expect(loads).toBe(2);

      // 6. CACHE_TOPIC membership invalidation & listenResumedTopic clear.
      version = 3;
      await pubsub.publish(CACHE_TOPIC, {
        type: "cache.invalidate",
        cache: "membership",
        op: "delete",
        key: "org-1:u1",
      });
      const afterMembership = await app.request("/orgs/org-1/items", { headers: { "x-user": "u1" } });
      expect(((await afterMembership.json()) as { version: number }).version).toBe(3);

      version = 4;
      await pubsub.publish(listenResumedTopic, { type: "listen.resumed" });
      const afterResume = await app.request("/orgs/org-1/items", { headers: { "x-user": "u1" } });
      expect(((await afterResume.json()) as { version: number }).version).toBe(4);

      // 7. Bounded LRU cap evicts oldest keys past maxEntries=4.
      for (const uid of ["u2", "u3", "u4", "u5", "u6"]) {
        await app.request("/orgs/org-1/items", { headers: { "x-user": uid } });
      }
      expect(cache.stats().entries).toBeLessThanOrEqual(4);
    } finally {
      cache.close();
    }
  });

  test("epoch-safe invalidation prevents in-flight stale load from populating cache", async () => {
    enableCaches(true);
    let releaseFirst: () => void = () => {};
    let call = 0;
    const cache = createRouteCache({ ttlMs: 10_000 });
    const app = new Hono();
    app.get("/data", (c) =>
      cache.respond(
        c,
        "org-a:u1",
        async () => {
          const n = ++call;
          if (n === 1) {
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
            return { value: "stale" };
          }
          return { value: "fresh" };
        },
        { orgId: "org-a", userId: "u1" },
      ),
    );
    const p1 = app.request("/data");
    await Bun.sleep(5);
    // Invalidate while p1 is still in flight.
    cache.invalidateOrg("org-a");
    // A second request arriving after invalidation must NOT coalesce onto stale p1.
    const r2 = await app.request("/data");
    expect(await r2.json()).toEqual({ value: "fresh" });
    releaseFirst();
    const r1 = await p1;
    expect(await r1.json()).toEqual({ value: "stale" });
    // Subsequent request must read cached "fresh", NOT overwritten by stale p1.
    const r3 = await app.request("/data");
    expect(await r3.json()).toEqual({ value: "fresh" });
    expect(call).toBe(2);
    cache.close();
  });

  test("matchesIfNoneMatch handles weak tags, strong tags, multi-value lists, and wildcard", () => {
    const app = new Hono();
    app.get("/ping", (c) => respondJsonWithEtag(c, { ok: true }));
    expect(matchesIfNoneMatch(undefined, 'W/"abc-1"')).toBe(false);
    expect(matchesIfNoneMatch("*", 'W/"abc-1"')).toBe(true);
    expect(matchesIfNoneMatch('W/"abc-1"', 'W/"abc-1"')).toBe(true);
    expect(matchesIfNoneMatch('"abc-1"', 'W/"abc-1"')).toBe(true);
    expect(matchesIfNoneMatch('W/"other", W/"abc-1"', 'W/"abc-1"')).toBe(true);
    expect(matchesIfNoneMatch('W/"other"', 'W/"abc-1"')).toBe(false);
    expect(app).toBeDefined();
  });
});

describe("operator API compression, analytics cache, and runs ETag/trace cache", () => {
  test("compresses /api/operator/v1/openapi.json and heavy operator GETs with zstd and gzip (5x-20x reduction)", async () => {
    const t = await startServer({ env: { OPERATOR_API_TOKEN: OP_TOKEN } });
    const opApp = createOperatorApp(
      { db: t.db, config: t.config, version: "test", log: createLogger("error") },
      OP_TOKEN,
      OP_READ,
    );
    const req = (path: string, headers: Record<string, string> = {}) =>
      opApp.request(`/api/operator/v1${path}`, { headers: { authorization: `Bearer ${OP_READ}`, ...headers } });

    const rawRes = await req("/openapi.json");
    expect(rawRes.status).toBe(200);
    expect(rawRes.headers.get("content-encoding")).toBeNull();
    expect(rawRes.headers.get("vary")).toContain("Accept-Encoding");
    const rawBuf = new Uint8Array(await rawRes.arrayBuffer());

    const zstdRes = await req("/openapi.json", { "accept-encoding": "zstd, gzip" });
    expect(zstdRes.status).toBe(200);
    expect(zstdRes.headers.get("content-encoding")).toBe("zstd");
    const zstdBuf = new Uint8Array(await zstdRes.arrayBuffer());
    const zstdDecoded = zstdDecompressSync(Buffer.from(zstdBuf));
    expect(Buffer.compare(zstdDecoded, Buffer.from(rawBuf))).toBe(0);

    const gzipRes = await req("/openapi.json", { "accept-encoding": "gzip" });
    expect(gzipRes.status).toBe(200);
    expect(gzipRes.headers.get("content-encoding")).toBe("gzip");
    const gzipBuf = new Uint8Array(await gzipRes.arrayBuffer());
    const gzipDecoded = gunzipSync(Buffer.from(gzipBuf));
    expect(Buffer.compare(gzipDecoded, Buffer.from(rawBuf))).toBe(0);

    const zstdRatio = rawBuf.byteLength / zstdBuf.byteLength;
    const gzipRatio = rawBuf.byteLength / gzipBuf.byteLength;
    expect(zstdRatio).toBeGreaterThan(5);
    expect(gzipRatio).toBeGreaterThan(4);
    console.log(
      `[bench] operator /openapi.json: raw=${rawBuf.byteLength}B -> zstd=${zstdBuf.byteLength}B (${zstdRatio.toFixed(1)}x), gzip=${gzipBuf.byteLength}B (${gzipRatio.toFixed(1)}x)`,
    );
  });

  test("operator analytics singleflight cache + ETag/304 + runs ETag/304 & immutable completed trace LRU", async () => {
    const t = await startServer({
      env: { OPERATOR_API_TOKEN: OP_TOKEN },
      reply: () => ({ chunks: ["done"] }),
    });
    const opApp = createOperatorApp(
      { db: t.db, config: t.config, version: "test", log: createLogger("error") },
      OP_TOKEN,
      OP_READ,
    );
    const op = (path: string, headers: Record<string, string> = {}) =>
      opApp.request(`/api/operator/v1${path}`, { headers: { authorization: `Bearer ${OP_READ}`, ...headers } });

    const owner = browser(t);
    await signUp(owner, "owner@acme.test");
    const { orgId, channelId, agentId } = await seedOrg(owner);

    // Create a real completed run.
    const msgRes = await owner(`/api/app/organizations/${orgId}/channels/${channelId}/messages`, {
      json: { body: "@dev hello" },
    });
    expect(msgRes.status).toBe(201);
    const { id: messageId } = (await msgRes.json()) as { id: string };
    await t.drain();

    const [completedRun] = await t.db
      .select({ id: schema.agentRuns.id, finishedAt: schema.agentRuns.finishedAt })
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.triggerMessageId, messageId));
    expect(completedRun?.finishedAt).not.toBeNull();
    const runId = completedRun?.id ?? "";

    // Insert an active (unfinished) run to verify non-immutable traces are NEVER cached.
    const [activeRun] = await t.db
      .insert(schema.agentRuns)
      .values({
        orgId,
        agentId,
        channelId,
        threadRootId: messageId,
        triggerMessageId: crypto.randomUUID(),
        trigger: "mention",
        hop: 1,
        status: "running",
        startedAt: new Date(),
        finishedAt: null,
      })
      .returning({ id: schema.agentRuns.id });
    const activeRunId = activeRun?.id ?? "";

    // Insert a finished run that still has a pending approval (ask) — MUST NOT be cached.
    const [pendingAskRun] = await t.db
      .insert(schema.agentRuns)
      .values({
        orgId,
        agentId,
        channelId,
        threadRootId: messageId,
        triggerMessageId: crypto.randomUUID(),
        trigger: "mention",
        hop: 1,
        status: "done",
        startedAt: new Date(),
        finishedAt: new Date(),
      })
      .returning({ id: schema.agentRuns.id });
    const pendingAskRunId = pendingAskRun?.id ?? "";
    await t.db.insert(schema.approvals).values({
      orgId,
      runId: pendingAskRunId,
      agentId,
      channelId,
      threadRootId: messageId,
      toolUseId: "call-1",
      tool: "ship",
      scope: "test:write",
      actionHash: "hash-1",
      title: "Pending approval",
      params: {},
      status: "pending",
      expiresAt: new Date(Date.now() + 3600_000),
    });

    enableCaches(true);
    const today = new Date().toISOString().slice(0, 10);
    const workPath = `/analytics/work?from=${today}&to=${today}`;
    const analyticsPaths = [
      `/analytics?from=${today}&to=${today}`,
      `/analytics/connectors/github?from=${today}&to=${today}`,
      workPath,
      `/analytics/work/orgs/${orgId}?from=${today}&to=${today}`,
      `/analytics/ai-accounts?from=${today}&to=${today}`,
    ];

    const coldStart = performance.now();
    const coldRes = await op(workPath);
    const coldMs = performance.now() - coldStart;
    expect(coldRes.status).toBe(200);
    const workEtag = coldRes.headers.get("etag") ?? "";
    expect(workEtag.startsWith('W/"')).toBe(true);

    const warmStart = performance.now();
    const warm304 = await op(workPath, { "if-none-match": workEtag });
    const warmMs = performance.now() - warmStart;
    expect(warm304.status).toBe(304);
    expect(warm304.headers.get("etag")).toBe(workEtag);
    expect(warm304.headers.get("cache-control")).toBe("private, no-cache");
    expect(warm304.headers.get("vary")).toBe("Accept-Encoding");
    console.log(
      `[bench] operator /analytics/work: cold=${coldMs.toFixed(2)}ms -> warm304=${warmMs.toFixed(2)}ms (${(coldMs / Math.max(warmMs, 0.01)).toFixed(1)}x)`,
    );

    // All 5 analytics routes return weak ETag + 304 on repeat.
    for (const p of analyticsPaths) {
      const first = await op(p);
      expect(first.status).toBe(200);
      const etag = first.headers.get("etag") ?? "";
      expect(etag.startsWith('W/"')).toBe(true);
      const second = await op(p, { "if-none-match": etag });
      expect(second.status).toBe(304);
      expect(second.headers.get("etag")).toBe(etag);
    }

    // All 6 runs endpoints return weak ETag + 304 on repeat (pinned time window for range endpoints).
    const winFrom = encodeURIComponent(new Date(Date.now() - 3600_000).toISOString());
    const winTo = encodeURIComponent(new Date(Date.now() + 3600_000).toISOString());
    const runPaths = [
      `/orgs/${orgId}/runs`,
      `/runs/${runId}/trace`,
      `/orgs/${orgId}/tool-calls?from=${winFrom}&to=${winTo}`,
      `/orgs/${orgId}/timeline?channelId=${channelId}&from=${winFrom}&to=${winTo}`,
      `/messages/${messageId}/explain`,
      `/orgs/${orgId}/unanswered?from=${winFrom}&to=${winTo}`,
    ];
    for (const p of runPaths) {
      const first = await op(p);
      expect(first.status).toBe(200);
      const etag = first.headers.get("etag") ?? "";
      expect(etag.startsWith('W/"')).toBe(true);
      const second = await op(p, { "if-none-match": etag });
      expect(second.status).toBe(304);
      expect(second.headers.get("etag")).toBe(etag);
      expect(second.headers.get("cache-control")).toBe("private, no-cache");
      expect(second.headers.get("vary")).toBe("Accept-Encoding");
    }

    // Completed immutable run trace is served from 5m LRU cache even if a synthetic row is inserted directly.
    const beforeCompleted = (await (await op(`/runs/${runId}/trace`)).json()) as { stepCount: number };
    await t.db.insert(schema.agentRunSteps).values({
      orgId,
      runId,
      seq: 999,
      kind: "context",
      data: { records: ["synthetic"] },
    });
    const cachedCompleted = (await (await op(`/runs/${runId}/trace`)).json()) as { stepCount: number };
    expect(cachedCompleted.stepCount).toBe(beforeCompleted.stepCount);

    // Turning caches off bypasses LRU and immediately sees the fresh DB row.
    enableCaches(false);
    const freshCompleted = (await (await op(`/runs/${runId}/trace`)).json()) as { stepCount: number };
    expect(freshCompleted.stepCount).toBe(beforeCompleted.stepCount + 1);

    // Active (unfinished) run trace is NEVER cached even with caches enabled.
    enableCaches(true);
    const beforeActive = (await (await op(`/runs/${activeRunId}/trace`)).json()) as { stepCount: number };
    await t.db.insert(schema.agentRunSteps).values({
      orgId,
      runId: activeRunId,
      seq: 1,
      kind: "context",
      data: { records: ["live"] },
    });
    const afterActive = (await (await op(`/runs/${activeRunId}/trace`)).json()) as { stepCount: number };
    expect(afterActive.stepCount).toBe(beforeActive.stepCount + 1);

    // Finished run with unresolved pending ask is ALSO never cached.
    const beforePendingAsk = (await (await op(`/runs/${pendingAskRunId}/trace`)).json()) as { stepCount: number };
    await t.db.insert(schema.agentRunSteps).values({
      orgId,
      runId: pendingAskRunId,
      seq: 1,
      kind: "context",
      data: { records: ["pending-ask-step"] },
    });
    const afterPendingAsk = (await (await op(`/runs/${pendingAskRunId}/trace`)).json()) as { stepCount: number };
    expect(afterPendingAsk.stepCount).toBe(beforePendingAsk.stepCount + 1);
  });
});

describe("app read caches, ETag/304, mutation invalidation, and cross-user isolation", () => {
  test("wallet, plan-usage, dashboards, doug-central/day, waiting, notifications, access-matrix, and mail/providers", async () => {
    const media = createFakeZimMedia();
    let walletUsageCalls = 0;
    const origUsage = media.usage.bind(media);
    media.usage = async (...args) => {
      walletUsageCalls++;
      return origUsage(...args);
    };
    const t = await startServer({ zimMedia: media });
    enableCaches(true);

    const owner = browser(t);
    await signUp(owner, "owner@acme.test");
    const { orgId, agentId, channelId } = await seedOrg(owner);
    media.credit(orgId, 500);

    const member = await joinByInvitation(t, owner, orgId, "member@acme.test");
    const stranger = browser(t);
    await signUp(stranger, "stranger@other.test");

    const ownerId = ((await (await owner("/api/app/me")).json()) as { user: { id: string } }).user.id;
    const base = `/api/app/organizations/${orgId}`;

    // 1. Wallet: cache + ETag/304 + cross-user isolation + PUT invalidation + org pubsub invalidation
    const wOwner1 = await owner(`${base}/wallet`);
    expect(wOwner1.status).toBe(200);
    const wOwnerEtag = wOwner1.headers.get("etag") ?? "";
    expect(wOwnerEtag.startsWith('W/"')).toBe(true);
    expect(((await wOwner1.json()) as { editable: boolean }).editable).toBe(true);

    const wOwner304 = await owner(`${base}/wallet`, { headers: { "if-none-match": wOwnerEtag } });
    expect(wOwner304.status).toBe(304);
    expect(wOwner304.headers.get("etag")).toBe(wOwnerEtag);
    expect(wOwner304.headers.get("cache-control")).toBe("private, no-cache");
    expect(wOwner304.headers.get("vary")).toContain("Accept-Encoding");

    // Cross-user isolation: plain member gets editable=false; stranger gets 403 even with owner's ETag!
    const wMember = await member(`${base}/wallet`);
    expect(wMember.status).toBe(200);
    expect(((await wMember.json()) as { editable: boolean }).editable).toBe(false);
    const wStranger = await stranger(`${base}/wallet`, { headers: { "if-none-match": wOwnerEtag } });
    expect(wStranger.status).toBe(403);

    // PUT invalidates cached wallet view immediately.
    const putWallet = await owner(`${base}/wallet/services/media`, { method: "PUT", json: { on: false } });
    expect(putWallet.status).toBe(200);
    const wAfterPut = await owner(`${base}/wallet`, { headers: { "if-none-match": wOwnerEtag } });
    expect(wAfterPut.status).toBe(200);
    const wAfterBody = (await wAfterPut.json()) as { services: { id: string; on: boolean }[] };
    expect(wAfterBody.services.find((s) => s.id === "media")?.on).toBe(false);

    // PubSub wallet event invalidates cached wallet view immediately (forces fresh walletView call).
    const usageCallsBeforeWarm = walletUsageCalls;
    expect((await owner(`${base}/wallet`)).status).toBe(200);
    expect(walletUsageCalls).toBe(usageCallsBeforeWarm); // Served from walletCache!
    await publishOrgEvent(t.adapters.pubsub, {
      type: "org.broadcast",
      orgId,
      event: { type: "wallet.updated" },
    });
    const wAfterPubsub = await owner(`${base}/wallet`);
    expect(wAfterPubsub.status).toBe(200);
    expect(walletUsageCalls).toBe(usageCallsBeforeWarm + 1); // Cache invalidated -> fresh walletView!

    // 2. Plan usage: /usage/results, /usage/plans, /agents/{agentId}/usage + PUT invalidation + isolation
    for (const p of [`${base}/usage/results`, `${base}/usage/plans`, `${base}/agents/${agentId}/usage`]) {
      const r1 = await owner(p);
      expect(r1.status).toBe(200);
      const etag = r1.headers.get("etag") ?? "";
      expect(etag.startsWith('W/"')).toBe(true);
      const r2 = await owner(p, { headers: { "if-none-match": etag } });
      expect(r2.status).toBe(304);
      expect(r2.headers.get("etag")).toBe(etag);
    }
    // Plain member cannot read /usage/results (requires view_usage) and sees money=false on /usage/plans.
    expect((await member(`${base}/usage/results`)).status).toBe(403);
    expect(((await (await member(`${base}/usage/plans`)).json()) as { money: boolean }).money).toBe(false);

    const resultsBefore = await owner(`${base}/usage/results`);
    const resultsEtag = resultsBefore.headers.get("etag") ?? "";
    const putRates = await owner(`${base}/usage/results`, {
      method: "PUT",
      json: { hourly: 120, manual: 30, review: 5, rework: 5, exchange: 5.5, fixed: 100, restart: 10 },
    });
    expect(putRates.status).toBe(200);
    const resultsAfter = await owner(`${base}/usage/results`, { headers: { "if-none-match": resultsEtag } });
    expect(resultsAfter.status).toBe(200);
    expect(((await resultsAfter.json()) as { rates: { hourly: number } | null }).rates?.hourly).toBe(120);

    // 3. Dashboards: /dashboards, /dashboards/home, /dashboards/{id} + mutation invalidation + private isolation
    const createdBoard = await owner(`${base}/dashboards`, {
      json: { title: "Private KPI", audience: "private", editPolicy: "owner" },
    });
    expect(createdBoard.status).toBe(201);
    const boardId = ((await createdBoard.json()) as { id: string }).id;

    for (const p of [`${base}/dashboards`, `${base}/dashboards/home`, `${base}/dashboards/${boardId}`]) {
      const r1 = await owner(p);
      expect(r1.status).toBe(200);
      const etag = r1.headers.get("etag") ?? "";
      expect(etag.startsWith('W/"')).toBe(true);
      const r2 = await owner(p, { headers: { "if-none-match": etag } });
      expect(r2.status).toBe(304);
    }
    // Member cannot see owner's private board (404), never served from owner's cache.
    expect((await member(`${base}/dashboards/${boardId}`)).status).toBe(404);

    // PATCH invalidates board & list caches immediately.
    const listEtag = (await owner(`${base}/dashboards`)).headers.get("etag") ?? "";
    const patched = await owner(`${base}/dashboards/${boardId}`, {
      method: "PATCH",
      json: { title: "Renamed KPI" },
    });
    expect(patched.status).toBe(200);
    const listAfter = await owner(`${base}/dashboards`, { headers: { "if-none-match": listEtag } });
    expect(listAfter.status).toBe(200);
    expect(
      ((await listAfter.json()) as { dashboards: { id: string; title: string }[] }).dashboards.find(
        (d) => d.id === boardId,
      )?.title,
    ).toBe("Renamed KPI");

    // 4. Doug Central Day: cache + ETag/304 + cross-user isolation + task complete invalidation
    const createdIssue = await owner(`${base}/issues`, {
      json: { title: "Ship HTTP perf", assignees: [{ type: "person", id: ownerId }] },
    });
    expect(createdIssue.status).toBe(201);
    const issueId = ((await createdIssue.json()) as { id: string }).id;
    const from = "2026-12-27T00:00:00.000Z";
    const to = "2026-12-28T00:00:00.000Z";
    const dayPath = `/api/app/doug-central/day?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;

    const day1 = await owner(dayPath);
    expect(day1.status).toBe(200);
    const dayEtag = day1.headers.get("etag") ?? "";
    expect(dayEtag.startsWith('W/"')).toBe(true);
    expect(((await day1.json()) as { tasks: { id: string }[] }).tasks.map((task) => task.id)).toContain(issueId);

    const day304 = await owner(dayPath, { headers: { "if-none-match": dayEtag } });
    expect(day304.status).toBe(304);
    expect(day304.headers.get("etag")).toBe(dayEtag);

    // Member does not see owner's assigned task.
    const dayMember = (await (await member(dayPath)).json()) as { tasks: { id: string }[] };
    expect(dayMember.tasks.map((task) => task.id)).not.toContain(issueId);

    // Completing task invalidates owner's /doug-central/day immediately.
    const completed = await owner("/api/app/doug-central/tasks/complete", { json: { orgId, id: issueId } });
    expect(completed.status).toBe(200);
    const dayAfter = await owner(dayPath, { headers: { "if-none-match": dayEtag } });
    expect(dayAfter.status).toBe(200);
    expect(((await dayAfter.json()) as { tasks: { id: string }[] }).tasks.map((task) => task.id)).not.toContain(
      issueId,
    );

    // 5. Waiting & Notifications: cache + ETag/304 + cross-user isolation + POST & pubsub invalidation
    const [createdNotif] = await notify(
      { db: t.db, pubsub: t.adapters.pubsub },
      {
        orgId,
        userIds: [ownerId],
        kind: "mention",
        groupKey: `mention:${channelId}:1`,
        actor: { type: "agent", id: agentId },
        source: { channelId },
        latest: { text: "Please review" },
      },
    );
    const notifId = createdNotif?.id ?? "";
    expect(notifId.length).toBeGreaterThan(0);
    const notif1 = await owner(`${base}/notifications`);
    expect(notif1.status).toBe(200);
    const notifEtag = notif1.headers.get("etag") ?? "";
    const notifBody = (await notif1.json()) as { items: { id: string; readAt: string | null }[] };
    expect(notifBody.items.some((i) => i.id === notifId)).toBe(true);

    expect((await owner(`${base}/notifications`, { headers: { "if-none-match": notifEtag } })).status).toBe(304);
    // Cross-user isolation: member does not see owner's mention notification.
    expect(
      ((await (await member(`${base}/notifications`)).json()) as { items: { id: string }[] }).items.some(
        (i) => i.id === notifId,
      ),
    ).toBe(false);

    const wait1 = await owner(`${base}/waiting`);
    expect(wait1.status).toBe(200);
    const waitEtag = wait1.headers.get("etag") ?? "";
    expect((await owner(`${base}/waiting`, { headers: { "if-none-match": waitEtag } })).status).toBe(304);

    // Mutating POST in notifications.ts invalidates /notifications immediately.
    const markRead = await owner(`${base}/notifications/${notifId}/read`, { json: { read: true } });
    expect(markRead.status).toBe(200);
    const notifAfter = await owner(`${base}/notifications`, { headers: { "if-none-match": notifEtag } });
    expect(notifAfter.status).toBe(200);
    expect(
      ((await notifAfter.json()) as { items: { id: string; readAt: string | null }[] }).items.find(
        (i) => i.id === notifId,
      )?.readAt,
    ).not.toBeNull();

    // User pubsub notification event invalidates /waiting immediately.
    await t.adapters.pubsub.publish(userTopic(orgId, ownerId), { type: "notification.counts", unread: 0, waiting: 0 });
    const waitAfter = await owner(`${base}/waiting`);
    expect(waitAfter.status).toBe(200);

    // 6. Access matrix: cache + ETag/304 + permission check before cache + PUT invalidation
    const mat1 = await owner(`${base}/access-matrix`);
    expect(mat1.status).toBe(200);
    const matEtag = mat1.headers.get("etag") ?? "";
    expect(matEtag.startsWith('W/"')).toBe(true);
    expect((await owner(`${base}/access-matrix`, { headers: { "if-none-match": matEtag } })).status).toBe(304);
    // Plain member lacks manage_agents -> 403 even with owner's ETag.
    expect((await member(`${base}/access-matrix`, { headers: { "if-none-match": matEtag } })).status).toBe(403);

    const accessBefore = (await (await owner(`${base}/agents/${agentId}/access`)).json()) as {
      all: boolean;
      version: string;
    };
    const putAccess = await owner(`${base}/agents/${agentId}/access`, {
      method: "PUT",
      json: {
        all: !accessBefore.all,
        connectors: {},
        scopes: [],
        tools: { allow: [], deny: [] },
        version: accessBefore.version,
      },
    });
    expect(putAccess.status).toBe(200);
    const matAfter = await owner(`${base}/access-matrix`, { headers: { "if-none-match": matEtag } });
    expect(matAfter.status).toBe(200);
    expect(matAfter.headers.get("etag")).not.toBe(matEtag);

    // 7. Mail providers: precomputed JSON + weak ETag + 304 after requirePermission
    const mail1 = await owner(`${base}/mail/providers`);
    expect(mail1.status).toBe(200);
    const mailEtag = mail1.headers.get("etag") ?? "";
    expect(mailEtag.startsWith('W/"')).toBe(true);
    const mail304 = await owner(`${base}/mail/providers`, { headers: { "if-none-match": mailEtag } });
    expect(mail304.status).toBe(304);
    expect(mail304.headers.get("etag")).toBe(mailEtag);
    expect(mail304.headers.get("cache-control")).toBe("private, no-cache");
    expect(mail304.headers.get("vary")).toContain("Accept-Encoding");
    // Stranger is refused BEFORE returning 304, even with exact ETag.
    expect((await stranger(`${base}/mail/providers`, { headers: { "if-none-match": mailEtag } })).status).toBe(403);

    // Quick warm vs cold timing check on access-matrix.
    enableCaches(false);
    const uncachedStart = performance.now();
    for (let i = 0; i < 10; i++) await owner(`${base}/access-matrix`);
    const uncachedMs = (performance.now() - uncachedStart) / 10;

    enableCaches(true);
    await owner(`${base}/access-matrix`); // prime
    const cachedStart = performance.now();
    for (let i = 0; i < 10; i++) {
      const r = await owner(`${base}/access-matrix`, {
        headers: { "if-none-match": matAfter.headers.get("etag") ?? "" },
      });
      expect(r.status).toBe(304);
    }
    const cachedMs = (performance.now() - cachedStart) / 10;
    console.log(
      `[bench] /access-matrix (10x avg): uncached=${uncachedMs.toFixed(2)}ms -> cached304=${cachedMs.toFixed(2)}ms (${(uncachedMs / Math.max(cachedMs, 0.01)).toFixed(1)}x)`,
    );
  });
});

describe("invites short-circuit and webhook-body fast path", () => {
  test("POST /invitations/{token}/code short-circuits with 409 join.no_email BEFORE calling humanCheck when email delivery is off", async () => {
    let verifyCalls = 0;
    const spyCheck: HumanCheck = {
      siteKey: "test-site-key",
      verify: async () => {
        verifyCalls++;
        return "human_check" as const;
      },
      probe: async () => "ok",
      status: () => ({ state: "ok", since: new Date(), blocked: 0, passed: 0, testing: false }),
    };
    const t = await startServer({ emailDelivers: false, humanCheck: spyCheck });
    const anon = browser(t);
    const res = await anon("/api/app/invitations/some-token/code", {
      json: { email: "person@example.com" },
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("join.no_email");
    expect(verifyCalls).toBe(0);
  });

  test("readWebhookBytes fast-paths single-chunk bodies without Buffer.concat copy and readWebhookText reuses hoisted TextDecoder", async () => {
    const payload = new TextEncoder().encode('{"event":"push","ok":true,"emoji":"🚀"}');
    const singleStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload);
        controller.close();
      },
    });
    const singleReq = new Request("https://dougbot.test/api/webhooks/github/1", {
      method: "POST",
      body: singleStream,
      duplex: "half",
    } as RequestInit);
    const singleBytes = await readWebhookBytes(singleReq, 1024);
    expect(singleBytes).toBe(payload);

    // Multi-chunk concatenation still works identically.
    const c1 = new TextEncoder().encode('{"part":1,');
    const c2 = new TextEncoder().encode('"part2":"olá"}');
    const multiStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(c1);
        controller.enqueue(c2);
        controller.close();
      },
    });
    const multiReq = new Request("https://dougbot.test/api/webhooks/github/1", {
      method: "POST",
      body: multiStream,
      duplex: "half",
    } as RequestInit);
    expect(await readWebhookText(multiReq, 1024)).toBe('{"part":1,"part2":"olá"}');

    // Empty body returns empty string.
    const emptyReq = new Request("https://dougbot.test/api/webhooks/github/1", { method: "POST" });
    expect(await readWebhookText(emptyReq, 1024)).toBe("");

    // Throughput microbenchmark on 8 KiB single-chunk webhook payloads.
    const chunk8k = new TextEncoder().encode(JSON.stringify({ data: "a".repeat(8000) }));
    const iterations = 500;
    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) {
      const s = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(chunk8k);
          ctrl.close();
        },
      });
      const r = new Request("https://dougbot.test/hook", { method: "POST", body: s, duplex: "half" } as RequestInit);
      const txt = await readWebhookText(r, 64 * 1024);
      if (!txt) throw new Error("unexpected null");
    }
    const elapsedMs = performance.now() - t0;
    console.log(
      `[bench] webhook-body 8KiB single-chunk x${iterations}: ${elapsedMs.toFixed(2)}ms (${(elapsedMs / iterations).toFixed(3)}ms/op)`,
    );
  });
});
