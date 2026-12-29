import { afterEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ApiClient,
  ApiProvider,
  type AppNotification,
  type Approval,
  keys,
  type OrgSummary,
  useAuthConfig,
} from "@dougbot/client";
import { LiveQueryClient } from "@dougbot/client/lib/live-query-client";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AppStateLike } from "../src/providers/query";

const kept = new Map<string, string>();

mock.module("expo-secure-store", () => ({
  getItem: (key: string) => kept.get(key) ?? null,
  setItem: (key: string, value: string) => void kept.set(key, value),
  getItemAsync: async (key: string) => kept.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => void kept.set(key, value),
  deleteItemAsync: async (key: string) => void kept.delete(key),
}));
mock.module("expo-constants", () => ({ default: {} }));
mock.module("expo-crypto", () => ({
  randomUUID: () => "00000000-0000-4000-8000-000000000000",
  getRandomBytes: (n: number) => new Uint8Array(n),
}));
mock.module("expo-linking", () => ({ createURL: (path: string) => `agenteschat://${path}` }));
mock.module("expo-web-browser", () => ({ openAuthSessionAsync: async () => ({ type: "cancel" }) }));
mock.module("expo-device", () => ({ isDevice: false, modelName: "Test" }));
mock.module("expo-file-system", () => ({
  File: class {},
  Directory: class {},
  Paths: { cache: "/tmp", document: "/tmp" },
}));
mock.module("expo-notifications", () => ({
  getPresentedNotificationsAsync: async () => [],
  dismissNotificationAsync: async () => undefined,
  setBadgeCountAsync: async () => true,
}));
mock.module("expo-router", () => ({
  useFocusEffect: () => undefined,
}));
mock.module("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
}));
mock.module("@/features/portal/hooks", () => ({
  usePortalOn: () => Boolean(useAuthConfig().data?.approvalPortal ?? true),
}));
mock.module("@/providers/org", () => ({
  useOrg: () => ({
    orgId: "o1",
    org: { id: "o1", name: "Acme", role: "member", hiddenTools: [] } as unknown as OrgSummary,
  }),
}));
mock.module("@/providers/realtime", () => ({ useRealtime: () => ({ connection: null }) }));
mock.module("@/ui", () => ({
  haptics: { light: () => undefined },
  rememberAgentLooks: () => undefined,
  useTheme: () => ({ colors: {} }),
  useToast: () => () => undefined,
}));
mock.module("@/ui/navigation", () => ({
  router: { push: () => undefined, navigate: () => undefined },
}));
mock.module("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: "pt-BR" } }),
}));

const { handleUserEvent } = await import("../src/features/shared/userEvents");
const { bindFocusToAppState } = await import("../src/providers/query");
const { createAppStateActiveBridge, createClockHub, useBootSettled } = await import("../src/features/shared/hooks");
const { hasExpiringPendingApprovals, MISSIONS_WAITING_QUERY, useWaitingApprovals } = await import(
  "../src/features/shared/queries"
);
const { useTabPlaceCount, useTabPlaceMeta, useTabPlaces } = await import("../src/features/shell/useTabPlaces");
const { refetchIfStale } = await import("../src/features/activity/useDecisions");
const { rememberPlaceIfChanged } = await import("../src/features/me/useStart");

const MOBILE = join(import.meta.dir, "..");
const readMobile = (rel: string) => readFileSync(join(MOBILE, rel), "utf8");
const readClient = (rel: string) => readFileSync(join(MOBILE, "../../packages/client/src", rel), "utf8");

function fakeAppState(initial: "active" | "inactive" | "background" = "active") {
  let current: "active" | "inactive" | "background" = initial;
  const listeners: Array<(state: "active" | "inactive" | "background") => void> = [];
  const appState: AppStateLike = {
    get currentState() {
      return current;
    },
    addEventListener: (_type, listener) => {
      const fn = listener as (state: "active" | "inactive" | "background") => void;
      listeners.push(fn);
      return {
        remove: () => {
          const i = listeners.indexOf(fn);
          if (i >= 0) listeners.splice(i, 1);
        },
      };
    },
  };
  return {
    appState,
    emit(next: "active" | "inactive" | "background") {
      current = next;
      for (const listener of [...listeners]) listener(next);
    },
  };
}

