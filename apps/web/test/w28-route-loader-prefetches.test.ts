import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type ApiClient, ApiError, dougCentralKeys, kanbanKeys, keys, localAppKeys, type Me } from "@dougbot/client";
import { type FetchQueryOptions, QueryClient } from "@tanstack/react-query";
import { Route as CentralRoute } from "@/routes/central";
import { Route as MarketplaceItemRoute } from "@/routes/marketplace.$itemId";
import { Route as MarketplaceIndexRoute } from "@/routes/marketplace.index";
import { Route as AgentMemoryRoute } from "@/routes/org.$orgId.agents.$agentId.memory";
import { Route as AiRoute } from "@/routes/org.$orgId.ai";
import { Route as LocalAppRoute } from "@/routes/org.$orgId.apps.$appId";
import { Route as LocalAppsIndexRoute } from "@/routes/org.$orgId.apps.index";
import { Route as DashboardRoute } from "@/routes/org.$orgId.dashboards.$dashboardId";
import { Route as LiveFileRoute } from "@/routes/org.$orgId.drive_.$fileId";
import { Route as IssueRoute } from "@/routes/org.$orgId.issues.$number";
import { Route as KanbanBoardRoute } from "@/routes/org.$orgId.kanban.$boardId";
import { Route as ProposalsRoute } from "@/routes/org.$orgId.proposals";
import { Route as ThreadRoute } from "@/routes/org.$orgId.threads.$threadId";
import { Route as VideoReviewRoute } from "@/routes/org.$orgId.video-studio.review.$reviewId";
import { Route as WikiSlugRoute } from "@/routes/org.$orgId.wiki_.$slug";

const ORG_ID = "org-1";
const USER_ID = "user-1";

type AnyLoader = (args: {
  context: Record<string, unknown>;
  params: Record<string, string>;
  cause: "enter" | "preload" | "stay";
}) => unknown;

function loaderOf(route: { options: { loader?: unknown } }): AnyLoader {
  expect(typeof route.options.loader).toBe("function");
  return route.options.loader as AnyLoader;
}

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Number.POSITIVE_INFINITY } },
  });
}

function makeMe(over: Partial<Me> = {}): Me {
  return {
    user: {
      id: USER_ID,
      name: "Walter",
      email: "walter@example.com",
      locale: "pt-BR",
      localeAuto: false,
    },
    organizations: [{ id: ORG_ID, name: "Acme", role: "owner" }],
    dougCentral: { enabled: true, offerDismissed: false, startHere: false, shouldOffer: false },
    ...over,
  } as unknown as Me;
}

interface SpyRecord {
  method: string;
  args: unknown[];
}

