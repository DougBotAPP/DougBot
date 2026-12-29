/**
 * The main window as the person left it: size, place, maximized and zoom, kept between launches in `window.json` (the
 * app's config folder, the file the app has always used). Saved as it moves and resizes (at most every half second),
 * when it is closed and when the app quits. With several server windows open side by side, each server's frame is kept
 * apart too (`byServer`), so two windows come back where they were; the top-level frame is the last one moved, for a
 * server never opened before (docs/adr/doug-0156-desktop-multi-server-windows.md). The frame lives in memory the moment it changes; the disk gets only the
 * latest of a burst, written off the main flow (`WRITE_GEN`: a write that finds a newer one behind it does nothing).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { appConfigDir } from "./paths";

export interface Saved {
  /** Logical points of the window's frame (its content's size, its outer position). */
  x: number | null;
  y: number | null;
  width: number | null;
  height: number | null;
  maximized: boolean;
  /** Index into the zoom steps (menus.ts). */
  zoom: number | null;
  /** Each server's own window frame, by its origin. */
  byServer?: Record<string, WindowBounds>;
}

/** One server window's frame. */
export interface WindowBounds {
  x: number | null;
  y: number | null;
  width: number | null;
  height: number | null;
  maximized: boolean;
}

/** Servers whose frame is kept; the least recently moved goes past this. */
export const MAX_SERVER_FRAMES = 20;
/** How far a new window opens from one already there, down and to the right. */
export const CASCADE_STEP = 28;

export interface Area {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The part of a window this reads. */
export interface FrameSource {
  isFullScreen(): boolean;
  isMinimized(): boolean;
  isMaximized(): boolean;
  getPosition(): number[];
  getContentSize(): number[];
}

/** At most one frame kept every this long while a window moves. */
export const EVERY_MS = 500;
/** Writes wait this long for a newer frame to replace them. */
export const COALESCE_MS = 80;

const empty = (): Saved => ({ x: null, y: null, width: null, height: null, maximized: false, zoom: null });

const number = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** `window.json`'s text; whatever it lacks or gets wrong is left out (a file from an older version, a damaged one). */
export function parse(text: string): Saved {
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) return empty();
    const v = value as Record<string, unknown>;
    const zoom = number(v.zoom);
    const out: Saved = {
      x: number(v.x),
      y: number(v.y),
      width: number(v.width),
      height: number(v.height),
      maximized: v.maximized === true,
      zoom: zoom !== null && Number.isInteger(zoom) && zoom >= 0 ? zoom : null,
    };
    if (v.byServer && typeof v.byServer === "object" && !Array.isArray(v.byServer)) {
      const byServer: Record<string, WindowBounds> = {};
      for (const [origin, raw] of Object.entries(v.byServer as Record<string, unknown>).slice(0, MAX_SERVER_FRAMES)) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw) || origin.length > 2048) continue;
        const b = raw as Record<string, unknown>;
        byServer[origin] = {
          x: number(b.x),
          y: number(b.y),
          width: number(b.width),
          height: number(b.height),
          maximized: b.maximized === true,
        };
      }
      if (Object.keys(byServer).length > 0) out.byServer = byServer;
    }
    return out;
  } catch {
    return empty();
  }
}

const file = (): string => join(appConfigDir(), "window.json");

let cached: Saved | null = null;
let WRITE_GEN = 0;
let pendingWrite: { path: string; saved: Saved } | null = null;
const lastRemembered = new Map<string, number>();

/** What was kept, read from the disk once. */
export function load(): Saved {
  if (cached) return copy(cached);
  let loaded = empty();
  try {
    // The one blocking read of the app's start: the window can't be made without knowing where it was.
    loaded = parse(readFileSync(file(), "utf8"));
  } catch {
    // None kept yet.
  }
  cached = loaded;
  return copy(loaded);
}