const dummyApi = {
  account: {
    me: async () => ({ user: { id: "u1", name: "Ana", email: "a@b.c" }, organizations: [] }),
    authConfig: async () => ({ approvalPortal: true }),
  },
  chat: {
    channels: async () => [],
    dms: async () => [],
  },
  agents: {
    list: async () => [],
    former: async () => [],
  },
  orgs: {
    members: async () => [],
    sidebarView: async () => ({ hiddenAgents: [] }),
  },
  reads: {
    unreadThreads: async () => ({ count: 0, waiting: 0 }),
  },
  missions: {
    list: async () => ({ missions: [], counts: { open: 0, waitingYou: 0, done: 0 } }),
  },
  portal: {
    toSchedule: async () => ({ items: [] }),
  },
  videoReviews: {
    list: async () => [],
  },
  approvals: {
    list: async () => [],
  },
} as unknown as ApiClient;

const ApiProviderNode = ApiProvider as (props: { client: ApiClient; children?: ReactNode }) => ReactNode;

function renderWithQuery(qc: QueryClient, node: ReactNode) {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client: qc }, createElement(ApiProviderNode, { client: dummyApi }, node)),
  );
}

afterEach(() => {
  focusManager.setFocused(undefined);
});

describe("mobile realtime event storm prevention", () => {
  test("notification.upserted and approval.* update cache directly without invalidating channels, dms, or approvals", () => {
    const qc = new QueryClient();
    const orgId = "o1";
    qc.setQueryData(keys.channels(orgId), [{ id: "c1", name: "general", unreadCount: 0 }]);
    qc.setQueryData(keys.dms(orgId), [{ channelId: "dm1", unreadCount: 0 }]);
    qc.setQueryData(keys.approvals(orgId), []);
    qc.setQueryData(keys.notificationCount(orgId), { unread: 0, waiting: 0 });

    const invalidated: string[] = [];
    const origInvalidate = qc.invalidateQueries.bind(qc);
    qc.invalidateQueries = ((filters?: { queryKey?: readonly unknown[] }, options?: unknown) => {
      if (filters?.queryKey) invalidated.push(JSON.stringify(filters.queryKey));
      return origInvalidate(filters as never, options as never);
    }) as typeof qc.invalidateQueries;

    const notif = {
      id: "n1",
      kind: "mention",
      waiting: false,
      readAt: null,
      doneAt: null,
      snoozedUntil: null,
      actors: [],
      count: 1,
      groupKey: "g1",
      source: { channelId: "c1" },
      latest: {},
      createdAt: "2026-12-28T10:00:00.000Z",
      updatedAt: "2026-12-28T10:00:00.000Z",
    } as unknown as AppNotification;

    for (let i = 0; i < 5; i++) {
      handleUserEvent(qc, dummyApi, orgId, {
        type: "notification.upserted",
        notification: { ...notif, id: `n${i}` },
        alert: false,
      });
    }

    const channelsKey = JSON.stringify(keys.channels(orgId));
    const dmsKey = JSON.stringify(keys.dms(orgId));
    const approvalsKey = JSON.stringify(keys.approvals(orgId));

    expect(invalidated.filter((k) => k === channelsKey)).toHaveLength(0);
    expect(invalidated.filter((k) => k === dmsKey)).toHaveLength(0);

    const pendingApproval = {
      id: "a1",
      orgId,
      agentId: "ag1",
      channelId: "c1",
      status: "pending",
      canDecide: true,
      tool: "send",
      title: "Send update",
      expiresAt: "2026-12-29T10:00:00.000Z",
      createdAt: "2026-12-28T10:00:00.000Z",
    } as unknown as Approval;

    handleUserEvent(qc, dummyApi, orgId, { type: "approval.created", approval: pendingApproval });
    handleUserEvent(qc, dummyApi, orgId, {
      type: "approval.decided",
      approval: { ...pendingApproval, status: "approved", canDecide: false },
    });

    expect(invalidated.filter((k) => k === approvalsKey)).toHaveLength(0);
    const cached = qc.getQueryData<Approval[]>(keys.approvals(orgId));
    expect(cached).toHaveLength(1);
    expect(cached?.[0]?.status).toBe("approved");
    expect(qc.getQueryData<Approval>(keys.approval(orgId, "a1"))?.status).toBe("approved");
  });
});

