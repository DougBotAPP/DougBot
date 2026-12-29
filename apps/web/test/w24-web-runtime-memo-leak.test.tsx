import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { Member, Message as MessageModel, OrgRoles } from "@dougbot/client";
import { Composer, Message, MessageText } from "@dougbot/ui";
import {
  createMemoryHistory,
  createRootRoute,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen as rtlScreen } from "@testing-library/react";
import type { TFunction } from "i18next";
import { memo, useCallback, useContext, useState } from "react";
import { createRoot } from "react-dom/client";
import { AppProviders } from "@/app/providers";
import type { RouterContext } from "@/app/router-context";
import { CHANNEL_ROUTE_ID, DM_ROUTE_IDS, type KeptChannel, KeptChannels } from "@/chat/channel-keep-alive";
import { dayName } from "@/chat/SendChecks";
import { PageRail } from "@/components/lab/LabShell";
import { COMPACT_QUERY } from "@/components/NavDrawer";
import { OrgProvider } from "@/components/org-context";
import { ComposerStopContext, WorkStripStopContext } from "@/components/StopRun";
import { usePushAsk } from "@/components/WebPush";
import { buildDirectory } from "@/hooks/useDirectory";
import { ChannelPage } from "@/pages/ChannelPage";
import { RealtimeProvider } from "@/realtime/context";
import * as channelRefs from "../../../packages/ui/src/channel-refs";
import { ADA_ID, createFakeApi, GENERAL_ID, ORG_ID, seedDm, seedState } from "./fake-api";
import { fakeSockets } from "./fake-socket";
import { makeServices, renderPage, settle } from "./render";

const originalAct = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = originalAct;
});

