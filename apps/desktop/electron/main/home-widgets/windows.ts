/**
 * Electron side of the desktop widget surfaces: one frameless, resizable window per widget, never two for the same
 * widget; its local renderer page served from the app bundle; the narrow IPC bridge it uses; and the small adapter the
 * runtime manager calls. No browser chrome, no remote page: the surface is the app's own surface.
 */
import { join } from "node:path";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { CHANNELS } from "../../shared/commands";
import {
  WIDGET_CHANNELS,
  WIDGET_MAX_HEIGHT,
  WIDGET_MAX_WIDTH,
  WIDGET_MIN_HEIGHT,
  WIDGET_MIN_WIDTH,
  WIDGET_SIZES,
  type WidgetBounds,
  type WidgetSizePreset,
  type WidgetSurfaceState,
} from "../../shared/home-widgets";
import { api } from "../api";
import { hooks } from "../hooks";
import { errorText } from "../ipc";
import { allServerWindows } from "../main-ref";
import { appRoot, inspectorBuild } from "../paths";
import { appPage, isAppPage } from "../protocol";
import { logWidget } from "./log";
import * as manager from "./manager";
import type { StoredWidget } from "./store";

const windows = new Map<string, BrowserWindow>();
const contentsToKey = new Map<number, string>();
const closing = new Set<string>();
const boundsTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pinnedWindows = new Map<string, boolean>();
interface ActiveResize {
  win: BrowserWindow;
  timer: ReturnType<typeof setInterval>;
  startCursor: { x: number; y: number };
  startW: number;
  startH: number;
  position: { x: number; y: number };
  workArea: { x: number; y: number; width: number; height: number };
  lastW: number;
  lastH: number;
  startAt: number;
}
const activeResizes = new Map<string, ActiveResize>();
let shuttingDown = false;
let ipcInstalled = false;
let adapterInstalled = false;

const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, value));

/** Content size after a bottom-right resize, clamped to the widget limits and the display's work area (all in DIP). */
export function widgetResizeSize(
  start: { width: number; height: number },
  delta: { dx: number; dy: number },
  position: { x: number; y: number },
  workArea: { x: number; y: number; width: number; height: number },
): { width: number; height: number } {
  const maxWidth = Math.min(
    WIDGET_MAX_WIDTH,
    Math.max(WIDGET_MIN_WIDTH, Math.round(workArea.x + workArea.width - position.x)),
  );
  const maxHeight = Math.min(
    WIDGET_MAX_HEIGHT,
    Math.max(WIDGET_MIN_HEIGHT, Math.round(workArea.y + workArea.height - position.y)),
  );
  return {
    width: Math.round(clamp(start.width + delta.dx, WIDGET_MIN_WIDTH, maxWidth)),
    height: Math.round(clamp(start.height + delta.dy, WIDGET_MIN_HEIGHT, maxHeight)),
  };
}

function clearResize(key: string): void {
  const active = activeResizes.get(key);
  if (!active) return;
  clearInterval(active.timer);
  activeResizes.delete(key);
}

function startResize(key: string): void {
  const win = windows.get(key);
  if (!win || win.isDestroyed() || activeResizes.has(key)) return;
  const { screen } = api();
  const cursor = screen.getCursorScreenPoint();
  const size = win.getContentSize();
  const width = size[0] ?? WIDGET_SIZES.m.width;
  const height = size[1] ?? WIDGET_SIZES.m.height;
  const bounds = win.getBounds();
  const workArea = screen.getDisplayMatching(bounds).workArea;
  const position = { x: bounds.x, y: bounds.y };
  const active: ActiveResize = {
    win,
    timer: setInterval(() => {
      if (win.isDestroyed()) {
        clearResize(key);
        return;
      }
      if (Date.now() - active.startAt > 30_000) {
        endResize(key);
        return;
      }
      const point = screen.getCursorScreenPoint();
      const next = widgetResizeSize(
        { width, height },
        { dx: point.x - cursor.x, dy: point.y - cursor.y },
        position,
        workArea,
      );
      if (next.width === active.lastW && next.height === active.lastH) return;
      try {
        win.setContentSize(next.width, next.height, false);
        active.lastW = next.width;
        active.lastH = next.height;
      } catch {
        clearResize(key);
      }
    }, 16),
    startCursor: { x: cursor.x, y: cursor.y },
    startW: width,
    startH: height,
    position,
    workArea,
    lastW: width,
    lastH: height,
    startAt: Date.now(),
  };
  active.timer.unref?.();
  activeResizes.set(key, active);
}

