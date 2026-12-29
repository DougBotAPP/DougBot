import { afterEach, describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { runInThisContext } from "node:vm";
import { setupDom } from "../../../packages/ui/testing/dom";
import { createAgents } from "../src/agents";
import { createTabLinkFrontTracker, type LinkedTabState } from "../src/background";
import { armSettle, disarmSettle, settlePage, snapshotPage } from "../src/page-scripts";
import { capture, devtools, finalStep, forgetTab, look, onPoint, perform } from "../src/tab-driver";

setupDom();

const globals = globalThis as { chrome?: unknown };
const originalChrome = globals.chrome;
const usedTabs = new Set<number>();

interface RecordedCdpCall {
  tabId: number;
  method: string;
  params?: Record<string, unknown>;
}

function makeSimpleEvent<A extends unknown[] = unknown[]>() {
  const listeners: Array<(...args: A) => void> = [];
  return {
    listeners,
    addListener(cb: (...args: A) => void) {
      listeners.push(cb);
    },
    removeListener(cb: (...args: A) => void) {
      const idx = listeners.indexOf(cb);
      if (idx >= 0) listeners.splice(idx, 1);
    },
    emit(...args: A) {
      for (const cb of [...listeners]) cb(...args);
    },
  };
}

function installCdpHarness(opts?: {
  onMousePressed?: (tabId: number) => void;
  failLayoutMetrics?: boolean;
  viewportMetrics?: { pageX: number; pageY: number; clientWidth: number; clientHeight: number };
}) {
  const calls: RecordedCdpCall[] = [];
  const onEvent = makeSimpleEvent<[{ tabId?: number }, string, unknown?]>();
  const onDetach = makeSimpleEvent<[{ tabId?: number }, string]>();
  let loaderSeq = 1;
  let contextSeq = 1;

  const evalHelperName = (expr: string): string | null => {
    const m = /h\.f\["([^"]+)"\]/.exec(expr);
    return m?.[1] ?? null;
  };
  const isHelperInstall = (expr: string): boolean => expr.includes('f:{"snapshotPage":');

  const sendCommand = async (
    target: { tabId?: number },
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> => {
    const tabId = target.tabId ?? 0;
    usedTabs.add(tabId);
    calls.push({ tabId, method, params });

    if (
      method === "Page.enable" ||
      method === "Network.enable" ||
      method === "Runtime.enable" ||
      method === "Log.enable"
    ) {
      return {};
    }
    if (method === "Page.getFrameTree") {
      return { frameTree: { frame: { id: "frame-main", loaderId: `loader-${loaderSeq}` } } };
    }
    if (method === "Page.createIsolatedWorld") {
      contextSeq += 1;
      delete (globalThis as Record<symbol, unknown>)[Symbol.for("doug.helpers")];
      return { executionContextId: contextSeq };
    }
    if (method === "Page.getLayoutMetrics") {
      if (opts?.failLayoutMetrics) throw new Error("Page.getLayoutMetrics unsupported");
      const vp = opts?.viewportMetrics ?? { pageX: 0, pageY: 120, clientWidth: 1280, clientHeight: 720 };
      return { cssVisualViewport: vp };
    }
    if (method === "Page.captureScreenshot") {
      return { data: "ZmFrZS1qcGVn" };
    }
    if (method === "Page.navigate") {
      loaderSeq += 1;
      onEvent.emit({ tabId }, "Page.frameStartedLoading", { frameId: "frame-main" });
      onEvent.emit({ tabId }, "Page.frameNavigated", {
        frame: { id: "frame-main", loaderId: `loader-${loaderSeq}` },
      });
      onEvent.emit({ tabId }, "Page.loadEventFired", {});
      return {};
    }
    if (method === "Input.dispatchMouseEvent") {
      if (params?.type === "mousePressed") opts?.onMousePressed?.(tabId);
      return {};
    }
    if (method === "Input.dispatchKeyEvent" || method === "Input.insertText") {
      return {};
    }
    if (method === "Runtime.evaluate") {
      const expr = String(params?.expression ?? "");
      try {
        const value = await runInThisContext(`(${expr})`);
        return { result: { value } };
      } catch (error) {
        return {
          result: {},
          exceptionDetails: { text: error instanceof Error ? error.message : String(error) },
        };
      }
    }
    return {};
  };

  return {
    calls,
    onEvent,
    onDetach,
    debuggerApi: { sendCommand, onEvent, onDetach },
    helperCalls() {
      return calls
        .filter((c) => c.method === "Runtime.evaluate")
        .map((c) => {
          const expr = String(c.params?.expression ?? "");
          return { name: evalHelperName(expr), install: isHelperInstall(expr), bytes: expr.length };
        });
    },
    emitMainNavigation(tabId: number) {
      loaderSeq += 1;
      delete (globalThis as Record<symbol, unknown>)[Symbol.for("doug.helpers")];
      onEvent.emit({ tabId }, "Page.frameStartedLoading", { frameId: "frame-main" });
      onEvent.emit({ tabId }, "Page.frameNavigated", {
        frame: { id: "frame-main", loaderId: `loader-${loaderSeq}` },
      });
      onEvent.emit({ tabId }, "Page.loadEventFired", {});
    },
  };
}

afterEach(() => {
  onPoint(null);
  disarmSettle();
  for (const id of usedTabs) forgetTab(id);
  usedTabs.clear();
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("doug.helpers")];
  delete (window as unknown as Record<symbol, unknown>)[Symbol.for("doug.refs")];
  delete (window as unknown as Record<symbol, unknown>)[Symbol.for("doug.settle")];
  document.body.innerHTML = "";
  if (originalChrome === undefined) delete globals.chrome;
  else globals.chrome = originalChrome;
});

