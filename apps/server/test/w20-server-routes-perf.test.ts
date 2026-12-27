import { afterEach, describe, expect, test } from "bun:test";
import {
  AgentMailRelayUnreachableError,
  ComposioRelayUnreachableError,
  createFakeZimMediaProxy,
  createMemoryPubSub,
  listenResumedTopic,
  type ZimMedia,
} from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  BudgetExceededError,
  CACHE_TOPIC,
  ConflictError,
  enableCaches,
  ForbiddenError,
  forgetHouseBalances,
  MachineOfflineError,
  MachinePausedError,
  MachineRequestError,
  MissingCredentialError,
  NotFoundError,
  PersonLimitError,
  TooManyError,
  UnauthorizedError,
  UsageCapExceededError,
  ValidationError,
} from "@dougbot/engine";
import { ProviderError } from "@dougbot/providers";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { routePath } from "hono/route";
import { domainErrorResponse, isExpectedError, routeOf } from "../src/http/errors";
import { createRouteCache, matchesIfNoneMatch, weakEtagFrom } from "../src/http/w20-route-cache";
import { createLogger } from "../src/logger";
import { createOperatorApp } from "../src/operator/app";
import { ScreenRefInput } from "../src/routes/app/screen-ref";
import {
  type Browser,
  browser,
  createTestServer,
  joinByInvitation,
  ORIGIN,
  seedOrg,
  signUp,
  type TestServer,
} from "./harness";

const servers: TestServer[] = [];

afterEach(async () => {
  enableCaches(false);
  forgetHouseBalances();
  for (const s of servers.splice(0)) await s.close();
});

async function makeServer(opts?: Parameters<typeof createTestServer>[0]) {
  const s = await createTestServer(opts);
  servers.push(s);
  return s;
}

