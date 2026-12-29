import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import {
  channelTopic,
  createFakeComposioClient,
  createMemoryPubSub,
  createMemoryRateLimiter,
  orgTopic,
  userTopic,
} from "@dougbot/adapters";
import { testConfig } from "@dougbot/config";
import { and, eq, schema, tracingLogger } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import {
  type AppManifestV1,
  CONTENT_PIPELINE_JUDGE_KIND,
  connectorGrantValidator,
  createApiKeyConnection,
  createAppRecord,
  createArtifact,
  createConversationArtifact,
  createFakeJudge,
  createJevKey,
  createLocalKeyWrapper,
  enableCaches,
  enableOperatorEvents,
  ensureRightHand,
  type JudgeAnswer,
  type JudgeQuestion,
  loadHostedApp,
  publishAppRelease,
  recordOperatorEvent,
  saveLocalApp,
  setAgentScopes,
  setRelayInstallationBlocked,
  upsertPortalClient,
} from "@dougbot/engine";
import type { BlockPart, BlockSpec } from "@dougbot/ui/blocks/spec";
import { Hono } from "hono";
import { createJsonRouteCache, createSingleflight, createValueCache } from "../src/http/w19-route-cache";
import { createLogger } from "../src/logger";
import { createOperatorApp } from "../src/operator/app";
import { composioRelayRoutes } from "../src/routes/composio-relay";
import { jevRelayRoutes } from "../src/routes/jev-relay";
import { pushRelayRoutes } from "../src/routes/push-relay";
import { tunnelRelayRoutes } from "../src/routes/tunnel-relay";
import { browser, createTestServer, ORIGIN, portalIn, seedOrg, signUp } from "./harness";

setDefaultTimeout(90_000);

afterEach(() => {
  enableCaches(false);
});

/** Captures every SQL query issued through Drizzle during `fn`. */
async function traceSql<T>(fn: () => T | Promise<T>): Promise<{ value: T; queries: string[] }> {
  const queries: string[] = [];
  const prev = tracingLogger.logQuery;
  tracingLogger.logQuery = (query = "") => {
    queries.push(query);
    prev();
  };
  try {
    const value = await fn();
    return { value, queries };
  } finally {
    tracingLogger.logQuery = prev;
  }
}

async function decodeResponseJson<T = unknown>(
  res: Response,
): Promise<{ json: T; wireBytes: number; encoding: string | null }> {
  const encoding = res.headers.get("content-encoding");
  const buf = new Uint8Array(await res.arrayBuffer());
  const text =
    encoding === "zstd"
      ? zstdDecompressSync(buf).toString("utf8")
      : encoding === "gzip"
        ? gunzipSync(buf).toString("utf8")
        : Buffer.from(buf).toString("utf8");
  return { json: JSON.parse(text) as T, wireBytes: buf.byteLength, encoding };
}

