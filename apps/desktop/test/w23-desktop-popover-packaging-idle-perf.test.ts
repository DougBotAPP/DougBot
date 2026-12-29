import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LOCALES } from "@dougbot/i18n/locale";
import { linkRunnerAlias, shouldIncludeExternalFile } from "../../../scripts/native-package";
import { provideApi } from "../electron/main/api";
import {
  hasWaitingThisMac,
  resetMainWindow,
  setListening,
  setNotListening,
  setPopoverReadyHook,
  syncWindowThrottling,
  thisMac,
} from "../electron/main/main-window";
import { defaultLabelsFor, labels, onLabels, resetMenus, seedDefaultLabels, setLabels } from "../electron/main/menus";
import { resetNotch, setConfigChangedHook } from "../electron/main/notch";
import { configurePaths } from "../electron/main/paths";
import {
  HOLD_POLL_ACTIVE_MS,
  HOLD_POLL_DEEP_IDLE_MS,
  HOLD_POLL_IDLE_MS,
  HOLD_POLL_WARM_MS,
  hide as hidePointer,
  holdPollIntervalMs,
  open as openPointer,
  POINTER_IDLE_DESTROY_MS,
  window as pointerWindow,
  resetPointer,
  setPointerIdleDestroyMs,
} from "../electron/main/pointer";
import { captureRegionPng, captureThumbnailSize, MAX_CAPTURE_THUMB_DIM } from "../electron/main/screen-hit";
import { COPY_CONCURRENCY, copyDirAsync, Folder, installVersionAsync } from "../electron/main/server-folder";
import { openFirstWindows, resetShellPrefs } from "../electron/main/shell";
import { resetTray } from "../electron/main/tray";
import {
  ensurePopover,
  hide as hideUiWindow,
  isPopoverReady,
  markPopoverReady,
  POPOVER_IDLE_DESTROY_MS,
  present,
  prewarmPopover,
  resetUiWindows,
  setPopoverBusyCheck,
  setPopoverClosedHook,
  setPopoverIdleDestroyMs,
  windowOf,
} from "../electron/main/ui-windows";
import { emitTo, resetPages } from "../electron/main/windows";

const DESKTOP_ROOT = resolve(import.meta.dir, "..");
const readDesktop = (rel: string) => readFileSync(join(DESKTOP_ROOT, rel), "utf8");

class MockWindow extends EventEmitter {
  static created: MockWindow[] = [];
  visible = false;
  destroyed = false;
  throttlingHistory: boolean[] = [];
  sent: Array<{ channel: string; args: unknown[] }> = [];
  excludedFromShownWindowsMenu = false;
  bounds = { x: 0, y: 0, width: 380, height: 520 };
  options: Record<string, unknown>;
  webContents = Object.assign(new EventEmitter(), {
    id: Math.floor(Math.random() * 100_000) + 1,
    setWindowOpenHandler: () => {},
    isDestroyed: () => this.destroyed,
    isLoading: () => false,
    setBackgroundThrottling: (allowed: boolean) => {
      this.throttlingHistory.push(allowed);
    },
    send: (channel: string, ...args: unknown[]) => {
      this.sent.push({ channel, args });
    },
  });

  constructor(options: Record<string, unknown> = {}) {
    super();
    this.options = options;
    MockWindow.created.push(this);
  }

  isDestroyed = () => this.destroyed;
  isVisible = () => this.visible;
  isMinimized = () => false;
  show = () => {
    this.visible = true;
    this.emit("show");
  };
  showInactive = () => {
    this.visible = true;
    this.emit("show");
  };
  hide = () => {
    this.visible = false;
    this.emit("hide");
  };
  focus = () => {};
  restore = () => {};
  destroy = () => {
    if (this.destroyed) return;
    this.destroyed = true;
    this.visible = false;
    this.emit("closed");
  };
  setAlwaysOnTop = () => {};
  setVisibleOnAllWorkspaces = () => {};
  setHiddenInMissionControl = () => {};
  setHasShadow = () => {};
  setWindowButtonVisibility = () => {};
  setIgnoreMouseEvents = () => {};
  setFocusable = () => {};
  setTitle = () => {};
  setIcon = () => {};
  setPosition = (x: number, y: number) => {
    this.bounds = { ...this.bounds, x, y };
  };
  getSize = () => [this.bounds.width, this.bounds.height] as [number, number];
  getBounds = () => ({ ...this.bounds });
  setBounds = (next: { x: number; y: number; width: number; height: number }) => {
    this.bounds = { ...next };
  };
  setContentSize = (width: number, height: number) => {
    this.bounds = { ...this.bounds, width, height };
  };
  loadURL = () => Promise.resolve();
}

