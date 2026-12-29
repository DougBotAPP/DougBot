import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { provideApi } from "../electron/main/api";
import {
  type CookieFilter,
  cookiesHeaderFor,
  dropForOrigin,
  readAll,
  sentTo,
  setCookieJar,
} from "../electron/main/cookies";
import * as cover from "../electron/main/cover";
import * as hostSync from "../electron/main/host-sync";
import * as localApps from "../electron/main/local-apps/windows";
import { addServerWindow, currentServerWindow, resetServerWindows } from "../electron/main/main-ref";
import * as main from "../electron/main/main-window";
import * as notch from "../electron/main/notch";
import { configurePaths } from "../electron/main/paths";
import { LINE_EVENT, Runners } from "../electron/main/runners";
import * as servers from "../electron/main/servers";
import { resetSessions } from "../electron/main/sessions";
import { emit, registerPage, resetPages } from "../electron/main/windows";
import * as workspaces from "../electron/main/workspaces";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dougbot-idle-power-"));
});
afterEach(() => {
  hostSync.resetHostSync();
  workspaces.resetWorkspaces();
  main.resetMainWindow();
  notch.resetNotch();
  localApps.closeAllLocalAppWindows();
  resetServerWindows();
  cover.resetCover();
  resetPages();
  resetSessions();
  setCookieJar(null);
  provideApi(null);
  configurePaths(null);
  rmSync(root, { recursive: true, force: true });
});

describe("idle notch animations & OS lock/suspend hide", () => {
  test("dynamic-island.css pauses infinite idle eye blink and breathe dot while compact & unhovered", () => {
    const css = readFileSync(path.join(import.meta.dir, "../src/notch/dynamic-island.css"), "utf8");
    expect(css).toContain(
      '.dougbot-dynamic-island[data-layout-state="compact"].dynamic-island-idle:not([data-hovered="true"])',
    );
    expect(css).toContain(":is(.db-face__eye, .notch-idle-presence__dot)");
    const ruleStart = css.indexOf(
      '.dougbot-dynamic-island[data-layout-state="compact"].dynamic-island-idle:not([data-hovered="true"])',
    );
    const ruleBody = css.slice(ruleStart, css.indexOf("}", ruleStart));
    expect(ruleBody).toContain("animation-play-state: paused;");
    expect(ruleBody).toContain("will-change: auto;");
  });

  test("notch hides on lock-screen/suspend and restores via showInactive on unlock-screen/resume only when visible", async () => {
    configurePaths({ home: root, platform: "darwin", env: {}, resources: null });
    const pm = new EventEmitter();
    const screen = new EventEmitter();
    class FakeNotchWindow extends EventEmitter {
      static made: FakeNotchWindow[] = [];
      destroyed = false;
      visible = false;
      excludedFromShownWindowsMenu = false;
      showInactiveCalls = 0;
      hideCalls = 0;
      bounds = { x: 0, y: 0, width: 614, height: 50 };
      webContents = { id: 41, isDestroyed: () => this.destroyed, send() {}, setWindowOpenHandler() {}, on() {} };
      constructor() {
        super();
        FakeNotchWindow.made.push(this);
      }
      isDestroyed = () => this.destroyed;
      destroy = () => {
        this.destroyed = true;
        this.emit("closed");
      };
      isVisible = () => this.visible;
      isMinimized = () => false;
      isFocused = () => false;
      getBounds = () => ({ ...this.bounds });
      setBounds = (next: typeof this.bounds) => {
        this.bounds = next;
      };
      showInactive = () => {
        this.visible = true;
        this.showInactiveCalls += 1;
        this.emit("show");
      };
      hide = () => {
        this.visible = false;
        this.hideCalls += 1;
        this.emit("hide");
      };
      setFocusable() {}
      setIgnoreMouseEvents() {}
      setAlwaysOnTop() {}
      setVisibleOnAllWorkspaces() {}
      setHiddenInMissionControl() {}
      setHasShadow() {}
      setWindowButtonVisibility() {}
      getNativeWindowHandle = () => Buffer.alloc(8);
      loadURL = async () => {};
    }
    provideApi({ BrowserWindow: FakeNotchWindow as never, screen: screen as never, powerMonitor: pm as never });
    notch.provideNative({
      findNotch: () => ({ screen: { x: 0, y: 0, width: 1512, height: 982 }, top: 0, width: 200, height: 32 }),
    });

    await notch.setEnabled(true);
    const win = FakeNotchWindow.made[0];
    expect(win).toBeDefined();
    if (!win) throw new Error("expected notch window");

    win.emit("ready-to-show");
    expect(win.visible).toBe(true);
    expect(win.showInactiveCalls).toBe(1);

    // Lock then suspend: hides once and preserves hiddenForPower across consecutive pause events.
    pm.emit("lock-screen");
    expect(win.visible).toBe(false);
    expect(win.hideCalls).toBe(1);
    pm.emit("suspend");
    expect(win.hideCalls).toBe(1);

    // Resume restores via showInactive().
    pm.emit("unlock-screen");
    expect(win.visible).toBe(true);
    expect(win.showInactiveCalls).toBe(2);

    // A notch already hidden by place(0, 0) stays hidden across lock/unlock.
    await notch.place(0, 0);
    expect(win.visible).toBe(false);
    pm.emit("lock-screen");
    pm.emit("unlock-screen");
    expect(win.visible).toBe(false);
    expect(win.showInactiveCalls).toBe(2);

    // Disabling detaches all powerMonitor listeners.
    await notch.setEnabled(false);
    for (const ev of ["lock-screen", "suspend", "unlock-screen", "resume"]) {
      expect(pm.listenerCount(ev)).toBe(0);
    }
  });
});

