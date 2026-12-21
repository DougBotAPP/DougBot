import type { BrowserWindow } from "electron";
import { api } from "./api";
import { isMac } from "./paths";
import { appPage } from "./protocol";

const SIZE = 168;
type Destination = Electron.Point & Partial<Electron.Size>;
let previous: (Electron.Point & { expires: number }) | undefined;
let launch: (Electron.Point & { expires: number }) | undefined;

export function beginPointFlight() {
  if (resident) return;
  const mouse = api().screen.getCursorScreenPoint();
  launch = { ...mouse, expires: performance.now() + 1600 };
  // Acknowledge approval while the native action runs. Never wait for paint.
  if (flight && active && !active.isDestroyed()) return;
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
let resident: ReturnType<typeof createCue> | null = null;
let revision = 0;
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
    if (resident?.cue === cue) resident = null;
    if (prepared?.cue === cue) prepared = null;
    clearTimeout(deadline);
    clearInterval(tracking);
  });
  cue.setIgnoreMouseEvents(true);
  cue.setAlwaysOnTop(true, "screen-saver");
  if (isMac()) cue.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  const ready = cue.loadURL(appPage("point.html")).catch(hide);
  let style: string | undefined;
  let pulse: string | undefined;
  return {
    keep() {
      clearTimeout(deadline);
    },
    async paint(css: string, tap = false) {
      const key = await cue.webContents.insertCSS(css);
      if (cue.isDestroyed()) return;
      const old = tap ? pulse : style;
      if (tap) pulse = key;
      else {
        style = key;
        if (pulse) void cue.webContents.removeInsertedCSS(pulse).catch(() => {});
        pulse = undefined;
      }
      if (old) void cue.webContents.removeInsertedCSS(old).catch(() => {});
    },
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
  if (resident) return;
  const lifetime = Math.min(120_000, until - Date.now());
  if (!Number.isFinite(lifetime) || lifetime <= 0) return;
  if (flight && active && !active.isDestroyed()) return;
  if (prepared) return prepared.expire(lifetime);
  const mouse = api().screen.getCursorScreenPoint();
  prepared = createCue(mouse, lifetime);
  prepared.cue.setBounds(api().screen.getDisplayNearestPoint(mouse).bounds);
}

export async function startControlCue() {
  if (resident && !resident.cue.isDestroyed()) return;
  const mouse = api().screen.getCursorScreenPoint();
  resident = prepared ?? createCue(mouse, 1250);
  prepared = null;
  resident.keep();
  await present(undefined, "idle");
}

export function cancelPointCue() {
  if (!resident) discardPointCue();
  else flight = undefined;
}

