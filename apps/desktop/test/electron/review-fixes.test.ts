/**
 * Regression tests for the review of the Electron migration: an update that quits with its windows holding their close,
 * a cover shown again while it fades, the Mac's version in the details line, the notch on a Mac whose lid was closed at
 * start, and the main window's navigation state.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provideApi } from "../../electron/main/api";
import { appInfo } from "../../electron/main/commands";
import * as cover from "../../electron/main/cover";
import * as graphics from "../../electron/main/graphics";
import { hooks, registerHooks, resetHooks } from "../../electron/main/hooks";
import { beforeQuit, updateStopper } from "../../electron/main/lifecycle";
import { setMainWindow } from "../../electron/main/main-ref";
import {
  coverForNavigation,
  loadStatus,
  pageAnswered,
  resetMainWindow,
  setMaking,
} from "../../electron/main/main-window";
import * as notch from "../../electron/main/notch";
import { configurePaths } from "../../electron/main/paths";
import {
  installUpdate,
  provideUpdater,
  setStopChildrenBeforeUpdate,
  stopChildrenBeforeUpdate,
} from "../../electron/main/updater";

const SRC = join(import.meta.dir, "../../electron/main");
const read = (file: string) => readFileSync(join(SRC, file), "utf8");
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dougbot-review-"));
});
afterEach(() => {
  resetHooks();
  configurePaths(null);
  provideApi(null);
  provideUpdater(null);
  setStopChildrenBeforeUpdate(async () => {});
  rmSync(root, { recursive: true, force: true });
});

// ───────────────────────────── 1. the update's quit ─────────────────────────────

describe("an update installs by quitting, with the windows let go first", () => {
  function fakeUpdater(order: string[]) {
    class CancellationToken {
      cancel() {}
    }
    const autoUpdater = {
      autoDownload: true,
      autoInstallOnAppQuit: true,
      setFeedURL() {},
      on() {},
      removeListener() {},
      checkForUpdates: async () => ({ isUpdateAvailable: true }),
      downloadUpdate: async () => {
        order.push("download");
      },
      quitAndInstall: () => {
        order.push("quitAndInstall");
      },
    };
    return { autoUpdater, CancellationToken } as never;
  }

  test("the windows are let go (prepareToLeave) and the children stop before quitAndInstall asks the app to quit", async () => {
    const order: string[] = [];
    registerHooks({ prepareToLeave: () => void order.push("prepareToLeave") });
    provideUpdater(fakeUpdater(order));
    setStopChildrenBeforeUpdate(
      updateStopper(async (handoff) => {
        order.push(`stopChildren(handoff=${handoff})`);
      }),
    );
    expect(await installUpdate()).toBe(true);
    expect(order).toEqual(["download", "prepareToLeave", "stopChildren(handoff=false)", "quitAndInstall"]);
  });

  test("the update's stop is the entry's one: lifecycle registers the stopper that lets the windows go", () => {
    expect(read("lifecycle.ts")).toContain("setStopChildrenBeforeUpdate(updateStopper(stopChildren));");
    expect(typeof stopChildrenBeforeUpdate).toBe("function");
  });

  test("a quit that finds the children already stopped (the update's) lets the windows go and is not held back", () => {
    const calls: string[] = [];
    registerHooks({ prepareToLeave: () => void calls.push("prepareToLeave") });
    let prevented = 0;
    let quits = 0;
    const event = {
      preventDefault: () => {
        prevented += 1;
      },
    };
    const app = { exit() {}, relaunch() {} };
    beforeQuit(
      event,
      app,
      () => true,
      async () => {
        quits += 1;
      },
    );
    expect(calls).toEqual(["prepareToLeave"]);
    expect(prevented).toBe(0);
    expect(quits).toBe(0);
  });

  test("a quit with the children still running is held while they stop (beginQuit lets the windows go itself)", () => {
    const calls: string[] = [];
    registerHooks({ prepareToLeave: () => void calls.push("prepareToLeave") });
    let prevented = 0;
    let quits = 0;
    beforeQuit(
      {
        preventDefault: () => {
          prevented += 1;
        },
      },
      { exit() {}, relaunch() {} },
      () => false,
      async () => {
        quits += 1;
      },
    );
    expect(prevented).toBe(1);
    expect(quits).toBe(1);
    expect(calls).toEqual([]);
  });

  test("what the windows' close guards read is what prepareToLeave sets, on both window layers", () => {
    const shell = read("shell.ts");
    const body = shell.slice(shell.indexOf("prepareToLeave: () => {"));
    expect(body.slice(0, body.indexOf("details:"))).toContain("main.setLeaving()");
    expect(body.slice(0, body.indexOf("details:"))).toContain("ui.setLeaving()");
    expect(read("main-window.ts")).toMatch(/win\.on\("close", \(event\) => \{\s+if \(leaving\) return;/);
    expect(read("ui-windows.ts")).toMatch(/win\.on\("close", \(event\) => \{\s+if \(leaving\) return;/);
    // The entry's own quit hook is the one that lets them go.
    expect(read("index.ts")).toContain('app.on("before-quit", (event) => beforeQuit(event, app));');
  });
});

// ───────────────────────────── 2. the cover shown again while it fades ─────────────────────────────

describe("the cover shown again while it fades out wakes up", () => {
  function fakeView() {
    const calls: string[] = [];
    let destroyed = false;
    let closed = 0;
    const contents = {
      id: 77,
      calls,
      isDestroyed: () => destroyed,
      isLoading: () => false,
      once() {},
      on() {},
      send() {},
      setWindowOpenHandler() {},
      loadURL: async () => {},
      focus() {},
      executeJavaScript: async (js: string) => {
        calls.push(js);
      },
      close: () => {
        destroyed = true;
        closed += 1;
      },
    };
    const view = {
      webContents: contents,
      setBackgroundColor() {},
      setBounds() {},
      setVisible() {},
    };
    return { view, contents, closed: () => closed };
  }

  test("show() mid-fade runs __coverShown again, and the pending close is cancelled: the cover is never left faded and inert", async () => {
    configurePaths({ home: root, platform: "linux", env: {}, resources: null });
    const made = fakeView();
    class FakeView {
      webContents = made.contents;
      setBackgroundColor() {}
      setBounds() {}
      setVisible() {}
    }
    provideApi({
      WebContentsView: FakeView as never,
      nativeTheme: { shouldUseDarkColors: true } as never,
    });
    setMainWindow({
      isDestroyed: () => false,
      isFocused: () => false,
      getContentSize: () => [800, 600],
      contentView: { addChildView() {}, removeChildView() {} },
      on() {},
      removeListener() {},
      webContents: { focus() {} },
    } as never);
    try {
      cover.resetCover();
      cover.show(0);
      expect(made.contents.calls.filter((c) => c.startsWith("window.__coverShown"))).toHaveLength(1);

      // The site painted: the cover is told to fade (its timers stop, `data-fading` is set).
      cover.hide();
      await sleep(40);
      expect(made.contents.calls).toContain("window.__coverFade?.()");
      expect(cover.covering()).toBe(true);

      // A reload starts during the fade: the cover must show again, not stay faded.
      cover.show(0);
      expect(made.contents.calls.filter((c) => c.startsWith("window.__coverShown"))).toHaveLength(2);

      // Past the fade's own length: the close it had planned was cancelled.
      await sleep(cover.FADE_MS + 120);
      expect(made.closed()).toBe(0);
      expect(cover.covering()).toBe(true);

      // A second show with no fade between them is the same showing: nothing is told twice.
      cover.show(0);
      expect(made.contents.calls.filter((c) => c.startsWith("window.__coverShown"))).toHaveLength(2);

      // And a fade nobody interrupts still closes it.
      cover.hide();
      await sleep(40 + cover.FADE_MS + 120);
      expect(made.closed()).toBe(1);
      expect(cover.covering()).toBe(false);
    } finally {
      cover.resetCover();
      setMainWindow(null);
    }
  });

  test("the cover's page clears its fade and restarts its timers when shown again", () => {
    const page = read("../../src/cover/main.ts");
    const shown = page.slice(page.indexOf("function shown("), page.indexOf("function fade("));
    expect(shown).toContain('root?.removeAttribute("data-fading")');
    expect(shown).toContain("startTimers()");
  });
});

// ───────────────────────────── 3. the Mac's version in the details ─────────────────────────────

describe("the details line names the Mac's version", () => {
  test("a version read for app_info, or by warmDetails, is in details() and in the line app_info answers", () => {
    configurePaths({ home: root, platform: "darwin", env: {}, resources: null });
    graphics.resetGraphics();
    try {
      expect(graphics.details()).toMatch(/· macOS$/);
      const info = appInfo(() => "15.1");
      expect(info.system).toBe("15.1");
      expect(graphics.details()).toMatch(/· macOS 15\.1$/);
      // The line app_info answers comes from the hook the window layer registers: the same one.
      registerHooks({ details: graphics.details });
      expect(appInfo(() => "15.1").details).toBe(graphics.details());
      expect(appInfo(() => "15.1").details).toContain("macOS 15.1");
      // A later empty read never wipes what is known.
      graphics.rememberMacVersion(null);
      expect(graphics.details()).toContain("macOS 15.1");
    } finally {
      graphics.resetGraphics();
    }
  });

  test("warmDetails resolves (off a Mac it reads nothing), and the entry asks for it after the first window, never before", async () => {
    configurePaths({ home: root, platform: "linux", env: {}, resources: null });
    graphics.resetGraphics();
    await graphics.warmDetails();
    expect(graphics.details()).toMatch(/^DougBot \S+ · Linux/);
    const entry = read("index.ts");
    const late = entry.slice(entry.indexOf("export async function bootLate"), entry.indexOf("function wireApp"));
    expect(late).toContain("void warmDetails();");
    expect(
      entry.slice(entry.indexOf("export function bootEarly"), entry.indexOf("export async function bootLate")),
    ).not.toContain("warmDetails");
    graphics.resetGraphics();
  });
});

// ───────────────────────────── 4. the notch with the lid closed at start ─────────────────────────────

describe("the notch's island follows the screens even from a start with no notch", () => {
  class FakeWindow extends EventEmitter {
    static made: FakeWindow[] = [];
    destroyed = false;
    webContents = {
      id: 31,
      isDestroyed: () => this.destroyed,
      send() {},
      setWindowOpenHandler() {},
      on() {},
    };
    constructor() {
      super();
      FakeWindow.made.push(this);
    }
    isDestroyed = () => this.destroyed;
    destroy = () => {
      this.destroyed = true;
      this.emit("closed");
    };
    setAlwaysOnTop() {}
    getNativeWindowHandle = () => Buffer.alloc(8);
    loadURL = async () => {};
  }

  test("enabled with no notched display: no window, the screens watched; a notched display attaches: the window is made; off: gone, unwatched", async () => {
    configurePaths({ home: root, platform: "darwin", env: {}, resources: null });
    FakeWindow.made = [];
    const screen = new EventEmitter();
    provideApi({ BrowserWindow: FakeWindow as never, screen: screen as never });
    let hasNotch = false;
    let configured = 0;
    notch.provideNative({
      findNotch: () => (hasNotch ? ({ width: 200, height: 32 } as never) : null),
      configureNotchWindow: () => {
        configured += 1;
      },
    });
    notch.resetNotch();
    notch.provideNative({
      findNotch: () => (hasNotch ? ({ width: 200, height: 32 } as never) : null),
      configureNotchWindow: () => {
        configured += 1;
      },
    });
    try {
      await notch.setEnabled(true);
      // Clamshell: nothing to draw on yet, but the screens are watched already.
      expect(notch.exists()).toBe(false);
      expect(FakeWindow.made).toHaveLength(0);
      for (const event of ["display-metrics-changed", "display-added", "display-removed"]) {
        expect(screen.listenerCount(event)).toBe(1);
      }
      // Turned on again: not watched twice.
      await notch.setEnabled(true);
      expect(screen.listenerCount("display-added")).toBe(1);

      // The lid opens: the built-in display is added, with its notch.
      hasNotch = true;
      screen.emit("display-added");
      await sleep(250);
      expect(notch.exists()).toBe(true);
      expect(FakeWindow.made).toHaveLength(1);
      expect(configured).toBe(1);
      // A burst of events makes the one window.
      screen.emit("display-metrics-changed");
      screen.emit("display-added");
      await sleep(250);
      expect(FakeWindow.made).toHaveLength(1);

      // Off: the window goes and nothing listens.
      await notch.setEnabled(false);
      expect(notch.exists()).toBe(false);
      for (const event of ["display-metrics-changed", "display-added", "display-removed"]) {
        expect(screen.listenerCount(event)).toBe(0);
      }
      // A screen change while off makes nothing.
      screen.emit("display-added");
      await sleep(150);
      expect(FakeWindow.made).toHaveLength(1);
    } finally {
      notch.resetNotch();
    }
  });

  test("the dead observer is gone from mac-native", () => {
    const native = read("mac-native.ts");
    expect(native).not.toContain("watchScreens");
    expect(native).not.toContain("forgetWatch");
    expect(native).not.toContain("_NSConcreteGlobalBlock");
  });
});

// ───────────────────────────── 6. the main window's navigation state ─────────────────────────────

describe("the main window's navigation state", () => {
  const nav = (
    url = "https://app.example.com/",
    over: Partial<{ isMainFrame: boolean; isSameDocument: boolean }> = {},
  ) => ({
    isMainFrame: true,
    isSameDocument: false,
    url,
    ...over,
  });

  afterEach(() => resetMainWindow());

  test("a new page's navigation forgets the last page's status; frames and same-document moves leave it", () => {
    pageAnswered(503);
    expect(loadStatus()).toBe(503);
    expect(coverForNavigation(nav("https://app.example.com/a", { isMainFrame: false }), () => "stay")).toBe(false);
    expect(coverForNavigation(nav("https://app.example.com/a", { isSameDocument: true }), () => "stay")).toBe(false);
    expect(loadStatus()).toBe(503);
    expect(coverForNavigation(nav(), () => "stay")).toBe(true);
    expect(loadStatus()).toBeNull();
  });

  test("the first navigation of a window just made is not a page loading again, and the next one is", () => {
    // `loadURL` was asked and its navigation has not started: the start event comes after the window's own setup ends.
    setMaking(true);
    expect(coverForNavigation(nav(), () => "stay")).toBe(false);
    expect(coverForNavigation(nav("https://app.example.com/next"), () => "stay")).toBe(true);
  });

  test("only a page that will load is covered: one sent to the browser or dropped is not, and neither is a bad address", () => {
    expect(coverForNavigation(nav(), () => "front")).toBe(true);
    expect(coverForNavigation(nav(), () => "outside")).toBe(false);
    expect(coverForNavigation(nav(), () => "drop")).toBe(false);
    expect(coverForNavigation(nav("not an address"), () => "stay")).toBe(false);
  });

  test("the window's own setup no longer clears the guard before its navigation starts", () => {
    const source = read("main-window.ts");
    const made = source.slice(source.indexOf("making = true;"), source.indexOf("function wirePage"));
    expect(made).toContain(".finally(");
    expect(made).not.toMatch(/cover\.attach\(\);\s*making = false;/);
  });
});

test("hooks stay what the window layer registers", () => {
  expect(typeof hooks.prepareToLeave).toBe("function");
});
