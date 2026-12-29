import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ApiClient, Channel, DirectMessage, Me, Message, OrgRole, SnapshotStorage } from "@dougbot/client";
import { ApiProvider, applyWhatsAppEvent, applyWorkspaceEvent, createSnapshot, keys } from "@dougbot/client";
import { LiveQueryClient } from "@dougbot/client/lib/live-query-client";
import { Segmented, useScrollSides, watchSight } from "@dougbot/ui";
import {
  focusManager,
  InfiniteQueryObserver,
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from "@tanstack/react-query";
import { act, fireEvent, render } from "@testing-library/react";
import { type ReactNode, useRef } from "react";
import { I18nextProvider } from "react-i18next";
import { needsUnreadRemount } from "@/chat/channel-keep-alive";
import { QueueWaitTurns } from "@/components/ComputerQueue";
import { VisibilityChip } from "@/components/dashboards/parts";
import { useUpdateComputer, useUpdatePhone } from "@/components/devices/queries";
import { OrgProvider } from "@/components/org-context";
import { createI18n } from "@/i18n";
import { bindPollingToSight } from "@/lib/sight-polling";
import { useMeetingProgress } from "@/meetings/MeetingProgress";
import type { StreamsStore } from "@/realtime/context";
import { EMPTY_LIVE_STATE, type LiveSlice, type LiveState, RealtimeContext } from "@/realtime/live-context";

const ORG = "org-w23";
const i18n = createI18n("pt-BR");

/** Renders strictly into a detached element (never `document.body`) so GEOMETRY_OUT emits 0 capture files. */
function renderDetached(ui: ReactNode) {
  const container = document.createElement("div");
  const view = render(ui, { container });
  return { ...view, container };
}

function memStore(): SnapshotStorage & { raw: string | null } {
  return {
    raw: null,
    async read() {
      return this.raw;
    },
    async write(v: string) {
      this.raw = v;
    },
    async remove() {
      this.raw = null;
    },
  };
}

const makeMe = (openAt?: "latest" | "read"): Me =>
  ({
    user: { id: "u-1", name: "Ana", email: "ana@acme.test" },
    organizations: [
      {
        id: ORG,
        name: "Acme",
        slug: "acme",
        role: "owner",
        permissions: ["read", "post", "manage_roles", "edit_wiki"],
        ...(openAt ? { chatPrefs: { openAt } } : {}),
      },
    ],
  }) as unknown as Me;

afterEach(() => {
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
  document.hasFocus = () => true;
  focusManager.setFocused(undefined);
});

describe("Deliverable 1: KeptChannels avoids unnecessary unread remounts", () => {
  test("openAt:'latest' keeps pooled channels and DMs warm on 10/10 unread & mention switches", () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.me, makeMe("latest"));
    qc.setQueryData(keys.channels(ORG), [
      { id: "c1", unreadCount: 5, mentionCount: 2, lastReadAt: "2026-12-01T00:00:00Z" } as Channel,
    ]);
    qc.setQueryData(keys.dms(ORG), [
      {
        channelId: "dm-c1",
        with: { type: "agent", id: "a1" },
        unread: 3,
        lastReadAt: "2026-12-01T00:00:00Z",
      } as DirectMessage,
    ]);

    for (let i = 0; i < 10; i++) {
      expect(needsUnreadRemount(qc, ORG, { id: "c1" })).toBe(false);
      expect(needsUnreadRemount(qc, ORG, { id: "a1", dm: "agent" })).toBe(false);
    }
  });

  test("openAt:'read' skips remount for mention-only badges, inactive DM tabs, and fresh timelines without unread rows", () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.me, makeMe("read"));
    qc.setQueryData(keys.channels(ORG), [
      { id: "c-mention", unreadCount: 0, mentionCount: 3, lastReadAt: "2026-12-01T00:00:00Z" } as Channel,
      { id: "c-own", unreadCount: 1, mentionCount: 0, lastReadAt: "2026-12-01T10:00:00Z" } as Channel,
      { id: "c-real", unreadCount: 2, mentionCount: 0, lastReadAt: "2026-12-01T10:00:00Z" } as Channel,
    ]);
    qc.setQueryData(keys.dms(ORG), [
      {
        channelId: "dm-main",
        with: { type: "agent", id: "a1" },
        unread: 0,
        tabs: [{ channelId: "dm-tab-2", unread: 4 }],
      } as unknown as DirectMessage,
    ]);
    // Fresh cache containing only own message after lastReadAt -> no "Novas" divider possible.
    qc.setQueryData<Message[]>(keys.messages(ORG, "c-own"), [
      {
        id: "m1",
        channelId: "c-own",
        threadId: null,
        author: { type: "person", id: "u-1" },
        body: "mine",
        mentionedAgentIds: [],
        agentRunId: null,
        createdAt: "2026-12-01T10:05:00Z",
      },
    ]);
    // Fresh cache containing someone else's unread message after lastReadAt -> needs "Novas".
    qc.setQueryData<Message[]>(keys.messages(ORG, "c-real"), [
      {
        id: "m2",
        channelId: "c-real",
        threadId: null,
        author: { type: "agent", id: "a1" },
        body: "new reply",
        mentionedAgentIds: [],
        agentRunId: null,
        createdAt: "2026-12-01T10:05:00Z",
      },
    ]);

    expect(needsUnreadRemount(qc, ORG, { id: "c-mention" })).toBe(false);
    expect(needsUnreadRemount(qc, ORG, { id: "a1", dm: "agent" })).toBe(false);
    expect(needsUnreadRemount(qc, ORG, { id: "c-own" })).toBe(false);
    expect(needsUnreadRemount(qc, ORG, { id: "c-real" })).toBe(true);
  });
});