function endResize(key: string): void {
  const active = activeResizes.get(key);
  if (!active) return;
  clearResize(key);
  if (active.win.isDestroyed()) return;
  if (pinnedWindows.get(key) === true) {
    try {
      active.win.setAlwaysOnTop(true, "floating");
    } catch {
      // Window went meanwhile.
    }
  }
  captureBounds(key, active.win);
}

/** Where a new surface opens: the saved frame, or the top-right corner of the work area, cascaded per open widget. */
export function widgetPlace(
  entry: Pick<StoredWidget, "bounds" | "size">,
  index: number,
  area: { x: number; y: number; width: number; height: number },
): WidgetBounds {
  const preset = WIDGET_SIZES[entry.size as WidgetSizePreset] ?? WIDGET_SIZES.m;
  const width = Math.round(clamp(entry.bounds?.width ?? preset.width, WIDGET_MIN_WIDTH, WIDGET_MAX_WIDTH));
  const height = Math.round(clamp(entry.bounds?.height ?? preset.height, WIDGET_MIN_HEIGHT, WIDGET_MAX_HEIGHT));
  if (typeof entry.bounds?.x === "number" && typeof entry.bounds?.y === "number") {
    return {
      x: Math.round(clamp(entry.bounds.x, area.x - width + 80, area.x + area.width - 80)),
      y: Math.round(clamp(entry.bounds.y, area.y, area.y + area.height - 80)),
      width,
      height,
    };
  }
  // Free slot in a grid inside the work area (3 columns on a 1440-wide desktop, two rows for four widgets).
  const margin = 12;
  const gap = 12;
  const cols = Math.max(1, Math.floor((area.width - margin * 2 + gap) / (width + gap)));
  const col = index % cols;
  const row = Math.floor(index / cols);
  const maxX = area.x + Math.max(0, area.width - width - margin);
  const maxY = area.y + Math.max(0, area.height - height - margin);
  return {
    x: Math.round(clamp(area.x + margin + col * (width + gap), area.x + margin, Math.max(area.x + margin, maxX))),
    y: Math.round(clamp(area.y + margin + row * (height + gap), area.y + margin, Math.max(area.y + margin, maxY))),
    width,
    height,
  };
}

function captureBounds(key: string, win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  try {
    const pos = win.getPosition();
    const size = win.getContentSize();
    manager.rememberBounds(key, {
      x: pos[0] ?? 0,
      y: pos[1] ?? 0,
      width: size[0] ?? WIDGET_SIZES.m.width,
      height: size[1] ?? WIDGET_SIZES.m.height,
    });
  } catch {
    // The window went between the event and the read.
  }
}

function scheduleBounds(key: string, win: BrowserWindow): void {
  if (activeResizes.has(key)) return;
  const pending = boundsTimers.get(key);
  if (pending) clearTimeout(pending);
  const timer = setTimeout(() => {
    boundsTimers.delete(key);
    captureBounds(key, win);
  }, 180);
  timer.unref?.();
  boundsTimers.set(key, timer);
}

function closeWindowFor(key: string): void {
  const win = windows.get(key);
  clearResize(key);
  const timer = boundsTimers.get(key);
  if (timer) clearTimeout(timer);
  boundsTimers.delete(key);
  pinnedWindows.delete(key);
  if (!win) return;
  closing.add(key);
  const id = win.webContents.id;
  windows.delete(key);
  contentsToKey.delete(id);
  if (!win.isDestroyed()) win.destroy();
}