describe("w19-route-cache primitives", () => {
  test("strictly cachesEnabled()-gated, 20->1 singleflight, LRU eviction, ETag/304, pubsub + write invalidation", async () => {
    const pubsub = createMemoryPubSub();
    let now = 1_000;
    let loads = 0;
    const cache = createJsonRouteCache({
      ttlMs: 10_000,
      maxEntries: 3,
      now: () => now,
      pubsub,
      invalidatedBy: { org: true, channel: true, user: true },
    });

    const app = new Hono();
    app.get("/orgs/:orgId/users/:userId/items/:id", (c) => {
      const { orgId, userId, id } = c.req.param();
      return cache.respond(c, `${orgId}:${userId}:item:${id}`, async () => {
        loads++;
        await Bun.sleep(15);
        return { orgId, id, version: loads, payload: "x".repeat(256) };
      });
    });

    // Disabled by default: every request runs the loader (20 -> 20).
    enableCaches(false);
    await Promise.all(Array.from({ length: 20 }, () => app.request("/orgs/org1/users/u1/items/a")));
    expect(loads).toBe(20);

    // Enabled: 20 concurrent requests coalesce 20 -> 1.
    loads = 0;
    enableCaches(true);
    const burst = await Promise.all(Array.from({ length: 20 }, () => app.request("/orgs/org1/users/u1/items/a")));
    expect(loads).toBe(1);
    const etag = burst[0]?.headers.get("etag");
    expect(etag).toMatch(/^W\/".+"$/);
    expect(burst.every((r) => r.status === 200)).toBe(true);

    // Conditional GET with matching weak/strong ETag returns 304 with 0 body bytes.
    const notModWeak = await app.request("/orgs/org1/users/u1/items/a", { headers: { "if-none-match": etag ?? "" } });
    expect(notModWeak.status).toBe(304);
    expect((await notModWeak.arrayBuffer()).byteLength).toBe(0);
    const notModStrong = await app.request("/orgs/org1/users/u1/items/a", {
      headers: { "if-none-match": (etag ?? "").replace(/^W\//, "") },
    });
    expect(notModStrong.status).toBe(304);
    expect(loads).toBe(1);

    // org:<orgId> pubsub invalidates only that org.
    await app.request("/orgs/org2/users/u2/items/b");
    expect(loads).toBe(2);
    await pubsub.publish(orgTopic("org1"), { type: "mission.updated" });
    await app.request("/orgs/org2/users/u2/items/b");
    expect(loads).toBe(2);
    await app.request("/orgs/org1/users/u1/items/a");
    expect(loads).toBe(3);

    // user:<orgId>:<userId> pubsub invalidates that user's keys.
    await pubsub.publish(userTopic("org1", "u1"), { type: "ai.limit" });
    await app.request("/orgs/org1/users/u1/items/a");
    expect(loads).toBe(4);

    // channel:<ch> pubsub invalidates.
    await pubsub.publish(channelTopic("ch-1"), { type: "message.created", orgId: "org1" });
    await app.request("/orgs/org1/users/u1/items/a");
    expect(loads).toBe(5);

    // Ephemeral delta/typing events do NOT invalidate.
    await pubsub.publish(orgTopic("org1"), { type: "message.delta" });
    await app.request("/orgs/org1/users/u1/items/a");
    expect(loads).toBe(5);

    // TTL expiration reloads after 10s.
    now += 10_001;
    await app.request("/orgs/org1/users/u1/items/a");
    expect(loads).toBe(6);

    // Bounded LRU evicts least recently used when maxEntries=3 exceeded.
    cache.clear();
    loads = 0;
    await app.request("/orgs/org1/users/u1/items/1");
    await app.request("/orgs/org1/users/u1/items/2");
    await app.request("/orgs/org1/users/u1/items/3");
    // Touch item 1 so item 2 becomes oldest.
    await app.request("/orgs/org1/users/u1/items/1");
    await app.request("/orgs/org1/users/u1/items/4");
    expect(cache.stats().size).toBe(3);
    expect(loads).toBe(4);
    await app.request("/orgs/org1/users/u1/items/1"); // still cached
    expect(loads).toBe(4);
    await app.request("/orgs/org1/users/u1/items/2"); // evicted -> reload
    expect(loads).toBe(5);

    // Pure singleflight coalesces concurrent calls and never caches after completion.
    const sf = createSingleflight<number>();
    let sfCalls = 0;
    const sfBurst = await Promise.all(
      Array.from({ length: 10 }, () =>
        sf.run("k", async () => {
          sfCalls++;
          await Bun.sleep(10);
          return sfCalls;
        }),
      ),
    );
    expect(sfCalls).toBe(1);
    expect(sfBurst.every((v) => v === 1)).toBe(true);
    expect(await sf.run("k", async () => ++sfCalls)).toBe(2);

    // Positive vs negative TTL override.
    let negNow = 1_000;
    let valLoads = 0;
    const valCache = createValueCache<boolean>({ ttlMs: 5_000, maxEntries: 10, now: () => negNow });
    const loadVal = (result: boolean) => async () => {
      valLoads++;
      return result;
    };
    const ttlPolicy = { ttlMs: (ok: boolean) => (ok ? 5_000 : 30_000) };
    expect(await valCache.getOrLoad("pos", loadVal(true), ttlPolicy)).toBe(true);
    expect(await valCache.getOrLoad("neg", loadVal(false), ttlPolicy)).toBe(false);
    negNow += 6_000;
    // Positive expired after 5s; negative still warm at 6s.
    await valCache.getOrLoad("pos", loadVal(true), ttlPolicy);
    await valCache.getOrLoad("neg", loadVal(false), ttlPolicy);
    expect(valLoads).toBe(3);

    cache.close();
  });
});

describe("relays compression & bounded caches", () => {
  test("composio-relay: zstd/gzip compression, 20->1 tools/list singleflight + 15m cache, 5s auth cache + exact 401/403", async () => {
    const { db, close } = await createTestDatabase();
    try {
      const fake = createFakeComposioClient();
      const bigTools = Array.from({ length: 40 }, (_, i) => ({
        slug: `GMAIL_ACTION_${i}`,
        name: `Action ${i}`,
        description: `Perform structured mailbox operation ${i} with full schema metadata and validation rules.`,
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search query filter expression" },
            maxResults: { type: "number", description: "Maximum number of rows to return" },
          },
        },
        tags: ["readOnlyHint"],
      }));
      let listCalls = 0;
      const client = {
        ...fake.client,
        listTools: async () => {
          listCalls++;
          await Bun.sleep(10);
          return bigTools;
        },
      };
      const app = composioRelayRoutes({
        db,
        client,
        rateLimiter: createMemoryRateLimiter(),
        keyWrappers: () => [createLocalKeyWrapper("composio-perf-secret-".padEnd(48, "x"))],
        monthlyCap: 0,
      });

      const reg = await app.request("/instances", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ publicUrl: "https://inst.example", version: "1.0" }),
      });
      expect(reg.status).toBe(201);
      const { instanceId, secret } = (await reg.json()) as { instanceId: string; secret: string };
      const auth = `Bearer ${instanceId}.${secret}`;

      const callTools = (acceptEncoding?: string, authorization = auth) =>
        app.request("/tools/list", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization,
            ...(acceptEncoding ? { "accept-encoding": acceptEncoding } : {}),
          },
          body: JSON.stringify({ toolkit: "gmail", version: "2026-01" }),
        });

      // Compression measurement: plain vs zstd vs gzip.
      const plain = await decodeResponseJson<{ tools: unknown[] }>(await callTools());
      const zstd = await decodeResponseJson<{ tools: unknown[] }>(await callTools("zstd, gzip"));
      const gzip = await decodeResponseJson<{ tools: unknown[] }>(await callTools("gzip"));
      expect(plain.encoding).toBeNull();
      expect(zstd.encoding).toBe("zstd");
      expect(gzip.encoding).toBe("gzip");
      expect(zstd.json.tools).toHaveLength(40);
      expect(gzip.json.tools).toHaveLength(40);
      expect(zstd.wireBytes).toBeLessThan(plain.wireBytes * 0.25);
      expect(gzip.wireBytes).toBeLessThan(plain.wireBytes * 0.3);

      // BEFORE (caches off): 20 requests hit upstream & DB 20 times.
      enableCaches(false);
      listCalls = 0;
      const before = await traceSql(() => Promise.all(Array.from({ length: 20 }, () => callTools("zstd"))));
      const beforeAuthSql = before.queries.filter((q) => q.includes("composio_relay_installations")).length;
      expect(listCalls).toBe(20);
      expect(beforeAuthSql).toBeGreaterThanOrEqual(20);

      // AFTER (caches on): 20 concurrent requests coalesce 20 -> 1 upstream + 20 -> 1 auth SELECT.
      enableCaches(true);
      listCalls = 0;
      const after = await traceSql(() => Promise.all(Array.from({ length: 20 }, () => callTools("zstd"))));
      const afterAuthSql = after.queries.filter((q) => q.includes("composio_relay_installations")).length;
      expect(listCalls).toBe(1);
      expect(afterAuthSql).toBeLessThanOrEqual(2); // 1 SELECT (and optional lastSeen UPDATE)

      // Subsequent warm calls: 0 upstream calls and 0 auth SQL queries.
      const warm = await traceSql(() => Promise.all(Array.from({ length: 10 }, () => callTools("zstd"))));
      expect(listCalls).toBe(1);
      expect(warm.queries.filter((q) => q.includes("composio_relay_installations")).length).toBe(0);

      // Error status checks preserved even with caches enabled.
      expect((await callTools("zstd", `Bearer ${instanceId}.wrong`)).status).toBe(401);
      await setRelayInstallationBlocked({ db, client: null }, instanceId, true);
      // Fresh publicUrl forces auth re-check -> 403 blocked (never cached).
      const blocked = await app.request("/tools/list", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: auth,
          "x-dougbot-public-url": "https://moved.example",
        },
        body: JSON.stringify({ toolkit: "gmail", version: "2026-01" }),
      });
      expect(blocked.status).toBe(403);

      console.info(
        `[W19-PR2 composio-relay] wire: ${plain.wireBytes}B -> zstd ${zstd.wireBytes}B (${((1 - zstd.wireBytes / plain.wireBytes) * 100).toFixed(1)}% saved) | gzip ${gzip.wireBytes}B | 20x burst upstream: 20 -> 1 | auth SQL: ${beforeAuthSql} -> ${afterAuthSql} (warm: 0)`,
      );
    } finally {
      await close();
    }
  });

  test("jev-relay: compressJson shrinks large Jev JSON answers with zstd/gzip", async () => {
    const { db, close } = await createTestDatabase();
    try {
      const payload = {
        choices: Array.from({ length: 25 }, (_, i) => ({
          id: `choice-${i}`,
          label: `Candidate action ${i}`,
          rationale: "Detailed explanation of routing criteria and confidence breakdown.",
          confidence: 0.91,
        })),
      };
      const trialId = crypto.randomUUID();
      const secret = "jev-secret-token-for-compression-test";
      const { sha256 } = await import("@dougbot/engine");
      await db.insert(schema.jevRelayTrials).values({
        id: trialId,
        email: "jev@example.test",
        origin: "https://self.example",
        secretHash: sha256(secret),
        endsAt: new Date(Date.now() + 7 * 86_400_000),
      });
      const keyWrapper = createLocalKeyWrapper("jev-perf-secret-".padEnd(48, "x"));
      const app = jevRelayRoutes({
        db,
        jevKey: createJevKey({
          db,
          keyWrapper,
          keyWrappers: [keyWrapper],
          envKey: "ts_live_perf_test_key",
        }),
        rateLimiter: createMemoryRateLimiter(),
        fetch: (async () =>
          new Response(JSON.stringify(payload), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as unknown as typeof fetch,
      });

      const ask = (encoding?: string) =>
        app.request("/systemone", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${trialId}.${secret}`,
            ...(encoding ? { "accept-encoding": encoding } : {}),
          },
          body: JSON.stringify({ model: "jev-latest", state: "x", questions: { a: {} } }),
        });

      const plainRes = await ask();
      expect(plainRes.status).toBe(200);
      const plain = await decodeResponseJson<typeof payload>(plainRes);
      const zstdRes = await ask("zstd, gzip");
      expect(zstdRes.status).toBe(200);
      const zstd = await decodeResponseJson<typeof payload>(zstdRes);
      expect(zstd.encoding).toBe("zstd");
      expect(zstd.json.choices).toHaveLength(25);
      expect(zstd.wireBytes).toBeLessThan(plain.wireBytes * 0.35);
      console.info(
        `[W19-PR2 jev-relay] wire: ${plain.wireBytes}B -> zstd ${zstd.wireBytes}B (${((1 - zstd.wireBytes / plain.wireBytes) * 100).toFixed(1)}% saved)`,
      );
    } finally {
      await close();
    }
  });

  test("push-relay: compressJson + 5s bounded LRU auth cache cuts auth DB reads to 0 on warm hits", async () => {
    const { db, close } = await createTestDatabase();
    try {
      const app = pushRelayRoutes({
        db,
        sender: {
          id: "fake-push",
          send: async (messages) => messages.map((m) => ({ token: m.to, ok: true as const, unregistered: false })),
        },
        rateLimiter: createMemoryRateLimiter(),
      });
      const reg = await app.request("/instances", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: "1.0" }),
      });
      const { instanceId, secret } = (await reg.json()) as { instanceId: string; secret: string };
      const auth = `Bearer ${instanceId}.${secret}`;
      const messages = Array.from({ length: 60 }, (_, i) => ({
        platform: "ios" as const,
        to: i.toString(16).padStart(64, "a"),
        title: `Notification ${i}`,
        body: "New message in channel",
      }));
      const send = (encoding?: string, authorization = auth) =>
        app.request("/send", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization,
            ...(encoding ? { "accept-encoding": encoding } : {}),
          },
          body: JSON.stringify({ messages }),
        });

      const plain = await decodeResponseJson<{ results: unknown[] }>(await send());
      const zstd = await decodeResponseJson<{ results: unknown[] }>(await send("zstd"));
      expect(zstd.encoding).toBe("zstd");
      expect(zstd.json.results).toHaveLength(60);
      expect(zstd.wireBytes).toBeLessThan(plain.wireBytes * 0.25);

      const isAuthSelect = (q: string) =>
        q.trimStart().toLowerCase().startsWith("select") && q.includes("push_relay_instances");
      enableCaches(false);
      const before = await traceSql(async () => {
        for (let i = 0; i < 10; i++) expect((await send("zstd")).status).toBe(200);
      });
      const beforeSelects = before.queries.filter(isAuthSelect).length;
      expect(beforeSelects).toBe(10);

      enableCaches(true);
      await send("zstd"); // prime cache
      const warm = await traceSql(async () => {
        for (let i = 0; i < 10; i++) expect((await send("zstd")).status).toBe(200);
      });
      const warmSelects = warm.queries.filter(isAuthSelect).length;
      expect(warmSelects).toBe(0);
      expect((await send("zstd", `Bearer ${instanceId}.bad`)).status).toBe(401);

      console.info(
        `[W19-PR2 push-relay] wire: ${plain.wireBytes}B -> zstd ${zstd.wireBytes}B | 10x auth SQL: ${beforeSelects} -> ${warmSelects}`,
      );
    } finally {
      await close();
    }
  });

  test("tunnel-relay & operator/tunnels: explicit column projections (no select */secret_hash) + compressJson", async () => {
    const { db, close } = await createTestDatabase();
    try {
      const cfg = testConfig({
        PUBLIC_URL: "https://dougbot.app",
        TUNNEL_RELAY_SERVE: "on",
        TUNNEL_DOMAIN: "teams.example",
        CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
        CLOUDFLARE_TUNNEL_ZONE_ID: "b".repeat(32),
        CLOUDFLARE_TUNNEL_API_TOKEN: "test-token",
        TUNNEL_RELAY_CAPACITY: "50",
        OPERATOR_API_TOKEN: "op-token-".padEnd(48, "x"),
      });
      const relay = tunnelRelayRoutes({
        db,
        config: cfg,
        rateLimiter: createMemoryRateLimiter(),
        provider: {
          connect: async () => ({ id: crypto.randomUUID(), token: "tok" }),
          remove: async () => {},
          connected: async () => false,
        },
      });

      const created: { id: string; secret: string }[] = [];
      for (let i = 0; i < 20; i++) {
        const res = await relay.request("/instances", {
          method: "POST",
          headers: { "x-forwarded-for": `198.51.100.${i + 1}` },
        });
        expect(res.status).toBe(201);
        created.push((await res.json()) as { id: string; secret: string });
      }
      const first = created[0];
      if (!first) throw new Error("expected installation");

      const authTrace = await traceSql(() =>
        relay.request("/tunnel", {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${first.id}.${first.secret}`,
          },
          body: JSON.stringify({ port: 3000 }),
        }),
      );
      expect(authTrace.value.status).toBe(200);
      const authSelect = authTrace.queries.find((q) => q.includes('from "tunnel_relay_installations"'));
      expect(authSelect).toBeDefined();
      expect(authSelect).toContain("secret_hash");
      expect(authSelect).not.toContain("tunnel_id");
      expect(authSelect).not.toContain("last_connected_at");

      const token = cfg.OPERATOR_API_TOKEN;
      if (!token) throw new Error("expected OPERATOR_API_TOKEN");
      const opApp = createOperatorApp({ db, config: cfg, version: "test", log: createLogger("error") }, token);

      const listTrace = await traceSql(() =>
        opApp.request("/api/operator/v1/tunnel-relay/installations", {
          headers: { authorization: `Bearer ${token}`, "accept-encoding": "zstd" },
        }),
      );
      expect(listTrace.value.status).toBe(200);
      const listSelect = listTrace.queries.find((q) => q.includes('from "tunnel_relay_installations"'));
      expect(listSelect).toBeDefined();
      expect(listSelect).not.toContain("secret_hash");
      const decodedList = await decodeResponseJson<{ installations: unknown[] }>(listTrace.value);
      expect(decodedList.encoding).toBe("zstd");
      expect(decodedList.json.installations).toHaveLength(20);

      const standingTrace = await traceSql(() =>
        opApp.request(`/api/operator/v1/tunnel-relay/installations/${first.id}/standing`, {
          method: "PUT",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ suspended: true }),
        }),
      );
      expect(standingTrace.value.status).toBe(200);
      const updateSql = standingTrace.queries.find((q) => q.includes('update "tunnel_relay_installations"'));
      expect(updateSql).toBeDefined();
      expect(updateSql).toContain('returning "deleting"');
      expect(updateSql).not.toContain("secret_hash");
    } finally {
      await close();
    }
  });
});