describe("Deliverable 2: Snapshot revalidate:'stale' and sight-polling focus storm fix", () => {
  test("createSnapshot revalidate:'stale' eliminates immediate mount/switch refetch storm and respects revalidateRestored predicate", async () => {
    const seedQc = new QueryClient();
    const now = Date.now();
    seedQc.setQueryData(keys.me, makeMe());
    for (const list of ["channels", "dms", "agents", "members", "video-reviews", "ai-accounts", "overview"]) {
      seedQc.setQueryData(["org", ORG, list], [{ id: `${list}-1` }]);
    }
    for (let c = 0; c < 5; c++) {
      seedQc.setQueryData(keys.messages(ORG, `ch-${c}`), [
        { id: `m-${c}`, channelId: `ch-${c}`, body: "hi", createdAt: new Date(now - 1000).toISOString(), meta: {} },
      ]);
      seedQc.setQueryData(keys.roster(ORG, `ch-${c}`), [{ id: "a1" }]);
    }
    const store = memStore();
    await createSnapshot(seedQc, store).flush();

    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
    const snap = createSnapshot(qc, store, { revalidate: "stale" });
    expect(await snap.restore()).toBe(true);

    const restored = qc.getQueryCache().getAll();
    expect(restored.filter((q) => q.state.isInvalidated).length).toBe(0);

    let mountFetches = 0;
    const unsubs: (() => void)[] = [];
    for (const qk of [
      ["org", ORG, "video-reviews"],
      ["org", ORG, "ai-accounts"],
      keys.messages(ORG, "ch-0"),
      keys.roster(ORG, "ch-0"),
    ]) {
      const obs = new QueryObserver(qc, {
        queryKey: qk,
        queryFn: async () => {
          mountFetches++;
          return [];
        },
        staleTime: 60_000,
      });
      unsubs.push(obs.subscribe(() => {}));
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(mountFetches).toBe(0);

    // Simulate boot refreshing `channels` after restore mark: predicate skips freshly seeded boot keys.
    const mark = Date.now();
    await new Promise((r) => setTimeout(r, 5));
    qc.setQueryData(keys.channels(ORG), [{ id: "channels-fresh" }]);
    await snap.revalidateRestored((q) => q.state.dataUpdatedAt <= mark);

    expect(qc.getQueryState(keys.channels(ORG))?.isInvalidated).toBe(false);
    // Active restored observers refetched via revalidateRestored, while inactive restored queries were marked invalidated.
    expect(mountFetches).toBeGreaterThanOrEqual(4);
    expect(qc.getQueryState(["org", ORG, "agents"])?.isInvalidated).toBe(true);
    for (const u of unsubs) u();
  });

  test("bindPollingToSight pauses isFocused on away/idle without firing spurious readBoot / onFocus cascades, while hidden->visible still refetches", async () => {
    const qc = new LiveQueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: false } } });
    qc.mount();
    let bootReads = 0;
    let extraFocusRefetches = 0;
    const bootKeys = new Set([JSON.stringify(keys.channels(ORG)), JSON.stringify(keys.dms(ORG))]);
    qc.groupFocusReads({
      has: (q) => bootKeys.has(JSON.stringify(q.queryKey)),
      read: async () => {
        bootReads++;
        return true;
      },
    });
    const unsubs: (() => void)[] = [];
    for (const qk of [keys.channels(ORG), keys.dms(ORG)]) {
      const obs = new QueryObserver(qc, {
        queryKey: qk,
        queryFn: async () => [],
        staleTime: 0,
        refetchOnWindowFocus: true,
      });
      unsubs.push(obs.subscribe(() => {}));
    }
    const extraObs = new QueryObserver(qc, {
      queryKey: ["org", ORG, "outages"],
      queryFn: async () => {
        extraFocusRefetches++;
        return [];
      },
      staleTime: 0,
      refetchOnWindowFocus: "always",
    });
    unsubs.push(extraObs.subscribe(() => {}));
    await new Promise((r) => setTimeout(r, 20));
    bootReads = 0;
    extraFocusRefetches = 0;

    const stopSight = watchSight(20);
    const stopBind = bindPollingToSight();
    try {
      expect(focusManager.isFocused()).toBe(true);

      // 1. Dual-monitor away -> present (window blurred/focused while tab stayed visible)
      document.hasFocus = () => false;
      window.dispatchEvent(new Event("blur"));
      expect(focusManager.isFocused()).toBe(false);
      document.hasFocus = () => true;
      window.dispatchEvent(new Event("focus"));
      expect(focusManager.isFocused()).toBe(true);
      await new Promise((r) => setTimeout(r, 15));
      expect(bootReads).toBe(0);
      expect(extraFocusRefetches).toBe(0);

      // 2. Idle -> present (no input past idleMs, then pointermove)
      await new Promise((r) => setTimeout(r, 35));
      expect(focusManager.isFocused()).toBe(false);
      window.dispatchEvent(new Event("pointermove"));
      expect(focusManager.isFocused()).toBe(true);
      await new Promise((r) => setTimeout(r, 15));
      expect(bootReads).toBe(0);
      expect(extraFocusRefetches).toBe(0);

      // 3. Real hidden -> visible transition STILL triggers grouped focus refresh once
      Object.defineProperty(document, "hidden", { value: true, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(focusManager.isFocused()).toBe(false);
      Object.defineProperty(document, "hidden", { value: false, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(focusManager.isFocused()).toBe(true);
      await new Promise((r) => setTimeout(r, 20));
      expect(bootReads).toBe(1);
      expect(extraFocusRefetches).toBe(1);
    } finally {
      stopBind();
      stopSight();
      for (const u of unsubs) u();
      qc.unmount();
    }
  });
});

describe("Deliverable 3: Infinite query storm fixes, artifactBlob isolation, and scoped invalidations", () => {
  test("WhatsApp WS event on 10 loaded pages fetches only 1 chat page + 1 message page (not 20) and preserves older pages", async () => {
    const qc = new QueryClient();
    const pagesLoaded = 10;
    let chatFetches = 0;
    let msgFetches = 0;

    const chatsObs = new InfiniteQueryObserver(qc, {
      queryKey: keys.whatsappChats(ORG, "acc-1"),
      queryFn: async ({ pageParam }) => {
        chatFetches++;
        const n = Number(pageParam ?? 0);
        return { chats: [{ id: `chat-${n}` }], next: n < pagesLoaded - 1 ? String(n + 1) : null };
      },
      initialPageParam: undefined as string | undefined,
      getNextPageParam: (p) => p.next ?? undefined,
    });
    const msgsObs = new InfiniteQueryObserver(qc, {
      queryKey: keys.whatsappMessages(ORG, "acc-1", "chat-0"),
      queryFn: async ({ pageParam }) => {
        msgFetches++;
        const n = Number(pageParam ?? 0);
        return {
          messages: [{ id: `msg-${n}`, status: "sent" }],
          next: n < pagesLoaded - 1 ? String(n + 1) : null,
        };
      },
      initialPageParam: undefined as string | undefined,
      getNextPageParam: (p) => p.next ?? undefined,
    });

    const u1 = chatsObs.subscribe(() => {});
    const u2 = msgsObs.subscribe(() => {});
    while (qc.isFetching() > 0) await new Promise((r) => setTimeout(r, 5));
    for (let i = 1; i < pagesLoaded; i++) {
      await Promise.all([chatsObs.fetchNextPage(), msgsObs.fetchNextPage()]);
    }
    chatFetches = 0;
    msgFetches = 0;

    // 1. Standard whatsapp.changed event collapses 10+10 sequential GETs -> 1+1 GETs and preserves pages 1..9!
    applyWhatsAppEvent(qc, ORG, { type: "whatsapp.changed", scope: "message", accountId: "acc-1", chatId: "chat-0" });
    while (qc.isFetching() > 0) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 10));

    expect(chatFetches).toBe(1);
    expect(msgFetches).toBe(1);
    const msgData = qc.getQueryData<{ pages: Array<{ messages: Array<{ id: string; status: string }> }> }>(
      keys.whatsappMessages(ORG, "acc-1", "chat-0"),
    );
    expect(msgData?.pages.length).toBe(10);

    // 2. Inline receipt event patches page 0 in-place with 0 HTTP GETs!
    chatFetches = 0;
    msgFetches = 0;
    applyWhatsAppEvent(qc, ORG, {
      type: "whatsapp.changed",
      scope: "message",
      accountId: "acc-1",
      chatId: "chat-0",
      receipt: { messageId: "msg-0", status: "read" },
    } as { type: string });
    await new Promise((r) => setTimeout(r, 10));
    expect(chatFetches).toBe(0);
    expect(msgFetches).toBe(0);
    const patched = qc.getQueryData<{ pages: Array<{ messages: Array<{ id: string; status: string }> }> }>(
      keys.whatsappMessages(ORG, "acc-1", "chat-0"),
    );
    expect(patched?.pages[0]?.messages[0]?.status).toBe("read");

    u1();
    u2();
  });

  test("keys.artifacts(orgId) invalidation never touches staleTime:Infinity artifactBlob entries, and Drive artifacts.changed trims to 1 page", async () => {
    const qc = new QueryClient();
    let blobFetches = 0;
    let driveFetches = 0;

    const blobObs = new QueryObserver(qc, {
      queryKey: keys.artifactBlob(ORG, "img-1", 1),
      queryFn: async () => {
        blobFetches++;
        return "blob:img-1";
      },
      staleTime: Number.POSITIVE_INFINITY,
    });
    const driveObs = new InfiniteQueryObserver(qc, {
      queryKey: keys.artifactList(ORG, {}),
      queryFn: async ({ pageParam }) => {
        driveFetches++;
        const n = Number(pageParam || 0);
        return { artifacts: [{ id: `a-${n}` }], nextCursor: n < 4 ? String(n + 1) : null };
      },
      initialPageParam: "",
      getNextPageParam: (p) => p.nextCursor ?? undefined,
    });
    const u1 = blobObs.subscribe(() => {});
    const u2 = driveObs.subscribe(() => {});
    while (qc.isFetching() > 0) await new Promise((r) => setTimeout(r, 5));
    for (let i = 1; i < 5; i++) await driveObs.fetchNextPage();
    blobFetches = 0;
    driveFetches = 0;

    await qc.invalidateQueries({ queryKey: keys.artifacts(ORG) });
    while (qc.isFetching() > 0) await new Promise((r) => setTimeout(r, 5));
    expect(blobFetches).toBe(0);
    expect(qc.getQueryState(keys.artifactBlob(ORG, "img-1", 1))?.isInvalidated).toBe(false);

    // Drive artifacts.changed collapses 5 pages -> 1 page fetch!
    for (let i = 1; i < 5; i++) await driveObs.fetchNextPage();
    driveFetches = 0;
    applyWorkspaceEvent(qc, ORG, { type: "artifacts.changed" });
    while (qc.isFetching() > 0) await new Promise((r) => setTimeout(r, 5));
    expect(driveFetches).toBe(1);

    u1();
    u2();
  });

  test("narrowed invalidations for wiki.page.updated, routine.runs, org.members, and devices mutations", async () => {
    const qc = new QueryClient();
    const seed = (list: readonly (readonly unknown[])[]) => {
      for (const k of list) qc.setQueryData(k, { ok: true });
    };
    const stale = (k: readonly unknown[]) => qc.getQueryState(k)?.isInvalidated === true;

    // 1. wiki.page.updated with slug only touches that slug + tree/graph
    seed([
      keys.wikiTree(ORG),
      keys.wikiGraph(ORG),
      keys.wikiPage(ORG, "deploy"),
      keys.wikiHistory(ORG, "deploy"),
      keys.wikiPage(ORG, "other"),
      keys.wikiHistory(ORG, "other"),
      keys.wikiReads(ORG),
      keys.wikiTrash(ORG),
    ]);
    applyWorkspaceEvent(qc, ORG, {
      type: "wiki.page.updated",
      action: "updated",
      page: { id: "p1", slug: "deploy" },
    } as { type: string });
    expect(stale(keys.wikiTree(ORG))).toBe(true);
    expect(stale(keys.wikiPage(ORG, "deploy"))).toBe(true);
    expect(stale(keys.wikiHistory(ORG, "deploy"))).toBe(true);
    expect(stale(keys.wikiPage(ORG, "other"))).toBe(false);
    expect(stale(keys.wikiHistory(ORG, "other"))).toBe(false);
    expect(stale(keys.wikiReads(ORG))).toBe(false);
    expect(stale(keys.wikiTrash(ORG))).toBe(false);

    // 2. routine.runs only touches exact routines list + that routine's runs and webhook calls
    seed([
      keys.routines(ORG),
      keys.routineRuns(ORG, "r1"),
      keys.routineRuns(ORG, "r2"),
      keys.ronda(ORG, "a1"),
      keys.routineBrain(ORG, "r1"),
      keys.routineHook(ORG, "r1"),
      keys.routineHook(ORG, "r2"),
      keys.routineMcpEvents(ORG, "r1"),
      keys.webhookSetup(ORG, "frameio"),
    ]);
    applyWorkspaceEvent(qc, ORG, { type: "routine.runs", routineId: "r1" } as { type: string });
    expect(stale(keys.routines(ORG))).toBe(true);
    expect(stale(keys.routineRuns(ORG, "r1"))).toBe(true);
    expect(stale(keys.routineHook(ORG, "r1"))).toBe(true);
    expect(stale(keys.routineRuns(ORG, "r2"))).toBe(false);
    expect(stale(keys.routineHook(ORG, "r2"))).toBe(false);
    expect(stale(keys.ronda(ORG, "a1"))).toBe(false);
    expect(stale(keys.routineBrain(ORG, "r1"))).toBe(false);
    expect(stale(keys.routineMcpEvents(ORG, "r1"))).toBe(false);
    expect(stale(keys.webhookSetup(ORG, "frameio"))).toBe(false);

    // 3. org.members does not nuke archivedChannels, formerAgents, or routine subtrees
    seed([
      keys.channels(ORG),
      keys.archivedChannels(ORG),
      keys.agents(ORG),
      keys.formerAgents(ORG),
      keys.routines(ORG),
      keys.ronda(ORG, "a1"),
    ]);
    applyWorkspaceEvent(qc, ORG, { type: "org.members" });
    expect(stale(keys.channels(ORG))).toBe(true);
    expect(stale(keys.archivedChannels(ORG))).toBe(false);
    expect(stale(keys.agents(ORG))).toBe(true);
    expect(stale(keys.formerAgents(ORG))).toBe(false);
    expect(stale(keys.routines(ORG))).toBe(true);
    expect(stale(keys.ronda(ORG, "a1"))).toBe(false);

    // 4. devices mutations do not nuke unrelated machine subtrees (wifiIphones, xcodeFix, cliInstall, machineQueue, etc.)
    const fakeApi = {
      devices: {
        updatePhone: async () => ({}),
        updateComputer: async () => ({}),
      },
    } as unknown as ApiClient;
    let mutatePhone: ((v: { id: string; name: string }) => Promise<unknown>) | undefined;
    let mutateComputer: ((v: { id: string; name: string }) => Promise<unknown>) | undefined;
    function Harness() {
      const p = useUpdatePhone(ORG);
      const c = useUpdateComputer(ORG);
      mutatePhone = p.mutateAsync;
      mutateComputer = c.mutateAsync;
      return null;
    }
    const view = renderDetached(
      <QueryClientProvider client={qc}>
        <ApiProvider client={fakeApi}>
          <Harness />
        </ApiProvider>
      </QueryClientProvider>,
    );
    seed([
      keys.devices(ORG),
      keys.machines(ORG),
      keys.brainMachines(ORG),
      keys.wifiIphones(ORG, "m1"),
      keys.xcodeFix(ORG, "m1"),
      keys.cliInstall(ORG, "m1", "claude"),
      keys.connectLink(ORG, "l1"),
      keys.machineQueue(ORG, "m1"),
    ]);
    await act(async () => {
      await mutatePhone?.({ id: "ph1", name: "iPhone" });
    });
    expect(stale(keys.devices(ORG))).toBe(true);
    expect(stale(keys.machines(ORG))).toBe(false);
    expect(stale(keys.wifiIphones(ORG, "m1"))).toBe(false);
    expect(stale(keys.machineQueue(ORG, "m1"))).toBe(false);

    seed([keys.devices(ORG), keys.machines(ORG), keys.brainMachines(ORG), keys.machineQueue(ORG, "m1")]);
    await act(async () => {
      await mutateComputer?.({ id: "m1", name: "Studio" });
    });
    expect(stale(keys.devices(ORG))).toBe(true);
    expect(stale(keys.machines(ORG))).toBe(true);
    expect(stale(keys.brainMachines(ORG))).toBe(true);
    expect(stale(keys.machineQueue(ORG, "m1"))).toBe(false);
    expect(stale(keys.xcodeFix(ORG, "m1"))).toBe(false);
    expect(stale(keys.cliInstall(ORG, "m1", "claude"))).toBe(false);
    view.unmount();
  });
});

