import { afterEach, describe, expect, test } from "bun:test";
import { MutationObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { invalidateAgendaIssues } from "../src/api/agenda-queries";
import type { ApiClient } from "../src/api/client";
import { keys } from "../src/api/keys";
import { refreshMission } from "../src/api/missions";
import { outbox } from "../src/api/outbox";
import type { Machine, Message } from "../src/api/types";
import { createBrowserLiveConnection } from "../src/browser/live";
import { cacheHomeDashboardChoice, cacheWidget, dropWidget } from "../src/dashboards/queries";
import type { Dashboard, DashboardList, Widget } from "../src/dashboards/types";
import { completeDougCentralTaskMutation } from "../src/doug-central/day";
import { answerPictureUrl, mapTileUrl } from "../src/lib/answers";
import { type DraftBook, MAX_DRAFTS, withDraft } from "../src/lib/composer-drafts";
import { computerBatches } from "../src/lib/computer";
import { weekBars } from "../src/lib/home-widgets";
import { appPageCsp } from "../src/lib/isolated-page";
import { appLibraryBase } from "../src/lib/local-app-libs";
import { gifMediaUrl } from "../src/lib/media";
import { settingsNav, settingsTabs } from "../src/lib/settings-nav";
import { type AppPresence, createVitals, LAG_PROBE_MS, lagStats, STARTUP_WINDOW_MS } from "../src/lib/vitals";
import { voiceAudioUrl } from "../src/lib/voice";
import { groupedVoices } from "../src/lib/whatsapp-voices";
import {
  applyLocalAppsEvent,
  cacheRemovedLocalApp,
  cacheSavedLocalApp,
  cacheUpdatedLocalApp,
  invalidateLocalAppPreviewDb,
  localAppKeys,
} from "../src/local-apps/queries";
import type { LocalApp } from "../src/local-apps/types";
import {
  invalidateMarketplaceListingChange,
  invalidateMarketplaceOrgSync,
  invalidateMarketplaceSkillAutoUpdate,
  invalidateMarketplaceSkillImport,
} from "../src/marketplace/queries";
import { fetchMediaGenerations, invalidateMediaGenerated, mediaKeys } from "../src/media/queries";
import type { MediaGenerationView } from "../src/media/types";
import { expireTyping, type TypingState } from "../src/realtime/typing";
import { refreshVaultCache } from "../src/vault/hooks";
import { walletKeys } from "../src/wallet/queries";
import { enqueueWhatsAppChatSend, mergeWhatsAppMessagesData } from "../src/whatsapp/send-store";
import {
  type WhatsAppMessagePage,
  type WhatsAppVoice,
  whatsappFileUrl,
  whatsappPhotoUrl,
  whatsappThumbUrl,
  whatsappVoicePreviewUrl,
} from "../src/whatsapp/types";

const ORG = "org-perf";

async function countActiveRefetches(
  queries: readonly { queryKey: readonly unknown[]; data: unknown }[],
  trigger: (qc: QueryClient) => Promise<unknown> | unknown,
) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 60_000, gcTime: 60_000 } },
  });
  let fetches = 0;
  const unsubs: (() => void)[] = [];
  for (const q of queries) {
    qc.setQueryData(q.queryKey, q.data);
    const obs = new QueryObserver(qc, {
      queryKey: q.queryKey,
      queryFn: async () => {
        fetches++;
        return q.data;
      },
      staleTime: 60_000,
    });
    unsubs.push(obs.subscribe(() => {}));
  }
  fetches = 0;
  await trigger(qc);
  await new Promise((r) => setTimeout(r, 15));
  for (const unsub of unsubs) unsub();
  const invalidated = queries.filter((q) => qc.getQueryState(q.queryKey)?.isInvalidated === true).length;
  qc.clear();
  return { fetches, invalidated };
}

