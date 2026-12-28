import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setupDom } from "../../../packages/ui/testing/dom";
import { createAgents, reconnectDelayMs, WORKER_RECONNECT_BACKOFF_MS } from "../src/agents";
import { AGENTS_PORT } from "../src/settings";

const linkSource = readFileSync(join(import.meta.dir, "../../../packages/engine/src/person-browser/link.ts"), "utf8");
const TAB_LINK_MS = Number(linkSource.match(/export const TAB_LINK_MS = ([\d_]+);/)?.[1]?.replace(/_/g, "") ?? 0);

setupDom();

interface MockEvent<T extends (...args: never[]) => void = (...args: unknown[]) => void> {
  listeners: T[];
  addListener(cb: T): void;
  removeListener(cb: T): void;
  emit(...args: Parameters<T>): void;
}

function makeEvent<T extends (...args: never[]) => void = (...args: unknown[]) => void>(): MockEvent<T> {
  const listeners: T[] = [];
  return {
    listeners,
    addListener(cb: T) {
      listeners.push(cb);
    },
    removeListener(cb: T) {
      const idx = listeners.indexOf(cb);
      if (idx >= 0) listeners.splice(idx, 1);
    },
    emit(...args: Parameters<T>) {
      for (const cb of [...listeners]) cb(...args);
    },
  };
}

interface MockPort {
  name: string;
  sender?: { id?: string; url?: string };
  posted: unknown[];
  disconnected: boolean;
  postMessage(msg: unknown): void;
  disconnect(): void;
  onMessage: MockEvent<(msg: unknown) => void>;
  onDisconnect: MockEvent<() => void>;
}

function makePort(name: string, sender?: { id?: string; url?: string }): MockPort {
  const port: MockPort = {
    name,
    sender,
    posted: [],
    disconnected: false,
    postMessage(msg: unknown) {
      if (this.disconnected) throw new Error("Attempting to use a disconnected port object");
      this.posted.push(msg);
    },
    disconnect() {
      this.disconnected = true;
    },
    onMessage: makeEvent<(msg: unknown) => void>(),
    onDisconnect: makeEvent<() => void>(),
  };
  return port;
}

const globals = globalThis as {
  chrome?: unknown;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
};
const originalChrome = globals.chrome;
const originalSetTimeout = globals.setTimeout;
const originalClearTimeout = globals.clearTimeout;
const originalAttachShadow = HTMLElement.prototype.attachShadow;

afterEach(() => {
  if (originalChrome === undefined) delete globals.chrome;
  else globals.chrome = originalChrome;
  globals.setTimeout = originalSetTimeout;
  globals.clearTimeout = originalClearTimeout;
  HTMLElement.prototype.attachShadow = originalAttachShadow;
  document.body.innerHTML = "";
});