const tempDirs: string[] = [];

afterEach(() => {
  MockWindow.created = [];
  resetUiWindows();
  resetMainWindow();
  resetMenus();
  resetTray();
  resetNotch();
  resetPointer();
  resetShellPrefs();
  resetPages();
  provideApi(null);
  configurePaths(null);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("lazy popover lifecycle, immediate menu readiness, and direct this_mac dispatch", () => {
  test("prewarmPopover is lazy by default and idle-destroys hidden popover after timeout unless busy", async () => {
    const app = Object.assign(new EventEmitter(), { getLocale: () => "en-US" });
    provideApi({
      app: app as never,
      BrowserWindow: Object.assign(MockWindow, { getAllWindows: () => [] }) as never,
      nativeTheme: { shouldUseDarkColors: false } as never,
      nativeImage: {
        createFromPath: () => ({ isEmpty: () => true }),
        createFromBuffer: () => ({ isEmpty: () => true }),
      } as never,
      screen: {
        getCursorScreenPoint: () => ({ x: 500, y: 20 }),
        getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } }),
        getDisplayMatching: () => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } }),
      } as never,
    });

    // Default prewarm does not eagerly spawn a permanent hidden BrowserWindow at boot.
    prewarmPopover(5);
    await Bun.sleep(25);
    expect(windowOf("popover")).toBeNull();
    expect(MockWindow.created).toHaveLength(0);

    // Creating popover on demand throttles it while hidden, queues menu://action until ready, and flushes on ready.
    let closedHookCalls = 0;
    let busy = true;
    setPopoverIdleDestroyMs(25);
    setPopoverClosedHook(() => {
      closedHookCalls += 1;
    });
    setPopoverBusyCheck(() => busy);

    const pop = ensurePopover() as unknown as MockWindow;
    expect(pop.throttlingHistory.at(-1)).toBe(true);
    expect(isPopoverReady()).toBe(false);

    emitTo("popover", "menu://action", "updates");
    expect(pop.sent).toHaveLength(0);

    markPopoverReady();
    expect(isPopoverReady()).toBe(true);
    expect(pop.sent).toHaveLength(1);
    expect(pop.sent[0]?.args[0]).toEqual({ event: "menu://action", payload: "updates" });

    // Busy check prevents destroying popover while a this_mac request is in flight.
    await Bun.sleep(45);
    expect(pop.destroyed).toBe(false);

    // Showing cancels idle reclaim and unthrottles; hiding re-throttles and reclaims once idle & not busy.
    present("popover");
    expect(pop.visible).toBe(true);
    expect(pop.throttlingHistory.at(-1)).toBe(false);

    busy = false;
    hideUiWindow("popover");
    expect(pop.visible).toBe(false);
    expect(pop.throttlingHistory.at(-1)).toBe(true);

    await Bun.sleep(60);
    expect(pop.destroyed).toBe(true);
    expect(windowOf("popover")).toBeNull();
    expect(closedHookCalls).toBe(1);
    expect(POPOVER_IDLE_DESTROY_MS).toBeGreaterThanOrEqual(60_000);
  });

  test("menus.seedDefaultLabels populates en/pt-BR labels immediately and deduplicates identical setLabels calls", () => {
    const en = defaultLabelsFor("en-US", "darwin");
    const pt = defaultLabelsFor("pt-BR", "linux");
    expect(en.about).toBe("About DougBot");
    expect(en.thisMac).toBe("This Mac");
    expect(pt.about).toBe("Sobre o DougBot");
    expect(pt.thisMac).toBe("Este computador");
    for (const map of [en, pt]) {
      for (const value of Object.values(map)) {
        expect(Array.from(value).length).toBeLessThanOrEqual(120);
      }
    }

    expect(seedDefaultLabels("pt-BR")).toBe(true);
    expect(seedDefaultLabels("en-US")).toBe(false);
    expect(labels().quit).toBe("Sair do DougBot");

    // Late listeners receive seeded labels immediately, and identical setLabels calls do not re-fire.
    let heard = 0;
    onLabels(() => {
      heard += 1;
    });
    expect(heard).toBe(1);
    setLabels(labels());
    expect(heard).toBe(1);
  });

  test("main-window handles direct requests/files/zero-runner status without waking popover and resets listening on close", async () => {
    let presented = 0;
    let revealedFiles = 0;
    let woke = 0;
    let readyHookCalls = 0;
    setPopoverReadyHook(() => {
      readyHookCalls += 1;
    });

    const baseActions = {
      badge: () => {},
      appIcon: () => ({}),
      orgs: () => {},
      signIn: async () => {},
      notify: () => {},
      island: () => {},
      servers: () => {},
      workspaces: async () => ({ servers: [] }),
      coverNote: () => {},
      addWorkspace: () => {},
      openWorkspace: async () => {},
      openServer: async () => {},
      newWindow: async () => {},
      revealDownload: async () => {},
      appUpdate: () => null,
      installAppUpdate: async () => false,
      requests: () => {
        presented += 1;
      },
      files: async () => {
        revealedFiles += 1;
      },
      status: (_origin: string, agentsHere: boolean, local: boolean) => ({
        orgs: [] as [],
        agentsHere,
        local,
      }),
    };

    const env = {
      servers: () => ["https://app.example", "http://127.0.0.1:4310"],
      isHere: (origin: string) => origin === "http://127.0.0.1:4310",
      answersWithin: async () => true,
      servedHere: async () => false,
      loopback: () => "http://127.0.0.1:4310",
      relay: () => false,
      wake: () => {
        woke += 1;
      },
      ask: async () => true,
      now: () => 1_000,
      actions: baseActions,
    };

    const mainCaller = { label: "main:1", url: "https://app.example/", mainFrame: true, id: 1 };
    const localCaller = { label: "main:2", url: "http://127.0.0.1:4310/", mainFrame: true, id: 2 };

    // Direct status/requests/files never wake the popover.
    await expect(thisMac(mainCaller, { kind: "status" }, env)).resolves.toEqual({
      orgs: [],
      agentsHere: true,
      local: false,
    });
    await expect(thisMac(mainCaller, { kind: "requests" }, env)).resolves.toEqual({});
    expect(presented).toBe(1);
    await expect(thisMac(mainCaller, { kind: "files" }, env)).rejects.toBe("not_here");
    await expect(thisMac(localCaller, { kind: "files" }, env)).resolves.toEqual({});
    expect(revealedFiles).toBe(1);
    expect(woke).toBe(0);

    // When a relayed request arrives while not listening, wake() lazily spawns the popover and setListening() flushes it.
    setNotListening();
    const relayed: Array<{ id: number; request: Record<string, unknown> }> = [];
    const relayEnv = {
      ...env,
      actions: { ...baseActions, status: undefined },
      relay: (id: number, request: Record<string, unknown>) => {
        relayed.push({ id, request });
        return true;
      },
    };
    const pending = thisMac(mainCaller, { kind: "status" }, relayEnv as never);
    pending.catch(() => {});
    await Bun.sleep(5);
    expect(woke).toBe(1);
    expect(hasWaitingThisMac()).toBe(true);
    setListening();
    expect(readyHookCalls).toBe(1);
    await Bun.sleep(5);
    expect(relayed).toHaveLength(1);
  });

  test("openFirstWindows seeds labels synchronously without creating a hidden popover on Linux", () => {
    const dir = mkdtempSync(join(tmpdir(), "dougbot-shell-"));
    tempDirs.push(dir);
    configurePaths({ home: dir, platform: "linux", env: { XDG_CONFIG_HOME: join(dir, "cfg") }, resources: dir });
    const trayIconDir = join(dir, "icons", "tray");
    mkdirSync(trayIconDir, { recursive: true });
    writeFileSync(join(trayIconDir, "color.png"), Buffer.from("png"));

    const app = Object.assign(new EventEmitter(), { getLocale: () => "en-US" });
    const menuCalls: unknown[] = [];
    class FakeTray extends EventEmitter {
      setToolTip() {}
      setContextMenu(m: unknown) {
        menuCalls.push(m);
      }
      isDestroyed = () => false;
    }
    provideApi({
      app: app as never,
      BrowserWindow: Object.assign(MockWindow, { getAllWindows: () => [] }) as never,
      Menu: {
        buildFromTemplate: (t: unknown) => t,
        setApplicationMenu: () => {},
      } as never,
      Tray: FakeTray as never,
      nativeImage: {
        createFromPath: () => ({ isEmpty: () => true }),
        createFromBuffer: () => ({ isEmpty: () => false, setTemplateImage: () => {} }),
      } as never,
      nativeTheme: { shouldUseDarkColors: false } as never,
      globalShortcut: { register: () => true, unregister: () => {} } as never,
    });

    openFirstWindows({ atLogin: true, resume: null });
    expect(labels().trayOpen).toBe("Open DougBot");
    expect(windowOf("popover")).toBeNull();
    expect(menuCalls.length).toBeGreaterThanOrEqual(1);
  });
});

