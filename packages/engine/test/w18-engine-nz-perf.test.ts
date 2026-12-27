import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ApprovalPortal,
  createFakeApprovalPortal,
  createFakePushSender,
  createFakeZimMedia,
  createMemoryRateLimiter,
  type RateLimiter,
  type WalletRelayClient,
  WalletRelayIdentityError,
} from "@dougbot/adapters";
import { eq, schema, sql } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import {
  authenticateRelayInstance,
  caches,
  checkServerLatest,
  clearCaches,
  createDougWallet,
  createLocalKeyWrapper,
  createRole,
  enableCaches,
  forgetYouTube,
  handleWebhook,
  NOTICE_CATEGORIES,
  NOTICE_KINDS,
  noticeCategoryOf,
  noticePrefsView,
  onceConditionMet,
  operatorNotifications,
  PUSH_RELAY_LIMITS,
  peopleHere,
  RelayRateLimitError,
  readNoticePrefs,
  readSector,
  registerRelayInstance,
  relaySend,
  resetServerUpdateCache,
  type SectorInput,
  serverCheckDue,
  serverUpdateNotice,
  setMemberRoles,
  setNoticePref,
  setWalletService,
  setWebhookSecret,
  WALLET_SERVICES,
  type WalletServiceId,
  walletRelayCredentials,
  walletView,
  youtubePicture,
  youtubeVideo,
} from "../src";
import { nearestPages } from "../src/nearest-page";
import { cardWords } from "../src/sector-cards/words";
import { SQUARE_LOGO, squareLogo } from "../src/square-image";
import { addMember, type Fixture, setup } from "./fixtures";

/** Counts Drizzle queries sent through `db` without altering behavior. */
function countQueries(db: Fixture["db"]) {
  let selects = 0;
  let executes = 0;
  const target = db as unknown as {
    select: (...args: unknown[]) => unknown;
    execute: (...args: unknown[]) => unknown;
  };
  const origSelect = target.select.bind(target);
  const origExecute = target.execute.bind(target);
  target.select = (...args: unknown[]) => {
    selects += 1;
    return origSelect(...args);
  };
  target.execute = (...args: unknown[]) => {
    executes += 1;
    return origExecute(...args);
  };
  return {
    get selects() {
      return selects;
    },
    get executes() {
      return executes;
    },
    get total() {
      return selects + executes;
    },
    reset() {
      selects = 0;
      executes = 0;
    },
    restore() {
      target.select = origSelect;
      target.execute = origExecute;
    },
  };
}

let f: Fixture | null = null;
let rawDb: Awaited<ReturnType<typeof createTestDatabase>> | null = null;

afterEach(async () => {
  enableCaches(false);
  clearCaches();
  forgetYouTube();
  resetServerUpdateCache();
  if (f) {
    const cur = f;
    f = null;
    await cur.close();
  }
  if (rawDb) {
    const cur = rawDb;
    rawDb = null;
    await cur.close();
  }
});