function createFakeTimers() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map<number, { at: number; delay: number; cb: () => void }>();
  const scheduledDelays: number[] = [];

  const setTimer = (cb: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = nextId++;
    scheduledDelays.push(ms);
    tasks.set(id, { at: now + ms, delay: ms, cb });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  const clearTimer = (id: ReturnType<typeof setTimeout>) => {
    tasks.delete(id as unknown as number);
  };

  const advance = (ms: number) => {
    const target = now + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestAt = Number.POSITIVE_INFINITY;
      for (const [id, task] of tasks) {
        if (task.at <= target && task.at < earliestAt) {
          earliestAt = task.at;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const next = tasks.get(earliestId);
      tasks.delete(earliestId);
      if (!next) continue;
      now = next.at;
      next.cb();
    }
    now = target;
  };

  return {
    now: () => now,
    setTimer,
    clearTimer,
    advance,
    pendingCount: () => tasks.size,
    scheduledDelays,
  };
}

describe("lazy AGENTS_PORT and jittered exponential backoff", () => {
  function installAgentsChrome() {
    const ports: MockPort[] = [];
    const rpcs: unknown[] = [];
    const storageChanged = makeEvent();
    const tabsRemoved = makeEvent<(tabId: number) => void>();
    const permsAdded = makeEvent();
    const debuggerDetach = makeEvent();

    globals.chrome = {
      i18n: { getMessage: (key: string) => key },
      runtime: {
        lastError: undefined,
        connect: ({ name }: { name: string }) => {
          const p = makePort(name);
          ports.push(p);
          return p;
        },
        sendMessage: async (msg: unknown) => {
          rpcs.push(msg);
          return { ok: true };
        },
      },
      storage: {
        local: {
          get: async () => ({}),
          set: async () => undefined,
        },
        onChanged: storageChanged,
      },
      tabs: {
        get: async (id: number) => ({ id, url: "https://example.com" }),
        update: async () => ({}),
        onRemoved: tabsRemoved,
        onUpdated: makeEvent(),
      },
      permissions: { onAdded: permsAdded },
      debugger: { onDetach: debuggerDetach },
    };

    return { ports, rpcs };
  }

  it("opens zero AGENTS_PORT connections on idle panels so MV3 service worker can sleep", () => {
    const { ports } = installAgentsChrome();
    const panels = Array.from({ length: 5 }, (_, i) =>
      createAgents({
        bar: () => null,
        tabId: () => i + 1,
        changed: () => undefined,
        session: () => ({ key: `tab-${i + 1}`, title: `Sessão ${i + 1}` }),
      }),
    );

    expect(ports.length).toBe(0);
    // Clearing annotations while already idle never wakes the service worker.
    for (const panel of panels) panel.setAnnotateState(null, 0);
    expect(ports.length).toBe(0);

    for (const panel of panels) panel.dispose();
  });

  it("connects lazily on allow/tab.call/annotate and disconnects cleanly when returning to idle", async () => {
    const { ports } = installAgentsChrome();
    const bar = document.createElement("div");
    const agentCtl = createAgents({
      bar: () => bar,
      tabId: () => 42,
      changed: () => undefined,
      session: () => ({ key: "tab-42", title: "Teste" }),
    });

    expect(ports.length).toBe(0);

    // 1. Annotation mode opens the port immediately and syncs state.
    agentCtl.setAnnotateState(42, 1);
    expect(ports.length).toBe(1);
    expect(ports[0]?.posted).toEqual([
      { type: "agent-state", allowed: false, workingAgent: null },
      { type: "annotate-state", tabId: 42, count: 1 },
    ]);

    // Pin updates reuse the existing port without opening another one.
    agentCtl.setAnnotateState(42, 2);
    expect(ports.length).toBe(1);
    expect(ports[0]?.posted.at(-1)).toEqual({ type: "annotate-state", tabId: 42, count: 2 });

    // Exiting annotation while agents are not allowed disconnects cleanly.
    agentCtl.setAnnotateState(null, 0);
    expect(ports[0]?.disconnected).toBe(true);
    expect(ports[0]?.posted.at(-1)).toEqual({ type: "annotate-state", tabId: null, count: 0 });

    // 2. Incoming tab.call (`ask` in auto mode) connects lazily before answering.
    const reply = await agentCtl.answer({ agent: { id: "a1", name: "Doug" }, op: "ask" });
    expect(reply).toEqual({ ok: true, allowed: true });
    expect(ports.length).toBe(2);
    expect(ports[1]?.name).toBe(AGENTS_PORT);
    expect(ports[1]?.disconnected).toBe(false);
    expect(ports[1]?.posted).toEqual([{ type: "agent-state", allowed: true, workingAgent: null }]);

    // Stopping returns to idle and disconnects cleanly so SW can sleep again.
    await agentCtl.stop();
    expect(ports[1]?.disconnected).toBe(true);
    expect(ports[1]?.posted.slice(-2)).toEqual([
      { type: "approval-state", waiting: null },
      { type: "agent-state", allowed: false, workingAgent: null },
    ]);

    // 3. Stopping while waiting on a handoff/approval finishes cleanly without reopening AGENTS_PORT.
    agentCtl.personAsked();
    await agentCtl.answer({ agent: { id: "a1", name: "Doug" }, op: "ask" });
    expect(ports.length).toBe(3);
    const handoffPromise = agentCtl.answer({
      agent: { id: "a1", name: "Doug" },
      op: "handoff",
      message: "Faça login",
    });
    await new Promise((r) => originalSetTimeout(r, 5));
    await agentCtl.stop();
    const handoffReply = await handoffPromise;
    expect(handoffReply.ok).toBe(false);
    expect(ports.length).toBe(3);
    expect(ports[2]?.disconnected).toBe(true);

    agentCtl.dispose();
  });

  it("computes jittered exponential backoff across 300ms -> 1s -> 2s -> 5s", () => {
    expect([...WORKER_RECONNECT_BACKOFF_MS]).toEqual([300, 1_000, 2_000, 5_000]);
    expect(reconnectDelayMs(0, () => 0.5)).toBe(300);
    expect(reconnectDelayMs(1, () => 0.5)).toBe(1_000);
    expect(reconnectDelayMs(2, () => 0.5)).toBe(2_000);
    expect(reconnectDelayMs(3, () => 0.5)).toBe(5_000);
    expect(reconnectDelayMs(8, () => 0.5)).toBe(5_000);

    // ±20% jitter bounds.
    expect(reconnectDelayMs(0, () => 0)).toBe(240);
    expect(reconnectDelayMs(0, () => 1)).toBe(360);
    expect(reconnectDelayMs(3, () => 0)).toBe(4_000);
    expect(reconnectDelayMs(3, () => 1)).toBe(6_000);
  });

  it("backs off on active disconnects, resets on activity, and stops on idle or pagehide", () => {
    const { ports } = installAgentsChrome();
    const timers = createFakeTimers();
    globals.setTimeout = timers.setTimer as unknown as typeof setTimeout;
    globals.clearTimeout = timers.clearTimer as unknown as typeof clearTimeout;

    const agentCtl = createAgents({
      bar: () => null,
      tabId: () => 9,
      changed: () => undefined,
      session: () => ({ key: "tab-9", title: "Teste" }),
      now: timers.now,
      reconnectRandom: () => 0.5,
    });

    // Activate link via annotation.
    agentCtl.setAnnotateState(9, 1);
    expect(ports.length).toBe(1);

    // Four consecutive rapid disconnects follow 300ms -> 1000ms -> 2000ms -> 5000ms -> 5000ms.
    ports[0]?.onDisconnect.emit();
    expect(timers.scheduledDelays.at(-1)).toBe(300);
    timers.advance(300);
    expect(ports.length).toBe(2);

    ports[1]?.onDisconnect.emit();
    expect(timers.scheduledDelays.at(-1)).toBe(1_000);
    timers.advance(1_000);
    expect(ports.length).toBe(3);

    ports[2]?.onDisconnect.emit();
    expect(timers.scheduledDelays.at(-1)).toBe(2_000);
    timers.advance(2_000);
    expect(ports.length).toBe(4);

    ports[3]?.onDisconnect.emit();
    expect(timers.scheduledDelays.at(-1)).toBe(5_000);
    timers.advance(5_000);
    expect(ports.length).toBe(5);

    ports[4]?.onDisconnect.emit();
    expect(timers.scheduledDelays.at(-1)).toBe(5_000);
    timers.advance(5_000);
    expect(ports.length).toBe(6);

    // Worker message proves liveness and resets backoff to 300ms.
    ports[5]?.onMessage.emit({ type: "approval-decision", tabId: 999, approved: false });
    ports[5]?.onDisconnect.emit();
    expect(timers.scheduledDelays.at(-1)).toBe(300);

    // Returning to idle while reconnect timer is pending cancels it and stops reconnecting.
    agentCtl.setAnnotateState(null, 0);
    expect(timers.pendingCount()).toBe(0);
    timers.advance(10_000);
    expect(ports.length).toBe(6);

    // Re-activate, disconnect, then fire `pagehide`: cancels pending reconnect and blocks future connects.
    agentCtl.setAnnotateState(9, 1);
    expect(ports.length).toBe(7);
    ports[6]?.onDisconnect.emit();
    expect(timers.pendingCount()).toBe(1);
    window.dispatchEvent(new Event("pagehide"));
    expect(timers.pendingCount()).toBe(0);
    timers.advance(10_000);
    expect(ports.length).toBe(7);

    // Even a subsequent state call after pagehide does not open a port.
    agentCtl.setAnnotateState(9, 2);
    expect(ports.length).toBe(7);
  });
});

describe("host-page overlay GPU compositing and visibility pause", () => {
  it("replaces box-shadow pulse and full-viewport blur/conic/mask with GPU edge strips and visibility pause", async () => {
    const onMessage = makeEvent<(raw: unknown) => void>();
    const shadows = new Map<Element, ShadowRoot>();
    HTMLElement.prototype.attachShadow = function (init: ShadowRootInit) {
      const root = originalAttachShadow.call(this, init);
      shadows.set(this, root);
      return root;
    };

    globals.chrome = {
      runtime: {
        getURL: (p: string) => `chrome-extension://test-ext/${p}`,
        onMessage,
        sendMessage: async () => ({ ok: true }),
      },
    };

    // Ensure fresh IIFE execution in case another test loaded the module.
    delete (window as unknown as { __dougbotPageStatusInstalled?: boolean }).__dougbotPageStatusInstalled;
    await import(`../src/content/page-status.ts?run=${Date.now()}`);

    let hiddenFlag = false;
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hiddenFlag,
    });

    onMessage.emit({
      __dougbotPageStatus: 1,
      mode: "working",
      agentName: "Doug",
      statusText: "usando sua aba",
      stopText: "Parar",
    });

    // Capture both closed shadow roots (notch host + vignette edge glow).
    const hostEl = [...shadows.keys()].find((el) => el.getAttribute("popover") === "manual");
    const vignetteEl = [...shadows.keys()].find((el) => el !== hostEl);
    expect(hostEl).toBeDefined();
    expect(vignetteEl).toBeDefined();

    const notchShadow = shadows.get(hostEl as Element);
    const vignetteShadow = shadows.get(vignetteEl as Element);
    const notchCss = notchShadow?.querySelector("style")?.textContent ?? "";
    const glowCss = vignetteShadow?.querySelector("style")?.textContent ?? "";

    // 1. `.dot` animates ONLY transform + opacity on ::after (0 animated box-shadow).
    const pulseBlock = notchCss.match(/@keyframes db-pulse\s*\{[\s\S]*?\}/)?.[0] ?? "";
    expect(pulseBlock).toContain("transform:");
    expect(pulseBlock).toContain("opacity:");
    expect(pulseBlock).not.toContain("box-shadow");
    expect(notchCss).toContain(".dot::after");
    expect(notchCss).toContain("will-change: transform, opacity");
    expect(notchCss).toContain(":host([data-hidden]) .dot::after");
    expect(notchCss).toContain("animation-play-state: paused");

    // 2. `.glow` uses 4 thin edge strips with directional linear-gradient (no box-shadow, conic gradient, or masks).
    expect(glowCss).not.toContain("box-shadow");
    expect(glowCss).not.toContain("repeating-conic-gradient");
    expect(glowCss).not.toContain("mask-image");
    expect(glowCss).not.toContain("inset: 0");
    expect(glowCss).toContain("linear-gradient(to bottom");
    expect(glowCss).toContain("linear-gradient(to top");
    expect(glowCss).toContain("linear-gradient(to right");
    expect(glowCss).toContain("linear-gradient(to left");
    expect(glowCss).toContain("animation-play-state: paused");

    const glowEl = vignetteShadow?.querySelector(".glow");
    expect(glowEl?.className).toBe("glow glow--working");
    expect(vignetteShadow?.querySelectorAll(".glow__edge").length).toBe(4);
    for (const side of ["top", "bottom", "left", "right"]) {
      expect(vignetteShadow?.querySelector(`.glow__edge--${side}`)).not.toBeNull();
    }

    // Verify 4K (3840x2160) pixel coverage of the 4 edge strips vs full-viewport render surface.
    const workingEdgePx = Number(glowCss.match(/\.glow--working\s*\{[\s\S]*?--edge-size:\s*(\d+)px/)?.[1] ?? 0);
    expect(workingEdgePx).toBeGreaterThanOrEqual(36);
    expect(workingEdgePx).toBeLessThanOrEqual(48);
    const viewportArea4k = 3840 * 2160;
    const stripArea4k = 2 * 3840 * workingEdgePx + 2 * 2160 * workingEdgePx;
    expect(stripArea4k / viewportArea4k).toBeLessThan(0.07);

    // Approval mode updates tone cleanly while reusing the 4 edge strips.
    onMessage.emit({
      __dougbotPageStatus: 1,
      mode: "approval",
      agentName: "Doug",
      label: "Enviar formulário?",
      approveText: "Aprovar",
      declineText: "Não",
    });
    expect(glowEl?.className).toBe("glow glow--approval");
    expect(vignetteShadow?.querySelectorAll(".glow__edge").length).toBe(4);

    // 3. `visibilitychange` pauses animations when tab goes hidden and resumes when visible.
    expect(hostEl?.hasAttribute("data-hidden")).toBe(false);
    expect(vignetteEl?.hasAttribute("data-hidden")).toBe(false);
    expect(glowEl?.hasAttribute("data-hidden")).toBe(false);

    hiddenFlag = true;
    document.dispatchEvent(new Event("visibilitychange"));
    expect(hostEl?.hasAttribute("data-hidden")).toBe(true);
    expect(vignetteEl?.hasAttribute("data-hidden")).toBe(true);
    expect(glowEl?.hasAttribute("data-hidden")).toBe(true);

    hiddenFlag = false;
    document.dispatchEvent(new Event("visibilitychange"));
    expect(hostEl?.hasAttribute("data-hidden")).toBe(false);
    expect(vignetteEl?.hasAttribute("data-hidden")).toBe(false);
    expect(glowEl?.hasAttribute("data-hidden")).toBe(false);

    // Clean unmount on clear.
    onMessage.emit({ __dougbotPageStatus: 1, mode: "clear" });
    expect(hostEl?.isConnected).toBe(false);
    expect(vignetteEl?.isConnected).toBe(false);
  });
});