describe("background throttling on home widgets, notch, and unfocused main windows", () => {
  test("home-widgets/windows.ts and notch.ts enable backgroundThrottling: true and syncWindowThrottling toggles main windows", () => {
    const widgetSrc = readDesktop("electron/main/home-widgets/windows.ts");
    expect(widgetSrc).toContain("backgroundThrottling: true");
    expect(widgetSrc).not.toContain("backgroundThrottling: false");

    const notchSrc = readDesktop("electron/main/notch.ts");
    expect(notchSrc).toContain("backgroundThrottling: true");
    expect(notchSrc).not.toContain("backgroundThrottling: false");

    const fakeMain = new MockWindow();
    syncWindowThrottling(fakeMain as never, true);
    syncWindowThrottling(fakeMain as never, false);
    expect(fakeMain.throttlingHistory).toEqual([true, false]);

    // Config hook stays resettable cleanly.
    let hookSeen = false;
    setConfigChangedHook(() => {
      hookSeen = true;
    });
    expect(hookSeen).toBe(false);
  });
});

describe("packaging diet: electronLanguages, scoped variable fonts, PGlite pruning, runner alias, and parallel copy", () => {
  test("electron-builder.yml restricts electronLanguages while covering every supported app locale", () => {
    const cfg = Bun.YAML.parse(readDesktop("electron-builder.yml")) as { electronLanguages?: string[] };
    const langs = cfg.electronLanguages ?? [];
    expect(langs.length).toBeGreaterThanOrEqual(LOCALES.length);
    expect(langs.length).toBeLessThanOrEqual(16);

    const normalized = langs.map((l) => l.toLowerCase());
    for (const { code } of LOCALES) {
      const want = code === "zh-Hans" ? "zh-cn" : code.toLowerCase();
      const matched = normalized.some((l) => l === want || l.startsWith(`${want}-`) || want.startsWith(`${l}-`));
      expect({ code, matched }).toEqual({ code, matched: true });
    }
  });

  test("styles.css bundles only latin, latin-ext, and cyrillic subsets without greek/vietnamese/math/symbols", () => {
    const css = readDesktop("src/styles.css");
    expect(css).not.toContain("@fontsource-variable/onest/index.css");
    expect(css).not.toContain("@fontsource-variable/martian-mono/index.css");
    expect(css).not.toContain("@fontsource-variable/inter/index.css");
    expect(css).not.toContain("@fontsource-variable/manrope/index.css");

    for (const required of [
      "onest-latin-wght-normal.woff2",
      "onest-latin-ext-wght-normal.woff2",
      "onest-cyrillic-wght-normal.woff2",
      "martian-mono-latin-wght-normal.woff2",
      "inter-latin-wght-normal.woff2",
      "manrope-latin-wght-normal.woff2",
    ]) {
      expect(css).toContain(required);
    }
    for (const excluded of ["greek", "vietnamese", "math-wght", "symbols-wght", "cyrillic-ext"]) {
      expect(css).not.toContain(excluded);
    }
  });

  test("native-package external filter prunes unused PGlite contrib/cjs/browser files while keeping every runtime binary", () => {
    // Must KEEP all runtime essentials (including initdb.wasm for fresh DB init and libpg-query/wasm/index.cjs).
    for (const [pkg, rel] of [
      ["@electric-sql/pglite", "package.json"],
      ["@electric-sql/pglite", "LICENSE"],
      ["@electric-sql/pglite", "dist/index.js"],
      ["@electric-sql/pglite", "dist/pglite.wasm"],
      ["@electric-sql/pglite", "dist/pglite.data"],
      ["@electric-sql/pglite", "dist/initdb.wasm"],
      ["@electric-sql/pglite", "dist/fs/nodefs.js"],
      ["@electric-sql/pglite-pgvector", "dist/vector.tar.gz"],
      ["@electric-sql/pglite-pgvector", "dist/index.js"],
      ["@electric-sql/pglite-tools", "dist/pg_dump.wasm"],
      ["@electric-sql/pglite-tools", "dist/pg_dump.js"],
      ["libpg-query", "wasm/index.cjs"],
      ["libpg-query", "wasm/libpg-query.wasm"],
      ["@resvg/resvg-wasm", "index_bg.wasm"],
    ] as const) {
      expect({ pkg, rel, keep: shouldIncludeExternalFile(pkg, rel) }).toEqual({ pkg, rel, keep: true });
    }

    // Must DROP dead contrib tarballs, duplicate ESM-package .cjs builds, browser OPFS/worker/live, declarations, maps.
    for (const [pkg, rel] of [
      ["@electric-sql/pglite", "dist/pgcrypto.tar.gz"],
      ["@electric-sql/pglite", "dist/pg_trgm.tar.gz"],
      ["@electric-sql/pglite", "dist/index.cjs"],
      ["@electric-sql/pglite", "dist/pglite.cjs"],
      ["@electric-sql/pglite", "dist/contrib/pgcrypto.js"],
      ["@electric-sql/pglite", "dist/worker/index.js"],
      ["@electric-sql/pglite", "dist/live/index.js"],
      ["@electric-sql/pglite", "dist/fs/opfs-ahp.js"],
      ["@electric-sql/pglite", "dist/index.d.ts"],
      ["@electric-sql/pglite", "dist/index.d.cts"],
      ["@electric-sql/pglite", "dist/pglite.js.map"],
      ["@electric-sql/pglite", "README.md"],
      ["@electric-sql/pglite-pgvector", "dist/index.cjs"],
      ["@electric-sql/pglite-tools", "dist/pg_dump.cjs"],
    ] as const) {
      expect({ pkg, rel, keep: shouldIncludeExternalFile(pkg, rel) }).toEqual({ pkg, rel, keep: false });
    }
  });

  test("linkRunnerAlias deduplicates dougbot-runner.mjs via relative symlink on POSIX", () => {
    const dir = mkdtempSync(join(tmpdir(), "dougbot-runner-alias-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "agentes-runner.mjs"), "console.log('runner');\n");

    const mode = linkRunnerAlias(dir, "linux");
    expect(mode).toBe("symlink");
    const alias = join(dir, "dougbot-runner.mjs");
    expect(lstatSync(alias).isSymbolicLink()).toBe(true);
    expect(readlinkSync(alias)).toBe("agentes-runner.mjs");
    expect(readFileSync(alias, "utf8")).toBe("console.log('runner');\n");
  });

  test("copyDirAsync and installVersionAsync copy nested trees and symlinks concurrently without dereferencing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dougbot-copy-async-"));
    tempDirs.push(dir);
    const bundle = join(dir, "bundle");
    mkdirSync(join(bundle, "server/nested"), { recursive: true });
    mkdirSync(join(bundle, "web/runner"), { recursive: true });
    writeFileSync(join(bundle, "server/native.js"), "export const ok = true;\n");
    for (let i = 0; i < 40; i += 1) {
      writeFileSync(join(bundle, `server/nested/chunk-${i}.js`), `// chunk ${i}`);
    }
    writeFileSync(join(bundle, "web/runner/agentes-runner.mjs"), "runner-body");
    if (process.platform !== "win32") {
      symlinkSync("agentes-runner.mjs", join(bundle, "web/runner/dougbot-runner.mjs"));
    }

    expect(COPY_CONCURRENCY).toBeGreaterThanOrEqual(8);
    const directCopy = join(dir, "direct");
    await copyDirAsync(bundle, directCopy);
    expect(readFileSync(join(directCopy, "server/nested/chunk-39.js"), "utf8")).toBe("// chunk 39");
    if (process.platform !== "win32") {
      expect(lstatSync(join(directCopy, "web/runner/dougbot-runner.mjs")).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(directCopy, "web/runner/dougbot-runner.mjs"))).toBe("agentes-runner.mjs");
    }

    const folder = new Folder(join(dir, ".dougbot"));
    const installed = await installVersionAsync(folder, bundle, "1.2.3");
    expect(installed).toEqual({ kind: "first" });
    expect(existsSync(folder.entry("1.2.3"))).toBe(true);
    expect(readFileSync(join(folder.copy("1.2.3"), "web/runner/dougbot-runner.mjs"), "utf8")).toBe("runner-body");
  });
});