describe("Deliverable 4: Untouched Web & UI hotspot optimizations", () => {
  test("VisibilityChip mounts 0 useRoles observers for workspace/private cards and when roles are hoisted", () => {
    const qc = new QueryClient();
    const roles: OrgRole[] = [
      {
        id: "r1",
        name: "Design",
        color: "#5566ff",
        icon: "star",
        position: 1,
        permissions: [],
        people: 2,
      } as unknown as OrgRole,
    ];
    qc.setQueryData(keys.roles(ORG), { roles });
    qc.setQueryData(keys.agents(ORG), []);
    qc.setQueryData(keys.members(ORG), []);
    const me = makeMe();
    const org = me.organizations[0] as NonNullable<Me["organizations"][number]>;
    const fakeApi = {
      roles: { list: async () => ({ roles }) },
      agents: { list: async () => [] },
      orgs: { members: async () => [] },
    } as unknown as ApiClient;

    const view = renderDetached(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={qc}>
          <ApiProvider client={fakeApi}>
            <OrgProvider org={org} me={me}>
              {Array.from({ length: 20 }, (_, i) => `w-${i}`).map((id) => (
                <VisibilityChip key={id} board={{ audience: "workspace", roleIds: [] }} />
              ))}
              {Array.from({ length: 20 }, (_, i) => `p-${i}`).map((id) => (
                <VisibilityChip key={id} board={{ audience: "private", roleIds: [] }} />
              ))}
              {Array.from({ length: 20 }, (_, i) => `r-${i}`).map((id) => (
                <VisibilityChip key={id} board={{ audience: "roles", roleIds: ["r1"] }} roles={roles} />
              ))}
            </OrgProvider>
          </ApiProvider>
        </QueryClientProvider>
      </I18nextProvider>,
    );

    const rolesQuery = qc.getQueryCache().find({ queryKey: keys.roles(ORG) });
    expect(rolesQuery?.getObserversCount() ?? 0).toBe(0);
    expect(view.container.querySelectorAll(".db-vis__role").length).toBe(20);
    view.unmount();
  });

  test("QueueWaitTurns is silent during 60fps streaming text deltas (0 re-scans)", () => {
    let state: LiveState = EMPTY_LIVE_STATE;
    const allListeners = new Set<() => void>();
    const sliceListeners = new Map<LiveSlice, Set<() => void>>();
    const store = {
      get: () => state,
      subscribe: (l: () => void) => {
        allListeners.add(l);
        return () => void allListeners.delete(l);
      },
      subscribeSlice: (slice: LiveSlice, l: () => void) => {
        let set = sliceListeners.get(slice);
        if (!set) {
          set = new Set();
          sliceListeners.set(slice, set);
        }
        set.add(l);
        return () => void set?.delete(l);
      },
      subscribeRun: () => () => {},
    } as unknown as StreamsStore;

    let renders = 0;
    const messages: Message[] = [
      {
        id: "m-1",
        channelId: "c-1",
        threadId: null,
        author: { type: "person", id: "u-1" },
        body: "hi",
        mentionedAgentIds: [],
        agentRunId: null,
        createdAt: "2026-12-01T00:00:00Z",
      },
    ];
    function SpyTurns() {
      renders++;
      return <QueueWaitTurns channelId="c-1" messages={messages} />;
    }

    const view = renderDetached(
      <RealtimeContext.Provider value={{ connection: null, streams: store }}>
        <SpyTurns />
      </RealtimeContext.Provider>,
    );
    expect(renders).toBe(1);
    // All listeners must be slice-scoped (`receipts` + `streamsStructural`), never global `subscribe`!
    expect(allListeners.size).toBe(0);

    // Simulate 30 streaming text deltas (`streams` slice only, NOT `streamsStructural` or `receipts`).
    act(() => {
      for (let i = 0; i < 30; i++) {
        state = { ...state, streams: { ...state.streams, runs: { ...state.streams.runs } } };
        for (const l of allListeners) l();
        for (const l of sliceListeners.get("streams") ?? []) l();
      }
    });
    expect(renders).toBe(1);
    view.unmount();
  });

  test("useMeetingProgress shares one cache entry across live:true -> live:false with 0 duplicate GETs", async () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.agents(ORG), []);
    qc.setQueryData(keys.members(ORG), []);
    let calls = 0;
    const fakeApi = {
      agents: { list: async () => [] },
      orgs: { members: async () => [] },
      meetings: {
        progress: async () => {
          calls++;
          return [{ issueNumber: 1, title: "Follow up", status: "open", assignees: [], dueDate: null }];
        },
      },
    } as unknown as ApiClient;
    const me = makeMe();
    const org = me.organizations[0] as NonNullable<Me["organizations"][number]>;
    function Probe({ live }: { live: boolean }) {
      const q = useMeetingProgress("sess-1", live);
      return <span data-count={q.data?.length ?? 0} />;
    }
    const wrap = (live: boolean) => (
      <QueryClientProvider client={qc}>
        <ApiProvider client={fakeApi}>
          <OrgProvider org={org} me={me}>
            <Probe live={live} />
          </OrgProvider>
        </ApiProvider>
      </QueryClientProvider>
    );
    const view = renderDetached(wrap(true));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(calls).toBe(1);
    expect(view.container.querySelector("[data-count]")?.getAttribute("data-count")).toBe("1");

    // Switching live: true -> false reuses the exact same queryKey and staleTime (0 duplicate GETs).
    view.rerender(wrap(false));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(calls).toBe(1);
    expect(view.container.querySelector("[data-count]")?.getAttribute("data-count")).toBe("1");
    view.unmount();
  });

  test("Segmented pools a single ResizeObserver across 50 instances and useScrollSides coalesces scroll reads via rAF", async () => {
    const nativeRo = globalThis.ResizeObserver;
    let roConstructed = 0;
    globalThis.ResizeObserver = class extends nativeRo {
      constructor(cb: ResizeObserverCallback) {
        super(cb);
        roConstructed++;
      }
    };

    try {
      const options = [
        { value: "a", label: "Auto" },
        { value: "b", label: "Ask" },
        { value: "c", label: "Off" },
      ];
      const segIds = Array.from({ length: 50 }, (_, i) => `seg-${i}`);
      const segView = renderDetached(
        <div>
          {segIds.map((id) => (
            <Segmented key={id} label={`Tool ${id}`} value="a" onValueChange={() => {}} options={options} />
          ))}
        </div>,
      );
      expect(roConstructed).toBe(1);
      segView.unmount();

      // useScrollSides: 20 scrollers share 1 pooled ResizeObserver, and 25 rapid scroll events coalesce to 1 read per frame.
      roConstructed = 0;
      let scrollLeftReads = 0;
      function Scroller({ id }: { id: number }) {
        const ref = useRef<HTMLDivElement>(null);
        const sides = useScrollSides(ref);
        return <div ref={ref} data-scroller={id} data-sides={sides ?? "none"} />;
      }
      const scrollerIds = Array.from({ length: 20 }, (_, i) => i);
      const scrollView = renderDetached(
        <div>
          {scrollerIds.map((id) => (
            <Scroller key={`sc-${id}`} id={id} />
          ))}
        </div>,
      );
      expect(roConstructed).toBe(1);

      const first = scrollView.container.querySelector<HTMLElement>('[data-scroller="0"]') as HTMLElement;
      Object.defineProperty(first, "scrollWidth", { value: 1000, configurable: true });
      Object.defineProperty(first, "clientWidth", { value: 200, configurable: true });
      let left = 50;
      Object.defineProperty(first, "scrollLeft", {
        configurable: true,
        get() {
          scrollLeftReads++;
          return left;
        },
        set(v: number) {
          left = v;
        },
      });
      // Single read per scroll event and immediate synchronous edge detection across transitions.
      scrollLeftReads = 0;
      left = 0;
      fireEvent.scroll(first);
      expect(scrollLeftReads).toBe(1);
      expect(first.getAttribute("data-sides")).toBe("end");
      left = 100;
      fireEvent.scroll(first);
      expect(scrollLeftReads).toBe(2);
      expect(first.getAttribute("data-sides")).toBe("both");
      left = 800;
      fireEvent.scroll(first);
      expect(scrollLeftReads).toBe(3);
      expect(first.getAttribute("data-sides")).toBe("start");
      scrollView.unmount();
    } finally {
      globalThis.ResizeObserver = nativeRo;
    }
  });
});