export function discardPointCue() {
  revision++;
  resident = null;
  flight = undefined;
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

const aimDuration = (distance: number) => (distance < 8 ? 0 : Math.round(Math.min(136, 64 + distance * 0.09)));

export function cueStyle(
  start: Electron.Point,
  display: Electron.Rectangle,
  bounds: Electron.Rectangle,
  frame?: Electron.Size,
  from?: Electron.Point,
  mode: "point" | "click" | "work" | "edge" | "aim" = "point",
) {
  const left = Math.max(bounds.x, display.x);
  const right = Math.min(bounds.x + bounds.width, display.x + display.width);
  const shift = Math.max(left + 25, Math.min(start.x, right - 25)) - start.x;
  const offset = frame ? Math.round(frame.height / 2) + 32 : 49;
  const below = start.y - display.y < offset + 31;
  const dx = from ? from.x - start.x : 0;
  const dy = from ? from.y - start.y : 0;
  const distance = Math.hypot(dx, dy);
  const duration =
    distance < 8 ? 0 : mode === "aim" ? aimDuration(distance) : Math.round(Math.min(340, 140 + distance * 0.25));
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
    --press:${mode === "aim" ? "none" : "press"}; --sight:${mode === "point" && frame ? "block" : "none"}; --pulse:breathe; --play: running; }`;
}

let flight: { started: number; key: string; arrived: Promise<boolean>; target: Destination } | undefined;

export function aimClick(key: string, target: Destination): Promise<boolean> {
  if (!Number.isSafeInteger(target?.x) || !Number.isSafeInteger(target?.y)) return Promise.resolve(false);
  if (
    flight?.key === key &&
    performance.now() - flight.started < 950 &&
    flight.target.x === target.x &&
    flight.target.y === target.y &&
    active &&
    !active.isDestroyed()
  )
    return flight.arrived;
  const arrived = present(target, "aim")
    .then((ok) => ok === true)
    .catch(() => false);
  flight = { key, arrived, target, started: performance.now() };
  return arrived;
}

export async function showPointCue(target?: Destination, action?: "click" | "work") {
  const aimed = flight;
  flight = undefined;
  if (
    action === "click" &&
    aimed &&
    active &&
    !active.isDestroyed() &&
    target &&
    aimed.target.x === target.x &&
    aimed.target.y === target.y
  ) {
    // The cursor is already at rest. Only the pulse belongs after execution.
    const pulse =
      "body main .tap {display:block; animation-delay:0ms} body main .arrow {animation-name:press; animation-delay:0ms}";
    if (resident) await resident.paint(pulse, true);
    else await active.webContents.insertCSS(pulse);
    return;
  }
  if (resident && (!target || action === "click")) return;
  // An old runner or an expired overlay must never start a second flight after a click.
  return action === "click" ? present(undefined, "work") : present(target, action);
}

async function present(target?: Destination, action?: "work" | "aim" | "idle") {
  const sequence = ++revision;
  const live = resident;
  const now = performance.now();
  const origin = previous && previous.expires > now ? previous : launch;
  launch = undefined;
  pending?.();
  const { screen } = api();
  const mouse = screen.getCursorScreenPoint();
  if (active && active !== live?.cue && !active.isDestroyed()) active.destroy();
  if (target !== undefined && (!Number.isSafeInteger(target?.x) || !Number.isSafeInteger(target?.y)))
    return live ? false : discardPointCue();
  const destination = target && (isMac() ? target : screen.screenToDipPoint({ x: target.x, y: target.y }));
  const delta = destination ? Math.hypot(mouse.x - destination.x, mouse.y - destination.y) : 0;
  if (!action && delta > 8) return live ? false : discardPointCue();
  const start = action && destination ? destination : mouse;
  const { bounds: display, scaleFactor } = screen.getDisplayNearestPoint(start);
  const inside = (p: Electron.Point) =>
    p.x >= display.x && p.y >= display.y && p.x < display.x + display.width && p.y < display.y + display.height;
  if (!inside(start)) return live ? false : discardPointCue();
  const slot = live ?? prepared ?? createCue(mouse, 1250);
  prepared = null;
  const { cue, hide } = slot;
  active = cue;
  if (!live) slot.expire(1250);
  const moved = () => {
    if (action || live) return false;
    const current = screen.getCursorScreenPoint();
    return Math.hypot(current.x - start.x, current.y - start.y) > 8;
  };
  await slot.ready;
  if (sequence !== revision) return false;
  if (cue.isDestroyed() || moved()) return hide();
  try {
    const frame = !action && delta <= 1.5 ? cueFrame(target, isMac() ? 1 : scaleFactor, start, display) : undefined;
    const source = origin && origin.expires > now ? origin : action ? mouse : undefined;
    const from = source && inside(source) ? source : undefined;
    const desired = action || target ? display : cueBounds(start, display, frame, from);
    const bounds = cue.getBounds();
    if (
      !live ||
      bounds.width !== desired.width ||
      bounds.height !== desired.height ||
      bounds.x !== desired.x ||
      bounds.y !== desired.y
    )
      cue.setBounds(desired);
    const actual = cue.getBounds();
    const fits = actual.width >= desired.width && actual.height >= desired.height;
    const mode = action === "idle" ? "aim" : action && !destination ? "edge" : (action ?? "point");
    const duration =
      live && from ? Math.round(Math.min(32, 12 + Math.hypot(start.x - from.x, start.y - from.y) * 0.02)) : 0;
    const css = cueStyle(start, display, actual, fits ? frame : undefined, fits && !live ? from : undefined, mode);
    // Keep the full-screen rim static. Re-centering its masked radial gradient
    // on every aim repaints the entire display before the arrow can arrive.
    if (live)
      await slot.paint(
        `${css}html body {animation:none;--travel:${duration}ms} body .rim {animation:none;will-change:opacity} body .rim::after {display:none} body main {will-change:transform} body .pilot {animation:none}`,
      );
    else await cue.webContents.insertCSS(css);
    if (sequence !== revision) return false;
    if (cue.isDestroyed() || moved()) return hide();
    previous =
      mode === "edge" ? undefined : { x: start.x, y: start.y, expires: live ? Infinity : performance.now() + 2400 };
    if (live) {
      if (!cue.isVisible()) cue.showInactive();
    } else slot.show(moved);
    if (action === "aim") {
      // Check the actual rendered arrow, not a timer or the system mouse.
      const x = start.x - actual.x;
      const y = start.y - actual.y;
      const rect = {
        x: x + (x + 126 > actual.width ? -10 : 4),
        y: y + (y + 70 > actual.height ? -10 : 4),
        width: 6,
        height: 6,
      };
      const deadline = performance.now() + 800;
      // Request the compositor frame one tick early. Its pixels still have to
      // contain the arrow, and the transition must finish before we acknowledge.
      const travel = live ? duration : from ? aimDuration(Math.hypot(from.x - start.x, from.y - start.y)) : 0;
      const settled = performance.now() + travel;
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, travel - 16)));
      while (!cue.isDestroyed() && performance.now() < deadline) {
        if (sequence !== revision || cue.isDestroyed() || active !== cue) return false;
        const pixels = (await cue.webContents.capturePage(rect)).toBitmap();
        let green = 0;
        for (let i = 0; i < pixels.length; i += 4)
          if (
            pixels.readUInt8(i) < 90 &&
            pixels.readUInt8(i + 1) > 205 &&
            pixels.readUInt8(i + 2) > 100 &&
            pixels.readUInt8(i + 3) > 200
          )
            green++;
        if (green * 8 >= pixels.length && green > 0) {
          await new Promise((resolve) => setTimeout(resolve, Math.max(16, settled - performance.now())));
          return sequence === revision && active === cue && !cue.isDestroyed() && cue.isVisible();
        }
        await new Promise((resolve) => setTimeout(resolve, 4));
      }
      return false;
    }
  } catch {
    hide();
  }
}