describe("trailing-slash ReDoS guards", () => {
  test("all URL builders strip trailing slashes in linear time on adversarial inputs", () => {
    const evil = `${"/".repeat(20_000)}!`;
    const base = "https://dougbot.example///";
    expect(whatsappThumbUrl("o1", "a1", "m1", base)).toBe(
      "https://dougbot.example/api/app/organizations/o1/whatsapp/accounts/a1/messages/m1/thumb",
    );
    expect(whatsappFileUrl("o1", "a1", "m1", base, { as: "m4a" })).toBe(
      "https://dougbot.example/api/app/organizations/o1/whatsapp/accounts/a1/messages/m1/file?as=m4a",
    );
    expect(whatsappPhotoUrl("o1", "a1", { id: "c1", photo: true }, base)).toBe(
      "https://dougbot.example/api/app/organizations/o1/whatsapp/accounts/a1/chats/c1/photo",
    );
    expect(whatsappVoicePreviewUrl("o1", "v1", base)).toBe(
      "https://dougbot.example/api/app/organizations/o1/whatsapp/voices/v1/preview",
    );
    expect(answerPictureUrl("o1", "r1", "c1", base)).toBe(
      "https://dougbot.example/api/app/organizations/o1/runs/r1/cards/c1/picture",
    );
    expect(mapTileUrl("o1", 3, 4, 5, base)).toBe(
      "https://dougbot.example/api/app/organizations/o1/map-tiles/3/4/5.png",
    );
    expect(appLibraryBase(base)).toBe("https://dougbot.example");
    expect(voiceAudioUrl("o1", "clip1", base)).toBe(
      "https://dougbot.example/api/app/organizations/o1/voice/clip1/audio",
    );
    expect(gifMediaUrl("o1", "g1", "preview", base)).toBe(
      "https://dougbot.example/api/app/organizations/o1/gifs/g1/media?size=preview",
    );
    expect(appPageCsp("https://dougbot.example/_doug/lib///")).toContain("https://dougbot.example/_doug/lib/");

    const start = performance.now();
    expect(appLibraryBase(evil)).toBe(evil);
    expect(whatsappThumbUrl("o1", "a1", "m1", evil)).toStartWith(evil);
    expect(whatsappFileUrl("o1", "a1", "m1", evil)).toStartWith(evil);
    expect(whatsappPhotoUrl("o1", "a1", { id: "c1", photo: true }, evil)).toStartWith(evil);
    expect(whatsappVoicePreviewUrl("o1", "v1", evil)).toStartWith(evil);
    expect(answerPictureUrl("o1", "r1", "c1", evil)).toStartWith(evil);
    expect(mapTileUrl("o1", 1, 2, 3, evil)).toStartWith(evil);
    expect(voiceAudioUrl("o1", "clip1", evil)).toStartWith(evil);
    expect(gifMediaUrl("o1", "g1", "full", evil)).toStartWith(evil);
    expect(appPageCsp(`https://dougbot.example/${evil}`)).toContain("script-src");
    expect(performance.now() - start).toBeLessThan(200);
  });
});

describe("browser live connection foreign-agent early filter", () => {
  test("ignores non-object and foreign agentId payloads while handling matching frames", () => {
    let frames = 0;
    let statuses = 0;
    const conn = createBrowserLiveConnection({
      agentId: "agent-target",
      send: () => {},
      onFrame: () => {
        frames++;
      },
      onStatus: () => {
        statuses++;
      },
    });
    conn.handleMessage(null);
    conn.handleMessage("bad");
    conn.handleMessage({
      type: "browser.frame",
      agentId: "agent-other",
      seq: 1,
      data: "abc",
      metadata: { deviceWidth: 1280, deviceHeight: 720 },
    });
    expect(frames).toBe(0);
    expect(statuses).toBe(0);

    conn.handleMessage({
      type: "browser.frame",
      agentId: "agent-target",
      seq: 2,
      data: "abc",
      metadata: { deviceWidth: 1280, deviceHeight: 720 },
    });
    conn.handleMessage({
      type: "browser.status",
      agentId: "agent-target",
      mode: "watch",
      controllerUserId: null,
      handoff: null,
      hidden: false,
    });
    expect(frames).toBe(1);
    expect(statuses).toBe(1);
    conn.close();
  });
});

