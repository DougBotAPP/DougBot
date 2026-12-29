import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { QueryClient } from "@tanstack/react-query";
import {
  type ApiClient,
  ApiError,
  cacheMessage,
  clearEtagCache,
  createHttpApi,
  createRequester,
  fastMessagesQuery,
  keys,
  MESSAGES_PAGE,
  type Message,
  messagesPageHasMore,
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

  test("clears ETag cache on 403, CSRF header change, workspace reset, account deletion, and explicit clearEtagCache()", async () => {
    let csrf = "csrf-1";
    let fail403 = false;
    const seenInm: (string | null)[] = [];
    const request = createRequester({
      headers: () => ({ "x-csrf-token": csrf }),
      fetch: async (_url, init) => {
        seenInm.push(new Headers(init.headers).get("if-none-match"));
        if (fail403) {
          return new Response(JSON.stringify({ error: { code: "forbidden", message: "revoked" } }), { status: 403 });
        }
        if (init.method !== "GET") return new Response(null, { status: 204 });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json", etag: 'W/"ok-1"' },
        });
      },
    });

    const warm = async () => {
      await request("/api/app/organizations/o1/boot");
      await request("/api/app/organizations/o1/boot");
      expect(seenInm.at(-1)).toBe('W/"ok-1"');
    };

    // 1. 403 on GET clears cache.
    await warm();
    fail403 = true;
    await expect(request("/api/app/organizations/o1/agents")).rejects.toBeInstanceOf(ApiError);
    fail403 = false;
    await request("/api/app/organizations/o1/boot");
    expect(seenInm.at(-1)).toBeNull();

    // 2. 403 on write clears cache.
    await warm();
    fail403 = true;
    await expect(
      request("/api/app/organizations/o1/channels", { method: "POST", json: { name: "x" } }),
    ).rejects.toBeInstanceOf(ApiError);
    fail403 = false;
    await request("/api/app/organizations/o1/boot");
    expect(seenInm.at(-1)).toBeNull();

    // 3. CSRF token header change clears cache.
    await warm();
    csrf = "csrf-2";
    await request("/api/app/organizations/o1/boot");
    expect(seenInm.at(-1)).toBeNull();

    // 4. Workspace reset clears cache.
    await warm();
    await request("/api/app/organizations/o1/reset", { method: "POST", json: {} });
    await request("/api/app/organizations/o1/boot");
    expect(seenInm.at(-1)).toBeNull();

    // 5. Account deletion clears cache.
    await warm();
    await request("/api/app/account", { method: "DELETE" });
    await request("/api/app/organizations/o1/boot");
    expect(seenInm.at(-1)).toBeNull();

    // 6. Explicit clearEtagCache() clears every live requester (e.g. Better Auth sign-out bypassing createRequester).
    await warm();
    clearEtagCache();
    await request("/api/app/organizations/o1/boot");
    expect(seenInm.at(-1)).toBeNull();
  });

  test("mid-flight 304 after mobile cookie/account change refreshes auth headers on unconditional retry", async () => {
    let cookie = "session=user-a";
    const firstBoot = Promise.withResolvers<Response>();
    const calls: { cookie: string | null; inm: string | null }[] = [];

    const request = createRequester({
      headers: () => ({ cookie }),
      fetch: async (_url, init) => {
        const h = new Headers(init.headers);
        calls.push({ cookie: h.get("cookie"), inm: h.get("if-none-match") });
        if (calls.length === 1) {
          return new Response(JSON.stringify({ user: "A" }), { status: 200, headers: { etag: 'W/"a1"' } });
        }
        if (calls.length === 2) return firstBoot.promise;
        return new Response(JSON.stringify({ user: "B" }), { status: 200, headers: { etag: 'W/"b1"' } });
      },
    });

    expect(await request("/api/app/organizations/o1/boot")).toEqual({ user: "A" });
    const inFlight = request("/api/app/organizations/o1/boot");
    await Bun.sleep(5);
    // Simulate out-of-band account switch (e.g. mobile place switch / sign-out + sign-in) while request 2 is in flight.
    cookie = "session=user-b";
    clearEtagCache();
    firstBoot.resolve(new Response(null, { status: 304, headers: { etag: 'W/"a1"' } }));

    expect(await inFlight).toEqual({ user: "B" });
    expect(calls).toEqual([
      { cookie: "session=user-a", inm: null },
      { cookie: "session=user-a", inm: 'W/"a1"' },
      // Unconditional retry MUST carry the refreshed user-b cookie, never the stale user-a cookie!
      { cookie: "session=user-b", inm: null },
    ]);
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
    expect(messagesPageHasMore(qc, "o1", "c1")).toBe(false);
    qc.clear();
  });

  test("30-message prefetched page preserves pagination across new messages, local deletions, short chats, snapshot reloads, and qc.clear()", async () => {
    const qc = new QueryClient();
    const thirty = Array.from({ length: PREFETCH_MESSAGES_PAGE }, (_, i) => msg(`m-${i}`, i));
    const shortList = Array.from({ length: 12 }, (_, i) => msg(`s-${i}`, i));
    const api = {
      chat: {
        messages: async (_o: string, channelId: string, opts: { limit?: number } = {}) => {
          if (channelId === "c-short") return shortList;
          return thirty.slice(0, opts.limit ?? MESSAGES_PAGE);
        },
      },
    } as unknown as ApiClient;

    // 1. Full 30-message prefetched channel sets served=true, pageLimit=30, hasMore=true.
    await qc.prefetchQuery(messagesQuery(api, "o1", "c1", { limit: PREFETCH_MESSAGES_PAGE, background: true }));
    expect(messagesServed(qc, "o1", "c1")).toBe(true);
    expect(messagesPageLimit(qc, "o1", "c1")).toBe(PREFETCH_MESSAGES_PAGE);
    expect(messagesPageHasMore(qc, "o1", "c1")).toBe(true);

    // 2. Receiving a new message via WebSocket preserves pageLimit and hasMore.
    cacheMessage(qc, "o1", msg("m-new", 99));
    expect(qc.getQueryData<Message[]>(keys.messages("o1", "c1"))).toHaveLength(PREFETCH_MESSAGES_PAGE + 1);
    expect(messagesPageLimit(qc, "o1", "c1")).toBe(PREFETCH_MESSAGES_PAGE);
    expect(messagesPageHasMore(qc, "o1", "c1")).toBe(true);

    // 3. Deleting messages below 30 keeps hasMore=true so scroll-up never falsely stops at conversation start.
    qc.setQueryData<Message[]>(keys.messages("o1", "c1"), (list) => list?.slice(2));
    expect(qc.getQueryData<Message[]>(keys.messages("o1", "c1"))).toHaveLength(PREFETCH_MESSAGES_PAGE - 1);
    expect(messagesPageHasMore(qc, "o1", "c1")).toBe(true);

    // 4. Short channel (< 30 messages) prefetched sets served=true and hasMore=false.
    await qc.prefetchQuery(messagesQuery(api, "o1", "c-short", { limit: PREFETCH_MESSAGES_PAGE, background: true }));
    expect(messagesServed(qc, "o1", "c-short")).toBe(true);
    expect(messagesPageLimit(qc, "o1", "c-short")).toBe(PREFETCH_MESSAGES_PAGE);
    expect(messagesPageHasMore(qc, "o1", "c-short")).toBe(false);

    // 5. fastMessagesQuery marks served=true and pageLimit=100.
    await qc.prefetchQuery(fastMessagesQuery(api, "o1", "c-fast"));
    expect(messagesServed(qc, "o1", "c-fast")).toBe(true);
    expect(messagesPageLimit(qc, "o1", "c-fast")).toBe(MESSAGES_PAGE);
    expect(messagesPageHasMore(qc, "o1", "c-fast")).toBe(false);

    // 6. Clearing the query cache resets served/pageLimit/hasMore so a later disk snapshot reload waits for the server.
    qc.clear();
    expect(messagesServed(qc, "o1", "c1")).toBe(false);
    expect(messagesPageLimit(qc, "o1", "c1")).toBe(MESSAGES_PAGE);
    expect(messagesPageHasMore(qc, "o1", "c1")).toBe(false);

    // Hydrating 30 messages directly (like snapshot.restore()) leaves served=false until server answers.
    qc.setQueryData(keys.messages("o1", "c1"), thirty);
    expect(messagesServed(qc, "o1", "c1")).toBe(false);
    expect(messagesPageHasMore(qc, "o1", "c1")).toBe(false);
    qc.clear();
  });
});