describe("extension click latency, settle & cursor optimization", () => {
  it("dispatches active-tab cursor updates fire-and-forget and skips cursor IPC on background tabs", async () => {
    const cdp = installCdpHarness();
    const cursorMessages: Array<{ tabId: number; payload: Record<string, unknown> }> = [];
    let pendingCursorResolvers: Array<() => void> = [];
    let currentTab = { id: 101, windowId: 1, index: 0, active: true, url: "https://example.com" };

    globals.chrome = {
      i18n: { getMessage: (key: string) => key },
      debugger: cdp.debuggerApi,
      runtime: {
        lastError: undefined,
        connect: () => ({
          postMessage: () => undefined,
          disconnect: () => undefined,
          onMessage: makeSimpleEvent(),
          onDisconnect: makeSimpleEvent(),
        }),
        sendMessage: (msg: Record<string, unknown>) => {
          if (msg.op === "page-status") {
            const payload = (msg.payload ?? {}) as Record<string, unknown>;
            if (payload.mode === "cursor") {
              cursorMessages.push({ tabId: msg.tabId as number, payload });
              // Intentionally keep the cursor RPC pending until after click finishes to prove fire-and-forget.
              return new Promise<{ ok: boolean }>((resolve) => {
                pendingCursorResolvers.push(() => resolve({ ok: true }));
              });
            }
          }
          return Promise.resolve({ ok: true });
        },
      },
      storage: {
        local: {
          get: async () => ({}),
          set: async () => undefined,
          remove: async () => undefined,
        },
        onChanged: makeSimpleEvent(),
      },
      tabs: {
        get: async (id: number) => (id === currentTab.id ? currentTab : null),
        onRemoved: makeSimpleEvent(),
        onActivated: makeSimpleEvent(),
      },
      permissions: {
        onAdded: makeSimpleEvent(),
      },
    };

    const agent = { id: "agent-1", name: "Doug" };
    const agents = createAgents({
      bar: () => null,
      tabId: () => currentTab.id,
      changed: () => undefined,
      session: () => ({ key: "tab-101", title: "Test" }),
    });

    try {
      const asked = await agents.answer({ agent, op: "ask" });
      expect(asked).toEqual({ ok: true, allowed: true });

      // Active tab: click completes immediately without blocking on pending cursor RPC or 160ms glide timer.
      const resActive = await agents.answer({
        agent,
        op: "act",
        action: { kind: "click", at: { x: 40, y: 50 } },
        settle: false,
      });
      expect(resActive).toEqual({ ok: true });
      expect(cursorMessages).toHaveLength(1);
      expect(cursorMessages[0]?.tabId).toBe(101);
      expect(pendingCursorResolvers).toHaveLength(1);

      // Flush pending cursor RPC cleanly.
      for (const resolve of pendingCursorResolvers) resolve();
      pendingCursorResolvers = [];

      // Background tab: skips cursor IPC altogether while still dispatching the CDP click.
      currentTab = { id: 102, windowId: 1, index: 1, active: false, url: "https://example.com/bg" };
      const resBg = await agents.answer({
        agent,
        op: "act",
        action: { kind: "click", at: { x: 60, y: 70 } },
        settle: false,
      });
      expect(resBg).toEqual({ ok: true });
      expect(cursorMessages).toHaveLength(1);
      expect(
        cdp.calls.some(
          (c) => c.tabId === 102 && c.method === "Input.dispatchMouseEvent" && c.params?.type === "mousePressed",
        ),
      ).toBe(true);
    } finally {
      await agents.stop(false);
    }
  });

  it("captures sync mutations via armSettle() before act() so settlePage() skips the lateMs stall", async () => {
    document.body.innerHTML = `<button id="btn">Go</button><div id="out"></div>`;
    const origQsa = document.querySelectorAll.bind(document);
    let busyScans = 0;
    document.querySelectorAll = ((selector: string) => {
      if (selector.includes("skeleton")) busyScans += 1;
      return origQsa(selector);
    }) as typeof document.querySelectorAll;

    try {
      expect(armSettle()).toBe(true);
      // Synchronous SPA mutation triggered during click dispatch before settlePage() begins.
      const out = document.getElementById("out");
      if (out) out.textContent = "clicked";
      await Promise.resolve();

      const t0 = performance.now();
      // Large lateMs (2500ms) proves settlePage saw the pre-armed mutation instead of waiting for lateMs.
      const settled = await settlePage(2500, 3000);
      const elapsed = performance.now() - t0;

      expect(settled).toBe(true);
      expect(elapsed).toBeLessThan(1500);
      expect(busyScans).toBeLessThanOrEqual(2);
      expect((window as unknown as Record<symbol, unknown>)[Symbol.for("doug.settle")]).toBeUndefined();

      // disarmSettle cleans up unused pre-armed observers idempotently.
      expect(armSettle()).toBe(true);
      expect(disarmSettle()).toBe(true);
      expect(disarmSettle()).toBe(false);
    } finally {
      document.querySelectorAll = origQsa;
    }
  });

  it("skips pageLoaded and the 2nd settle on SPA clicks, while keeping them on real navigations", async () => {
    document.body.innerHTML = `<button id="spa">Toggle</button><div id="status">idle</div>`;
    const tabSpa = 201;
    const spaCdp = installCdpHarness({
      onMousePressed: () => {
        const status = document.getElementById("status");
        if (status) status.textContent = "toggled";
      },
    });
    globals.chrome = { debugger: spaCdp.debuggerApi };

    await perform(tabSpa, { kind: "click", at: { x: 20, y: 20 } }, true);
    const spaHelpers = spaCdp.helperCalls().map((h) => h.name);
    expect(spaHelpers).toContain("armSettle");
    expect(spaHelpers.filter((n) => n === "settlePage")).toHaveLength(1);
    expect(spaHelpers.filter((n) => n === "pageLoaded")).toHaveLength(0);
    // armSettle must run before Input.dispatchMouseEvent(mousePressed).
    const armIdx = spaCdp.calls.findIndex(
      (c) => c.method === "Runtime.evaluate" && String(c.params?.expression ?? "").includes('h.f["armSettle"]'),
    );
    const pressIdx = spaCdp.calls.findIndex(
      (c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mousePressed",
    );
    expect(armIdx).toBeGreaterThanOrEqual(0);
    expect(pressIdx).toBeGreaterThan(armIdx);

    // Navigation click: Page.frameStartedLoading fires during mousePressed -> pageLoaded + 2nd settle run.
    const tabNav = 202;
    const navCdp = installCdpHarness({
      onMousePressed: (tid) => {
        navCdp.emitMainNavigation(tid);
      },
    });
    globals.chrome = { debugger: navCdp.debuggerApi };

    await perform(tabNav, { kind: "click", at: { x: 20, y: 20 } }, true);
    const navHelpers = navCdp.helperCalls().map((h) => h.name);
    expect(navHelpers.filter((n) => n === "pageLoaded")).toHaveLength(1);
    expect(navHelpers.filter((n) => n === "settlePage")).toHaveLength(2);
  });
});

describe("lazy CDP domains, single helper install, reflow reduction & viewport caching", () => {
  it("enables Network (0-byte vs 10MB buffer), Runtime, and Log lazily only when required", async () => {
    document.body.innerHTML = `<main><h1>Hello</h1><button>Go</button></main>`;
    const tabId = 301;
    const cdp = installCdpHarness();
    globals.chrome = { debugger: cdp.debuggerApi };

    // Read-only look(): zero Network/Runtime/Log enables.
    const snap = await look(tabId);
    expect(snap.snapshot).toContain('heading "Hello"');
    expect(cdp.calls.filter((c) => c.method === "Network.enable")).toHaveLength(0);
    expect(cdp.calls.filter((c) => c.method === "Runtime.enable")).toHaveLength(0);
    expect(cdp.calls.filter((c) => c.method === "Log.enable")).toHaveLength(0);

    // Settled action: lightweight 0-byte Network.enable only; still zero Runtime/Log enables.
    await perform(tabId, { kind: "click", at: { x: 10, y: 10 } }, true);
    const netAfterClick = cdp.calls.filter((c) => c.method === "Network.enable");
    expect(netAfterClick).toHaveLength(1);
    expect(netAfterClick[0]?.params).toEqual({ maxTotalBufferSize: 0, maxResourceBufferSize: 0 });
    expect(cdp.calls.filter((c) => c.method === "Runtime.enable")).toHaveLength(0);
    expect(cdp.calls.filter((c) => c.method === "Log.enable")).toHaveLength(0);

    // devtools(): upgrades Network.enable to 10MB buffer and enables Runtime + Log once.
    await devtools(tabId, { bodies: true });
    await devtools(tabId, {});
    const netAfterDevtools = cdp.calls.filter((c) => c.method === "Network.enable");
    expect(netAfterDevtools).toHaveLength(2);
    expect(netAfterDevtools[1]?.params).toEqual({
      maxTotalBufferSize: 10_000_000,
      maxResourceBufferSize: 1_000_000,
    });
    expect(cdp.calls.filter((c) => c.method === "Runtime.enable")).toHaveLength(1);
    expect(cdp.calls.filter((c) => c.method === "Log.enable")).toHaveLength(1);
  });

  it("installs page helpers once per isolated world and reinstalls cleanly after navigation", async () => {
    document.body.innerHTML = `<main><button id="go">Save</button></main>`;
    const tabId = 302;
    const cdp = installCdpHarness();
    globals.chrome = { debugger: cdp.debuggerApi };

    await look(tabId);
    await look(tabId);
    await finalStep(tabId, { kind: "press", key: "Enter" });
    await perform(tabId, { kind: "click", at: { x: 12, y: 12 } }, true);

    const beforeNav = cdp.helperCalls();
    expect(beforeNav.length).toBeGreaterThanOrEqual(5);
    expect(beforeNav.filter((h) => h.install)).toHaveLength(1);
    // All post-install invocations send only compact dispatch expressions.
    for (const h of beforeNav.slice(1)) {
      expect(h.install).toBe(false);
      expect(h.bytes).toBeLessThan(400);
    }
    expect(cdp.calls.filter((c) => c.method === "Page.getFrameTree")).toHaveLength(1);

    // Main-frame navigation invalidates the world so helpers install once for the new document.
    cdp.emitMainNavigation(tabId);
    await look(tabId);
    const afterNav = cdp.helperCalls();
    expect(afterNav.filter((h) => h.install)).toHaveLength(2);
  });

  it("caches viewport from look() for scroll and uses getLayoutMetrics in capture() with fallback", async () => {
    document.body.innerHTML = `<main><p>Scrollable</p></main>`;
    const tabId = 303;
    const cdp = installCdpHarness({
      viewportMetrics: { pageX: 10, pageY: 200, clientWidth: 1440, clientHeight: 900 },
    });
    globals.chrome = { debugger: cdp.debuggerApi };

    await look(tabId);
    await perform(tabId, { kind: "scroll", direction: "down", pixels: 300 }, false);
    await perform(tabId, { kind: "scroll", direction: "down", pixels: 300 }, false);

    // Zero viewport JS evals or getLayoutMetrics roundtrips needed for scroll after look().
    expect(cdp.helperCalls().filter((h) => h.name === "viewport")).toHaveLength(0);
    expect(cdp.calls.filter((c) => c.method === "Page.getLayoutMetrics")).toHaveLength(0);

    // capture() reads viewport via Page.getLayoutMetrics with zero JS viewport() evals.
    const shot = await capture(tabId);
    expect(shot).toEqual({ data: "ZmFrZS1qcGVn", width: 1440, height: 900 });
    expect(cdp.calls.filter((c) => c.method === "Page.getLayoutMetrics")).toHaveLength(1);
    expect(cdp.helperCalls().filter((h) => h.name === "viewport")).toHaveLength(0);
    const shotCall = cdp.calls.find((c) => c.method === "Page.captureScreenshot");
    expect(shotCall?.params?.clip).toEqual({ x: 10, y: 200, width: 1440, height: 900, scale: 1 });

    // When Page.getLayoutMetrics fails, capture() gracefully falls back to the viewport helper.
    const tabFallback = 304;
    const fallbackCdp = installCdpHarness({ failLayoutMetrics: true });
    globals.chrome = { debugger: fallbackCdp.debuggerApi };
    const fallbackShot = await capture(tabFallback);
    expect(fallbackShot.width).toBeGreaterThan(0);
    expect(fallbackShot.height).toBeGreaterThan(0);
    expect(fallbackCdp.helperCalls().filter((h) => h.name === "viewport")).toHaveLength(1);
  });

  it("avoids .innerText reflows and redundant getComputedStyle calls in snapshotPage()", () => {
    const rows = Array.from({ length: 60 }, (_, i) => `<div class="row"><p>Item ${i}</p></div>`).join("");
    document.body.innerHTML = `
      <main>
        <h1>Dashboard</h1>
        ${rows}
        <label for="user-email">Email</label>
        <input id="user-email" type="email" value="ana@example.com" />
        <button id="save"><svg><title>icon</title></svg>Submit <span hidden>secret</span></button>
        <div style="display: contents"><button id="inside">Inside Contents</button></div>
        <div style="display: none"><p>Hidden block</p></div>
        <div aria-hidden="true"><p>Aria hidden</p></div>
        <div><p>Alpha</p><p>Beta</p></div>
      </main>
    `;

    const origComputed = globalThis.getComputedStyle;
    const origInnerText = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "innerText");
    const origCheckVis = Object.getOwnPropertyDescriptor(Element.prototype, "checkVisibility");
    let computedStyleCalls = 0;
    let innerTextReads = 0;

    globalThis.getComputedStyle = ((el: Element, pseudo?: string | null) => {
      computedStyleCalls += 1;
      return origComputed(el, pseudo);
    }) as typeof globalThis.getComputedStyle;

    Object.defineProperty(HTMLElement.prototype, "innerText", {
      configurable: true,
      get(this: HTMLElement) {
        innerTextReads += 1;
        return origInnerText?.get ? origInnerText.get.call(this) : this.textContent;
      },
      set(this: HTMLElement, v: string) {
        origInnerText?.set?.call(this, v);
      },
    });

    // Simulate Chrome 116+ Element.prototype.checkVisibility (returns false for display:contents & hidden elements).
    Object.defineProperty(Element.prototype, "checkVisibility", {
      configurable: true,
      writable: true,
      value(this: HTMLElement) {
        if (this.hidden) return false;
        const d = this.style?.display;
        const vis = this.style?.visibility;
        if (d === "none" || d === "contents" || vis === "hidden" || vis === "collapse") return false;
        return true;
      },
    });

    try {
      const snap = snapshotPage(2500);
      expect(innerTextReads).toBe(0);
      // Only the single `display: contents` wrapper should fall through to getComputedStyle (out of 130+ elements).
      expect(computedStyleCalls).toBeLessThanOrEqual(4);
      expect(snap.snapshot).toContain('heading "Dashboard" [level=1]');
      expect(snap.snapshot).toContain('textbox "Email"');
      expect(snap.snapshot).toContain('button "Submit"');
      expect(snap.snapshot).toContain('button "Inside Contents"');
      expect(snap.snapshot).toContain("Alpha Beta");
      expect(snap.snapshot).not.toContain("secret");
      expect(snap.snapshot).not.toContain("Hidden block");
      expect(snap.snapshot).not.toContain("Aria hidden");
      expect(snap.snapshot).not.toContain("icon");
    } finally {
      globalThis.getComputedStyle = origComputed;
      if (origInnerText) Object.defineProperty(HTMLElement.prototype, "innerText", origInnerText);
      if (origCheckVis) Object.defineProperty(Element.prototype, "checkVisibility", origCheckVis);
      else Reflect.deleteProperty(Element.prototype, "checkVisibility");
    }
  });
});