function openWindow(key: string, entry: StoredWidget, state: WidgetSurfaceState, options: { focus: boolean }): void {
  const existing = windows.get(key);
  if (existing && !existing.isDestroyed()) {
    if (options.focus) {
      if (existing.isMinimized()) existing.restore();
      existing.show();
      existing.focus();
    }
    return;
  }
  shuttingDown = false;
  const { BrowserWindow, screen } = api();
  const openCount = windows.size;
  const area = screen.getPrimaryDisplay().workArea;
  const otherRects = [...windows.values()]
    .filter((other) => !other.isDestroyed())
    .map((other) => {
      try {
        const pos = other.getPosition();
        const size = other.getContentSize();
        return { x: pos[0] ?? 0, y: pos[1] ?? 0, width: size[0] ?? 0, height: size[1] ?? 0 };
      } catch {
        return null;
      }
    })
    .filter((rect): rect is { x: number; y: number; width: number; height: number } => rect !== null);
  let place = widgetPlace(entry, openCount, area);
  if (!entry.bounds) {
    outer: for (let slot = 0; slot < 12; slot += 1) {
      const candidate = widgetPlace(entry, slot, area);
      for (const rect of otherRects) {
        const overlaps =
          candidate.x !== undefined &&
          candidate.y !== undefined &&
          candidate.x < rect.x + rect.width + 10 &&
          candidate.x + candidate.width + 10 > rect.x &&
          candidate.y < rect.y + rect.height + 10 &&
          candidate.y + candidate.height + 10 > rect.y;
        if (overlaps) continue outer;
      }
      place = candidate;
      break;
    }
  }
  const win = new BrowserWindow({
    x: place.x,
    y: place.y,
    width: place.width,
    height: place.height,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: true,
    minWidth: WIDGET_MIN_WIDTH,
    minHeight: WIDGET_MIN_HEIGHT,
    maxWidth: WIDGET_MAX_WIDTH,
    maxHeight: WIDGET_MAX_HEIGHT,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: entry.pinned === true,
    thickFrame: true,
    acceptFirstMouse: true,
    useContentSize: true,
    title: entry.title || "Douggy Widget",
    webPreferences: {
      preload: join(appRoot(), "out", "preload", "widget.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      devTools: inspectorBuild(),
      backgroundThrottling: false,
      v8CacheOptions: "bypassHeatCheck",
    },
  });
  windows.set(key, win);
  pinnedWindows.set(key, entry.pinned === true);
  // Windows can ignore the constructor height on a hidden transparent frameless window and open it at maxHeight.
  // Reassert the placed content size before showing so a new widget always starts at its preset (M = 384x430).
  try {
    win.setContentSize(place.width, place.height, false);
  } catch {
    // The window went meanwhile.
  }
  if (entry.pinned === true) {
    try {
      win.setAlwaysOnTop(true, "floating");
    } catch {
      // The constructor option already asked for it.
    }
  }
  const contents = win.webContents;
  contentsToKey.set(contents.id, key);
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event, url) => {
    if (!isAppPage(url)) event.preventDefault();
  });
  contents.on("render-process-gone", (_event, details) => {
    logWidget({
      event: "home_widget.desktop_renderer_gone",
      orgId: entry.orgId,
      widgetId: entry.widgetId,
      errorCode: details.reason,
    });
  });
  let shown = false;
  const showOnce = () => {
    if (shown || win.isDestroyed()) return;
    shown = true;
    try {
      win.setContentSize(place.width, place.height, false);
    } catch {
      // The window went meanwhile.
    }
    if (options.focus) {
      win.show();
      win.focus();
    } else {
      win.showInactive();
    }
    const elapsed = Math.max(0, Date.now() - (Date.parse(entry.addedAt) || Date.now()));
    logWidget({
      event: "home_widget.desktop_shown",
      orgId: entry.orgId,
      widgetId: entry.widgetId,
      ...(elapsed < 60_000 ? { latencyMs: elapsed } : { restored: true }),
    });
  };
  win.once("ready-to-show", showOnce);
  contents.once("did-finish-load", () => {
    // Some Linux display servers don't emit ready-to-show for transparent windows; show once painted anyway.
    setTimeout(showOnce, 120).unref?.();
  });
  win.on("move", () => scheduleBounds(key, win));
  win.on("resize", () => scheduleBounds(key, win));
  win.on("closed", () => {
    clearResize(key);
    const timer = boundsTimers.get(key);
    if (timer) clearTimeout(timer);
    boundsTimers.delete(key);
    windows.delete(key);
    contentsToKey.delete(contents.id);
    pinnedWindows.delete(key);
    const intentional = closing.delete(key) || shuttingDown;
    if (!intentional) manager.windowClosedExternally(key);
  });
  const page = appPage("widget.html");
  void contents.loadURL(page).catch((error: unknown) => {
    logWidget({
      event: "home_widget.desktop_page_error",
      orgId: entry.orgId,
      widgetId: entry.widgetId,
      errorCode: error instanceof Error ? error.name : "load_error",
    });
  });
  void state;
}