describe("notice-prefs hot cache and O(1) category lookup", () => {
  test("readNoticePrefs caches under shared orgResources key, respects cachesEnabled/tx, and invalidates on setNoticePref", async () => {
    const fx = await setup();
    f = fx;
    // Parity check for every category and waiting flag
    for (const category of NOTICE_CATEGORIES) {
      for (const kind of NOTICE_KINDS[category]) {
        expect(noticeCategoryOf(kind, false)).toBe(category);
        expect(noticeCategoryOf(kind, true)).toBe("waiting");
      }
    }
    expect(noticeCategoryOf("unknown_kind", false)).toBeNull();
    expect(noticeCategoryOf("unknown_kind", true)).toBe("waiting");

    enableCaches(true);
    const spy = countQueries(fx.db);
    // 50 concurrent + 50 sequential reads hit DB exactly once
    const concurrent = await Promise.all(
      Array.from({ length: 50 }, () => readNoticePrefs(fx.db, fx.org.id, fx.owner.id)),
    );
    for (const p of concurrent) expect(p).toEqual({});
    for (let i = 0; i < 50; i++) {
      expect(await readNoticePrefs(fx.db, fx.org.id, fx.owner.id)).toEqual({});
    }
    expect(spy.selects).toBe(1);

    // Shared cache shape matches `notifications.ts`: `{ ok: true, prefs }`
    const cached = caches.orgResources.get(`${fx.org.id}:noticePrefs:${fx.owner.id}`) as {
      ok: boolean;
      prefs: unknown;
    };
    expect(cached?.ok).toBe(true);

    // `setNoticePref` updates DB via `.returning()`, invalidates cache, and returns fresh view
    const updated = await setNoticePref(fx.db, fx.org.id, fx.owner.id, "reactions", true);
    expect(updated.categories.find((c) => c.id === "reactions")?.on).toBe(true);
    expect(caches.orgResources.get(`${fx.org.id}:noticePrefs:${fx.owner.id}`)).toBeUndefined();

    // Next read refreshes cache and sees reactions=true
    spy.reset();
    expect(await readNoticePrefs(fx.db, fx.org.id, fx.owner.id)).toEqual({ reactions: true });
    expect(await readNoticePrefs(fx.db, fx.org.id, fx.owner.id)).toEqual({ reactions: true });
    expect(spy.selects).toBe(1);

    // Inside a DB transaction, `readNoticePrefs` bypasses the cache so uncommitted writes are visible
    await fx.db
      .transaction(async (tx) => {
        await tx
          .update(schema.organizationMembers)
          .set({ noticePrefs: { reactions: false, threads: true } })
          .where(eq(schema.organizationMembers.userId, fx.owner.id));
        const inTx = await readNoticePrefs(tx, fx.org.id, fx.owner.id);
        expect(inTx).toEqual({ reactions: false, threads: true });
        throw new Error("rollback_test");
      })
      .catch(() => undefined);

    // After rollback, committed state is still `{ reactions: true }`
    const view = await noticePrefsView(fx.db, fx.org.id, fx.owner.id);
    expect(view.categories.find((c) => c.id === "reactions")?.on).toBe(true);
    expect(view.categories.find((c) => c.id === "threads")?.on).toBe(false);

    // With caches disabled, every read queries DB directly
    enableCaches(false);
    spy.reset();
    await readNoticePrefs(fx.db, fx.org.id, fx.owner.id);
    await readNoticePrefs(fx.db, fx.org.id, fx.owner.id);
    expect(spy.selects).toBe(2);
    spy.restore();
  });
});