describe("transient iOS AppState inactive transitions", () => {
  test("bindFocusToAppState ignores active -> inactive -> active and only refetches after real background", () => {
    const qc = new LiveQueryClient();
    let refreshOpenChatCalls = 0;
    qc.refreshOpenChat = () => {
      refreshOpenChatCalls++;
    };
    let focusedFalse = 0;
    let focusedTrue = 0;
    const unsub = focusManager.subscribe((focused) => {
      if (focused) focusedTrue++;
      else focusedFalse++;
    });
    const fake = fakeAppState("active");
    const unbind = bindFocusToAppState(qc, fake.appState);

    for (let i = 0; i < 5; i++) {
      fake.emit("inactive");
      fake.emit("active");
    }
    expect(focusedFalse).toBe(0);
    expect(focusedTrue).toBe(0);
    expect(refreshOpenChatCalls).toBe(0);

    // Real background round-trip: active -> inactive -> background -> inactive -> active.
    fake.emit("inactive");
    fake.emit("background");
    expect(focusedFalse).toBe(1);
    expect(focusedTrue).toBe(0);

    fake.emit("inactive");
    expect(focusedTrue).toBe(0);
    expect(refreshOpenChatCalls).toBe(0);

    fake.emit("active");
    expect(focusedTrue).toBe(1);
    expect(refreshOpenChatCalls).toBe(1);

    unbind();
    unsub();
  });

  test("clockHub AppState bridge ignores transient inactive overlays and only stops/restarts across background", () => {
    let now = 10_000;
    let nextId = 1;
    const intervals = new Map<number, () => void>();
    let bridge: ((s: "active" | "inactive" | "background") => void) | null = null;
    const hub = createClockHub({
      now: () => now,
      setInterval: (fn) => {
        const id = nextId++;
        intervals.set(id, fn);
        return id;
      },
      clearInterval: (id) => void intervals.delete(id as number),
      active: () => true,
      watchActive: (listener) => {
        bridge = createAppStateActiveBridge("active", listener);
      },
    });
    let ticks = 0;
    const off = hub.subscribe(30_000, () => {
      ticks++;
    });
    expect(hub.running()).toBe(1);

    // Five iOS inactive bounces trigger zero listener ticks and keep the existing interval intact.
    for (let i = 0; i < 5; i++) {
      now += 1_000;
      bridge?.("inactive");
      bridge?.("active");
    }
    expect(ticks).toBe(0);
    expect(hub.running()).toBe(1);

    // Real background stops all intervals; returning to active restarts and emits one fresh tick.
    bridge?.("background");
    expect(hub.running()).toBe(0);
    now += 5_000;
    bridge?.("inactive");
    expect(hub.running()).toBe(0);
    bridge?.("active");
    expect(hub.running()).toBe(1);
    expect(ticks).toBe(1);
    expect(hub.read(30_000)).toBe(now);
    off();
  });

  test("PushProvider only runs foreground permission check when returning from background", () => {
    const push = readMobile("src/providers/push.tsx");
    expect(push).toContain('let inBackground = AppState.currentState === "background";');
    expect(push).toContain('else if (state === "active" && inBackground)');
  });
});