describe("mechanical invariant: summary-truncated agent.instructions cannot be silently overwritten", () => {
  const REPO_ROOT = resolve(import.meta.dir, "../../..");
  const SCAN_ROOTS = [
    "apps/web/src",
    "apps/mobile/src",
    "apps/mobile/app",
    "apps/desktop/src",
    "apps/extension/src",
    "packages/client/src",
    "packages/ui/src",
  ];
  const SOURCE_EXT = /\.(?:[jt]sx?)$/;

  /** Files that read and save `Agent.instructions`: each must load full detail and guard while truncated/loading. */
  const AGENT_INSTRUCTION_EDITORS: Record<string, RegExp[]> = {
    "apps/web/src/pages/AgentPage.tsx": [/useAgentDetail/, /instructionsTruncated/],
    "apps/web/src/pages/agent/InstructionsTab.tsx": [
      /saved\.instructions === undefined/,
      /disabled=\{loadingInstructions\}/,
    ],
    "apps/web/src/lib/agent-edit.ts": [/saved\.instructions !== undefined/],
    "apps/web/src/components/AgentSetup.tsx": [/useAgentDetail/, /instructionsTruncated/, /loadingInstructions/],
    "apps/mobile/src/features/agents/InstructionsScreen.tsx": [
      /useAgentDetail/,
      /instructionsTruncated/,
      /loadingInstructions/,
    ],
    "apps/mobile/src/features/agents/setup/SetupStepScreen.tsx": [
      /useAgentDetail/,
      /instructionsTruncated/,
      /loadingInstructions/,
    ],
  };

  /** Read-only previews, excerpts, and classifiers of `Agent.instructions`: must never save instructions back. */
  const AGENT_INSTRUCTION_PREVIEWS = new Set([
    "apps/mobile/src/features/agents/AgentInfoSheet.tsx",
    "apps/mobile/src/features/agents/AgentProfileScreen.tsx",
    "apps/mobile/src/features/agents/AgentSettingsScreen.tsx",
    "apps/mobile/src/features/agents/setup/SetupCard.tsx",
    "apps/mobile/src/features/chat/intent.ts",
    "apps/mobile/src/features/team/SectorScreen.tsx",
    "apps/web/src/components/team/TeamMap.tsx",
    "apps/web/src/pages/agent/LabProfile.tsx",
    "apps/web/src/pages/agent/OverviewTab.tsx",
  ]);

  /** Non-Agent `.instructions` accesses (common/group/handoff/WhatsApp/marketplace/import/new-agent drafts/voice/i18n). */
  const NON_AGENT_INSTRUCTIONS = new Set([
    "apps/mobile/src/features/agents/AgentNewScreen.tsx",
    "apps/mobile/src/features/agents/ProposalEditScreen.tsx",
    "apps/mobile/src/features/browser/BrowserCard.tsx",
    "apps/mobile/src/features/browser/HandoffCard.tsx",
    "apps/mobile/src/features/chat/asks.tsx",
    "apps/mobile/src/features/computer/AgentScreen.tsx",
    "apps/mobile/src/features/right-hand/TeamCard.tsx",
    "apps/mobile/src/features/settings/GeneralScreen.tsx",
    "apps/mobile/src/features/settings/MachineScreen.tsx",
    "apps/mobile/src/features/whatsapp/WhatsAppNumberScreen.tsx",
    "apps/mobile/src/features/whatsapp/settings-rules.ts",
    "apps/web/src/components/AgentGroups.tsx",
    "apps/web/src/components/CommonInstructionsCard.tsx",
    "apps/web/src/components/TeamPlan.tsx",
    "apps/web/src/components/browser/BrowserCard.tsx",
    "apps/web/src/components/browser/BrowserHandoffCard.tsx",
    "apps/web/src/components/browser/MachineBrowserCard.tsx",
    "apps/web/src/components/computer/ComputerDialogModal.tsx",
    "apps/web/src/components/desktop/DesktopView.tsx",
    "apps/web/src/components/marketplace/BotDetailDialog.tsx",
    "apps/web/src/components/marketplace/PublishMarketplaceDialog.tsx",
    "apps/web/src/components/new-agent/NewAgentDialogModal.tsx",
    "apps/web/src/components/whatsapp/GroupAutopilotPanel.tsx",
    "apps/web/src/components/whatsapp/WhatsAppDialogs.tsx",
    "apps/web/src/live-voice/leg-house.ts",
    "apps/web/src/pages/NewAgentPage.tsx",
    "apps/web/src/pages/SharedItemPage.tsx",
    "apps/web/src/pages/widgets/app.js",
    "packages/client/src/api/queries.ts",
    "packages/client/src/browser/index.ts",
    "packages/client/src/lib/agent-computer.ts",
    "packages/client/src/lib/import/dougbot.ts",
    "packages/client/src/lib/import/index.ts",
    "packages/client/src/lib/import/openbot.ts",
    "packages/client/src/lib/import/openbotrun.ts",
    "packages/client/src/lib/import/openmausbot.ts",
    "packages/client/src/lib/import/shared.ts",
  ]);

  function walk(dir: string, out: string[] = []): string[] {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return out;
    }
    for (const name of entries) {
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full, out);
      else if (SOURCE_EXT.test(name)) out.push(full);
    }
    return out;
  }

  test("every .instructions usage across client apps/packages is reviewed and every editor guards instructionsTruncated", () => {
    const files = SCAN_ROOTS.flatMap((root) => walk(join(REPO_ROOT, root)));
    const found = new Map<string, string>();
    for (const full of files) {
      const text = readFileSync(full, "utf8");
      if (/\.instructions\b/.test(text)) {
        found.set(relative(REPO_ROOT, full).replaceAll("\\", "/"), text);
      }
    }

    const allowed = new Set([
      ...Object.keys(AGENT_INSTRUCTION_EDITORS),
      ...AGENT_INSTRUCTION_PREVIEWS,
      ...NON_AGENT_INSTRUCTIONS,
    ]);
    const unreviewed = [...found.keys()].filter((p) => !allowed.has(p)).sort();
    expect(
      unreviewed,
      `Unreviewed .instructions usage found (summary=1 truncates list instructions; load useAgentDetail and guard instructionsTruncated before editing): ${unreviewed.join(", ")}`,
    ).toEqual([]);

    for (const [path, rules] of Object.entries(AGENT_INSTRUCTION_EDITORS)) {
      const text = found.get(path);
      expect(text, `Expected editor file to exist: ${path}`).toBeDefined();
      for (const rule of rules) {
        expect(text, `${path} must satisfy truncation guard ${rule}`).toMatch(rule);
      }
    }

    // Read-only previews must never submit agent instructions in an agent update payload.
    for (const path of AGENT_INSTRUCTION_PREVIEWS) {
      const text = found.get(path);
      expect(text, `Expected preview file to exist: ${path}`).toBeDefined();
      if (/(?:useUpdateAgent|agents\.update)\b/.test(text ?? "")) {
        expect(text, `${path} is allowlisted as preview-only and must not patch agent instructions`).not.toMatch(
          /agents\.update\([^)]*instructions|patch\.instructions\s*=|\{\s*instructions\s*[,}:]/,
        );
      }
    }

    // Verify no non-editor file anywhere passes `instructions` to `agents.update` or `useUpdateAgent`.
    for (const full of files) {
      const rel = relative(REPO_ROOT, full).replaceAll("\\", "/");
      if (rel in AGENT_INSTRUCTION_EDITORS || rel === "packages/client/src/api/queries.ts") continue;
      const text = readFileSync(full, "utf8");
      if (/(?:useUpdateAgent|agents\.update)\b/.test(text)) {
        expect(text, `${rel} updates agent instructions without being in AGENT_INSTRUCTION_EDITORS`).not.toMatch(
          /(?:patch\.instructions\s*=|agents\.update\([^;]*\binstructions\b|update\.mutate(?:Async)?\(\s*\{[^}]*\binstructions\b)/,
        );
      }
    }
  });
});