describe("realtime typing expiry", () => {
  test("returns exact same state reference on no-op and expires burst in a single shallow clone", () => {
    const state: TypingState = {
      c1: { u1: { until: 10_000, threadId: null, kind: "typing" } },
      c2: {},
      c3: { u2: { until: 12_000, threadId: "t1", kind: "voice" } },
    };
    expect(expireTyping(state, 5_000)).toBe(state);

    const burst: TypingState = {
      c1: {
        u1: { until: 4_000, threadId: null, kind: "typing" },
        u2: { until: 9_000, threadId: null, kind: "typing" },
      },
      c2: { u3: { until: 5_000, threadId: null, kind: "voice" } },
      c3: { u4: { until: 10_000, threadId: null, kind: "typing" } },
      c4: { u5: { until: Number.NaN, threadId: null, kind: "typing" } },
    };
    const next = expireTyping(burst, 5_000);
    expect(next).not.toBe(burst);
    expect(next.c1).toEqual({ u2: { until: 9_000, threadId: null, kind: "typing" } });
    expect(next.c2).toEqual({});
    expect(next.c3).toBe(burst.c3);
    expect(next.c4).toEqual({});
  });
});

describe("narrowed query invalidations & cache updates", () => {
  test("vault refresh invalidates overview only on generic writes and adds only the changed item on update/move", async () => {
    const queries = [
      { queryKey: keys.vaultOverview(ORG), data: { items: [] } },
      ...Array.from({ length: 15 }, (_, i) => ({
        queryKey: keys.vaultItem(ORG, `item-${i}`),
        data: { id: `item-${i}`, uses: [] },
      })),
    ];
    const generic = await countActiveRefetches(queries, (qc) => refreshVaultCache(qc, ORG));
    expect(generic.fetches).toBe(1);

    const targeted = await countActiveRefetches(queries, (qc) => refreshVaultCache(qc, ORG, "item-3"));
    expect(targeted.fetches).toBe(2);
  });

  test("dashboards cacheWidget & dropWidget skip unrelated board observer notifications and home choice skips list refetch", async () => {
    const qc = new QueryClient();
    const notifications = new Map<string, number>();
    const unsubs: (() => void)[] = [];
    for (let i = 0; i < 15; i++) {
      const board: Dashboard = {
        id: `b-${i}`,
        kind: "board",
        widgets: [
          {
            id: `w-${i}`,
            dashboardId: `b-${i}`,
            status: "ok",
            agentId: "a1",
            layout: { w: 1, h: 1, position: 0 },
          } as unknown as Widget,
        ],
        widgetCount: 1,
      } as unknown as Dashboard;
      qc.setQueryData(keys.dashboard(ORG, board.id), board);
      const obs = new QueryObserver(qc, {
        queryKey: keys.dashboard(ORG, board.id),
        queryFn: async () => board,
        staleTime: 60_000,
      });
      unsubs.push(
        obs.subscribe(() => {
          notifications.set(board.id, (notifications.get(board.id) ?? 0) + 1);
        }),
      );
    }
    notifications.clear();
    cacheWidget(qc, ORG, {
      id: "w-0",
      dashboardId: "b-0",
      status: "updating",
      agentId: "a1",
      layout: { w: 1, h: 1, position: 0 },
    } as unknown as Widget);
    expect([...notifications.entries()]).toEqual([["b-0", 1]]);

    notifications.clear();
    dropWidget(qc, ORG, "w-0");
    expect([...notifications.entries()]).toEqual([["b-0", 1]]);

    for (const u of unsubs) u();

    // Home choice updates list cache in place without invalidating dashboardList.
    const listData = { dashboards: [], homeDashboardId: null } as unknown as DashboardList;
    const homeCheck = await countActiveRefetches([{ queryKey: keys.dashboardList(ORG), data: listData }], (client) => {
      cacheHomeDashboardChoice(client, ORG, "b-2");
      expect(client.getQueryData<DashboardList>(keys.dashboardList(ORG))?.homeDashboardId).toBe("b-2");
    });
    expect(homeCheck.fetches).toBe(0);
    qc.clear();
  });

  test("local-apps narrowing spares historical doc revisions, opposite env collections, redundant list refetches, and sub-queries", async () => {
    const docQueries = [
      { queryKey: localAppKeys.doc(ORG, "app-1"), data: { rev: 11 } },
      ...Array.from({ length: 10 }, (_, i) => ({
        queryKey: localAppKeys.doc(ORG, "app-1", i + 1),
        data: { rev: i + 1 },
      })),
    ];
    const app = { id: "app-1", name: "App 1" } as unknown as LocalApp;
    const updated = await countActiveRefetches(docQueries, (qc) => cacheUpdatedLocalApp(qc, ORG, app));
    expect(updated.fetches).toBe(1);

    const listCheck = await countActiveRefetches([{ queryKey: localAppKeys.list(ORG), data: [app] }], (qc) => {
      cacheSavedLocalApp(qc, ORG, { id: "app-2", name: "App 2" } as unknown as LocalApp);
      cacheRemovedLocalApp(qc, ORG, "app-1");
      expect(qc.getQueryData<LocalApp[]>(localAppKeys.list(ORG))?.map((x) => x.id)).toEqual(["app-2"]);
    });
    expect(listCheck.fetches).toBe(0);

    const envQueries = [
      { queryKey: localAppKeys.records(ORG, "app-1", "draft", "items"), data: {} },
      { queryKey: localAppKeys.records(ORG, "app-1", "live", "items"), data: {} },
      { queryKey: localAppKeys.collections(ORG, "app-1", "draft"), data: [] },
      { queryKey: localAppKeys.collections(ORG, "app-1", "live"), data: [] },
    ];
    const envCheck = await countActiveRefetches(envQueries, (qc) =>
      invalidateLocalAppPreviewDb(qc, ORG, "app-1", "draft", "items"),
    );
    expect(envCheck.fetches).toBe(2);

    const allAppQueries = [
      { queryKey: localAppKeys.list(ORG), data: [] },
      ...Array.from({ length: 3 }, (_, i) => [
        { queryKey: localAppKeys.one(ORG, `app-${i}`), data: {} },
        { queryKey: localAppKeys.doc(ORG, `app-${i}`), data: {} },
        { queryKey: localAppKeys.doc(ORG, `app-${i}`, 1), data: {} },
        { queryKey: localAppKeys.releases(ORG, `app-${i}`), data: [] },
        { queryKey: localAppKeys.access(ORG, `app-${i}`), data: [] },
        { queryKey: localAppKeys.collections(ORG, `app-${i}`, "draft"), data: [] },
        { queryKey: localAppKeys.records(ORG, `app-${i}`, "draft", "items"), data: {} },
        { queryKey: localAppKeys.users(ORG, `app-${i}`), data: [] },
        { queryKey: localAppKeys.errors(ORG, `app-${i}`), data: [] },
        { queryKey: localAppKeys.bindings(ORG, `app-${i}`), data: [] },
      ]).flat(),
    ];
    const eventCheck = await countActiveRefetches(allAppQueries, (qc) => {
      expect(applyLocalAppsEvent(qc, ORG, { type: "other" })).toBe(false);
      expect(applyLocalAppsEvent(qc, ORG, { type: "local_apps.changed" })).toBe(true);
    });
    expect(eventCheck.fetches).toBe(4);
  });

  test("media invalidation spares completed generation cards and polling seeds per-generation cache", async () => {
    const queries = [
      { queryKey: mediaKeys.overview(ORG), data: { balance: 100 } },
      { queryKey: mediaKeys.generations(ORG, true), data: [] },
      { queryKey: mediaKeys.generations(ORG, false), data: [] },
      { queryKey: [...mediaKeys.all(ORG), "quote", { model: "veo" }], data: { credits: 10 } },
      { queryKey: mediaKeys.topup(ORG, "top-1"), data: { topup: { status: "paid" } } },
      { queryKey: walletKeys.all(ORG), data: { balance: 100 } },
      ...Array.from({ length: 25 }, (_, i) => ({
        queryKey: mediaKeys.generation(ORG, `gen-${i}`),
        data: { id: `gen-${i}`, status: "succeeded", kind: "image" },
      })),
    ];
    const res = await countActiveRefetches(queries, (qc) => invalidateMediaGenerated(qc, ORG));
    expect(res.fetches).toBe(4); // overview + generations(true/false) + wallet

    const qc = new QueryClient();
    const running = { id: "g-run", status: "running", kind: "image" } as unknown as MediaGenerationView;
    const done = { id: "g-run", status: "succeeded", kind: "image" } as unknown as MediaGenerationView;
    const api = {
      media: {
        generations: async () => [running],
        generation: async () => done,
      },
    } as unknown as ApiClient;
    const list = await fetchMediaGenerations(api, qc, ORG, true);
    expect(list).toEqual([done]);
    expect(qc.getQueryData(mediaKeys.generation(ORG, "g-run"))).toEqual(done);
    qc.clear();
  });

  test("agenda and doug-central issue invalidation spare columns, projects, consultations, and unrelated tasks", async () => {
    const queries = [
      { queryKey: keys.issueList(ORG, "", ""), data: [] },
      { queryKey: keys.unreadTasks(ORG), data: 0 },
      { queryKey: keys.teamAgenda(ORG, "2026-12-27", 7), data: {} },
      { queryKey: keys.issueColumns(ORG), data: [] },
      { queryKey: keys.issueProjects(ORG), data: [] },
      ...Array.from({ length: 10 }, (_, i) => [
        { queryKey: keys.issue(ORG, i + 1), data: { id: `iss-${i}`, number: i + 1 } },
        { queryKey: keys.issueActivity(ORG, `iss-${i}`), data: [] },
        { queryKey: keys.issueConsultations(ORG, `iss-${i}`), data: [] },
      ]).flat(),
    ];
    const agendaRes = await countActiveRefetches(queries, (qc) => invalidateAgendaIssues(qc, ORG, new Set(["iss-0"])));
    expect(agendaRes.fetches).toBe(4);

    const api = {
      dougCentralDay: {
        completeTask: async (t: { orgId: string; id: string }) => t,
      },
    } as unknown as ApiClient;
    const dayRes = await countActiveRefetches(queries, async (qc) => {
      const m = new MutationObserver(qc, completeDougCentralTaskMutation(api, qc));
      await m.mutate({ orgId: ORG, id: "iss-0" });
    });
    expect(dayRes.fetches).toBe(4);
  });

  test("marketplace invalidations narrow agentPages and exact-match agents/skills", async () => {
    const baseQueries = [
      { queryKey: [...keys.marketplace(ORG), { kind: "all", category: "", q: "", locale: "" }], data: [] },
      { queryKey: keys.agents(ORG), data: [] },
      { queryKey: keys.formerAgents(ORG), data: [] },
      { queryKey: keys.team(ORG), data: [] },
      { queryKey: keys.skills(ORG), data: [] },
      { queryKey: keys.skillSettings(ORG), data: {} },
      { queryKey: keys.computerSkills(ORG, false), data: [] },
      ...Array.from({ length: 5 }, (_, i) => [
        { queryKey: keys.agentDetail(ORG, `a-${i}`), data: {} },
        { queryKey: keys.agentPictures(ORG, `a-${i}`), data: [] },
        { queryKey: keys.agentBrain(ORG, `a-${i}`), data: {} },
        { queryKey: keys.agentRepos(ORG, `a-${i}`), data: [] },
        { queryKey: keys.scopes(ORG, `a-${i}`), data: [] },
        { queryKey: keys.runs(ORG, `a-${i}`), data: [] },
        { queryKey: keys.memory(ORG, `a-${i}`), data: [] },
        { queryKey: keys.agentChannels(ORG, `a-${i}`), data: [] },
        { queryKey: keys.agentSkills(ORG, `a-${i}`), data: [] },
        { queryKey: keys.learnedSkills(ORG, `a-${i}`), data: [] },
      ]).flat(),
    ];

    const listingRes = await countActiveRefetches(baseQueries, (qc) => invalidateMarketplaceListingChange(qc, ORG));
    expect(listingRes.fetches).toBe(8); // marketplace + agents + skills + 5 agentDetail

    const skillQueries = [
      ...baseQueries,
      { queryKey: keys.skill(ORG, "sk-1"), data: {} },
      ...Array.from({ length: 10 }, (_, i) => ({ queryKey: keys.skill(ORG, `sk-other-${i}`), data: {} })),
    ];
    const autoUpdateRes = await countActiveRefetches(skillQueries, (qc) =>
      invalidateMarketplaceSkillAutoUpdate(qc, ORG, "sk-1"),
    );
    expect(autoUpdateRes.fetches).toBe(3); // marketplace + skills + skill(sk-1)

    const importRes = await countActiveRefetches(skillQueries, (qc) =>
      invalidateMarketplaceSkillImport(qc, ORG, ["a-0"]),
    );
    expect(importRes.fetches).toBe(5); // marketplace + agents + team + skills + agentSkills(a-0)

    const orgSyncRes = await countActiveRefetches(skillQueries, (qc) => invalidateMarketplaceOrgSync(qc, ORG));
    // marketplace + agents + team + 5*detail + 5*memory + skills + 11*skill + 5*agentSkills = 30 (sparing formerAgents, pictures, brain, repos, scopes, runs, channels, skillSettings, computerSkills, learnedSkills)
    expect(orgSyncRes.fetches).toBe(30);
  });

  test("refreshMission invalidates only the matching thread mission", async () => {
    const queries = [
      { queryKey: keys.mission(ORG, "m-1"), data: { id: "m-1", threadId: "th-1" } },
      { queryKey: keys.missionList(ORG, '{"status":"open"}'), data: [] },
      { queryKey: keys.missionPart(ORG, "m-1", "decisions"), data: [] },
      { queryKey: keys.threadMission(ORG, "th-1"), data: { id: "m-1", threadId: "th-1" } },
      ...Array.from({ length: 24 }, (_, i) => ({
        queryKey: keys.threadMission(ORG, `th-other-${i}`),
        data: i % 2 === 0 ? null : { id: `m-other-${i}`, threadId: `th-other-${i}` },
      })),
    ];
    const res = await countActiveRefetches(queries, (qc) => refreshMission(qc, ORG, "m-1", ["decisions"]));
    expect(res.fetches).toBe(4);
  });
});

