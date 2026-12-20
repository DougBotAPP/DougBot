import type { BrowserWindow } from "electron";
import { api } from "./api";
import { isMac } from "./paths";
import { appPage } from "./protocol";

const SIZE = 168;
type Destination = Electron.Point & Partial<Electron.Size>;
let previous: (Electron.Point & { expires: number }) | undefined;
let launch: (Electron.Point & { expires: number }) | undefined;

export function beginPointFlight() {
  const mouse = api().screen.getCursorScreenPoint();
  launch = { ...mouse, expires: performance.now() + 1600 };
  // Acknowledge approval while the native action runs. Never wait for paint.
  const slot = prepared;
  if (!slot) return;
  slot.expire(1600);
  void slot.ready
    .then(async () => {
      if (prepared !== slot || slot.cue.isDestroyed()) return;
      slot.cue.setBounds(api().screen.getDisplayNearestPoint(mouse).bounds);
      await slot.cue.webContents.insertCSS("body { --edge:1; }");
      if (prepared === slot && !slot.cue.isDestroyed()) slot.cue.showInactive();
    })
    .catch(() => {});
}

let active: BrowserWindow | null = null;
let prepared: ReturnType<typeof createCue> | null = null;
let pending: (() => void) | null = null;

export function afterPoint(restore: () => void) {
  pending?.();
  const finish = () => {
    if (pending !== finish) return;
    clearTimeout(deadline);
    pending = null;
    restore();
  };
  const deadline = setTimeout(finish, 1600);
  pending = finish;
  return finish;
}

function createCue(start: Electron.Point, timeout: number) {
  const { BrowserWindow } = api();
  const cue = new BrowserWindow({
    width: SIZE,
    height: SIZE,
    x: start.x - SIZE / 2,
    y: start.y - SIZE / 2,
    show: false,
    transparent: true,
    frame: false,
    focusable: false,
    hasShadow: false,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    alwaysOnTop: true,
    enableLargerThanScreen: true,
    ...(isMac() ? { type: "panel" as const, hiddenInMissionControl: true } : {}),
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      javascript: false,
      devTools: false,
    },
  });
  const hide = () => {
    if (cue.isDestroyed()) return;
    if (cue.isVisible()) cue.hide();
    cue.destroy();
  };
  let deadline = setTimeout(hide, timeout);
  const expire = (ms: number) => {
    clearTimeout(deadline);
    deadline = setTimeout(hide, ms);
  };
  let tracking: ReturnType<typeof setInterval> | undefined;
  cue.once("closed", () => {
    if (active === cue) active = null;
    if (prepared?.cue === cue) prepared = null;
    clearTimeout(deadline);
    clearInterval(tracking);
  });
  cue.setIgnoreMouseEvents(true);
  cue.setAlwaysOnTop(true, "screen-saver");
  if (isMac()) cue.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  const ready = cue.loadURL(appPage("point.html")).catch(hide);
  return {
    cue,
    hide,
    expire,
    ready,
    show(moved: () => boolean) {
      cue.showInactive();
      expire(1500);
      tracking = setInterval(() => {
        if (moved()) hide();
      }, 40);
    },
  };
}

export function preparePointCue(until: number) {
  const lifetime = Math.min(120_000, until - Date.now());
  if (!Number.isFinite(lifetime) || lifetime <= 0) return;
  if (prepared) return prepared.expire(lifetime);
  const mouse = api().screen.getCursorScreenPoint();
  prepared = createCue(mouse, lifetime);
  prepared.cue.setBounds(api().screen.getDisplayNearestPoint(mouse).bounds);
}

export function discardPointCue() {
  launch = previous = undefined;
  if (active && !active.isDestroyed()) active.destroy();
  prepared?.hide();
  prepared = null;
}

export function cueFrame(
  target: Destination | undefined,
  scale: number,
  start: Electron.Point,
  display: Electron.Rectangle,
) {
  if (typeof target?.width !== "number" || typeof target.height !== "number") return;
  const width = Math.round(target.width / scale);
  const height = Math.round(target.height / scale);
  if (!(width >= 12 && width <= 900 && height >= 12 && height <= 260)) return;
  if (
    Math.min(start.x - display.x, display.x + display.width - start.x) < width / 2 ||
    Math.min(start.y - display.y, display.y + display.height - start.y) < height / 2
  )
    return;
  return { width, height };
}

export function cueBounds(
  start: Electron.Point,
  display: Electron.Rectangle,
  frame?: Electron.Size,
  from?: Electron.Point,
) {
  const axis = (position: number, origin: number, length: number, radius: number, source = position) => {
    const low = Math.min(position - radius, source - 28);
    const high = Math.max(position + radius, source + 28);
    const extent = Math.min(length, Math.ceil(high - low));
    return { offset: Math.max(origin, Math.min(Math.floor(low), origin + length - extent)), extent };
  };
  const horizontal = axis(start.x, display.x, display.width, Math.max(SIZE / 2, (frame?.width ?? 0) / 2 + 18), from?.x);
  const vertical = axis(start.y, display.y, display.height, Math.max(SIZE / 2, (frame?.height ?? 0) / 2 + 66), from?.y);
  return { x: horizontal.offset, y: vertical.offset, width: horizontal.extent, height: vertical.extent };
}