function ymd(daysFromToday: number) {
  const d = new Date();
  d.setDate(d.getDate() + daysFromToday);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

describe("ChannelPage T=0 secondary query gating", () => {
  test("all 6 secondary queries wait until after idle instead of firing at T=0", async () => {
    const idleCallbacks: Array<() => void> = [];
    let nextIdleId = 1;
    const prevRic = (globalThis as { requestIdleCallback?: unknown }).requestIdleCallback;
    const prevCic = (globalThis as { cancelIdleCallback?: unknown }).cancelIdleCallback;
    const prevSecure = Object.getOwnPropertyDescriptor(window, "isSecureContext");
    const prevSw = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
    const prevPushManager = (window as { PushManager?: unknown }).PushManager;
    const prevNotification = (globalThis as { Notification?: unknown }).Notification;

    (globalThis as { requestIdleCallback?: (cb: () => void) => number }).requestIdleCallback = (cb) => {
      idleCallbacks.push(cb);
      return nextIdleId++;
    };
    (globalThis as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback = () => {};

    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        addEventListener: () => {},
        removeEventListener: () => {},
        startMessages: () => {},
        getRegistration: async () => undefined,
        register: async () => ({}),
        ready: new Promise(() => {}),
      },
      configurable: true,
    });
    const browser = { PushManager: () => {}, Notification: { permission: "default" } };
    Object.assign(window, browser);
    Object.assign(globalThis, browser);

    try {
      const state = seedState();
      state.webPushKey = "BPublicKey";
      state.taskManager = { tasks: [], ended: [], activity: {} };
      const dmChannelId = seedDm(state, { type: "agent", id: ADA_ID });
      state.channelMembers[dmChannelId] = [
        { type: "person", id: "u-walter" },
        { type: "agent", id: ADA_ID },
      ];
      state.messages.push(
        {
          id: "m-t0-1",
          channelId: dmChannelId,
          threadId: null,
          author: { type: "person", id: "u-walter" },
          body: "Oi Ada, qual o status?",
          mentionedAgentIds: [],
          agentRunId: null,
          createdAt: new Date(Date.now() - 60_000).toISOString(),
        },
        {
          id: "m-t0-2",
          channelId: dmChannelId,
          threadId: null,
          author: { type: "agent", id: ADA_ID },
          body: "Tudo certo!",
          mentionedAgentIds: [],
          agentRunId: "r-t0",
          createdAt: new Date(Date.now() - 30_000).toISOString(),
        },
      );

      const api = createFakeApi(state);
      const webKeySpy = spyOn(api.push, "webKey");
      const aiStatusSpy = spyOn(api.agents, "aiStatus");
      const waitingSpy = spyOn(api.notifications, "waiting");
      const taskManagerSpy = spyOn(api.working as NonNullable<typeof api.working>, "taskManager");
      const skillsSpy = spyOn(api.skills, "forAgent");
      const settingsSpy = spyOn(api.orgs, "settings");
      const messagesSpy = spyOn(api.chat, "messages");

      // Mount with `createRoot` directly while IS_REACT_ACT_ENVIRONMENT is false so `useQuietAfter` genuinely starts
      // false and defers onto our intercepted `requestIdleCallback` (RTL's `render` forces IS_REACT_ACT_ENVIRONMENT=true).
      const me = await api.account.me();
      const org = me?.organizations[0];
      if (!me || !org) throw new Error("Missing seeded org");
      const sockets = fakeSockets();
      const services = makeServices(api, undefined, sockets.factory);
      const fallback = {
        id: dmChannelId,
        name: "Ada",
        topic: "",
        visibility: "private" as const,
        isMember: true,
        createdAt: "",
      };
      const content = (
        <OrgProvider org={org} me={me}>
          <RealtimeProvider orgId={org.id} createSocket={sockets.factory}>
            <ChannelPage
              channelId={dmChannelId}
              fallback={fallback}
              chrome={{ dm: true, dmAgentId: ADA_ID, header: <header /> }}
            />
          </RealtimeProvider>
        </OrgProvider>
      );
      const rootRoute = createRootRouteWithContext<RouterContext>()({ component: Outlet });
      const pageRoute = createRoute({ getParentRoute: () => rootRoute, path: "$", component: () => content });
      const router = createRouter({
        routeTree: rootRoute.addChildren([pageRoute]),
        history: createMemoryHistory({ initialEntries: [`/org/${ORG_ID}/dm/agent/${ADA_ID}`] }),
        context: { queryClient: services.queryClient, api },
      });

      const host = document.createElement("div");
      document.body.append(host);
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
      const root = createRoot(host);
      try {
        root.render(
          <AppProviders services={services}>
            <RouterProvider router={router} />
          </AppProviders>,
        );
        for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0));

        // Primary timeline messages loaded at T=0, while all 6 secondary queries are deferred until idle.
        expect(messagesSpy.mock.calls.length).toBeGreaterThan(0);
        expect(webKeySpy.mock.calls.length).toBe(0);
        expect(aiStatusSpy.mock.calls.length).toBe(0);
        expect(waitingSpy.mock.calls.length).toBe(0);
        expect(taskManagerSpy.mock.calls.length).toBe(0);
        expect(skillsSpy.mock.calls.length).toBe(0);
        expect(settingsSpy.mock.calls.length).toBe(0);
        expect(idleCallbacks.length).toBeGreaterThan(0);

        // Flush idle callbacks -> secondaryReady becomes true and all 6 secondary queries fire.
        for (const cb of idleCallbacks.splice(0, idleCallbacks.length)) cb();
        for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0));

        expect(webKeySpy.mock.calls.length).toBeGreaterThan(0);
        expect(aiStatusSpy.mock.calls.length).toBeGreaterThan(0);
        expect(waitingSpy.mock.calls.length).toBeGreaterThan(0);
        expect(taskManagerSpy.mock.calls.length).toBeGreaterThan(0);
        expect(skillsSpy.mock.calls.length).toBeGreaterThan(0);
        expect(settingsSpy.mock.calls.length).toBeGreaterThan(0);
      } finally {
        root.unmount();
        host.remove();
      }
    } finally {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = originalAct;
      (globalThis as { requestIdleCallback?: unknown }).requestIdleCallback = prevRic;
      (globalThis as { cancelIdleCallback?: unknown }).cancelIdleCallback = prevCic;
      if (prevSecure) Object.defineProperty(window, "isSecureContext", prevSecure);
      if (prevSw) Object.defineProperty(navigator, "serviceWorker", prevSw);
      (window as { PushManager?: unknown }).PushManager = prevPushManager;
      (globalThis as { Notification?: unknown }).Notification = prevNotification;
      (window as { Notification?: unknown }).Notification = prevNotification;
    }
  });

  test("usePushAsk short-circuits web push key fetch when permission is already decided or disabled", async () => {
    const prevSecure = Object.getOwnPropertyDescriptor(window, "isSecureContext");
    const prevSw = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
    const prevPushManager = (window as { PushManager?: unknown }).PushManager;
    const prevNotification = (globalThis as { Notification?: unknown }).Notification;

    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        addEventListener: () => {},
        removeEventListener: () => {},
        startMessages: () => {},
        getRegistration: async () => undefined,
        register: async () => ({}),
        ready: new Promise(() => {}),
      },
      configurable: true,
    });
    const browser = { PushManager: () => {}, Notification: { permission: "granted" } };
    Object.assign(window, browser);
    Object.assign(globalThis, browser);

    try {
      const state = seedState();
      state.webPushKey = "BPublicKey";
      const api = createFakeApi(state);
      const webKeySpy = spyOn(api.push, "webKey");
      const sampleMessages: MessageModel[] = [
        {
          id: "m1",
          channelId: GENERAL_ID,
          threadId: null,
          author: { type: "person", id: "u-walter" },
          body: "@ada oi",
          mentionedAgentIds: [ADA_ID],
          agentRunId: null,
          createdAt: new Date().toISOString(),
        },
        {
          id: "m2",
          channelId: GENERAL_ID,
          threadId: null,
          author: { type: "agent", id: ADA_ID },
          body: "Olá!",
          mentionedAgentIds: [],
          agentRunId: "r1",
          createdAt: new Date().toISOString(),
        },
      ];
      function Probe() {
        const ask = usePushAsk(sampleMessages, true);
        return <span data-testid="ask-id">{ask.messageId ?? "none"}</span>;
      }
      await renderPage(<Probe />, { api, org: true });
      await settle(4);
      expect(rtlScreen.getByTestId("ask-id").textContent).toBe("none");
      expect(webKeySpy.mock.calls.length).toBe(0);
    } finally {
      if (prevSecure) Object.defineProperty(window, "isSecureContext", prevSecure);
      if (prevSw) Object.defineProperty(navigator, "serviceWorker", prevSw);
      (window as { PushManager?: unknown }).PushManager = prevPushManager;
      (globalThis as { Notification?: unknown }).Notification = prevNotification;
      (window as { Notification?: unknown }).Notification = prevNotification;
    }
  });
});