describe("adaptive idle pointer polling, idle pointer reclaim, and bounded screen capture", () => {
  test("holdPollIntervalMs backs off aggressively during idle while staying 55ms when active", () => {
    expect(holdPollIntervalMs({ active: true, idleSeconds: 0 })).toBe(HOLD_POLL_ACTIVE_MS);
    expect(holdPollIntervalMs({ active: true, idleSeconds: 120 })).toBe(HOLD_POLL_ACTIVE_MS);
    expect(holdPollIntervalMs({ active: false, idleSeconds: 0 })).toBe(HOLD_POLL_WARM_MS);
    expect(holdPollIntervalMs({ active: false, idleSeconds: 4 })).toBe(HOLD_POLL_WARM_MS);
    expect(holdPollIntervalMs({ active: false, idleSeconds: 5 })).toBe(HOLD_POLL_IDLE_MS);
    expect(holdPollIntervalMs({ active: false, idleSeconds: 30 })).toBe(HOLD_POLL_DEEP_IDLE_MS);
    expect(HOLD_POLL_DEEP_IDLE_MS).toBeGreaterThanOrEqual(1000);
    expect(HOLD_POLL_WARM_MS).toBeGreaterThan(HOLD_POLL_ACTIVE_MS);
  });

  test("hidden pointer overlay window is throttled and destroyed after idle reclaim delay", async () => {
    provideApi({
      BrowserWindow: Object.assign(MockWindow, { getAllWindows: () => [] }) as never,
      screen: {
        getCursorScreenPoint: () => ({ x: 100, y: 100 }),
        getDisplayNearestPoint: () => ({
          id: 1,
          bounds: { x: 0, y: 0, width: 1440, height: 900 },
          workArea: { x: 0, y: 0, width: 1440, height: 900 },
          scaleFactor: 2,
          rotation: 0,
        }),
      } as never,
    });
    setPointerIdleDestroyMs(25);
    await openPointer("quick");
    const win = pointerWindow() as unknown as MockWindow | null;
    expect(win).not.toBeNull();
    expect(win?.visible).toBe(true);

    hidePointer();
    expect(win?.visible).toBe(false);
    expect(win?.throttlingHistory.at(-1)).toBe(true);

    await Bun.sleep(60);
    expect(win?.destroyed).toBe(true);
    expect(pointerWindow()).toBeNull();
    expect(POINTER_IDLE_DESTROY_MS).toBeGreaterThanOrEqual(30_000);
  });

  test("captureThumbnailSize caps 5K/6K displays and captureRegionPng skips desktopCapturer when display changed", async () => {
    expect(captureThumbnailSize({ width: 1440, height: 900 }, 2)).toEqual({ width: 2560, height: 1600 });
    expect(captureThumbnailSize({ width: 2560, height: 1440 }, 2)).toEqual({ width: 2560, height: 1440 });
    expect(captureThumbnailSize({ width: 1920, height: 1080 }, 1)).toEqual({ width: 1920, height: 1080 });
    expect(captureThumbnailSize({ width: 3008, height: 1692 }, 2).width).toBe(MAX_CAPTURE_THUMB_DIM);

    let captureCalls = 0;
    const staleDisplay = {
      id: 42,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      scaleFactor: 2,
      rotation: 0,
    } as never;

    provideApi({
      screen: {
        getAllDisplays: () => [
          { id: 99, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2, rotation: 0 },
        ],
      } as never,
      desktopCapturer: {
        getSources: async () => {
          captureCalls += 1;
          return [];
        },
      } as never,
    });

    const result = await captureRegionPng({ x: 10, y: 10, width: 100, height: 50 }, staleDisplay);
    expect(result).toBeNull();
    // Display mismatch detected BEFORE calling expensive multi-monitor desktopCapturer.getSources.
    expect(captureCalls).toBe(0);
  });
});
