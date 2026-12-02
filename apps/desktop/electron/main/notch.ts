/**
 * The notch: a borderless window over the MacBook's camera housing that shows what the agents are doing on this Mac. On
 * by default on a Mac (Preferences → General): the window only exists while it's on. The main process finds the notch
 * and places the window; the page draws the island and asks for its size.
 *
 * The window is a floating, non-activating panel (`type: "panel"`: it takes no focus from the app in front), above the
 * menu bar (level 25), on every Space and over full-screen apps, out of the Window menu and Mission Control. The few
 * AppKit calls Electron has no API for (the level, the collection behavior, the notch's size) come from `mac-native.ts`
 * (koffi, loaded when the notch is first asked for, never at start). A change of screens (a display plugged in or taken
 * away, a resolution or the notch's topology changing) is Electron's own `screen` events: no observer of our own, and
 * nothing polls.
 */
import { join } from "node:path";
import type { BrowserWindow } from "electron";
import { api } from "./api";
import { register } from "./ipc";
import { appRoot, inspectorBuild, isMac } from "./paths";
import { appPage, isAppPage } from "./protocol";
import { emitTo, registerPage, unregisterPage } from "./windows";

export const LABEL = "notch";
export const SIZE = { width: 400, height: 40 } as const;
/** The event the page listens to when the screens change. */
export const SCREEN_EVENT = "notch://screen";

/** The notch's size in points (it varies by model and with the menu bar's height). */
export interface NotchInfo {
  width: number;
  height: number;
}

let win: BrowserWindow | null = null;
let stopWatching: (() => void) | null = null;
/** The island is on (Preferences): its window is made whenever a screen with a notch is there, now or later. */
let wanted = false;

export const window = (): BrowserWindow | null => (win && !win.isDestroyed() ? win : null);

/** Whether the island's window exists now. */
export const exists = (): boolean => window() !== null;

type Native = Pick<typeof import("./mac-native"), "findNotch" | "configureNotchWindow">;
let native: Native | null = null;

/** For tests: stands in for the AppKit calls (`mac-native.ts`); null puts them back. */
export function provideNative(fake: Native | null): void {
  native = fake;
}

async function mac(): Promise<typeof import("./mac-native")> {
  return import("./mac-native");
}

const appKit = async (): Promise<Native> => native ?? (await mac());

/**
 * The screens changed: the page asks for the notch again, once per burst (a change sends several events), and an island
 * that is on but has no window yet (the lid was closed at start, no notched display) gets its window as soon as a
 * screen with a notch is there.
 */
function watchScreens(): void {
  if (stopWatching) return;
  const { screen } = api();
  let pending = false;
  const changed = () => {
    if (pending) return;
    pending = true;
    setTimeout(() => {
      pending = false;
      if (wanted && !window()) void makeWindow().catch(() => {});
      emitTo(LABEL, SCREEN_EVENT, null);
    }, 100).unref?.();
  };
  screen.on("display-metrics-changed", changed);
  screen.on("display-added", changed);
  screen.on("display-removed", changed);
  stopWatching = () => {
    screen.removeListener("display-metrics-changed", changed);
    screen.removeListener("display-added", changed);
    screen.removeListener("display-removed", changed);
  };
}

/**
 * Turns the island on or off. On: the screens are watched from now on, and the window is made once a screen has a notch
 * (now, or when one is plugged in or the lid opens). Off: the window goes and the screens are no longer watched. Only a
 * Mac with a notch ever has a window.
 */
export async function setEnabled(on: boolean): Promise<void> {
  wanted = on;
  if (!on) {
    window()?.destroy();
    stopWatching?.();
    stopWatching = null;
    return;
  }
  if (!isMac()) return;
  watchScreens();
  await makeWindow();
}

/** Makes the island's window when there is none and a screen has a notch. */
async function makeWindow(): Promise<void> {
  if (window() || !isMac()) return;
  const kit = await appKit();
  if (!wanted || window() || !kit.findNotch()) return;
  const { BrowserWindow } = api();
  const made = new BrowserWindow({
    ...SIZE,
    title: "DougBot",
    show: false,
    useContentSize: true,
    type: "panel",
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: true,
    acceptFirstMouse: true,
    hiddenInMissionControl: true,
    webPreferences: {
      preload: join(appRoot(), "out", "preload", "app.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      devTools: inspectorBuild(),
      backgroundThrottling: false,
    },
  });
  win = made;
  const contents = made.webContents;
  // Before the page loads: its preload asks who it is at once.
  registerPage(LABEL, contents);
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event, url) => {
    if (!isAppPage(url)) event.preventDefault();
  });
  made.on("closed", () => {
    unregisterPage(LABEL, contents);
    if (win === made) win = null;
  });
  // Above the menu bar, on every Space and over full-screen apps: the system's own level where Electron's is lower.
  made.setAlwaysOnTop(true, "screen-saver");
  kit.configureNotchWindow(made.getNativeWindowHandle());
  void made.loadURL(appPage("index.html")).catch(() => {});
}

/** The notch of the screen that has one, if any (an external display alone has none). */
export async function info(): Promise<NotchInfo | null> {
  if (!isMac()) return null;
  const found = (await mac()).findNotch();
  return found ? { width: found.width, height: found.height } : null;
}

/** Places the window, `width` × `height` points, centered on the notch and hanging from the top of its screen; a zero size (or no notch) hides it. Returns the notch it was placed on. */
export async function place(width: number, height: number): Promise<NotchInfo | null> {
  const found = window();
  if (!found) throw "notch window not found";
  if (!isMac()) return null;
  const native = await mac();
  const notch = native.findNotch();
  if (notch && width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height)) {
    native.placeNotchWindow(found.getNativeWindowHandle(), notch, width, height);
  } else {
    found.hide();
  }
  return notch ? { width: notch.width, height: notch.height } : null;
}

/** A light tap of the trackpad, as the island opens or a button acts; nothing where there's no Force Touch trackpad. */
export async function haptic(): Promise<void> {
  if (!isMac()) return;
  (await mac()).haptic();
}

/** Registers the notch's commands. */
export function registerCommands(): void {
  register("notch_set", (args) => setEnabled(args.on === true));
  register("notch_info", () => info());
  register("notch_place", (args) => place(Number(args.width), Number(args.height)));
  register("notch_haptic", () => haptic());
}

/** For tests. */
export function resetNotch(): void {
  stopWatching?.();
  stopWatching = null;
  win = null;
  wanted = false;
  native = null;
}