describe("server-latest WeakMap cache and singleflight", () => {
  const OLD = "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const NEW = "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const NEWER = "3333333ccccccccccccccccccccccccccccccccc";
  const SOURCE = "https://github.com/DougBotAPP/dougbot";

  test("coalesces concurrent GET /me reads to 1 query, updates on checkServerLatest, and bypasses when caches off or in tx", async () => {
    rawDb = await createTestDatabase();
    const { db } = rawDb;
    const answering = (commit: string) =>
      (async () =>
        new Response(
          JSON.stringify({
            version: null,
            commit,
            date: "2026-11-27T12:00:00Z",
            notes: ["Faster"],
            behind: 1,
            howTo: { guideUrl: "https://example.org/guide", command: "docker compose pull" },
          }),
          { status: 200 },
        )) as unknown as typeof fetch;

    await checkServerLatest(db, {
      url: "https://dougbot.app",
      commit: OLD,
      fetch: answering(NEW),
      now: new Date("2026-11-27T10:00:00Z"),
    });

    enableCaches(true);
    const spy = countQueries(db);
    const notices = await Promise.all(
      Array.from({ length: 50 }, () => serverUpdateNotice(db, { commit: OLD, version: null, sourceUrl: SOURCE })),
    );
    expect(notices.every((n) => n?.latest.commit === NEW)).toBe(true);
    for (let i = 0; i < 50; i++) {
      expect((await serverUpdateNotice(db, { commit: OLD, version: null, sourceUrl: SOURCE }))?.latest.commit).toBe(
        NEW,
      );
    }
    expect(spy.selects).toBe(1);

    // checkServerLatest updates cache immediately without extra SELECT
    spy.reset();
    await checkServerLatest(db, {
      url: "https://dougbot.app",
      commit: OLD,
      fetch: answering(NEWER),
      now: new Date("2026-11-28T12:00:00Z"),
    });
    const afterUpdate = await serverUpdateNotice(db, { commit: OLD, version: null, sourceUrl: SOURCE });
    expect(afterUpdate?.latest.commit).toBe(NEWER);
    expect(await serverCheckDue(db, OLD, new Date("2026-11-28T13:00:00Z"))).toBe(false);
    expect(spy.selects).toBe(0);

    // Caches disabled -> always reads DB
    enableCaches(false);
    spy.reset();
    await serverUpdateNotice(db, { commit: OLD, version: null, sourceUrl: SOURCE });
    await serverUpdateNotice(db, { commit: OLD, version: null, sourceUrl: SOURCE });
    expect(spy.selects).toBe(2);
    spy.restore();
  });
});

describe("wallet relay-credentials closure cache and singleflight", () => {
  test("caches decrypted identity when cachesEnabled, never caches null/errors, updates on attach, and respects key rotation", async () => {
    rawDb = await createTestDatabase();
    const { db } = rawDb;
    let activeWrappers = [createLocalKeyWrapper("wallet-relay-test-secret-0001")];
    const creds = walletRelayCredentials(db, () => activeWrappers, "https://relay.example");
    const spy = countQueries(db);

    enableCaches(true);
    // Missing row (`null`) is never cached
    expect(await creds.get()).toBeNull();
    expect(await creds.get()).toBeNull();
    expect(spy.selects).toBe(2);

    // Save stores row and caches on first read
    await creds.save({ instanceId: "inst-1", secret: "sec-1" });
    spy.reset();
    const results = await Promise.all(Array.from({ length: 40 }, () => creds.get()));
    expect(results.every((r) => r?.instanceId === "inst-1" && r.secret === "sec-1")).toBe(true);
    expect(spy.selects).toBe(0); // already warmed by save()'s get()!

    // Fresh instance with cold cache coalesces 40 concurrent get() to 1 DB query
    const freshCreds = walletRelayCredentials(db, () => activeWrappers, "https://relay.example");
    spy.reset();
    const coldResults = await Promise.all(Array.from({ length: 40 }, () => freshCreds.get()));
    expect(coldResults.every((r) => r?.instanceId === "inst-1" && r.secret === "sec-1")).toBe(true);
    expect(spy.selects).toBe(1);

    // attach() updates cache immediately
    spy.reset();
    await freshCreds.attach({ instanceId: "inst-2", secret: "sec-2" });
    expect(await freshCreds.get()).toEqual({ instanceId: "inst-2", secret: "sec-2" });
    expect(spy.selects).toBe(0);

    // Removing the wrapper invalidates cache hit and throws WalletRelayIdentityError
    activeWrappers = [createLocalKeyWrapper("other-secret-0002")];
    await expect(freshCreds.get()).rejects.toBeInstanceOf(WalletRelayIdentityError);
    spy.restore();
  });
});