function createStubApi(options: { reject?: boolean; hold?: boolean; mission404?: boolean } = {}) {
  const calls: SpyRecord[] = [];
  const pending: (() => void)[] = [];
  const respond = <T>(method: string, args: unknown[], value: T): Promise<T> => {
    calls.push({ method, args });
    if (options.hold) {
      return new Promise<T>((resolve) => {
        pending.push(() => resolve(value));
      });
    }
    if (options.reject) return Promise.reject(new Error(`boom:${method}`));
    return Promise.resolve(value);
  };

  const api = {
    account: {
      authConfig: () => respond("account.authConfig", [], { localApps: true }),
    },
    dougCentral: {
      overview: () => respond("dougCentral.overview", [], { workspaces: [], decisions: [], prefs: { enabled: true } }),
    },
    agents: {
      aiCockpit: (orgId: string) => respond("agents.aiCockpit", [orgId], { accounts: [], agents: [] }),
    },
    proposals: {
      list: (orgId: string, filter?: unknown) =>
        respond("proposals.list", filter ? [orgId, filter] : [orgId], [{ id: "prop-1", filter: filter ?? null }]),
    },
    localApps: {
      list: (orgId: string) => respond("localApps.list", [orgId], { apps: [{ id: "app-1", name: "Ledger" }] }),
      get: (orgId: string, appId: string) =>
        respond("localApps.get", [orgId, appId], { app: { id: appId, name: "Ledger" } }),
      document: (orgId: string, appId: string) =>
        respond("localApps.document", [orgId, appId], { document: { html: "<main />", rev: 1 } }),
    },
    dashboards: {
      get: (orgId: string, dashboardId: string) =>
        respond("dashboards.get", [orgId, dashboardId], { id: dashboardId, title: "KPIs", widgets: [] }),
      list: (orgId: string) => respond("dashboards.list", [orgId], { boards: [], homeDashboardId: null }),
    },
    kanban: {
      get: (orgId: string, boardId: string) =>
        respond("kanban.get", [orgId, boardId], { id: boardId, name: "Sprint", lists: [] }),
    },
    issues: {
      get: (orgId: string, num: number) => respond("issues.get", [orgId, num], { id: "iss-42", number: num }),
    },
    threads: {
      get: (orgId: string, threadId: string) =>
        respond("threads.get", [orgId, threadId], { id: threadId, channelId: "ch-1" }),
    },
    missions: {
      ofThread: (orgId: string, threadId: string) => {
        if (options.mission404) {
          calls.push({ method: "missions.ofThread", args: [orgId, threadId] });
          return Promise.reject(new ApiError(404, "mission.not_found", "Not found"));
        }
        return respond("missions.ofThread", [orgId, threadId], { id: "mission-1", threadId });
      },
    },
    memory: {
      list: (orgId: string, agentId: string) =>
        respond("memory.list", [orgId, agentId], [{ id: "mem-1", text: "Uses Bun" }]),
    },
    wiki: {
      tree: (orgId: string) => respond("wiki.tree", [orgId], [{ slug: "processos/onboarding", title: "Onboarding" }]),
      get: (orgId: string, slug: string) => respond("wiki.get", [orgId, slug], { slug, title: "Onboarding", body: "" }),
    },
    artifacts: {
      get: (orgId: string, fileId: string) =>
        respond("artifacts.get", [orgId, fileId], { id: fileId, kind: "spreadsheet", title: "Budget" }),
    },
    videoReviews: {
      get: (orgId: string, reviewId: string) =>
        respond("videoReviews.get", [orgId, reviewId], { id: reviewId, title: "Launch Cut" }),
    },
    marketplace: {
      publicCatalog: (locale: string) =>
        respond("marketplace.publicCatalog", [locale], { items: [{ id: "bot-1", locale }] }),
      publicItem: (itemId: string, locale: string) =>
        respond("marketplace.publicItem", [itemId, locale], { id: itemId, locale, kind: "bot" }),
    },
  } as unknown as ApiClient;

  return {
    api,
    calls,
    flush: () => {
      while (pending.length > 0) pending.shift()?.();
    },
  };
}

interface RouteCase {
  name: string;
  file: string;
  route: { options: { loader?: unknown } };
  orgScoped: boolean;
  params: Record<string, string>;
  seedCache?: (qc: QueryClient) => void;
  expectedQueries: {
    key: readonly unknown[];
    data: unknown;
    staleTime?: number;
    retry?: false;
  }[];
  expectedMethods: string[];
}

