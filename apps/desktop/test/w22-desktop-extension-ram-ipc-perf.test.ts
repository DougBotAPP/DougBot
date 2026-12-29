import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { provideApi } from "../electron/main/api";
import { bootInfo, precompute } from "../electron/main/boot-info";
import { closeAllLocalAppWindows, openLocalAppWindow } from "../electron/main/local-apps/windows";
import { BOOT_INFO_ARG, syncWindowHidden, windowOptions } from "../electron/main/main-window";
import { configurePaths } from "../electron/main/paths";
import {
  hide as hidePointer,
  IDLE_DESTROY_MS,
  installShortcuts,
  open as openPointer,
  window as pointerWindow,
  resetPointer,
  setShortcutsEnabled,
} from "../electron/main/pointer";
import * as servers from "../electron/main/servers";
import { resetSessions, setSessionPreparer } from "../electron/main/sessions";
import { emit, emitTo, pageOf, registerPage, resetPages } from "../electron/main/windows";
import { CHANNELS } from "../electron/shared/commands";

const DESKTOP_ROOT = path.join(import.meta.dir, "..");
const EXT_ROOT = path.join(DESKTOP_ROOT, "..", "extension");
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

const originalChrome = (globalThis as { chrome?: unknown }).chrome;

afterEach(() => {
  resetPointer();
  resetPages();
  closeAllLocalAppWindows();
  resetSessions();
  configurePaths(null);
  provideApi(null);
  if (originalChrome === undefined) {
    delete (globalThis as { chrome?: unknown }).chrome;
  } else {
    (globalThis as { chrome?: unknown }).chrome = originalChrome;
  }
});

class FakeWindow extends EventEmitter {
  static made: FakeWindow[] = [];
  static nextId = 100;
  options: Record<string, unknown>;
  visible = false;
  destroyed = false;
  excludedFromShownWindowsMenu = false;
  bounds = { x: 0, y: 0, width: 1200, height: 800 };
  throttleCalls: boolean[] = [];
  executedJs: string[] = [];
  webContents: EventEmitter & {
    id: number;
    isDestroyed: () => boolean;
    send: (...args: unknown[]) => void;
    setWindowOpenHandler: () => void;
    loadURL: (url: string) => Promise<void>;
    setBackgroundThrottling: (allowed: boolean) => void;
    executeJavaScript: (js: string) => Promise<void>;
  };

  constructor(options: Record<string, unknown> = {}) {
    super();
    this.options = options;
    this.visible = options.show === true;
    const id = FakeWindow.nextId++;
    this.webContents = Object.assign(new EventEmitter(), {
      id,
      isDestroyed: () => this.destroyed,
      send: () => {},
      setWindowOpenHandler: () => {},
      loadURL: async () => {},
      setBackgroundThrottling: (allowed: boolean) => {
        this.throttleCalls.push(allowed);
      },
      executeJavaScript: async (js: string) => {
        this.executedJs.push(js);
      },
    });
    FakeWindow.made.push(this);
  }

  isDestroyed = () => this.destroyed;
  isVisible = () => this.visible;
  isMinimized = () => false;
  isMaximized = () => false;
  getPosition = () => [this.bounds.x, this.bounds.y];
  getContentSize = () => [this.bounds.width, this.bounds.height];
  setBounds = (next: { x: number; y: number; width: number; height: number }) => {
    this.bounds = { ...next };
  };
  setIgnoreMouseEvents = () => {};
  setFocusable = () => {};
  setAlwaysOnTop = () => {};
  setVisibleOnAllWorkspaces = () => {};
  setHiddenInMissionControl = () => {};
  setWindowButtonVisibility = () => {};
  setHasShadow = () => {};
  setTitle = () => {};
  maximize = () => {};
  restore = () => {};
  show = () => {
    this.visible = true;
  };
  focus = () => {};
  hide = () => {
    this.visible = false;
  };
  close = () => {
    this.destroy();
  };
  destroy = () => {
    if (this.destroyed) return;
    this.destroyed = true;
    this.visible = false;
    this.emit("closed");
  };
  loadURL = async () => {};
}