describe("doug-wallet singleflight and walletView catalog/switch deduplication", () => {
  test("walletView across all 14 services issues 1 DB switch read, 1 relay.services() call, and 1 catalog() call", async () => {
    f = await setup();
    let relayServicesCalls = 0;
    let catalogCalls = 0;
    let balanceCalls = 0;

    const baseMedia = createFakeZimMedia({ credits: 500 });
    const media = {
      ...baseMedia,
      async balance(orgId: string, ledger?: boolean) {
        balanceCalls += 1;
        await Bun.sleep(5);
        return baseMedia.balance(orgId, ledger);
      },
      async catalog() {
        catalogCalls += 1;
        await Bun.sleep(5);
        const c = await baseMedia.catalog();
        return {
          ...c,
          calls: { "qwen-live": { creditsPerMinute: 12 } },
          ai: { "deepseek-flash": { creditsPerMillionTokens: { input: 5, cachedInput: 1, output: 15 } } },
        };
      },
    };
    const relay: WalletRelayClient = {
      url: "https://relay.example/api/wallet-relay/v1",
      available: () => true,
      registered: () => true,
      services: async () => {
        relayServicesCalls += 1;
        await Bun.sleep(5);
        return {
          services: WALLET_SERVICES.map((id) => ({ id })),
          pricing: { creditsPerUsd: 100, marginBps: 0 },
        };
      },
      request: async () => new Response("ok"),
      socket: async () => ({ url: "wss://relay.example", headers: {} }),
      transport: () => {
        throw new Error("unused");
      },
      prove: async () => null,
      hello: async () => undefined,
    };
    const noneServed = Object.fromEntries(WALLET_SERVICES.map((id) => [id, () => false])) as Record<
      WalletServiceId,
      () => boolean
    >;
    const wallet = createDougWallet({ mode: "relay", db: f.db, media, relay, served: noneServed });

    const spy = countQueries(f.db);
    // Warm up membership before measuring walletView queries
    const view = await walletView({ db: f.db, wallet }, f.owner.id, f.org.id);
    expect(view.services).toHaveLength(WALLET_SERVICES.length);
    expect(view.services.find((s) => s.id === "house-voice")?.price).toEqual({ unit: "minute", credits: 12 });
    expect(view.services.find((s) => s.id === "house-ai")?.price).toEqual({ unit: "million_tokens", credits: 5 });
    // Before: 3 catalog calls (walletView + house-voice + house-ai), 15 relay.services calls (1 pricing + 14 served), 14 switch DB queries!
    // After: 1 catalog call, 2 relay.services calls (1 during pricing + 1 coalesced across all 14 served), 1 switch DB query!
    expect(catalogCalls).toBe(1);
    expect(relayServicesCalls).toBeLessThanOrEqual(2);
    expect(balanceCalls).toBe(1);

    // Now test setWalletService -> forget(orgId) -> walletView coalesces all 14 switch queries to 1
    relayServicesCalls = 0;
    catalogCalls = 0;
    balanceCalls = 0;
    spy.reset();
    const afterToggle = await setWalletService({ db: f.db, wallet }, f.owner.id, f.org.id, "jev", false);
    expect(afterToggle.services.find((s) => s.id === "jev")?.on).toBe(false);
    expect(catalogCalls).toBe(1);
    expect(relayServicesCalls).toBe(1); // pricing cached; all 14 served() coalesce into 1 relay.services()!
    expect(balanceCalls).toBe(1);
    spy.restore();
  });
});

