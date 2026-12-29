import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { PermissionNeed } from "@dougbot/adapters/machine-protocol";
import { brandTree, setClientProductName } from "@dougbot/i18n/brand";
import type { LocaleStrings } from "@dougbot/i18n/plurals";
import { act, type ComponentType, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { provideApi } from "../electron/main/api";
import { registerHooks, resetHooks } from "../electron/main/hooks";
import * as notch from "../electron/main/notch";
import { MAX_SHOWING, resetNotify, showingCount, systemNotify } from "../electron/main/notify";
import { configurePaths } from "../electron/main/paths";
import { PointerShortcuts } from "../electron/main/pointer-shortcuts";
import * as prepare from "../electron/main/prepare";
import { holdsSomething, settleServerFolder } from "../electron/main/server-folder-move";
import * as servers from "../electron/main/servers";
import { isServerPage, refreshKnownServerOrigins, windowHooks } from "../electron/main/shell";
import { quitForInstall, setReopenAfterFailedUpdate } from "../electron/main/updater";
import { registerPage, resetPages } from "../electron/main/windows";
import type { WidgetBridgeApi, WidgetSurfaceState } from "../electron/shared/home-widgets";
import { AppProvider } from "../src/app";
import { DesktopStore } from "../src/control/store";
import { createFakeHost, type FakeHost } from "../src/host/fake";
import { createDesktopI18n } from "../src/i18n";
import { loadDesktopStrings, maybeBrand } from "../src/i18n/desktop-strings-lazy";
import { desktopEn } from "../src/i18n/keys.en";
import { desktopPtBR } from "../src/i18n/keys.pt-BR";
import { cachedAppInfo, macGrants, useMacGrants } from "../src/ui/permissions";
import { ToastProvider } from "../src/ui/Toast";
import { WidgetSurface } from "../src/widget/WidgetSurface";
import { PermissionAskSheet } from "../src/windows/Pair";
import { PointerShortcutsSetup } from "../src/windows/PointerShortcutsSetup";
import { Folders } from "../src/windows/prefs/Folders";
import { General } from "../src/windows/prefs/General";
import { PointerShortcutRow } from "../src/windows/prefs/PointerShortcutRow";
import { until } from "./until";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DESKTOP = resolve(import.meta.dir, "..");
const readDesktop = (rel: string) => readFileSync(join(DESKTOP, rel), "utf8");

interface FileMatcherInstance {
  patterns: string[];
  createFilter: () => (file: string, stat: { isDirectory: () => boolean }) => boolean;
}

interface FileMatcherConstructor {
  new (from: string, to: string, macroExpander: (pattern: string) => string, patterns: string[]): FileMatcherInstance;
}

interface FileMatcherModule {
  FileMatcher: FileMatcherConstructor;
  getFileMatchers: (
    config: Record<string, unknown>,
    name: "files" | "asarUnpack",
    defaultDestination: string,
    options: {
      macroExpander: (pattern: string) => string;
      customBuildOptions: Record<string, unknown>;
      globalOutDir: string;
      defaultSrc: string;
    },
  ) => FileMatcherInstance[] | null;
}

function loadFileMatcher(): FileMatcherModule {
  const fromDesktop = createRequire(join(DESKTOP, "package.json"));
  const fromBuilder = createRequire(fromDesktop.resolve("electron-builder"));
  return fromBuilder("app-builder-lib/out/fileMatcher") as FileMatcherModule;
}

async function mountDetached(
  host: FakeHost,
  view: ReactNode,
  i18n = createDesktopI18n("en", host.platform),
): Promise<{
  container: HTMLDivElement;
  store: DesktopStore;
  i18n: typeof i18n;
  unmount: () => Promise<void>;
}> {
  const store = new DesktopStore(host, {});
  const stop = store.start();
  const container = document.createElement("div");
  const root = createRoot(container);
  const App = AppProvider as unknown as ComponentType<{ host: FakeHost; store: DesktopStore }>;
  const Toast = ToastProvider as unknown as ComponentType<Record<string, never>>;
  await act(async () => {
    root.render(
      createElement(I18nextProvider, { i18n }, createElement(App, { host, store }, createElement(Toast, {}, view))),
    );
  });
  return {
    container,
    store,
    i18n,
    unmount: async () => {
      await act(async () => root.unmount());
      stop();
      for (const runner of host.runners.values()) runner.stop();
    },
  };
}

describe("electron-builder packaging exclusions and platform asarUnpack scoping", () => {
  test("excludes koffi C/C++/docs/.d.ts everywhere, keeps runtime JS on mac/win, and omits koffi on linux", () => {
    const { FileMatcher, getFileMatchers } = loadFileMatcher();
    const config = Bun.YAML.parse(readDesktop("electron-builder.yml")) as Record<string, unknown>;
    expect(config.asarUnpack).toBeUndefined();

    const fileStat = { isDirectory: () => false };
    const evalPlatform = (platformKey: "mac" | "win" | "linux") => {
      const platformConfig = (config[platformKey] ?? {}) as Record<string, unknown>;
      // biome-ignore lint/suspicious/noTemplateCurlyInString: electron-builder's own arch macro
      const macroExpander = (p: string) => p.replaceAll("${arch}", "x64");
      const opts = {
        macroExpander,
        customBuildOptions: platformConfig,
        globalOutDir: "/out",
        defaultSrc: "/src",
      };
      const filesMatchers = getFileMatchers(config, "files", "/out", opts) ?? [];
      const unpackMatchers = getFileMatchers(config, "asarUnpack", "/out", opts) ?? [];
      // Mirror electron-builder's production dependency pass (`node_modules/**/*` filtered by `files` exclusions).
      const mergedPatterns = ["node_modules/**/*", ...filesMatchers.flatMap((m) => m.patterns)];
      const filter = new FileMatcher("/src", "/out", macroExpander, mergedPatterns).createFilter();
      const included = (rel: string) => filter(`/src/${rel}`, fileStat);
      const unpacked = (rel: string) => unpackMatchers.some((m) => m.createFilter()(`/src/${rel}`, fileStat));
      return { included, unpacked, unpackMatchers };
    };

    for (const plat of ["mac", "win"] as const) {
      const { included, unpacked } = evalPlatform(plat);
      expect(included("out/main/index.js")).toBe(true);
      expect(included("package.json")).toBe(true);
      // Runtime JS & license remain intact for koffi on mac/win.
      for (const keep of [
        "node_modules/koffi/index.cjs",
        "node_modules/koffi/indirect.cjs",
        "node_modules/koffi/src/koffi/index.cjs",
        "node_modules/koffi/src/koffi/indirect.cjs",
        "node_modules/koffi/package.json",
        "node_modules/koffi/LICENSE.txt",
        "node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node",
      ]) {
        expect({ plat, keep, ok: included(keep) }).toEqual({ plat, keep, ok: true });
        expect({ plat, keep, unpacked: unpacked(keep) }).toEqual({ plat, keep, unpacked: true });
      }
      // C/C++/asm sources, headers, docs, build helper and .d.ts types are excluded.
      for (const drop of [
        "node_modules/koffi/index.d.ts",
        "node_modules/koffi/cnoke.cjs",
        "node_modules/koffi/README.md",
        "node_modules/koffi/CHANGELOG.md",
        "node_modules/koffi/doc/index.md",
        "node_modules/koffi/lib/native/base/base.cc",
        "node_modules/koffi/vendor/libffi/src/closures.c",
        "node_modules/koffi/src/koffi/src/ffi.cc",
        "node_modules/electron-updater/out/AppUpdater.d.ts",
      ]) {
        expect({ plat, drop, ok: included(drop) }).toEqual({ plat, drop, ok: false });
      }
    }

    // Linux drops koffi and @koromix/koffi-* completely and unpacks nothing from ASAR.
    const linux = evalPlatform("linux");
    expect(linux.unpackMatchers).toHaveLength(0);
    expect(linux.included("out/main/index.js")).toBe(true);
    expect(linux.included("node_modules/koffi/index.cjs")).toBe(false);
    expect(linux.included("node_modules/@koromix/koffi-linux-x64/linux_x64/koffi.node")).toBe(false);
    expect(linux.included("node_modules/electron-updater/out/AppUpdater.d.ts")).toBe(false);
  });
});

describe("Electron main cold boot, sync FS elimination, and permission lookup", () => {
  const dirs: string[] = [];
  const tempDir = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    configurePaths(null);
    resetHooks();
    provideApi(null);
    resetPages();
    resetNotify();
    notch.resetNotch();
    setReopenAfterFailedUpdate(() => {});
    while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
  });

  test("prepare.ts lazy-loads mac-native, caches absent setup.json across closed(), and memoizes diskAccess() per homeDir()", () => {
    const src = readDesktop("electron/main/prepare.ts");
    expect(src).not.toMatch(/^import[^\n]*from "\.\/mac-native"/m);
    expect(src).toContain('import("./mac-native")');

    // Absent setup.json is cached so repeated closed()/setupStateGet() avoid sync FS probes.
    const dirA = tempDir("dougbot-prep-a-");
    configurePaths({ home: dirA, platform: "linux", env: { XDG_DATA_HOME: dirA }, resources: null });
    expect(prepare.resume(false)).toBeNull();
    // Write setup.json out-of-band; the cached absence prevents re-reading disk for the same appDataDir.
    const dataDirA = join(dirA, "app.dougbot.desktop");
    mkdirSync(dataDirA, { recursive: true });
    const setupPathA = join(dataDirA, "setup.json");
    writeFileSync(setupPathA, JSON.stringify({ step: "prefs", at: Math.floor(Date.now() / 1000) }));
    prepare.closed("prefs");
    expect(prepare.setupStateGet()).toBeNull();
    // Switching appDataDir invalidates the cache, and setupStateSet/closed update it accurately.
    const dirB = tempDir("dougbot-prep-b-");
    configurePaths({ home: dirB, platform: "linux", env: { XDG_DATA_HOME: dirB }, resources: null });
    prepare.setupStateSet({ step: "prefs" });
    expect(prepare.setupStateGet()).toMatchObject({ step: "prefs" });
    prepare.closed("prefs");
    expect(prepare.setupStateGet()).toBeNull();

    // diskAccess() memoizes per homeDir() on macOS and invalidates when homeDir() changes.
    const macHome1 = tempDir("dougbot-tcc-1-");
    const tccDir1 = join(macHome1, "Library", "Application Support", "com.apple.TCC");
    mkdirSync(tccDir1, { recursive: true });
    const tccFile1 = join(tccDir1, "TCC.db");
    writeFileSync(tccFile1, "ok");
    configurePaths({ home: macHome1, platform: "darwin", env: {}, resources: null });
    expect(prepare.diskAccess()).toBe(true);
    // Remove TCC.db in the same homeDir: cached value stays true without re-probing.
    rmSync(tccFile1);
    expect(prepare.diskAccess()).toBe(true);
    // Switching homeDir invalidates the cache and probes the new home.
    const macHome2 = tempDir("dougbot-tcc-2-");
    configurePaths({ home: macHome2, platform: "darwin", env: {}, resources: null });
    expect(prepare.diskAccess()).toBe(false);
  });

  test("shell.ts uses O(1) Set for isServerPage() updated on serversChanged and defers startup work in openFirstWindows()", () => {
    const dir = tempDir("dougbot-shell-");
    configurePaths({ home: dir, platform: "linux", env: { XDG_CONFIG_HOME: dir }, resources: null });
    registerHooks(windowHooks());
    servers.load();
    refreshKnownServerOrigins();
    expect(isServerPage("https://dougbot.app/org/1")).toBe(false);

    servers.choose("https://dougbot.app");
    expect(isServerPage("https://dougbot.app/org/1")).toBe(true);
    expect(isServerPage("https://evil.example/org/1")).toBe(false);
    expect(isServerPage("not a url")).toBe(false);

    servers.choose("https://team.example.com");
    expect(isServerPage("https://team.example.com/chat")).toBe(true);

    servers.remove("https://dougbot.app");
    expect(isServerPage("https://dougbot.app/org/1")).toBe(false);
    expect(isServerPage("https://team.example.com/chat")).toBe(true);

    const shellSrc = readDesktop("electron/main/shell.ts");
    const first = shellSrc.slice(shellSrc.indexOf("export function openFirstWindows"));
    expect(first).toContain("setImmediate(");
    expect(first).not.toMatch(/\bawait\b/);
  });

  test("server-folder-move.ts stops after first entry in holdsSomething() and short-circuits before inspecting legacy", () => {
    const dir = tempDir("dougbot-sfm-");
    const empty = join(dir, "empty");
    const populated = join(dir, "populated");
    const file = join(dir, "regular-file");
    mkdirSync(empty);
    mkdirSync(populated);
    writeFileSync(file, "x");
    for (let i = 0; i < 50; i += 1) writeFileSync(join(populated, `f${i}.txt`), "");

    expect(holdsSomething(join(dir, "missing"))).toBe(false);
    expect(holdsSomething(empty)).toBe(false);
    expect(holdsSomething(populated)).toBe(true);
    expect(holdsSomething(file)).toBe(true);

    // When own is already populated, settleServerFolder returns own without reading legacy.
    const legacy = join(dir, "legacy");
    mkdirSync(legacy);
    writeFileSync(join(legacy, "owner-key"), "legacy-key");
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      chmodSync(legacy, 0o000);
    }
    try {
      const notes: string[] = [];
      expect(settleServerFolder(populated, legacy, true, (line) => notes.push(line))).toBe(populated);
      expect(notes).toEqual([]);
    } finally {
      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        chmodSync(legacy, 0o700);
      }
    }
  });
});