describe("host-sync adaptive backoff, powerMonitor pause, and rescan skip", () => {
  test("backoff steps progress 60s → 120s → 300s → 600s and reset on any change", () => {
    expect(hostSync.BACKOFF_MS).toEqual([60_000, 120_000, 300_000, 600_000]);
    let step = 0;
    const delays: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      delays.push(hostSync.backoffDelayMs(step));
      step = hostSync.nextBackoffStep(step, true);
    }
    expect(delays).toEqual([60_000, 120_000, 300_000, 600_000, 600_000, 600_000]);
    expect(hostSync.nextBackoffStep(step, false)).toBe(0);

    // 24-hour steady-state wake count drops from 1,440/day (fixed 60s) to 146/day (144/day at steady 600s).
    let elapsed = 0;
    let spawns = 0;
    let s = 0;
    while (elapsed < 86_400_000) {
      elapsed += hostSync.backoffDelayMs(s);
      if (elapsed <= 86_400_000) {
        spawns += 1;
        s = hostSync.nextBackoffStep(s, true);
      }
    }
    expect(spawns).toBeLessThanOrEqual(146);
    expect(spawns).toBeGreaterThanOrEqual(144);
  });

  test("skips runners.rescan() when steady-state & all orgs tracked; runs rescan on fresh, gone, or untracked org", async () => {
    const tracked = new Set<string>(["0e7c1d2a-0000-4000-8000-000000000001"]);
    let rescanCalls = 0;
    let removed: string[] = [];
    const emitted: string[] = [];
    let stdout = JSON.stringify({
      status: "on",
      homes: [{ orgId: "0e7c1d2a-0000-4000-8000-000000000001", new: false }],
      gone: [],
    });

    hostSync.setHostSyncDeps({
      isRunning: () => true,
      runnerBinary: () => "/fake/runner",
      loopback: () => "http://127.0.0.1:4310",
      computerName: async () => "Test-Mac",
      runProgram: async () => ({ code: 0, out: `${stdout}\n`, err: "", cut: null }),
      checkTailnet: async () => {},
      ensureServed: async () => {},
      runners: {
        moveOwnHomes: () => ({ moved: 0, waiting: 0 }),
        remove: async (org) => {
          removed.push(org);
          tracked.delete(org);
        },
        rescan: async () => {
          rescanCalls += 1;
          tracked.add("0e7c1d2a-0000-4000-8000-000000000002");
        },
        restart: async () => {},
        has: (org) => tracked.has(org),
        isQuitting: () => false,
      },
      emitNewHome: (org) => emitted.push(org),
    });

    // Steady state: already tracked, no fresh, no gone -> rescan skipped!
    await hostSync.syncNow([]);
    expect(rescanCalls).toBe(0);

    // Untracked org returned -> rescan runs.
    stdout = JSON.stringify({
      status: "on",
      homes: [
        { orgId: "0e7c1d2a-0000-4000-8000-000000000001", new: false },
        { orgId: "0e7c1d2a-0000-4000-8000-000000000002", new: false },
      ],
      gone: [],
    });
    await hostSync.syncNow([]);
    expect(rescanCalls).toBe(1);

    // Now both are tracked -> rescan skipped again.
    await hostSync.syncNow([]);
    expect(rescanCalls).toBe(1);

    // Fresh org -> rescan runs and emits NEW_HOME_EVENT.
    stdout = JSON.stringify({
      status: "on",
      homes: [{ orgId: "0e7c1d2a-0000-4000-8000-000000000002", new: true }],
      gone: [],
    });
    await hostSync.syncNow([]);
    expect(rescanCalls).toBe(2);
    expect(emitted).toEqual(["0e7c1d2a-0000-4000-8000-000000000002"]);

    // Gone org -> removed + rescan runs.
    removed = [];
    stdout = JSON.stringify({
      status: "on",
      homes: [{ orgId: "0e7c1d2a-0000-4000-8000-000000000001", new: false }],
      gone: ["0e7c1d2a-0000-4000-8000-000000000002"],
    });
    await hostSync.syncNow([]);
    expect(removed).toEqual(["0e7c1d2a-0000-4000-8000-000000000002"]);
    expect(rescanCalls).toBe(3);
  });

  test("pauses host-sync loop on lock-screen/suspend, wakes & resets backoff on unlock-screen/resume and trigger()", async () => {
    const pm = new EventEmitter();
    provideApi({ powerMonitor: pm as never });
    const tracked = new Set(["0e7c1d2a-0000-4000-8000-000000000001"]);
    let runs = 0;

    hostSync.setHostSyncDeps({
      isRunning: () => true,
      runnerBinary: () => "/fake/runner",
      loopback: () => "http://127.0.0.1:4310",
      computerName: async () => null,
      runProgram: async () => {
        runs += 1;
        return {
          code: 0,
          out: `${JSON.stringify({ status: "on", homes: [{ orgId: "0e7c1d2a-0000-4000-8000-000000000001", new: false }], gone: [] })}\n`,
          err: "",
          cut: null,
        };
      },
      checkTailnet: async () => {},
      ensureServed: async () => {},
      runners: {
        moveOwnHomes: () => ({ moved: 0, waiting: 0 }),
        remove: async () => {},
        rescan: async () => {},
        restart: async () => {},
        has: (org) => tracked.has(org),
        isQuitting: () => false,
      },
      emitNewHome: () => {},
      backoffMs: [25, 60, 160, 400],
    });

    hostSync.start();
    // Wait for first two steady ticks (25ms + 60ms) so backoff climbs to 160ms.
    await sleep(120);
    expect(runs).toBeGreaterThanOrEqual(2);
    expect(hostSync.currentBackoffMs()).toBeGreaterThanOrEqual(160);

    // trigger() resets backoff immediately to step 0 (25ms) and runs a sync right away.
    const beforeTrigger = runs;
    hostSync.trigger();
    expect(hostSync.currentBackoffMs()).toBe(25);
    await sleep(10);
    expect(runs).toBeGreaterThan(beforeTrigger);

    // Lock screen: 0 ticks while locked even past the shortest interval.
    pm.emit("lock-screen");
    await sleep(10);
    const lockedCount = runs;
    await sleep(80);
    expect(runs).toBe(lockedCount);

    // Unlock screen: wakes immediately via trigger() and resets backoff to step 0 (25ms).
    pm.emit("unlock-screen");
    expect(hostSync.currentBackoffMs()).toBe(25);
    await sleep(10);
    expect(runs).toBeGreaterThan(lockedCount);
    expect(hostSync.currentBackoffMs()).toBe(25);

    hostSync.stop();
    for (const ev of ["lock-screen", "suspend", "unlock-screen", "resume"]) {
      expect(pm.listenerCount(ev)).toBe(0);
    }
  });
});