export function cueStyle(
  start: Electron.Point,
  display: Electron.Rectangle,
  bounds: Electron.Rectangle,
  frame?: Electron.Size,
  from?: Electron.Point,
  mode: "point" | "click" | "work" | "edge" = "point",
) {
  const left = Math.max(bounds.x, display.x);
  const right = Math.min(bounds.x + bounds.width, display.x + display.width);
  const shift = Math.max(left + 25, Math.min(start.x, right - 25)) - start.x;
  const offset = frame ? Math.round(frame.height / 2) + 32 : 49;
  const below = start.y - display.y < offset + 31;
  const dx = from ? from.x - start.x : 0;
  const dy = from ? from.y - start.y : 0;
  const distance = Math.hypot(dx, dy);
  const duration = distance < 8 ? 0 : Math.round(Math.min(340, 140 + distance * 0.25));
  const bend = Math.min(42, distance * 0.09);
  const tagLeft = start.x + 126 > right;
  const tagAbove = start.y + 70 > Math.min(display.y + display.height, bounds.y + bounds.height);
  const style = frame && mode === "point" ? `--w: ${frame.width + 10}px; --h: ${frame.height + 10}px;` : "";
  return `body { --x: ${start.x - bounds.x}px; --y: ${start.y - bounds.y}px; --side: ${below ? 1 : -1}; --shift: ${shift}px;
    ${style} --dx:${dx}px; --dy:${dy}px; --duration:${duration}ms;
    --bend-x:${Math.round((dy * bend) / (distance || 1))}px; --bend-y:${Math.round((-dx * bend) / (distance || 1))}px;
    --flip-x:${tagLeft ? -1 : 1}; --flip-y:${tagAbove ? -1 : 1};
    --tag-x:${tagLeft ? -101 : 23}px; --tag-y:${tagAbove ? -54 : 24}px;
    --edge:${bounds.width === display.width && bounds.height === display.height ? 1 : 0};
    --cursor:${mode === "edge" ? "none" : "block"}; --tap:${mode === "click" ? "block" : "none"};
    --sight:${mode === "point" && frame ? "block" : "none"}; --pulse:breathe; --play: running; }`;
}

export async function showPointCue(target?: Destination, action?: "click" | "work") {
  const now = performance.now();
  const origin = previous && previous.expires > now ? previous : launch;
  launch = undefined;
  pending?.();
  const { screen } = api();
  const mouse = screen.getCursorScreenPoint();
  if (active && !active.isDestroyed()) active.destroy();
  if (target !== undefined && (!Number.isSafeInteger(target?.x) || !Number.isSafeInteger(target?.y)))
    return discardPointCue();
  const destination = target && (isMac() ? target : screen.screenToDipPoint({ x: target.x, y: target.y }));
  const delta = destination ? Math.hypot(mouse.x - destination.x, mouse.y - destination.y) : 0;
  if (!action && delta > 8) return discardPointCue();
  const start = action && destination ? destination : mouse;
  const { bounds: display, scaleFactor } = screen.getDisplayNearestPoint(start);
  const inside = (p: Electron.Point) =>
    p.x >= display.x && p.y >= display.y && p.x < display.x + display.width && p.y < display.y + display.height;
  if (!inside(start)) return discardPointCue();
  const slot = prepared ?? createCue(mouse, 1250);
  prepared = null;
  const { cue, hide } = slot;
  active = cue;
  slot.expire(1250);
  const moved = () => {
    if (action) return false;
    const current = screen.getCursorScreenPoint();
    return Math.hypot(current.x - start.x, current.y - start.y) > 8;
  };
  await slot.ready;
  if (cue.isDestroyed() || moved()) return hide();
  try {
    const frame = !action && delta <= 1.5 ? cueFrame(target, isMac() ? 1 : scaleFactor, start, display) : undefined;
    const source = origin && origin.expires > now ? origin : action ? mouse : undefined;
    const from = source && inside(source) ? source : undefined;
    const desired = action || target ? display : cueBounds(start, display, frame, from);
    cue.setBounds(desired);
    const actual = cue.getBounds();
    const fits = actual.width >= desired.width && actual.height >= desired.height;
    const mode = action && !destination ? "edge" : (action ?? "point");
    await cue.webContents.insertCSS(
      cueStyle(start, display, actual, fits ? frame : undefined, fits ? from : undefined, mode),
    );
    if (cue.isDestroyed() || moved()) return hide();
    previous = mode === "edge" ? undefined : { x: start.x, y: start.y, expires: performance.now() + 2400 };
    slot.show(moved);
  } catch {
    hide();
  }
}