describe("Electron main notch, notify, updater, and pointer-shortcuts guards", () => {
  afterEach(() => {
    configurePaths(null);
    provideApi(null);
    resetPages();
    resetNotify();
    notch.resetNotch();
    setReopenAfterFailedUpdate(() => {});
  });

  test("notch.ts enables backgroundThrottling, deduplicates setBounds/no-op blur, and cancels pending screen timer on disable", async () => {
    class FakeWindow extends EventEmitter {
      static made: FakeWindow[] = [];
      static focused: FakeWindow | null = null;
      static getFocusedWindow = () => FakeWindow.focused;
      destroyed = false;
      visible = false;
      focusable = false;
      excludedFromShownWindowsMenu = false;
      bounds = { x: 0, y: 0, width: 0, height: 0 };
      setBoundsCalls = 0;
      setFocusableCalls = 0;
      setIgnoreMouseCalls = 0;
      options: Record<string, unknown>;
      webContents = {
        id: 51,
        isDestroyed: () => this.destroyed,
        send() {},
        setWindowOpenHandler() {},
        on() {},
      };
      constructor(options: Record<string, unknown> = {}) {
        super();
        this.options = options;
        this.bounds = {
          x: Number(options.x ?? 0),
          y: Number(options.y ?? 0),
          width: Number(options.width ?? 0),
          height: Number(options.height ?? 0),
        };
        FakeWindow.made.push(this);
      }
      isDestroyed = () => this.destroyed;
      destroy = () => {
        this.destroyed = true;
        this.emit("closed");
      };
      isVisible = () => this.visible;
      isMinimized = () => false;
      isFocused = () => FakeWindow.focused === this;
      getBounds = () => ({ ...this.bounds });
      setBounds = (next: { x: number; y: number; width: number; height: number }) => {
        this.setBoundsCalls += 1;
        this.bounds = next;
      };
      showInactive = () => {
        this.visible = true;
      };
      hide = () => {
        this.visible = false;
      };
      focus = () => {
        FakeWindow.focused = this;
      };
      blur = () => {
        if (FakeWindow.focused === this) FakeWindow.focused = null;
      };
      setFocusable = (value: boolean) => {
        this.setFocusableCalls += 1;
        this.focusable = value;
      };
      setIgnoreMouseEvents = () => {
        this.setIgnoreMouseCalls += 1;
      };
      setAlwaysOnTop() {}
      setVisibleOnAllWorkspaces() {}
      setHiddenInMissionControl() {}
      setHasShadow() {}
      setWindowButtonVisibility() {}
      getNativeWindowHandle = () => Buffer.alloc(8);
      loadURL = async () => {};
    }

    configurePaths({ home: "/tmp", platform: "darwin", env: {}, resources: null });
    const screen = new EventEmitter();
    provideApi({ BrowserWindow: FakeWindow as never, screen: screen as never });
    let findCalls = 0;
    notch.provideNative({
      findNotch: () => {
        findCalls += 1;
        return { screen: { x: 0, y: 0, width: 1512, height: 982 }, top: 0, width: 200, height: 32 };
      },
    });

    await notch.setEnabled(true);
    const win = FakeWindow.made[0];
    expect(win).toBeDefined();
    if (!win) throw new Error("expected notch window");
    expect((win.options.webPreferences as Record<string, unknown>).backgroundThrottling).toBe(true);

    // Repeated identical place() calls issue only 1 native setBounds IPC.
    for (let i = 0; i < 5; i += 1) await notch.place(400, 40);
    expect(win.setBoundsCalls).toBe(1);

    // Repeated blur / no-op setInteractive(false, false, false) while unfocused causes zero IPC churn.
    const boundsBefore = win.setBoundsCalls;
    const focusBefore = win.setFocusableCalls;
    const mouseBefore = win.setIgnoreMouseCalls;
    for (let i = 0; i < 5; i += 1) {
      win.emit("blur");
      await notch.setInteractive(false, false, false);
    }
    expect(win.setBoundsCalls).toBe(boundsBefore);
    expect(win.setFocusableCalls).toBe(focusBefore);
    expect(win.setIgnoreMouseCalls).toBe(mouseBefore);

    // Pending 100 ms watchScreens timer is cancelled when disabled before it fires.
    const callsBeforeDisable = findCalls;
    screen.emit("display-added");
    await notch.setEnabled(false);
    await new Promise((done) => setTimeout(done, 150));
    expect(findCalls).toBe(callsBeforeDisable);
  });

  test("notify.ts bounds retained Notification instances to MAX_SHOWING and drops closed ones", async () => {
    const made: FakeNotification[] = [];
    class FakeNotification extends EventEmitter {
      static isSupported = () => true;
      constructor(public opts: { title: string; body: string }) {
        super();
        made.push(this);
      }
      show() {}
    }
    provideApi({ Notification: FakeNotification as never });
    resetNotify();

    for (let i = 0; i < 100; i += 1) {
      await systemNotify(`Title ${i}`, `Body ${i}`);
    }
    expect(showingCount()).toBe(MAX_SHOWING);

    made.at(-1)?.emit("close");
    expect(showingCount()).toBe(MAX_SHOWING - 1);
  });

  test("updater.ts removes error listener in quitForInstall on error, timeout, and sync throw", async () => {
    let reopens = 0;
    setReopenAfterFailedUpdate(() => {
      reopens += 1;
    });
    const events = new EventEmitter();
    const updater = {
      on: events.on.bind(events),
      removeListener: events.removeListener.bind(events),
      quitAndInstall() {},
    } as unknown as Parameters<typeof quitForInstall>[0];

    quitForInstall(updater, 60_000);
    expect(events.listenerCount("error")).toBe(1);
    events.emit("error", new Error("boom"));
    expect(events.listenerCount("error")).toBe(0);
    expect(reopens).toBe(1);

    quitForInstall(updater, 5);
    await new Promise((done) => setTimeout(done, 25));
    expect(events.listenerCount("error")).toBe(0);
    expect(reopens).toBe(2);

    const throwingUpdater = {
      on: events.on.bind(events),
      removeListener: events.removeListener.bind(events),
      quitAndInstall() {
        throw new Error("sync failure");
      },
    } as unknown as Parameters<typeof quitForInstall>[0];
    quitForInstall(throwingUpdater, 60_000);
    expect(events.listenerCount("error")).toBe(0);
    expect(reopens).toBe(3);

    const updaterSrc = readDesktop("electron/main/updater.ts");
    expect(updaterSrc).toContain("clearTimeout(checkTimer)");
  });

  test("pointer-shortcuts.ts skips focused.off() when window is already destroyed on closed", () => {
    let destroyed = false;
    const page = Object.assign(new EventEmitter(), {
      id: 91,
      isDestroyed: () => destroyed,
      send() {},
      setIgnoreMenuShortcuts() {},
    });
    const focused = Object.assign(new EventEmitter(), {
      webContents: page,
      isDestroyed: () => destroyed,
    });
    const origOff = focused.off.bind(focused);
    focused.off = ((event: string, listener: (...args: unknown[]) => void) => {
      if (destroyed) throw new Error("Object has been destroyed");
      return origOff(event, listener);
    }) as typeof focused.off;
    registerPage("prefs", page);
    provideApi({
      BrowserWindow: { getFocusedWindow: () => focused } as never,
      globalShortcut: { register: () => true, unregister: () => {} } as never,
    });
    const shortcuts = new PointerShortcuts(() => {});
    expect(shortcuts.preview("F8")).toBe(true);
    destroyed = true;
    expect(() => focused.emit("closed")).not.toThrow();
    expect(shortcuts.editing).toBe(false);
    shortcuts.uninstall();
  });
});