describe("cold-start boot gating and query consolidation", () => {
  test("useBootSettled returns false before boot lands and true once keys.boot(orgId) is seeded", () => {
    const qc = new QueryClient();
    let settled: boolean | null = null;
    function Probe() {
      settled = useBootSettled("o1");
      return null;
    }

    renderWithQuery(qc, createElement(Probe));
    expect(settled === false).toBe(true);

    qc.setQueryData(keys.boot("o1"), Date.now());
    renderWithQuery(qc, createElement(Probe));
    expect(settled === true).toBe(true);
  });

  test("secondary T=0 queries gate behind useBootSettled, consolidate waiting missions, and gate serverUpdate & portalOverview", () => {
    const clientQueries = readClient("api/queries.ts");
    expect(clientQueries).toContain("export const useServerUpdate = (enabled = true) =>");
    expect(clientQueries).toMatch(/useApiQuery\(keys\.serverUpdate,[\s\S]{0,120}enabled,/);

    const chats = readMobile("src/features/chats/ChatsScreen.tsx");
    expect(chats).toContain("const booted = useBootSettled(orgId);");
    expect(chats).toContain("usePortalOverview(orgId, !lab && !personal && portalOn && booted)");
    expect(chats).toContain('useServerUpdate(Boolean(me.data?.updateAvailable || org?.role === "owner") && booted)');
    expect(chats).toContain("useArchivedChannels(orgId, booted)");
    expect(chats).toContain("useAiLimits(orgId, booted)");
    expect(chats).toContain("enabled: !lab && booted");
    expect(chats).toContain("enabled: lab && booted");

    const sharedQueries = readMobile("src/features/shared/queries.ts");
    expect(sharedQueries).toContain('export const MISSIONS_WAITING_QUERY = { status: "waiting_you" } as const;');
    expect(sharedQueries).toContain("useMissionList(orgId, MISSIONS_WAITING_QUERY, booted)");
    expect(sharedQueries).toContain('useMissionList(orgId, { status: "active" }, booted)');
    expect(sharedQueries).toContain("useThreadList(orgId, THREAD_LIST, booted)");
    expect(sharedQueries).toContain("useWhatsApp(orgId, booted && whatsappOn)");

    const waitingItems = readMobile("src/features/chats/useWaitingItems.ts");
    expect(waitingItems).toContain("useBootSettled(orgId)");
    expect(waitingItems).toContain("useMissionList(orgId, MISSIONS_WAITING_QUERY, booted)");
    expect(waitingItems).toContain("useWaitingNotifications(orgId, booted)");
    expect(MISSIONS_WAITING_QUERY).toEqual({ status: "waiting_you" });

    const tabPlaces = readMobile("src/features/shell/useTabPlaces.ts");
    expect(tabPlaces).toContain("useVideoReviews(orgId, booted)");
    expect(tabPlaces).toContain("usePortalToSchedule(orgId, shown && booted)");

    const statusHooks = readMobile("src/features/status/hooks.ts");
    expect(statusHooks).toContain("useBootSettled(orgId)");
    expect(statusHooks).toContain("useAgentStatuses(orgId, booted)");
    expect(statusHooks).toContain("useAiStatus(orgId, booted)");

    const setupWait = readMobile("src/features/computer/SetupWait.tsx");
    expect(setupWait).toContain("useComputerSetup(orgId, booted)");
  });
});

describe("root and shell re-render isolation", () => {
  test("useTabPlaceCount and useTabPlaceMeta mount far fewer query cache entries than useTabPlaces", () => {
    const qcCount = new QueryClient();
    let countValue = 0;
    function CountProbe() {
      countValue = useTabPlaceCount();
      return null;
    }
    renderWithQuery(qcCount, createElement(CountProbe));

    const qcMeta = new QueryClient();
    let metaCount = 0;
    function MetaProbe() {
      metaCount = useTabPlaceMeta().length;
      return null;
    }
    renderWithQuery(qcMeta, createElement(MetaProbe));

    const qcFull = new QueryClient();
    let fullCount = 0;
    function FullProbe() {
      fullCount = useTabPlaces().length;
      return null;
    }
    renderWithQuery(qcFull, createElement(FullProbe));

    expect(countValue).toBe(4);
    expect(metaCount).toBe(4);
    expect(fullCount).toBe(4);

    // Lightweight hooks only read authConfig (via usePortalOn); useTabPlaces adds 11+ badge & directory queries.
    const countQueries = qcCount.getQueryCache().getAll().length;
    const metaQueries = qcMeta.getQueryCache().getAll().length;
    const fullQueries = qcFull.getQueryCache().getAll().length;
    expect(countQueries).toBe(1);
    expect(metaQueries).toBe(1);
    expect(fullQueries).toBeGreaterThanOrEqual(10);
  });

  test("ChatsScreen, desk-keys, WideShell, tabs _layout, and root _layout isolate reactive subscriptions", () => {
    const chats = readMobile("src/features/chats/ChatsScreen.tsx");
    expect(chats).toContain("const placeCount = useTabPlaceCount();");
    expect(chats).not.toContain("useTabPlaces(");

    const deskKeys = readMobile("src/features/wide/desk-keys.ts");
    expect(deskKeys).toContain("useTabPlaceMeta()");
    expect(deskKeys).not.toContain("useTabPlaces(");

    const wideShell = readMobile("src/features/wide/WideShell.tsx");
    const wideShellBody = wideShell.slice(
      wideShell.indexOf("export function WideShell("),
      wideShell.indexOf("function WideChrome("),
    );
    expect(wideShellBody).not.toContain("useWhere(");
    expect(wideShellBody).not.toContain("useListHidden(");
    expect(wideShellBody).not.toContain("useDeskKeys(");
    expect(wideShell).toContain("<DeskKeysHost listFits={shell.listFits} listHidden={listHidden} />");

    const tabsLayout = readMobile("app/(app)/(tabs)/_layout.tsx");
    expect(tabsLayout).toContain("const TAB_SF:");
    expect(tabsLayout).toContain("const TAB_SCREEN_LISTENERS =");
    expect(tabsLayout).toContain("const iconColor = useMemo(");
    expect(tabsLayout).toContain("const labelStyle = useMemo(");
    expect(tabsLayout).toContain("const contentStyle = useMemo(");
    expect(tabsLayout).toContain("const hiddenRoutes = useMemo(");

    const rootLayout = readMobile("app/_layout.tsx");
    const gateBody = rootLayout.slice(
      rootLayout.indexOf("function Gate()"),
      rootLayout.indexOf("function PathnameObserver()"),
    );
    expect(gateBody).not.toContain("usePathname(");
    expect(gateBody).toContain("<PathnameObserver />");
  });
});

describe("focus refetch staleness guard and TodayStrip gate", () => {
  test("refetchIfStale skips fresh, uninitialized, and already-fetching queries, and refetches only when stale", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000 } } });
    const key = ["org", "o1", "notifications", "waiting"] as const;
    let fetches = 0;
    const refetch = async () => {
      fetches++;
    };

    // Uninitialized query -> no duplicate mount refetch.
    expect(refetchIfStale(qc, key, refetch)).toBe(false);
    expect(fetches).toBe(0);

    // Fresh cached query -> 10 focus events cause 0 refetches.
    qc.setQueryData(key, { pages: [] });
    for (let i = 0; i < 10; i++) expect(refetchIfStale(qc, key, refetch)).toBe(false);
    expect(fetches).toBe(0);

    // Invalidated (stale) query while idle -> refetches once.
    void qc.invalidateQueries({ queryKey: key, exact: true });
    expect(refetchIfStale(qc, key, refetch)).toBe(true);
    expect(fetches).toBe(1);

    // Already fetching -> skipped.
    const q = qc.getQueryCache().find({ queryKey: key, exact: true });
    if (q) q.state.fetchStatus = "fetching";
    expect(refetchIfStale(qc, key, refetch)).toBe(false);
    expect(fetches).toBe(1);
  });

  test("TodayStrip passes open to useClientChanges and avoids redundant ungated usePortalOverview", () => {
    const strip = readMobile("src/features/chats/TodayStrip.tsx");
    expect(strip).toContain("const changes = useClientChanges(open);");
    expect(strip).not.toContain("usePortalOverview(");
  });
});