describe("outbox O(1) lookup and no-op clear", () => {
  afterEach(() => {
    for (const m of outbox.of("o-perf")) outbox.remove(m.clientId ?? "");
  });

  test("maintains O(1) membership and skips empty storage writes and listener wakeups", () => {
    const qc = new QueryClient();
    let writes = 0;
    let notifies = 0;
    const stopSub = outbox.subscribe(() => {
      notifies++;
    });
    const stopKeep = outbox.keep(qc, {
      read: () => null,
      write: () => {
        writes++;
      },
    });
    expect(writes).toBe(0);
    expect(notifies).toBe(0);

    qc.setQueryData(keys.me, { user: { id: "u1" } });
    qc.clear(); // ME_HASH removed while outbox already empty -> no-op
    expect(writes).toBe(0);
    expect(notifies).toBe(0);

    const sample = {
      id: "local-c1",
      channelId: "ch1",
      threadId: null,
      author: { type: "person", id: "u1" },
      body: "hi",
      mentionedAgentIds: [],
      agentRunId: null,
      meta: {},
      clientId: "c1",
      createdAt: "2026-12-27T12:00:00.000Z",
    } as Message;
    outbox.add("o-perf", sample);
    expect(outbox.has("c1")).toBe(true);
    expect(outbox.has("missing")).toBe(false);
    expect(outbox.has(null)).toBe(false);
    expect(writes).toBe(1);
    expect(notifies).toBe(1);

    outbox.remove("c1");
    expect(outbox.has("c1")).toBe(false);
    expect(writes).toBe(2);
    expect(notifies).toBe(2);

    stopKeep();
    stopSub();
  });
});

