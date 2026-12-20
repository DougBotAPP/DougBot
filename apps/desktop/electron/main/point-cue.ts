import type { BrowserWindow } from "electron";
import { api } from "./api";
import { isMac } from "./paths";
import { appPage } from "./protocol";

const SIZE = 168;
type Destination = Electron.Point & Partial<Electron.Size>;
let launch: (Electron.Point & { expires: number }) | undefined;

export function beginPointFlight() {
  launch = { ...api().screen.getCursorScreenPoint(), expires: performance.now() + 1600 };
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
  prepared = createCue(api().screen.getCursorScreenPoint(), lifetime);
}

export function discardPointCue() {
  launch = undefined;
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
) {
  const left = Math.max(bounds.x, display.x);
  const right = Math.min(bounds.x + bounds.width, display.x + display.width);
  const shift = Math.max(left + 25, Math.min(start.x, right - 25)) - start.x;
  const offset = frame ? Math.round(frame.height / 2) + 32 : 49;
  const below = start.y - display.y < offset + 31;
  const flightX = from ? from.x - start.x - shift : 0;
  const flightY = from ? from.y - start.y - (below ? offset : -offset) : 0;
  const style = frame ? `--w: ${frame.width + 10}px; --h: ${frame.height + 10}px; --offset: ${offset}px;` : "";
  const flight = from ? `--dx: ${flightX}px; --dy: ${flightY}px; --tilt: ${flightX > 0 ? -14 : 14}deg;` : "";
  return `body { --x: ${start.x - bounds.x}px; --y: ${start.y - bounds.y}px; --side: ${below ? 1 : -1}; --shift: ${shift}px; ${style} ${flight} --play: running; }`;
}

export async function showPointCue(target?: Destination) {
  const origin = launch;
  launch = undefined;
  pending?.();
  const { screen } = api();
  const start = screen.getCursorScreenPoint();
  if (active && !active.isDestroyed()) active.destroy();
  let aligned = false;
  if (target !== undefined) {
    if (!Number.isSafeInteger(target?.x) || !Number.isSafeInteger(target?.y)) return discardPointCue();
    const destination = isMac() ? target : screen.screenToDipPoint(target);
    aligned = Math.hypot(start.x - destination.x, start.y - destination.y) <= 1.5;
    if (Math.hypot(start.x - destination.x, start.y - destination.y) > 8) return discardPointCue();
  }
  const slot = prepared ?? createCue(start, 1250);
  prepared = null;
  const { cue, hide } = slot;
  active = cue;
  slot.expire(1250);
  const moved = () => {
    const current = screen.getCursorScreenPoint();
    return Math.hypot(current.x - start.x, current.y - start.y) > 8;
  };
  await slot.ready;
  if (cue.isDestroyed() || moved()) return hide();
  try {
    const { bounds: display, scaleFactor } = screen.getDisplayNearestPoint(start);
    const frame = aligned ? cueFrame(target, isMac() ? 1 : scaleFactor, start, display) : undefined;
    const distance = origin && Math.hypot(origin.x - start.x, origin.y - start.y);
    const from =
      origin &&
      origin.expires > performance.now() &&
      distance &&
      distance > 90 &&
      origin.x >= display.x &&
      origin.y >= display.y &&
      origin.x < display.x + display.width &&
      origin.y < display.y + display.height
        ? {
            x: start.x + Math.round((origin.x - start.x) * Math.min(1, 880 / distance)),
            y: start.y + Math.round((origin.y - start.y) * Math.min(1, 880 / distance)),
          }
        : undefined;
    const desired = cueBounds(start, display, frame, from);
    cue.setBounds(desired);
    const actual = cue.getBounds();
    const fits = actual.width >= desired.width && actual.height >= desired.height;
    await cue.webContents.insertCSS(
      cueStyle(start, display, actual, fits ? frame : undefined, fits ? from : undefined),
    );
    if (cue.isDestroyed() || moved()) return hide();
    slot.show(moved);
  } catch {
    hide();
  }
}