describe("idle approval clock gating and PinnedDougCard env reuse", () => {
  test("useWaitingApprovals returns a stable empty array reference and skips clock subscription when idle", () => {
    expect(hasExpiringPendingApprovals(undefined)).toBe(false);
    expect(hasExpiringPendingApprovals([])).toBe(false);
    expect(
      hasExpiringPendingApprovals([
        { id: "a1", status: "approved", canDecide: false, expiresAt: "2026-12-30T00:00:00Z" } as Approval,
        { id: "a2", status: "pending", canDecide: false, expiresAt: "2026-12-30T00:00:00Z" } as Approval,
      ]),
    ).toBe(false);
    expect(
      hasExpiringPendingApprovals([
        { id: "a3", status: "pending", canDecide: true, expiresAt: "2026-12-30T00:00:00Z" } as Approval,
      ]),
    ).toBe(true);

    const qc = new QueryClient();
    qc.setQueryData(keys.approvals("o1"), []);
    const refs: Approval[][] = [];
    function Probe() {
      refs.push(useWaitingApprovals());
      return null;
    }
    for (let i = 0; i < 5; i++) renderWithQuery(qc, createElement(Probe));
    expect(refs).toHaveLength(5);
    for (const ref of refs) expect(ref).toBe(refs[0]);
  });

  test("PinnedDougCard reuses ChatsRowEnv and gates AgentFace live on focus and activity", () => {
    const card = readMobile("src/features/chats/PinnedDougCard.tsx");
    expect(card).toContain("useChatsRowEnv()");
    expect(card).toContain("PinnedDougCardCore");
    expect(card).toContain("PinnedDougCardStandalone");
    const core = card.slice(card.indexOf("const PinnedDougCardCore ="));
    expect(core).not.toContain("useDirectory(");
    expect(core).not.toContain("usePresenceOf(");
    expect(core).not.toContain("useWhen(");
    expect(core).not.toContain("useAgentWorkLine(");
    expect(core).toContain("const liveFace = Boolean(live && !paused && !reduced && (working || waitingOnMe));");
    expect(core).toContain("live={liveFace}");
    expect(core).not.toMatch(/<AgentFace[\s\S]*?\blive\s*\/>/);
  });
});