describe("Mobile PageRail split avoids mounting rail queries on compact screens", () => {
  test("non-inline PageRail returns null before mounting PageRailBody queries on compact viewport", async () => {
    const mediaSpy = spyOn(window, "matchMedia").mockImplementation(
      (query: string) =>
        ({
          matches: query === COMPACT_QUERY,
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    );
    try {
      const state = seedState();
      const api = createFakeApi(state);
      const videoReviewsSpy = api.videoReviews ? spyOn(api.videoReviews, "list") : null;
      const notifCountSpy = spyOn(api.notifications, "count");
      const waitingSpy = spyOn(api.notifications, "waiting");

      const { container } = await renderPage(<PageRail />, { api, org: true });
      await settle(6);

      expect(container.querySelector("nav.lab-rail")).toBeNull();
      expect(notifCountSpy.mock.calls.length).toBe(0);
      expect(waitingSpy.mock.calls.length).toBe(0);
      if (videoReviewsSpy) expect(videoReviewsSpy.mock.calls.length).toBe(0);

      // Inline drawer rail still mounts normally on compact screens.
      cleanup();
      const inlineView = await renderPage(<PageRail inline />, { api, org: true });
      await settle(6);
      expect(inlineView.container.querySelector("nav.lab-rail--inline")).not.toBeNull();
      expect(notifCountSpy.mock.calls.length).toBeGreaterThan(0);
    } finally {
      mediaSpy.mockRestore();
    }
  });
});

describe("Directory color memoization and ChannelPage stop-context stability", () => {
  const fakeT = ((k: string) => k) as unknown as TFunction;

  test("nameColorOf and mentionWho return referentially identical results for repeated lookups, preserving React.memo", () => {
    const state = seedState();
    const roles: OrgRoles = {
      areas: [],
      colors: [],
      icons: [],
      roles: [
        {
          id: "role-lead",
          name: "Lead",
          kind: "custom",
          color: "violet",
          icon: "",
          position: 0,
          permissions: [],
          mentionable: false,
          hoist: false,
          people: 1,
          editable: true,
          givable: true,
        },
      ],
    };
    const members: Member[] = [
      {
        userId: "u-colored",
        name: "Clara",
        email: "clara@example.com",
        handle: "clara",
        role: "member",
        roleIds: ["role-lead"],
        avatarUrl: null,
        image: null,
        joinedAt: "",
        timezone: "UTC",
      },
      {
        userId: "u-plain",
        name: "Beto",
        email: "beto@example.com",
        handle: "beto",
        role: "member",
        roleIds: [],
        avatarUrl: null,
        image: null,
        joinedAt: "",
        timezone: "UTC",
      },
    ];
    const dir = buildDirectory(
      {
        agents: state.agents,
        former: [],
        members,
        roles,
        agentsPending: false,
        membersPending: false,
      },
      fakeT,
    );

    const agentColor1 = dir.nameColorOf({ type: "agent", id: ADA_ID });
    const agentColor2 = dir.nameColorOf({ type: "agent", id: ADA_ID });
    expect(agentColor1).toBeDefined();
    expect(agentColor1).toBe(agentColor2);

    const memberColor1 = dir.nameColorOf({ type: "person", id: "u-colored" });
    const memberColor2 = dir.nameColorOf({ type: "person", id: "u-colored" });
    expect(memberColor1).toBeDefined();
    expect(memberColor1).toBe(memberColor2);

    expect(dir.nameColorOf({ type: "person", id: "u-plain" })).toBeUndefined();

    expect(dir.mentionTone("ada")).toBeDefined();
    expect(dir.mentionTone("ADA")).toBe(dir.mentionTone("ada"));
    expect(dir.mentionTone("clara")).toBe("violet" as never);
    expect(dir.mentionWho("ada")).toBe(dir.mentionWho("ADA"));
    expect(dir.mentionWho("clara")).toBe(dir.mentionWho("CLARA"));

    // Verify a React.memo(<Message>) wrapper skips re-renders across parent updates when receiving dir.nameColorOf.
    let renders = 0;
    const MemoRow = memo(function MemoRow({ nameColor }: { nameColor?: readonly [string, string] }) {
      renders += 1;
      return (
        <Message author="Ada" time="10:00" nameColor={nameColor}>
          <MessageText>Olá</MessageText>
        </Message>
      );
    });
    function Host({ tick }: { tick: number }) {
      return (
        <div data-tick={tick}>
          <MemoRow nameColor={dir.nameColorOf({ type: "agent", id: ADA_ID })} />
          <MemoRow nameColor={dir.nameColorOf({ type: "person", id: "u-colored" })} />
        </div>
      );
    }
    const view = render(<Host tick={0} />);
    expect(renders).toBe(2);
    for (let i = 1; i <= 5; i++) view.rerender(<Host tick={i} />);
    expect(renders).toBe(2);
  });

  test("ComposerStopContext and WorkStripStopContext keep referentially stable arrays across unrelated ChannelPage renders", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    const seenComposer: Array<readonly string[]> = [];
    const seenStrip: Array<readonly string[]> = [];

    function StopObserver() {
      const c = useContext(ComposerStopContext);
      const s = useContext(WorkStripStopContext);
      seenComposer.push(c);
      seenStrip.push(s);
      return <span data-testid="stop-observer">{`${c.length}:${s.length}`}</span>;
    }

    function Wrapper() {
      const [tick, setTick] = useState(0);
      return (
        <>
          <button type="button" data-testid="bump" onClick={() => setTick((n) => n + 1)}>
            {tick}
          </button>
          <ChannelPage channelId={GENERAL_ID} chrome={{ top: <StopObserver /> }} />
        </>
      );
    }

    await renderPage(<Wrapper />, { api, org: true, path: `/org/${ORG_ID}/c/${GENERAL_ID}` });
    await settle(6);

    const beforeCount = seenComposer.length;
    expect(beforeCount).toBeGreaterThan(0);

    for (let i = 0; i < 3; i++) {
      await act(async () => fireEvent.click(rtlScreen.getByTestId("bump")));
      await settle(2);
    }

    expect(seenComposer.length).toBeGreaterThan(beforeCount);
    const firstComposer = seenComposer[0];
    const firstStrip = seenStrip[0];
    if (!firstComposer || !firstStrip) throw new Error("Expected captured stop contexts");
    for (const ref of seenComposer) expect(ref).toBe(firstComposer);
    for (const ref of seenStrip) expect(ref).toBe(firstStrip);
  });
});

describe("KeptChannels MutationObserver cleans up on unhide and unmount", () => {
  test("disconnects per-conversation MutationObserver on unhide, eviction, and unmount (no detached DOM retention)", async () => {
    const prevSupports = globalThis.CSS?.supports;
    const prevObserver = globalThis.MutationObserver;
    const records: Array<{
      observed: Node[];
      disconnected: boolean;
      trigger: (target: Node) => void;
    }> = [];

    if (globalThis.CSS) {
      globalThis.CSS.supports = (prop: string, value?: string) => prop === "content-visibility" && value === "hidden";
    }

    globalThis.MutationObserver = class TrackedObserver {
      private readonly cb: MutationCallback;
      private readonly rec: (typeof records)[number];
      constructor(cb: MutationCallback) {
        this.cb = cb;
        this.rec = {
          observed: [],
          disconnected: false,
          trigger: (target: Node) => {
            if (this.rec.disconnected) return;
            this.cb([{ target } as MutationRecord], this as unknown as MutationObserver);
          },
        };
        records.push(this.rec);
      }
      observe(target: Node) {
        this.rec.observed.push(target);
      }
      disconnect() {
        this.rec.disconnected = true;
      }
      takeRecords() {
        return [];
      }
    } as unknown as typeof MutationObserver;

    try {
      const root = createRootRoute({ component: () => <Outlet /> });
      const org = createRoute({
        getParentRoute: () => root,
        path: "/org/$orgId",
        component: function Org() {
          const { orgId } = org.useParams();
          const page = useCallback(
            (c: KeptChannel) => <main className="shell__main shell__main--chat" data-probe={`${orgId}:${c.id}`} />,
            [orgId],
          );
          return (
            <div className="shell__pages">
              <KeptChannels orgId={orgId} page={page} limit={2}>
                <Outlet />
              </KeptChannels>
            </div>
          );
        },
      });
      const channel = createRoute({ getParentRoute: () => org, path: "c/$channelId", component: () => null });
      const agentDm = createRoute({ getParentRoute: () => org, path: "dm/agent/$agentId", component: () => null });
      const personDm = createRoute({ getParentRoute: () => org, path: "dm/person/$userId", component: () => null });
      const router = createRouter({
        routeTree: root.addChildren([org.addChildren([channel, agentDm, personDm])]),
        history: createMemoryHistory({ initialEntries: ["/org/o1/c/a"] }),
      });
      expect(channel.id as string).toBe(CHANNEL_ROUTE_ID);
      expect([agentDm.id, personDm.id] as string[]).toEqual(Object.keys(DM_ROUTE_IDS));

      const view = render(<RouterProvider router={router} />);
      await settle(3);
      expect(records).toHaveLength(0);

      const go = async (to: string) => {
        await act(async () => {
          await router.history.push(to);
        });
        await settle(2);
      };

      // Hide `a` by switching to `b`: one observer created for `a`.
      await go("/org/o1/c/b");
      expect(records).toHaveLength(1);
      expect(records[0]?.disconnected).toBe(false);
      const nodeA = document.querySelector<HTMLElement>('[data-probe="o1:a"]') as HTMLElement;
      expect(records[0]?.observed).toContain(nodeA);

      // Simulate Activity re-applying display:none while hidden -> observer removes it immediately.
      nodeA.style.display = "none";
      records[0]?.trigger(nodeA);
      expect(nodeA.style.display).toBe("");

      // Unhide `a` (and hide `b`): `a`'s observer disconnects cleanly on unhide!
      await go("/org/o1/c/a");
      expect(records[0]?.disconnected).toBe(true);
      expect(records.filter((r) => !r.disconnected)).toHaveLength(1);

      // Evict `b` past limit=2 by opening `c`, then `d`: evicted conversations disconnect on unmount.
      await go("/org/o1/c/c");
      await go("/org/o1/c/d");
      expect(records.filter((r) => !r.disconnected)).toHaveLength(1);

      // Unmount KeptChannels: zero active observers remain.
      view.unmount();
      expect(records.filter((r) => !r.disconnected)).toHaveLength(0);
    } finally {
      if (globalThis.CSS && prevSupports) globalThis.CSS.supports = prevSupports;
      globalThis.MutationObserver = prevObserver;
    }
  });
});

describe("Composer autocomplete deduplication and SendChecks Intl caching", () => {
  test("Composer runs autocomplete regex scan once when onSelect immediately follows onChange at the same (value, selectionStart)", async () => {
    const channelQuerySpy = spyOn(channelRefs, "channelQuery");
    try {
      function Box() {
        const [value, setValue] = useState("");
        return (
          <Composer
            value={value}
            onChange={setValue}
            onSend={() => {}}
            label="Mensagem"
            sendLabel="Enviar"
            channels={{ listLabel: "Canais", search: () => [] }}
            mentions={{ listLabel: "Menções", search: () => [] }}
          />
        );
      }
      render(<Box />);
      const ta = rtlScreen.getByLabelText("Mensagem") as HTMLTextAreaElement;
      channelQuerySpy.mockClear();

      await act(async () => {
        fireEvent.change(ta, { target: { value: "oi @ad", selectionStart: 6, selectionEnd: 6 } });
        // Simulate browser/React firing onSelect immediately after onChange with identical value and caret.
        Object.defineProperty(ta, "selectionStart", { value: 6, configurable: true });
        Object.defineProperty(ta, "selectionEnd", { value: 6, configurable: true });
        fireEvent.select(ta);
      });

      expect(channelQuerySpy.mock.calls.length).toBe(1);

      // A genuine caret move (different selectionStart) still runs autocomplete tracking.
      await act(async () => {
        Object.defineProperty(ta, "selectionStart", { value: 2, configurable: true });
        Object.defineProperty(ta, "selectionEnd", { value: 2, configurable: true });
        fireEvent.select(ta);
      });

      expect(channelQuerySpy.mock.calls.length).toBe(2);
    } finally {
      channelQuerySpy.mockRestore();
    }
  });

  test("SendChecks dayName caches Intl.RelativeTimeFormat and Intl.DateTimeFormat per locale and options", () => {
    const mutableIntl = Intl as {
      RelativeTimeFormat: typeof Intl.RelativeTimeFormat;
      DateTimeFormat: typeof Intl.DateTimeFormat;
    };
    const NativeRtf = mutableIntl.RelativeTimeFormat;
    const NativeDtf = mutableIntl.DateTimeFormat;
    let rtfConstructs = 0;
    let dtfConstructs = 0;

    mutableIntl.RelativeTimeFormat = new Proxy(NativeRtf, {
      construct(target, args, newTarget) {
        rtfConstructs += 1;
        return Reflect.construct(target, args, newTarget);
      },
    });
    mutableIntl.DateTimeFormat = new Proxy(NativeDtf, {
      construct(target, args, newTarget) {
        dtfConstructs += 1;
        return Reflect.construct(target, args, newTarget);
      },
    });

    try {
      // Unique locale never pre-warmed by earlier tests in this process.
      const locale = "fr-CA";
      const today = ymd(0);
      const inThreeDays = ymd(3);
      const inTenDays = ymd(10);

      const relResults = Array.from({ length: 5 }, () => dayName(today, locale));
      expect(rtfConstructs).toBe(1);
      expect(new Set(relResults).size).toBe(1);

      const weekResults = Array.from({ length: 5 }, () => dayName(inThreeDays, locale));
      expect(dtfConstructs).toBe(1);
      expect(new Set(weekResults).size).toBe(1);

      const farResults = Array.from({ length: 5 }, () => dayName(inTenDays, locale));
      expect(dtfConstructs).toBe(2);
      expect(new Set(farResults).size).toBe(1);
    } finally {
      mutableIntl.RelativeTimeFormat = NativeRtf;
      mutableIntl.DateTimeFormat = NativeDtf;
    }
  });
});