describe("URL-scoped cookies.get, workspaces powerMonitor pause, and bounded state.logos", () => {
  test("cookies.ts passes { url } filter instead of dumping full jar, and multi-server workspaces read each server independently", async () => {
    const dir = join(root, "Library", "Application Support", "app.dougbot.desktop");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "servers.json"),
      JSON.stringify({
        current: "https://s0.example.com",
        servers: ["https://s0.example.com", "https://s1.example.com"],
      }),
    );
    configurePaths({ home: root, platform: "darwin", env: {}, resources: null });
    servers.load();

    const domains = Array.from({ length: 50 }, (_, i) => `s${i}.example.com`);
    const allCookies = domains.flatMap((domain) =>
      Array.from({ length: 10 }, (_, j) => ({ name: `c${j}`, value: `v${j}`, domain, path: "/", secure: true })),
    );
    const seenFilters: CookieFilter[] = [];
    let returnedTotal = 0;
    setCookieJar({
      get: async (filter) => {
        seenFilters.push(filter);
        const target = filter.url ? new URL(filter.url) : null;
        const list = target ? allCookies.filter((c) => sentTo(c, target)) : allCookies;
        returnedTotal += list.length;
        return list;
      },
      remove: async () => {},
    });

    const header = await cookiesHeaderFor(new URL("https://s0.example.com/api/app/me"));
    expect(header).toContain("c0=v0");
    expect(seenFilters).toEqual([{ url: "https://s0.example.com/api/app/me" }]);
    expect(returnedTotal).toBe(10); // 10 of 500 cookies instead of 500 of 500!

    seenFilters.length = 0;
    await readAll("https://s1.example.com");
    expect(seenFilters).toEqual([{ url: "https://s1.example.com" }]);

    seenFilters.length = 0;
    await dropForOrigin("https://s0.example.com");
    expect(seenFilters).toEqual([{ url: "https://s0.example.com" }]);

    // Verify workspaces.refreshNow() queries each server in DEFAULT_PARTITION with its own URL.
    const seenAuthByHost = new Map<string, string>();
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(String(input));
      const cookie = (init?.headers as Record<string, string> | undefined)?.Cookie ?? "";
      seenAuthByHost.set(u.hostname, cookie);
      if (u.pathname === "/api/app/me") return Response.json({ organizations: [] });
      if (u.pathname === "/api/app/me/unread") return Response.json({ organizations: [] });
      if (u.pathname === "/api/app/device-accounts") return Response.json({ accounts: [] });
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    try {
      seenFilters.length = 0;
      await workspaces.refreshNow();
      expect(seenFilters.map((f) => f.url).sort()).toEqual(["https://s0.example.com/", "https://s1.example.com/"]);
      expect(seenAuthByHost.get("s0.example.com")).toContain("c0=v0");
      expect(seenAuthByHost.get("s1.example.com")).toContain("c0=v0");
      expect(workspaces.list().every((s) => s.signedIn)).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("workspaces prunes unreferenced rotating logos and enforces MAX_LOGOS = 64 cap", async () => {
    expect(workspaces.MAX_LOGOS).toBe(64);
    const big = new Map<string, string | null>();
    const refs = new Set<string>();
    for (let i = 0; i < 100; i += 1) {
      const href = `https://a.example/logo-${i}.png`;
      big.set(href, `data:image/png;base64,${i}`);
      refs.add(href);
    }
    expect(workspaces.pruneLogos(big, refs).size).toBe(64);
    expect(workspaces.pruneLogos(big, new Set(["https://a.example/logo-99.png"])).size).toBe(1);

    // End-to-end through refreshNow() with 100 rotating logo URLs: cache stays at 1!
    const dir = join(root, "Library", "Application Support", "app.dougbot.desktop");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "servers.json"),
      JSON.stringify({ current: "https://cloud.example", servers: ["https://cloud.example"] }),
    );
    configurePaths({ home: root, platform: "darwin", env: {}, resources: null });
    servers.load();
    setCookieJar({
      get: async () => [{ name: "s", value: "1", domain: "cloud.example", path: "/", secure: true }],
      remove: async () => {},
    });

    let version = 0;
    let logoFetches = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.endsWith("/api/app/me")) {
        return Response.json({
          organizations: [{ id: "o1", name: "Acme", logo: `/logo-v${version}.png`, permissions: [] }],
        });
      }
      if (u.endsWith("/api/app/me/unread")) return Response.json({ organizations: [] });
      if (u.endsWith("/api/app/device-accounts")) return Response.json({ accounts: [] });
      if (u.includes("/logo-v")) {
        logoFetches += 1;
        return new Response(new Uint8Array(64), { headers: { "content-type": "image/png" } });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    try {
      for (version = 1; version <= 100; version += 1) {
        await workspaces.refreshNow();
        expect(workspaces.logoCacheSize()).toBe(1);
      }
      // Returning to v1 must refetch because v1 was pruned (not leaked).
      const before = logoFetches;
      version = 1;
      await workspaces.refreshNow();
      expect(logoFetches).toBe(before + 1);
      expect(workspaces.logoCacheSize()).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("workspaces polling loop pauses on lock-screen/suspend and resumes immediately on unlock-screen/resume", async () => {
    const pm = new EventEmitter();
    provideApi({ powerMonitor: pm as never });
    const dir = join(root, "Library", "Application Support", "app.dougbot.desktop");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "servers.json"),
      JSON.stringify({ current: "https://cloud.example", servers: ["https://cloud.example"] }),
    );
    configurePaths({ home: root, platform: "darwin", env: {}, resources: null });
    servers.load();
    setCookieJar({
      get: async () => [{ name: "s", value: "1", domain: "cloud.example", path: "/", secure: true }],
      remove: async () => {},
    });

    let mePolls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.endsWith("/api/app/me")) {
        mePolls += 1;
        return Response.json({ organizations: [] });
      }
      return Response.json({ organizations: [], accounts: [] });
    }) as typeof fetch;

    try {
      workspaces.start(20);
      await sleep(55);
      expect(mePolls).toBeGreaterThanOrEqual(2);

      pm.emit("lock-screen");
      await sleep(10);
      const locked = mePolls;
      await sleep(70);
      expect(mePolls).toBe(locked);

      pm.emit("unlock-screen");
      await sleep(25);
      expect(mePolls).toBeGreaterThan(locked);

      workspaces.stop();
      for (const ev of ["lock-screen", "suspend", "unlock-screen", "resume"]) {
        expect(pm.listenerCount(ev)).toBe(0);
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("main-window & local-apps powerMonitor throttling and foreground-first openAtStart()", () => {
  function setupMainWindowMocks(savedServers: { current: string; servers: string[]; open: string[] }) {
    const dir = join(root, "Library", "Application Support", "app.dougbot.desktop");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "servers.json"), JSON.stringify(savedServers));
    configurePaths({ home: root, platform: "darwin", env: {}, resources: null });
    servers.load();

    const pm = new EventEmitter();
    const created: Array<{
      win: EventEmitter & Record<string, unknown>;
      origin: string;
      throttled: boolean[];
      jsCalls: string[];
      showCalls: number;
      showInactiveCalls: number;
    }> = [];
    let nextId = 200;

    class FakeBrowserWindow extends EventEmitter {
      destroyed = false;
      visible = true;
      minimized = false;
      focused = false;
      throttled: boolean[] = [];
      jsCalls: string[] = [];
      showCalls = 0;
      showInactiveCalls = 0;
      record: (typeof created)[number];
      contentView = { addChildView() {}, removeChildView() {} };
      webContents: EventEmitter;
      constructor() {
        super();
        const id = nextId++;
        const record = {
          win: this as unknown as EventEmitter & Record<string, unknown>,
          origin: "",
          throttled: this.throttled,
          jsCalls: this.jsCalls,
          showCalls: 0,
          showInactiveCalls: 0,
        };
        this.record = record;
        this.webContents = Object.assign(new EventEmitter(), {
          id,
          isDestroyed: () => this.destroyed,
          loadURL: async (u: string) => {
            record.origin = new URL(u).origin;
          },
          getURL: () => record.origin,
          setWindowOpenHandler() {},
          setZoomFactor() {},
          getZoomFactor: () => 1,
          executeJavaScript: async (js: string) => {
            this.jsCalls.push(js);
            return true;
          },
          insertCSS: async () => "",
          focus() {},
          send() {},
          setBackgroundThrottling: (allowed: boolean) => {
            this.throttled.push(allowed);
          },
        });
        created.push(record);
      }
      isDestroyed = () => this.destroyed;
      isMinimized = () => this.minimized;
      isMaximized = () => false;
      isFullScreen = () => false;
      isFocused = () => this.focused;
      isVisible = () => this.visible;
      getPosition = () => [0, 0];
      getContentSize = () => [1240, 800];
      show = () => {
        this.visible = true;
        this.showCalls += 1;
        this.record.showCalls += 1;
      };
      showInactive = () => {
        this.visible = true;
        this.showInactiveCalls += 1;
        this.record.showInactiveCalls += 1;
      };
      hide = () => {
        this.visible = false;
      };
      focus = () => {
        this.focused = true;
      };
      maximize() {}
      setTitle() {}
      setBackgroundColor() {}
      close = () => {
        this.destroyed = true;
        this.emit("closed");
      };
    }

    class FakeWebContentsView {
      webContents = Object.assign(new EventEmitter(), {
        id: 999,
        isDestroyed: () => false,
        isLoading: () => false,
        setWindowOpenHandler() {},
        loadURL: async () => {},
        executeJavaScript: async () => {},
        close() {},
        send() {},
        stop() {},
        focus() {},
      });
      setBackgroundColor() {}
      setBounds() {}
      setVisible() {}
    }

    provideApi({
      BrowserWindow: FakeBrowserWindow as never,
      WebContentsView: FakeWebContentsView as never,
      nativeTheme: Object.assign(new EventEmitter(), { shouldUseDarkColors: true }) as never,
      screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }] } as never,
      session: { defaultSession: { on() {} }, fromPartition: () => ({ on() {} }) } as never,
      app: { focus() {}, getPath: () => root } as never,
      powerMonitor: pm as never,
    });

    return { pm, created };
  }

  test("openAtStart() opens the foreground window FIRST and defers background windows until ready-to-show", async () => {
    const { created } = setupMainWindowMocks({
      current: "https://cloud.example",
      servers: ["https://cloud.example", "https://own1.example", "https://own2.example"],
      open: ["https://cloud.example", "https://own1.example", "https://own2.example"],
    });

    const opening = main.openAtStart(new URL("https://cloud.example"), 500);
    await sleep(15);

    // Foreground window is created FIRST; background windows wait for first paint.
    expect(created).toHaveLength(1);
    expect(created[0]?.origin).toBe("https://cloud.example");

    // Emitting ready-to-show releases deferred background windows without stealing focus.
    created[0]?.win.emit("ready-to-show");
    await opening;
    await sleep(10);

    expect(created.map((c) => c.origin)).toEqual([
      "https://cloud.example",
      "https://own1.example",
      "https://own2.example",
    ]);
    expect(created[1]?.showInactiveCalls).toBeGreaterThanOrEqual(1);
    expect(created[1]?.showCalls).toBe(0);
    expect(created[2]?.showInactiveCalls).toBeGreaterThanOrEqual(1);
    expect(created[2]?.showCalls).toBe(0);
    expect(currentServerWindow()?.serverOrigin).toBe("https://cloud.example");
  });

  test("openAtStart() fallback timer releases deferred windows even if ready-to-show never fires", async () => {
    const { created } = setupMainWindowMocks({
      current: "https://cloud.example",
      servers: ["https://cloud.example", "https://own1.example"],
      open: ["https://cloud.example", "https://own1.example"],
    });

    await main.openAtStart(new URL("https://cloud.example"), 30);
    expect(created.map((c) => c.origin)).toEqual(["https://cloud.example", "https://own1.example"]);
  });

  test("main-window powerMonitor throttles all windows on lock-screen/suspend and restores only visible ones", () => {
    const pm = new EventEmitter();
    provideApi({ powerMonitor: pm as never });
    const makeWin = (visible: boolean, minimized: boolean) => {
      const throttled: boolean[] = [];
      const js: string[] = [];
      return {
        throttled,
        js,
        isDestroyed: () => false,
        isFocused: () => false,
        isVisible: () => visible,
        isMinimized: () => minimized,
        webContents: {
          setBackgroundThrottling: (v: boolean) => throttled.push(v),
          executeJavaScript: async (code: string) => {
            js.push(code);
          },
        },
      };
    };

    const visibleWin = makeWin(true, false);
    const minimizedWin = makeWin(true, true);
    addServerWindow({
      window: visibleWin as never,
      webContentsId: 1,
      label: "main:1",
      serverOrigin: "https://a.example",
      partition: "",
    });
    addServerWindow({
      window: minimizedWin as never,
      webContentsId: 2,
      label: "main:2",
      serverOrigin: "https://b.example",
      partition: "",
    });

    main.watchPower();
    pm.emit("lock-screen");
    expect(visibleWin.throttled).toEqual([true]);
    expect(minimizedWin.throttled).toEqual([true]);
    expect(visibleWin.js[0]).toContain("toggleAttribute('data-window-hidden',true)");

    pm.emit("unlock-screen");
    expect(visibleWin.throttled).toEqual([true, false]);
    expect(minimizedWin.throttled).toEqual([true, true]);
  });

  test("local-apps/windows throttles Mini-App windows on hide/minimize/blur/lock-screen and restores on focus/unlock", async () => {
    const dir = join(root, "Library", "Application Support", "app.dougbot.desktop");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "servers.json"),
      JSON.stringify({ current: "https://cloud.example", servers: ["https://cloud.example"] }),
    );
    configurePaths({ home: root, platform: "darwin", env: {}, resources: null });
    servers.load();

    const pm = new EventEmitter();
    const throttled: boolean[] = [];
    let made: (EventEmitter & { visible: boolean; minimized: boolean; focused: boolean; close(): void }) | null = null;

    class FakeMiniAppWindow extends EventEmitter {
      destroyed = false;
      visible = true;
      minimized = false;
      focused = true;
      webContents = Object.assign(new EventEmitter(), {
        id: 501,
        setWindowOpenHandler() {},
        loadURL: async () => {},
        setBackgroundThrottling: (allowed: boolean) => throttled.push(allowed),
      });
      constructor() {
        super();
        made = this;
      }
      isDestroyed = () => this.destroyed;
      isVisible = () => this.visible;
      isMinimized = () => this.minimized;
      isMaximized = () => false;
      isFocused = () => this.focused;
      getPosition = () => [10, 10];
      getContentSize = () => [1040, 740];
      maximize() {}
      setTitle() {}
      close = () => {
        this.destroyed = true;
        this.emit("closed");
      };
    }

    provideApi({
      BrowserWindow: FakeMiniAppWindow as never,
      screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }] } as never,
      session: { defaultSession: { on() {} }, fromPartition: () => ({ on() {} }) } as never,
      powerMonitor: pm as never,
    });

    await localApps.openLocalAppWindow({
      orgId: "11111111-1111-4111-8111-111111111111",
      appId: "la_AbCdEfGhIjKlMnOp",
      title: "Demo",
    });
    expect(made).not.toBeNull();
    if (!made) throw new Error("expected mini-app window");
    const win = made as EventEmitter & { visible: boolean; minimized: boolean; focused: boolean; close(): void };

    win.emit("blur");
    win.emit("focus");
    win.emit("minimize");
    win.emit("restore");
    win.emit("hide");
    win.emit("show");
    expect(throttled).toEqual([true, false, true, false, true, false]);

    // Lock screen throttles; unlock restores when visible & focused.
    throttled.length = 0;
    pm.emit("suspend");
    expect(throttled).toEqual([true]);
    pm.emit("resume");
    expect(throttled).toEqual([true, false]);

    // When blurred before lock, unlock keeps window throttled.
    throttled.length = 0;
    win.focused = false;
    pm.emit("lock-screen");
    pm.emit("unlock-screen");
    expect(throttled).toEqual([true, true]);

    // Closing last Mini-App window detaches powerMonitor listeners.
    win.close();
    for (const ev of ["lock-screen", "suspend", "unlock-screen", "resume"]) {
      expect(pm.listenerCount(ev)).toBe(0);
    }
  });
});