describe("cold-start shaders, SecureStore no-op write guard, and Intl.NumberFormat caching", () => {
  test("rememberPlaceIfChanged skips redundant SecureStore writes on repeated focuses of the same chat", async () => {
    let stored: string | null = null;
    let writes = 0;
    const read = async () => stored;
    const write = async (_k: string, value: string) => {
      writes++;
      stored = value;
    };

    // First focus writes once; 19 subsequent focuses on the same chat perform 0 writes.
    expect(await rememberPlaceIfChanged("o1", "/chat/c1", read, write)).toBe(true);
    for (let i = 0; i < 19; i++) {
      expect(await rememberPlaceIfChanged("o1", "/chat/c1", read, write)).toBe(false);
    }
    expect(writes).toBe(1);

    // Switching to another conversation writes once more.
    expect(await rememberPlaceIfChanged("o1", "/chat/c2", read, write)).toBe(true);
    expect(writes).toBe(2);
  });

  test("LaunchSplash compiles orb shader lazily and defers refraction shader until ready", () => {
    const splash = readMobile("src/features/launch/LaunchSplash.tsx");
    expect(splash).toContain("const wantsOrb = !asking && !hurry && !hasUpdateHero;");
    expect(splash).toContain('!wantsOrb || reduced ? null : getVidroEffect("vidro-orb", VIDRO_ORB_SHADER)');
    expect(splash).toContain(
      '!wantsOrb || !ready || reduced ? null : getVidroEffect("vidro-orb-refract", VIDRO_ORB_REFRACT_SHADER)',
    );
  });

  test("UsageSheet caches Intl.NumberFormat per locale in a module-level Map", () => {
    const sheet = readMobile("src/features/usage/UsageSheet.tsx");
    expect(sheet).toContain("const numberFormats = new Map<string, Intl.NumberFormat>();");
    expect(sheet).toContain("export function numberFormatOf(locale: string): Intl.NumberFormat");
    expect(sheet).toContain("const number = numberFormatOf(i18n.language);");
    expect(sheet).not.toMatch(/export function UsageSheet[\s\S]*?new Intl\.NumberFormat\(/);
  });
});