async function bundlePreload(relPath: string): Promise<string> {
  const built = await Bun.build({
    entrypoints: [path.join(DESKTOP_ROOT, relPath)],
    target: "node",
    format: "cjs",
    external: ["electron"],
  });
  if (!built.success || !built.outputs[0]) {
    throw new Error(`Failed to bundle ${relPath}: ${built.logs.map(String).join("\n")}`);
  }
  return built.outputs[0].text();
}

function runPreloadInVm(
  source: string,
  opts: {
    argv?: string[];
    isMainFrame?: boolean;
    location?: { protocol: string; host?: string; hostname?: string; origin?: string };
    sync?: Record<string, unknown>;
  } = {},
) {
  const worlds = new Map<string, unknown>();
  const syncCalls: string[] = [];
  const win: Record<string, unknown> = opts.location ? { location: opts.location } : {};
  const electron = {
    contextBridge: {
      exposeInMainWorld: (name: string, api: unknown) => {
        worlds.set(name, api);
        win[name] = api;
      },
      executeInMainWorld: (script: { func: (...args: unknown[]) => unknown; args?: unknown[] }) =>
        script.func(...(script.args ?? [])),
    },
    ipcRenderer: {
      invoke: () => Promise.resolve({ ok: true, value: null }),
      send: () => {},
      sendSync: (channel: string) => {
        syncCalls.push(channel);
        return opts.sync?.[channel] ?? null;
      },
      on: () => {},
      removeListener: () => {},
    },
  };
  const mod = { exports: {} };
  const proc: Record<string, unknown> = { platform: process.platform, versions: {}, env: {} };
  if (opts.argv !== undefined) proc.argv = opts.argv;
  if (opts.isMainFrame !== undefined) proc.isMainFrame = opts.isMainFrame;
  runInNewContext(
    source,
    {
      require: (name: string) => {
        if (name === "electron") return electron;
        throw new Error(`Unexpected require(${name}) in sandboxed preload`);
      },
      module: mod,
      exports: mod.exports,
      window: win,
      console,
      URL,
      URLSearchParams,
      process: proc,
    },
    { filename: "preload.cjs" },
  );
  return { worlds, syncCalls };
}