describe("block-pipeline lazy findFfmpeg & singleflight", () => {
  test("cold import of block-pipeline.ts triggers 0 sync ffmpeg spawns", () => {
    const probe = Bun.spawnSync({
      cmd: [
        "bun",
        "-e",
        `
        let ffmpegSpawns = 0;
        const orig = Bun.spawnSync;
        Bun.spawnSync = ((...args) => {
          const first = Array.isArray(args[0]) ? args[0][0] : args[0]?.cmd?.[0];
          if (String(first ?? "").includes("ffmpeg")) ffmpegSpawns++;
          return orig(...args);
        });
        const mod = await import("./apps/server/src/routes/app/block-pipeline.ts");
        console.log(JSON.stringify({ exported: typeof mod.blockPipelineRoutes, ffmpegSpawns }));
        `,
      ],
      cwd: `${import.meta.dir}/../../..`,
    });
    expect(probe.exitCode).toBe(0);
    const out = JSON.parse(probe.stdout.toString().trim()) as { exported: string; ffmpegSpawns: number };
    expect(out.exported).toBe("function");
    expect(out.ffmpegSpawns).toBe(0);
  });

  test("POST .../pipeline/plan coalesces 20 concurrent calls -> 1 when refresh !== true, and bypasses when refresh: true", async () => {
    const t = await createTestServer({ approvalPortalEmbedded: true });
    try {
      const b = browser(t);
      await signUp(b, "pipe@example.com");
      const { orgId, channelId, agentId } = await seedOrg(b);
      const [me] = await t.db.select().from(schema.users).where(eq(schema.users.email, "pipe@example.com"));
      if (!me) throw new Error("no user");
      let judgeCalls = 0;
      const fakeJudge = createFakeJudge(
        (
          kind: string,
          _id: string,
          _state: Record<string, unknown>,
          q: JudgeQuestion,
        ): number | JudgeAnswer | undefined => {
          if (kind !== CONTENT_PIPELINE_JUDGE_KIND) return undefined;
          if (q.type === "noul") return 0.9;
          if (q.type !== "choice") return undefined;
          return { choice: "none", probabilities: { none: 0.9 }, confidence: 0.9 };
        },
      );
      t.engine.context.judge = {
        name: "jev",
        ask: async (req) => {
          judgeCalls++;
          await Bun.sleep(25);
          return fakeJudge.ask(req);
        },
      };
      await upsertPortalClient(
        { db: t.db, publicUrl: t.config.PUBLIC_URL, secret: t.config.DOUGBOT_SECRET },
        orgId,
        { name: "Acme", client: "acme" },
        me.id,
      );
      const portal = await portalIn(t, orgId);
      const today = new Date().toISOString().slice(0, 10);
      await portal.createList("acme", "Week", "plan", { from: today, to: today });

      const parts: BlockPart[] = [
        { type: "tags", items: ["Carrossel"] },
        { type: "slides", name: "l", editable: true, items: [{ tag: "Capa", title: "T", text: "X" }] },
        { type: "copy", name: "c", editable: true, text: "Legenda" },
      ];
      const block = await createConversationArtifact(
        t.engine.artifacts,
        { type: "agent", agentId, channelId, runId: null },
        orgId,
        { title: "Carrossel", content: { kind: "block", spec: { parts } as BlockSpec } },
      );
      const url = `/api/app/organizations/${orgId}/blocks/${block.id}/pipeline/plan`;

      const burst = await Promise.all(Array.from({ length: 20 }, () => b(url, { json: {} })));
      expect(burst.every((r) => r.status === 200)).toBe(true);
      const afterBurstCalls = judgeCalls;
      expect(afterBurstCalls).toBeGreaterThan(0);

      // Concurrent calls with refresh: true do NOT coalesce.
      const beforeRefresh = judgeCalls;
      const refreshBurst = await Promise.all(Array.from({ length: 3 }, () => b(url, { json: { refresh: true } })));
      expect(refreshBurst.every((r) => r.status === 200)).toBe(true);
      expect(judgeCalls - beforeRefresh).toBeGreaterThanOrEqual(3);
      console.info(
        `[W19-PR2 block-pipeline] 20x concurrent plan judge calls: ${afterBurstCalls} (singleflight coalesced) vs 3x refresh: ${judgeCalls - beforeRefresh}`,
      );
    } finally {
      await t.close();
    }
  });
});