describe("w20-route-cache unit semantics", () => {
  test("matchesIfNoneMatch follows RFC 9110 weak comparison", () => {
    expect(matchesIfNoneMatch(undefined, 'W/"abc"')).toBe(false);
    expect(matchesIfNoneMatch("*", 'W/"abc"')).toBe(true);
    expect(matchesIfNoneMatch('W/"abc"', 'W/"abc"')).toBe(true);
    expect(matchesIfNoneMatch('"abc"', 'W/"abc"')).toBe(true);
    expect(matchesIfNoneMatch('W/"abc"', '"abc"')).toBe(true);
    expect(matchesIfNoneMatch('W/"old", W/"abc", W/"other"', 'W/"abc"')).toBe(true);
    expect(matchesIfNoneMatch('W/"old", W/"other"', 'W/"abc"')).toBe(false);
    expect(weakEtagFrom("p", "hello")).toStartWith('W/"p-');
  });

  test("bounded LRU eviction, TTL expiration, and cachesEnabled gating", async () => {
    let clock = 1_000;
    let on = true;
    let loads = 0;
    const cache = createRouteCache<{ v: number }>({
      prefix: "t",
      ttlMs: 500,
      max: 2,
      now: () => clock,
      enabled: () => on,
    });

    await cache.getOrLoad("org1:a", async () => ({ v: ++loads }));
    await cache.getOrLoad("org1:b", async () => ({ v: ++loads }));
    // Touch org1:a so org1:b becomes least recently used.
    expect((await cache.getOrLoad("org1:a", async () => ({ v: ++loads }))).value).toEqual({ v: 1 });
    // Adding org1:c evicts org1:b, keeps org1:a.
    await cache.getOrLoad("org1:c", async () => ({ v: ++loads }));
    expect(cache.stats().entries).toBe(2);
    expect((await cache.getOrLoad("org1:a", async () => ({ v: ++loads }))).value).toEqual({ v: 1 });
    expect((await cache.getOrLoad("org1:b", async () => ({ v: ++loads }))).value).toEqual({ v: 4 });

    // Advancing clock past TTL expires cached entries.
    clock += 600;
    expect((await cache.getOrLoad("org1:b", async () => ({ v: ++loads }))).value).toEqual({ v: 5 });

    // Turning caches off bypasses LRU completely while still returning valid ETags.
    on = false;
    const r1 = await cache.getOrLoad("org1:b", async () => ({ v: ++loads }));
    const r2 = await cache.getOrLoad("org1:b", async () => ({ v: ++loads }));
    expect(r1.value).toEqual({ v: 6 });
    expect(r2.value).toEqual({ v: 7 });
    expect(r1.etag).not.toBe(r2.etag);
  });

  test("generation-guarded singleflight coalesces concurrent loads and discards stale loads after invalidation", async () => {
    const cache = createRouteCache<{ gen: number }>({
      prefix: "sf",
      ttlMs: 30_000,
      max: 64,
      enabled: () => true,
    });

    // 20 concurrent misses coalesce into 1 underlying load.
    const gate = Promise.withResolvers<{ gen: number }>();
    let calls = 0;
    const pending = Array.from({ length: 20 }, () =>
      cache.getOrLoad("orgA:u1", () => {
        calls++;
        return gate.promise;
      }),
    );
    gate.resolve({ gen: 1 });
    const results = await Promise.all(pending);
    expect(calls).toBe(1);
    expect(cache.stats().coalesced).toBe(19);
    for (const r of results) expect(r.value).toEqual({ gen: 1 });

    // Invalidation during an in-flight read prevents stale data from poisoning cache.
    cache.invalidate("orgA:u1");
    const staleGate = Promise.withResolvers<{ gen: number }>();
    const staleRead = cache.getOrLoad("orgA:u1", () => staleGate.promise);

    // A write invalidates the org while staleRead is still pending.
    cache.invalidateOrg("orgA");

    // A newer read starts fresh and populates the cache with gen: 2.
    const fresh = await cache.getOrLoad("orgA:u1", async () => ({ gen: 2 }));
    expect(fresh.value).toEqual({ gen: 2 });

    // Stale read finishes later; its caller gets gen: 1, but the cache MUST keep gen: 2.
    staleGate.resolve({ gen: 1 });
    expect((await staleRead).value).toEqual({ gen: 1 });
    expect((await cache.getOrLoad("orgA:u1", async () => ({ gen: 99 }))).value).toEqual({ gen: 2 });

    // Errors are never cached.
    cache.clear();
    let attempts = 0;
    await expect(
      cache.getOrLoad("orgA:err", async () => {
        attempts++;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    const recovered = await cache.getOrLoad("orgA:err", async () => {
      attempts++;
      return { gen: 3 };
    });
    expect(attempts).toBe(2);
    expect(recovered.value).toEqual({ gen: 3 });
  });

  test("pubsub invalidates on CACHE_TOPIC, listenResumedTopic, and custom onPublish", async () => {
    const pubsub = createMemoryPubSub();
    let version = 0;
    const cache = createRouteCache<{ v: number }>({
      prefix: "ps",
      ttlMs: 30_000,
      pubsub,
      enabled: () => true,
      onPublish: (topic, _event, target) => {
        if (topic === "custom:org1") target.invalidateOrg("org1");
      },
    });
    try {
      expect((await cache.getOrLoad("org1:u1", async () => ({ v: ++version }))).value).toEqual({ v: 1 });
      expect((await cache.getOrLoad("org2:u1", async () => ({ v: ++version }))).value).toEqual({ v: 2 });

      // Membership invalidation for org1 only drops org1, leaves org2 warm.
      await pubsub.publish(CACHE_TOPIC, {
        type: "cache.invalidate",
        cache: "membership",
        op: "delete",
        key: "org1:u1",
      });
      expect((await cache.getOrLoad("org1:u1", async () => ({ v: ++version }))).value).toEqual({ v: 3 });
      expect((await cache.getOrLoad("org2:u1", async () => ({ v: ++version }))).value).toEqual({ v: 2 });

      // Custom publish invalidates org1 only.
      await pubsub.publish("custom:org1", { type: "custom.changed" });
      expect((await cache.getOrLoad("org1:u1", async () => ({ v: ++version }))).value).toEqual({ v: 4 });
      expect((await cache.getOrLoad("org2:u1", async () => ({ v: ++version }))).value).toEqual({ v: 2 });

      // listenResumedTopic clears everything.
      await pubsub.publish(listenResumedTopic, { type: "listen.resumed" });
      expect((await cache.getOrLoad("org2:u1", async () => ({ v: ++version }))).value).toEqual({ v: 5 });
    } finally {
      cache.close();
    }
  });
});

describe("cached app routes: singleflight, 304 Not Modified, write invalidation, and user isolation", () => {
  test("warm hits, 20x concurrent singleflight, 304, and write invalidation across all cached routes", async () => {
    enableCaches(true);
    let balanceCalls = 0;
    const media = createFakeZimMediaProxy();
    const origGet = media.get.bind(media);
    let proxyGetCalls = 0;
    media.get = async (orgId: string) => {
      proxyGetCalls++;
      return origGet(orgId);
    };
    const zimMedia = {
      balance: async () => {
        balanceCalls++;
        return { balance: 250 };
      },
      chargeAi: async () => ({ credits: 1, unpaid: 0, balance: 249, repeated: false }),
      proxy: media,
    } as unknown as ZimMedia;

    const t = await makeServer({
      zimMedia,
      env: { ALLOW_SIGNUP: "true", HOUSE_AI_DEEPSEEK_KEY: "sk-house" },
    });
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, channelId } = await seedOrg(owner);
    const member = await joinByInvitation(t, owner, orgId, "member@example.com");
    const memberId = ((await (await member("/api/app/me")).json()) as { user: { id: string } }).user.id;
    const base = `/api/app/organizations/${orgId}`;

    // Instrument PGlite query counter.
    const client = (t.db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;
    const origQuery = client.query.bind(client);
    let sqlQueries = 0;
    client.query = (...args: unknown[]) => {
      sqlQueries++;
      return origQuery(...args);
    };

    const assertWarmAnd304 = async (url: string, who: Browser = owner) => {
      // Cold burst of 20 concurrent requests should coalesce into a single route load.
      const burst = await Promise.all(Array.from({ length: 20 }, () => who(url)));
      for (const r of burst) expect(r.status).toBe(200);
      const etag = burst[0]?.headers.get("etag") ?? "";
      expect(etag).toMatch(/^W\/"/);
      expect(burst[0]?.headers.get("cache-control")).toBe("private, no-cache");

      // Warm repeat: 0 SQL queries.
      sqlQueries = 0;
      const warm = await who(url);
      expect(warm.status).toBe(200);
      expect(warm.headers.get("etag")).toBe(etag);
      expect(sqlQueries).toBe(0);

      // Conditional GET with matching ETag: 304 Not Modified, empty body, 0 SQL queries.
      sqlQueries = 0;
      const notMod = await who(url, { headers: { "if-none-match": etag } });
      expect(notMod.status).toBe(304);
      expect(notMod.headers.get("etag")).toBe(etag);
      expect(notMod.headers.get("cache-control")).toBe("private, no-cache");
      expect(await notMod.text()).toBe("");
      expect(sqlQueries).toBe(0);
      return { etag, body: await warm.json() };
    };

    // 1. safety /blocks + PUT/DELETE invalidation
    const blocks0 = await assertWarmAnd304(`${base}/blocks`);
    expect(blocks0.etag).toBe('W/"blocks-0"');
    expect((await owner(`${base}/blocks/${memberId}`, { method: "PUT", json: {} })).status).toBe(204);
    const blocks1 = await owner(`${base}/blocks`, { headers: { "if-none-match": blocks0.etag } });
    expect(blocks1.status).toBe(200);
    expect(((await blocks1.json()) as { blocks: { userId: string }[] }).blocks.map((b) => b.userId)).toEqual([
      memberId,
    ]);
    expect((await owner(`${base}/blocks/${memberId}`, { method: "DELETE" })).status).toBe(204);
    expect(((await (await owner(`${base}/blocks`)).json()) as { blocks: unknown[] }).blocks).toEqual([]);

    // 2. house-ai + external wallet coalescing + PUT invalidation + per-user editable isolation
    balanceCalls = 0;
    const hai0 = await assertWarmAnd304(`${base}/house-ai`);
    expect(balanceCalls).toBe(1);
    const memberHai = (await (await member(`${base}/house-ai`)).json()) as { editable: boolean; on: boolean };
    expect(memberHai.editable).toBe(false);
    expect((await owner(`${base}/house-ai`, { method: "PUT", json: { on: true, monthlyCredits: 100 } })).status).toBe(
      200,
    );
    const hai1 = await owner(`${base}/house-ai`, { headers: { "if-none-match": hai0.etag } });
    expect(hai1.status).toBe(200);
    expect(await hai1.json()).toMatchObject({ on: true, monthlyCredits: 100 });
    // Member cache was also invalidated by org-wide PUT.
    expect(await (await member(`${base}/house-ai`)).json()).toMatchObject({ on: true, editable: false });

    // 3. fixed-ip + external proxy coalescing + PUT (c.req.valid("json")) & DELETE invalidation
    proxyGetCalls = 0;
    const fip0 = await assertWarmAnd304(`${base}/fixed-ip`);
    expect(proxyGetCalls).toBe(1);
    expect((await owner(`${base}/fixed-ip`, { method: "PUT", json: {} })).status).toBe(200);
    const fip1 = await owner(`${base}/fixed-ip`, { headers: { "if-none-match": fip0.etag } });
    expect(fip1.status).toBe(200);
    expect(await fip1.json()).toMatchObject({ on: true, status: "on" });
    expect((await owner(`${base}/fixed-ip`, { method: "DELETE" })).status).toBe(200);
    expect(await (await owner(`${base}/fixed-ip`)).json()).toMatchObject({ on: false, status: "off" });

    // 4. proactivity + PATCH invalidation
    const pro0 = await assertWarmAnd304(`${base}/me/proactivity`);
    expect((await owner(`${base}/me/proactivity`, { method: "PATCH", json: { enabled: false } })).status).toBe(200);
    const pro1 = await owner(`${base}/me/proactivity`, { headers: { "if-none-match": pro0.etag } });
    expect(pro1.status).toBe(200);
    expect(((await pro1.json()) as { prefs: { enabled: boolean } }).prefs.enabled).toBe(false);

    // 5. x-replies + POST/DELETE invalidation
    const xr0 = await assertWarmAnd304(`${base}/x-replies`);
    expect((await owner(`${base}/x-replies`, { method: "POST", json: {} })).status).toBe(200);
    const xr1 = await owner(`${base}/x-replies`, { headers: { "if-none-match": xr0.etag } });
    expect(xr1.status).toBe(200);
    expect(((await xr1.json()) as { agent: { id: string } | null }).agent).not.toBeNull();
    expect((await owner(`${base}/x-replies`, { method: "DELETE" })).status).toBe(200);
    expect(((await (await owner(`${base}/x-replies`)).json()) as { agent: unknown }).agent).toBeNull();

    // 6. team-week + PUT invalidation
    const tw0 = await assertWarmAnd304(`${base}/team-week`);
    expect((await owner(`${base}/team-week`, { method: "PUT", json: { day: 2, hour: 11 } })).status).toBe(200);
    const tw1 = await owner(`${base}/team-week`, { headers: { "if-none-match": tw0.etag } });
    expect(tw1.status).toBe(200);
    expect(await tw1.json()).toMatchObject({ day: 2, hour: 11 });

    // 7. common-instructions + PUT invalidation + per-user canEdit isolation
    const ci0 = await assertWarmAnd304(`${base}/common-instructions`);
    expect(await (await member(`${base}/common-instructions`)).json()).toEqual({ instructions: "", canEdit: false });
    expect(
      (await owner(`${base}/common-instructions`, { method: "PUT", json: { instructions: "Be crisp." } })).status,
    ).toBe(200);
    const ci1 = await owner(`${base}/common-instructions`, { headers: { "if-none-match": ci0.etag } });
    expect(ci1.status).toBe(200);
    expect(await ci1.json()).toEqual({ instructions: "Be crisp.", canEdit: true });
    expect(await (await member(`${base}/common-instructions`)).json()).toEqual({
      instructions: "Be crisp.",
      canEdit: false,
    });

    // 8. video-studio list & detail + POST invalidation
    const vsList0 = await assertWarmAnd304(`${base}/video-studio`);
    expect(vsList0.etag).toBe('W/"vsl-0"');
    const createdStudio = await owner(`${base}/video-studio`, {
      json: {
        brief: "Demo",
        aspect: "16:9",
        language: "en",
        preference: "economy",
        mode: "plan",
        remember: false,
        bible: "",
        sources: [],
        count: 1,
        client: "Acme",
      },
    });
    expect(createdStudio.status).toBe(200);
    const studioObj = (await createdStudio.json()) as { id: string; revision: number };
    const vsList1 = await owner(`${base}/video-studio`, { headers: { "if-none-match": vsList0.etag } });
    expect(vsList1.status).toBe(200);
    expect(((await vsList1.json()) as { id: string }[]).map((p) => p.id)).toEqual([studioObj.id]);
    const vsDetail0 = await assertWarmAnd304(`${base}/video-studio/${studioObj.id}`);
    expect(
      (
        await owner(`${base}/video-studio/${studioObj.id}`, {
          json: { revision: studioObj.revision, action: { kind: "stop" } },
        })
      ).status,
    ).toBe(200);
    const vsDetail1 = await owner(`${base}/video-studio/${studioObj.id}`, {
      headers: { "if-none-match": vsDetail0.etag },
    });
    expect(vsDetail1.status).toBe(200);
    expect(await vsDetail1.json()).toMatchObject({ stage: "stopped" });

    // 9. delivery-approvals + scroll-tests (upload a JPEG file first)
    const photo = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8, 0xff, 0xd9]);
    const form = new FormData();
    form.set("file", new File([photo], "piece.jpg", { type: "image/jpeg" }));
    form.set("channelId", channelId);
    const uploaded = await t.app.request(`${base}/artifacts/files`, {
      method: "POST",
      headers: { cookie: owner.cookie(), origin: ORIGIN },
      body: form,
    });
    expect(uploaded.status).toBe(201);
    const { id: artifactId } = (await uploaded.json()) as { id: string };

    const artApp0 = await assertWarmAnd304(`${base}/artifacts/${artifactId}/approvals`);
    const chDel0 = await assertWarmAnd304(`${base}/channels/${channelId}/approved-deliveries`);
    expect((await owner(`${base}/artifacts/${artifactId}/approvals/1`, { method: "PUT", json: {} })).status).toBe(200);
    const artApp1 = await owner(`${base}/artifacts/${artifactId}/approvals`, {
      headers: { "if-none-match": artApp0.etag },
    });
    expect(artApp1.status).toBe(200);
    expect(((await artApp1.json()) as { approvals: { version: number }[] }).approvals).toHaveLength(1);
    const chDel1 = await owner(`${base}/channels/${channelId}/approved-deliveries`, {
      headers: { "if-none-match": chDel0.etag },
    });
    expect(chDel1.status).toBe(200);
    expect(((await chDel1.json()) as { items: { artifactId: string }[] }).items.map((i) => i.artifactId)).toEqual([
      artifactId,
    ]);
    expect((await owner(`${base}/artifacts/${artifactId}/approvals/1`, { method: "DELETE", json: {} })).status).toBe(
      200,
    );
    expect(
      ((await (await owner(`${base}/channels/${channelId}/approved-deliveries`)).json()) as { items: unknown[] }).items,
    ).toEqual([]);

    // 10. scroll-tests authenticated caching + invalidation; public /f/api/:token keeps no-store
    const stList0 = await assertWarmAnd304(`${base}/artifacts/${artifactId}/scroll-tests`);
    const madeSt = await owner(`${base}/artifacts/${artifactId}/scroll-tests`, {
      json: { offer: "20% off", caption: "Hi" },
    });
    expect(madeSt.status).toBe(200);
    const { test: createdSt } = (await madeSt.json()) as { test: { id: string; url: string } };
    const token = createdSt.url.slice(createdSt.url.lastIndexOf("/f/") + 3);
    const pubFeed = await t.app.request(`/f/api/${token}`);
    expect(pubFeed.status).toBe(200);
    expect(pubFeed.headers.get("cache-control")).toBe("no-store");

    const stList1 = await owner(`${base}/artifacts/${artifactId}/scroll-tests`, {
      headers: { "if-none-match": stList0.etag },
    });
    expect(stList1.status).toBe(200);
    expect(((await stList1.json()) as { tests: { id: string }[] }).tests.map((x) => x.id)).toEqual([createdSt.id]);
    const stRes0 = await assertWarmAnd304(`${base}/scroll-tests/${createdSt.id}`);
    expect((await owner(`${base}/scroll-tests/${createdSt.id}`, { method: "DELETE" })).status).toBe(200);
    const stRes1 = await owner(`${base}/scroll-tests/${createdSt.id}`, {
      headers: { "if-none-match": stRes0.etag },
    });
    expect(stRes1.status).toBe(200);
    expect(((await stRes1.json()) as { test: { url: string | null } }).test.url).toBeNull();
  });

  test("when caches are disabled, direct DB mutations are immediately visible while ETag/304 still work", async () => {
    enableCaches(false);
    const t = await makeServer({ env: { ALLOW_SIGNUP: "true" } });
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId } = await seedOrg(owner);
    const url = `/api/app/organizations/${orgId}/common-instructions`;

    const r1 = await owner(url);
    expect(r1.status).toBe(200);
    const etag1 = r1.headers.get("etag") ?? "";
    expect(etag1).toStartWith('W/"');
    expect((await owner(url, { headers: { "if-none-match": etag1 } })).status).toBe(304);

    // Direct DB write (bypassing HTTP PUT) must be seen immediately because cachesEnabled() is false.
    await t.db
      .insert(schema.organizationSettings)
      .values({ orgId, commonInstructions: "Direct SQL rule" })
      .onConflictDoUpdate({
        target: schema.organizationSettings.orgId,
        set: { commonInstructions: "Direct SQL rule" },
      });
    const r2 = await owner(url, { headers: { "if-none-match": etag1 } });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ instructions: "Direct SQL rule", canEdit: true });
  });
});

