import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ApiClient, VideoReview } from "@dougbot/client";
import { keys } from "@dougbot/client/boot";
import { QueryClient } from "@tanstack/react-query";
import { cleanup } from "@testing-library/react";
import { Route as AgentRoute } from "@/routes/org.$orgId.agents.$agentId.index";
import { Route as ApprovalsRoute } from "@/routes/org.$orgId.approvals";
import { Route as DashboardsRoute } from "@/routes/org.$orgId.dashboards.index";
import { Route as DriveRoute } from "@/routes/org.$orgId.drive";
import { Route as KanbanRoute } from "@/routes/org.$orgId.kanban.index";
import { Route as MarketplaceRoute } from "@/routes/org.$orgId.marketplace";
import { Route as MediaRoute } from "@/routes/org.$orgId.media";
import { Route as MeetingsRoute } from "@/routes/org.$orgId.meetings";
import { Route as ReviewDetailRoute } from "@/routes/org.$orgId.review.$reviewId";
import { Route as TaskManagerRoute } from "@/routes/org.$orgId.task-manager";
import { Route as TeamRoute } from "@/routes/org.$orgId.team";
import { Route as ThreadsRoute } from "@/routes/org.$orgId.threads.index";
import { Route as ToolsRoute } from "@/routes/org.$orgId.tools";
import { Route as VideoStudioRoute } from "@/routes/org.$orgId.video-studio.index";
import { Route as WikiRoute } from "@/routes/org.$orgId.wiki";
import { ADA_ID, createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

const WEB_SRC = path.join(import.meta.dir, "../src");
const readSrc = (rel: string) => readFileSync(path.join(WEB_SRC, rel), "utf8");

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

type LoaderArgs = {
  context: { queryClient: QueryClient; api: ApiClient };
  params: Record<string, string>;
  deps?: Record<string, unknown>;
  cause?: "enter" | "stay" | "preload";
};

type AnyRouteWithLoader = { options: { loader?: unknown } };

function runLoader(route: AnyRouteWithLoader, args: LoaderArgs): unknown {
  const loader = route.options.loader;
  expect(loader).toBeTypeOf("function");
  return (loader as (a: LoaderArgs) => unknown)(args);
}

describe("router pending transitions and PagePending skeleton", () => {
  test("main.tsx sets defaultPendingMinMs: 0 and intent preloading so fast transitions never stall", () => {
    const main = readSrc("main.tsx");
    expect(main).toContain('defaultPreload: "intent"');
    expect(main).toMatch(/defaultPendingMinMs:\s*0\b/);
    expect(main).toContain("defaultPendingComponent: PagePending");
  });

  test("PagePending renders skeletons eagerly without lazy chunk waits or blank fallbacks", () => {
    const src = readSrc("components/PagePending.tsx");
    expect(src).not.toContain("lazy(");
    expect(src).not.toContain("Suspense");
    expect(src).toContain('import { ChannelSkeleton } from "@/chat/ChannelSkeleton"');
    expect(src).toContain('import { LoadingPage } from "@/components/LoadingPage"');
    expect(src).toContain("delayMs={0}");
  });
});

describe("route-level lazy splits for VideoReview and AgentPage", () => {
  test("VideoReviewPage stays decoupled from heavy detail modules while org.$orgId.review.$reviewId imports VideoReviewDetailPage", () => {
    const listSrc = readSrc("pages/VideoReviewPage.tsx");
    const detailSrc = readSrc("pages/VideoReviewDetailPage.tsx");
    const detailRouteSrc = readSrc("routes/org.$orgId.review.$reviewId.tsx");

    expect(detailRouteSrc).toContain('from "@/pages/VideoReviewDetailPage"');
    expect(detailRouteSrc).not.toContain('from "@/pages/VideoReviewPage"');

    for (const heavy of [
      "DesignReview",
      "TimelineStudio",
      "ReviewComparison",
      "Storyboard",
      "useStoryboard",
      "Recut",
      "ChangesBox",
      "FrameMark",
      "CommentSteps",
      "recorder",
      "playback",
    ]) {
      expect(listSrc).not.toContain(heavy);
    }
    expect(listSrc).toContain('import("./VideoReviewDetailPage")');
    expect(listSrc).toContain('import("@/components/video-review/SendWork")');
    expect(listSrc).toContain('import("@/components/video-review/TemplateGalleryDialog")');

    for (const lazyTarget of [
      "@/components/design-review/DesignReview",
      "@/components/video-review/TimelineStudio",
      "@/components/video-review/ReviewComparison",
      "@/components/video-review/Storyboard",
      "@/components/video-studio/Recut",
      "@/components/video-review/SendWork",
      "@/components/video-review/ChangesBox",
    ]) {
      expect(detailSrc).toContain(`import("${lazyTarget}")`);
      expect(detailSrc).not.toMatch(new RegExp(`^import\\s+[^;]*from\\s+"${lazyTarget.replace("/", "\\/")}"`, "m"));
    }
  });

  test("AgentPage keeps AgentFront eager and lazy-loads all secondary tabs and dialogs", () => {
    const src = readSrc("pages/AgentPage.tsx");
    expect(src).toContain('import { AgentFront } from "./agent/Front"');

    for (const lazyModule of [
      "./agent/AccessTab",
      "./agent/ActivityTab",
      "./agent/AdvancedTab",
      "./agent/FilesTab",
      "./agent/InstructionsTab",
      "./agent/MemoryTab",
      "./agent/OverviewTab",
      "./agent/PublicCard",
      "./agent/Repos",
      "./agent/SaveBar",
      "./agent/SettingsTab",
      "./agent/UsageTab",
      "./agent/Work",
      "@/components/DeleteAgentDialog",
      "@/components/RightHandSettings",
    ]) {
      expect(src).toContain(`import("${lazyModule}")`);
      expect(src).not.toMatch(new RegExp(`^import\\s+\\{[^}]*\\}\\s+from\\s+"${lazyModule}"`, "m"));
    }
  });

  test("VideoReview list, VideoReview detail, and AgentPage tabs render cleanly across lazy boundaries", async () => {
    const state = seedState();
    const api = createFakeApi(state) as ApiClient;
    const rev: VideoReview = {
      id: "11111111-2222-4333-8444-555555555511",
      medium: "video",
      title: "Teaser produto",
      client: "Acme",
      status: "in_review",
      version: 1,
      artifactId: "a-vid-1",
      cover: null,
      agent: { id: ADA_ID, name: "Ada", handle: "ada" },
      channelId: ENG_ID,
      threadId: null,
      openNotes: 0,
      updatedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      brief: "Validar ritmo de abertura.",
      links: [],
      versions: [
        {
          version: 1,
          artifactId: "a-vid-1",
          note: "",
          light: false,
          pages: [],
          source: false,
          editedBy: null,
          createdAt: new Date().toISOString(),
        },
      ],
      notes: [],
      decidedBy: null,
      decidedAt: null,
    };
    api.videoReviews = {
      list: async () => ({ reviews: [rev] }),
      get: async () => rev,
      videoUrl: () => "/vid.mp4",
      pageUrl: () => "",
      source: async () => "",
      saveDesign: async () => rev,
      addNote: async () => {
        throw new Error("unused");
      },
      addVoiceNote: async () => {
        throw new Error("unused");
      },
      deleteNote: async () => {},
      decide: async () => rev,
      sendWork: async () => rev,
    } as unknown as ApiClient["videoReviews"];

    await renderApp(`/org/${ORG_ID}/review?view=list`, { api });
    await settle(6);
    expect(screen().getByText("Teaser produto")).toBeTruthy();
    cleanup();

    await renderApp(`/org/${ORG_ID}/review/${rev.id}`, { api });
    await settle(6);
    expect(screen().getByRole("heading", { name: "Teaser produto" })).toBeTruthy();
    expect(document.querySelector(".vr-scrub")).toBeTruthy();
    cleanup();

    await renderApp(`/org/${ORG_ID}/agents/${ADA_ID}`, { api });
    await settle(6);
    expect(screen().getByRole("heading", { name: "Ada" })).toBeTruthy();
    cleanup();

    await renderApp(`/org/${ORG_ID}/agents/${ADA_ID}?tab=instructions`, { api });
    await settle(8);
    expect(document.querySelector("textarea")).toBeTruthy();
  });
});

describe("non-blocking route loaders warm exact query keys and tolerate offline failures", () => {
  test("every prefetched org route loader returns synchronously and populates matching query keys", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(keys.me, { user: { id: "user-1", name: "Walter" } });

    const calls: string[] = [];
    const api = {
      videoReviews: {
        get: async (orgId: string, reviewId: string) => {
          calls.push(`videoReviews.get:${orgId}:${reviewId}`);
          return { id: reviewId };
        },
        list: async (orgId: string) => {
          calls.push(`videoReviews.list:${orgId}`);
          return { reviews: [{ id: "rev-1" }] };
        },
      },
      artifacts: {
        folders: async (orgId: string) => {
          calls.push(`artifacts.folders:${orgId}`);
          return { folders: [], counts: {} };
        },
        page: async (orgId: string, filters: unknown) => {
          calls.push(`artifacts.page:${orgId}:${JSON.stringify(filters)}`);
          return { artifacts: [{ id: "art-1" }], nextCursor: null, counts: {} };
        },
        trash: async (orgId: string) => {
          calls.push(`artifacts.trash:${orgId}`);
          return [];
        },
      },
      kanban: {
        list: async (orgId: string) => {
          calls.push(`kanban.list:${orgId}`);
          return { boards: [{ id: "board-1" }] };
        },
      },
      wiki: {
        tree: async (orgId: string) => {
          calls.push(`wiki.tree:${orgId}`);
          return { pages: [] };
        },
        reads: async (orgId: string) => {
          calls.push(`wiki.reads:${orgId}`);
          return [];
        },
      },
      approvals: {
        list: async (orgId: string) => {
          calls.push(`approvals.list:${orgId}`);
          return [{ id: "apr-1" }];
        },
      },
      dashboards: {
        list: async (orgId: string) => {
          calls.push(`dashboards.list:${orgId}`);
          return { boards: [] };
        },
      },
      media: {
        overview: async (orgId: string) => {
          calls.push(`media.overview:${orgId}`);
          return { models: [] };
        },
        generations: async (orgId: string, mine: boolean) => {
          calls.push(`media.generations:${orgId}:${mine}`);
          return [];
        },
      },
      meetings: {
        list: async (orgId: string, opts: { limit?: number }) => {
          calls.push(`meetings.list:${orgId}:${opts.limit}`);
          return { sessions: [] };
        },
        upcoming: async (orgId: string) => {
          calls.push(`meetings.upcoming:${orgId}`);
          return { meetings: [] };
        },
      },
      working: {
        taskManager: async (orgId: string, since?: string, doneToday?: boolean) => {
          calls.push(`working.taskManager:${orgId}:${since ?? "none"}:${String(doneToday)}`);
          return { tasks: [] };
        },
      },
      agents: {
        team: async (orgId: string) => {
          calls.push(`agents.team:${orgId}`);
          return { agents: [] };
        },
        detail: async (orgId: string, agentId: string) => {
          calls.push(`agents.detail:${orgId}:${agentId}`);
          return { id: agentId };
        },
      },
      agentGroups: {
        list: async (orgId: string) => {
          calls.push(`agentGroups.list:${orgId}`);
          return [];
        },
      },
      orgs: {
        overview: async (orgId: string) => {
          calls.push(`orgs.overview:${orgId}`);
          return { proposalsWaitingForMe: 0 };
        },
      },
      routines: {
        list: async (orgId: string) => {
          calls.push(`routines.list:${orgId}`);
          return [];
        },
      },
      marketplace: {
        catalog: async (orgId: string, q?: { locale?: string }) => {
          calls.push(`marketplace.catalog:${orgId}:${q?.locale ?? ""}`);
          return { items: [] };
        },
      },
      threads: {
        list: async (orgId: string, filters: unknown) => {
          calls.push(`threads.list:${orgId}:${JSON.stringify(filters)}`);
          return { threads: [{ id: "thr-1" }], nextCursor: null };
        },
      },
      studio: {
        list: async (orgId: string) => {
          calls.push(`studio.list:${orgId}`);
          return [{ id: "proj-1" }];
        },
      },
      access: {
        get: async (orgId: string, agentId: string) => {
          calls.push(`access.get:${orgId}:${agentId}`);
          return { tools: [] };
        },
      },
    } as unknown as ApiClient;

    document.documentElement.lang = "pt-BR";
    const ctx = { queryClient: qc, api };
    const cases: Array<[string, AnyRouteWithLoader, Record<string, string>, Record<string, unknown>?]> = [
      ["review detail", ReviewDetailRoute, { orgId: ORG_ID, reviewId: "rev-1" }],
      [
        "drive",
        DriveRoute,
        { orgId: ORG_ID },
        { folder: undefined, q: undefined, who: undefined, kind: undefined, sort: undefined, trash: undefined },
      ],
      ["kanban", KanbanRoute, { orgId: ORG_ID }, { tab: undefined }],
      ["wiki", WikiRoute, { orgId: ORG_ID }],
      ["approvals", ApprovalsRoute, { orgId: ORG_ID }],
      ["dashboards", DashboardsRoute, { orgId: ORG_ID }],
      ["media", MediaRoute, { orgId: ORG_ID }],
      ["meetings", MeetingsRoute, { orgId: ORG_ID }, { tab: undefined }],
      ["task-manager", TaskManagerRoute, { orgId: ORG_ID }],
      ["team", TeamRoute, { orgId: ORG_ID }],
      ["tools", ToolsRoute, { orgId: ORG_ID }],
      ["marketplace", MarketplaceRoute, { orgId: ORG_ID }],
      ["threads", ThreadsRoute, { orgId: ORG_ID }, { tab: undefined, channel: ENG_ID }],
      ["video-studio", VideoStudioRoute, { orgId: ORG_ID }, { project: undefined }],
      ["agent", AgentRoute, { orgId: ORG_ID, agentId: ADA_ID }],
    ];

    // Before workspace boot seeds `keys.agents(orgId)`, child loaders must stay out of `/boot`'s way
    // so pages never flash unloaded agent fallbacks ("Agente") or contend with the initial boot read.
    for (const [name, route, params, deps] of cases) {
      const ret = runLoader(route, { context: ctx, params, deps, cause: "enter" });
      expect({ name, ret }).toEqual({ name, ret: undefined });
    }
    await settle(2);
    expect(calls).toEqual([]);

    // Once workspace boot has populated `keys.agents(orgId)`, loaders warm exact query keys synchronously.
    qc.setQueryData(keys.agents(ORG_ID), []);

    for (const [name, route, params, deps] of cases) {
      const ret = runLoader(route, { context: ctx, params, deps, cause: "preload" });
      expect({ name, ret }).toEqual({ name, ret: undefined });
    }

    await settle(4);

    // Exact query keys warmed in TanStack Query cache:
    expect(qc.getQueryData(["org", ORG_ID, "video-reviews", "rev-1"])).toEqual({ id: "rev-1" });
    expect(qc.getQueryData(keys.driveFolders(ORG_ID))).toEqual({ folders: [], counts: {} });
    expect(qc.getQueryData(keys.artifactList(ORG_ID, { folder: { id: null, deep: false } }))).toEqual({
      pages: [{ artifacts: [{ id: "art-1" }], nextCursor: null, counts: {} }],
      pageParams: [""],
    });
    expect(qc.getQueryData(["org", ORG_ID, "kanban", "list"])).toEqual([{ id: "board-1" }]);
    expect(qc.getQueryData(keys.wikiTree(ORG_ID))).toEqual({ pages: [] });
    expect(qc.getQueryData(keys.wikiReads(ORG_ID))).toEqual([]);
    expect(qc.getQueryData(keys.approvals(ORG_ID))).toEqual([{ id: "apr-1" }]);
    expect(qc.getQueryData(keys.dashboardList(ORG_ID))).toEqual({ boards: [] });
    expect(qc.getQueryData(["org", ORG_ID, "media", "overview"])).toEqual({ models: [] });
    expect(qc.getQueryData(["org", ORG_ID, "media", "generations", true])).toEqual([]);
    expect(qc.getQueryData(["meetings", ORG_ID, "list"])).toEqual({ sessions: [] });
    expect(qc.getQueryData(["meetings", ORG_ID, "upcoming"])).toEqual({ meetings: [] });
    const sinceDate = new Date();
    sinceDate.setHours(0, 0, 0, 0);
    expect(qc.getQueryData([...keys.taskManager(ORG_ID), sinceDate.toISOString(), true])).toEqual({ tasks: [] });
    expect(qc.getQueryData([...keys.taskManager(ORG_ID), null, false])).toEqual({ tasks: [] });
    expect(qc.getQueryData(keys.team(ORG_ID))).toEqual({ agents: [] });
    expect(qc.getQueryData(keys.agentGroups(ORG_ID))).toEqual([]);
    expect(qc.getQueryData(keys.overview(ORG_ID))).toEqual({ proposalsWaitingForMe: 0 });
    expect(qc.getQueryData(keys.routines(ORG_ID))).toEqual([]);
    expect(
      qc.getQueryData([...keys.marketplace(ORG_ID), { kind: "all", category: "", q: "", locale: "pt-BR" }]),
    ).toEqual({ items: [] });
    expect(qc.getQueryData(keys.threadList(ORG_ID, { tab: "all", channelId: ENG_ID }))).toEqual({
      pages: [{ threads: [{ id: "thr-1" }], nextCursor: null }],
      pageParams: [""],
    });
    expect(qc.getQueryData(["org", ORG_ID, "video-reviews"])).toEqual([{ id: "rev-1" }]);
    expect(qc.getQueryData(["org", ORG_ID, "video-studio", "user-1"])).toEqual([{ id: "proj-1" }]);
    expect(qc.getQueryData(keys.agentDetail(ORG_ID, ADA_ID))).toEqual({ id: ADA_ID });
    expect(qc.getQueryData(keys.agentAccess(ORG_ID, ADA_ID))).toEqual({ tools: [] });

    // `cause: "stay"` skips redundant refetches while staying on the same route.
    const countBeforeStay = calls.length;
    for (const [, route, params, deps] of cases) {
      runLoader(route, { context: ctx, params, deps, cause: "stay" });
    }
    await settle(2);
    expect(calls.length).toBe(countBeforeStay);
  });

  test("route loaders never throw or reject when offline or when optional endpoints are unavailable", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(keys.me, { user: { id: "user-1", name: "Walter" } });
    qc.setQueryData(keys.agents(ORG_ID), []);
    const offline = () => Promise.reject(new TypeError("Failed to fetch"));
    const offlineApi = {
      videoReviews: { get: offline, list: offline },
      artifacts: { folders: offline, page: offline, trash: offline },
      kanban: { list: offline },
      wiki: { tree: offline, reads: offline },
      approvals: { list: offline },
      dashboards: { list: offline },
      media: { overview: offline, generations: offline },
      meetings: { list: offline, upcoming: offline },
      working: { taskManager: offline },
      agents: { team: offline, detail: offline },
      agentGroups: { list: offline },
      orgs: { overview: offline },
      routines: { list: offline },
      marketplace: { catalog: offline },
      threads: { list: offline },
      studio: { list: offline },
      access: { get: offline },
    } as unknown as ApiClient;
    const minimalApi = {} as unknown as ApiClient;

    const routes: Array<[AnyRouteWithLoader, Record<string, string>, Record<string, unknown>?]> = [
      [ReviewDetailRoute, { orgId: ORG_ID, reviewId: "rev-1" }],
      [DriveRoute, { orgId: ORG_ID }, { trash: false }],
      [KanbanRoute, { orgId: ORG_ID }, { tab: undefined }],
      [WikiRoute, { orgId: ORG_ID }],
      [ApprovalsRoute, { orgId: ORG_ID }],
      [DashboardsRoute, { orgId: ORG_ID }],
      [MediaRoute, { orgId: ORG_ID }],
      [MeetingsRoute, { orgId: ORG_ID }, { tab: undefined }],
      [TaskManagerRoute, { orgId: ORG_ID }],
      [TeamRoute, { orgId: ORG_ID }],
      [ToolsRoute, { orgId: ORG_ID }],
      [MarketplaceRoute, { orgId: ORG_ID }],
      [ThreadsRoute, { orgId: ORG_ID }, { tab: undefined, channel: ENG_ID }],
      [VideoStudioRoute, { orgId: ORG_ID }, { project: undefined }],
      [AgentRoute, { orgId: ORG_ID, agentId: ADA_ID }],
    ];

    for (const api of [offlineApi, minimalApi]) {
      for (const [route, params, deps] of routes) {
        expect(() =>
          runLoader(route, { context: { queryClient: qc, api }, params, deps, cause: "enter" }),
        ).not.toThrow();
      }
    }
    await settle(4);
  });
});