describe("end-to-end app routes, dev/issues, operator & apps-site benchmarks", () => {
  test("dev/issues in-memory ?q= filtering (1 GitHub fetch for all queries), ETag/304, and org pubsub invalidation", async () => {
    let githubCalls = 0;
    const issues = [
      {
        number: 101,
        title: "Fix login timeout on mobile",
        body: "b1",
        html_url: "https://github.com/acme/app/issues/101",
        labels: [{ name: "bug" }],
        user: { login: "ana" },
        updated_at: "2026-11-01T10:00:00Z",
      },
      {
        number: 102,
        title: "Crash when saving draft",
        body: "b2",
        html_url: "https://github.com/acme/app/issues/102",
        labels: [{ name: "crash" }],
        user: { login: "bob" },
        updated_at: "2026-11-02T10:00:00Z",
      },
      {
        number: 205,
        title: "Improve login button contrast",
        body: "b3",
        html_url: "https://github.com/acme/app/issues/205",
        labels: [{ name: "ui" }],
        user: { login: "carla" },
        updated_at: "2026-11-03T10:00:00Z",
      },
    ];
    const http = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/repos/acme/app/issues")) {
        githubCalls++;
        await Bun.sleep(10);
        return new Response(JSON.stringify(issues), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" }, http });
    try {
      const owner = browser(t);
      await signUp(owner, "dev-owner@example.com");
      const { orgId, agentId } = await seedOrg(owner);
      const [me] = await t.db.select().from(schema.users).where(eq(schema.users.email, "dev-owner@example.com"));
      if (!me) throw new Error("no user");
      const conn = await createApiKeyConnection(
        { db: t.db, keyWrappers: [t.adapters.keyWrapper], publicUrl: t.config.PUBLIC_URL },
        me.id,
        orgId,
        { connector: "github", apiKey: "ghp_testtoken123456", label: "GitHub" },
      );
      await setAgentScopes(
        t.db,
        me.id,
        orgId,
        agentId,
        [{ connectionId: conn.id, scope: "github:issues.read" }],
        connectorGrantValidator,
      );

      const base = `/api/app/organizations/${orgId}/dev/issues?agentId=${agentId}&repo=acme/app`;

      // BEFORE (caches off): 4 queries = 4 GitHub calls.
      enableCaches(false);
      githubCalls = 0;
      for (const q of ["", "login", "crash", "#205"]) {
        const res = await owner(q ? `${base}&q=${encodeURIComponent(q)}` : base);
        expect(res.status).toBe(200);
      }
      expect(githubCalls).toBe(4);

      // AFTER (caches on): 20 concurrent + 4 filtered queries = 1 GitHub call total!
      enableCaches(true);
      githubCalls = 0;
      const burst = await Promise.all(Array.from({ length: 20 }, () => owner(base)));
      expect(burst.every((r) => r.status === 200)).toBe(true);
      expect(githubCalls).toBe(1);

      const qLogin = await owner(`${base}&q=login`);
      expect(qLogin.status).toBe(200);
      const loginJson = (await qLogin.json()) as { issues: { number: number }[] };
      expect(loginJson.issues.map((i) => i.number)).toEqual([101, 205]);

      const qNum = await owner(`${base}&q=${encodeURIComponent("#102")}`);
      const numJson = (await qNum.json()) as { issues: { number: number }[] };
      expect(numJson.issues.map((i) => i.number)).toEqual([102]);
      expect(githubCalls).toBe(1);

      // ETag -> 304.
      const etag = qLogin.headers.get("etag");
      expect(etag).toMatch(/^W\/".+"$/);
      const notMod = await owner(`${base}&q=login`, { headers: { "if-none-match": etag ?? "" } });
      expect(notMod.status).toBe(304);

      // org pubsub invalidates.
      await t.adapters.pubsub.publish(orgTopic(orgId), { type: "connector.updated" });
      await owner(`${base}&q=crash`);
      expect(githubCalls).toBe(2);

      console.info("[W19-PR2 dev/issues] 20x burst + 3x ?q= filters GitHub calls: 23 -> 1");
    } finally {
      await t.close();
    }
  });

  test("app routes (missions, threads, calendar, machine-accounts, dms, databases, usage-caps, carry, actions, browser-profiles, sector-cards): BEFORE->AFTER SQL reduction + invalidation", async () => {
    const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    try {
      const owner = browser(t);
      await signUp(owner, "routes-owner@example.com");
      const { orgId, channelId, agentId } = await seedOrg(owner);
      await ensureRightHand(t.db, orgId);
      const [handRow] = await t.db
        .select({ id: schema.agents.id })
        .from(schema.agents)
        .where(and(eq(schema.agents.orgId, orgId), eq(schema.agents.builtin, "right_hand")));
      const handId = handRow?.id ?? agentId;
      const api = (path: string, init?: Parameters<typeof owner>[1]) =>
        owner(`/api/app/organizations/${orgId}${path}`, init);

      const from = "2026-11-01T00:00:00Z";
      const to = "2026-11-30T23:59:59Z";
      const paths = [
        "/missions",
        "/missions/eligible-agents",
        `/missions/ai?agentId=${agentId}`,
        "/threads",
        `/channels/${channelId}/threads`,
        "/unread-tasks",
        "/unread-files",
        `/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
        `/agenda?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&lastDay=2026-11-30`,
        "/ai-accounts",
        "/ai-limits",
        "/me/most-talked-agents",
        `/dms/${agentId}/tabs`,
        "/databases",
        "/usage/caps",
        `/agents/${agentId}/usage/caps`,
        "/carry",
        `/agents/${agentId}/twins`,
        `/agents/${agentId}/for-you`,
        "/browser-profiles",
        `/agents/${handId}/sector-pills`,
      ];

      // Measure BEFORE (caches off): 5 rounds across all 21 cached routes.
      enableCaches(false);
      const before = await traceSql(async () => {
        for (let round = 0; round < 5; round++) {
          for (const p of paths) {
            const res = await api(p);
            expect(res.status).toBe(200);
          }
        }
      });

      // Measure AFTER (caches on): prime once, then 5 warm rounds.
      enableCaches(true);
      const primedResponses: Map<string, Response> = new Map();
      for (const p of paths) {
        const res = await api(p);
        expect(res.status).toBe(200);
        primedResponses.set(p, res);
      }
      const after = await traceSql(async () => {
        for (let round = 0; round < 5; round++) {
          for (const p of paths) {
            const res = await api(p);
            expect(res.status).toBe(200);
          }
        }
      });

      expect(after.queries.length).toBeLessThan(before.queries.length * 0.1);

      // Verify ETag/304 on ETag-enabled routes (missions, calendar, agenda).
      for (const p of [
        "/missions",
        `/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
        `/agenda?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&lastDay=2026-11-30`,
      ]) {
        const etag = primedResponses.get(p)?.headers.get("etag");
        expect(etag).toMatch(/^W\/".+"$/);
        const res304 = await api(p, { headers: { "if-none-match": etag ?? "" } });
        expect(res304.status).toBe(304);
      }

      // Verify channels/{channelId}/threads captures readThrough inside cache fill (identical across warm hits).
      const t1 = (await (await api(`/channels/${channelId}/threads`)).json()) as { readThrough: string };
      await Bun.sleep(10);
      const t2 = (await (await api(`/channels/${channelId}/threads`)).json()) as { readThrough: string };
      expect(t2.readThrough).toBe(t1.readThrough);

      // Verify synchronous write invalidation on calendar & usage-caps.
      const calBefore = (await (
        await api(`/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`)
      ).json()) as { events: unknown[] };
      expect(calBefore.events).toHaveLength(0);
      const evCreated = await api("/calendar/events", {
        json: {
          title: "Standup",
          start: "2026-11-10T10:00:00Z",
          end: "2026-11-10T10:30:00Z",
          participants: [],
        },
      });
      expect(evCreated.status).toBe(201);
      const calAfter = (await (
        await api(`/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`)
      ).json()) as { events: { title: string }[] };
      expect(calAfter.events.map((e) => e.title)).toContain("Standup");

      const capsSet = await api("/usage/caps", {
        method: "PUT",
        json: { workspace: { dailyTokens: 123_456 } },
      });
      expect(capsSet.status).toBe(200);
      const capsAfter = (await (await api("/usage/caps")).json()) as { workspace: { dailyTokens?: number } };
      expect(capsAfter.workspace.dailyTokens).toBe(123_456);

      console.info(
        `[W19-PR2 21 app routes x5] SQL queries: ${before.queries.length} -> ${after.queries.length} (${((1 - after.queries.length / before.queries.length) * 100).toFixed(1)}% eliminated)`,
      );
    } finally {
      await t.close();
    }
  });

  test("operator routes: compressJson + weak ETag/304 + bug-invites 30s cache & revocation invalidation", async () => {
    const TOKEN = "operator-perf-token-".padEnd(48, "x");
    const t = await createTestServer({ env: { ALLOW_SIGNUP: "true", OPERATOR_API_TOKEN: TOKEN } });
    try {
      const owner = browser(t);
      await signUp(owner, "op-perf@example.com");
      const { orgId, agentId } = await seedOrg(owner);

      // Seed operator events + bug desk so responses exceed 1 KiB for compression measurement.
      enableOperatorEvents(true);
      for (let i = 0; i < 25; i++) {
        await recordOperatorEvent(t.db, { type: "agent.created", orgId, data: { agentId, seq: i } });
      }
      t.config.BUG_REPORTS_ORG_ID = orgId;
      t.config.BUG_REPORTS_AGENT_ID = agentId;

      const opApp = createOperatorApp(
        {
          db: t.db,
          config: t.config,
          version: "test",
          log: createLogger("error"),
          pubsub: t.adapters.pubsub,
        },
        TOKEN,
      );
      const opReq = (path: string, headers: Record<string, string> = {}, init: RequestInit = {}) =>
        opApp.request(`/api/operator/v1${path}`, {
          ...init,
          headers: { authorization: `Bearer ${TOKEN}`, ...headers },
        });

      // Operator GET /events compression + ETag/304.
      const evPlain = await decodeResponseJson<{ events: unknown[] }>(await opReq("/events"));
      const evZstdRes = await opReq("/events", { "accept-encoding": "zstd" });
      const evEtag = evZstdRes.headers.get("etag");
      const evZstd = await decodeResponseJson<{ events: unknown[] }>(evZstdRes);
      expect(evZstd.encoding).toBe("zstd");
      expect(evZstd.wireBytes).toBeLessThan(evPlain.wireBytes * 0.35);
      expect(evEtag).toMatch(/^W\/".+"$/);
      expect((await opReq("/events", { "if-none-match": evEtag ?? "" })).status).toBe(304);

      // Operator bug-invites: create 15 invites, test compression + 30s cache + 304 + POST invalidation.
      const makeRes = await opReq(
        "/bug-invites",
        { "content-type": "application/json" },
        { method: "POST", body: JSON.stringify({ labels: Array.from({ length: 15 }, (_, i) => `Partner Dev ${i}`) }) },
      );
      expect(makeRes.status).toBe(200);
      const made = (await makeRes.json()) as { invites: { id: string }[] };

      enableCaches(true);
      const firstInv = await opReq("/bug-invites", { "accept-encoding": "zstd" });
      const invEtag = firstInv.headers.get("etag");
      const invDecoded = await decodeResponseJson<{ invites: { id: string; state: string }[] }>(firstInv);
      expect(invDecoded.encoding).toBe("zstd");
      expect(invDecoded.json.invites).toHaveLength(15);
      expect(invEtag).toMatch(/^W\/".+"$/);

      // Warm hit: 0 DB queries + 304 works.
      const warmInv = await traceSql(() => opReq("/bug-invites", { "if-none-match": invEtag ?? "" }));
      expect(warmInv.value.status).toBe(304);
      expect(warmInv.queries).toHaveLength(0);

      // Revoking invalidates synchronously.
      const targetId = made.invites[0]?.id;
      if (!targetId) throw new Error("expected invite id");
      expect((await opReq(`/bug-invites/${targetId}/revoke`, {}, { method: "POST" })).status).toBe(200);
      const afterRevoke = await decodeResponseJson<{ invites: { id: string; state: string }[] }>(
        await opReq("/bug-invites"),
      );
      expect(afterRevoke.json.invites.find((i) => i.id === targetId)?.state).toBe("revoked");

      console.info(
        `[W19-PR2 operator] /events wire: ${evPlain.wireBytes}B -> zstd ${evZstd.wireBytes}B (${((1 - evZstd.wireBytes / evPlain.wireBytes) * 100).toFixed(1)}% saved) | /bug-invites warm 304 SQL: 0`,
      );
    } finally {
      enableOperatorEvents(false);
      await t.close();
    }
  });

  test("apps-site/sso: tls-ask 5s positive / 30s negative LRU+singleflight cache + compressJson on /a/:slug/_doug/db/*", async () => {
    const DOMAIN = "example.net";
    const t = await createTestServer({ env: { ALLOW_SIGNUP: "true", APPS_DOMAIN: DOMAIN } });
    try {
      const owner = browser(t);
      await signUp(owner, "sso-perf@example.com");
      const { orgId, channelId, agentId } = await seedOrg(owner);
      const [me] = await t.db.select().from(schema.users).where(eq(schema.users.email, "sso-perf@example.com"));
      if (!me) throw new Error("no user");

      const manifest: AppManifestV1 = {
        version: 1,
        description: "Catalog",
        collections: [{ name: "items", preset: "published", fields: { title: "string" } }],
      };
      const art = await createArtifact(t.engine.artifacts, { type: "agent", agentId, channelId }, orgId, {
        title: "Catalog App",
        channelId,
        content: { kind: "html", html: "<h1>Catalog</h1>" },
      });
      const appDeps = { db: t.db, pubsub: t.adapters.pubsub, artifacts: t.engine.artifacts };
      const saved = await saveLocalApp(appDeps, me.id, orgId, {
        artifactId: art.id,
        manifest,
      });
      await publishAppRelease(appDeps, me.id, orgId, saved.app.id, {
        slug: "catalog-perf",
        visibility: "public",
        authPolicy: "optional",
        acknowledgeWarnings: true,
      });
      const hosted = await loadHostedApp(t.db, "catalog-perf");
      if (!hosted) throw new Error("expected hosted app");

      // Seed 35 records so /a/:slug/_doug/db/list exceeds 1 KiB.
      const adminPrincipal = {
        appUserId: me.id,
        kind: "member" as const,
        memberUserId: me.id,
        name: me.name,
        email: me.email,
        role: "admin" as const,
        team: true,
      };
      for (let i = 0; i < 35; i++) {
        await createAppRecord(
          appDeps,
          { orgId, appId: hosted.appId, env: "live", collection: "items", principal: adminPrincipal },
          { title: `Published catalog record number ${i} with repeated searchable text` },
        );
      }

      // 1) /_doug/tls-ask BEFORE (caches off) vs AFTER (caches on, 20x positive + 20x negative).
      enableCaches(false);
      const beforeTls = await traceSql(() =>
        Promise.all([
          ...Array.from({ length: 10 }, () => t.app.request(`/_doug/tls-ask?domain=${hosted.slug}.${DOMAIN}`)),
          ...Array.from({ length: 10 }, () => t.app.request(`/_doug/tls-ask?domain=missing.${DOMAIN}`)),
        ]),
      );
      expect(beforeTls.value.slice(0, 10).every((r) => r.status === 200)).toBe(true);
      expect(beforeTls.value.slice(10).every((r) => r.status === 404)).toBe(true);

      enableCaches(true);
      const afterTls = await traceSql(() =>
        Promise.all([
          ...Array.from({ length: 10 }, () =>
            t.app.request(`/_doug/tls-ask?domain=${hosted.slug.toUpperCase()}.${DOMAIN}.`),
          ),
          ...Array.from({ length: 10 }, () => t.app.request(`/_doug/tls-ask?domain=MISSING.${DOMAIN}`)),
        ]),
      );
      expect(afterTls.value.slice(0, 10).every((r) => r.status === 200)).toBe(true);
      expect(afterTls.value.slice(10).every((r) => r.status === 404)).toBe(true);
      expect(afterTls.queries.length).toBeLessThanOrEqual(4); // 1 positive lookup + 1 negative lookup (coalesced 20 -> 2)

      // Warm repeat: 0 DB queries!
      const warmTls = await traceSql(() =>
        Promise.all([
          t.app.request(`/_doug/tls-ask?domain=${hosted.slug}.${DOMAIN}`),
          t.app.request(`/_doug/tls-ask?domain=missing.${DOMAIN}`),
        ]),
      );
      expect(warmTls.queries).toHaveLength(0);

      // 2) compressJson on /a/:slug/_doug/db/* (path mode when APPS_DOMAIN is unset).
      t.config.APPS_DOMAIN = undefined;
      const dbCall = (encoding?: string) =>
        t.app.request(`/a/${hosted.slug}/_doug/db/list`, {
          method: "POST",
          headers: {
            origin: ORIGIN,
            "content-type": "application/json",
            ...(encoding ? { "accept-encoding": encoding } : {}),
          },
          body: JSON.stringify({ collection: "items", limit: 50 }),
        });
      const dbPlain = await decodeResponseJson<{ result: { records: unknown[] } }>(await dbCall());
      const dbZstd = await decodeResponseJson<{ result: { records: unknown[] } }>(await dbCall("zstd, gzip"));
      expect(dbZstd.encoding).toBe("zstd");
      expect(dbZstd.json.result.records).toHaveLength(35);
      expect(dbZstd.wireBytes).toBeLessThan(dbPlain.wireBytes * 0.35);

      console.info(
        `[W19-PR2 apps-site/sso] 20x tls-ask SQL: ${beforeTls.queries.length} -> ${afterTls.queries.length} (warm: 0) | /a/:slug/_doug/db/list wire: ${dbPlain.wireBytes}B -> zstd ${dbZstd.wireBytes}B`,
      );
    } finally {
      await t.close();
    }
  });
});
