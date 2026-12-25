import { describe, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import {
  type ApiClient,
  ApiError,
  createHttpApi,
  createRequester,
  MESSAGES_PAGE,
  type Message,
  messagesPageLimit,
  messagesQuery,
  messagesServed,
  PREFETCH_MESSAGES_PAGE,
  prefetchBudgetForNetwork,
  RECENT_PREFETCH,
} from "../src/index";

const msg = (id: string, idx: number): Message => ({
  id,
  channelId: "c1",
  threadId: null,
  author: { type: "person", id: "u1" },
  body: `message ${idx}`,
  mentionedAgentIds: [],
  agentRunId: null,
  meta: {},
  createdAt: new Date(Date.parse("2026-12-01T10:00:00.000Z") + idx * 1000).toISOString(),
});

describe("http.ts conditional GET (ETag / 304)", () => {
  test("caches ETag responses, sends If-None-Match, reuses cached parsed data on 304, and updates on 200", async () => {
    const seenInm: (string | null)[] = [];
    let version = 1;
    const request = createRequester({
      fetch: async (_url, init) => {
        const inm = new Headers(init.headers).get("if-none-match");
        seenInm.push(inm);
        const tag = `W/"v${version}"`;
        if (inm === tag) return new Response(null, { status: 304, headers: { etag: tag } });
        return new Response(JSON.stringify({ version, items: ["a", "b"] }), {
          status: 200,
          headers: { "content-type": "application/json", etag: tag },
        });
      },
    });

    const first = await request<{ version: number; items: string[] }>("/api/app/organizations/o1/boot");
    expect(first).toEqual({ version: 1, items: ["a", "b"] });

    // Second call sends If-None-Match and receives 304 -> exact same cached reference (0 JSON.parse CPU).
    const second = await request<{ version: number; items: string[] }>("/api/app/organizations/o1/boot");
    expect(second).toBe(first);

    // Server data changes -> server answers 200 with new ETag -> client updates cache.
    version = 2;
    const third = await request<{ version: number; items: string[] }>("/api/app/organizations/o1/boot");
    expect(third).toEqual({ version: 2, items: ["a", "b"] });
    expect(third).not.toBe(first);

    // Fourth call sends updated ETag -> 304 returns v2 reference.
    const fourth = await request<{ version: number; items: string[] }>("/api/app/organizations/o1/boot");
    expect(fourth).toBe(third);

    expect(seenInm).toEqual([null, 'W/"v1"', 'W/"v1"', 'W/"v2"']);
  });

  test("clears ETag cache when auth headers change, on 401, on account switch/sign-out, or when /me user changes", async () => {
    let cookie = "session=user-a";
    const seenInm: (string | null)[] = [];
    let fail401 = false;
    let meUser = "u-a";

    const request = createRequester({
      headers: () => ({ cookie }),
      fetch: async (url, init) => {
        const headers = new Headers(init.headers);
        seenInm.push(headers.get("if-none-match"));
        if (fail401) {
          return new Response(JSON.stringify({ error: { code: "unauthorized", message: "expired" } }), { status: 401 });
        }
        if (init.method === "POST") return new Response(null, { status: 204 });
        if (url.endsWith("/api/app/me")) {
          return new Response(JSON.stringify({ user: { id: meUser } }), {
            status: 200,
            headers: { "content-type": "application/json", etag: `W/"me-${meUser}"` },
          });
        }
        return new Response(JSON.stringify({ who: cookie }), {
          status: 200,
          headers: { "content-type": "application/json", etag: `W/"tag-${cookie}"` },
        });
      },
    });

    // Warm cache for user A.
    await request("/api/app/organizations/o1/boot");
    await request("/api/app/organizations/o1/boot");
    expect(seenInm.slice(-2)).toEqual([null, 'W/"tag-session=user-a"']);

    // 1. Auth header change clears cache immediately -> next request sends NO If-None-Match.
    cookie = "session=user-b";
    await request("/api/app/organizations/o1/boot");
    expect(seenInm.at(-1)).toBeNull();

    // 2. Account switch write clears cache.
    await request("/api/app/organizations/o1/boot");
    expect(seenInm.at(-1)).toBe('W/"tag-session=user-b"');
    await request("/api/app/device-accounts/switch", { method: "POST", json: { userId: "u-c" } });
    await request("/api/app/organizations/o1/boot");
    expect(seenInm.at(-1)).toBeNull();

    // 3. 401 clears cache.
    await request("/api/app/organizations/o1/boot");
    expect(seenInm.at(-1)).toBe('W/"tag-session=user-b"');
    fail401 = true;
    await expect(request("/api/app/me")).rejects.toBeInstanceOf(ApiError);
    fail401 = false;
    await request("/api/app/organizations/o1/boot");
    expect(seenInm.at(-1)).toBeNull();

    // 4. Same-origin /me returning a different user id clears cached org entries.
    await request("/api/app/me");
    await request("/api/app/organizations/o1/boot");
    meUser = "u-b";
    await request("/api/app/me");
    await request("/api/app/organizations/o1/boot");
    expect(seenInm.at(-1)).toBeNull();
  });

  test("mid-flight account switch during a 304 re-fetches unconditionally instead of returning stale user data", async () => {
    const firstBoot = Promise.withResolvers<Response>();
    let bootCalls = 0;
    const request = createRequester({
      fetch: async (url, init) => {
        if (init.method === "POST") return new Response(null, { status: 204 });
        if (url.endsWith("/boot")) {
          bootCalls++;
          const inm = new Headers(init.headers).get("if-none-match");
          if (bootCalls === 1) {
            return new Response(JSON.stringify({ user: "A" }), {
              status: 200,
              headers: { etag: 'W/"a1"' },
            });
          }
          if (bootCalls === 2) {
            expect(inm).toBe('W/"a1"');
            return firstBoot.promise;
          }
          expect(inm).toBeNull();
          return new Response(JSON.stringify({ user: "B" }), {
            status: 200,
            headers: { etag: 'W/"b1"' },
          });
        }
        return new Response("{}", { status: 200 });
      },
    });

    expect(await request("/api/app/organizations/o1/boot")).toEqual({ user: "A" });
    const inFlight = request("/api/app/organizations/o1/boot");
    await Bun.sleep(5);
    await request("/api/app/device-accounts/switch", { method: "POST", json: { userId: "B" } });
    // Even if the in-flight request resolves with 304, requester must NOT return user A's cached data.
    firstBoot.resolve(new Response(null, { status: 304, headers: { etag: 'W/"a1"' } }));
    expect(await inFlight).toEqual({ user: "B" });
    expect(bootCalls).toBe(3);
  });

  test("servers without ETag work identically and never receive If-None-Match", async () => {
    const seenInm: (string | null)[] = [];
    const request = createRequester({
      fetch: async (_url, init) => {
        seenInm.push(new Headers(init.headers).get("if-none-match"));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    expect(await request("/api/app/me")).toEqual({ ok: true });
    expect(await request("/api/app/me")).toEqual({ ok: true });
    expect(seenInm).toEqual([null, null]);
  });

  test("bounds ETag cache to 64 entries with LRU eviction", async () => {
    const seenInm = new Map<string, (string | null)[]>();
    const request = createRequester({
      fetch: async (url, init) => {
        const list = seenInm.get(url) ?? [];
        list.push(new Headers(init.headers).get("if-none-match"));
        seenInm.set(url, list);
        return new Response(JSON.stringify({ url }), { status: 200, headers: { etag: `W/"${url}"` } });
      },
    });
    for (let i = 0; i < 70; i++) await request(`/api/app/item/${i}`);
    // Entry 0 was evicted; entry 69 is still cached.
    await request("/api/app/item/0");
    await request("/api/app/item/69");
    expect(seenInm.get("/api/app/item/0")?.at(-1)).toBeNull();
    expect(seenInm.get("/api/app/item/69")?.at(-1)).toBe('W/"/api/app/item/69"');
  });
});

describe("prefetch budget, background no-hedge, and seamless cache hit", () => {
  test("prefetchBudgetForNetwork respects Save-Data and slow 2g/3g connections", () => {
    expect(RECENT_PREFETCH).toBeLessThanOrEqual(6);
    expect(prefetchBudgetForNetwork(5, undefined)).toBe(5);
    expect(prefetchBudgetForNetwork(5, { saveData: true, effectiveType: "4g" })).toBe(0);
    expect(prefetchBudgetForNetwork(5, { effectiveType: "slow-2g" })).toBe(0);
    expect(prefetchBudgetForNetwork(5, { effectiveType: "2g" })).toBe(0);
    expect(prefetchBudgetForNetwork(5, { effectiveType: "3g" })).toBe(2);
    expect(prefetchBudgetForNetwork(1, { effectiveType: "3g" })).toBe(1);
    expect(prefetchBudgetForNetwork(5, { effectiveType: "4g" })).toBe(5);
  });

  test("background chat.messages never fires ASK_AGAIN_MS hedged duplicate requests", async () => {
    let calls = 0;
    const delayed = Promise.withResolvers<Response>();
    const api = createHttpApi({
      fetch: async (url) => {
        calls++;
        expect(url).toContain(`limit=${PREFETCH_MESSAGES_PAGE}`);
        return delayed.promise;
      },
    }) as ApiClient;

    const pending = api.chat.messages("o1", "c1", { limit: PREFETCH_MESSAGES_PAGE, background: true });
    // Wait longer than ASK_AGAIN_MS[0] (2000ms) is too slow for unit tests; verify 2100ms has only 1 call.
    await Bun.sleep(2100);
    expect(calls).toBe(1);
    delayed.resolve(new Response(JSON.stringify({ messages: [msg("m1", 1)] }), { status: 200 }));
    expect(await pending).toHaveLength(1);
  });

  test("prefetched 30-message page hits cache seamlessly on chat open and preserves scroll-up pagination", async () => {
    const qc = new QueryClient();
    const serverMsgs = Array.from({ length: PREFETCH_MESSAGES_PAGE }, (_, i) => msg(`m-${i}`, i));
    const asked: { limit?: number; background?: boolean }[] = [];
    const api = {
      chat: {
        messages: async (_o: string, _c: string, opts: { limit?: number; background?: boolean } = {}) => {
          asked.push({ limit: opts.limit, background: opts.background });
          return serverMsgs;
        },
      },
    } as unknown as ApiClient;

    // Background prefetch fetches PREFETCH_MESSAGES_PAGE (30) messages.
    await qc.prefetchQuery(messagesQuery(api, "o1", "c1", { limit: PREFETCH_MESSAGES_PAGE, background: true }));
    expect(asked).toEqual([{ limit: PREFETCH_MESSAGES_PAGE, background: true }]);
    expect(messagesServed(qc, "o1", "c1")).toBe(true);
    expect(messagesPageLimit(qc, "o1", "c1")).toBe(PREFETCH_MESSAGES_PAGE);

    // Opening the chat via standard messagesQuery within staleTime hits cache with 0 extra network calls!
    const data = await qc.ensureQueryData(messagesQuery(api, "o1", "c1"));
    expect(data).toHaveLength(PREFETCH_MESSAGES_PAGE);
    expect(asked).toHaveLength(1);

    // Since 30 === messagesPageLimit(30), scrolling up knows older messages may exist (data.length >= pageLimit).
    expect(data.length >= messagesPageLimit(qc, "o1", "c1")).toBe(true);

    // A full interactive read updates messagesPageLimit back to MESSAGES_PAGE (100).
    await qc.fetchQuery({ ...messagesQuery(api, "o1", "c1"), staleTime: 0 });
    expect(asked[1]).toEqual({ limit: MESSAGES_PAGE, background: false });
    expect(messagesPageLimit(qc, "o1", "c1")).toBe(MESSAGES_PAGE);
    qc.clear();
  });
});