describe("desktop renderer i18n, permissions, Preferences, WidgetSurface, and Pair optimizations", () => {
  afterEach(() => {
    setClientProductName(null);
  });

  test("desktop-strings-lazy maybeBrand short-circuits under default brand and rebrands when custom product name is set", async () => {
    const rawLocales: LocaleStrings[] = [
      desktopEn,
      desktopPtBR,
      ...["de", "es", "fr", "id", "it", "ja", "ko", "nl", "pl", "ru", "tr", "zh-Hans"].map(
        (code) => require(`../src/i18n/locales/${code}.json`) as LocaleStrings,
      ),
    ];
    for (const tree of rawLocales) {
      expect(brandTree(tree)).toBe(tree);
      expect(maybeBrand(tree)).toBe(tree);
    }

    setClientProductName("AcmeBot");
    const branded = maybeBrand(desktopEn);
    expect(branded).not.toBe(desktopEn);
    const loaded = (await loadDesktopStrings("en")) as { cover: { otherBuild: string } };
    expect(loaded.cover.otherBuild).toContain("AcmeBot");

    setClientProductName(null);
    const restored = (await loadDesktopStrings("en")) as { cover: { otherBuild: string } };
    expect(restored.cover.otherBuild).toContain("DougBot");
  });

  test("permissions.tsx caches appInfo per host and avoids re-renders when grants are unchanged on focus", async () => {
    const hostA = createFakeHost("prefs", "selfhost");
    const hostB = createFakeHost("prefs", "selfhost");
    let infoCallsA = 0;
    let infoCallsB = 0;
    const origA = hostA.appInfo;
    const origB = hostB.appInfo;
    hostA.appInfo = async () => {
      infoCallsA += 1;
      return origA();
    };
    hostB.appInfo = async () => {
      infoCallsB += 1;
      return origB();
    };

    await Promise.all([cachedAppInfo(hostA), macGrants(hostA), macGrants(hostA)]);
    expect(infoCallsA).toBe(1);
    await cachedAppInfo(hostB);
    expect(infoCallsB).toBe(1);

    let renders = 0;
    function Probe() {
      const mac = useMacGrants();
      renders += 1;
      return createElement("span", { "data-ready": mac.grants ? "yes" : "no" }, mac.grants?.screen ?? "");
    }

    const view = await mountDetached(hostA, createElement(Probe));
    try {
      await until(() => view.container.querySelector('[data-ready="yes"]'));
      const stableRenders = renders;
      for (let i = 0; i < 5; i += 1) {
        await act(async () => {
          window.dispatchEvent(new Event("focus"));
          await new Promise((done) => setTimeout(done, 10));
        });
      }
      expect(renders).toBe(stableRenders);
      expect(infoCallsA).toBe(1);
    } finally {
      await view.unmount();
    }
  });

  test("General.tsx listens to onNotchScreen instead of polling notchInfo on window focus", async () => {
    const host = createFakeHost("prefs", "selfhost");
    let notchCalls = 0;
    let screenListener: (() => void) | null = null;
    host.notchInfo = async () => {
      notchCalls += 1;
      return { width: 192, height: 25, mode: "island", inBar: true };
    };
    host.onNotchScreen = (cb) => {
      screenListener = cb;
      return () => {
        screenListener = null;
      };
    };

    const view = await mountDetached(host, createElement(General));
    try {
      await until(() => notchCalls >= 1);
      expect(notchCalls).toBe(1);
      for (let i = 0; i < 5; i += 1) {
        await act(async () => {
          window.dispatchEvent(new Event("focus"));
        });
      }
      expect(notchCalls).toBe(1);
      await act(async () => {
        screenListener?.();
      });
      await until(() => notchCalls === 2);
      expect(notchCalls).toBe(2);
    } finally {
      await view.unmount();
    }
  });

  test("PointerShortcutRow and PointerShortcutsSetup do not re-fetch pointerShortcuts on locale switch", async () => {
    for (const makeView of [
      () => createElement(PointerShortcutRow),
      () => createElement(PointerShortcutsSetup, { onClose: () => {} }),
    ] as const) {
      const host = createFakeHost("prefs", "selfhost");
      let calls = 0;
      const orig = host.pointerShortcuts;
      host.pointerShortcuts = async () => {
        calls += 1;
        return orig();
      };
      const i18n = createDesktopI18n("en", host.platform);
      const view = await mountDetached(host, makeView(), i18n);
      try {
        await until(() => calls >= 1);
        expect(calls).toBe(1);
        await act(async () => {
          await i18n.changeLanguage("pt-BR");
          await i18n.changeLanguage("en");
        });
        expect(calls).toBe(1);
      } finally {
        await view.unmount();
      }
    }
  });

  test("WidgetSurface narrows theme/title effect and cancels pending resize rAF on unmount", async () => {
    let pushState: ((next: WidgetSurfaceState) => void) | null = null;
    const resizeCalls: Array<{ w: number; h: number }> = [];
    const baseState: WidgetSurfaceState = {
      widgetId: "w1",
      orgId: "o1",
      server: "http://127.0.0.1:8487",
      title: "Metrics",
      icon: "widgets",
      active: true,
      status: "ready",
      snapshot: null,
      state: {},
      stateRev: 0,
      queueCount: 0,
      syncing: false,
      offline: false,
      error: null,
      syncedAt: null,
      size: "m",
      theme: "dark",
      answer: null,
      questionCount: 0,
      questionLimit: 30,
    };
    const bridge: WidgetBridgeApi = {
      invoke: async (cmd, args = {}) => {
        if (cmd === "state") return baseState;
        if (cmd === "resize") resizeCalls.push({ w: Number(args.width), h: Number(args.height) });
        return {};
      },
      onState: (cb) => {
        pushState = cb;
        return () => {
          pushState = null;
        };
      },
    };
    (window as unknown as { __dougbotWidget?: WidgetBridgeApi }).__dougbotWidget = bridge;

    const scheduledRafs = new Map<number, FrameRequestCallback>();
    const cancelledRafs: number[] = [];
    let rafSeq = 1;
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
      const id = rafSeq++;
      scheduledRafs.set(id, cb);
      return id;
    };
    globalThis.cancelAnimationFrame = (id: number) => {
      cancelledRafs.push(id);
      scheduledRafs.delete(id);
    };

    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(WidgetSurface));
      });
      await until(() => container.querySelector(".resize-grip") !== null);
      expect(document.title).toBe("Metrics");

      // Push updates where theme & title do not change: document.title stays untouched.
      document.title = "Sentinel";
      for (let i = 1; i <= 4; i += 1) {
        await act(async () => {
          pushState?.({ ...baseState, syncing: i % 2 === 1, queueCount: i });
        });
      }
      expect(document.title).toBe("Sentinel");

      // Start a resize drag so an rAF is queued, then unmount before the frame runs.
      const grip = container.querySelector<HTMLButtonElement>(".resize-grip");
      expect(grip).toBeTruthy();
      const rafsBefore = new Set(scheduledRafs.keys());
      await act(async () => {
        grip?.dispatchEvent(new PointerEvent("pointerdown", { clientX: 100, clientY: 100, bubbles: true }));
        grip?.dispatchEvent(new PointerEvent("pointermove", { clientX: 140, clientY: 140, bubbles: true }));
      });
      const resizeRafIds = [...scheduledRafs.keys()].filter((id) => !rafsBefore.has(id));
      expect(resizeRafIds).toHaveLength(1);

      await act(async () => root.unmount());
      expect(cancelledRafs).toContain(resizeRafIds[0] as number);
      // Even if a stale callback were invoked, no resize IPC is sent.
      for (const cb of scheduledRafs.values()) cb(0);
      expect(resizeCalls).toEqual([]);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
      delete (window as unknown as { __dougbotWidget?: WidgetBridgeApi }).__dougbotWidget;
    }
  });

  test("Pair PermissionAskSheet shares cachedAppInfo and deduplicates concurrent focus permission checks", async () => {
    const host = createFakeHost("welcome", "selfhost");
    let appInfoCalls = 0;
    const origAppInfo = host.appInfo;
    host.appInfo = async () => {
      appInfoCalls += 1;
      return origAppInfo();
    };
    let diskChecks = 0;
    let releaseDisk: ((allowed: boolean) => void) | null = null;
    host.diskAccess = () => {
      diskChecks += 1;
      return new Promise<boolean>((resolve) => {
        releaseDisk = resolve;
      });
    };

    const runner = [...host.runners.values()][0];
    const askNeed: PermissionNeed = {
      permission: "disk",
      trigger: "ls ~/Desktop",
      agentId: "ag_ada",
      since: "2026-11-26T18:00:00.000Z",
    };

    const view = await mountDetached(host, createElement(PermissionAskSheet, { onClose: () => {} }));
    try {
      await until(() => appInfoCalls === 1);
      await cachedAppInfo(host);
      expect(appInfoCalls).toBe(1);

      await act(async () => runner?.setPermissions([askNeed]));
      await until(() => view.container.querySelector("h1")?.textContent?.includes("Full Disk Access"));

      // Burst of focus events while diskAccess() is still in flight triggers only 1 IPC check.
      for (let i = 0; i < 5; i += 1) {
        await act(async () => {
          window.dispatchEvent(new Event("focus"));
        });
      }
      expect(diskChecks).toBe(1);

      await act(async () => {
        releaseDisk?.(false);
      });
    } finally {
      await view.unmount();
    }
  });

  test("Folders renders granted agents via Set lookup and memoized FolderRow, and Accounts memoizes accountsOf", async () => {
    const host = createFakeHost("prefs", "selfhost");
    const view = await mountDetached(host, createElement(Folders));
    try {
      await until(() => view.container.querySelector(".dk-card .dk-crow"));
      expect(view.container.querySelectorAll(".dk-card .dk-crow").length).toBeGreaterThanOrEqual(1);
    } finally {
      await view.unmount();
    }

    const foldersSrc = readDesktop("src/windows/prefs/Folders.tsx");
    expect(foldersSrc).toContain("useMemo(() => new Set(folder.agents), [folder.agents])");
    expect(foldersSrc).toContain("const FolderRow = memo(");

    const accountsSrc = readDesktop("src/windows/prefs/Accounts.tsx");
    expect(accountsSrc).toContain("accountsByKind = useMemo");
    expect(accountsSrc).toContain("accountsByKind[kind].map");
  });
});