describe("Desktop Electron multi-window RAM, VRAM, and IPC optimizations", () => {
  test("pointer.ts enables V8 code caching, passes window label arg, destroys idle overlay after hide, and cancels destroy on quick reopen", async () => {
    const home = mkdtempSync(joinTmp("dougbot-w22-ptr-"));
    configurePaths({ home, platform: "linux", env: {}, resources: null });
    FakeWindow.made = [];
    provideApi({
      BrowserWindow: FakeWindow as never,
      screen: {
        getCursorScreenPoint: () => ({ x: 100, y: 100 }),
        getDisplayNearestPoint: () => ({
          id: 1,
          bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          workArea: { x: 0, y: 0, width: 1920, height: 1080 },
          scaleFactor: 1,
        }),
      } as never,
      globalShortcut: {
        register: () => true,
        unregister: () => {},
      } as never,
    });
    try {
      expect(IDLE_DESTROY_MS).toBeGreaterThan(0);
      await openPointer("quick");
      expect(FakeWindow.made).toHaveLength(1);
      const first = FakeWindow.made[0];
      if (!first) throw new Error("expected pointer window");
      const webPrefs = first.options.webPreferences as Record<string, unknown>;
      expect(webPrefs.v8CacheOptions).toBe("bypassHeatCheck");
      expect(webPrefs.additionalArguments).toEqual(["--dougbot-window=pointer"]);
      expect(first.isVisible()).toBe(true);
      expect(pageOf("pointer")).not.toBeNull();

      // Reopening during the idle grace cancels destruction and reuses the warm window.
      hidePointer(80);
      expect(first.isVisible()).toBe(false);
      expect(first.isDestroyed()).toBe(false);
      await sleep(20);
      await openPointer("quick");
      await sleep(90);
      expect(first.isDestroyed()).toBe(false);
      expect(FakeWindow.made).toHaveLength(1);

      // Letting the idle grace expire destroys the full-screen transparent window to reclaim RAM/VRAM.
      hidePointer(25);
      await sleep(60);
      expect(first.isDestroyed()).toBe(true);
      expect(pointerWindow()).toBeNull();
      expect(pageOf("pointer")).toBeNull();

      // Next invocation cleanly recreates the overlay.
      await openPointer("quick");
      expect(FakeWindow.made).toHaveLength(2);
      const second = FakeWindow.made[1];
      if (!second) throw new Error("expected recreated pointer window");
      expect(second.isVisible()).toBe(true);

      // Disabling shortcuts destroys any hidden/open pointer window immediately.
      installShortcuts();
      setShortcutsEnabled(false);
      expect(second.isDestroyed()).toBe(true);
      expect(pointerWindow()).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("pointer.ts defers Windows PowerShell/C# hit worker until Pointer is actually opened", () => {
    const src = readFileSync(path.join(DESKTOP_ROOT, "electron/main/pointer.ts"), "utf8");
    const installBody = src.slice(
      src.indexOf("export function installShortcuts"),
      src.indexOf("export function uninstallShortcuts"),
    );
    const setBody = src.slice(
      src.indexOf("export function setShortcuts("),
      src.indexOf("export function setShortcutsEnabled"),
    );
    const openBody = src.slice(
      src.indexOf("export async function open("),
      src.indexOf("export async function toggle("),
    );
    expect(installBody).not.toContain("prepareScreenHitWorker()");
    expect(setBody).not.toContain("prepareScreenHitWorker()");
    expect(openBody).toContain('if (mode === "pointing") prepareScreenHitWorker()');
  });

  test("windows.ts excludes pointer from runner://line and runner://state broadcasts while preserving emitTo", () => {
    const received = new Map<string, unknown[]>();
    const makePage = (label: string, id: number) => ({
      id,
      isDestroyed: () => false,
      send: (_channel: string, msg: unknown) => {
        const list = received.get(label) ?? [];
        list.push(msg);
        received.set(label, list);
      },
    });
    registerPage("popover", makePage("popover", 1));
    registerPage("welcome", makePage("welcome", 2));
    registerPage("prefs", makePage("prefs", 3));
    registerPage("notch", makePage("notch", 4));
    registerPage("pointer", makePage("pointer", 5));
    registerPage("main:10", makePage("main:10", 6));
    registerPage("main-cover:10", makePage("main-cover:10", 7));

    emit("runner://line", { homeId: "h1", line: '{"ok":true}' });
    emit("runner://state", { homeId: "h1", running: true, removed: false });

    for (const subscribed of ["popover", "welcome", "prefs", "notch"]) {
      expect(received.get(subscribed)).toHaveLength(2);
    }
    expect(received.get("pointer")).toBeUndefined();
    expect(received.get("main:10")).toBeUndefined();
    expect(received.get("main-cover:10")).toBeUndefined();

    emitTo("pointer", "pointer://open", { mode: "quick" });
    expect(received.get("pointer")).toEqual([{ event: "pointer://open", payload: { mode: "quick" } }]);
  });

  test("src/main.tsx skips DesktopStore instantiation inside the pointer renderer and lazy-loads Pointer directly", () => {
    const mainTsx = readFileSync(path.join(DESKTOP_ROOT, "src/main.tsx"), "utf8");
    expect(mainTsx).toContain('host.window !== "pointer"');
    expect(mainTsx).toContain("store?.start()");
    expect(mainTsx).toContain('import("./windows/Pointer")');
  });

  test("main-window.ts passes BootInfo via additionalArguments, toggles backgroundThrottling on hide/show, and local-apps sets v8CacheOptions", async () => {
    precompute();
    const opts = windowOptions({ width: 1240, height: 800 }, true, "darwin");
    const web = opts.webPreferences as { additionalArguments?: string[]; v8CacheOptions?: string };
    expect(web.v8CacheOptions).toBe("bypassHeatCheck");
    const arg = web.additionalArguments?.find((a) => a.startsWith(BOOT_INFO_ARG));
    expect(arg).toBeDefined();
    expect(JSON.parse(decodeURIComponent((arg ?? "").slice(BOOT_INFO_ARG.length)))).toEqual(bootInfo());

    const win = new FakeWindow({});
    syncWindowHidden(win as never, true);
    syncWindowHidden(win as never, false);
    expect(win.throttleCalls).toEqual([true, false]);

    // Verify local-apps/windows.ts configures v8CacheOptions: "bypassHeatCheck".
    const home = mkdtempSync(joinTmp("dougbot-w22-localapp-"));
    configurePaths({ home, platform: "linux", env: {}, resources: null });
    servers.load();
    servers.choose("https://dougbot.app");
    setSessionPreparer(() => {});
    FakeWindow.made = [];
    provideApi({
      BrowserWindow: FakeWindow as never,
      session: { defaultSession: {}, fromPartition: () => ({}) } as never,
      screen: {
        getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
      } as never,
    });
    try {
      await openLocalAppWindow({
        orgId: "11111111-1111-4111-8111-111111111111",
        appId: "la_AbCdEfGhIjKlMnOp",
        title: "Demo App",
      });
      expect(FakeWindow.made).toHaveLength(1);
      const localPrefs = FakeWindow.made[0]?.options.webPreferences as Record<string, unknown>;
      expect(localPrefs.v8CacheOptions).toBe("bypassHeatCheck");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("preload/app.ts and preload/main-window.ts avoid synchronous sendSync via additionalArguments while preserving fallback and frame/origin guards", async () => {
    const [appCjs, mainCjs] = await Promise.all([
      bundlePreload("electron/preload/app.ts"),
      bundlePreload("electron/preload/main-window.ts"),
    ]);

    // app.ts fast path: reads --dougbot-window=pointer with ZERO sendSync IPCs.
    const appFast = runPreloadInVm(appCjs, {
      argv: ["electron", "--dougbot-window=pointer"],
      isMainFrame: true,
      location: { protocol: "dougbot-desktop:", host: "app", hostname: "app" },
    });
    expect(appFast.syncCalls).toEqual([]);
    expect((appFast.worlds.get("__dougbotElectron") as { window?: string })?.window).toBe("pointer");

    // app.ts fallback path: without additionalArguments, falls back to sendSync.
    const appFallback = runPreloadInVm(appCjs, {
      sync: { [CHANNELS.windowLabel]: "popover" },
    });
    expect(appFallback.syncCalls).toEqual([CHANNELS.windowLabel]);
    expect((appFallback.worlds.get("__dougbotElectron") as { window?: string })?.window).toBe("popover");

    // app.ts security guard: foreign origin or subframe gets NOTHING and zero sendSync.
    for (const bad of [
      {
        argv: ["electron", "--dougbot-window=pointer"],
        isMainFrame: true,
        location: { protocol: "https:", host: "evil.example", hostname: "evil.example" },
      },
      {
        argv: ["electron", "--dougbot-window=pointer"],
        isMainFrame: false,
        location: { protocol: "dougbot-desktop:", host: "app", hostname: "app" },
      },
    ]) {
      const blocked = runPreloadInVm(appCjs, bad);
      expect(blocked.worlds.size).toBe(0);
      expect(blocked.syncCalls).toEqual([]);
    }

    // main-window.ts fast path: reads --dougbot-boot-info=... with ZERO sendSync IPCs.
    const sampleInfo = { version: "1.2.3", platform: "mac" as const, renderer: "gpu" as const, system: null };
    const encoded = `${BOOT_INFO_ARG}${encodeURIComponent(JSON.stringify(sampleInfo))}`;
    const mainFast = runPreloadInVm(mainCjs, {
      argv: ["electron", encoded],
      isMainFrame: true,
      location: { protocol: "https:", origin: "https://dougbot.app" },
    });
    expect(mainFast.syncCalls).toEqual([]);
    expect((mainFast.worlds.get("__agentesDesktop") as { version?: string; engine?: string })?.version).toBe("1.2.3");
    expect((mainFast.worlds.get("__agentesDesktop") as { engine?: string })?.engine).toBe("electron");
    expect(Object.isFrozen(mainFast.worlds.get("__agentesDesktop"))).toBe(true);
    expect(mainFast.worlds.has("__TAURI_INTERNALS__")).toBe(true);

    // main-window.ts fallback path: without additionalArguments, falls back to sendSync.
    const mainFallback = runPreloadInVm(mainCjs, {
      sync: { [CHANNELS.bootInfo]: sampleInfo },
    });
    expect(mainFallback.syncCalls).toEqual([CHANNELS.bootInfo]);
    expect((mainFallback.worlds.get("__agentesDesktop") as { version?: string })?.version).toBe("1.2.3");

    // main-window.ts security guard: about:blank, file:, app scheme, or subframe gets NOTHING and zero sendSync.
    for (const bad of [
      { argv: ["electron", encoded], isMainFrame: true, location: { protocol: "about:", origin: "null" } },
      { argv: ["electron", encoded], isMainFrame: true, location: { protocol: "file:", origin: "null" } },
      {
        argv: ["electron", encoded],
        isMainFrame: true,
        location: { protocol: "dougbot-desktop:", origin: "dougbot-desktop://app" },
      },
      {
        argv: ["electron", encoded],
        isMainFrame: false,
        location: { protocol: "https:", origin: "https://dougbot.app" },
      },
    ]) {
      const blocked = runPreloadInVm(mainCjs, bad);
      expect(blocked.worlds.size).toBe(0);
      expect(blocked.syncCalls).toEqual([]);
    }
  });
});

function createMockChrome() {
  const makeEvent = () => {
    const listeners: Array<(...args: unknown[]) => void> = [];
    return {
      listeners,
      addListener(cb: (...args: unknown[]) => void) {
        listeners.push(cb);
      },
      removeListener(cb: (...args: unknown[]) => void) {
        const i = listeners.indexOf(cb);
        if (i >= 0) listeners.splice(i, 1);
      },
      fire(...args: unknown[]) {
        for (const cb of [...listeners]) cb(...args);
      },
    };
  };

  const localStore = new Map<string, unknown>();
  const sessionStore = new Map<string, unknown>();
  const alarms = new Map<string, { name: string; periodInMinutes?: number }>();
  const tabGroupsMap = new Map<
    number,
    { id: number; windowId: number; collapsed: boolean; color: string; title?: string }
  >();
  let nextGroupId = 10;

  const counts = {
    storageLocalGet: 0,
    storageLocalGetKeys: [] as string[],
    tabsGet: 0,
    alarmsCreate: 0,
    alarmsClear: 0,
    badgeSetText: 0,
    badgeSetTitle: 0,
    permissionsContains: 0,
    scriptingGetRegistered: 0,
    tabGroupsUpdate: [] as Array<{ id: number; collapsed?: boolean }>,
  };

  const events = {
    tabsActivated: makeEvent(),
    tabsUpdated: makeEvent(),
    tabsRemoved: makeEvent(),
    tabsCreated: makeEvent(),
    tabsAttached: makeEvent(),
    tabGroupsRemoved: makeEvent(),
    storageChanged: makeEvent(),
    alarmsOnAlarm: makeEvent(),
    runtimeInstalled: makeEvent(),
    runtimeStartup: makeEvent(),
    runtimeConnect: makeEvent(),
    runtimeMessage: makeEvent(),
    permissionsAdded: makeEvent(),
    permissionsRemoved: makeEvent(),
    windowsRemoved: makeEvent(),
    actionClicked: makeEvent(),
  };

  const chrome = {
    i18n: { getMessage: (key: string) => key, getUILanguage: () => "en" },
    runtime: {
      id: "ext-test-id",
      getURL: (p: string) => `chrome-extension://ext-test-id/${p}`,
      getManifest: () => ({ version: "0.3.17" }),
      onInstalled: events.runtimeInstalled,
      onStartup: events.runtimeStartup,
      onConnect: events.runtimeConnect,
      onMessage: events.runtimeMessage,
    },
    sidePanel: {
      setPanelBehavior: async () => undefined,
      setOptions: async () => undefined,
      open: async () => undefined,
    },
    action: {
      onClicked: events.actionClicked,
      setBadgeBackgroundColor: async () => undefined,
      setBadgeTextColor: async () => undefined,
      setBadgeText: async () => {
        counts.badgeSetText += 1;
      },
      setTitle: async () => {
        counts.badgeSetTitle += 1;
      },
    },
    storage: {
      local: {
        get: async (keys?: string | string[] | null) => {
          counts.storageLocalGet += 1;
          const list = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : [...localStore.keys()];
          counts.storageLocalGetKeys.push(...list);
          const out: Record<string, unknown> = {};
          for (const k of list) if (localStore.has(k)) out[k] = localStore.get(k);
          return out;
        },
        set: async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) localStore.set(k, v);
        },
        remove: async (keys: string | string[]) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) localStore.delete(k);
        },
      },
      session: {
        get: async (keys?: string | string[] | null) => {
          const list = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : [...sessionStore.keys()];
          const out: Record<string, unknown> = {};
          for (const k of list) if (sessionStore.has(k)) out[k] = sessionStore.get(k);
          return out;
        },
        set: async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) sessionStore.set(k, v);
        },
        remove: async (keys: string | string[]) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) sessionStore.delete(k);
        },
      },
      onChanged: events.storageChanged,
    },
    alarms: {
      get: async (name: string) => alarms.get(name),
      create: async (name: string, info: { periodInMinutes?: number }) => {
        counts.alarmsCreate += 1;
        alarms.set(name, { name, ...info });
      },
      clear: async (name: string) => {
        counts.alarmsClear += 1;
        return alarms.delete(name);
      },
      onAlarm: events.alarmsOnAlarm,
    },
    tabs: {
      get: async (tabId: number) => {
        counts.tabsGet += 1;
        return { id: tabId, index: 0, windowId: 1, active: true, groupId: -1, mutedInfo: { muted: false } };
      },
      query: async () => [],
      update: async (tabId: number) => ({ id: tabId, index: 0, windowId: 1, active: true }),
      group: async ({
        createProperties,
      }: {
        tabIds: number[];
        groupId?: number;
        createProperties?: { windowId?: number };
      }) => {
        const id = nextGroupId++;
        tabGroupsMap.set(id, { id, windowId: createProperties?.windowId ?? 1, collapsed: false, color: "green" });
        return id;
      },
      ungroup: async () => undefined,
      remove: async () => undefined,
      sendMessage: async () => undefined,
      onActivated: events.tabsActivated,
      onUpdated: events.tabsUpdated,
      onRemoved: events.tabsRemoved,
      onCreated: events.tabsCreated,
      onAttached: events.tabsAttached,
    },
    tabGroups: {
      TAB_GROUP_ID_NONE: -1,
      get: async (groupId: number) => tabGroupsMap.get(groupId),
      update: async (groupId: number, patch: { collapsed?: boolean; title?: string; color?: string }) => {
        counts.tabGroupsUpdate.push({ id: groupId, collapsed: patch.collapsed });
        const cur = tabGroupsMap.get(groupId);
        if (cur && patch.collapsed !== undefined) cur.collapsed = patch.collapsed;
        return cur;
      },
      move: async () => undefined,
      onRemoved: events.tabGroupsRemoved,
    },
    windows: {
      WINDOW_ID_NONE: -1,
      getAll: async () => [],
      onRemoved: events.windowsRemoved,
    },
    permissions: {
      contains: async () => {
        counts.permissionsContains += 1;
        return false;
      },
      onAdded: events.permissionsAdded,
      onRemoved: events.permissionsRemoved,
    },
    scripting: {
      executeScript: async () => [],
      getRegisteredContentScripts: async () => {
        counts.scriptingGetRegistered += 1;
        return [];
      },
      registerContentScripts: async () => undefined,
      unregisterContentScripts: async () => undefined,
    },
  };

  (globalThis as { chrome?: unknown }).chrome = chrome;
  return { chrome, counts, events, alarms, tabGroupsMap };
}