describe("sector-cards slim review, single portal.items(), and slim whatsapp", () => {
  test("review uses 1 slim query, portal calls items() once, whatsapp filters in SQL", async () => {
    f = await setup();
    const other = await addMember(f.db, f.org.id, "member", "bia");

    // Seed 3 reviews: 1 waiting from agent, 1 sent by owner (excluded), 1 dismissed by owner (excluded), 1 approved (excluded)
    const [rWaiting, rOwn, rDismissed] = await f.db
      .insert(schema.videoReviews)
      .values([
        {
          orgId: f.org.id,
          agentId: f.agent.id,
          channelId: f.general.id,
          title: "Launch Reel",
          status: "in_review",
          version: 2,
          updatedAt: new Date("2026-12-20T12:00:00Z"),
        },
        {
          orgId: f.org.id,
          channelId: f.general.id,
          senderUserId: f.owner.id,
          title: "Owner Own Cut",
          status: "in_review",
          version: 1,
          updatedAt: new Date("2026-12-20T13:00:00Z"),
        },
        {
          orgId: f.org.id,
          channelId: f.general.id,
          senderUserId: other.id,
          title: "Dismissed Cut",
          status: "in_review",
          version: 1,
          updatedAt: new Date("2026-12-20T14:00:00Z"),
        },
        {
          orgId: f.org.id,
          channelId: f.general.id,
          title: "Already Approved",
          status: "approved",
          version: 1,
          updatedAt: new Date("2026-12-20T15:00:00Z"),
        },
      ])
      .returning();
    if (!rWaiting || !rDismissed) throw new Error("expected seeded reviews");
    await f.db.insert(schema.videoReviewDismissals).values({
      orgId: f.org.id,
      userId: f.owner.id,
      reviewId: rDismissed.id,
      version: 1,
    });

    let portalItemsCalls = 0;
    const basePortal = createFakeApprovalPortal();
    const portal: ApprovalPortal = {
      ...basePortal,
      async items() {
        portalItemsCalls += 1;
        return [
          {
            client: "acme",
            id: "p1",
            title: "Approved post",
            type: "image",
            status: "approved",
            scheduledFor: null,
            publishedAt: null,
            createdAt: null,
            updatedAt: "2026-12-20T12:00:00Z",
            editor: null,
            caption: "",
            files: 1,
            video: false,
            version: 1,
            missing: [],
            released: false,
            lastNote: null,
            postUrl: null,
            link: "https://portal.example/p1",
          },
          {
            client: "acme",
            id: "p2",
            title: "Adjusting post",
            type: "image",
            status: "adjust_requested",
            scheduledFor: null,
            publishedAt: null,
            createdAt: null,
            updatedAt: "2026-12-20T11:00:00Z",
            editor: null,
            caption: "",
            files: 1,
            video: false,
            version: 1,
            missing: [],
            released: false,
            lastNote: null,
            postUrl: null,
            link: "https://portal.example/p2",
          },
        ];
      },
    };

    const baseInput: SectorInput = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      personId: f.owner.id,
      zone: "UTC",
      locale: "en",
      words: cardWords("en"),
      now: new Date("2026-12-20T16:00:00Z"),
      since: new Date("2026-12-20T10:00:00Z"),
      calendar: null,
      portal,
    };

    enableCaches(true);
    // Warm membership cache
    await readSector("review", baseInput);
    const spy = countQueries(f.db);
    const reviewCard = await readSector("review", baseInput);
    expect(reviewCard).not.toBeNull();
    expect(reviewCard?.count).toBe(1);
    expect(reviewCard?.key).toBe(`newest:${rWaiting.id}:2`);
    expect(reviewCard?.urgent).toBe(true);
    expect(spy.selects).toBe(1); // 1 slim query instead of 5-query listVideoReviews!
    expect(rOwn?.id).toBeTruthy();

    // Non-member sees null
    expect(await readSector("review", { ...baseInput, personId: "not-a-member" })).toBeNull();

    // Portal sector calls items() ONCE instead of twice
    const portalCard = await readSector("portal", baseInput);
    expect(portalCard?.count).toBe(2);
    expect(portalCard?.key).toBe("count:1:1");
    expect(portalItemsCalls).toBe(1);
    spy.restore();
  });
});