describe("adaptive PUT /tab-link heartbeat within 150s server TTL", () => {
  it("widens visible/hidden-linked cadence safely within TAB_LINK_MS and pauses hidden idle tabs", async () => {
    // Load panel.ts in a minimal test DOM to verify both exported helpers and zero idle AGENTS_PORT connects on boot.
    document.body.innerHTML = '<div id="root"></div>';
    let panelBootPortConnects = 0;
    globals.chrome = {
      i18n: { getUILanguage: () => "pt-BR", getMessage: (k: string) => k },
      runtime: {
        id: "ext",
        lastError: undefined,
        getURL: (p: string) => `chrome-extension://ext/${p}`,
        connect: () => {
          panelBootPortConnects += 1;
          return makePort(AGENTS_PORT);
        },
        sendMessage: async () => ({ ok: true }),
        onMessage: makeEvent(),
      },
      storage: {
        local: { get: async () => ({}), set: async () => undefined },
        session: { get: async () => ({}), set: async () => undefined, remove: async () => undefined },
        onChanged: makeEvent(),
      },
      tabs: {
        query: async () => [],
        get: async () => undefined,
        onActivated: makeEvent(),
        onRemoved: makeEvent(),
        onUpdated: makeEvent(),
      },
      permissions: { contains: async () => false, onAdded: makeEvent() },
    };

    const panel = await import("../src/panel");
    expect(panelBootPortConnects).toBe(0);

    expect(panel.TAB_LINK_VISIBLE_BEAT_MS).toBe(60_000);
    expect(panel.TAB_LINK_HIDDEN_LINKED_BEAT_MS).toBe(90_000);
    expect(panel.TAB_LINK_VISIBLE_BEAT_MS).toBeLessThan(TAB_LINK_MS);
    expect(panel.TAB_LINK_HIDDEN_LINKED_BEAT_MS).toBeLessThan(TAB_LINK_MS);

    // Pure cadence table checks.
    expect(panel.tabLinkBeatIntervalMs({ hidden: false, allowed: false, working: false, hasRoot: false })).toBe(60_000);
    expect(panel.tabLinkBeatIntervalMs({ hidden: true, allowed: false, working: false, hasRoot: false })).toBeNull();
    expect(panel.tabLinkBeatIntervalMs({ hidden: true, allowed: true, working: false, hasRoot: false })).toBe(90_000);
    expect(panel.tabLinkBeatIntervalMs({ hidden: true, allowed: false, working: true, hasRoot: false })).toBe(90_000);
    expect(panel.tabLinkBeatIntervalMs({ hidden: true, allowed: false, working: false, hasRoot: true })).toBe(90_000);

    // 1-hour steady-state simulation: 1 visible tab = 60 beats/hr (-58.3% vs 144/hr).
    const visibleTimers = createFakeTimers();
    let visibleBeats = 0;
    const visibleHb = panel.createTabLinkHeartbeat({
      beat: async () => {
        visibleBeats += 1;
      },
      state: () => ({ hidden: false, allowed: false, working: false, hasRoot: false }),
      setTimer: visibleTimers.setTimer,
      clearTimer: visibleTimers.clearTimer,
    });
    await visibleHb.start();
    visibleBeats = 0; // measure steady-state after initial registration beat
    visibleTimers.advance(3_600_000);
    expect(visibleBeats).toBe(60);
    visibleHb.stop();

    // 1-hour steady-state simulation: 5 idle hidden tabs = 0 beats/hr (-100% vs 720/hr).
    const idleTimers = createFakeTimers();
    let idleBeats = 0;
    const idleState = { hidden: true, allowed: false, working: false, hasRoot: false };
    const idlePanels = Array.from({ length: 5 }, () =>
      panel.createTabLinkHeartbeat({
        beat: async () => {
          idleBeats += 1;
        },
        state: () => idleState,
        setTimer: idleTimers.setTimer,
        clearTimer: idleTimers.clearTimer,
      }),
    );
    for (const hb of idlePanels) await hb.start();
    idleBeats = 0; // measure steady-state after initial registration
    idleTimers.advance(3_600_000);
    expect(idleBeats).toBe(0);

    // Returning visible triggers an immediate beat and resumes 60s cadence.
    idleState.hidden = false;
    idlePanels[0]?.onVisibilityChange();
    expect(idleBeats).toBe(1);
    expect(idlePanels[0]?.intervalMs()).toBe(60_000);

    // Going hidden while agent-linked switches to 90s cadence (40 beats/hr).
    idleState.hidden = true;
    idleState.working = true;
    idlePanels[0]?.onVisibilityChange();
    expect(idlePanels[0]?.intervalMs()).toBe(90_000);
    idleBeats = 0;
    idleTimers.advance(3_600_000);
    expect(idleBeats).toBe(40);

    // Finishing work while hidden & unlinked pauses beating immediately.
    idleState.working = false;
    idlePanels[0]?.refresh();
    expect(idlePanels[0]?.intervalMs()).toBeNull();
    idleBeats = 0;
    idleTimers.advance(3_600_000);
    expect(idleBeats).toBe(0);
    for (const hb of idlePanels) hb.stop();
  });
});