function copy(saved: Saved): Saved {
  if (!saved.byServer) return { ...saved };
  const byServer: Record<string, WindowBounds> = {};
  for (const key in saved.byServer) {
    const bounds = saved.byServer[key];
    if (bounds) byServer[key] = { ...bounds };
  }
  return { ...saved, byServer };
}

function sameBounds(a: WindowBounds | undefined, b: WindowBounds | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height && a.maximized === b.maximized;
}

function sameSaved(a: Saved, b: Saved): boolean {
  if (
    a.x !== b.x ||
    a.y !== b.y ||
    a.width !== b.width ||
    a.height !== b.height ||
    a.maximized !== b.maximized ||
    a.zoom !== b.zoom
  ) {
    return false;
  }
  const am = a.byServer;
  const bm = b.byServer;
  if (am === bm) return true;
  if (!am || !bm) return false;
  const ak = Object.keys(am);
  const bk = Object.keys(bm);
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i += 1) {
    const k = ak[i];
    if (k === undefined || k !== bk[i] || !sameBounds(am[k], bm[k])) return false;
  }
  return true;
}

/** What was kept, with `origin`'s own frame in place of the last one moved when that server has one. */
export function forServer(saved: Saved, origin: string | null): Saved {
  const own = origin ? saved.byServer?.[origin] : undefined;
  return own ? { ...saved, ...own } : saved;
}

/** Loads it without blocking (the entry reads it while the rest of the app starts). */
export async function preload(): Promise<void> {
  if (cached) return;
  try {
    cached = parse(await readFile(file(), "utf8"));
  } catch {
    cached ??= empty();
  }
}

/** Changes what is kept in memory at once and writes it to the disk soon, once for a burst. */
export function update(change: (saved: Saved) => void): void {
  const before = cached ?? load();
  const next: Saved = copy(before);
  change(next);
  if (sameSaved(next, before)) return;
  cached = next;
  const path = file();
  pendingWrite = { path, saved: next };
  const gen = ++WRITE_GEN;
  setTimeout(() => {
    // A newer frame replaced this one meanwhile: its own write goes.
    if (WRITE_GEN !== gen || !pendingWrite) return;
    const { path: to, saved } = pendingWrite;
    pendingWrite = null;
    void mkdir(join(to, ".."), { recursive: true })
      .then(() => writeFile(to, JSON.stringify(saved)))
      .catch(() => {});
  }, COALESCE_MS).unref?.();
}

/** Whatever is waiting to be written goes to the disk now (the app is leaving). */
export function flushNow(): void {
  if (!pendingWrite) return;
  const { path, saved } = pendingWrite;
  pendingWrite = null;
  WRITE_GEN += 1;
  try {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify(saved));
  } catch {
    // The folder is gone or read-only: nothing to keep.
  }
}

/**
 * The frame as it is now, as the last one moved and, with `origin`, as that server's own. Full screen or minimized
 * frames aren't kept (the window comes back as it was before); a maximized one keeps its last normal frame.
 * `throttle`: at most every half second for each server.
 */
export function remember(
  window: FrameSource,
  throttle: boolean,
  now: number = Date.now(),
  origin: string | null = null,
): void {
  if (throttle) {
    const key = origin ?? "";
    if (now - (lastRemembered.get(key) ?? 0) < EVERY_MS) return;
    lastRemembered.set(key, now);
  }
  if (window.isFullScreen() || window.isMinimized()) return;
  const maximized = window.isMaximized();
  const [x, y] = window.getPosition();
  const [width, height] = window.getContentSize();
  const whole = x !== undefined && y !== undefined && width !== undefined && height !== undefined;
  update((saved) => {
    saved.maximized = maximized;
    if (!maximized && whole) {
      saved.x = x;
      saved.y = y;
      saved.width = width;
      saved.height = height;
    }
    if (!origin) return;
    const servers = { ...(saved.byServer ?? {}) };
    const before = servers[origin];
    delete servers[origin];
    // The one moved last goes last, so the oldest is the first to leave past the limit.
    servers[origin] = {
      x: !maximized && whole ? x : (before?.x ?? null),
      y: !maximized && whole ? y : (before?.y ?? null),
      width: !maximized && whole ? width : (before?.width ?? null),
      height: !maximized && whole ? height : (before?.height ?? null),
      maximized,
    };
    const keys = Object.keys(servers);
    for (const gone of keys.slice(0, Math.max(0, keys.length - MAX_SERVER_FRAMES))) delete servers[gone];
    saved.byServer = servers;
  });
}