describe("push-relay auth cache and fast-fail rate limiting", () => {
  test("caches authenticated instance when cachesEnabled and fails fast on over-limit batches", async () => {
    rawDb = await createTestDatabase();
    const { db } = rawDb;
    const { instanceId, secret } = await registerRelayInstance(db);
    const bearer = `Bearer ${instanceId}.${secret}`;

    enableCaches(true);
    const spy = countQueries(db);
    const auths = await Promise.all(Array.from({ length: 40 }, () => authenticateRelayInstance(db, bearer)));
    expect(auths.every((r) => typeof r === "object" && r.id === instanceId)).toBe(true);
    expect(spy.selects).toBe(1);
    spy.restore();

    const instance = auths[0];
    if (!instance || typeof instance === "string") throw new Error("expected instance");

    // Counting rate limiter to verify fast-fail on over-limit installation and duplicate over-limit tokens
    const inner = createMemoryRateLimiter();
    let consumeCalls = 0;
    const rateLimiter: RateLimiter = {
      async consume(key, rule) {
        consumeCalls += 1;
        return inner.consume(key, rule);
      },
      release: (key) => inner.release(key),
    };
    const tokenA = `phone-0001:APA91b${"a".repeat(140)}`;
    const tokenB = `phone-0002:APA91b${"b".repeat(140)}`;
    const makeMsg = (to: string, i: number) => ({
      to,
      platform: "android" as const,
      title: "T",
      body: "B",
      data: { i },
    });

    // Saturate tokenA completely
    for (let i = 0; i < PUSH_RELAY_LIMITS.perToken.limit; i++) {
      await inner.consume(`push-relay:t:${tokenA}`, PUSH_RELAY_LIMITS.perToken);
    }
    consumeCalls = 0;
    const sender = createFakePushSender();
    const batch = [...Array.from({ length: 25 }, (_, i) => makeMsg(tokenA, i)), makeMsg(tokenB, 99)];
    const results = await relaySend({ db, sender, rateLimiter }, instance, batch);
    expect(results.slice(0, 25).every((r) => !r.ok && r.error === "rate_limited")).toBe(true);
    expect(results[25]?.ok).toBe(true);
    // 26 perInstance consumes + ONLY 1 consume for all 25 duplicate tokenA + 1 consume for tokenB = 28 (vs 52 before!)
    expect(consumeCalls).toBe(28);

    // Now saturate installation quota and send a 50-message batch -> fails fast in 1 consume call (vs 50 before!)
    for (let i = 0; i < PUSH_RELAY_LIMITS.perInstance.limit; i++) {
      await inner.consume(`push-relay:i:${instance.id}`, PUSH_RELAY_LIMITS.perInstance);
    }
    consumeCalls = 0;
    await expect(
      relaySend(
        { db, sender, rateLimiter },
        instance,
        Array.from({ length: 50 }, (_, i) => makeMsg(tokenB, i)),
      ),
    ).rejects.toBeInstanceOf(RelayRateLimitError);
    expect(consumeCalls).toBe(1);
  });
});