describe("parallel DB waterfalls (send-checks & jev-relay) and screen-ref cold import", () => {
  test("send-checks promise-check preserves 403 for non-members even with invalid timezone and runs checks concurrently", async () => {
    const t = await makeServer({ env: { ALLOW_SIGNUP: "true" } });
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId } = await seedOrg(owner);
    const outsider = browser(t);
    await signUp(outsider, "outsider@example.com");
    const path = `/api/app/organizations/${orgId}/promise-check`;

    // Non-member with invalid timezone MUST still receive 403 (zero leakage of validation or data).
    const refused = await outsider(path, { json: { day: "2026-12-18", timezone: "Mars/Olympus" } });
    expect(refused.status).toBe(403);
    // Member with invalid timezone gets 400.
    const badTz = await owner(path, { json: { day: "2026-12-18", timezone: "Mars/Olympus" } });
    expect(badTz.status).toBe(400);

    // Verify getMembership and checkPromise overlap in flight (max concurrent SQL queries >= 2).
    await owner(path, { json: { day: "2026-12-18", time: "15:00", timezone: "UTC" } });
    const client = (t.db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;
    const origQuery = client.query.bind(client);
    let inFlight = 0;
    let maxInFlight = 0;
    client.query = async (...args: unknown[]) => {
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await Bun.sleep(5);
        return await origQuery(...args);
      } finally {
        inFlight--;
      }
    };
    const ok = await owner(path, { json: { day: "2026-12-18", time: "15:00", timezone: "UTC" } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ conflict: null, alternative: null });
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
  });

  test("jev-relay trial and grant keep 404 when unserved and work identically when served", async () => {
    const off = await makeServer({ env: { ALLOW_SIGNUP: "true" } });
    const offUser = browser(off);
    await signUp(offUser, "u@example.com");
    expect((await offUser("/api/app/jev-relay/trial")).status).toBe(404);
    expect(
      (
        await offUser("/api/app/jev-relay/grant", {
          json: {
            return: "http://casa.local:3000/api/app/jev/trial/callback",
            state: "s".repeat(43),
            codeChallenge: "c".repeat(43),
          },
        })
      ).status,
    ).toBe(404);

    const on = await makeServer({
      env: { ALLOW_SIGNUP: "true", JEV_RELAY_SERVE: "true", TYPESAFE_API_KEY: "ts_live_test" },
    });
    const onUser = browser(on);
    await signUp(onUser, "owner@example.com");
    await on.db.update(schema.users).set({ emailVerified: true }).where(eq(schema.users.email, "owner@example.com"));
    expect(await (await onUser("/api/app/jev-relay/trial")).json()).toEqual({ trial: null, days: 7 });
    const granted = await onUser("/api/app/jev-relay/grant", {
      json: {
        return: "http://casa.local:3000/api/app/jev/trial/callback",
        state: "s".repeat(43),
        codeChallenge: "c".repeat(43),
      },
    });
    expect(granted.status).toBe(200);
    expect(await granted.json()).toMatchObject({
      redirect: expect.stringContaining("http://casa.local:3000/api/app/jev/trial/callback?ticket="),
    });
  });

  test("screen-ref imports SCREEN_LIMITS from @dougbot/ui/screen-ref without @dougbot/engine", async () => {
    const src = await Bun.file(new URL("../src/routes/app/screen-ref.ts", import.meta.url)).text();
    expect(src).toContain('@dougbot/ui/screen-ref"');
    expect(src).not.toContain("@dougbot/engine");
    expect(ScreenRefInput.safeParse({ app: "Chrome", rect: { x: 0, y: 0, width: 100, height: 50 } }).success).toBe(
      true,
    );
    expect(ScreenRefInput.safeParse({ app: "" }).success).toBe(false);
  });
});