function installAdapter(): void {
  if (adapterInstalled) return;
  adapterInstalled = true;
  manager.setWidgetWindowAdapter({
    open: (key, entry, state, options) => openWindow(key, entry, state, options),
    push: (key, state) => {
      const win = windows.get(key);
      if (!win || win.isDestroyed()) return;
      try {
        win.webContents.send(WIDGET_CHANNELS.state, state);
      } catch {
        // The window is closing.
      }
    },
    close: (key) => closeWindowFor(key),
    focus: (key) => {
      const win = windows.get(key);
      if (!win || win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    },
    resize: (key, width, height) => {
      const win = windows.get(key);
      if (!win || win.isDestroyed()) return;
      try {
        const w = Math.round(width);
        const h = Math.round(height);
        win.setContentSize(w, h, true);
        const { screen } = api();
        const bounds = win.getBounds();
        const area = screen.getDisplayMatching(bounds).workArea;
        const x = clamp(bounds.x, area.x - w + 80, Math.max(area.x - w + 80, area.x + area.width - 80));
        const y = clamp(bounds.y, area.y, Math.max(area.y, area.y + area.height - 80));
        if (Math.round(x) !== bounds.x || Math.round(y) !== bounds.y) {
          win.setPosition(Math.round(x), Math.round(y), false);
        }
        if (pinnedWindows.get(key) === true) win.setAlwaysOnTop(true, "floating");
        captureBounds(key, win);
      } catch {
        // Ignore a window that went meanwhile.
      }
    },
    setPinned: (key, pinned) => {
      pinnedWindows.set(key, pinned);
      const win = windows.get(key);
      if (!win || win.isDestroyed()) return;
      try {
        win.setAlwaysOnTop(pinned, pinned ? "floating" : "normal");
      } catch {
        // Ignore a window that went meanwhile.
      }
    },
    openPage: async (url) => {
      await hooks.showUrl(url);
    },
    openExternal: async (url) => {
      await api().shell.openExternal(url);
    },
    notifyMainPages: (origin, payload) => {
      for (const entry of allServerWindows()) {
        if (entry.serverOrigin !== origin) continue;
        if (entry.window.isDestroyed()) continue;
        try {
          entry.window.webContents.send(CHANNELS.homeWidgetsChanged, payload);
        } catch {
          // Window went meanwhile.
        }
      }
    },
  });
}

function keyOfSender(event: IpcMainInvokeEvent): string | null {
  const key = contentsToKey.get(event.sender.id);
  if (!key) return null;
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return null;
  const url = event.senderFrame.url;
  if (!isAppPage(url)) return null;
  try {
    if (!new URL(url).pathname.endsWith("/widget.html")) return null;
  } catch {
    return null;
  }
  return key;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

async function dispatch(key: string, cmd: string, args: Record<string, unknown>): Promise<unknown> {
  switch (cmd) {
    case "state":
      return manager.getSurfaceState(key);
    case "op":
      return manager.applyUserOps(key, args.ops);
    case "ask":
      return manager.askWidget(key, args.question);
    case "action":
      return manager.runWidgetAction(key, args.actionKey, args.confirm === true);
    case "openExternal":
      manager.openExternalUrl(key, args.url);
      return {};
    case "management":
      return manager.manageWidget(key, args.action, args);
    case "resize": {
      const width = typeof args.width === "number" ? args.width : Number.NaN;
      const height = typeof args.height === "number" ? args.height : Number.NaN;
      if (!Number.isFinite(width) || !Number.isFinite(height)) throw "Tamanho inválido";
      manager.resizeWidgetWindow(key, width, height);
      return {};
    }
    case "resizeStart":
      startResize(key);
      return {};
    case "resizeEnd":
      endResize(key);
      return {};
    default:
      throw "Comando desconhecido";
  }
}

export function installHomeWidgetIpc(): void {
  installAdapter();
  if (ipcInstalled) return;
  ipcInstalled = true;
  const { ipcMain } = api();
  ipcMain.handle(WIDGET_CHANNELS.invoke, async (event, rawCmd, rawArgs) => {
    const key = keyOfSender(event);
    if (!key) return { ok: false, error: "forbidden window" };
    const cmd = typeof rawCmd === "string" ? rawCmd : "";
    const args = isRecord(rawArgs) ? rawArgs : {};
    try {
      const value = await dispatch(key, cmd, args);
      return { ok: true, value: value ?? null };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });
}

/** Opens the active widgets saved for this computer (called once after the app is ready). */
export function restoreHomeWidgets(): void {
  shuttingDown = false;
  installAdapter();
  manager.restoreActiveWidgets();
}

/** The app is leaving: close the surfaces without losing their place or configuration. */
export function shutdownHomeWidgets(): void {
  shuttingDown = true;
  for (const key of [...activeResizes.keys()]) clearResize(key);
  pinnedWindows.clear();
  manager.suspendHomeWidgets();
  for (const key of [...windows.keys()]) closeWindowFor(key);
  windows.clear();
  contentsToKey.clear();
  for (const timer of boundsTimers.values()) clearTimeout(timer);
  boundsTimers.clear();
  closing.clear();
}

export { CHANNELS as HOME_WIDGET_MAIN_CHANNELS };