describe("O(1) knownPanelTabs guard on chrome.tabs.onRemoved", () => {
  function installBackgroundChrome(initialSession: Record<string, unknown> = {}) {
    const onRemoved = makeEvent<(tabId: number) => void>();
    const onActionClicked = makeEvent<(tab: { id?: number }) => void>();
    const onStorageChanged =
      makeEvent<(changes: Record<string, { newValue?: unknown; oldValue?: unknown }>, area: string) => void>();
    const onMessage =
      makeEvent<
        (msg: unknown, sender: { id?: string; url?: string }, sendResponse: (res?: unknown) => void) => unknown
      >();

    const counters = { sessionGets: 0, sessionRemoves: 0, badgeSets: 0 };
    const removedKeys: string[][] = [];
    const sessionStore: Record<string, unknown> = { ...initialSession };

    globals.chrome = {
      i18n: { getMessage: (k: string) => k },
      sidePanel: {
        setPanelBehavior: async () => undefined,
        setOptions: async () => undefined,
        open: async () => undefined,
      },
      action: {
        onClicked: onActionClicked,
        setBadgeText: async () => {
          counters.badgeSets += 1;
        },
        setBadgeBackgroundColor: async () => undefined,
        setBadgeTextColor: async () => undefined,
        setTitle: async () => undefined,
      },
      alarms: {
        get: async () => ({ name: "dougbot-tab-cleanup" }),
        create: async () => undefined,
        onAlarm: makeEvent(),
      },
      notifications: { create: async () => "", clear: async () => true, onClicked: makeEvent(), onClosed: makeEvent() },
      debugger: {
        onDetach: makeEvent(),
        onEvent: makeEvent(),
        attach: async () => undefined,
        detach: async () => undefined,
        getTargets: async () => [],
        sendCommand: async () => ({}),
      },
      tabGroups: {
        TAB_GROUP_ID_NONE: -1,
        get: async () => undefined,
        query: async () => [],
        update: async () => undefined,
        move: async () => undefined,
        onRemoved: makeEvent(),
      },
      windows: {
        WINDOW_ID_NONE: -1,
        get: async () => ({}),
        getAll: async () => [],
        onRemoved: makeEvent(),
        onFocusChanged: makeEvent(),
      },
      permissions: { contains: async () => false, onAdded: makeEvent(), onRemoved: makeEvent() },
      scripting: {
        getRegisteredContentScripts: async () => [],
        registerContentScripts: async () => undefined,
        unregisterContentScripts: async () => undefined,
      },
      runtime: {
        id: "ext",
        getURL: (p: string) => `chrome-extension://ext/${p}`,
        getManifest: () => ({ version: "0.3.17" }),
        onInstalled: makeEvent(),
        onStartup: makeEvent(),
        onConnect: makeEvent(),
        onMessage,
      },
      storage: {
        local: { get: async () => ({}), set: async () => undefined, remove: async () => undefined },
        session: {
          get: async (keys?: string | string[] | null) => {
            counters.sessionGets += 1;
            if (keys === null || keys === undefined) return { ...sessionStore };
            if (typeof keys === "string") return keys in sessionStore ? { [keys]: sessionStore[keys] } : {};
            const out: Record<string, unknown> = {};
            for (const k of keys) if (k in sessionStore) out[k] = sessionStore[k];
            return out;
          },
          set: async (items: Record<string, unknown>) => {
            Object.assign(sessionStore, items);
          },
          remove: async (keys: string | string[]) => {
            counters.sessionRemoves += 1;
            const list = Array.isArray(keys) ? keys : [keys];
            removedKeys.push(list);
            for (const k of list) delete sessionStore[k];
          },
        },
        onChanged: onStorageChanged,
      },
      tabs: {
        get: async () => undefined,
        query: async () => [],
        onCreated: makeEvent(),
        onUpdated: makeEvent(),
        onActivated: makeEvent(),
        onAttached: makeEvent(),
        onRemoved,
      },
    };

    return { onRemoved, onActionClicked, onStorageChanged, onMessage, counters, removedKeys, sessionStore };
  }

  it("extracts panelOpen, panelSession, and dougbotTabSessions IDs and hydrates lazily once", async () => {
    installBackgroundChrome();
    const { createPanelTabTracker, extractKnownPanelTabsFromSession } = await import(
      `../src/background.ts?tracker=${Date.now()}`
    );

    const extracted = extractKnownPanelTabsFromSession({
      "panelOpen:12": { orgId: "o1", agentId: "a1" },
      "panelSession:15": { orgId: "o1", agentId: "a1", root: "r1" },
      dougbotTabSessions: { "20": { key: "tab-20", root: null, agentId: null, title: "" }, bad: {} },
      unrelatedKey: "ignored",
      "panelOpen:0": { ignored: true },
    });
    expect([...extracted].sort((a, b) => a - b)).toEqual([12, 15, 20]);

    let reads = 0;
    let resolveRead!: (v: Record<string, unknown>) => void;
    const tracker = createPanelTabTracker(() => {
      reads += 1;
      return new Promise((resolve) => {
        resolveRead = resolve;
      });
    });

    // Zero reads before first event.
    expect(reads).toBe(0);
    expect(tracker.isHydrated()).toBe(false);

    // Concurrent hydrate calls coalesce to a single storage.session.get(null).
    const p1 = tracker.hydrate();
    const p2 = tracker.hydrate();
    expect(reads).toBe(1);

    // Tab 12 closed while hydration is in flight must not be re-added when hydration finishes.
    tracker.remove(12);
    resolveRead({ "panelOpen:12": {}, "panelSession:15": {} });
    await Promise.all([p1, p2]);

    expect(tracker.isHydrated()).toBe(true);
    expect(tracker.has(12)).toBe(false);
    expect(tracker.has(15)).toBe(true);

    // Further hydrations are no-ops.
    await tracker.hydrate();
    expect(reads).toBe(1);

    // Passive storage.onChanged tracking records new panel tabs with zero storage reads.
    tracker.observeSessionChanges({
      "panelOpen:77": { newValue: { orgId: "o", agentId: "a" } },
      "panelSession:88": { newValue: { orgId: "o", agentId: "a", root: null } },
    });
    expect(reads).toBe(1);
    expect(tracker.has(77)).toBe(true);
    expect(tracker.has(88)).toBe(true);
  });

  it("performs 0 chrome.storage.session IPC calls across 50 unrelated tab closes and still cleans up panel tabs", async () => {
    const { onRemoved, onActionClicked, onStorageChanged, counters, removedKeys, sessionStore } =
      installBackgroundChrome({
        "panelSession:5": { orgId: "o1", agentId: "a1", root: null },
        dougbotTabSessions: { "5": { key: "tab-5", root: null, agentId: "a1", title: "Teste" } },
      });

    // Load a fresh background module instance wired to the mock Chrome above.
    await import(`../src/background.ts?warm=${Date.now()}`);

    // Zero storage.session reads on SW cold boot before any panel or tab-close event.
    expect(counters.sessionGets).toBe(0);

    // Opening a panel on tab 7 triggers one-time lazy hydration from chrome.storage.session.
    onActionClicked.emit({ id: 7 });
    await new Promise((r) => originalSetTimeout(r, 15));
    expect(counters.sessionGets).toBe(1);

    // Also track tab 9 via passive storage.session onChanged (as panel.ts openSessionTabs writes panelOpen:9).
    sessionStore["panelOpen:9"] = { orgId: "o1", agentId: "a1" };
    onStorageChanged.emit({ "panelOpen:9": { newValue: sessionStore["panelOpen:9"] } }, "session");

    // Reset counters and close 50 unrelated Chrome tabs: must perform 0 storage.session IPC calls!
    counters.sessionGets = 0;
    counters.sessionRemoves = 0;
    counters.badgeSets = 0;
    for (let id = 100; id < 150; id++) {
      onRemoved.emit(id);
    }
    await new Promise((r) => originalSetTimeout(r, 15));
    expect(counters.sessionGets).toBe(0);
    expect(counters.sessionRemoves).toBe(0);
    expect(counters.badgeSets).toBe(0);

    // Closing a known panel tab hydrated from cold start (tab 5) DOES clean up storage and session state.
    onRemoved.emit(5);
    await new Promise((r) => originalSetTimeout(r, 15));
    expect(removedKeys).toContainEqual(["panelOpen:5", "panelSession:5"]);
    expect(sessionStore["panelSession:5"]).toBeUndefined();
    expect((sessionStore.dougbotTabSessions as Record<string, unknown>)["5"]).toBeUndefined();

    // Closing tab 9 tracked via storage.onChanged also cleans up its panelOpen key.
    onRemoved.emit(9);
    await new Promise((r) => originalSetTimeout(r, 15));
    expect(removedKeys).toContainEqual(["panelOpen:9", "panelSession:9"]);
    expect(sessionStore["panelOpen:9"]).toBeUndefined();
  });

  it("hydrates at most once across 50 unrelated tab closes straight from SW cold start", async () => {
    const { onRemoved, counters } = installBackgroundChrome();
    await import(`../src/background.ts?cold=${Date.now()}`);

    expect(counters.sessionGets).toBe(0);
    for (let id = 200; id < 250; id++) {
      onRemoved.emit(id);
    }
    await new Promise((r) => originalSetTimeout(r, 15));
    expect(counters.sessionGets).toBe(1);
    expect(counters.sessionRemoves).toBe(0);
    expect(counters.badgeSets).toBe(0);
  });
});