describe("http/errors.ts parity", () => {
  test("isExpectedError matches domainErrorResponse across all error classes and non-errors", async () => {
    const app = new Hono();
    let ctx!: Parameters<typeof domainErrorResponse>[1];
    app.get("/probe", (c) => {
      ctx = c;
      return c.text("ok");
    });
    await app.request("/probe");

    const cases: unknown[] = [
      new UnauthorizedError(),
      new ForbiddenError(),
      new NotFoundError(),
      new ConflictError("conflict"),
      new ValidationError("bad"),
      new TooManyError("slow down"),
      new BudgetExceededError("agent-1", 100, 100),
      new PersonLimitError("user-1", 100, 100),
      new UsageCapExceededError("cap-1", "workspace", null, "day", "usd", 10, 10, "2026-12-28T00:00:00Z"),
      new ProviderError("rate limited", true, 429),
      new ComposioRelayUnreachableError("down"),
      new AgentMailRelayUnreachableError("down"),
      new MissingCredentialError("Missing credential for openai"),
      new MachineOfflineError("Mac", "connected"),
      new MachinePausedError("Mac", "2026-12-28T00:00:00Z"),
      new MachineRequestError("timeout", "timed out"),
      new HTTPException(400, { message: "bad json" }),
      new HTTPException(413, { message: "too big" }),
      new HTTPException(500, { message: "server error" }),
      new HTTPException(503, { message: "unavailable" }),
      new Error("unexpected"),
      new TypeError("bug"),
      null,
      undefined,
      "string error",
      { status: 400 },
    ];

    for (const err of cases) {
      const mapped = domainErrorResponse(err, ctx) !== null;
      expect(isExpectedError(err)).toBe(mapped);
    }
  });

  test("routeOf matches routePath fallback when no concrete non-wildcard route matched", async () => {
    const app = new Hono();
    const observed: Array<{ path: string; got: string; fallback: string }> = [];
    app.use("*", async (c, next) => {
      await next();
      observed.push({ path: c.req.path, got: routeOf(c), fallback: routePath(c) });
    });
    app.get("/api/orgs/:orgId/items", (c) => c.text("ok"));

    await app.request("/api/orgs/123/items");
    await app.request("/api/missing");

    expect(observed[0]).toEqual({
      path: "/api/orgs/123/items",
      got: "/api/orgs/:orgId/items",
      fallback: observed[0]?.fallback ?? "",
    });
    expect(observed[1]?.got).toBe(observed[1]?.fallback);
  });
});

