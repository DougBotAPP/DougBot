/**
 * The tray's popover never stays in the screen's corner: another of the app's windows coming forward hides it as a blur
 * would (Windows may refuse it focus when it opens, and then it never blurs), and when its content changes height while
 * it shows, the edge by the tray icon stays put (a Windows taskbar's is the bottom one).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { provideApi } from "../../electron/main/api";
import { ensurePopover, resetUiWindows, resizedSpot, resizePage, windowOf } from "../../electron/main/ui-windows";

interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

class FakeWindow extends EventEmitter {
  visible = false;
  destroyed = false;
  bounds: Bounds = { x: 0, y: 0, width: 380, height: 520 };
  webContents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: () => {},
    isDestroyed: () => false,
    isLoading: () => false,
  });
  constructor(options: { width?: number; height?: number }) {
    super();
    this.bounds = { x: 0, y: 0, width: options.width ?? 380, height: options.height ?? 520 };
  }
  isDestroyed = () => this.destroyed;
  isVisible = () => this.visible;
  show = () => {
    this.visible = true;
  };
  hide = () => {
    this.visible = false;
  };
  setAlwaysOnTop = () => {};
  setTitle = () => {};
  setIcon = () => {};
  loadURL = () => Promise.resolve();
  getBounds = () => ({ ...this.bounds });
  setBounds = (next: Bounds) => {
    this.bounds = { ...next };
  };
  setContentSize = (width: number, height: number) => {
    this.bounds = { ...this.bounds, width, height };
  };
}

function fakeElectron(area: Bounds) {
  const app = new EventEmitter();
  provideApi({
    app: app as never,
    BrowserWindow: Object.assign(FakeWindow, { getAllWindows: () => [] }) as never,
    nativeTheme: { shouldUseDarkColors: false } as never,
    nativeImage: {
      createFromPath: () => ({ isEmpty: () => true }),
      createFromBuffer: () => ({ isEmpty: () => true }),
    } as never,
    screen: { getDisplayMatching: () => ({ workArea: area }) } as never,
  });
  return app;
}

afterEach(() => {
  resetUiWindows();
  provideApi(null);
});

describe("the tray's popover", () => {
  test("another of the app's windows coming forward hides it, as a blur would", () => {
    const app = fakeElectron({ x: 0, y: 0, width: 1920, height: 1040 });
    const popover = ensurePopover() as unknown as FakeWindow;
    popover.show();
    // Its own focus changes nothing.
    app.emit("browser-window-focus", {}, popover);
    expect(popover.visible).toBe(true);
    // The main window, clicked while the popover never got focus: it goes.
    app.emit("browser-window-focus", {}, new FakeWindow({}));
    expect(popover.visible).toBe(false);
    // Gone with its window: the listener too.
    popover.emit("closed");
    expect(app.listenerCount("browser-window-focus")).toBe(0);
  });

  test("shrinking above a bottom taskbar keeps its bottom edge by the tray icon", () => {
    fakeElectron({ x: 0, y: 0, width: 1920, height: 1040 });
    const popover = ensurePopover() as unknown as FakeWindow;
    popover.bounds = { x: 1500, y: 476, width: 404, height: 560 };
    popover.show();
    // A folder request answered: its card goes, and the popover is shorter.
    resizePage("popover", 404, 400);
    expect(windowOf("popover")?.getBounds()).toEqual({ x: 1500, y: 636, width: 404, height: 400 });
  });

  test("hidden, it only takes the size: where it goes is decided when it opens", () => {
    fakeElectron({ x: 0, y: 0, width: 1920, height: 1040 });
    const popover = ensurePopover() as unknown as FakeWindow;
    popover.bounds = { x: 1500, y: 476, width: 404, height: 560 };
    resizePage("popover", 404, 400);
    expect(popover.bounds).toEqual({ x: 1500, y: 476, width: 404, height: 400 });
  });

  test("the edge by the tray icon stays put, always inside the work area", () => {
    // A Mac's menu bar: the top stays.
    const mac = { x: 0, y: 25, width: 1440, height: 875 };
    expect(resizedSpot({ x: 1022, y: 25, width: 404, height: 400 }, { width: 404, height: 600 }, mac)).toEqual({
      x: 1022,
      y: 25,
      width: 404,
      height: 600,
    });
    // Windows' taskbar at the bottom: the bottom stays, growing upward.
    const win = { x: 0, y: 0, width: 1920, height: 1040 };
    expect(resizedSpot({ x: 1500, y: 636, width: 404, height: 400 }, { width: 404, height: 560 }, win)).toEqual({
      x: 1500,
      y: 476,
      width: 404,
      height: 560,
    });
    // Taller than the room: kept inside.
    expect(resizedSpot({ x: 1500, y: 636, width: 404, height: 400 }, { width: 404, height: 1200 }, win).y).toBe(0);
  });
});