const CASES: RouteCase[] = [
  {
    name: "/central",
    file: "central.tsx",
    route: CentralRoute,
    orgScoped: false,
    params: {},
    seedCache: (qc) => qc.setQueryData(keys.me, makeMe()),
    expectedQueries: [
      {
        key: [...dougCentralKeys.overview, USER_ID],
        data: { workspaces: [], decisions: [], prefs: { enabled: true } },
        staleTime: 10_000,
        retry: false,
      },
    ],
    expectedMethods: ["dougCentral.overview"],
  },
  {
    name: "/org/$orgId/ai",
    file: "org.$orgId.ai.tsx",
    route: AiRoute,
    orgScoped: true,
    params: { orgId: ORG_ID },
    expectedQueries: [
      {
        key: keys.aiCockpit(ORG_ID),
        data: { accounts: [], agents: [] },
        retry: false,
      },
    ],
    expectedMethods: ["agents.aiCockpit"],
  },
  {
    name: "/org/$orgId/proposals",
    file: "org.$orgId.proposals.tsx",
    route: ProposalsRoute,
    orgScoped: true,
    params: { orgId: ORG_ID },
    expectedQueries: [
      {
        key: keys.proposals(ORG_ID),
        data: [{ id: "prop-1", filter: null }],
      },
    ],
    expectedMethods: ["proposals.list"],
  },
  {
    name: "/org/$orgId/apps/",
    file: "org.$orgId.apps.index.tsx",
    route: LocalAppsIndexRoute,
    orgScoped: true,
    params: { orgId: ORG_ID },
    seedCache: (qc) => qc.setQueryData(keys.authConfig, { localApps: true }),
    expectedQueries: [
      {
        key: localAppKeys.list(ORG_ID),
        data: [{ id: "app-1", name: "Ledger" }],
        staleTime: 15_000,
      },
    ],
    expectedMethods: ["localApps.list"],
  },
  {
    name: "/org/$orgId/apps/$appId",
    file: "org.$orgId.apps.$appId.tsx",
    route: LocalAppRoute,
    orgScoped: true,
    params: { orgId: ORG_ID, appId: "app-1" },
    seedCache: (qc) => qc.setQueryData(keys.authConfig, { localApps: true }),
    expectedQueries: [
      {
        key: localAppKeys.one(ORG_ID, "app-1"),
        data: { id: "app-1", name: "Ledger" },
        staleTime: 15_000,
      },
      {
        key: localAppKeys.doc(ORG_ID, "app-1"),
        data: { html: "<main />", rev: 1 },
        staleTime: 15_000,
      },
    ],
    expectedMethods: ["localApps.get", "localApps.document"],
  },
  {
    name: "/org/$orgId/dashboards/$dashboardId",
    file: "org.$orgId.dashboards.$dashboardId.tsx",
    route: DashboardRoute,
    orgScoped: true,
    params: { orgId: ORG_ID, dashboardId: "dash-1" },
    expectedQueries: [
      {
        key: keys.dashboard(ORG_ID, "dash-1"),
        data: { id: "dash-1", title: "KPIs", widgets: [] },
        staleTime: 30_000,
      },
      {
        key: keys.dashboardList(ORG_ID),
        data: { boards: [], homeDashboardId: null },
        staleTime: 30_000,
      },
    ],
    expectedMethods: ["dashboards.get", "dashboards.list"],
  },
  {
    name: "/org/$orgId/kanban/$boardId",
    file: "org.$orgId.kanban.$boardId.tsx",
    route: KanbanBoardRoute,
    orgScoped: true,
    params: { orgId: ORG_ID, boardId: "board-1" },
    expectedQueries: [
      {
        key: kanbanKeys.board(ORG_ID, "board-1", false),
        data: { id: "board-1", name: "Sprint", lists: [] },
        staleTime: 15_000,
      },
    ],
    expectedMethods: ["kanban.get"],
  },
  {
    name: "/org/$orgId/issues/$number",
    file: "org.$orgId.issues.$number.tsx",
    route: IssueRoute,
    orgScoped: true,
    params: { orgId: ORG_ID, number: "42" },
    expectedQueries: [
      {
        key: keys.issue(ORG_ID, 42),
        data: { id: "iss-42", number: 42 },
      },
    ],
    expectedMethods: ["issues.get"],
  },
  {
    name: "/org/$orgId/threads/$threadId",
    file: "org.$orgId.threads.$threadId.tsx",
    route: ThreadRoute,
    orgScoped: true,
    params: { orgId: ORG_ID, threadId: "thread-1" },
    expectedQueries: [
      {
        key: keys.threadInfo(ORG_ID, "thread-1"),
        data: { id: "thread-1", channelId: "ch-1" },
        staleTime: 15_000,
      },
      {
        key: keys.threadMission(ORG_ID, "thread-1"),
        data: { id: "mission-1", threadId: "thread-1" },
        staleTime: 15_000,
      },
    ],
    expectedMethods: ["threads.get", "missions.ofThread"],
  },
  {
    name: "/org/$orgId/agents/$agentId/memory",
    file: "org.$orgId.agents.$agentId.memory.tsx",
    route: AgentMemoryRoute,
    orgScoped: true,
    params: { orgId: ORG_ID, agentId: "agent-1" },
    expectedQueries: [
      {
        key: keys.memory(ORG_ID, "agent-1"),
        data: [{ id: "mem-1", text: "Uses Bun" }],
      },
      {
        key: keys.openProposals(ORG_ID),
        data: [{ id: "prop-1", filter: { status: "pending" } }],
      },
    ],
    expectedMethods: ["memory.list", "proposals.list"],
  },
  {
    name: "/org/$orgId/wiki_/$slug",
    file: "org.$orgId.wiki_.$slug.tsx",
    route: WikiSlugRoute,
    orgScoped: true,
    params: { orgId: ORG_ID, slug: "processos/onboarding" },
    expectedQueries: [
      {
        key: keys.wikiTree(ORG_ID),
        data: [{ slug: "processos/onboarding", title: "Onboarding" }],
        staleTime: 30_000,
      },
      {
        key: keys.wikiPage(ORG_ID, "processos/onboarding"),
        data: { slug: "processos/onboarding", title: "Onboarding", body: "" },
        retry: false,
      },
    ],
    expectedMethods: ["wiki.tree", "wiki.get"],
  },
  {
    name: "/org/$orgId/drive_/$fileId",
    file: "org.$orgId.drive_.$fileId.tsx",
    route: LiveFileRoute,
    orgScoped: true,
    params: { orgId: ORG_ID, fileId: "file-1" },
    expectedQueries: [
      {
        key: keys.artifact(ORG_ID, "file-1"),
        data: { id: "file-1", kind: "spreadsheet", title: "Budget" },
        staleTime: 0,
      },
    ],
    expectedMethods: ["artifacts.get"],
  },
  {
    name: "/org/$orgId/video-studio/review/$reviewId",
    file: "org.$orgId.video-studio.review.$reviewId.tsx",
    route: VideoReviewRoute,
    orgScoped: true,
    params: { orgId: ORG_ID, reviewId: "review-1" },
    expectedQueries: [
      {
        key: ["org", ORG_ID, "video-reviews", "review-1"],
        data: { id: "review-1", title: "Launch Cut" },
      },
    ],
    expectedMethods: ["videoReviews.get"],
  },
  {
    name: "/marketplace/",
    file: "marketplace.index.tsx",
    route: MarketplaceIndexRoute,
    orgScoped: false,
    params: {},
    seedCache: (qc) => qc.setQueryData(keys.me, makeMe()),
    expectedQueries: [
      {
        key: ["marketplace-public", "pt-BR"],
        data: { items: [{ id: "bot-1", locale: "pt-BR" }] },
        staleTime: 5 * 60_000,
      },
    ],
    expectedMethods: ["marketplace.publicCatalog"],
  },
  {
    name: "/marketplace/$itemId",
    file: "marketplace.$itemId.tsx",
    route: MarketplaceItemRoute,
    orgScoped: false,
    params: { itemId: "item-1" },
    seedCache: (qc) => qc.setQueryData(keys.me, makeMe()),
    expectedQueries: [
      {
        key: ["marketplace-public", "pt-BR", "item-1"],
        data: { id: "item-1", locale: "pt-BR", kind: "bot" },
        staleTime: 5 * 60_000,
        retry: false,
      },
    ],
    expectedMethods: ["marketplace.publicItem"],
  },
];