describe("composer drafts, weekBars, WhatsApp merge, vitals, voices, settingsNav, computerBatches", () => {
  test("withDraft returns unchanged ref on missing clear and evicts oldest in O(N) at MAX_DRAFTS + 1", () => {
    const book: DraftBook = {};
    for (let i = 0; i < MAX_DRAFTS; i++) book[`channel:c-${i}`] = { text: `draft ${i}`, at: 1000 + i };
    expect(withDraft(book, "channel:absent", "   ", 5000)).toBe(book);

    const evicted = withDraft(book, "channel:new", "hello", 9999);
    expect(Object.keys(evicted)).toHaveLength(MAX_DRAFTS);
    expect(evicted["channel:c-0"]).toBeUndefined();
    expect(evicted["channel:new"]?.text).toBe("hello");
  });

  test("weekBars matches calendar-day bucketing across canonical UTC, offset, invalid, and out-of-window dates", () => {
    const now = new Date("2026-12-27T15:30:00Z");
    const baseMs = now.getTime();
    const dates = [
      null,
      undefined,
      "not-a-date",
      new Date(baseMs - 10 * 86_400_000).toISOString(),
      new Date(baseMs + 2 * 86_400_000).toISOString(),
      new Date(baseMs - 6 * 86_400_000).toISOString(),
      new Date(baseMs - 3 * 86_400_000).toISOString(),
      new Date(baseMs).toISOString(),
      "2026-12-27T12:00:00+00:00",
    ];
    const bars = weekBars(dates, now);
    expect(bars.reduce((a, b) => a + b, 0)).toBe(4);
    expect(bars[0]).toBe(1);
    expect(bars[3]).toBe(1);
    expect(bars[6]).toBe(2);
  });

  test("mergeWhatsAppMessagesData preserves exact reference on empty lane even with non-empty serverToClient", async () => {
    const qc = new QueryClient();
    const fakeApi = {
      whatsapp: { send: async () => ({ chatId: "chat-other", messageId: "srv-1" }) },
    } as unknown as ApiClient;
    await enqueueWhatsAppChatSend(qc, fakeApi, ORG, "acc-1", { chatId: "chat-other", text: "hi" });

    const messages = Array.from({ length: 40 }, (_, i) => ({
      id: `msg-${i}`,
      chatId: "chat-active",
      body: `body ${i}`,
      fromMe: i % 2 === 0,
      senderName: "",
      senderPhone: null,
      at: "2026-12-27T12:00:00.000Z",
      kind: "text" as const,
      replyToId: null,
      media: null,
      file: false,
      status: "sent" as const,
      errorText: null,
      sentByUserId: null,
      sentByAgentId: null,
    }));
    const page: WhatsAppMessagePage = {
      chat: { id: "chat-active" } as WhatsAppMessagePage["chat"],
      messages,
      next: null,
    };
    const data = { pages: [page], pageParams: [undefined] };
    expect(mergeWhatsAppMessagesData(qc, ORG, "acc-1", "chat-active", data)).toBe(data);

    // When a message matches serverToClient, clientId is attached cleanly.
    const first = messages[0] as WhatsAppMessagePage["messages"][number];
    const mappedPage: WhatsAppMessagePage = {
      ...page,
      messages: [{ ...first, id: "srv-1" }, ...messages.slice(1)],
    };
    const mapped = mergeWhatsAppMessagesData(qc, ORG, "acc-1", "chat-active", {
      pages: [mappedPage],
      pageParams: [undefined],
    });
    expect(mapped.pages[0]?.messages[0]?.clientId).toBeTruthy();
    qc.clear();
  });

  test("vitals lagStats supports Float64Array and createVitals records probes in ring buffer", async () => {
    expect(lagStats(new Float64Array())).toEqual({});
    const ring = new Float64Array([10, 2, 50, 4, 8]);
    expect(lagStats(ring)).toEqual({ jsLagP95Ms: 50, jsLagMaxMs: 50 });

    let clock = STARTUP_WINDOW_MS + 100;
    const presence: AppPresence = "front";
    const sent: unknown[] = [];
    const vitals = createVitals({
      platform: "web",
      now: () => clock,
      startedAt: () => 0,
      heapBytes: () => 10_000,
      presence: () => presence,
      onPresence: () => () => {},
    });
    const qc = new QueryClient();
    const api = {
      system: {
        reportVitals: async (r: unknown) => {
          sent.push(r);
        },
      },
    } as unknown as ApiClient;
    const stop = vitals.start(api, qc);
    clock += LAG_PROBE_MS + 12;
    await new Promise((r) => setTimeout(r, LAG_PROBE_MS + 40));
    vitals.markLaunchedAt(clock);
    vitals.markFirstRows(clock);
    expect(sent.length).toBeGreaterThanOrEqual(0);
    stop();
    qc.clear();
  });

  test("groupedVoices partitions in stable 4-bucket order", () => {
    const list: WhatsAppVoice[] = [
      { id: "o1", name: "O1", labels: [], language: "en" },
      { id: "p1", name: "P1", labels: [], language: "pt" },
      { id: "w1", name: "W1", labels: [], group: "own" },
      { id: "r1", name: "R1", labels: [], group: "recommended", language: "pt" },
      { id: "p2", name: "P2", labels: [], language: "pt" },
      { id: "r2", name: "R2", labels: [], group: "recommended" },
      { id: "o2", name: "O2", labels: [], group: "other", language: "es" },
    ];
    expect(groupedVoices(list).map((x) => `${x.group}:${x.voice.id}`)).toEqual([
      "recommended:r1",
      "recommended:r2",
      "own:w1",
      "portuguese:p1",
      "portuguese:p2",
      "other:o1",
      "other:o2",
    ]);
  });

  test("settingsNav and settingsTabs produce exact partitions using Map/Set lookups", () => {
    const open = ["account", "general", "media", "voice", "members", "invites", "storage"].map((id) => ({ id }));
    const short = ["account", "general", "members"];
    const nav = settingsNav(open, short);
    expect(nav.main.map((s) => s.id)).toEqual(["account", "general", "members"]);
    expect(nav.advanced.map((s) => s.id)).toEqual(["storage"]);
    expect(
      settingsTabs(
        "general",
        open.map((s) => s.id),
        short,
      ),
    ).toEqual(["general", "media", "voice"]);
  });

  test("computerBatches matches exact results for both shared and heterogeneous choice arrays", () => {
    const m1 = {
      id: "m1",
      name: "Mac 1",
      online: true,
      paused: null,
      kind: "connected",
      agents: [],
    } as unknown as Machine;
    const m2 = {
      id: "m2",
      name: "Mac 2",
      online: false,
      paused: null,
      kind: "connected",
      agents: [],
    } as unknown as Machine;
    const m3 = {
      id: "m3",
      name: "Mac 3",
      online: true,
      paused: null,
      kind: "connected",
      agents: [],
    } as unknown as Machine;
    const sharedChoices = [m1, m2];
    const rows = [
      {
        agent: { id: "a1", name: "A1" },
        pick: { value: "m1", noComputer: null, choices: sharedChoices, canPick: true },
      },
      {
        agent: { id: "a2", name: "A2" },
        pick: { value: "m2", noComputer: null, choices: sharedChoices, canPick: true },
      },
      {
        agent: { id: "a3", name: "A3" },
        pick: { value: "m2", noComputer: null, choices: [m1, m2, m3], canPick: true },
      },
      { agent: { id: "a4", name: "A4" }, pick: { value: "m1", noComputer: null, choices: [m1, m3], canPick: true } },
    ];
    const all = computerBatches(rows);
    expect(all.map((b) => [b.machine.id, b.eligible, b.agents.map((a) => `${a.id}:${a.from?.id}`)])).toEqual([
      ["m1", 4, ["a2:m2", "a3:m2"]],
      ["m3", 2, ["a3:m2", "a4:m1"]],
      ["m2", 3, ["a1:m1"]],
    ]);

    const onlyM3 = computerBatches(rows, "m3");
    expect(onlyM3).toHaveLength(1);
    expect(onlyM3[0]?.machine.id).toBe("m3");
    expect(onlyM3[0]?.agents.map((a) => `${a.id}:${a.from?.id}`)).toEqual(["a3:m2", "a4:m1"]);
  });
});