function extModuleUrl(rel: string, tag: string): string {
  return `${pathToFileURL(path.join(EXT_ROOT, rel)).href}?w22=${tag}`;
}

describe("Chrome MV3 extension idle wakeup & static content-script guards", () => {
  test("manifest.json has no static content_scripts; page-status.js stays lazily injected via scripting.executeScript", () => {
    const manifest = JSON.parse(readFileSync(path.join(EXT_ROOT, "static/manifest.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(manifest.content_scripts).toBeUndefined();
    const bgSrc = readFileSync(path.join(EXT_ROOT, "src/background.ts"), "utf8");
    expect(bgSrc).toContain('files: ["page-status.js"]');
    expect(bgSrc).toContain("chrome.scripting");
  });

  test("grouping.ts skips collapseMode() storage reads and tabs.get() on every tab switch when groups.size === 0", async () => {
    const { counts, events, tabGroupsMap } = createMockChrome();
    const grouping = await import(extModuleUrl("src/background/grouping.ts", "grouping-idle"));
    grouping.installGroupingListeners();
    await sleep(10);

    const storageAfterBoot = counts.storageLocalGet;
    const tabsGetAfterBoot = counts.tabsGet;
    for (let i = 0; i < 50; i += 1) {
      events.tabsActivated.fire({ tabId: 100 + i, windowId: 1 });
    }
    await sleep(15);
    expect(counts.storageLocalGet).toBe(storageAfterBoot);
    expect(counts.tabsGet).toBe(tabsGetAfterBoot);

    // Once an expanded agent group exists, switching to another tab collapses it cleanly.
    const groupId = await grouping.groupAgentTab(500, 1, { id: "agent-1", name: "Doug" });
    expect(groupId).toBeGreaterThanOrEqual(10);
    const group = tabGroupsMap.get(groupId);
    if (group) group.collapsed = false;
    counts.tabGroupsUpdate.length = 0;
    events.tabsActivated.fire({ tabId: 999, windowId: 1 });
    await sleep(15);
    expect(counts.tabGroupsUpdate.some((u) => u.id === groupId && u.collapsed === true)).toBe(true);
  });

  test("tab-cleanup.ts schedules the 5-min cleanup alarm only while agent tabs are tracked and clears it when empty", async () => {
    const { counts, events, alarms } = createMockChrome();
    const cleanup = await import(extModuleUrl("src/background/tab-cleanup.ts", "cleanup-idle"));
    cleanup.installTabCleanupListeners(() => new Set<number>());
    await sleep(10);

    // Idle boot: 0 alarms created!
    expect(counts.alarmsCreate).toBe(0);
    expect(alarms.size).toBe(0);

    // Tracking an agent tab creates the 5-min alarm.
    await cleanup.trackAgentTab(401, 12);
    expect(counts.alarmsCreate).toBe(1);
    expect(alarms.get(cleanup.CLEANUP_ALARM)?.periodInMinutes).toBe(5);

    // Removing the last tracked tab clears the alarm.
    events.tabsRemoved.fire(401);
    await sleep(10);
    expect(alarms.has(cleanup.CLEANUP_ALARM)).toBe(false);
    expect(counts.alarmsClear).toBeGreaterThanOrEqual(1);

    // Claiming the last tracked tab (pinning it) also clears the alarm.
    await cleanup.trackAgentTab(402, 12);
    expect(alarms.has(cleanup.CLEANUP_ALARM)).toBe(true);
    events.tabsUpdated.fire(402, { pinned: true });
    await sleep(10);
    expect(alarms.has(cleanup.CLEANUP_ALARM)).toBe(false);

    // A stale legacy alarm firing while tracked.size === 0 clears itself permanently.
    alarms.set(cleanup.CLEANUP_ALARM, { name: cleanup.CLEANUP_ALARM, periodInMinutes: 5 });
    events.alarmsOnAlarm.fire({ name: cleanup.CLEANUP_ALARM });
    await sleep(10);
    expect(alarms.has(cleanup.CLEANUP_ALARM)).toBe(false);
  });

  test("background.ts avoids idle syncXScript, idle broadcastSnapshot storage reads, and non-agent onUpdated badge IPCs", async () => {
    const { counts, events } = createMockChrome();
    await import(extModuleUrl("src/background.ts", "bg-idle"));
    await sleep(15);

    // Top-level SW boot must not run syncXScript() IPCs unconditionally.
    expect(counts.permissionsContains).toBe(0);
    expect(counts.scriptingGetRegistered).toBe(0);

    const storageAfterBoot = counts.storageLocalGet;
    const badgeTextAfterBoot = counts.badgeSetText;
    const badgeTitleAfterBoot = counts.badgeSetTitle;

    // 50 normal non-agent page loads and 20 storage/tab-close events with no status page open do zero idle work.
    for (let i = 0; i < 50; i += 1) {
      events.tabsUpdated.fire(700 + i, { status: "complete" }, { id: 700 + i, index: 0, windowId: 1, active: false });
    }
    for (let i = 0; i < 20; i += 1) {
      events.storageChanged.fire({ theme: { newValue: "dark" } }, "local");
      events.tabsRemoved.fire(800 + i);
    }
    await sleep(15);

    expect(counts.storageLocalGet).toBe(storageAfterBoot);
    expect(counts.badgeSetText).toBe(badgeTextAfterBoot);
    expect(counts.badgeSetTitle).toBe(badgeTitleAfterBoot);

    // Install/startup/permission changes DO still run syncXScript().
    events.runtimeInstalled.fire({ reason: "update" });
    await sleep(10);
    expect(counts.permissionsContains).toBe(1);
    expect(counts.scriptingGetRegistered).toBe(1);
  });

  test("panel.ts watchSignIn uses event-driven tabs.onUpdated + visibilitychange/focus with exponential backoff instead of fixed 2.5s polling", () => {
    const panelSrc = readFileSync(path.join(EXT_ROOT, "src/panel.ts"), "utf8");
    const fn = panelSrc.slice(panelSrc.indexOf("function watchSignIn("), panelSrc.indexOf("function showNote("));
    expect(fn).not.toContain("setInterval(");
    expect(fn).toContain("chrome.tabs?.onUpdated?.addListener");
    expect(fn).toContain("chrome.tabs?.onUpdated?.removeListener");
    expect(fn).toContain("visibilitychange");
    expect(fn).toContain("Math.min(delay * 2, 60_000)");
  });
});

function joinTmp(prefix: string): string {
  return path.join(tmpdir(), prefix);
}