describe("operator bulk list routes compressJson", () => {
  test("access, machines, and claude-auth routes compress with zstd/gzip and round-trip cleanly", async () => {
    const TOKEN = "operator-compress-token-".padEnd(48, "x");
    const t = await makeServer({
      env: { ALLOW_SIGNUP: "true", OPERATOR_API_TOKEN: TOKEN, MACHINE_PROVISIONING: "external" },
    });
    const soon = new Date(Date.now() + 86_400_000);
    const [org] = await t.db.insert(schema.organizations).values({ name: "Compress Org" }).returning();
    const orgId = org?.id ?? "";

    // Seed enough rows to exceed COMPRESS_MIN_BYTES (1024 B) on every compressed operator endpoint.
    await t.db.insert(schema.earlyAccessInvitations).values(
      Array.from({ length: 40 }, (_, i) => ({
        email: `invite-${String(i).padStart(3, "0")}@example.com`,
        tokenHash: `tok-${i}`,
        sentAt: new Date(),
        expiresAt: soon,
      })),
    );
    await t.db.insert(schema.waitlistEntries).values(
      Array.from({ length: 40 }, (_, i) => ({
        email: `wait-${String(i).padStart(3, "0")}@example.com`,
        confirmedAt: new Date(),
        confirmTokenHash: `wait-${i}`,
      })),
    );
    const extraOrgs = await t.db
      .insert(schema.organizations)
      .values(Array.from({ length: 40 }, (_, i) => ({ name: `Req Org ${String(i).padStart(3, "0")}` })))
      .returning({ id: schema.organizations.id });
    const machines = await t.db
      .insert(schema.machines)
      .values(
        Array.from({ length: 8 }, (_, i) => ({
          orgId,
          name: `Runner Machine ${i} with descriptive name`,
          runnerVersion: "1.2.3",
          protocol: 50,
          executors: { mode: "system" as const, claudeLoginMethods: ["setup_token" as const] },
        })),
      )
      .returning({ id: schema.machines.id });
    const machineId = machines[0]?.id ?? "";
    await t.db.insert(schema.machineAccounts).values(
      Array.from({ length: 10 }, (_, i) => ({
        id: crypto.randomUUID(),
        orgId,
        machineId,
        kind: "claude_code",
        label: `Account ${i}`,
        email: `acc-${i}@example.com`,
        status: "active",
        authMethod: "setup_token",
      })),
    );

    const opApp = createOperatorApp(
      {
        db: t.db,
        config: { ...t.config, MACHINE_PROVISIONING: "external" },
        version: "test",
        log: createLogger("error"),
      },
      TOKEN,
    );
    // Populate claude-auth orgIds list so GET /claude-auth exceeds 1024 bytes.
    const setPolicy = await opApp.request("/api/operator/v1/claude-auth", {
      method: "PUT",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ method: "cli_login", rollout: "selected", orgIds: extraOrgs.map((o) => o.id) }),
    });
    expect(setPolicy.status).toBe(200);

    const endpoints = [
      "/early-access/invitations?limit=200",
      "/waitlist/next?limit=200",
      "/machine-requests?limit=200",
      `/orgs/${orgId}/machines`,
      `/machines/${machineId}`,
      "/claude-auth",
      `/orgs/${orgId}/claude-auth`,
    ];

    for (const path of endpoints) {
      const plain = await opApp.request(`/api/operator/v1${path}`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(plain.status).toBe(200);
      expect(plain.headers.get("content-encoding")).toBeNull();
      const plainBytes = new Uint8Array(await plain.arrayBuffer());
      expect(plainBytes.byteLength).toBeGreaterThanOrEqual(1024);
      const plainJson = JSON.parse(new TextDecoder().decode(plainBytes));

      const zstdRes = await opApp.request(`/api/operator/v1${path}`, {
        headers: { authorization: `Bearer ${TOKEN}`, "accept-encoding": "zstd" },
      });
      expect(zstdRes.status).toBe(200);
      expect(zstdRes.headers.get("content-encoding")).toBe("zstd");
      expect(zstdRes.headers.get("vary")).toContain("Accept-Encoding");
      const zstdBytes = new Uint8Array(await zstdRes.arrayBuffer());
      expect(zstdBytes.byteLength).toBeLessThan(plainBytes.byteLength);
      expect(JSON.parse(new TextDecoder().decode(Bun.zstdDecompressSync(zstdBytes)))).toEqual(plainJson);

      const gzipRes = await opApp.request(`/api/operator/v1${path}`, {
        headers: { authorization: `Bearer ${TOKEN}`, "accept-encoding": "gzip" },
      });
      expect(gzipRes.status).toBe(200);
      expect(gzipRes.headers.get("content-encoding")).toBe("gzip");
      const gzipBytes = new Uint8Array(await gzipRes.arrayBuffer());
      expect(gzipBytes.byteLength).toBeLessThan(plainBytes.byteLength);
      expect(JSON.parse(new TextDecoder().decode(Bun.gunzipSync(gzipBytes)))).toEqual(plainJson);
    }
  });
});