describe("multi-tab PUT /tab-link deduplication & panel bundle splitting", () => {
  it("sends PUT /tab-link only when a linked tab's front state actually changes on tab/window switches", async () => {
    const puts: Array<{ tabId: number; linkId: string; front: boolean }> = [];
    let queryActiveCalls = 0;
    const activeByWindow = new Map<number, number>([
      [10, 1],
      [20, 9],
      [30, 300],
    ]);

    const tracker = createTabLinkFrontTracker({
      putLink: async (entry) => {
        puts.push({ tabId: entry.tabId, linkId: entry.linkId, front: entry.front });
      },
      queryActiveTab: async (windowId) => {
        queryActiveCalls += 1;
        return activeByWindow.get(windowId);
      },
      windowIdNone: -1,
    });

    const makeEntry = (tabId: number, windowId: number, front: boolean): LinkedTabState => ({
      tabId,
      windowId,
      origin: "https://dougbot.example",
      orgId: "org-1",
      linkId: `link-${tabId}`,
      allowed: true,
      mode: "auto",
      driver: "doug",
      front,
    });

    // 5 linked tabs in Window 10 (Tab 1 front, Tabs 2..5 background) + 1 linked tab in Window 20.
    tracker.upsert(makeEntry(1, 10, true));
    for (const id of [2, 3, 4, 5]) tracker.upsert(makeEntry(id, 10, false));
    tracker.upsert(makeEntry(9, 20, false));

    // Switch Linked Tab 1 -> unrelated Tab 6: only Tab 1 transitions true -> false (1 PUT, not 5).
    expect(await tracker.onTabActivated(6, 10)).toBe(1);
    expect(puts).toEqual([{ tabId: 1, linkId: "link-1", front: false }]);

    // Switch between unrelated tabs (6 -> 7 -> 8 -> 6): 0 PUTs (before: 15 PUTs!).
    puts.length = 0;
    expect(await tracker.onTabActivated(7, 10)).toBe(0);
    expect(await tracker.onTabActivated(8, 10)).toBe(0);
    expect(await tracker.onTabActivated(6, 10)).toBe(0);
    expect(puts).toHaveLength(0);

    // Switch unrelated Tab 6 -> Linked Tab 2: only Tab 2 transitions false -> true (1 PUT).
    expect(await tracker.onTabActivated(2, 10)).toBe(1);
    expect(puts).toEqual([{ tabId: 2, linkId: "link-2", front: true }]);

    // Switch Linked Tab 2 -> Linked Tab 3: only the 2 affected tabs transition (2 PUTs, not 5).
    puts.length = 0;
    expect(await tracker.onTabActivated(3, 10)).toBe(2);
    expect(puts).toEqual([
      { tabId: 2, linkId: "link-2", front: false },
      { tabId: 3, linkId: "link-3", front: true },
    ]);

    // Duplicate activation of already-front Tab 3: 0 PUTs.
    puts.length = 0;
    expect(await tracker.onTabActivated(3, 10)).toBe(0);
    expect(puts).toHaveLength(0);

    // Focus leaves Chrome (WINDOW_ID_NONE = -1) or goes to Window 30 (no linked tabs): 0 queries, 0 PUTs.
    expect(await tracker.onWindowFocused(-1)).toBe(0);
    expect(await tracker.onWindowFocused(30)).toBe(0);
    expect(queryActiveCalls).toBe(0);
    expect(puts).toHaveLength(0);

    // Focus moves to Window 20 where Linked Tab 9 is active: Tab 3 -> false, Tab 9 -> true (2 PUTs).
    expect(await tracker.onWindowFocused(20)).toBe(2);
    expect(queryActiveCalls).toBe(1);
    expect(puts).toEqual([
      { tabId: 3, linkId: "link-3", front: false },
      { tabId: 9, linkId: "link-9", front: true },
    ]);

    // Re-focusing Window 20 while Tab 9 is already front: 0 PUTs.
    puts.length = 0;
    expect(await tracker.onWindowFocused(20)).toBe(0);
    expect(puts).toHaveLength(0);

    // Detaching/removing tabs updates tracker cleanly.
    tracker.onTabAttached(4, 20);
    tracker.remove(9);
    expect(tracker.size()).toBe(5);
  });

  it("lazy-splits annotator, marks, and bot artwork from eager panel.js and coalesces fitInput", async () => {
    const panelPath = resolve(import.meta.dir, "../src/panel.ts");
    const built = await Bun.build({
      entrypoints: [panelPath],
      target: "browser",
      format: "esm",
      minify: true,
      splitting: true,
    });
    expect(built.success).toBe(true);
    expect(built.outputs.length).toBeGreaterThan(1);

    const entry = built.outputs.find((o) => o.path.endsWith("/panel.js") || o.path === "./panel.js");
    expect(entry).toBeDefined();
    // Pre-optimization monolithic panel.js was ~248 KB; lazy dynamic imports cut eager entry by >100 KB.
    expect(entry?.size ?? Number.POSITIVE_INFINITY).toBeLessThan(160_000);

    const entryCode = (await entry?.text()) ?? "";
    expect(entryCode).not.toContain("__dougbot_annotate_root__");
    expect(entryCode).not.toContain("githubcopilot");

    const source = await Bun.file(panelPath).text();
    expect(source).not.toContain("chrome.tabs.onActivated.addListener");
    expect(source).toContain('import("./annotate-script")');
    expect(source).toContain("requestAnimationFrame(applyFitInput)");
    expect(source).toContain("cancelAnimationFrame(fitInputFrame)");
  });
});