describe("IPC filtering for access.* runner events off always-on notch", () => {
  test("windows.emit() respects optional exclude list while preserving delivery to other app windows", () => {
    const sent = new Map<string, unknown[]>();
    const makePage = (label: Parameters<typeof registerPage>[0], id: number) => {
      sent.set(label, []);
      registerPage(label, {
        id,
        isDestroyed: () => false,
        send: (_ch, msg) => sent.get(label)?.push(msg),
      });
    };
    makePage("notch", 1);
    makePage("popover", 2);
    makePage("prefs", 3);
    makePage("main:10", 10);

    emit("runner://line", { homeId: "h1", line: "{}" }, ["notch"]);
    expect(sent.get("notch")).toEqual([]);
    expect(sent.get("popover")).toHaveLength(1);
    expect(sent.get("prefs")).toHaveLength(1);
    expect(sent.get("main:10")).toEqual([]);
  });

  test("Runners.handleLine excludes notch on access.* events while delivering status/jobs to notch and all events to popover", () => {
    const notchEvents: unknown[] = [];
    const popoverEvents: unknown[] = [];
    registerPage("notch", {
      id: 1,
      isDestroyed: () => false,
      send: (_ch, msg) => notchEvents.push(msg),
    });
    registerPage("popover", {
      id: 2,
      isDestroyed: () => false,
      send: (_ch, msg) => popoverEvents.push(msg),
    });

    const instance = new Runners() as unknown as { handleLine(homeId: string, gen: number, raw: Buffer): void };
    const accessEvents = [
      { type: "event", event: { kind: "access.requested", request: { requestId: "r1" } } },
      { type: "event", event: { kind: "access.resolved", requestId: "r1", decision: "granted" } },
      { type: "event", event: { kind: "access.changed", access: { folders: [], tools: {} } } },
      { type: "event", event: { kind: "access.allowed", tool: "commands", byName: "Ana" } },
    ];
    for (const ev of accessEvents) {
      instance.handleLine("h1", 1, Buffer.from(JSON.stringify(ev)));
    }
    expect(notchEvents).toHaveLength(0);
    expect(popoverEvents).toHaveLength(4);
    expect((popoverEvents[0] as { event: string }).event).toBe(LINE_EVENT);

    // Non-access events (even if a job summary contains "access.requested") still reach notch!
    const activeEvents = [
      { type: "event", event: { kind: "status", status: { paired: true } } },
      { type: "event", event: { kind: "job.started", job: { id: "j1", summary: "inspect access.requested" } } },
      { type: "event", event: { kind: "job.finished", jobId: "j1", result: "ok" } },
    ];
    for (const ev of activeEvents) {
      instance.handleLine("h1", 1, Buffer.from(JSON.stringify(ev)));
    }
    expect(notchEvents).toHaveLength(3);
    expect(popoverEvents).toHaveLength(7);
  });
});