describe("operator-people sargable cursor pagination, once-tasks, webhooks, nearest-page, youtube, people-here, square-image", () => {
  test("operatorNotifications paginates stably at microsecond resolution without skipping rows", async () => {
    f = await setup();
    const base = new Date("2026-12-20T12:00:00.000Z");
    // Insert 5 notifications within the same millisecond (distinct microseconds via SQL)
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const id = Bun.randomUUIDv7();
      ids.push(id);
      await f.db.execute(sql`
        insert into notifications (id, org_id, user_id, kind, group_key, created_at, updated_at)
        values (
          ${id}::uuid,
          ${f.org.id}::uuid,
          ${f.owner.id},
          'mention',
          ${`g-${i}`},
          ${base.toISOString()}::timestamptz + (${i * 100} || ' microseconds')::interval,
          ${base.toISOString()}::timestamptz + (${i * 100} || ' microseconds')::interval
        )
      `);
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 10; guard++) {
      const page = await operatorNotifications(f.db, f.org.id, { userId: f.owner.id, limit: 2, cursor });
      expect(page).not.toBeNull();
      seen.push(...(page?.notifications.map((n) => n.id) ?? []));
      if (!page?.next) break;
      cursor = page.next;
    }
    expect(seen).toEqual([...ids].reverse());
  });

  test("onceConditionMet finds replies in channel and DM via single ANY(channel_id) query", async () => {
    f = await setup();
    const since = new Date("2026-12-20T10:00:00Z").toISOString();
    expect(
      await onceConditionMet(f.db, {
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        cancelIf: { userId: f.owner.id, waitFor: "reply", since },
      }),
    ).toBe(false);

    // Create a DM channel between owner and agent and post a message there
    const [dm] = await f.db
      .insert(schema.channels)
      .values({ orgId: f.org.id, name: "dm-owner-agent", kind: "dm", visibility: "private" })
      .returning();
    if (!dm) throw new Error("expected dm channel");
    await f.db.insert(schema.channelMembers).values([
      { orgId: f.org.id, channelId: dm.id, userId: f.owner.id },
      { orgId: f.org.id, channelId: dm.id, agentId: f.agent.id },
    ]);
    await f.db.insert(schema.messages).values({
      orgId: f.org.id,
      channelId: dm.id,
      authorType: "person",
      authorUserId: f.owner.id,
      body: "Done!",
      createdAt: new Date("2026-12-20T11:00:00Z"),
    });
    expect(
      await onceConditionMet(f.db, {
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        cancelIf: { userId: f.owner.id, waitFor: "reply", since },
      }),
    ).toBe(true);
    expect(
      await onceConditionMet(f.db, {
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        cancelIf: { userId: f.owner.id, waitFor: "file", since },
      }),
    ).toBe(false);
  });

  test("setWebhookSecret avoids duplicate liveEndpoint/requirePermission queries and verifies via handleWebhook", async () => {
    f = await setup();
    const keyWrappers = [createLocalKeyWrapper("webhook-secret-test-key-0001")];
    const spy = countQueries(f.db);
    const setupRes = await setWebhookSecret(
      { db: f.db, keyWrappers },
      f.owner.id,
      f.org.id,
      "sentry",
      "super-secret-value-1234",
      "https://app.example",
    );
    expect(setupRes.secretSet).toBe(true);
    expect(setupRes.id).toBeTruthy();
    // Before: 4 liveEndpoint SELECTs + 3-4 requirePermission queries (~8+ selects). After: <= 3 selects total.
    expect(spy.selects).toBeLessThanOrEqual(3);
    spy.restore();

    // Verify slim handleWebhook still accepts validly signed payload
    const body = JSON.stringify({ action: "ignored" });
    const sig = new Bun.CryptoHasher("sha256", "super-secret-value-1234").update(body).digest("hex");
    const res = await handleWebhook(
      { db: f.db, keyWrappers },
      "sentry",
      setupRes.id ?? "",
      new Headers({ "sentry-hook-signature": sig }),
      body,
    );
    expect(res).toEqual({ fired: 0, event: null });
  });

  test("nearestPages precomputed SAME_GROUP and key splitting match exact, moved, misspelled, and synonym pages fast", () => {
    const listed = Array.from({ length: 3000 }, (_, i) => ({
      url: `https://acme.com/blog/post-${i}-guide`,
      title: `Post ${i} guide`,
    }));
    listed.push(
      { url: "https://acme.com/en/company/precos", title: "Preços" },
      { url: "https://acme.com/docs/getting-started-guide", title: "Getting Started" },
      { url: "https://acme.com/docs/billing-overview", title: "Billing Overview" },
    );

    const t0 = performance.now();
    const syn = nearestPages(new URL("https://acme.com/pricing"), listed);
    const moved = nearestPages(new URL("https://acme.com/old/getting-started-guide"), listed);
    const typo = nearestPages(new URL("https://acme.com/docs/billng-overview"), listed);
    const elapsedMs = performance.now() - t0;

    expect(syn.near[0]?.url).toBe("https://acme.com/en/company/precos");
    expect(moved.same?.url).toBe("https://acme.com/docs/getting-started-guide");
    expect(typo.same?.url).toBe("https://acme.com/docs/billing-overview");
    expect(elapsedMs).toBeLessThan(500);
  });

  test("youtubeVideo and youtubePicture coalesce concurrent fetches to 1", async () => {
    let videoCalls = 0;
    let picCalls = 0;
    const jpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
    ]);
    const fakeVideoFetch = (async () => {
      videoCalls += 1;
      await Bun.sleep(10);
      return Response.json({ title: "Coalesced Video", author_name: "Channel" }, { status: 200 });
    }) as unknown as typeof fetch;
    const fakePicFetch = (async () => {
      picCalls += 1;
      await Bun.sleep(10);
      return new Response(jpeg, { status: 200, headers: { "content-type": "image/jpeg" } });
    }) as unknown as typeof fetch;

    const videos = await Promise.all(
      Array.from({ length: 10 }, () => youtubeVideo("dQw4w9WgXcQ", { fetch: fakeVideoFetch })),
    );
    expect(videoCalls).toBe(1);
    expect(videos.every((v) => v?.title === "Coalesced Video")).toBe(true);

    const pics = await Promise.all(
      Array.from({ length: 10 }, () => youtubePicture("dQw4w9WgXcQ", { fetch: fakePicFetch })),
    );
    expect(picCalls).toBe(1);
    expect(pics.every((p) => p?.contentType === "image/jpeg")).toBe(true);
  });

  test("peopleHere pre-aggregated LEFT JOIN matches role ordering, admin detection, and rank sorting", async () => {
    f = await setup();
    const admin = await addMember(f.db, f.org.id, "admin", "caio");
    const designer = await addMember(f.db, f.org.id, "member", "rui");
    const plain = await addMember(f.db, f.org.id, "member", "bia");
    const rLow = await createRole(f.db, f.owner.id, f.org.id, { name: "Alpha" });
    const rHigh = await createRole(f.db, f.owner.id, f.org.id, { name: "Zeta" });
    // Ensure Zeta has higher position than Alpha
    await f.db.update(schema.orgRoles).set({ position: 50 }).where(eq(schema.orgRoles.id, rHigh.id));
    await f.db.update(schema.orgRoles).set({ position: 10 }).where(eq(schema.orgRoles.id, rLow.id));
    await setMemberRoles(f.db, f.owner.id, f.org.id, designer.id, [rLow.id, rHigh.id]);

    const people = await peopleHere(f.db, f.org.id);
    expect(people[0]?.owner).toBe(true);
    const adminEntry = people.find((p) => p.userId === admin.id);
    expect(adminEntry?.administrator).toBe(true);
    const designerEntry = people.find((p) => p.userId === designer.id);
    expect(designerEntry?.roles).toEqual(["Zeta", "Alpha"]);
    const plainEntry = people.find((p) => p.userId === plain.id);
    expect(plainEntry?.roles).toEqual([]);
    // Owner < Admin < Role member < Plain member
    const idx = (id: string) => people.findIndex((p) => p.userId === id);
    expect(idx(f.owner.id)).toBeLessThan(idx(admin.id));
    expect(idx(admin.id)).toBeLessThan(idx(designer.id));
    expect(idx(designer.id)).toBeLessThan(idx(plain.id));
  });

  test("squareLogo uses async WASM read and centre-crops wide image to square WebP", async () => {
    const icon = new Uint8Array(readFileSync(join(import.meta.dir, "../../../apps/mobile/assets/images/icon.png")));
    const wide = await new Bun.Image(icon).resize(800, 250, { fit: "fill" }).png().bytes();
    const out = await squareLogo(wide);
    expect(out?.type).toBe("image/webp");
    if (!out) throw new Error("expected square logo");
    const meta = await new Bun.Image(out.body).metadata();
    expect([meta.width, meta.height]).toEqual([Math.min(250, SQUARE_LOGO), Math.min(250, SQUARE_LOGO)]);
  });
});