/**
 * Where a new window opens beside the ones already open: a place on top of another's (its corner within a step of
 * theirs) moves down and to the right by `CASCADE_STEP` until it is clear, never past the screen it is on (it goes
 * back to that screen's corner then).
 */
export function cascade(
  place: { x?: number; y?: number; width: number; height: number },
  others: readonly Area[],
  areas: readonly Area[],
  step: number = CASCADE_STEP,
): { x?: number; y?: number; width: number; height: number } {
  if (others.length === 0) return place;
  const { x: px, y: py } = place;
  const area =
    (px !== undefined && py !== undefined
      ? areas.find((a) => px >= a.x && px < a.x + a.width && py >= a.y && py < a.y + a.height)
      : undefined) ??
    areas[0] ??
    null;
  // A centered window (no place kept) is where the system puts it: the first open window's own place stands for it.
  const first = others[0] as Area;
  let x = place.x ?? (area ? Math.round(area.x + (area.width - place.width) / 2) : first.x);
  let y = place.y ?? (area ? Math.round(area.y + (area.height - place.height) / 2) : first.y);
  const taken = (tx: number, ty: number) => others.some((o) => Math.abs(o.x - tx) < step && Math.abs(o.y - ty) < step);
  for (let n = 0; n < 50 && taken(x, y); n += 1) {
    x += step;
    y += step;
    if (
      area &&
      (x + Math.min(place.width, area.width) > area.x + area.width ||
        y + Math.min(place.height, area.height) > area.y + area.height)
    ) {
      x = area.x + step * ((n % 5) + 1);
      y = area.y + step * ((n % 5) + 1);
    }
  }
  return { ...place, x, y };
}

/** How much of the window's top-left corner has to be on a screen for the person to be able to grab it. */
const GRAB = { width: 120, height: 40 };

/**
 * Where the window opens: its kept place when a screen still shows enough of its title bar (a screen taken away, a
 * resolution changed), else null (centered). The size always fits the biggest screen (the kept size of a larger one).
 */
export function placeOn(
  saved: Saved,
  areas: readonly Area[],
  fallback: { width: number; height: number },
): { x?: number; y?: number; width: number; height: number } {
  const biggest = areas.reduce<Area | null>((a, b) => (!a || b.width * b.height > a.width * a.height ? b : a), null);
  let width = saved.width ?? fallback.width;
  let height = saved.height ?? fallback.height;
  if (biggest) {
    width = Math.min(width, biggest.width);
    height = Math.min(height, biggest.height);
  }
  const { x, y } = saved;
  if (x === null || y === null) return { width, height };
  const seen = areas.some((a) => {
    const w = Math.min(x + GRAB.width, a.x + a.width) - Math.max(x, a.x);
    const h = Math.min(y + GRAB.height, a.y + a.height) - Math.max(y, a.y);
    return w >= GRAB.width / 2 && h >= GRAB.height / 2;
  });
  return seen ? { x: Math.round(x), y: Math.round(y), width, height } : { width, height };
}

/** For tests. */
export function resetWindowState(): void {
  cached = null;
  pendingWrite = null;
  WRITE_GEN += 1;
  lastRemembered.clear();
}

/** For tests: how many writes were asked for. */
export const writeGeneration = (): number => WRITE_GEN;