async function drainMicrotasks() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("non-blocking route loader prefetches across 15 routes", () => {
  test("covers all 15 routes and skips prefetch completely on cause === 'stay'", async () => {
    expect(CASES).toHaveLength(15);
    for (const c of CASES) {
      const qc = makeQueryClient();
      c.seedCache?.(qc);
      const spy = spyOn(qc, "prefetchQuery");
      const { api, calls } = createStubApi();
      const loader = loaderOf(c.route);
      const out = loader({ context: { queryClient: qc, api }, params: c.params, cause: "stay" });
      await drainMicrotasks();
      expect({ route: c.name, out, prefetches: spy.mock.calls.length, calls }).toEqual({
        route: c.name,
        out: undefined,
        prefetches: 0,
        calls: [],
      });
    }
  });

  for (const cause of ["preload", "enter"] as const) {
    test(`prefetches exact queryKey, queryFn shape, staleTime, and retry on cause === '${cause}'`, async () => {
      for (const c of CASES) {
        const qc = makeQueryClient();
        c.seedCache?.(qc);
        const captured: FetchQueryOptions<unknown, Error, unknown, readonly unknown[]>[] = [];
        const original = qc.prefetchQuery.bind(qc);
        qc.prefetchQuery = ((opts: FetchQueryOptions<unknown, Error, unknown, readonly unknown[]>) => {
          captured.push(opts);
          return original(opts);
        }) as typeof qc.prefetchQuery;

        const { api, calls } = createStubApi();
        const loader = loaderOf(c.route);
        const out = loader({ context: { queryClient: qc, api }, params: c.params, cause });
        expect(out).toBeUndefined();
        await drainMicrotasks();

        expect(calls.map((x) => x.method)).toEqual(c.expectedMethods);
        expect(captured.length).toBe(c.expectedQueries.length);
        for (const [i, exp] of c.expectedQueries.entries()) {
          const opts = captured[i];
          expect(opts?.queryKey).toEqual(exp.key);
          expect(opts?.staleTime).toBe(exp.staleTime);
          expect(opts?.retry).toBe(exp.retry);
          expect(qc.getQueryData(exp.key)).toEqual(exp.data);
        }
      }
    });
  }

  test("returns synchronously without awaiting slow network promises on all 15 routes", async () => {
    for (const c of CASES) {
      const qc = makeQueryClient();
      c.seedCache?.(qc);
      const { api, calls, flush } = createStubApi({ hold: true });
      const loader = loaderOf(c.route);
      const out = loader({ context: { queryClient: qc, api }, params: c.params, cause: "enter" });
      expect(out).toBeUndefined();
      expect(calls.map((x) => x.method)).toEqual(c.expectedMethods);
      for (const exp of c.expectedQueries) {
        expect(qc.getQueryData(exp.key)).toBeUndefined();
      }
      flush();
      await drainMicrotasks();
      for (const exp of c.expectedQueries) {
        expect(qc.getQueryData(exp.key)).toEqual(exp.data);
      }
    }
  });

  test("guards invalid issue numbers without calling api.issues.get", async () => {
    const loader = loaderOf(IssueRoute);
    for (const bad of ["0", "-1", "abc", "NaN", "Infinity", "1.5", ""]) {
      const qc = makeQueryClient();
      const { api, calls } = createStubApi();
      const out = loader({ context: { queryClient: qc, api }, params: { orgId: ORG_ID, number: bad }, cause: "enter" });
      await drainMicrotasks();
      expect({ bad, out, calls }).toEqual({ bad, out: undefined, calls: [] });
    }
  });

  test("guards auth/feature preconditions on /central, /marketplace/, /marketplace/$itemId, and /apps*", async () => {
    // /central skips when me is absent or dougCentral is unsupported.
    for (const me of [undefined, null, makeMe({ dougCentral: undefined })]) {
      const qc = makeQueryClient();
      if (me !== undefined) qc.setQueryData(keys.me, me);
      const { api, calls } = createStubApi();
      loaderOf(CentralRoute)({ context: { queryClient: qc, api }, params: {}, cause: "enter" });
      await drainMicrotasks();
      expect(calls).toEqual([]);
    }

    // /marketplace/ skips when me is absent (signed-out).
    {
      const qc = makeQueryClient();
      const { api, calls } = createStubApi();
      loaderOf(MarketplaceIndexRoute)({ context: { queryClient: qc, api }, params: {}, cause: "enter" });
      await drainMicrotasks();
      expect(calls).toEqual([]);
    }

    // /marketplace/$itemId works signed-out using fallback locale and never calls publicCatalog.
    {
      const qc = makeQueryClient();
      const { api, calls } = createStubApi();
      loaderOf(MarketplaceItemRoute)({
        context: { queryClient: qc, api },
        params: { itemId: "item-public" },
        cause: "enter",
      });
      await drainMicrotasks();
      expect(calls).toEqual([{ method: "marketplace.publicItem", args: ["item-public", "en"] }]);
      expect(qc.getQueryData(["marketplace-public", "en", "item-public"])).toEqual({
        id: "item-public",
        locale: "en",
        kind: "bot",
      });
    }

    // /apps and /apps/$appId skip when authConfig.localApps is false, and chain authConfig when uncached.
    const appRoutes: {
      route: { options: { loader?: unknown } };
      params: Record<string, string>;
      expected: string[];
    }[] = [
      { route: LocalAppsIndexRoute, params: { orgId: ORG_ID }, expected: ["account.authConfig", "localApps.list"] },
      {
        route: LocalAppRoute,
        params: { orgId: ORG_ID, appId: "app-1" },
        expected: ["account.authConfig", "localApps.get", "localApps.document"],
      },
    ];
    for (const routeCase of appRoutes) {
      const qcOff = makeQueryClient();
      qcOff.setQueryData(keys.authConfig, { localApps: false });
      const off = createStubApi();
      loaderOf(routeCase.route)({
        context: { queryClient: qcOff, api: off.api },
        params: routeCase.params,
        cause: "enter",
      });
      await drainMicrotasks();
      expect(off.calls).toEqual([]);

      const qcUncached = makeQueryClient();
      const uncached = createStubApi();
      const out = loaderOf(routeCase.route)({
        context: { queryClient: qcUncached, api: uncached.api },
        params: routeCase.params,
        cause: "enter",
      });
      expect(out).toBeUndefined();
      await drainMicrotasks();
      expect(uncached.calls.map((c) => c.method)).toEqual(routeCase.expected);
    }
  });

  test("caches null for 404 thread mission exactly like useThreadMission", async () => {
    const qc = makeQueryClient();
    const { api } = createStubApi({ mission404: true });
    loaderOf(ThreadRoute)({
      context: { queryClient: qc, api },
      params: { orgId: ORG_ID, threadId: "thread-plain" },
      cause: "enter",
    });
    await drainMicrotasks();
    expect(qc.getQueryData(keys.threadInfo(ORG_ID, "thread-plain"))).toEqual({
      id: "thread-plain",
      channelId: "ch-1",
    });
    expect(qc.getQueryData(keys.threadMission(ORG_ID, "thread-plain"))).toBeNull();
  });

  test("skips org-scoped prefetches when parent context reports missing or suspended membership", async () => {
    for (const c of CASES.filter((x) => x.orgScoped)) {
      for (const membership of [undefined, { id: ORG_ID, standing: { state: "suspended" } }]) {
        const qc = makeQueryClient();
        c.seedCache?.(qc);
        const { api, calls } = createStubApi();
        loaderOf(c.route)({
          context: { queryClient: qc, api, membership },
          params: c.params,
          cause: "enter",
        });
        await drainMicrotasks();
        expect({ route: c.name, membership, calls }).toEqual({ route: c.name, membership, calls: [] });
      }
    }
  });

  test("tolerates missing optional API namespaces/methods and rejecting APIs with zero unhandled rejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      for (const c of CASES) {
        const qcEmpty = makeQueryClient();
        c.seedCache?.(qcEmpty);
        expect(() =>
          loaderOf(c.route)({
            context: { queryClient: qcEmpty, api: {} as ApiClient },
            params: c.params,
            cause: "enter",
          }),
        ).not.toThrow();

        const qcFail = makeQueryClient();
        c.seedCache?.(qcFail);
        const { api } = createStubApi({ reject: true });
        expect(() =>
          loaderOf(c.route)({
            context: { queryClient: qcFail, api },
            params: c.params,
            cause: "enter",
          }),
        ).not.toThrow();
      }
      await drainMicrotasks();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("keeps all 15 route files free of full @dougbot/client barrel imports", () => {
    const routesDir = join(import.meta.dir, "../src/routes");
    for (const c of CASES) {
      const source = readFileSync(join(routesDir, c.file), "utf8");
      expect({ file: c.file, barrel: /from\s+["']@dougbot\/client["']/.test(source) }).toEqual({
        file: c.file,
        barrel: false,
      });
    }
  });
});
